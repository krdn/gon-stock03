/**
 * 로컬 `.lock` 경로 보안 검증 및 2중 커널 Unix 소켓 뮤텍스·파일 락 관리 (`scripts/sync-adjusted-daily/lock.ts`).
 * - `node:net`은 오직 `import { createServer } from 'node:net'` 단일 명명 import만 사용하며,
 *   검증된 로컬 Unix 소켓 경로 상수 `UNIX_SOCKET_PATH`에만 바인딩한다.
 * - 외부 0바이트 OS `flock(2)` 파일 또는 비-JSON 타 프로세스 락 파일은 절대 덮어쓰기·삭제하지 않고 보존한다.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import {
  FORBIDDEN_PATH_TOKENS,
  LOCK_TTL_MS,
  SAFE_LOCK_BASENAME_RE,
  SyncDailyCliError,
} from './types.ts';

/** 대상 경로가 기준 디렉터리 내부에 엄격히 포함되는지 판정한다(접두사 우회 차단). */
export function isPathInsideDir(targetPath: string, baseDir: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 락 파일 경로(`.lock` 전용)의 격리 범위·SQLite/보호 파일 차단·심볼릭 링크·비정규 파일 차단을 검증한다.
 * - `allowTmpDir === true`(`--kis-lock-path`): `/tmp` 또는 `<cwd>/.local` 내부만 허용.
 * - `allowTmpDir === false`(`--autopilot-lock-path`): `<cwd>/.local` 내부만 허용.
 */
export function assertSafeLockPath(
  rawPath: string,
  cwd: string,
  label: string,
  allowTmpDir: boolean,
): string {
  if (!rawPath || rawPath.includes('\0')) {
    throw new SyncDailyCliError('FORBIDDEN_LOCK_PATH', `${label} 경로가 유효하지 않습니다.`);
  }

  const allowedLocalDir = path.resolve(cwd, '.local');
  const resolvedRealCwd = existsSync(cwd) ? realpathSync(cwd) : path.resolve(cwd);
  const allowedRealLocalDir = path.resolve(resolvedRealCwd, '.local');
  const allowedTmpDir = path.resolve('/tmp');
  const allowedRealTmpDir = existsSync(allowedTmpDir) ? realpathSync(allowedTmpDir) : allowedTmpDir;
  const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath);

  const inLocalAlias = isPathInsideDir(resolved, allowedLocalDir);
  const inLocalReal = isPathInsideDir(resolved, allowedRealLocalDir);
  const inTmpAlias = allowTmpDir && isPathInsideDir(resolved, allowedTmpDir);
  const inTmpReal = allowTmpDir && isPathInsideDir(resolved, allowedRealTmpDir);
  const inLocal = inLocalAlias || inLocalReal;
  const inTmp = inTmpAlias || inTmpReal;
  if (!inLocal && !inTmp) {
    const allowedDesc = allowTmpDir
      ? `${allowedTmpDir} 또는 ${allowedLocalDir}`
      : allowedLocalDir;
    throw new SyncDailyCliError(
      'FORBIDDEN_LOCK_PATH',
      `${label} 경로는 반드시 ${allowedDesc} 내부여야 합니다(입력: ${rawPath}).`,
    );
  }

  const containmentBase = inLocalAlias
    ? allowedLocalDir
    : inLocalReal
      ? allowedRealLocalDir
      : inTmpAlias
        ? allowedTmpDir
        : allowedRealTmpDir;
  const relInsideBase = path.relative(containmentBase, resolved);
  for (const seg of relInsideBase.split(path.sep)) {
    const low = seg.toLowerCase();
    for (const forbidden of FORBIDDEN_PATH_TOKENS) {
      if (low === forbidden || low.includes(forbidden)) {
        throw new SyncDailyCliError(
          'FORBIDDEN_PROTECTED_PATH',
          `${label} 경로에 보호 대상 파일/확장자('${forbidden}')는 사용할 수 없습니다: ${rawPath}`,
        );
      }
    }
  }

  const baseName = path.basename(resolved);
  if (!SAFE_LOCK_BASENAME_RE.test(baseName)) {
    throw new SyncDailyCliError(
      'INVALID_LOCK_FILENAME',
      `${label} 파일명은 반드시 .lock 확장자의 안전한 파일명이어야 합니다(입력: ${baseName}).`,
    );
  }

  const expectedRealBase = inLocal
    ? existsSync(allowedRealLocalDir)
      ? realpathSync(allowedRealLocalDir)
      : allowedRealLocalDir
    : allowedRealTmpDir;

  let cur = path.dirname(resolved);
  const chain: string[] = [];
  while (true) {
    chain.push(cur);
    if (path.resolve(cur) === containmentBase || path.dirname(cur) === cur) break;
    cur = path.dirname(cur);
  }

  for (const dirCandidate of chain.reverse()) {
    if (existsSync(dirCandidate)) {
      const st = lstatSync(dirCandidate);
      const isAllowedTmpCandidate =
        path.resolve(dirCandidate) === allowedTmpDir ||
        path.resolve(dirCandidate) === allowedRealTmpDir;
      if (st.isSymbolicLink() && !isAllowedTmpCandidate) {
        throw new SyncDailyCliError(
          'FORBIDDEN_SYMLINK_PATH',
          `${label} 상위 경로에 심볼릭 링크는 허용되지 않습니다: ${dirCandidate}`,
        );
      }
      if (!st.isDirectory() && !(st.isSymbolicLink() && isAllowedTmpCandidate)) {
        throw new SyncDailyCliError(
          'FORBIDDEN_FILE_TYPE',
          `${label} 상위 경로가 디렉터리가 아닙니다: ${dirCandidate}`,
        );
      }
      const realDir = realpathSync(dirCandidate);
      if (realDir !== expectedRealBase && !isPathInsideDir(realDir, expectedRealBase)) {
        throw new SyncDailyCliError(
          'FORBIDDEN_SYMLINK_PATH',
          `${label} 실제 경로가 허용된 락 격리 디렉터리 외부를 가리킵니다: ${realDir}`,
        );
      }
    }
  }

  try {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink()) {
      throw new SyncDailyCliError(
        'FORBIDDEN_SYMLINK_PATH',
        `${label} 대상 파일은 심볼릭 링크일 수 없습니다: ${resolved}`,
      );
    }
    if (!st.isFile()) {
      throw new SyncDailyCliError(
        'FORBIDDEN_FILE_TYPE',
        `${label} 대상은 일반 파일이어야 합니다(디렉터리/FIFO/소켓 금지): ${resolved}`,
      );
    }
  } catch (err) {
    if (err instanceof SyncDailyCliError) throw err;
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
    if (code !== 'ENOENT') throw err;
  }

  // 부모 디렉터리를 realpathSync로 정규화해 심볼릭 링크 cwd/상위 경로에서도 동일한 커널 소켓 해시를 보장한다.
  const parentDir = path.dirname(resolved);
  let realParentDir: string;
  if (existsSync(parentDir)) {
    realParentDir = realpathSync(parentDir);
  } else {
    let existingAnc = parentDir;
    while (!existsSync(existingAnc) && path.dirname(existingAnc) !== existingAnc) {
      existingAnc = path.dirname(existingAnc);
    }
    const realAnc = existsSync(existingAnc) ? realpathSync(existingAnc) : existingAnc;
    realParentDir = path.resolve(realAnc, path.relative(existingAnc, parentDir));
  }
  if (realParentDir !== expectedRealBase && !isPathInsideDir(realParentDir, expectedRealBase)) {
    throw new SyncDailyCliError(
      'FORBIDDEN_SYMLINK_PATH',
      `${label} 실제 상위 경로가 허용된 락 격리 디렉터리 외부를 가리킵니다: ${realParentDir}`,
    );
  }

  return path.join(realParentDir, baseName);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
    return code === 'EPERM';
  }
}

interface LockFilePayload {
  pid: number;
  token: string;
  owner: string;
  startedAt: string;
  expiresAt: string;
}

interface ParsedOwnedLockPayload {
  pid: number;
  token: string;
  startedAt: string;
  expiresAt: string;
}

/**
 * 본 스크립트(`sync-adjusted-daily`) 또는 상호 배제 대상(`research-autopilot`)이 작성한
 * 유효 JSON 락 스키마인지 엄격 검증한다.
 * - 0바이트 OS `flock(2)` 파일, 비-JSON 텍스트, 타 프로세스 JSON 파일은 절대 소유 락으로 간주하지 않는다.
 */
function parseOwnedLockFilePayload(raw: string): ParsedOwnedLockPayload | null {
  if (raw.trim().length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.pid !== 'number' || !Number.isInteger(obj.pid) || obj.pid <= 0) {
    return null;
  }
  if (typeof obj.token !== 'string' || obj.token.trim().length === 0) {
    return null;
  }
  if (typeof obj.startedAt !== 'string' || !Number.isFinite(Date.parse(obj.startedAt))) {
    return null;
  }
  if (typeof obj.expiresAt !== 'string' || !Number.isFinite(Date.parse(obj.expiresAt))) {
    return null;
  }
  const isSyncOwned = obj.owner === 'sync-adjusted-daily';
  const isAutopilotOwned =
    typeof obj.weekKey === 'string' &&
    obj.weekKey.length > 0 &&
    typeof obj.timeoutMs === 'number' &&
    Number.isFinite(obj.timeoutMs);
  if (!isSyncOwned && !isAutopilotOwned) {
    return null;
  }
  return {
    pid: obj.pid,
    token: obj.token,
    startedAt: obj.startedAt,
    expiresAt: obj.expiresAt,
  };
}

export interface AcquiredLockHandle {
  lockPath: string;
  token: string;
  release: () => Promise<void>;
}

export type LockAcquireResult =
  | { acquired: true; handle: AcquiredLockHandle }
  | { acquired: false; reason: string; code?: 'FOREIGN_LOCK_FILE' | 'LOCK_HELD' };

/** 정규화된 락 경로로부터 커널 추상 소켓 식별 해시(32자리 SHA-256 hex)를 계산한다. */
export function computeKernelSocketHash(normalizedLockPath: string): string {
  return createHash('sha256').update(normalizedLockPath).digest('hex').slice(0, 32);
}

/**
 * Linux 추상 Unix 도메인 소켓(비-Linux는 `.sock` 로컬 소켓) 커널 뮤텍스를 획득한다.
 * - 숫자 TCP 포트를 일절 사용하지 않으며 문자열 소켓 경로에만 `listen(UNIX_SOCKET_PATH)`한다.
 * - `socketPrefix`를 `gon-stock03-research-autopilot`으로 맞추어 `scripts/research-autopilot.ts`와 OS 커널 수준 상호 배제를 공유한다.
 */
async function acquireKernelSocketMutex(
  resolvedLockPath: string,
  socketPrefix: string,
): Promise<{ close: () => Promise<void> } | null> {
  const hash = computeKernelSocketHash(resolvedLockPath);
  const isLinux = process.platform === 'linux';
  const UNIX_SOCKET_PATH = isLinux ? `\0${socketPrefix}-${hash}` : `${resolvedLockPath}.sock`;

  return await new Promise<{ close: () => Promise<void> } | null>((resolvePromise, rejectPromise) => {
    const srv = createServer();
    srv.unref();

    const onError = (err: NodeJS.ErrnoException) => {
      srv.removeAllListeners();
      if (err.code === 'EADDRINUSE') {
        resolvePromise(null);
        return;
      }
      rejectPromise(err);
    };

    srv.once('error', onError);
    srv.listen(UNIX_SOCKET_PATH, () => {
      srv.removeListener('error', onError);
      resolvePromise({
        async close() {
          await new Promise<void>((done) => {
            srv.close(() => done());
          });
          if (!isLinux) {
            await unlink(UNIX_SOCKET_PATH).catch(() => {});
          }
        },
      });
    });
  });
}

/**
 * 커널 소켓 뮤텍스로 직렬화된 로컬 `.lock` 파일 획득·stale 회수를 수행한다.
 * - 외부 0바이트 `flock(2)` 파일 또는 비-JSON/타 스키마 락 파일은 절대 `rename`·`unlink`하지 않고 즉시 보존 후 스킵한다(`FOREIGN_LOCK_FILE`).
 * - 유효한 소유 JSON 락 파일은 커널 소켓이 비어 있고 (`!isPidAlive(pid)` 또는 `expiresAt <= nowMs`)일 때만 스테일 회수한다.
 */
export async function acquireKernelFileLock(
  lockPath: string,
  socketPrefix: string,
  nowMs = Date.now(),
): Promise<LockAcquireResult> {
  const lockDir = path.dirname(lockPath);
  await mkdir(lockDir, { recursive: true });

  const kernelMutex = await acquireKernelSocketMutex(lockPath, socketPrefix);
  if (!kernelMutex) {
    return {
      acquired: false,
      code: 'LOCK_HELD',
      reason: `커널 락(${lockPath})을 다른 활성 실행 인스턴스가 점유 중이므로 즉시 스킵합니다.`,
    };
  }

  let acquiredIno = 0;
  const token = randomUUID();
  const tmpPath = path.join(lockDir, `.sync-adjusted-daily-lock-${process.pid}-${token}.tmp`);

  try {
    try {
      const existingStat = await lstat(lockPath);
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        throw new SyncDailyCliError(
          'FORBIDDEN_LOCK_TARGET',
          `락 경로가 일반 파일이 아니거나 심볼릭 링크입니다: ${lockPath}`,
        );
      }

      const raw = await readFile(lockPath, 'utf8');
      const owned = parseOwnedLockFilePayload(raw);
      if (owned === null) {
        await kernelMutex.close();
        return {
          acquired: false,
          code: 'FOREIGN_LOCK_FILE',
          reason: `외부 또는 비-JSON 락 파일(${lockPath})이 존재하므로 원본 inode·내용을 보존하고 덮어쓰기 없이 즉시 중단합니다(OS flock 파일은 전용 내부 락 경로와 분리하세요).`,
        };
      }

      const expiresMs = Date.parse(owned.expiresAt);
      const isExpired = Number.isFinite(expiresMs) && expiresMs <= nowMs;
      if (!isExpired && isPidAlive(owned.pid)) {
        await kernelMutex.close();
        return {
          acquired: false,
          code: 'LOCK_HELD',
          reason: `로컬 락(${lockPath})이 생존 PID ${owned.pid}(만료: ${owned.expiresAt})에 의해 점유 중이므로 스킵합니다.`,
        };
      }
    } catch (err) {
      if (err instanceof SyncDailyCliError) throw err;
      const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
      if (code !== 'ENOENT') throw err;
    }

    const payload: LockFilePayload = {
      pid: process.pid,
      token,
      owner: 'sync-adjusted-daily',
      startedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + LOCK_TTL_MS).toISOString(),
    };

    const handle = await open(tmpPath, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    const tmpStat = await lstat(tmpPath);
    acquiredIno = tmpStat.ino;
    await rename(tmpPath, lockPath);

    return {
      acquired: true,
      handle: {
        lockPath,
        token,
        async release() {
          try {
            const st = await lstat(lockPath);
            if (!st.isSymbolicLink() && st.isFile() && (acquiredIno === 0 || st.ino === acquiredIno)) {
              const raw = await readFile(lockPath, 'utf8');
              const parsed = JSON.parse(raw) as Partial<LockFilePayload>;
              if (parsed.token === token && parsed.pid === process.pid) {
                await unlink(lockPath).catch(() => {});
              }
            }
          } catch {
            // 이미 정리된 경우 무시
          } finally {
            await kernelMutex.close();
          }
        },
      },
    };
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    await kernelMutex.close();
    throw err;
  }
}
