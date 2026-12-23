/**
 * 호스트 측 Docker Compose 바인드 마운트 사전 검증 및 안전 초기화 CLI (`scripts/container-preflight.ts`).
 *
 * 사용법:
 * - 읽기 전용 사전 검증(기본): `node --import tsx scripts/container-preflight.ts [--repo-dir <dir>] [--json]`
 * - 안전 디렉터리 사전 생성(`0700`, `1000:1000`): `node --import tsx scripts/container-preflight.ts --prepare [--repo-dir <dir>] [--json]`
 *
 * 핵심 불변식:
 * 1. `docker-compose.yml`의 바인드 마운트(`type: bind`, `create_host_path: false`)를 파싱하여
 *    호스트 실원장·백업 보호 경로(`server/backup.ts` `resolveFixedProtectedLiveDirs` 및 표준 운영 경로)와의
 *    상위/하위 겹침을 **디렉터리 생성(`--prepare`) 전에** 먼저 차단한다.
 * 2. 심볼릭 링크 체인, 그룹/타인 접근 권한(`mode & 0o077 !== 0`), UID/GID(`1000:1000`) 불일치,
 *    `(dev, ino)` 중복 별칭, 마커 없는 기존 SQLite DB 존재를 자동 `chmod` 없이 Fail-Closed로 거부한다.
 * 3. 명시적 `--prepare` 지정 및 Phase 1 읽기 전용 검증 전수 통과 시에만 누락된 `./data/*`, `./volumes/*`를 `0700`으로 생성한다.
 */
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertNoSymlinkInChain,
  isSameOrInsidePath,
  RESEARCH_DB_FILENAME,
  resolveCanonicalPhysicalPath,
  resolveFixedProtectedLiveDirs,
  WORKSPACE_DB_FILENAME,
} from '../server/backup.ts';
import {
  DEFAULT_CONTAINER_GID,
  DEFAULT_CONTAINER_UID,
  DEMO_LEDGER_MARKER_FILENAME,
  DEMO_LEDGER_MARKER_SCHEMA,
  type DirectoryDeviceInode,
} from './start-container.ts';

const O_NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const SQLITE_SIDECARS = ['', '-wal', '-shm', '-journal'] as const;
const APPROVED_REL_SOURCE_RE = /^\.\/(?:data|volumes)\/[a-zA-Z0-9._/-]+$/;

const REQUIRED_COMPOSE_BIND_SOURCES = [
  './data/ledger',
  './data/ai-alpha',
  './data/warehouse',
  './volumes/backups',
  './volumes/state',
] as const;

const PROTECTED_HOST_LINEAGE_SUFFIXES = [
  '/srv/gon-stock03/data',
  '/srv/gon-stock03/backups',
  '/srv/gon-stock03/paper-forward',
  '/srv/gon-stock03/active',
  '/srv/gon-stock03/previous',
  '/.local/share/gon-stock03/data',
  '/.local/share/gon-stock03/backups',
  '/.local/share/gon-stock03/paper-forward',
  '/.local/state/gon-stock03/backups',
  '/.local/state/gon-stock03/account-leases',
  '/.local/state/gon-stock03/kis-ipc',
  '/llm-projects/gon-stock03/data',
  '/llm-projects/gon-stock03/.local',
] as const;

export type ContainerPreflightErrorCode =
  | 'PREFLIGHT_CLI_ARG_INVALID'
  | 'PREFLIGHT_COMPOSE_INVALID'
  | 'PREFLIGHT_CREATE_HOST_PATH_MUST_BE_FALSE'
  | 'PREFLIGHT_INVALID_SOURCE'
  | 'PREFLIGHT_MISSING_REQUIRED_MOUNTS'
  | 'PREFLIGHT_SYMLINK_FORBIDDEN'
  | 'PREFLIGHT_LIVE_PATH_OVERLAP'
  | 'PREFLIGHT_UID_GID_INVALID'
  | 'PREFLIGHT_DIR_MISSING'
  | 'PREFLIGHT_PERMISSION_INVALID'
  | 'PREFLIGHT_OVERLAP_OR_ALIAS'
  | 'PREFLIGHT_UNMARKED_OR_UNSAFE_DB';

export class ContainerPreflightError extends Error {
  readonly code: ContainerPreflightErrorCode;

  constructor(code: ContainerPreflightErrorCode, message: string) {
    super(message);
    this.name = 'ContainerPreflightError';
    this.code = code;
  }
}

export interface ComposeBindMountSpec {
  readonly service: string;
  readonly source: string;
  readonly target: string;
  readonly readOnly: boolean;
  readonly createHostPath: boolean | null;
}

/**
 * `docker-compose.yml`에서 서비스별 `volumes` 바인드 마운트 명세를 파싱한다.
 */
export function parseComposeBindMounts(yamlContent: string): ComposeBindMountSpec[] {
  const lines = yamlContent.split(/\r?\n/);
  const mounts: ComposeBindMountSpec[] = [];

  let inServices = false;
  let serviceIndent = -1;
  let currentService: string | null = null;
  let sectionIndent = -1;
  let currentSection: string | null = null;

  interface MutableVolItem {
    service: string;
    type?: string;
    source?: string;
    target?: string;
    readOnly: boolean;
    createHostPath: boolean | null;
    inBindBlock: boolean;
    bindBlockIndent: number;
  }

  let activeItem: MutableVolItem | null = null;
  let itemIndent = -1;

  const flushActive = () => {
    if (!activeItem) return;
    if (activeItem.type === 'bind' || activeItem.source) {
      mounts.push({
        service: activeItem.service,
        source: activeItem.source ?? '',
        target: activeItem.target ?? '',
        readOnly: activeItem.readOnly,
        createHostPath: activeItem.createHostPath,
      });
    }
    activeItem = null;
    itemIndent = -1;
  };

  for (const rawLine of lines) {
    const noComment = rawLine.replace(/\s+#.*$/, '').replace(/^#.*$/, '');
    if (!noComment.trim()) continue;
    const indent = noComment.match(/^ */)?.[0].length ?? 0;
    const trimmed = noComment.trim();

    if (indent === 0) {
      flushActive();
      currentService = null;
      currentSection = null;
      inServices = /^services\s*:\s*$/.test(trimmed);
      continue;
    }
    if (!inServices) continue;

    if (
      (serviceIndent === -1 && indent > 0 && /^[a-zA-Z0-9._-]+\s*:\s*$/.test(trimmed)) ||
      (serviceIndent !== -1 && indent === serviceIndent && /^[a-zA-Z0-9._-]+\s*:\s*$/.test(trimmed))
    ) {
      flushActive();
      serviceIndent = indent;
      currentService = trimmed.replace(/:\s*$/, '').trim();
      currentSection = null;
      sectionIndent = -1;
      continue;
    }
    if (!currentService) continue;

    if (indent > serviceIndent && (sectionIndent === -1 || indent <= sectionIndent)) {
      const m = /^([a-zA-Z0-9._-]+)\s*:(.*)$/.exec(trimmed);
      if (m) {
        flushActive();
        sectionIndent = indent;
        currentSection = m[1]!;
        continue;
      }
    }

    if (currentSection !== 'volumes' || indent <= sectionIndent) {
      continue;
    }

    if (trimmed.startsWith('-')) {
      flushActive();
      itemIndent = indent;
      const afterDash = trimmed.slice(1).trim();
      if (afterDash.includes(':') && !/^(?:type|source|target|read_only|bind)\s*:/.test(afterDash)) {
        const parts = afterDash.replace(/^['"]|['"]$/g, '').split(':');
        mounts.push({
          service: currentService,
          source: (parts[0] ?? '').trim(),
          target: (parts[1] ?? '').trim(),
          readOnly: (parts[2] ?? '').trim() === 'ro',
          createHostPath: true,
        });
        continue;
      }
      activeItem = {
        service: currentService,
        readOnly: false,
        createHostPath: null,
        inBindBlock: false,
        bindBlockIndent: -1,
      };
      if (afterDash) {
        const kv = /^([a-zA-Z0-9_]+)\s*:\s*(.*)$/.exec(afterDash);
        if (kv) {
          const k = kv[1]!;
          const v = kv[2]!.trim().replace(/^['"]|['"]$/g, '');
          if (k === 'type') activeItem.type = v;
          else if (k === 'source') activeItem.source = v;
          else if (k === 'target') activeItem.target = v;
          else if (k === 'read_only') activeItem.readOnly = v === 'true';
        }
      }
      continue;
    }

    if (activeItem && indent > itemIndent) {
      if (activeItem.inBindBlock && indent <= activeItem.bindBlockIndent) {
        activeItem.inBindBlock = false;
      }
      const kv = /^([a-zA-Z0-9_]+)\s*:\s*(.*)$/.exec(trimmed);
      if (!kv) continue;
      const k = kv[1]!;
      const v = kv[2]!.trim().replace(/^['"]|['"]$/g, '');
      if (activeItem.inBindBlock) {
        if (k === 'create_host_path') {
          activeItem.createHostPath = v === 'true' ? true : v === 'false' ? false : null;
        }
      } else if (k === 'bind') {
        activeItem.inBindBlock = true;
        activeItem.bindBlockIndent = indent;
        const inlineMatch = /create_host_path\s*:\s*(true|false)/.exec(v);
        if (inlineMatch) {
          activeItem.createHostPath = inlineMatch[1] === 'true';
          activeItem.inBindBlock = false;
        }
      } else if (k === 'type') {
        activeItem.type = v;
      } else if (k === 'source') {
        activeItem.source = v;
      } else if (k === 'target') {
        activeItem.target = v;
      } else if (k === 'read_only') {
        activeItem.readOnly = v === 'true';
      }
    }
  }
  flushActive();
  return mounts;
}

export interface ContainerPreflightOptions {
  repoDir?: string;
  composeFileName?: string;
  prepare?: boolean;
  env?: NodeJS.ProcessEnv;
  expectedUid?: number | null;
  expectedGid?: number | null;
  getUid?: () => number;
  getGid?: () => number;
  statIdentityForTest?: (targetPath: string) => DirectoryDeviceInode;
}

export interface ContainerPreflightSummary {
  readonly ok: true;
  readonly prepared: boolean;
  readonly repoDir: string;
  readonly createdDirs: readonly string[];
  readonly verifiedDirs: readonly string[];
}

function collectProtectedHostLivePaths(env: NodeJS.ProcessEnv): string[] {
  const paths = new Set<string>(
    resolveFixedProtectedLiveDirs({ env, includeProtectedBackupDirs: true }).map((p) =>
      posix.normalize(p),
    ),
  );
  for (const prefix of ['', '/home/gon', '/gon']) {
    for (const suffix of PROTECTED_HOST_LINEAGE_SUFFIXES) {
      paths.add(posix.normalize(`${prefix}${suffix}`));
    }
  }
  return [...paths];
}

function verifyExistingDemoLedgerDirReadOnly(
  ledgerDir: string,
  expectedUid: number | null,
  expectedGid: number | null,
): void {
  const markerPath = join(ledgerDir, DEMO_LEDGER_MARKER_FILENAME);
  let anyDbPresent = false;

  for (const dbName of [WORKSPACE_DB_FILENAME, RESEARCH_DB_FILENAME]) {
    for (const suffix of SQLITE_SIDECARS) {
      const candidate = join(ledgerDir, `${dbName}${suffix}`);
      const st = lstatSync(candidate, { throwIfNoEntry: false });
      if (!st) continue;
      anyDbPresent = true;
      if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
        throw new ContainerPreflightError(
          'PREFLIGHT_UNMARKED_OR_UNSAFE_DB',
          `원장 파일(${dbName}${suffix})이 심볼릭 링크이거나 다중 하드링크(nlink !== 1)입니다.`,
        );
      }
      if (
        (expectedUid !== null && st.uid !== expectedUid) ||
        (expectedGid !== null && st.gid !== expectedGid)
      ) {
        throw new ContainerPreflightError(
          'PREFLIGHT_UID_GID_INVALID',
          `원장 파일(${dbName}${suffix})의 UID/GID가 일치하지 않습니다.`,
        );
      }
      if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o600) {
        throw new ContainerPreflightError(
          'PREFLIGHT_PERMISSION_INVALID',
          `원장 파일(${dbName}${suffix}) 권한은 정확히 0600이어야 합니다.`,
        );
      }
    }
  }

  const markerStat = lstatSync(markerPath, { throwIfNoEntry: false });
  if (!anyDbPresent && !markerStat) {
    return;
  }
  if (!markerStat || markerStat.isSymbolicLink() || !markerStat.isFile() || markerStat.nlink !== 1) {
    throw new ContainerPreflightError(
      'PREFLIGHT_UNMARKED_OR_UNSAFE_DB',
      '기존 SQLite 원장에 유효한 DEMO 마커(.gon-stock03-demo-ledger.json)가 없습니다.',
    );
  }
  if (
    (expectedUid !== null && markerStat.uid !== expectedUid) ||
    (expectedGid !== null && markerStat.gid !== expectedGid)
  ) {
    throw new ContainerPreflightError(
      'PREFLIGHT_UID_GID_INVALID',
      'DEMO 마커 파일의 UID/GID가 일치하지 않습니다.',
    );
  }
  if (process.platform !== 'win32' && (markerStat.mode & 0o777) !== 0o600) {
    throw new ContainerPreflightError(
      'PREFLIGHT_PERMISSION_INVALID',
      'DEMO 마커 파일 권한은 정확히 0600이어야 합니다.',
    );
  }

  const fd = openSync(markerPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
  try {
    const fdStat = fstatSync(fd);
    if (
      !fdStat.isFile() ||
      fdStat.nlink !== 1 ||
      fdStat.dev !== markerStat.dev ||
      fdStat.ino !== markerStat.ino ||
      fdStat.size <= 0 ||
      fdStat.size > 4096
    ) {
      throw new ContainerPreflightError(
        'PREFLIGHT_UNMARKED_OR_UNSAFE_DB',
        'DEMO 마커 파일 메타데이터 검증에 실패했습니다.',
      );
    }
    const parsed = JSON.parse(readFileSync(fd, 'utf8')) as Record<string, unknown>;
    if (parsed.schema !== DEMO_LEDGER_MARKER_SCHEMA || parsed.mode !== 'demo') {
      throw new ContainerPreflightError(
        'PREFLIGHT_UNMARKED_OR_UNSAFE_DB',
        'DEMO 마커 스키마가 유효하지 않습니다.',
      );
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * 호스트 Docker Compose 바인드 마운트 경로의 보안 불변식을 사전 검증하고(선택적으로 `--prepare` 시 생성) 요약을 반환한다.
 */
export function runContainerPreflight(
  options: ContainerPreflightOptions = {},
): ContainerPreflightSummary {
  const env = options.env ?? process.env;
  const prepare = options.prepare === true;
  const repoDir = resolve(options.repoDir ?? process.cwd());
  const composePath = join(repoDir, options.composeFileName ?? 'docker-compose.yml');

  const expectedUid =
    options.expectedUid !== undefined
      ? options.expectedUid
      : process.platform !== 'win32'
        ? DEFAULT_CONTAINER_UID
        : null;
  const expectedGid =
    options.expectedGid !== undefined
      ? options.expectedGid
      : process.platform !== 'win32'
        ? DEFAULT_CONTAINER_GID
        : null;

  const getuidFn = process.getuid;
  const readUid =
    options.getUid ??
    (typeof getuidFn === 'function' ? () => getuidFn.call(process) : undefined);
  const getgidFn = process.getgid;
  const readGid =
    options.getGid ??
    (typeof getgidFn === 'function' ? () => getgidFn.call(process) : undefined);

  if (expectedUid !== null && readUid && readUid() !== expectedUid) {
    throw new ContainerPreflightError(
      'PREFLIGHT_UID_GID_INVALID',
      `호스트 실행 사용자 UID(${readUid()})가 기대 UID(${expectedUid})와 일치하지 않습니다.`,
    );
  }
  if (expectedGid !== null && readGid && readGid() !== expectedGid) {
    throw new ContainerPreflightError(
      'PREFLIGHT_UID_GID_INVALID',
      `호스트 실행 그룹 GID(${readGid()})가 기대 GID(${expectedGid})와 일치하지 않습니다.`,
    );
  }

  try {
    assertNoSymlinkInChain(repoDir);
    assertNoSymlinkInChain(composePath);
  } catch {
    throw new ContainerPreflightError(
      'PREFLIGHT_SYMLINK_FORBIDDEN',
      '저장소 경로 또는 docker-compose.yml 경로 체인에 심볼릭 링크는 허용되지 않습니다.',
    );
  }

  const composeStat = lstatSync(composePath, { throwIfNoEntry: false });
  if (!composeStat || composeStat.isSymbolicLink() || !composeStat.isFile()) {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      `유효한 일반 docker-compose.yml 파일을 찾을 수 없습니다: ${composePath}`,
    );
  }

  const mounts = parseComposeBindMounts(readFileSync(composePath, 'utf8'));
  if (mounts.length === 0) {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      'docker-compose.yml에서 바인드 마운트 설정을 찾지 못했습니다.',
    );
  }

  const seenSources = new Set<string>();
  for (const m of mounts) {
    if (!APPROVED_REL_SOURCE_RE.test(m.source) || m.source.includes('..')) {
      throw new ContainerPreflightError(
        'PREFLIGHT_INVALID_SOURCE',
        `허용되지 않은 바인드 소스 경로 형식입니다(${m.source}). ./data/* 또는 ./volumes/*만 허용됩니다.`,
      );
    }
    if (m.createHostPath !== false) {
      throw new ContainerPreflightError(
        'PREFLIGHT_CREATE_HOST_PATH_MUST_BE_FALSE',
        `바인드 마운트(${m.source})에는 bind.create_host_path: false가 필수입니다(Docker root 자동 생성 방지).`,
      );
    }
    seenSources.add(m.source);
  }

  for (const reqSrc of REQUIRED_COMPOSE_BIND_SOURCES) {
    if (!seenSources.has(reqSrc)) {
      throw new ContainerPreflightError(
        'PREFLIGHT_MISSING_REQUIRED_MOUNTS',
        `필수 바인드 마운트(${reqSrc})가 docker-compose.yml에 누락되어 있습니다.`,
      );
    }
  }

  const parentDirs = [resolve(repoDir, 'data'), resolve(repoDir, 'volumes')];
  const resolvedBindDirs = [...seenSources].sort().map((relSrc) => resolve(repoDir, relSrc));

  // Phase 1: 100% 읽기 전용 검증 (생성/권한 수정 전 심볼릭·실원장 중첩·기존 디렉터리 권한 선검증)
  for (const targetPath of [...parentDirs, ...resolvedBindDirs]) {
    try {
      assertNoSymlinkInChain(targetPath);
    } catch {
      throw new ContainerPreflightError(
        'PREFLIGHT_SYMLINK_FORBIDDEN',
        `바인드 마운트 경로 체인에 심볼릭 링크가 감지되었습니다: ${targetPath}`,
      );
    }
  }

  const protectedLivePaths = collectProtectedHostLivePaths(env);
  for (const candidateDir of [repoDir, ...parentDirs, ...resolvedBindDirs]) {
    const canonical = posix.normalize(resolveCanonicalPhysicalPath(candidateDir));
    for (const protectedPath of protectedLivePaths) {
      if (
        isSameOrInsidePath(canonical, protectedPath) ||
        (candidateDir !== repoDir && isSameOrInsidePath(protectedPath, canonical))
      ) {
        throw new ContainerPreflightError(
          'PREFLIGHT_LIVE_PATH_OVERLAP',
          `바인드 마운트 경로(${candidateDir})가 호스트 실원장·백업 보호 경로(${protectedPath})와 겹칩니다.`,
        );
      }
    }
  }

  for (const pDir of parentDirs) {
    const st = lstatSync(pDir, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new ContainerPreflightError(
        'PREFLIGHT_SYMLINK_FORBIDDEN',
        `상위 볼륨 디렉터리(${pDir})가 일반 디렉터리가 아니거나 심볼릭 링크입니다.`,
      );
    }
    if (
      (expectedUid !== null && st.uid !== expectedUid) ||
      (expectedGid !== null && st.gid !== expectedGid)
    ) {
      throw new ContainerPreflightError(
        'PREFLIGHT_UID_GID_INVALID',
        `상위 볼륨 디렉터리(${pDir})의 UID/GID가 일치하지 않습니다.`,
      );
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw new ContainerPreflightError(
        'PREFLIGHT_PERMISSION_INVALID',
        `상위 볼륨 디렉터리(${pDir})에 그룹/타인 권한(0${(st.mode & 0o777).toString(8)})이 허용되어 있습니다(0700 필수).`,
      );
    }
  }

  const missingBindDirs: string[] = [];
  for (const bDir of resolvedBindDirs) {
    const st = lstatSync(bDir, { throwIfNoEntry: false });
    if (!st) {
      if (!prepare) {
        throw new ContainerPreflightError(
          'PREFLIGHT_DIR_MISSING',
          `호스트 바인드 디렉터리(${bDir})가 존재하지 않습니다. '--prepare'로 사전 생성하세요.`,
        );
      }
      missingBindDirs.push(bDir);
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new ContainerPreflightError(
        'PREFLIGHT_SYMLINK_FORBIDDEN',
        `호스트 바인드 경로(${bDir})가 일반 디렉터리가 아니거나 심볼릭 링크입니다.`,
      );
    }
    if (
      (expectedUid !== null && st.uid !== expectedUid) ||
      (expectedGid !== null && st.gid !== expectedGid)
    ) {
      throw new ContainerPreflightError(
        'PREFLIGHT_UID_GID_INVALID',
        `호스트 바인드 디렉터리(${bDir})의 UID/GID가 ${expectedUid}:${expectedGid}와 일치하지 않습니다.`,
      );
    }
    if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o700) {
      throw new ContainerPreflightError(
        'PREFLIGHT_PERMISSION_INVALID',
        `호스트 바인드 디렉터리(${bDir}) 권한은 정확히 0700이어야 합니다(현재 0${(st.mode & 0o777).toString(8)}).`,
      );
    }
  }

  const ledgerHostDir = resolve(repoDir, './data/ledger');
  if (lstatSync(ledgerHostDir, { throwIfNoEntry: false })) {
    verifyExistingDemoLedgerDirReadOnly(ledgerHostDir, expectedUid, expectedGid);
  }

  // Phase 2: --prepare 명시 및 모든 읽기 전용 검증 통과 시에만 누락 디렉터리를 0700으로 생성
  const createdDirs: string[] = [];
  if (prepare) {
    for (const pDir of parentDirs) {
      if (!lstatSync(pDir, { throwIfNoEntry: false })) {
        mkdirSync(pDir, { mode: 0o700 });
        if (process.platform !== 'win32') chmodSync(pDir, 0o700);
      }
    }
    for (const bDir of missingBindDirs) {
      mkdirSync(bDir, { mode: 0o700 });
      if (process.platform !== 'win32') chmodSync(bDir, 0o700);
      createdDirs.push(bDir);
    }
  }

  // 최종 realpath 비중첩 및 (dev, ino) 고유성 확인
  const realBindPaths = resolvedBindDirs.map((d) => realpathSync(d));
  for (let i = 0; i < realBindPaths.length; i += 1) {
    for (let j = i + 1; j < realBindPaths.length; j += 1) {
      if (
        isSameOrInsidePath(realBindPaths[i]!, realBindPaths[j]!) ||
        isSameOrInsidePath(realBindPaths[j]!, realBindPaths[i]!)
      ) {
        throw new ContainerPreflightError(
          'PREFLIGHT_OVERLAP_OR_ALIAS',
          '호스트 바인드 마운트 디렉터리 간 경로 중첩이 감지되었습니다.',
        );
      }
    }
  }

  const readIdentity =
    options.statIdentityForTest ??
    ((targetPath: string): DirectoryDeviceInode => {
      const st = lstatSync(targetPath, { bigint: true });
      return { dev: st.dev, ino: st.ino };
    });
  const seenInodes = new Set<string>();
  for (const bDir of resolvedBindDirs) {
    const id = readIdentity(bDir);
    const key = `${id.dev.toString()}:${id.ino.toString()}`;
    if (seenInodes.has(key)) {
      throw new ContainerPreflightError(
        'PREFLIGHT_OVERLAP_OR_ALIAS',
        '서로 다른 호스트 바인드 마운트 소스가 동일한 디바이스·inode를 가리킵니다.',
      );
    }
    seenInodes.add(key);
  }

  return {
    ok: true,
    prepared: prepare,
    repoDir,
    createdDirs,
    verifiedDirs: resolvedBindDirs,
  };
}

export function parseContainerPreflightArgs(argv: readonly string[]): {
  repoDir?: string;
  prepare: boolean;
  json: boolean;
} {
  let repoDir: string | undefined;
  let prepare = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--prepare') {
      prepare = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--repo-dir') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) {
        throw new ContainerPreflightError(
          'PREFLIGHT_CLI_ARG_INVALID',
          '--repo-dir 옵션에는 디렉터리 경로 값이 필요합니다.',
        );
      }
      repoDir = isAbsolute(val) ? val : resolve(process.cwd(), val);
    } else {
      throw new ContainerPreflightError(
        'PREFLIGHT_CLI_ARG_INVALID',
        `알 수 없는 인자입니다: ${arg}`,
      );
    }
  }
  return { repoDir, prepare, json };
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
  try {
    const cli = parseContainerPreflightArgs(process.argv.slice(2));
    const summary = runContainerPreflight({ repoDir: cli.repoDir, prepare: cli.prepare });
    console.log(JSON.stringify({ event: 'container_preflight_ok', ...summary }));
  } catch (err) {
    const code = err instanceof ContainerPreflightError ? err.code : 'PREFLIGHT_FAILED';
    const message = err instanceof Error ? err.message : '컨테이너 호스트 사전 검증 실패';
    console.error(JSON.stringify({ event: 'container_preflight_error', code, error: message }));
    process.exitCode = 1;
    process.exit(1);
  }
}
