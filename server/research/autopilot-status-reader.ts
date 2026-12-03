/**
 * 정기 자동화 최신 리포트(`.local/research-autopilot-latest.json`) 읽기 전용 하드닝 리더(`server/research/autopilot-status-reader.ts`).
 * - 고정 경로 `path.join(path.dirname(workspaceDbPath), 'research-autopilot-latest.json')`만 조회한다.
 * - `:memory:` 또는 빈 워크스페이스 경로에서는 디스크 I/O 0건으로 즉시 `state: 'missing'`을 반환한다.
 * - `lstatSync` 선차단 → `openSync(O_RDONLY | O_NOFOLLOW | O_NONBLOCK)` → `fstatSync(fd)` → `readSync(fd)` → 닫기 전/후 `(dev, ino)` 재대조
 *   단일 fd 하드닝 읽기와 1 MiB 바이트 상한을 강제한다.
 * - `scripts/research-autopilot.ts`를 import하지 않고 독립 엄격 스키마(`research-autopilot-report/1`) 및 허용 필드 DTO만 추출한다.
 * - `baseUrl`, 원문 `errorMessage`, `campaignCheckpoints`, `registeredCandidates`, 로컬 절대경로·스택은 절대 노출하지 않는다.
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import path from 'node:path';
import { redactSecretsAndHostPaths } from './rsi-runs-reader.ts';

export const AUTOPILOT_REPORT_SCHEMA_VERSION = 'research-autopilot-report/1' as const;
export const AUTOPILOT_REPORT_FILENAME = 'research-autopilot-latest.json' as const;
export const AUTOPILOT_REPORT_MAX_BYTES = 1_048_576; // 1 MiB
export const AUTOPILOT_STALE_AFTER_DAYS = 10 as const;
export const AUTOPILOT_STALE_AFTER_MS = AUTOPILOT_STALE_AFTER_DAYS * 86_400_000; // 864,000,000ms

const MAX_DETAIL_CHARS = 300;
const MAX_REASON_CHARS = 240;
const MAX_NOTE_ITEMS = 5;
const MAX_NOTE_CHARS = 240;
const READ_CHUNK_BYTES = 65_536;

const WEEK_KEY_RE = /^\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])$/;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const SAFE_CODE_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const SAFE_HEX_HASH_RE = /^[A-Fa-f0-9]{8,128}$/;
const SAFE_ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

const ALLOWED_AUTOPILOT_STATUSES = [
  'IN_PROGRESS',
  'COMPLETED',
  'DRY_RUN_OK',
  'SKIPPED_SERVER_UNAVAILABLE',
  'SKIPPED_LOCK_HELD',
  'SKIPPED_ACTIVE_RUN_EXISTS',
  'SKIPPED_RISK_HALTED',
  'SKIPPED_OBSERVED_INSUFFICIENT',
  'SKIPPED_TRIAL_BUDGET_EXCEEDED',
  'SKIPPED_CONCURRENCY_LIMIT',
  'ARENA_CANCELLED',
  'ARENA_INCOMPLETE_STEP_LIMIT',
  'TIMEOUT_LEFT_RUNNING',
  'FAILED_CHECKPOINT_READ',
  'FAILED',
] as const;

const ALLOWED_STATUS_SET: ReadonlySet<string> = new Set(ALLOWED_AUTOPILOT_STATUSES);
const ALLOWED_DATASET_IDS: ReadonlySet<string> = new Set([
  'synthetic-regime-benchmark',
  'observed-daily-local',
]);
const ALLOWED_BUDGETS: ReadonlySet<string> = new Set(['quick', 'standard']);

export type AutopilotReportStatus = (typeof ALLOWED_AUTOPILOT_STATUSES)[number];
export type AutopilotStatusState = 'ok' | 'missing' | 'stale' | 'error';
export type AutopilotReadProbeStage = 'before_open' | 'after_open' | 'after_read' | 'after_close';

export interface AutopilotReadProbeContext {
  parentDir: string;
  filePath: string;
}

export interface AutopilotStatusReportDto {
  schemaVersion: typeof AUTOPILOT_REPORT_SCHEMA_VERSION;
  weekKey: string;
  generatedAt: string;
  status: AutopilotReportStatus;
  detail: string;
  errorCode: string | null;
  datasetId: 'synthetic-regime-benchmark' | 'observed-daily-local' | null;
  datasetReason: string;
  budget: 'quick' | 'standard';
  dryRun: boolean;
  exitCode: number;
  observedReadiness: {
    tradingDays: number;
    requiredForResearch: number;
    requiredForPromotion: number;
  } | null;
  actualTrialsDelta: number | null;
  nCumulativeBefore: number | null;
  nCumulativeAfter: number | null;
  step2SkippedReason: string | null;
  runIds: {
    evolution: string | null;
    guardrailInduction: string | null;
  };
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
    reused: boolean;
  } | null;
  notes: string[];
}

export interface AutopilotStatusResponse {
  state: AutopilotStatusState;
  staleAfterDays: typeof AUTOPILOT_STALE_AFTER_DAYS;
  checkedAt: string;
  ageHours: number | null;
  reason: string | null;
  report: AutopilotStatusReportDto | null;
}

export interface ReadAutopilotStatusOptions {
  workspaceDbPath: string;
  nowMs?: number;
  onProbeForTest?: (stage: AutopilotReadProbeStage, ctx: AutopilotReadProbeContext) => void;
}

interface InodeIdentity {
  dev: bigint;
  ino: bigint;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeDisplayText(
  raw: string,
  maxChars: number,
  extraSensitiveDirs: readonly string[] = [],
): string {
  let out = redactSecretsAndHostPaths(raw, extraSensitiveDirs);
  // HTTP/HTTPS/WS/FILE URL 마스킹(내부 주소·포트·쿼리 비노출)
  out = out.replace(/\b(?:https?|wss?|file):\/\/[^\s"'`<>)\]}]+/gi, '<redacted-url>');
  // 남은 제어 문자 제거 및 공백 정리
  out = out.replace(/[\0-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, ' ').trim();
  if (out.length > maxChars) {
    return `${out.slice(0, Math.max(1, maxChars - 1))}…`;
  }
  return out;
}

function toSafeIdOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!SAFE_ID_RE.test(trimmed) || trimmed.includes('..')) {
    return null;
  }
  return trimmed;
}

function toSafeCodeOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!SAFE_CODE_TOKEN_RE.test(trimmed) || trimmed.includes('..')) {
    return null;
  }
  return trimmed;
}

function toSafeHashOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!SAFE_HEX_HASH_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function toFiniteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toSafeNonNegIntOrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return value;
}

function verifyDirInode(dirPath: string, expected: InodeIdentity): boolean {
  try {
    const st = lstatSync(dirPath, { bigint: true, throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      return false;
    }
    return st.dev === expected.dev && st.ino === expected.ino;
  } catch {
    return false;
  }
}

function verifyParentLineage(
  absParentDir: string,
  realParentDir: string,
  expectedParent: InodeIdentity,
): boolean {
  if (!verifyDirInode(absParentDir, expectedParent)) {
    return false;
  }
  if (!verifyDirInode(realParentDir, expectedParent)) {
    return false;
  }
  try {
    return realpathSync(absParentDir) === realParentDir;
  } catch {
    return false;
  }
}

function verifyFilePathInode(filePath: string, expected: InodeIdentity): boolean {
  try {
    const st = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      return false;
    }
    return st.dev === expected.dev && st.ino === expected.ino;
  } catch {
    return false;
  }
}

function getErrnoCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return '';
}

interface HardenedFileReadResult {
  kind: 'ok' | 'missing' | 'error';
  reason: string | null;
  content: string | null;
  sensitiveDirs: string[];
}

/**
 * 단일 fd 하드닝 절차로 자동화 리포트 JSON을 최대 1 MiB 한도 내에서 읽는다.
 */
function readHardenedAutopilotReportFile(
  workspaceDbPath: string,
  onProbeForTest?: (stage: AutopilotReadProbeStage, ctx: AutopilotReadProbeContext) => void,
): HardenedFileReadResult {
  const absWorkspace = path.resolve(workspaceDbPath);
  const absParentDir = path.dirname(absWorkspace);
  const sensitiveDirs = [absParentDir];

  let parentStat;
  try {
    parentStat = lstatSync(absParentDir, { bigint: true, throwIfNoEntry: false });
  } catch (err) {
    const code = getErrnoCode(err);
    return {
      kind: 'error',
      reason: code === 'EACCES' || code === 'EPERM' ? 'PERMISSION_DENIED' : 'PARENT_STAT_FAILED',
      content: null,
      sensitiveDirs,
    };
  }
  if (!parentStat) {
    return { kind: 'missing', reason: 'REPORT_NOT_FOUND', content: null, sensitiveDirs };
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    return { kind: 'error', reason: 'UNSAFE_PARENT_DIR', content: null, sensitiveDirs };
  }
  const parentIdentity: InodeIdentity = { dev: parentStat.dev, ino: parentStat.ino };

  let realParentDir: string;
  try {
    realParentDir = realpathSync(absParentDir);
  } catch {
    return { kind: 'error', reason: 'UNSAFE_PARENT_DIR', content: null, sensitiveDirs };
  }
  if (realParentDir !== absParentDir) {
    sensitiveDirs.push(realParentDir);
  }
  if (!verifyParentLineage(absParentDir, realParentDir, parentIdentity)) {
    return { kind: 'error', reason: 'UNSAFE_PARENT_DIR', content: null, sensitiveDirs };
  }

  const filePath = path.join(realParentDir, AUTOPILOT_REPORT_FILENAME);
  if (path.dirname(filePath) !== realParentDir) {
    return { kind: 'error', reason: 'UNSAFE_REPORT_PATH', content: null, sensitiveDirs };
  }
  const probeCtx: AutopilotReadProbeContext = { parentDir: realParentDir, filePath };

  // ① 열기 전 lstatSync로 심볼릭 링크·비정규 파일·크기 초과 선차단 + (dev, ino) 기록
  let preStat;
  try {
    preStat = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  } catch (err) {
    const code = getErrnoCode(err);
    return {
      kind: 'error',
      reason: code === 'EACCES' || code === 'EPERM' ? 'PERMISSION_DENIED' : 'STAT_FAILED',
      content: null,
      sensitiveDirs,
    };
  }

  if (!preStat) {
    if (!verifyParentLineage(absParentDir, realParentDir, parentIdentity)) {
      return { kind: 'error', reason: 'PARENT_DIR_CHANGED', content: null, sensitiveDirs };
    }
    return { kind: 'missing', reason: 'REPORT_NOT_FOUND', content: null, sensitiveDirs };
  }
  if (preStat.isSymbolicLink()) {
    return { kind: 'error', reason: 'SYMLINK_REJECTED', content: null, sensitiveDirs };
  }
  if (!preStat.isFile()) {
    return { kind: 'error', reason: 'NON_REGULAR_FILE', content: null, sensitiveDirs };
  }
  if (preStat.size < 0n || preStat.size > BigInt(AUTOPILOT_REPORT_MAX_BYTES)) {
    return { kind: 'error', reason: 'REPORT_TOO_LARGE', content: null, sensitiveDirs };
  }

  const fileIdentity: InodeIdentity = { dev: preStat.dev, ino: preStat.ino };
  onProbeForTest?.('before_open', probeCtx);

  // ② O_RDONLY | O_NOFOLLOW | O_NONBLOCK 단일 fd 열기
  const openFlags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);

  let fd: number;
  try {
    fd = openSync(filePath, openFlags);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT' && verifyParentLineage(absParentDir, realParentDir, parentIdentity)) {
      return { kind: 'missing', reason: 'REPORT_NOT_FOUND', content: null, sensitiveDirs };
    }
    if (code === 'ELOOP') {
      return { kind: 'error', reason: 'SYMLINK_REJECTED', content: null, sensitiveDirs };
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return { kind: 'error', reason: 'PERMISSION_DENIED', content: null, sensitiveDirs };
    }
    return { kind: 'error', reason: 'OPEN_FAILED', content: null, sensitiveDirs };
  }

  let closed = false;
  const closeFdOnce = (): void => {
    if (closed) return;
    closed = true;
    try {
      closeSync(fd);
    } catch {
      // 닫기 예외 무시
    }
  };

  let rawText: string;
  try {
    // ③ fstatSync(fd)로 정규 파일·크기 <= 1 MiB·(dev, ino) 일치 재검증
    const fdStat = fstatSync(fd, { bigint: true });
    if (!fdStat.isFile()) {
      closeFdOnce();
      return { kind: 'error', reason: 'NON_REGULAR_FILE', content: null, sensitiveDirs };
    }
    if (fdStat.size < 0n || fdStat.size > BigInt(AUTOPILOT_REPORT_MAX_BYTES)) {
      closeFdOnce();
      return { kind: 'error', reason: 'REPORT_TOO_LARGE', content: null, sensitiveDirs };
    }
    if (fdStat.dev !== fileIdentity.dev || fdStat.ino !== fileIdentity.ino) {
      closeFdOnce();
      return { kind: 'error', reason: 'FILE_CHANGED_DURING_READ', content: null, sensitiveDirs };
    }

    onProbeForTest?.('after_open', probeCtx);

    if (
      !verifyParentLineage(absParentDir, realParentDir, parentIdentity) ||
      !verifyFilePathInode(filePath, fileIdentity)
    ) {
      closeFdOnce();
      return { kind: 'error', reason: 'FILE_CHANGED_DURING_READ', content: null, sensitiveDirs };
    }

    // ④ readSync로 EOF까지 읽고 1 MiB 초과 시 즉시 차단
    const chunks: Buffer[] = [];
    let totalRead = 0;
    const scratch = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    while (true) {
      const n = readSync(fd, scratch, 0, scratch.length, totalRead);
      if (n <= 0) break;
      totalRead += n;
      if (totalRead > AUTOPILOT_REPORT_MAX_BYTES) {
        scratch.fill(0);
        for (const c of chunks) c.fill(0);
        closeFdOnce();
        return { kind: 'error', reason: 'REPORT_TOO_LARGE', content: null, sensitiveDirs };
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    scratch.fill(0);

    // ⑤-a 닫기 전 fstatSync(fd) 및 lstatSync(filePath) (dev, ino) 재대조
    onProbeForTest?.('after_read', probeCtx);
    const postReadFdStat = fstatSync(fd, { bigint: true });
    if (
      !postReadFdStat.isFile() ||
      postReadFdStat.dev !== fileIdentity.dev ||
      postReadFdStat.ino !== fileIdentity.ino ||
      !verifyParentLineage(absParentDir, realParentDir, parentIdentity) ||
      !verifyFilePathInode(filePath, fileIdentity)
    ) {
      for (const c of chunks) c.fill(0);
      closeFdOnce();
      return { kind: 'error', reason: 'FILE_CHANGED_DURING_READ', content: null, sensitiveDirs };
    }

    rawText = totalRead === 0 ? '' : Buffer.concat(chunks, totalRead).toString('utf8');
  } catch {
    closeFdOnce();
    return { kind: 'error', reason: 'READ_FAILED', content: null, sensitiveDirs };
  } finally {
    closeFdOnce();
  }

  // ⑤-b 닫기 후 lstatSync(filePath) 및 상위 디렉터리 (dev, ino) 최종 재대조
  onProbeForTest?.('after_close', probeCtx);
  if (
    !verifyParentLineage(absParentDir, realParentDir, parentIdentity) ||
    !verifyFilePathInode(filePath, fileIdentity)
  ) {
    return { kind: 'error', reason: 'FILE_CHANGED_DURING_READ', content: null, sensitiveDirs };
  }

  return { kind: 'ok', reason: null, content: rawText, sensitiveDirs };
}

/**
 * 독립 엄격 스키마(`research-autopilot-report/1`)를 검증하고 허용 필드만 추출한다.
 * `baseUrl`, `errorMessage`, `campaignCheckpoints`, `registeredCandidates` 등 내부 필드는 절대 복사하지 않는다.
 */
function parseAndValidateAutopilotReport(
  raw: Record<string, unknown>,
  sensitiveDirs: readonly string[],
): { report: AutopilotStatusReportDto; generatedAtMs: number } | null {
  if (raw.schemaVersion !== AUTOPILOT_REPORT_SCHEMA_VERSION) {
    return null;
  }

  const weekKey = typeof raw.weekKey === 'string' ? raw.weekKey.trim() : '';
  if (!WEEK_KEY_RE.test(weekKey)) {
    return null;
  }

  const generatedAt = typeof raw.generatedAt === 'string' ? raw.generatedAt.trim() : '';
  const generatedAtMs = Date.parse(generatedAt);
  if (!SAFE_ISO_TIME_RE.test(generatedAt) || !Number.isFinite(generatedAtMs)) {
    return null;
  }

  const statusRaw = typeof raw.status === 'string' ? raw.status.trim() : '';
  if (!ALLOWED_STATUS_SET.has(statusRaw)) {
    return null;
  }
  const status = statusRaw as AutopilotReportStatus;

  const budgetRaw = typeof raw.budget === 'string' ? raw.budget.trim() : '';
  if (!ALLOWED_BUDGETS.has(budgetRaw)) {
    return null;
  }
  const budget = budgetRaw as 'quick' | 'standard';

  if (typeof raw.dryRun !== 'boolean') {
    return null;
  }
  if (
    typeof raw.exitCode !== 'number' ||
    !Number.isSafeInteger(raw.exitCode) ||
    raw.exitCode < 0 ||
    raw.exitCode > 255
  ) {
    return null;
  }

  let datasetId: 'synthetic-regime-benchmark' | 'observed-daily-local' | null = null;
  if (raw.datasetId !== null && raw.datasetId !== undefined) {
    if (typeof raw.datasetId !== 'string' || !ALLOWED_DATASET_IDS.has(raw.datasetId)) {
      return null;
    }
    datasetId = raw.datasetId as 'synthetic-regime-benchmark' | 'observed-daily-local';
  }

  const detail =
    typeof raw.detail === 'string'
      ? sanitizeDisplayText(raw.detail, MAX_DETAIL_CHARS, sensitiveDirs)
      : '';
  const datasetReason =
    typeof raw.datasetReason === 'string'
      ? sanitizeDisplayText(raw.datasetReason, MAX_REASON_CHARS, sensitiveDirs)
      : '';
  const errorCode = toSafeCodeOrNull(raw.errorCode);
  const step2SkippedReason =
    typeof raw.step2SkippedReason === 'string' && raw.step2SkippedReason.trim().length > 0
      ? sanitizeDisplayText(raw.step2SkippedReason, MAX_REASON_CHARS, sensitiveDirs)
      : null;

  let observedReadiness: AutopilotStatusReportDto['observedReadiness'] = null;
  if (raw.observedReadiness !== null && raw.observedReadiness !== undefined) {
    if (!isPlainRecord(raw.observedReadiness)) {
      return null;
    }
    const tradingDays = toSafeNonNegIntOrNull(raw.observedReadiness.tradingDays);
    const requiredForResearch = toSafeNonNegIntOrNull(raw.observedReadiness.requiredForResearch);
    const requiredForPromotion = toSafeNonNegIntOrNull(raw.observedReadiness.requiredForPromotion);
    if (tradingDays === null || requiredForResearch === null || requiredForPromotion === null) {
      return null;
    }
    observedReadiness = { tradingDays, requiredForResearch, requiredForPromotion };
  }

  const actualTrialsDelta = toSafeNonNegIntOrNull(raw.actualTrialsDelta);
  const nCumulativeBefore = toSafeNonNegIntOrNull(raw.nCumulativeBefore);
  const nCumulativeAfter = toSafeNonNegIntOrNull(raw.nCumulativeAfter);

  const runIdsRaw = isPlainRecord(raw.runIds) ? raw.runIds : null;
  const runIds = {
    evolution: runIdsRaw ? toSafeIdOrNull(runIdsRaw.evolution) : null,
    guardrailInduction: runIdsRaw ? toSafeIdOrNull(runIdsRaw.guardrailInduction) : null,
  };

  const arenaId = toSafeIdOrNull(raw.arenaId);
  const arenaReused = typeof raw.arenaReused === 'boolean' ? raw.arenaReused : false;
  const finalLedgerHash = toSafeHashOrNull(raw.finalLedgerHash);

  const champRaw = isPlainRecord(raw.championSummary) ? raw.championSummary : null;
  const championSummary = {
    evolutionGenomeId: champRaw ? toSafeIdOrNull(champRaw.evolutionGenomeId) : null,
    guardrailGenomeId: champRaw ? toSafeIdOrNull(champRaw.guardrailGenomeId) : null,
    arenaWinnerGenomeId: champRaw ? toSafeIdOrNull(champRaw.arenaWinnerGenomeId) : null,
    arenaWinnerScore: champRaw ? toFiniteNumberOrNull(champRaw.arenaWinnerScore) : null,
  };

  let candidateRegistered: AutopilotStatusReportDto['candidateRegistered'] = null;
  if (raw.candidateRegistered !== null && raw.candidateRegistered !== undefined) {
    if (!isPlainRecord(raw.candidateRegistered)) {
      return null;
    }
    const candId = toSafeIdOrNull(raw.candidateRegistered.id);
    const candGenomeId = toSafeIdOrNull(raw.candidateRegistered.genomeId);
    if (candId && candGenomeId && typeof raw.candidateRegistered.eligible === 'boolean') {
      candidateRegistered = {
        id: candId,
        genomeId: candGenomeId,
        eligible: raw.candidateRegistered.eligible,
        primaryReason: toSafeCodeOrNull(raw.candidateRegistered.primaryReason),
        reused: typeof raw.candidateRegistered.reused === 'boolean' ? raw.candidateRegistered.reused : false,
      };
    }
  }

  const notes: string[] = [];
  if (Array.isArray(raw.notes)) {
    for (const item of raw.notes) {
      if (notes.length >= MAX_NOTE_ITEMS) break;
      if (typeof item !== 'string') continue;
      const cleaned = sanitizeDisplayText(item, MAX_NOTE_CHARS, sensitiveDirs);
      if (cleaned.length > 0) {
        notes.push(cleaned);
      }
    }
  }

  return {
    generatedAtMs,
    report: {
      schemaVersion: AUTOPILOT_REPORT_SCHEMA_VERSION,
      weekKey,
      generatedAt,
      status,
      detail,
      errorCode,
      datasetId,
      datasetReason,
      budget,
      dryRun: raw.dryRun,
      exitCode: raw.exitCode,
      observedReadiness,
      actualTrialsDelta,
      nCumulativeBefore,
      nCumulativeAfter,
      step2SkippedReason,
      runIds,
      arenaId,
      arenaReused,
      finalLedgerHash,
      championSummary,
      candidateRegistered,
      notes,
    },
  };
}

/**
 * 워크스페이스 DB 경로와 동일 디렉터리의 `research-autopilot-latest.json`을 읽기 전용으로 조회한다.
 */
export function readAutopilotStatus(options: ReadAutopilotStatusOptions): AutopilotStatusResponse {
  const nowMs =
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const checkedAt = new Date(nowMs).toISOString();

  const rawWsPath = typeof options.workspaceDbPath === 'string' ? options.workspaceDbPath.trim() : '';
  if (rawWsPath.length === 0 || rawWsPath === ':memory:') {
    return {
      state: 'missing',
      staleAfterDays: AUTOPILOT_STALE_AFTER_DAYS,
      checkedAt,
      ageHours: null,
      reason: 'IN_MEMORY_WORKSPACE',
      report: null,
    };
  }

  const fileRes = readHardenedAutopilotReportFile(rawWsPath, options.onProbeForTest);
  if (fileRes.kind === 'missing') {
    return {
      state: 'missing',
      staleAfterDays: AUTOPILOT_STALE_AFTER_DAYS,
      checkedAt,
      ageHours: null,
      reason: fileRes.reason,
      report: null,
    };
  }
  if (fileRes.kind === 'error' || fileRes.content === null) {
    return {
      state: 'error',
      staleAfterDays: AUTOPILOT_STALE_AFTER_DAYS,
      checkedAt,
      ageHours: null,
      reason: fileRes.reason ?? 'READ_FAILED',
      report: null,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(fileRes.content);
  } catch {
    return {
      state: 'error',
      staleAfterDays: AUTOPILOT_STALE_AFTER_DAYS,
      checkedAt,
      ageHours: null,
      reason: 'INVALID_JSON',
      report: null,
    };
  }

  if (!isPlainRecord(parsedJson)) {
    return {
      state: 'error',
      staleAfterDays: AUTOPILOT_STALE_AFTER_DAYS,
      checkedAt,
      ageHours: null,
      reason: 'INVALID_SCHEMA',
      report: null,
    };
  }

  const validated = parseAndValidateAutopilotReport(parsedJson, fileRes.sensitiveDirs);
  if (!validated) {
    return {
      state: 'error',
      staleAfterDays: AUTOPILOT_STALE_AFTER_DAYS,
      checkedAt,
      ageHours: null,
      reason: 'INVALID_SCHEMA',
      report: null,
    };
  }

  const ageMs = nowMs - validated.generatedAtMs;
  const ageHours = Math.max(0, Number((ageMs / 3_600_000).toFixed(2)));
  const isStale = ageMs > AUTOPILOT_STALE_AFTER_MS;

  return {
    state: isStale ? 'stale' : 'ok',
    staleAfterDays: AUTOPILOT_STALE_AFTER_DAYS,
    checkedAt,
    ageHours,
    reason: isStale ? 'STALE_REPORT' : null,
    report: validated.report,
  };
}
