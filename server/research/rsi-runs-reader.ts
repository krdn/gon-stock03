/**
 * 로컬 `bwrap` `rsi-runner.mjs` 실행 결과 읽기 전용 파서(`server/research/rsi-runs-reader.ts`).
 * - 주입된 `rsiDir` 또는 기본 홈 하위 `.local/state/gon-orca-bots/rsi` 경로만 조회한다.
 * - `summary.json`, `lock.json`(`program.lock.json` 포함), `ledger.jsonl` 간 `project` 표식을 전수 대조해
 *   서로 상충하거나 `'krdn/gon-stock03'`이 아니면 즉시 배제한다.
 * - 원문 `digest` 자유 텍스트나 `hypothesis` 원문을 절대 반환하지 않고 구조화된 허용 필드만 반환한다.
 * - `lstatSync` 선차단 -> `openSync(O_RDONLY | O_NOFOLLOW | O_NONBLOCK)` -> `fstatSync(fd)` -> `readSync(fd)` -> `closeSync(fd)`
 *   단일 fd 읽기와 `opendirSync` 스트리밍 열거 상한(최대 100개 엔트리) · 최대 20개 run · 총 4 MiB 바이트 예산을 강제한다.
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TARGET_RSI_PROJECT = 'krdn/gon-stock03';
export const MAX_RSI_ENUMERATED_ENTRIES = 100;
export const MAX_RSI_SCAN_DIRS = 20;
export const MAX_RSI_TOTAL_READ_BYTES = 4 * 1024 * 1024;

const SAFE_STRUCTURED_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const SAFE_CODE_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const SAFE_METRIC_KEY_RE = /^[A-Za-z0-9_]{1,64}$/;
const SAFE_ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}[T ][0-9:.+-Z]{5,32}$/;

export interface ExternalRsiStepSummary {
  iteration: number;
  action: string;
  reasonCode: string | null;
  trainScore: number | null;
  holdoutScore: number | null;
}

export interface ExternalRsiRunEntry {
  runId: string;
  status: string;
  lineageId: string | null;
  baselineTrainScore: number | null;
  bestTrainScore: number | null;
  baselineHoldoutScore: number | null;
  bestHoldoutScore: number | null;
  keptCount: number;
  revertedCount: number;
  errorCount: number;
  verified: boolean;
  createdAt: string | null;
  metricDeltas: Record<string, number>;
  steps: ExternalRsiStepSummary[];
}

export interface RsiReadTraversalStats {
  enumeratedEntries: number;
  scannedDirs: number;
  bytesRead: number;
}

export type RsiReadProbeStage = 'before_open' | 'after_open' | 'after_read';

export interface RsiReadProbeContext {
  rootDir: string;
  runDir: string;
  entryName: string;
  fileName: string;
  filePath: string;
}

interface InodeIdentity {
  dev: bigint;
  ino: bigint;
}

interface RunLineageIdentity {
  absRootDir: string;
  realRootDir: string;
  rootIdentity: InodeIdentity;
  candidateRunDir: string;
  realRunDir: string;
  runIdentity: InodeIdentity;
  entryName: string;
  onProbeForTest?: (stage: RsiReadProbeStage, ctx: RsiReadProbeContext) => void;
}

interface TraversalBudget {
  remainingBytes: number;
  bytesRead: number;
}

function isStrictlyInsideDir(targetPath: string, baseDir: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 문자열 내 비밀 토큰 패턴 및 호스트 파일시스템 절대 경로를 마스킹한다.
 */
export function redactSecretsAndHostPaths(
  raw: string,
  extraSensitiveDirs: readonly string[] = [],
): string {
  let out = raw;

  const homeDir = os.homedir();
  const tmpDir = os.tmpdir();
  for (const dir of [...extraSensitiveDirs, homeDir, tmpDir]) {
    if (typeof dir === 'string' && dir.length > 1 && dir !== '/') {
      out = out.split(dir).join('<redacted-path>');
    }
  }

  out = out.replace(
    /(?:\/(?:home|Users|root|tmp|var|opt|etc|private|mnt|srv)\/[^\s"'`:,;)\]}]+|[A-Za-z]:\\[^\s"'`:,;)\]}]+)/g,
    '<redacted-path>',
  );

  out = out.replace(
    /\b(KIS_APP_KEY|KIS_APP_SECRET|KIS_ACCESS_TOKEN|INFISICAL_TOKEN|INFISICAL_CLIENT_ID|INFISICAL_CLIENT_SECRET|DATABASE_URL|API_KEY|APP_SECRET|ACCESS_TOKEN|SECRET_KEY|PRIVATE_KEY|PASSWORD|PASSWD|AUTHORIZATION)\s*([:=])\s*([^\s"',;)\]}]+)/gi,
    '$1$2[REDACTED]',
  );

  out = out.replace(
    /"(secret|token|password|apiKey|appSecret|appKey|accessToken|clientSecret)"\s*:\s*"[^"]*"/gi,
    '"$1":"[REDACTED]"',
  );

  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
  out = out.replace(
    /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|st\.[A-Za-z0-9._-]{16,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g,
    '[REDACTED]',
  );
  out = out.replace(/\b(?:postgres(?:ql)?|mysql|redis|mongodb):\/\/[^\s"']+/gi, '[REDACTED]');

  return out;
}

function verifyDirectoryInodeIdentity(dirPath: string, expected: InodeIdentity): boolean {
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

function verifyRootDirectoryIdentity(
  absRootDir: string,
  realRootDir: string,
  expectedRoot: InodeIdentity,
): boolean {
  if (!verifyDirectoryInodeIdentity(absRootDir, expectedRoot)) {
    return false;
  }
  if (!verifyDirectoryInodeIdentity(realRootDir, expectedRoot)) {
    return false;
  }
  try {
    return realpathSync(absRootDir) === realRootDir;
  } catch {
    return false;
  }
}

function verifyRunLineageIdentity(lineage: RunLineageIdentity): boolean {
  if (
    !verifyRootDirectoryIdentity(
      lineage.absRootDir,
      lineage.realRootDir,
      lineage.rootIdentity,
    )
  ) {
    return false;
  }
  if (!verifyDirectoryInodeIdentity(lineage.candidateRunDir, lineage.runIdentity)) {
    return false;
  }
  if (!verifyDirectoryInodeIdentity(lineage.realRunDir, lineage.runIdentity)) {
    return false;
  }
  try {
    const currentRealSub = realpathSync(lineage.candidateRunDir);
    if (
      currentRealSub !== lineage.realRunDir ||
      !isStrictlyInsideDir(currentRealSub, lineage.realRootDir)
    ) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

function verifyPathMatchesFdIdentity(filePath: string, fdIdentity: InodeIdentity): boolean {
  try {
    const pathStat = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!pathStat || pathStat.isSymbolicLink() || !pathStat.isFile()) {
      return false;
    }
    return pathStat.dev === fdIdentity.dev && pathStat.ino === fdIdentity.ino;
  } catch {
    return false;
  }
}

/**
 * 특수 파일(FIFO·소켓·디바이스·심링크·디렉터리) 블로킹 및 상위 디렉터리/파일 교체 TOCTOU를 원천 차단하며
 * 단일 파일 디스크립터로 정규 텍스트 파일을 예산 한도 내에서 읽는다.
 * - `openSync` 직전, `openSync` + `fstatSync(fd)` 직후, `readSync(fd)` 직후 세 시점 모두
 *   루트 디렉터리·run 하위 디렉터리의 `lstatSync` `(dev, ino)`(`isDirectory()`)와
 *   대상 파일 `lstatSync(filePath)` `(dev, ino)` ↔ `fstatSync(fd)` `(dev, ino)` 동일성을 대조한다.
 */
function readSingleFdBoundedText(
  lineage: RunLineageIdentity,
  fileName: string,
  budget: TraversalBudget,
): { exists: boolean; ok: boolean; content: string | null } {
  if (
    !fileName ||
    fileName.includes('..') ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes('\0')
  ) {
    return { exists: true, ok: false, content: null };
  }

  // 1) openSync 직전 상위 루트·run 디렉터리 (dev, ino) 및 isDirectory() 검증
  if (!verifyRunLineageIdentity(lineage)) {
    return { exists: true, ok: false, content: null };
  }

  const filePath = path.join(lineage.realRunDir, fileName);
  const probeCtx: RsiReadProbeContext = {
    rootDir: lineage.realRootDir,
    runDir: lineage.candidateRunDir,
    entryName: lineage.entryName,
    fileName,
    filePath,
  };

  // 2) openSync 직전 대상 파일 lstatSync 선차단(미존재/심링크/비정규 파일/예산 초과 즉시 거부)
  let preStat;
  try {
    preStat = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  } catch {
    return { exists: true, ok: false, content: null };
  }
  if (!preStat) {
    if (!verifyRunLineageIdentity(lineage)) {
      return { exists: true, ok: false, content: null };
    }
    return { exists: false, ok: true, content: null };
  }
  if (
    preStat.isSymbolicLink() ||
    !preStat.isFile() ||
    preStat.size < 0n ||
    preStat.size > BigInt(budget.remainingBytes)
  ) {
    return { exists: true, ok: false, content: null };
  }

  lineage.onProbeForTest?.('before_open', probeCtx);

  const openFlags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);

  let fd: number;
  try {
    fd = openSync(filePath, openFlags);
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code)
        : '';
    if (code === 'ENOENT' && verifyRunLineageIdentity(lineage)) {
      return { exists: false, ok: true, content: null };
    }
    return { exists: true, ok: false, content: null };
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

  try {
    // 3) openSync 직후 fstatSync(fd) + 상위 디렉터리 및 lstatSync(filePath) <-> fstatSync(fd) (dev, ino) 재대조
    const st = fstatSync(fd, { bigint: true });
    if (
      !st.isFile() ||
      st.size < 0n ||
      st.size > BigInt(budget.remainingBytes) ||
      st.dev !== preStat.dev ||
      st.ino !== preStat.ino
    ) {
      closeFdOnce();
      return { exists: true, ok: false, content: null };
    }

    const expectedFdIdentity: InodeIdentity = { dev: st.dev, ino: st.ino };
    lineage.onProbeForTest?.('after_open', probeCtx);

    if (
      !verifyRunLineageIdentity(lineage) ||
      !verifyPathMatchesFdIdentity(filePath, expectedFdIdentity)
    ) {
      closeFdOnce();
      return { exists: true, ok: false, content: null };
    }

    const targetSize = Number(st.size);
    const buf = targetSize > 0 ? Buffer.allocUnsafe(targetSize) : Buffer.alloc(0);
    let offset = 0;
    while (offset < targetSize) {
      const bytesRead = readSync(fd, buf, offset, targetSize - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      budget.remainingBytes -= bytesRead;
      budget.bytesRead += bytesRead;
      if (budget.remainingBytes < 0) {
        buf.fill(0);
        closeFdOnce();
        return { exists: true, ok: false, content: null };
      }
    }

    // 4) 읽기 직후 상위 디렉터리 및 lstatSync(filePath) <-> fstatSync(fd) (dev, ino) 최종 재대조
    lineage.onProbeForTest?.('after_read', probeCtx);

    const postReadFdStat = fstatSync(fd, { bigint: true });
    if (
      !postReadFdStat.isFile() ||
      postReadFdStat.dev !== expectedFdIdentity.dev ||
      postReadFdStat.ino !== expectedFdIdentity.ino ||
      !verifyRunLineageIdentity(lineage) ||
      !verifyPathMatchesFdIdentity(filePath, expectedFdIdentity)
    ) {
      buf.fill(0);
      closeFdOnce();
      return { exists: true, ok: false, content: null };
    }

    return {
      exists: true,
      ok: true,
      content: targetSize === 0 ? '' : buf.subarray(0, offset).toString('utf8'),
    };
  } catch {
    closeFdOnce();
    return { exists: true, ok: false, content: null };
  } finally {
    closeFdOnce();
  }
}

function toFiniteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toSafeIdOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!SAFE_STRUCTURED_ID_RE.test(trimmed) || trimmed.includes('..')) {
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

function toSafeTimestampOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return SAFE_ISO_TIME_RE.test(trimmed) ? trimmed : null;
}

function parsePlainJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 손상 JSON 거부
  }
  return null;
}

function extractLockProject(lockObj: Record<string, unknown>): {
  valid: boolean;
  project: string | null;
} {
  const topProject = typeof lockObj.project === 'string' ? lockObj.project : null;
  const contractObj =
    typeof lockObj.contract === 'object' && lockObj.contract !== null && !Array.isArray(lockObj.contract)
      ? (lockObj.contract as Record<string, unknown>)
      : null;
  const contractProject =
    contractObj && typeof contractObj.project === 'string' ? contractObj.project : null;

  if (topProject !== null && contractProject !== null && topProject !== contractProject) {
    return { valid: false, project: null };
  }
  const resolved = topProject ?? contractProject;
  return { valid: resolved !== null, project: resolved };
}

function parseSingleRunDirectory(
  lineage: RunLineageIdentity,
  fallbackName: string,
  budget: TraversalBudget,
): ExternalRsiRunEntry | null {
  if (!verifyRunLineageIdentity(lineage)) return null;

  const summaryRes = readSingleFdBoundedText(lineage, 'summary.json', budget);
  if (!summaryRes.ok) return null;

  const lockRes = readSingleFdBoundedText(lineage, 'lock.json', budget);
  if (!lockRes.ok) return null;

  const progLockRes = readSingleFdBoundedText(lineage, 'program.lock.json', budget);
  if (!progLockRes.ok) return null;

  const ledgerRes = readSingleFdBoundedText(lineage, 'ledger.jsonl', budget);
  if (!ledgerRes.ok) return null;

  if (!verifyRunLineageIdentity(lineage)) return null;

  if (!summaryRes.exists && !ledgerRes.exists) {
    return null;
  }

  const declaredProjects: string[] = [];

  let summaryObj: Record<string, unknown> | null = null;
  if (summaryRes.exists) {
    summaryObj = parsePlainJsonObject(summaryRes.content ?? '');
    if (!summaryObj) return null;
    const summaryProject = typeof summaryObj.project === 'string' ? summaryObj.project : null;
    if (summaryProject !== TARGET_RSI_PROJECT) {
      return null;
    }
    declaredProjects.push(summaryProject);
  }

  let lockObj: Record<string, unknown> | null = null;
  if (lockRes.exists) {
    const parsedLock = parsePlainJsonObject(lockRes.content ?? '');
    if (!parsedLock) return null;
    const lp = extractLockProject(parsedLock);
    if (!lp.valid || lp.project !== TARGET_RSI_PROJECT) {
      return null;
    }
    declaredProjects.push(lp.project);
    lockObj = parsedLock;
  }

  if (progLockRes.exists) {
    const parsedProgLock = parsePlainJsonObject(progLockRes.content ?? '');
    if (!parsedProgLock) return null;
    const plp = extractLockProject(parsedProgLock);
    if (!plp.valid || plp.project !== TARGET_RSI_PROJECT) {
      return null;
    }
    declaredProjects.push(plp.project);
    if (!lockObj) lockObj = parsedProgLock;
  }

  const ledgerRecords: Array<Record<string, unknown>> = [];
  if (ledgerRes.exists) {
    const ledgerProjectSet = new Set<string>();
    for (const line of (ledgerRes.content ?? '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const rec = parsePlainJsonObject(trimmed);
      if (!rec) return null;
      if ('project' in rec) {
        if (typeof rec.project !== 'string' || rec.project !== TARGET_RSI_PROJECT) {
          return null;
        }
        ledgerProjectSet.add(rec.project);
      }
      ledgerRecords.push(rec);
    }
    if (ledgerProjectSet.size !== 1 || !ledgerProjectSet.has(TARGET_RSI_PROJECT)) {
      return null;
    }
    declaredProjects.push(TARGET_RSI_PROJECT);
  }

  if (
    declaredProjects.length === 0 ||
    declaredProjects.some((proj) => proj !== TARGET_RSI_PROJECT)
  ) {
    return null;
  }

  const startRec = ledgerRecords.find((r) => r.type === 'run_start') ?? null;
  const endRec = ledgerRecords.find((r) => r.type === 'run_end') ?? null;
  const iterRecs = ledgerRecords.filter((r) => r.type === 'iteration');

  const baselineObj =
    startRec && typeof startRec.baseline === 'object' && startRec.baseline !== null
      ? (startRec.baseline as Record<string, unknown>)
      : null;

  const steps: ExternalRsiStepSummary[] = iterRecs.map((rec, idx) => {
    const scores =
      typeof rec.scores === 'object' && rec.scores !== null
        ? (rec.scores as Record<string, unknown>)
        : null;
    const rawIter = toFiniteOrNull(rec.iteration);
    const iteration =
      rawIter !== null && Number.isInteger(rawIter) && rawIter >= 0 ? rawIter : idx + 1;
    const action = toSafeCodeOrNull(rec.action)?.toUpperCase() ?? 'UNKNOWN';
    const reasonCode = toSafeCodeOrNull(rec.reasonCode);
    const trainScore = toFiniteOrNull(scores?.trainAfter ?? scores?.train ?? rec.trainScore);
    const holdoutScore = toFiniteOrNull(scores?.holdout ?? rec.holdoutScore);
    return {
      iteration,
      action,
      reasonCode,
      trainScore,
      holdoutScore,
    };
  });

  const baselineTrainScore =
    toFiniteOrNull(summaryObj?.baselineTrainScore) ??
    toFiniteOrNull(summaryObj?.initialScore) ??
    toFiniteOrNull(endRec?.initialScore) ??
    toFiniteOrNull(baselineObj?.train);

  const keptStepTrainScores = steps
    .filter((s) => s.action === 'KEEP' && s.trainScore !== null)
    .map((s) => s.trainScore as number);
  const maxStepTrain =
    keptStepTrainScores.length > 0 ? Math.max(...keptStepTrainScores) : null;

  const bestTrainScore =
    toFiniteOrNull(summaryObj?.bestTrainScore) ??
    toFiniteOrNull(summaryObj?.finalScore) ??
    toFiniteOrNull(endRec?.finalScore) ??
    (baselineTrainScore !== null && maxStepTrain !== null
      ? Math.max(baselineTrainScore, maxStepTrain)
      : maxStepTrain ?? baselineTrainScore);

  const baselineHoldoutScore =
    toFiniteOrNull(summaryObj?.baselineHoldoutScore) ??
    toFiniteOrNull(summaryObj?.initialHoldoutScore) ??
    toFiniteOrNull(endRec?.initialHoldoutScore) ??
    toFiniteOrNull(baselineObj?.holdout);

  const keptStepHoldouts = steps
    .filter((s) => s.action === 'KEEP' && s.holdoutScore !== null)
    .map((s) => s.holdoutScore as number);
  const lastKeptHoldout =
    keptStepHoldouts.length > 0 ? keptStepHoldouts[keptStepHoldouts.length - 1]! : null;

  const bestHoldoutScore =
    toFiniteOrNull(summaryObj?.bestHoldoutScore) ??
    toFiniteOrNull(summaryObj?.finalHoldoutScore) ??
    toFiniteOrNull(endRec?.finalHoldoutScore) ??
    lastKeptHoldout ??
    baselineHoldoutScore;

  const keptCount = Math.max(
    0,
    Math.floor(
      toFiniteOrNull(summaryObj?.keptCount) ??
        toFiniteOrNull(endRec?.keptCount) ??
        steps.filter((s) => s.action === 'KEEP').length,
    ),
  );

  const revertedCount = Math.max(
    0,
    Math.floor(
      toFiniteOrNull(summaryObj?.revertedCount) ??
        toFiniteOrNull(endRec?.revertedCount) ??
        steps.filter((s) => s.action !== 'KEEP' && s.action !== 'ERROR').length,
    ),
  );

  const errorCount = Math.max(
    0,
    Math.floor(
      toFiniteOrNull(summaryObj?.errorCount) ??
        toFiniteOrNull(endRec?.errorCount) ??
        steps.filter((s) => s.action === 'ERROR').length,
    ),
  );

  const rawStatus = toSafeCodeOrNull(
    summaryObj?.status ?? endRec?.status ?? summaryObj?.stopReason ?? endRec?.stopReason,
  );
  const status = rawStatus
    ? rawStatus.toUpperCase()
    : endRec || summaryObj?.endedAt
      ? 'COMPLETED'
      : 'IN_PROGRESS';

  const verified =
    typeof summaryObj?.verified === 'boolean'
      ? summaryObj.verified
      : typeof endRec?.verified === 'boolean'
        ? endRec.verified
        : steps.some((s) => s.action === 'KEEP' && s.reasonCode === 'SCORE_IMPROVED_AND_VERIFIED') ||
          (errorCount === 0 && (endRec !== null || summaryObj?.endedAt !== undefined));

  const createdAt = toSafeTimestampOrNull(
    summaryObj?.createdAt ??
      summaryObj?.startedAt ??
      startRec?.startedAtKst ??
      startRec?.startedAt ??
      endRec?.endedAtKst ??
      endRec?.endedAt,
  );

  const metricDeltas: Record<string, number> = {};
  if (baselineTrainScore !== null && bestTrainScore !== null) {
    metricDeltas.trainDelta = Number((bestTrainScore - baselineTrainScore).toFixed(4));
  }
  if (baselineHoldoutScore !== null && bestHoldoutScore !== null) {
    metricDeltas.holdoutDelta = Number((bestHoldoutScore - baselineHoldoutScore).toFixed(4));
  }
  const rawDeltas =
    (summaryObj && typeof summaryObj.metricDeltas === 'object' && summaryObj.metricDeltas !== null
      ? (summaryObj.metricDeltas as Record<string, unknown>)
      : null) ??
    (endRec && typeof endRec.metricDeltas === 'object' && endRec.metricDeltas !== null
      ? (endRec.metricDeltas as Record<string, unknown>)
      : null);
  if (rawDeltas && !Array.isArray(rawDeltas)) {
    for (const [k, v] of Object.entries(rawDeltas)) {
      if (SAFE_METRIC_KEY_RE.test(k) && typeof v === 'number' && Number.isFinite(v)) {
        metricDeltas[k] = v;
      }
    }
  }

  const runId =
    toSafeIdOrNull(summaryObj?.runId ?? lockObj?.runId ?? startRec?.runId) ??
    toSafeIdOrNull(fallbackName);
  if (!runId) {
    return null;
  }

  const lineageId = toSafeIdOrNull(
    summaryObj?.lineageId ?? startRec?.lineageId ?? endRec?.lineageId,
  );

  return {
    runId,
    status,
    lineageId,
    baselineTrainScore,
    bestTrainScore,
    baselineHoldoutScore,
    bestHoldoutScore,
    keptCount,
    revertedCount,
    errorCount,
    verified,
    createdAt,
    metricDeltas,
    steps,
  };
}

/**
 * 로컬 `bwrap` RSI 등반 기록 디렉터리에서 `krdn/gon-stock03` 항목만 안전 파싱해 반환한다.
 */
export function readLocalRsiRuns(
  options: {
    rsiDir?: string;
    onStats?: (stats: RsiReadTraversalStats) => void;
    onProbeForTest?: (stage: RsiReadProbeStage, ctx: RsiReadProbeContext) => void;
  } = {},
): ExternalRsiRunEntry[] {
  const configuredDir =
    options.rsiDir && options.rsiDir.trim().length > 0
      ? options.rsiDir.trim()
      : path.join(os.homedir(), '.local', 'state', 'gon-orca-bots', 'rsi');

  const absBase = path.resolve(configuredDir);
  const baseStat = lstatSync(absBase, { bigint: true, throwIfNoEntry: false });
  if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    options.onStats?.({ enumeratedEntries: 0, scannedDirs: 0, bytesRead: 0 });
    return [];
  }
  const rootIdentity: InodeIdentity = { dev: baseStat.dev, ino: baseStat.ino };

  let realBase: string;
  try {
    realBase = realpathSync(absBase);
  } catch {
    options.onStats?.({ enumeratedEntries: 0, scannedDirs: 0, bytesRead: 0 });
    return [];
  }
  if (!verifyRootDirectoryIdentity(absBase, realBase, rootIdentity)) {
    options.onStats?.({ enumeratedEntries: 0, scannedDirs: 0, bytesRead: 0 });
    return [];
  }

  let dir;
  try {
    dir = opendirSync(realBase);
  } catch {
    options.onStats?.({ enumeratedEntries: 0, scannedDirs: 0, bytesRead: 0 });
    return [];
  }

  const candidateEntryNames: string[] = [];
  let enumeratedEntries = 0;
  try {
    while (enumeratedEntries < MAX_RSI_ENUMERATED_ENTRIES) {
      const entry = dir.readSync();
      if (entry === null) {
        break;
      }
      enumeratedEntries += 1;
      if (
        Boolean(entry.name) &&
        !entry.name.startsWith('.') &&
        !entry.name.includes('..') &&
        !entry.name.includes('/') &&
        !entry.name.includes('\\') &&
        !entry.isSymbolicLink() &&
        entry.isDirectory()
      ) {
        candidateEntryNames.push(entry.name);
      }
    }
  } catch {
    options.onStats?.({ enumeratedEntries, scannedDirs: 0, bytesRead: 0 });
    return [];
  } finally {
    try {
      dir.closeSync();
    } catch {
      // 디렉터리 핸들 닫기 예외 무시
    }
  }

  candidateEntryNames.sort((a, b) => b.localeCompare(a));

  const budget: TraversalBudget = {
    remainingBytes: MAX_RSI_TOTAL_READ_BYTES,
    bytesRead: 0,
  };
  let scannedDirs = 0;
  const results: ExternalRsiRunEntry[] = [];

  for (const entryName of candidateEntryNames) {
    if (scannedDirs >= MAX_RSI_SCAN_DIRS || budget.remainingBytes <= 0) {
      break;
    }
    if (!verifyRootDirectoryIdentity(absBase, realBase, rootIdentity)) {
      options.onStats?.({ enumeratedEntries, scannedDirs, bytesRead: budget.bytesRead });
      return [];
    }

    const candidateSub = path.join(realBase, entryName);
    const subStat = lstatSync(candidateSub, { bigint: true, throwIfNoEntry: false });
    if (!subStat || subStat.isSymbolicLink() || !subStat.isDirectory()) {
      continue;
    }
    const runIdentity: InodeIdentity = { dev: subStat.dev, ino: subStat.ino };

    let realSub: string;
    try {
      realSub = realpathSync(candidateSub);
    } catch {
      continue;
    }
    if (
      !isStrictlyInsideDir(realSub, realBase) ||
      !verifyDirectoryInodeIdentity(realSub, runIdentity)
    ) {
      continue;
    }

    scannedDirs += 1;
    const lineage: RunLineageIdentity = {
      absRootDir: absBase,
      realRootDir: realBase,
      rootIdentity,
      candidateRunDir: candidateSub,
      realRunDir: realSub,
      runIdentity,
      entryName,
      onProbeForTest: options.onProbeForTest,
    };
    const parsed = parseSingleRunDirectory(lineage, entryName, budget);
    if (!verifyRootDirectoryIdentity(absBase, realBase, rootIdentity)) {
      options.onStats?.({ enumeratedEntries, scannedDirs, bytesRead: budget.bytesRead });
      return [];
    }
    if (parsed) {
      results.push(parsed);
    }
  }

  options.onStats?.({ enumeratedEntries, scannedDirs, bytesRead: budget.bytesRead });

  results.sort((a, b) => {
    const tA = a.createdAt ?? a.runId;
    const tB = b.createdAt ?? b.runId;
    return tB.localeCompare(tA);
  });

  return results;
}
