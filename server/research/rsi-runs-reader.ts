/**
 * 로컬 `bwrap` `rsi-runner.mjs` 실행 결과 읽기 전용 파서(`server/research/rsi-runs-reader.ts`).
 * - 기본 경로: `process.env.GON_ORCA_RSI_DIR || path.join(os.homedir(), '.local/state/gon-orca-bots/rsi')`
 * - 디렉터리 미존재 시 예외 없이 `[]`를 반환한다.
 * - `project === 'krdn/gon-stock03'`인 실행 결과만 선별 반환한다.
 * - 심볼릭 링크 탈출(`..`) 경로 순회를 차단하고, 비밀값 패턴 및 호스트 절대경로(`/home/...`, `/Users/...` 등)를
 *   모든 문자열 필드에서 철저히 마스킹한다.
 */
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TARGET_RSI_PROJECT = 'krdn/gon-stock03';
const MAX_READ_BYTES = 2 * 1024 * 1024;

export interface ExternalRsiIterationSummary {
  iteration: number;
  nodeId: string | null;
  parentNodeId: string | null;
  hypothesis: string;
  action: string;
  reasonCode: string | null;
  trainScore: number | null;
  trainDelta: number | null;
  holdoutScore: number | null;
  holdoutDelta: number | null;
  loggedAt: string | null;
}

export interface ExternalRsiRunEntry {
  runId: string;
  lineageId: string | null;
  project: typeof TARGET_RSI_PROJECT;
  branch: string | null;
  trustedBaseSha: string | null;
  finalHeadSha: string | null;
  lockSha256: string | null;
  sandbox: string | null;
  startedAt: string | null;
  endedAt: string | null;
  stopReason: string | null;
  initialScore: number | null;
  finalScore: number | null;
  totalImprovement: number | null;
  initialHoldoutScore: number | null;
  finalHoldoutScore: number | null;
  iterationsRun: number;
  keptCount: number;
  revertedCount: number;
  errorCount: number;
  digest: string;
  iterations: ExternalRsiIterationSummary[];
}

function isStrictlyInsideDir(targetPath: string, baseDir: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 문자열 내 비밀 토큰 패턴 및 호스트 파일시스템 절대 경로(`/home/...`, `/Users/...`, `/tmp/...` 등)를 제거한다.
 */
export function redactSecretsAndHostPaths(raw: string, extraSensitiveDirs: readonly string[] = []): string {
  let out = raw;

  const homeDir = os.homedir();
  const tmpDir = os.tmpdir();
  for (const dir of [...extraSensitiveDirs, homeDir, tmpDir]) {
    if (typeof dir === 'string' && dir.length > 1 && dir !== '/') {
      out = out.split(dir).join('<redacted-path>');
    }
  }

  // 호스트 절대경로 패턴 마스킹 (Unix /home, /Users, /root, /tmp, /var, /opt, /etc, /private 및 Windows 드라이브)
  out = out.replace(
    /(?:\/(?:home|Users|root|tmp|var|opt|etc|private|mnt|srv)\/[^\s"'`:,;)\]}]+|[A-Za-z]:\\[^\s"'`:,;)\]}]+)/g,
    '<redacted-path>',
  );

  // 키-값 형태 비밀정보 마스킹
  out = out.replace(
    /\b(KIS_APP_KEY|KIS_APP_SECRET|KIS_ACCESS_TOKEN|INFISICAL_TOKEN|INFISICAL_CLIENT_ID|INFISICAL_CLIENT_SECRET|DATABASE_URL|API_KEY|APP_SECRET|ACCESS_TOKEN|SECRET_KEY|PRIVATE_KEY|PASSWORD|PASSWD|AUTHORIZATION)\s*([:=])\s*([^\s"',;)\]}]+)/gi,
    '$1$2[REDACTED]',
  );

  // JSON 키 기반 비밀 필드 마스킹
  out = out.replace(
    /"(secret|token|password|apiKey|appSecret|appKey|accessToken|clientSecret)"\s*:\s*"[^"]*"/gi,
    '"$1":"[REDACTED]"',
  );

  // Bearer / 알려진 토큰 접두사 / DB URI 마스킹
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
  out = out.replace(
    /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|st\.[A-Za-z0-9._-]{16,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g,
    '[REDACTED]',
  );
  out = out.replace(/\b(?:postgres(?:ql)?|mysql|redis|mongodb):\/\/[^\s"']+/gi, '[REDACTED]');

  return out;
}

function readSafeRegularTextFile(
  parentRealDir: string,
  fileName: string,
): string | null {
  if (
    !fileName ||
    fileName.includes('..') ||
    fileName.includes('/') ||
    fileName.includes('\\')
  ) {
    return null;
  }
  const candidate = path.join(parentRealDir, fileName);
  const st = lstatSync(candidate, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_READ_BYTES) {
    return null;
  }
  let realFile: string;
  try {
    realFile = realpathSync(candidate);
  } catch {
    return null;
  }
  if (!isStrictlyInsideDir(realFile, parentRealDir)) {
    return null;
  }
  try {
    return readFileSync(realFile, 'utf8');
  } catch {
    return null;
  }
}

function toFiniteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toCleanStringOrNull(
  value: unknown,
  sensitiveDirs: readonly string[],
): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  return redactSecretsAndHostPaths(value.trim(), sensitiveDirs);
}

function parseSingleRunDirectory(
  runRealDir: string,
  fallbackName: string,
  sensitiveDirs: readonly string[],
): ExternalRsiRunEntry | null {
  const lockRaw = readSafeRegularTextFile(runRealDir, 'program.lock.json');
  const summaryRaw = readSafeRegularTextFile(runRealDir, 'summary.json');
  const ledgerRaw = readSafeRegularTextFile(runRealDir, 'ledger.jsonl');
  const digestTxtRaw =
    readSafeRegularTextFile(runRealDir, 'digest.txt') ??
    readSafeRegularTextFile(runRealDir, 'digest.md') ??
    readSafeRegularTextFile(runRealDir, 'digest');
  const digestJsonRaw = readSafeRegularTextFile(runRealDir, 'digest.json');

  if (!lockRaw && !summaryRaw && !ledgerRaw) {
    return null;
  }

  let lockObj: Record<string, unknown> | null = null;
  if (lockRaw) {
    try {
      const parsed = JSON.parse(lockRaw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        lockObj = parsed as Record<string, unknown>;
      }
    } catch {
      // 손상 파일 무시
    }
  }

  let summaryObj: Record<string, unknown> | null = null;
  if (summaryRaw) {
    try {
      const parsed = JSON.parse(summaryRaw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        summaryObj = parsed as Record<string, unknown>;
      }
    } catch {
      // 손상 파일 무시
    }
  }

  const ledgerRecords: Array<Record<string, unknown>> = [];
  if (ledgerRaw) {
    for (const line of ledgerRaw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          ledgerRecords.push(parsed as Record<string, unknown>);
        }
      } catch {
        // 손상 줄 무시
      }
    }
  }

  const startRec = ledgerRecords.find((r) => r.type === 'run_start') ?? null;
  const endRec = ledgerRecords.find((r) => r.type === 'run_end') ?? null;
  const iterRecs = ledgerRecords.filter((r) => r.type === 'iteration');

  const lockContract =
    lockObj && typeof lockObj.contract === 'object' && lockObj.contract !== null
      ? (lockObj.contract as Record<string, unknown>)
      : null;

  const detectedProject =
    (typeof summaryObj?.project === 'string' ? summaryObj.project : null) ??
    (typeof lockContract?.project === 'string' ? lockContract.project : null) ??
    (typeof startRec?.project === 'string' ? startRec.project : null);

  if (detectedProject !== TARGET_RSI_PROJECT) {
    return null;
  }

  const baselineObj =
    startRec && typeof startRec.baseline === 'object' && startRec.baseline !== null
      ? (startRec.baseline as Record<string, unknown>)
      : null;

  const initialScore =
    toFiniteOrNull(summaryObj?.initialScore) ??
    toFiniteOrNull(endRec?.initialScore) ??
    toFiniteOrNull(baselineObj?.train);

  const finalScore =
    toFiniteOrNull(summaryObj?.finalScore) ??
    toFiniteOrNull(endRec?.finalScore) ??
    initialScore;

  const totalImprovement =
    toFiniteOrNull(summaryObj?.totalImprovement) ??
    (initialScore !== null && finalScore !== null
      ? Number((finalScore - initialScore).toFixed(4))
      : null);

  const initialHoldoutScore =
    toFiniteOrNull(summaryObj?.initialHoldoutScore) ??
    toFiniteOrNull(endRec?.initialHoldoutScore) ??
    toFiniteOrNull(baselineObj?.holdout);

  const finalHoldoutScore =
    toFiniteOrNull(summaryObj?.finalHoldoutScore) ??
    toFiniteOrNull(endRec?.finalHoldoutScore) ??
    initialHoldoutScore;

  const iterations: ExternalRsiIterationSummary[] = iterRecs.map((rec, idx) => {
    const scores =
      typeof rec.scores === 'object' && rec.scores !== null
        ? (rec.scores as Record<string, unknown>)
        : null;
    return {
      iteration: toFiniteOrNull(rec.iteration) ?? idx + 1,
      nodeId: toCleanStringOrNull(rec.nodeId, sensitiveDirs),
      parentNodeId: toCleanStringOrNull(rec.parentNodeId, sensitiveDirs),
      hypothesis:
        toCleanStringOrNull(rec.hypothesis, sensitiveDirs) ?? `반복 #${idx + 1}`,
      action: toCleanStringOrNull(rec.action, sensitiveDirs) ?? 'UNKNOWN',
      reasonCode: toCleanStringOrNull(rec.reasonCode, sensitiveDirs),
      trainScore: toFiniteOrNull(scores?.trainAfter ?? scores?.train),
      trainDelta: toFiniteOrNull(scores?.trainDelta),
      holdoutScore: toFiniteOrNull(scores?.holdout),
      holdoutDelta: toFiniteOrNull(scores?.holdoutDelta),
      loggedAt: toCleanStringOrNull(rec.loggedAtKst ?? rec.loggedAt, sensitiveDirs),
    };
  });

  const keptCount =
    toFiniteOrNull(summaryObj?.keptCount) ??
    toFiniteOrNull(endRec?.keptCount) ??
    iterations.filter((it) => it.action === 'KEEP').length;

  const revertedCount =
    toFiniteOrNull(summaryObj?.revertedCount) ??
    toFiniteOrNull(endRec?.revertedCount) ??
    iterations.filter((it) => it.action !== 'KEEP' && it.action !== 'ERROR').length;

  const errorCount =
    toFiniteOrNull(summaryObj?.errorCount) ??
    toFiniteOrNull(endRec?.errorCount) ??
    iterations.filter((it) => it.action === 'ERROR').length;

  const iterationsRun =
    toFiniteOrNull(summaryObj?.iterationsRun) ?? iterations.length;

  let rawDigest: string | null = null;
  if (digestTxtRaw) {
    rawDigest = digestTxtRaw.trim();
  } else if (digestJsonRaw) {
    try {
      const dj = JSON.parse(digestJsonRaw) as Record<string, unknown>;
      if (typeof dj?.digest === 'string') rawDigest = dj.digest;
    } catch {
      // 무시
    }
  } else if (typeof summaryObj?.digest === 'string') {
    rawDigest = summaryObj.digest;
  }

  const runId =
    toCleanStringOrNull(summaryObj?.runId ?? lockObj?.runId ?? startRec?.runId, sensitiveDirs) ??
    redactSecretsAndHostPaths(fallbackName, sensitiveDirs);

  const stopReason = toCleanStringOrNull(
    summaryObj?.stopReason ?? endRec?.stopReason,
    sensitiveDirs,
  );

  const fallbackDigest = `${TARGET_RSI_PROJECT} (${runId}): 점수 ${String(initialScore ?? '-')} -> ${String(finalScore ?? '-')} (KEEP ${keptCount}/${iterationsRun}, 종료=${stopReason ?? 'IN_PROGRESS'})`;
  const digest = redactSecretsAndHostPaths(rawDigest || fallbackDigest, sensitiveDirs);

  return {
    runId,
    lineageId: toCleanStringOrNull(
      summaryObj?.lineageId ?? startRec?.lineageId ?? endRec?.lineageId,
      sensitiveDirs,
    ),
    project: TARGET_RSI_PROJECT,
    branch: toCleanStringOrNull(summaryObj?.branch ?? startRec?.branch, sensitiveDirs),
    trustedBaseSha: toCleanStringOrNull(
      summaryObj?.trustedBaseSha ?? lockObj?.trustedBaseSha ?? startRec?.trustedBaseSha,
      sensitiveDirs,
    ),
    finalHeadSha: toCleanStringOrNull(
      summaryObj?.finalHeadSha ?? endRec?.finalHeadSha ?? startRec?.startSha,
      sensitiveDirs,
    ),
    lockSha256: toCleanStringOrNull(
      summaryObj?.lockSha256 ?? lockObj?.lockSha256 ?? startRec?.lockSha256,
      sensitiveDirs,
    ),
    sandbox: toCleanStringOrNull(summaryObj?.sandbox ?? startRec?.sandbox, sensitiveDirs),
    startedAt: toCleanStringOrNull(
      summaryObj?.startedAt ?? startRec?.startedAtKst ?? startRec?.startedAt,
      sensitiveDirs,
    ),
    endedAt: toCleanStringOrNull(
      summaryObj?.endedAt ?? endRec?.endedAtKst ?? endRec?.endedAt,
      sensitiveDirs,
    ),
    stopReason,
    initialScore,
    finalScore,
    totalImprovement,
    initialHoldoutScore,
    finalHoldoutScore,
    iterationsRun,
    keptCount,
    revertedCount,
    errorCount,
    digest,
    iterations,
  };
}

/**
 * 로컬 `bwrap` RSI 등반 기록 디렉터리에서 `krdn/gon-stock03` 항목만 안전 파싱해 반환한다.
 */
export function readLocalRsiRuns(options: { rsiDir?: string } = {}): ExternalRsiRunEntry[] {
  const configuredDir =
    options.rsiDir ??
    (process.env.GON_ORCA_RSI_DIR && process.env.GON_ORCA_RSI_DIR.trim().length > 0
      ? process.env.GON_ORCA_RSI_DIR.trim()
      : path.join(os.homedir(), '.local', 'state', 'gon-orca-bots', 'rsi'));

  const absBase = path.resolve(configuredDir);
  const baseStat = lstatSync(absBase, { throwIfNoEntry: false });
  if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    return [];
  }

  let realBase: string;
  try {
    realBase = realpathSync(absBase);
  } catch {
    return [];
  }

  const sensitiveDirs = [realBase, absBase];
  let dirEntries;
  try {
    dirEntries = readdirSync(realBase, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: ExternalRsiRunEntry[] = [];
  for (const entry of dirEntries) {
    if (
      !entry.name ||
      entry.name.startsWith('.') ||
      entry.name.includes('..') ||
      entry.name.includes('/') ||
      entry.name.includes('\\') ||
      entry.isSymbolicLink() ||
      !entry.isDirectory()
    ) {
      continue;
    }

    const candidateSub = path.join(realBase, entry.name);
    const subStat = lstatSync(candidateSub, { throwIfNoEntry: false });
    if (!subStat || subStat.isSymbolicLink() || !subStat.isDirectory()) {
      continue;
    }

    let realSub: string;
    try {
      realSub = realpathSync(candidateSub);
    } catch {
      continue;
    }
    if (!isStrictlyInsideDir(realSub, realBase)) {
      continue;
    }

    const parsed = parseSingleRunDirectory(realSub, entry.name, sensitiveDirs);
    if (parsed) {
      results.push(parsed);
    }
  }

  results.sort((a, b) => {
    const tA = a.startedAt ?? a.runId;
    const tB = b.startedAt ?? b.runId;
    return tB.localeCompare(tA);
  });

  return results;
}
