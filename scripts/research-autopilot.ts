/**
 * 전략 스튜디오 정기 자동화 오케스트레이터 CLI (`scripts/research-autopilot.ts`).
 * - Plane R(오프라인 연구) + Plane A(DEMO Shadow Arena) 전용이며 실거래·KIS 주문 경로를 일절 호출하지 않는다.
 * - Node 24 네이티브 erasable TypeScript 및 `npx tsx` 양쪽 실행을 지원한다.
 * - 허용 Node 내장 모듈: `node:crypto`, `node:fs`, `node:fs/promises`, `node:path`, `node:url`.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 기본 로컬 연구 백엔드 포트(프론트엔드 포트는 연구 포트 - 1로 별도 차단). */
const DEFAULT_RESEARCH_PORT = 4304;
const BLOCKED_FRONTEND_PORT = DEFAULT_RESEARCH_PORT - 1;
const DEFAULT_BASE_URL = `http://127.0.0.1:${DEFAULT_RESEARCH_PORT}`;
const DEFAULT_TIMEOUT_MS = 2_700_000;
const MIN_RESEARCH_TRADING_DAYS = 252;
const MIN_PROMOTION_TRADING_DAYS = 756;
const EX_TEMPFAIL = 75;
const EX_USAGE = 2;
const EX_TIMEOUT = 124;

const ALLOWED_DATASETS = ['auto', 'synthetic-regime-benchmark', 'observed-daily-local'] as const;
const ALLOWED_BUDGETS = ['quick', 'standard'] as const;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const WEEK_KEY_RE = /^\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])$/;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;

/** 예산 프리셋별 기본 최대 시행 상한 및 최악 예상 시행 수(1단계 진화 + 2단계 가드레일 유도). */
export const AUTOPILOT_BUDGET_LIMITS: Readonly<
  Record<AutopilotBudget, { defaultMaxTrials: number; worstCaseTrials: number }>
> = {
  quick: { defaultMaxTrials: 35, worstCaseTrials: 30 },
  standard: { defaultMaxTrials: 60, worstCaseTrials: 45 },
};

export type AutopilotDatasetOption = (typeof ALLOWED_DATASETS)[number];
export type ResolvedResearchDatasetId = 'synthetic-regime-benchmark' | 'observed-daily-local';
export type AutopilotBudget = (typeof ALLOWED_BUDGETS)[number];

export type AutopilotStatus =
  | 'COMPLETED'
  | 'DRY_RUN_OK'
  | 'SKIPPED_SERVER_UNAVAILABLE'
  | 'SKIPPED_LOCK_HELD'
  | 'SKIPPED_ACTIVE_RUN_EXISTS'
  | 'SKIPPED_RISK_HALTED'
  | 'SKIPPED_OBSERVED_INSUFFICIENT'
  | 'SKIPPED_TRIAL_BUDGET_EXCEEDED'
  | 'SKIPPED_CONCURRENCY_LIMIT'
  | 'TIMEOUT_LEFT_RUNNING'
  | 'FAILED';

export interface AutopilotCliOptions {
  dataset: AutopilotDatasetOption;
  budget: AutopilotBudget;
  maxTrials: number;
  baseUrl: string;
  weekKey: string;
  reportPath: string;
  lockPath: string;
  timeoutMs: number;
  dryRun: boolean;
  registerCandidates: boolean;
  json: boolean;
  cwd: string;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
}

export interface ResearchDatasetDto {
  id: ResolvedResearchDatasetId;
  label: string;
  datasetKind: string;
  available: boolean;
  promotable: boolean;
  tradingDays: number;
  assetCount: number;
  datasetSha: string | null;
  sufficiencyStatus: string;
}

export interface ResearchRunDto {
  id: string;
  idempotencyKey: string | null;
  state: 'queued' | 'running' | 'paused' | 'completed' | 'cancelled' | 'failed';
  revision: number;
  datasetId: ResolvedResearchDatasetId;
  seed: string;
  mode: string;
  budgetPreset: string;
  progress: {
    completedIterations: number;
    totalIterations: number;
    championGenomeId: string;
    championScore: number | null;
    championDeterministicHash: string | null;
  };
  summary: {
    status: string;
    championGenomeId: string;
    championHash: string;
    championScore: number | null;
    championHoldoutScore: number | null;
    nCumulative: number;
  } | null;
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ResearchGenomeDto {
  genomeId: string;
  family: string;
  unconstrained: boolean;
  latestMetrics?: { totalScore?: number } | null;
}

export interface ResearchOverviewDto {
  counts: {
    genomes: number;
    seeds: number;
    runs: number;
    activeRuns: number;
    completedRuns: number;
    trialsCumulative: number;
    arenaSessions: number;
    candidates: number;
  };
  nCumulative: number;
  riskHalted: boolean;
  datasets: ResearchDatasetDto[];
  recentRuns: ResearchRunDto[];
  topGenomes: ResearchGenomeDto[];
}

export interface ResearchArenaDto {
  id: string;
  datasetId: ResolvedResearchDatasetId;
  state: 'ready' | 'running' | 'paused' | 'completed' | 'halted' | 'cancelled';
  revision: number;
  tapeCursor: number;
  totalBars: number;
  finalLedgerHash: string | null;
  genomeIds: string[];
  standings: Array<{
    rank: number;
    genomeId: string;
    totalScore: number;
    totalReturnPct: number;
    maxDrawdown: number;
    sharpe: number;
  }>;
  createdAt: string;
  updatedAt: string;
}

export interface AutopilotReport {
  schemaVersion: 'research-autopilot-report/1';
  weekKey: string;
  generatedAt: string;
  baseUrl: string;
  datasetRequested: AutopilotDatasetOption;
  datasetId: ResolvedResearchDatasetId | null;
  datasetReason: string;
  budget: AutopilotBudget;
  maxTrials: number;
  plannedWorstCaseTrials: number;
  dryRun: boolean;
  status: AutopilotStatus;
  detail: string;
  nCumulativeBefore: number | null;
  nCumulativeAfter: number | null;
  observedReadiness: {
    tradingDays: number;
    requiredForResearch: 252;
    requiredForPromotion: 756;
  } | null;
  runIds: {
    evolution: string | null;
    guardrailInduction: string | null;
  };
  ablationCheckedGenomeIds: string[];
  arenaId: string | null;
  arenaReused: boolean;
  finalLedgerHash: string | null;
  championSummary: {
    evolutionGenomeId: string | null;
    guardrailGenomeId: string | null;
    arenaWinnerGenomeId: string | null;
    arenaWinnerScore: number | null;
  };
  candidateRegistered: {
    id: string;
    genomeId: string;
    eligible: boolean;
    primaryReason: string | null;
  } | null;
  exitCode: number;
}

/** CLI 인자·보안 검증 예외. */
export class AutopilotCliError extends Error {
  readonly code: string;
  readonly exitCode: number;

  constructor(code: string, message: string, exitCode = EX_USAGE) {
    super(message);
    this.name = 'AutopilotCliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

/** HTTP 연구 API 예외. */
class ResearchClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly isConnectionError: boolean;

  constructor(status: number, code: string, message: string, isConnectionError = false) {
    super(message);
    this.name = 'ResearchClientError';
    this.status = status;
    this.code = code;
    this.isConnectionError = isConnectionError;
  }
}

/** 지정 시각(기본 현재)을 `Asia/Seoul` KST 기준 ISO 8601 주차(`YYYY-Www`)로 계산한다. */
export function computeKstIsoWeekKey(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const year = Number(parts.find(p => p.type === 'year')?.value ?? '2026');
  const month = Number(parts.find(p => p.type === 'month')?.value ?? '1');
  const day = Number(parts.find(p => p.type === 'day')?.value ?? '1');

  const utcDate = new Date(Date.UTC(year, month - 1, day));
  const dayNum = utcDate.getUTCDay() || 7;
  utcDate.setUTCDate(utcDate.getUTCDate() + 4 - dayNum);
  const isoYear = utcDate.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil((((utcDate.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${isoYear}-W${String(weekNo).padStart(2, '0')}`;
}

/**
 * 연구 서버 기본 URL을 SSRF·비루프백·프론트엔드 포트 접근으로부터 엄격 검증한다.
 * - `http:` 프로토콜과 루프백 호스트(`127.0.0.1`, `localhost`, `::1`)만 허용한다.
 * - 명시 포트(`1024..65535`)가 필요하며 프론트엔드 개발 포트(연구 포트 - 1)는 즉시 거부한다.
 */
export function validateLoopbackResearchBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AutopilotCliError('INVALID_BASE_URL', `유효하지 않은 --base-url 형식입니다: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:') {
    throw new AutopilotCliError(
      'FORBIDDEN_PROTOCOL',
      `--base-url은 http: 프로토콜만 허용됩니다(입력: ${parsed.protocol}).`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new AutopilotCliError('FORBIDDEN_CREDENTIALS', '--base-url에 자격증명을 포함할 수 없습니다.');
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new AutopilotCliError(
      'FORBIDDEN_HOST',
      `--base-url은 로컬 루프백 호스트(127.0.0.1, localhost, ::1)만 허용됩니다(입력: ${parsed.hostname}).`,
    );
  }
  if (!parsed.port || !/^\d+$/.test(parsed.port)) {
    throw new AutopilotCliError(
      'INVALID_PORT',
      `--base-url에는 명시적 루프백 포트(기본 ${DEFAULT_RESEARCH_PORT})가 필요합니다.`,
    );
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new AutopilotCliError('INVALID_PORT', `허용 포트 범위(1024~65535)를 벗어났습니다: ${port}`);
  }
  if (port === BLOCKED_FRONTEND_PORT) {
    throw new AutopilotCliError(
      'FORBIDDEN_FRONTEND_PORT',
      `프론트엔드 포트는 연구 자동화 대상으로 금지됩니다(연구 백엔드 포트 ${DEFAULT_RESEARCH_PORT}만 사용하세요).`,
    );
  }
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search !== '' || parsed.hash !== '') {
    throw new AutopilotCliError(
      'INVALID_BASE_URL_PATH',
      '--base-url에는 경로·쿼리·해시를 포함할 수 없습니다.',
    );
  }

  return `${parsed.protocol}//${parsed.hostname}:${port}`;
}

interface EndpointRule {
  method: 'GET' | 'POST';
  pattern: RegExp;
  allowLimitQuery?: boolean;
}

const ALLOWED_ENDPOINT_RULES: readonly EndpointRule[] = [
  { method: 'GET', pattern: /^\/api\/research\/overview$/ },
  { method: 'GET', pattern: /^\/api\/research\/datasets$/ },
  { method: 'GET', pattern: /^\/api\/research\/genomes$/, allowLimitQuery: true },
  { method: 'GET', pattern: /^\/api\/research\/runs$/, allowLimitQuery: true },
  { method: 'POST', pattern: /^\/api\/research\/runs$/ },
  { method: 'GET', pattern: /^\/api\/research\/runs\/[A-Za-z0-9._:-]{1,120}$/ },
  { method: 'POST', pattern: /^\/api\/research\/runs\/[A-Za-z0-9._:-]{1,120}\/branch$/ },
  { method: 'POST', pattern: /^\/api\/research\/runs\/[A-Za-z0-9._:-]{1,120}\/candidates$/ },
  { method: 'GET', pattern: /^\/api\/research\/arena$/, allowLimitQuery: true },
  { method: 'POST', pattern: /^\/api\/research\/arena\/start$/ },
  { method: 'GET', pattern: /^\/api\/research\/arena\/[A-Za-z0-9._:-]{1,120}$/ },
  { method: 'POST', pattern: /^\/api\/research\/arena\/[A-Za-z0-9._:-]{1,120}\/step$/ },
  { method: 'GET', pattern: /^\/api\/research\/ablation\/[A-Za-z0-9._:-]{1,120}$/ },
];

/**
 * 요청 메서드와 경로가 연구 자동화 화이트리스트(`/api/research/*`)에 정확히 부합하는지 검증한다.
 */
export function assertAllowedResearchEndpoint(method: 'GET' | 'POST', pathWithQuery: string): string {
  if (!pathWithQuery.startsWith('/api/research/')) {
    throw new AutopilotCliError(
      'FORBIDDEN_ENDPOINT',
      `허용되지 않은 API 경로입니다: ${pathWithQuery}`,
    );
  }
  if (pathWithQuery.includes('..') || pathWithQuery.includes('\\') || /[\0\r\n]/.test(pathWithQuery)) {
    throw new AutopilotCliError('FORBIDDEN_ENDPOINT', `경로 순회 또는 제어 문자가 감지되었습니다: ${pathWithQuery}`);
  }

  const qIdx = pathWithQuery.indexOf('?');
  const pathname = qIdx === -1 ? pathWithQuery : pathWithQuery.slice(0, qIdx);
  const query = qIdx === -1 ? '' : pathWithQuery.slice(qIdx + 1);

  const matched = ALLOWED_ENDPOINT_RULES.find(r => r.method === method && r.pattern.test(pathname));
  if (!matched) {
    throw new AutopilotCliError(
      'FORBIDDEN_ENDPOINT',
      `허용 화이트리스트 외 요청입니다: ${method} ${pathname}`,
    );
  }

  if (query.length > 0) {
    if (!matched.allowLimitQuery || !/^limit=\d{1,3}$/.test(query)) {
      throw new AutopilotCliError(
        'FORBIDDEN_QUERY',
        `허용되지 않은 쿼리 파라미터입니다: ${method} ${pathWithQuery}`,
      );
    }
  }

  return pathWithQuery;
}

function assertSafePathSegment(value: string, label: string): string {
  if (!SAFE_ID_RE.test(value) || value.includes('..')) {
    throw new AutopilotCliError('INVALID_IDENTIFIER', `안전하지 않은 ${label} 식별자입니다: ${value}`);
  }
  return value;
}

function isPathInsideDir(targetPath: string, baseDir: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 리포트·락 파일 경로가 `<cwd>/.local/` 내부에 엄격 격리되어 있으며
 * 심볼릭 링크 탈출 및 Git 추적 경로 오염이 없음을 검증한다.
 */
export function assertContainedLocalPath(rawPath: string, cwd: string, label: string): string {
  const allowedLocalDir = path.resolve(cwd, '.local');
  const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath);

  if (!isPathInsideDir(resolved, allowedLocalDir)) {
    throw new AutopilotCliError(
      'FORBIDDEN_FILE_PATH',
      `${label} 경로는 반드시 로컬 격리 디렉터리(${allowedLocalDir}) 내부여야 합니다(입력: ${rawPath}).`,
    );
  }

  // 기존 디렉터리 또는 파일의 심볼릭 링크 탈출 검증
  const resolvedCwd = existsSync(cwd) ? realpathSync(cwd) : path.resolve(cwd);
  const expectedRealLocal = path.resolve(resolvedCwd, '.local');

  let cur = path.dirname(resolved);
  const chain: string[] = [];
  while (true) {
    chain.push(cur);
    if (path.resolve(cur) === allowedLocalDir || path.dirname(cur) === cur) break;
    cur = path.dirname(cur);
  }

  for (const dirCandidate of chain.reverse()) {
    if (existsSync(dirCandidate)) {
      const st = lstatSync(dirCandidate);
      if (st.isSymbolicLink()) {
        throw new AutopilotCliError(
          'FORBIDDEN_SYMLINK_PATH',
          `${label} 상위 경로에 심볼릭 링크는 허용되지 않습니다: ${dirCandidate}`,
        );
      }
      const realDir = realpathSync(dirCandidate);
      if (realDir !== expectedRealLocal && !isPathInsideDir(realDir, expectedRealLocal)) {
        throw new AutopilotCliError(
          'FORBIDDEN_SYMLINK_PATH',
          `${label} 실제 경로가 로컬 격리 디렉터리 외부를 가리킵니다: ${realDir}`,
        );
      }
    }
  }

  if (existsSync(resolved)) {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink()) {
      throw new AutopilotCliError(
        'FORBIDDEN_SYMLINK_PATH',
        `${label} 대상 파일은 심볼릭 링크일 수 없습니다: ${resolved}`,
      );
    }
  }

  return resolved;
}

/** CLI 인자를 엄격 파싱하고 보안·예산 제약을 사전 검증한다. */
export function parseAutopilotArgs(
  argv: readonly string[],
  options: { cwd?: string; now?: Date } = {},
): AutopilotCliOptions {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  let dataset: AutopilotDatasetOption = 'auto';
  let budget: AutopilotBudget = 'quick';
  let maxTrialsExplicit: number | null = null;
  let baseUrlRaw = DEFAULT_BASE_URL;
  let weekKey = computeKstIsoWeekKey(options.now ?? new Date());
  let reportPathRaw = path.join(cwd, '.local', 'research-autopilot-latest.json');
  let lockPathRaw = path.join(cwd, '.local', 'research-autopilot.lock');
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let dryRun = false;
  let registerCandidates = false;
  let json = false;

  const takeValue = (flag: string, idx: number): string => {
    const next = argv[idx + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new AutopilotCliError('MISSING_ARG_VALUE', `${flag} 옵션의 값이 필요합니다.`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--register-candidates') {
      registerCandidates = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--dataset') {
      const val = takeValue(arg, i);
      i += 1;
      if (!(ALLOWED_DATASETS as readonly string[]).includes(val)) {
        throw new AutopilotCliError(
          'INVALID_DATASET',
          `허용되지 않은 --dataset 값입니다: ${val} (허용: ${ALLOWED_DATASETS.join(', ')})`,
        );
      }
      dataset = val as AutopilotDatasetOption;
      continue;
    }
    if (arg === '--budget') {
      const val = takeValue(arg, i);
      i += 1;
      if (val === 'deep') {
        throw new AutopilotCliError(
          'FORBIDDEN_DEEP_BUDGET',
          'DSR 예산 보호 정책에 따라 정기 자동화 CLI에서는 --budget deep을 사용할 수 없습니다(허용: quick, standard).',
        );
      }
      if (!(ALLOWED_BUDGETS as readonly string[]).includes(val)) {
        throw new AutopilotCliError(
          'INVALID_BUDGET',
          `허용되지 않은 --budget 값입니다: ${val} (허용: ${ALLOWED_BUDGETS.join(', ')})`,
        );
      }
      budget = val as AutopilotBudget;
      continue;
    }
    if (arg === '--max-trials') {
      const val = takeValue(arg, i);
      i += 1;
      if (!/^\d+$/.test(val)) {
        throw new AutopilotCliError('INVALID_MAX_TRIALS', `--max-trials는 양의 정수여야 합니다: ${val}`);
      }
      const parsedNum = Number(val);
      if (!Number.isSafeInteger(parsedNum) || parsedNum < 1) {
        throw new AutopilotCliError('INVALID_MAX_TRIALS', `--max-trials는 1 이상의 정수여야 합니다: ${val}`);
      }
      maxTrialsExplicit = parsedNum;
      continue;
    }
    if (arg === '--base-url') {
      baseUrlRaw = takeValue(arg, i);
      i += 1;
      continue;
    }
    if (arg === '--week-key') {
      const val = takeValue(arg, i);
      i += 1;
      if (!WEEK_KEY_RE.test(val)) {
        throw new AutopilotCliError('INVALID_WEEK_KEY', `--week-key 형식은 YYYY-Www여야 합니다: ${val}`);
      }
      weekKey = val;
      continue;
    }
    if (arg === '--report-path') {
      reportPathRaw = takeValue(arg, i);
      i += 1;
      continue;
    }
    if (arg === '--lock-path') {
      lockPathRaw = takeValue(arg, i);
      i += 1;
      continue;
    }
    if (arg === '--timeout-ms') {
      const val = takeValue(arg, i);
      i += 1;
      if (!/^\d+$/.test(val)) {
        throw new AutopilotCliError('INVALID_TIMEOUT', `--timeout-ms는 양의 정수여야 합니다: ${val}`);
      }
      const parsedMs = Number(val);
      if (!Number.isSafeInteger(parsedMs) || parsedMs < 500) {
        throw new AutopilotCliError('INVALID_TIMEOUT', `--timeout-ms는 500 이상의 정수여야 합니다: ${val}`);
      }
      timeoutMs = parsedMs;
      continue;
    }
    throw new AutopilotCliError('UNKNOWN_ARG', `지원하지 않는 CLI 옵션입니다: ${arg}`);
  }

  const baseUrl = validateLoopbackResearchBaseUrl(baseUrlRaw);
  const reportPath = assertContainedLocalPath(reportPathRaw, cwd, '--report-path');
  const lockPath = assertContainedLocalPath(lockPathRaw, cwd, '--lock-path');
  const maxTrials = maxTrialsExplicit ?? AUTOPILOT_BUDGET_LIMITS[budget].defaultMaxTrials;

  return {
    dataset,
    budget,
    maxTrials,
    baseUrl,
    weekKey,
    reportPath,
    lockPath,
    timeoutMs,
    dryRun,
    registerCandidates,
    json,
    cwd,
  };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
    if (code === 'EPERM') return true;
    return false;
  }
}

interface LockFilePayload {
  pid: number;
  token: string;
  startedAt: string;
  weekKey: string;
  timeoutMs: number;
}

interface AcquiredLockHandle {
  lockPath: string;
  token: string;
  release: () => Promise<void>;
}

async function tryWriteLockExclusive(lockPath: string, payload: LockFilePayload): Promise<boolean> {
  try {
    const handle = await open(lockPath, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    return true;
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
    if (code === 'EEXIST') return false;
    throw err;
  }
}

async function acquireLocalFileLock(
  lockPath: string,
  weekKey: string,
  timeoutMs: number,
): Promise<AcquiredLockHandle | null> {
  await mkdir(path.dirname(lockPath), { recursive: true });
  const token = randomUUID();
  const payload: LockFilePayload = {
    pid: process.pid,
    token,
    startedAt: new Date().toISOString(),
    weekKey,
    timeoutMs,
  };

  if (!(await tryWriteLockExclusive(lockPath, payload))) {
    // 기존 락이 살아 있는 프로세스인지, stale PID 또는 타임아웃 초과인지 검사
    let shouldReclaim = false;
    try {
      const raw = await readFile(lockPath, 'utf8');
      const existing = JSON.parse(raw) as Partial<LockFilePayload>;
      const existingPid = typeof existing.pid === 'number' ? existing.pid : -1;
      const startedMs = typeof existing.startedAt === 'string' ? Date.parse(existing.startedAt) : Number.NaN;
      const lockMaxAge = Math.max(
        typeof existing.timeoutMs === 'number' && Number.isFinite(existing.timeoutMs)
          ? existing.timeoutMs
          : timeoutMs,
        timeoutMs,
      ) + 60_000;
      const expired = Number.isFinite(startedMs) && Date.now() - startedMs > lockMaxAge;
      const alive = isPidAlive(existingPid);
      if (!alive || expired) {
        shouldReclaim = true;
      }
    } catch {
      // 손상된 락 파일은 안전 회수 대상
      shouldReclaim = true;
    }

    if (!shouldReclaim) {
      return null;
    }

    await unlink(lockPath).catch(() => {});
    if (!(await tryWriteLockExclusive(lockPath, payload))) {
      return null;
    }
  }

  return {
    lockPath,
    token,
    async release() {
      try {
        const raw = await readFile(lockPath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<LockFilePayload>;
        if (parsed.token === token && parsed.pid === process.pid) {
          await unlink(lockPath).catch(() => {});
        }
      } catch {
        // 이미 삭제되었거나 읽기 불가한 경우 무시
      }
    },
  };
}

/** 임시파일 작성 + fsync + rename으로 리포트를 원자적으로 저장한다. */
async function writeReportAtomically(reportPath: string, report: AutopilotReport): Promise<void> {
  await mkdir(path.dirname(reportPath), { recursive: true });
  const tmpPath = `${reportPath}.tmp.${process.pid}.${randomUUID()}`;
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  try {
    const handle = await open(tmpPath, 'wx', 0o600);
    try {
      await handle.writeFile(serialized, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmpPath, reportPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function readPreviousReport(reportPath: string): Promise<Partial<AutopilotReport> | null> {
  try {
    const raw = await readFile(reportPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<AutopilotReport>;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isConnectionFailure(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; name?: string; message?: string; cause?: { code?: string } };
  const code = e.code ?? e.cause?.code ?? '';
  if (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENOTFOUND' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_SOCKET'
  ) {
    return true;
  }
  const msg = String(e.message ?? '');
  return /ECONNREFUSED|fetch failed|connect ECONN/i.test(msg);
}

/** 화이트리스트 검증과 타임아웃·리다이렉트 차단을 적용한 연구 API 클라이언트. */
class ResearchAutopilotClient {
  private readonly baseUrl: string;
  private readonly requestTimeoutMs: number;

  constructor(baseUrl: string, requestTimeoutMs = 30_000) {
    this.baseUrl = validateLoopbackResearchBaseUrl(baseUrl);
    this.requestTimeoutMs = Math.max(1_000, requestTimeoutMs);
  }

  async request<T>(
    method: 'GET' | 'POST',
    pathWithQuery: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; data: T }> {
    const safePath = assertAllowedResearchEndpoint(method, pathWithQuery);
    const fullUrl = `${this.baseUrl}${safePath}`;
    const headers: Record<string, string> = {};
    let encodedBody: string | undefined;

    if (method === 'POST') {
      headers['X-Workbench'] = 'local';
      headers['Content-Type'] = 'application/json';
      encodedBody = JSON.stringify(body ?? {});
    }

    let response: Response;
    try {
      response = await fetch(fullUrl, {
        method,
        headers,
        body: encodedBody,
        redirect: 'error',
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (err) {
      if (isConnectionFailure(err)) {
        throw new ResearchClientError(
          0,
          'SERVER_UNAVAILABLE',
          `연구 서버(${this.baseUrl})에 연결할 수 없습니다.`,
          true,
        );
      }
      throw new ResearchClientError(
        0,
        'REQUEST_FAILED',
        err instanceof Error ? err.message : '연구 요청 실행 중 오류가 발생했습니다.',
        false,
      );
    }

    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = (await response.json()) as Record<string, unknown>;
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const code =
        parsed && typeof parsed.code === 'string'
          ? parsed.code
          : parsed && typeof parsed.errorCode === 'string'
            ? parsed.errorCode
            : `HTTP_${response.status}`;
      const message =
        parsed && typeof parsed.error === 'string'
          ? parsed.error
          : `연구 API 오류 (HTTP ${response.status})`;
      throw new ResearchClientError(response.status, code, message, false);
    }

    return { status: response.status, data: parsed as T };
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

function sortedGenomeSignature(genomeIds: readonly string[]): string {
  return [...genomeIds].sort().join(',');
}

function selectArenaParticipants(
  preferredIds: readonly string[],
  catalog: readonly ResearchGenomeDto[],
  maxParticipants = 6,
): string[] {
  const picked: string[] = [];
  const seen = new Set<string>();
  const add = (id: string | null | undefined) => {
    if (!id || seen.has(id) || picked.length >= maxParticipants) return;
    seen.add(id);
    picked.push(id);
  };

  for (const id of preferredIds) {
    add(id);
  }
  const sortedCatalog = [...catalog].sort((a, b) => {
    const sa = a.latestMetrics?.totalScore ?? Number.NEGATIVE_INFINITY;
    const sb = b.latestMetrics?.totalScore ?? Number.NEGATIVE_INFINITY;
    if (sb !== sa) return sb - sa;
    return a.genomeId.localeCompare(b.genomeId);
  });
  for (const g of sortedCatalog) {
    add(g.genomeId);
  }
  return picked;
}

/**
 * 정기 자동화 오케스트레이터 핵심 실행 함수(CLI 및 통합 테스트 공용).
 */
export async function runResearchAutopilot(opts: AutopilotCliOptions): Promise<AutopilotReport> {
  const baseUrl = validateLoopbackResearchBaseUrl(opts.baseUrl);
  const reportPath = assertContainedLocalPath(opts.reportPath, opts.cwd, '--report-path');
  const lockPath = assertContainedLocalPath(opts.lockPath, opts.cwd, '--lock-path');
  const plannedWorstCaseTrials = AUTOPILOT_BUDGET_LIMITS[opts.budget].worstCaseTrials;
  const pollIntervalMs = Math.max(50, opts.pollIntervalMs ?? 500);
  const deadlineAt = Date.now() + opts.timeoutMs;
  const client = new ResearchAutopilotClient(baseUrl, opts.requestTimeoutMs ?? Math.min(30_000, opts.timeoutMs));

  const baseReport = (partial: Partial<AutopilotReport> & { status: AutopilotStatus; detail: string; exitCode: number }): AutopilotReport => ({
    schemaVersion: 'research-autopilot-report/1',
    weekKey: opts.weekKey,
    generatedAt: new Date().toISOString(),
    baseUrl,
    datasetRequested: opts.dataset,
    datasetId: null,
    datasetReason: '',
    budget: opts.budget,
    maxTrials: opts.maxTrials,
    plannedWorstCaseTrials,
    dryRun: opts.dryRun,
    nCumulativeBefore: null,
    nCumulativeAfter: null,
    observedReadiness: null,
    runIds: { evolution: null, guardrailInduction: null },
    ablationCheckedGenomeIds: [],
    arenaId: null,
    arenaReused: false,
    finalLedgerHash: null,
    championSummary: {
      evolutionGenomeId: null,
      guardrailGenomeId: null,
      arenaWinnerGenomeId: null,
      arenaWinnerScore: null,
    },
    candidateRegistered: null,
    ...partial,
  });

  const finalize = async (report: AutopilotReport): Promise<AutopilotReport> => {
    if (!opts.dryRun) {
      await writeReportAtomically(reportPath, report);
    }
    return report;
  };

  let lockHandle: AcquiredLockHandle | null = null;
  if (!opts.dryRun) {
    lockHandle = await acquireLocalFileLock(lockPath, opts.weekKey, opts.timeoutMs);
    if (!lockHandle) {
      // 락 충돌 시 기존 리포트를 덮어쓰지 않고 즉시 종료
      return baseReport({
        status: 'SKIPPED_LOCK_HELD',
        detail: `로컬 자동화 락(${lockPath})을 다른 활성 프로세스가 점유 중이므로 즉시 스킵합니다.`,
        exitCode: 0,
      });
    }
  }

  try {
    // 1. 사전 읽기 전용 점검: GET /api/research/overview + GET /api/research/datasets
    let overview: ResearchOverviewDto;
    let datasets: ResearchDatasetDto[];
    try {
      const [ovRes, dsRes] = await Promise.all([
        client.request<ResearchOverviewDto>('GET', '/api/research/overview'),
        client.request<{ datasets: ResearchDatasetDto[] }>('GET', '/api/research/datasets'),
      ]);
      overview = ovRes.data;
      datasets = Array.isArray(dsRes.data?.datasets) ? dsRes.data.datasets : overview.datasets ?? [];
    } catch (err) {
      if (err instanceof ResearchClientError && err.isConnectionError) {
        return await finalize(
          baseReport({
            status: 'SKIPPED_SERVER_UNAVAILABLE',
            detail: `연구 백엔드(${baseUrl})가 응답하지 않아 자동 기동 없이 Fail-Closed 종료합니다.`,
            exitCode: EX_TEMPFAIL,
          }),
        );
      }
      throw err;
    }

    const nCumulativeBefore =
      typeof overview.nCumulative === 'number'
        ? overview.nCumulative
        : overview.counts?.trialsCumulative ?? 0;

    const observedDs = datasets.find(d => d.id === 'observed-daily-local');
    const observedTradingDays = observedDs && Number.isFinite(observedDs.tradingDays)
      ? Math.max(0, Math.floor(observedDs.tradingDays))
      : 0;
    const observedReadiness = {
      tradingDays: observedTradingDays,
      requiredForResearch: MIN_RESEARCH_TRADING_DAYS as 252,
      requiredForPromotion: MIN_PROMOTION_TRADING_DAYS as 756,
    };

    // 2. DSR 보호 데이터셋 정책 판정
    let selectedDatasetId: ResolvedResearchDatasetId;
    let datasetReason: string;

    if (opts.dataset === 'auto') {
      if (observedTradingDays >= MIN_RESEARCH_TRADING_DAYS) {
        selectedDatasetId = 'observed-daily-local';
        datasetReason = 'AUTO_SELECTED_OBSERVED_SUFFICIENT';
      } else {
        return await finalize(
          baseReport({
            datasetId: 'observed-daily-local',
            datasetReason: 'OBSERVED_INSUFFICIENT_TRADING_DAYS_NO_SYNTHETIC_FALLBACK',
            status: 'SKIPPED_OBSERVED_INSUFFICIENT',
            detail: `관측 일봉 ${observedTradingDays}일 < 연구 최소 ${MIN_RESEARCH_TRADING_DAYS}일 — DSR 보호를 위해 합성 폴백 없이 진단 리포트만 저장합니다.`,
            nCumulativeBefore,
            nCumulativeAfter: nCumulativeBefore,
            observedReadiness,
            exitCode: 0,
          }),
        );
      }
    } else if (opts.dataset === 'observed-daily-local') {
      if (observedTradingDays < MIN_RESEARCH_TRADING_DAYS) {
        return await finalize(
          baseReport({
            datasetId: 'observed-daily-local',
            datasetReason: 'EXPLICIT_OBSERVED_INSUFFICIENT_TRADING_DAYS',
            status: 'SKIPPED_OBSERVED_INSUFFICIENT',
            detail: `명시된 observed-daily-local 표본이 ${observedTradingDays}일로 최소 기준(${MIN_RESEARCH_TRADING_DAYS}일) 미만입니다.`,
            nCumulativeBefore,
            nCumulativeAfter: nCumulativeBefore,
            observedReadiness,
            exitCode: EX_USAGE,
          }),
        );
      }
      selectedDatasetId = 'observed-daily-local';
      datasetReason = 'EXPLICIT_OBSERVED_DAILY_LOCAL';
    } else {
      selectedDatasetId = 'synthetic-regime-benchmark';
      datasetReason = 'EXPLICIT_SYNTHETIC_BENCHMARK';
    }

    // 3. --dry-run 모드: 쓰기 및 /ablation 호출 0건으로 사전 점검 종료
    if (opts.dryRun) {
      const reasons: string[] = [];
      if ((overview.counts?.activeRuns ?? 0) > 0) reasons.push(`활성 수동 라운드 ${overview.counts.activeRuns}건`);
      if (overview.riskHalted) reasons.push('전역 긴급정지 활성');
      if (plannedWorstCaseTrials > opts.maxTrials) {
        reasons.push(`예상 최악 시행(${plannedWorstCaseTrials}) > 상한(${opts.maxTrials})`);
      }
      return baseReport({
        datasetId: selectedDatasetId,
        datasetReason,
        status: 'DRY_RUN_OK',
        detail:
          reasons.length > 0
            ? `드라이런 완료(실제 실행 시 스킵 사유: ${reasons.join(', ')})`
            : `드라이런 통과 — ${selectedDatasetId} · budget=${opts.budget} · 최악 예상 시행 ${plannedWorstCaseTrials}/${opts.maxTrials}`,
        nCumulativeBefore,
        nCumulativeAfter: nCumulativeBefore,
        observedReadiness,
        exitCode: 0,
      });
    }

    // 4. 활성 수동 실행·전역 긴급정지·최악 시행 예산 사전 차단
    if ((overview.counts?.activeRuns ?? 0) > 0) {
      return await finalize(
        baseReport({
          datasetId: selectedDatasetId,
          datasetReason,
          status: 'SKIPPED_ACTIVE_RUN_EXISTS',
          detail: `진행 중인 연구 라운드(${overview.counts.activeRuns}건)가 있어 수동 작업 보호를 위해 스킵합니다.`,
          nCumulativeBefore,
          nCumulativeAfter: nCumulativeBefore,
          observedReadiness,
          exitCode: 0,
        }),
      );
    }

    if (overview.riskHalted === true) {
      return await finalize(
        baseReport({
          datasetId: selectedDatasetId,
          datasetReason,
          status: 'SKIPPED_RISK_HALTED',
          detail: '전역 긴급정지(Fail-Closed)가 활성 상태이므로 자동화 파이프라인을 스킵합니다.',
          nCumulativeBefore,
          nCumulativeAfter: nCumulativeBefore,
          observedReadiness,
          exitCode: 0,
        }),
      );
    }

    if (plannedWorstCaseTrials > opts.maxTrials) {
      return await finalize(
        baseReport({
          datasetId: selectedDatasetId,
          datasetReason,
          status: 'SKIPPED_TRIAL_BUDGET_EXCEEDED',
          detail: `최악 예상 시행 수(${plannedWorstCaseTrials})가 허용 상한 --max-trials(${opts.maxTrials})를 초과해 쓰기 호출 없이 사전 차단했습니다.`,
          nCumulativeBefore,
          nCumulativeAfter: nCumulativeBefore,
          observedReadiness,
          exitCode: 0,
        }),
      );
    }

    const datasetSlug = selectedDatasetId === 'synthetic-regime-benchmark' ? 'synth' : 'obs';
    const runIds: { evolution: string | null; guardrailInduction: string | null } = {
      evolution: null,
      guardrailInduction: null,
    };

    const pollRunToTerminal = async (runId: string): Promise<ResearchRunDto | null> => {
      const safeRunId = assertSafePathSegment(runId, 'runId');
      while (Date.now() < deadlineAt) {
        const detail = await client.request<{ run: ResearchRunDto }>('GET', `/api/research/runs/${safeRunId}`);
        const run = detail.data.run;
        if (run.state === 'completed' || run.state === 'failed' || run.state === 'cancelled' || run.state === 'paused') {
          return run;
        }
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) break;
        await sleepMs(Math.min(pollIntervalMs, remaining));
      }
      return null;
    };

    // 5. Step 1 — 무제한 진화 라운드 (주간 멱등키)
    let step1Run: ResearchRunDto;
    try {
      const s1Start = await client.request<{ run: ResearchRunDto; replayed: boolean }>('POST', '/api/research/runs', {
        datasetId: selectedDatasetId,
        seed: `autopilot-${opts.weekKey}-evo`,
        mode: 'evolution',
        budgetPreset: opts.budget,
        idempotencyKey: `autopilot-${opts.weekKey}-${datasetSlug}-s1-evo-${opts.budget}`,
      });
      runIds.evolution = s1Start.data.run.id;
      const settled = await pollRunToTerminal(s1Start.data.run.id);
      if (!settled) {
        return await finalize(
          baseReport({
            datasetId: selectedDatasetId,
            datasetReason,
            status: 'TIMEOUT_LEFT_RUNNING',
            detail: `1단계 진화 라운드(${runIds.evolution})가 제한 시간을 초과해 강제 취소 없이 실행 상태를 유지한 채 종료합니다.`,
            nCumulativeBefore,
            nCumulativeAfter: null,
            observedReadiness,
            runIds,
            exitCode: EX_TIMEOUT,
          }),
        );
      }
      step1Run = settled;
    } catch (err) {
      if (err instanceof ResearchClientError && err.status === 429) {
        return await finalize(
          baseReport({
            datasetId: selectedDatasetId,
            datasetReason,
            status: 'SKIPPED_CONCURRENCY_LIMIT',
            detail: `1단계 진화 시작 시 동시 실행 상한(429 ${err.code})으로 스킵합니다.`,
            nCumulativeBefore,
            nCumulativeAfter: nCumulativeBefore,
            observedReadiness,
            runIds,
            exitCode: 0,
          }),
        );
      }
      throw err;
    }

    if (step1Run.state !== 'completed') {
      return await finalize(
        baseReport({
          datasetId: selectedDatasetId,
          datasetReason,
          status: 'FAILED',
          detail: `1단계 진화 라운드(${step1Run.id})가 완료되지 못했습니다(state=${step1Run.state}).`,
          nCumulativeBefore,
          nCumulativeAfter: step1Run.summary?.nCumulative ?? null,
          observedReadiness,
          runIds,
          exitCode: 1,
        }),
      );
    }

    const step1ChampionId = step1Run.summary?.championGenomeId || step1Run.progress.championGenomeId;

    // 6. Step 2 — 실패 기반 가드레일 유도 분기 (주간 멱등키)
    let step2Run: ResearchRunDto;
    try {
      const safeRun1Id = assertSafePathSegment(step1Run.id, 'runId');
      const s2Start = await client.request<{ run: ResearchRunDto; replayed: boolean }>(
        'POST',
        `/api/research/runs/${safeRun1Id}/branch`,
        {
          genomeId: step1ChampionId,
          seed: `autopilot-${opts.weekKey}-gi`,
          mode: 'guardrail_induction',
          budgetPreset: opts.budget,
          datasetId: selectedDatasetId,
          idempotencyKey: `autopilot-${opts.weekKey}-${datasetSlug}-s2-gi-${opts.budget}`,
        },
      );
      runIds.guardrailInduction = s2Start.data.run.id;
      const settled = await pollRunToTerminal(s2Start.data.run.id);
      if (!settled) {
        return await finalize(
          baseReport({
            datasetId: selectedDatasetId,
            datasetReason,
            status: 'TIMEOUT_LEFT_RUNNING',
            detail: `2단계 가드레일 유도 라운드(${runIds.guardrailInduction})가 제한 시간을 초과해 강제 취소 없이 유지한 채 종료합니다.`,
            nCumulativeBefore,
            nCumulativeAfter: null,
            observedReadiness,
            runIds,
            championSummary: {
              evolutionGenomeId: step1ChampionId,
              guardrailGenomeId: null,
              arenaWinnerGenomeId: null,
              arenaWinnerScore: null,
            },
            exitCode: EX_TIMEOUT,
          }),
        );
      }
      step2Run = settled;
    } catch (err) {
      if (err instanceof ResearchClientError && err.status === 429) {
        return await finalize(
          baseReport({
            datasetId: selectedDatasetId,
            datasetReason,
            status: 'SKIPPED_CONCURRENCY_LIMIT',
            detail: `2단계 분기 시작 시 동시 실행 상한(429 ${err.code})으로 스킵합니다.`,
            nCumulativeBefore,
            nCumulativeAfter: step1Run.summary?.nCumulative ?? null,
            observedReadiness,
            runIds,
            championSummary: {
              evolutionGenomeId: step1ChampionId,
              guardrailGenomeId: null,
              arenaWinnerGenomeId: null,
              arenaWinnerScore: null,
            },
            exitCode: 0,
          }),
        );
      }
      throw err;
    }

    if (step2Run.state !== 'completed') {
      return await finalize(
        baseReport({
          datasetId: selectedDatasetId,
          datasetReason,
          status: 'FAILED',
          detail: `2단계 가드레일 유도 라운드(${step2Run.id})가 완료되지 못했습니다(state=${step2Run.state}).`,
          nCumulativeBefore,
          nCumulativeAfter: step2Run.summary?.nCumulative ?? null,
          observedReadiness,
          runIds,
          championSummary: {
            evolutionGenomeId: step1ChampionId,
            guardrailGenomeId: null,
            arenaWinnerGenomeId: null,
            arenaWinnerScore: null,
          },
          exitCode: 1,
        }),
      );
    }

    const step2ChampionId = step2Run.summary?.championGenomeId || step2Run.progress.championGenomeId;

    // 7. Step 3 — 챔피언 U/H/E Paired Ablation 점검
    const ablationTargets = Array.from(new Set([step1ChampionId, step2ChampionId].filter(Boolean)));
    const ablationCheckedGenomeIds: string[] = [];
    for (const gid of ablationTargets) {
      try {
        const safeGid = assertSafePathSegment(gid, 'genomeId');
        await client.request<Record<string, unknown>>('GET', `/api/research/ablation/${safeGid}`);
        ablationCheckedGenomeIds.push(gid);
      } catch (err) {
        // 유니버스 불일치(422) 등 단일 게놈 진단 실패는 기록 후 계속 진행
        if (!(err instanceof ResearchClientError && err.status === 422)) {
          throw err;
        }
      }
    }

    // 8. Step 4 — DEMO Shadow Arena (주간 동일 조합 중복 방지 + 실행 직전 긴급정지 재확인)
    const [genomesRes, arenasRes, prevReport] = await Promise.all([
      client.request<{ genomes: ResearchGenomeDto[] }>('GET', '/api/research/genomes?limit=50'),
      client.request<{ sessions: ResearchArenaDto[] }>('GET', '/api/research/arena?limit=50'),
      readPreviousReport(reportPath),
    ]);

    const participants = selectArenaParticipants(
      [step2ChampionId, step1ChampionId],
      genomesRes.data.genomes ?? [],
      6,
    );
    const participantSig = sortedGenomeSignature(participants);
    const existingSessions = arenasRes.data.sessions ?? [];

    let arenaSession: ResearchArenaDto | null = null;
    let arenaReused = false;

    // 기존 리포트에 이번 주차 완료 아레나가 기록되어 있고 원장에도 동일 조합이 존재하면 재사용
    if (prevReport?.weekKey === opts.weekKey && typeof prevReport.arenaId === 'string') {
      const matchedPrev = existingSessions.find(
        s =>
          s.id === prevReport.arenaId &&
          s.state === 'completed' &&
          s.datasetId === selectedDatasetId &&
          sortedGenomeSignature(s.genomeIds) === participantSig,
      );
      if (matchedPrev) {
        arenaSession = matchedPrev;
        arenaReused = true;
      }
    }

    // 리포트가 없더라도 이번 주차(KST ISO 주차 일치)에 동일 데이터셋·동일 게놈 조합 완료 세션이 있으면 재사용
    if (!arenaSession) {
      const matchedWeek = existingSessions.find(
        s =>
          s.state === 'completed' &&
          s.datasetId === selectedDatasetId &&
          sortedGenomeSignature(s.genomeIds) === participantSig &&
          computeKstIsoWeekKey(new Date(s.createdAt)) === opts.weekKey,
      );
      if (matchedWeek) {
        arenaSession = matchedWeek;
        arenaReused = true;
      }
    }

    if (!arenaSession && participants.length >= 2) {
      // 아레나 시작 직전 전역 긴급정지 재확인
      const preArenaOv = await client.request<ResearchOverviewDto>('GET', '/api/research/overview');
      if (preArenaOv.data.riskHalted === true) {
        return await finalize(
          baseReport({
            datasetId: selectedDatasetId,
            datasetReason,
            status: 'SKIPPED_RISK_HALTED',
            detail: 'Shadow Arena 시작 직전 전역 긴급정지가 감지되어 아레나·후보 단계를 즉시 중단했습니다.',
            nCumulativeBefore,
            nCumulativeAfter: preArenaOv.data.nCumulative,
            observedReadiness,
            runIds,
            ablationCheckedGenomeIds,
            championSummary: {
              evolutionGenomeId: step1ChampionId,
              guardrailGenomeId: step2ChampionId,
              arenaWinnerGenomeId: null,
              arenaWinnerScore: null,
            },
            exitCode: 0,
          }),
        );
      }

      const started = await client.request<{ arena: ResearchArenaDto }>('POST', '/api/research/arena/start', {
        genomeIds: participants,
        datasetId: selectedDatasetId,
        speedMode: 'batch',
      });
      let currentArena: ResearchArenaDto = started.data.arena;
      arenaSession = currentArena;

      let stepSafetyGuard = 0;
      while (
        currentArena.state !== 'completed' &&
        currentArena.state !== 'halted' &&
        currentArena.state !== 'cancelled' &&
        stepSafetyGuard < 50
      ) {
        stepSafetyGuard += 1;
        if (Date.now() >= deadlineAt) {
          return await finalize(
            baseReport({
              datasetId: selectedDatasetId,
              datasetReason,
              status: 'TIMEOUT_LEFT_RUNNING',
              detail: `Shadow Arena(${currentArena.id}) 스텝 중 제한 시간을 초과했습니다.`,
              nCumulativeBefore,
              nCumulativeAfter: null,
              observedReadiness,
              runIds,
              ablationCheckedGenomeIds,
              arenaId: currentArena.id,
              arenaReused: false,
              championSummary: {
                evolutionGenomeId: step1ChampionId,
                guardrailGenomeId: step2ChampionId,
                arenaWinnerGenomeId: null,
                arenaWinnerScore: null,
              },
              exitCode: EX_TIMEOUT,
            }),
          );
        }

        // 스텝 직전 전역 긴급정지 재확인
        const preStepOv = await client.request<ResearchOverviewDto>('GET', '/api/research/overview');
        if (preStepOv.data.riskHalted === true) {
          return await finalize(
            baseReport({
              datasetId: selectedDatasetId,
              datasetReason,
              status: 'SKIPPED_RISK_HALTED',
              detail: 'Shadow Arena 스텝 직전 전역 긴급정지가 감지되어 즉시 중단했습니다.',
              nCumulativeBefore,
              nCumulativeAfter: preStepOv.data.nCumulative,
              observedReadiness,
              runIds,
              ablationCheckedGenomeIds,
              arenaId: currentArena.id,
              arenaReused: false,
              championSummary: {
                evolutionGenomeId: step1ChampionId,
                guardrailGenomeId: step2ChampionId,
                arenaWinnerGenomeId: null,
                arenaWinnerScore: null,
              },
              exitCode: 0,
            }),
          );
        }

        const safeArenaId = assertSafePathSegment(currentArena.id, 'arenaId');
        try {
          const stepped = await client.request<{ arena: ResearchArenaDto }>(
            'POST',
            `/api/research/arena/${safeArenaId}/step`,
            { expectedRevision: currentArena.revision },
          );
          currentArena = stepped.data.arena;
          arenaSession = currentArena;
        } catch (err) {
          if (err instanceof ResearchClientError && err.status === 409) {
            const refreshed = await client.request<{ arena: ResearchArenaDto }>(
              'GET',
              `/api/research/arena/${safeArenaId}`,
            );
            currentArena = refreshed.data.arena;
            arenaSession = currentArena;
            if (currentArena.state === 'completed' || currentArena.state === 'halted' || currentArena.state === 'cancelled') {
              break;
            }
            const retried = await client.request<{ arena: ResearchArenaDto }>(
              'POST',
              `/api/research/arena/${safeArenaId}/step`,
              { expectedRevision: currentArena.revision },
            );
            currentArena = retried.data.arena;
            arenaSession = currentArena;
          } else {
            throw err;
          }
        }
      }

      if (currentArena.state === 'halted') {
        const postHaltOv = await client.request<ResearchOverviewDto>('GET', '/api/research/overview');
        return await finalize(
          baseReport({
            datasetId: selectedDatasetId,
            datasetReason,
            status: 'SKIPPED_RISK_HALTED',
            detail: `Shadow Arena(${currentArena.id})가 전역 긴급정지로 중단되었습니다.`,
            nCumulativeBefore,
            nCumulativeAfter: postHaltOv.data.nCumulative,
            observedReadiness,
            runIds,
            ablationCheckedGenomeIds,
            arenaId: currentArena.id,
            arenaReused: false,
            finalLedgerHash: currentArena.finalLedgerHash,
            championSummary: {
              evolutionGenomeId: step1ChampionId,
              guardrailGenomeId: step2ChampionId,
              arenaWinnerGenomeId: currentArena.standings[0]?.genomeId ?? null,
              arenaWinnerScore: currentArena.standings[0]?.totalScore ?? null,
            },
            exitCode: 0,
          }),
        );
      }
    }

    // 9. Step 5 — 승격 후보 등록 진단 (--register-candidates opt-in 시에만 수행)
    let candidateRegistered: AutopilotReport['candidateRegistered'] = null;
    if (opts.registerCandidates) {
      const preCandOv = await client.request<ResearchOverviewDto>('GET', '/api/research/overview');
      if (preCandOv.data.riskHalted !== true) {
        const safeRun2Id = assertSafePathSegment(step2Run.id, 'runId');
        const candRes = await client.request<{
          candidate: {
            id: string;
            genomeId: string;
            eligible: boolean;
            primaryReason: string | null;
          };
        }>('POST', `/api/research/runs/${safeRun2Id}/candidates`, {
          genomeId: step2ChampionId,
        });
        candidateRegistered = {
          id: candRes.data.candidate.id,
          genomeId: candRes.data.candidate.genomeId,
          eligible: candRes.data.candidate.eligible,
          primaryReason: candRes.data.candidate.primaryReason ?? null,
        };
      }
    }

    const finalOv = await client.request<ResearchOverviewDto>('GET', '/api/research/overview');
    const nCumulativeAfter =
      typeof finalOv.data.nCumulative === 'number'
        ? finalOv.data.nCumulative
        : finalOv.data.counts?.trialsCumulative ?? nCumulativeBefore;

    const topStanding = arenaSession?.standings?.[0] ?? null;

    return await finalize(
      baseReport({
        datasetId: selectedDatasetId,
        datasetReason,
        status: 'COMPLETED',
        detail: `주간 연구 자동화 완료 (${opts.weekKey} · ${selectedDatasetId} · arena=${arenaSession?.id ?? 'none'}${arenaReused ? ' 재사용' : ''})`,
        nCumulativeBefore,
        nCumulativeAfter,
        observedReadiness,
        runIds,
        ablationCheckedGenomeIds,
        arenaId: arenaSession?.id ?? null,
        arenaReused,
        finalLedgerHash: arenaSession?.finalLedgerHash ?? null,
        championSummary: {
          evolutionGenomeId: step1ChampionId,
          guardrailGenomeId: step2ChampionId,
          arenaWinnerGenomeId: topStanding?.genomeId ?? null,
          arenaWinnerScore: topStanding?.totalScore ?? null,
        },
        candidateRegistered,
        exitCode: 0,
      }),
    );
  } finally {
    if (lockHandle) {
      await lockHandle.release();
    }
  }
}

async function runCliMain(argv: readonly string[]): Promise<void> {
  const wantsJson = argv.includes('--json');
  try {
    const opts = parseAutopilotArgs(argv);
    const report = await runResearchAutopilot(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(
        `[research-autopilot] status=${report.status} week=${report.weekKey} dataset=${report.datasetId ?? 'none'} ` +
          `nCumulative=${report.nCumulativeBefore ?? '-'}->${report.nCumulativeAfter ?? '-'} arena=${report.arenaId ?? 'none'} ` +
          `exit=${report.exitCode}\n${report.detail}\n`,
      );
    }
    process.exitCode = report.exitCode;
  } catch (err) {
    const exitCode = err instanceof AutopilotCliError ? err.exitCode : 1;
    const code = err instanceof AutopilotCliError ? err.code : 'AUTOPILOT_ERROR';
    const message = err instanceof Error ? err.message : String(err);
    if (wantsJson) {
      process.stdout.write(`${JSON.stringify({ ok: false, code, error: message, exitCode }, null, 2)}\n`);
    } else {
      process.stderr.write(`[research-autopilot] ERROR (${code}): ${message}\n`);
    }
    process.exitCode = exitCode;
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  void runCliMain(process.argv.slice(2));
}
