/**
 * 호스트 측 Docker Compose 바인드 마운트 사전 검증 및 안전 초기화 CLI (`scripts/container-preflight.ts`).
 *
 * 사용법:
 * - 읽기 전용 사전 검증(기본): `node --import tsx scripts/container-preflight.ts [--repo-dir <dir>] [--json]`
 * - 안전 디렉터리 사전 생성(`0700`, `1000:1000`): `node --import tsx scripts/container-preflight.ts --prepare [--repo-dir <dir>] [--json]`
 *
 * 핵심 불변식 (R2 감사 B1 · M3 · m1 반영):
 * 1. `docker-compose.yml`의 `gon-stock03` 서비스 5대 필수 바인드 마운트 튜플
 *    `(service, source, target, readOnly, createHostPath === false)`을 정확히 1:1 검증한다.
 * 2. 실존하는 호스트 보호 디렉터리들의 물리 `(dev, ino)` 집합을 수집하고, 각 바인드 소스 및
 *    그 조상 디렉터리 체인(`dirname` climbing)의 `(dev, ino)` 일치 여부를 문자열 경로 중첩과 함께 이중 차단한다.
 * 3. 엄격한 2단계 Validate-Before-Mutate:
 *    - Phase 1(100% 읽기 전용)에서 Compose 튜플, 비-심볼릭 체인, 보호 경로 문자열/물리 `(dev, ino)` 비겹침,
 *      기존 디렉터리의 정확한 `0700` 권한(`(mode & 0o777) === 0o700`), UID/GID(`1000:1000`),
 *      **기존 소스 간 `seenInodes` 중복 차단**, 공용 `DEMO` 마커 스키마(`ledgerId` 포함) 및 임시 사본 DB 출처 검증을
 *      **단 하나의 `mkdirSync` 전에** 완료한다.
 *    - Phase 2에서만 누락된 디렉터리를 `0700`으로 생성하고 즉시 `lstatSync`로 소유권·권한·inode 고유성을 재검증한다(실패 시 롤백).
 */
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, parse, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertNoSymlinkInChain,
  isSameOrInsidePath,
  RESEARCH_DB_FILENAME,
  resolveCanonicalPhysicalPath,
  WORKSPACE_DB_FILENAME,
} from '../server/backup.ts';
import {
  buildProtectedHostMountTargets,
  ContainerBootstrapError,
  DEFAULT_CONTAINER_GID,
  DEFAULT_CONTAINER_UID,
  DEMO_LEDGER_MARKER_FILENAME,
  readVerifiedDemoLedgerMarkerReadOnly,
  verifySqliteIntegrityAndOriginViaTempCopy,
  type DirectoryDeviceInode,
} from './start-container.ts';

const SQLITE_SIDECARS = ['', '-wal', '-shm', '-journal'] as const;
const SQLITE_ONLY_SIDECARS = ['-wal', '-shm', '-journal'] as const;
const APPROVED_REL_SOURCE_RE = /^\.\/(?:data|volumes)\/[a-zA-Z0-9._/-]+$/;

export interface ComposeBindMountSpec {
  readonly service: string;
  readonly source: string;
  readonly target: string;
  readonly readOnly: boolean;
  readonly createHostPath: boolean | null;
}

/** `gon-stock03` 서비스가 반드시 가져야 하는 5대 바인드 마운트 정준 튜플. */
export const EXPECTED_GON_STOCK03_BIND_MOUNTS: readonly ComposeBindMountSpec[] = Object.freeze([
  {
    service: 'gon-stock03',
    source: './data/ledger',
    target: '/app/data/ledger',
    readOnly: false,
    createHostPath: false,
  },
  {
    service: 'gon-stock03',
    source: './data/ai-alpha',
    target: '/app/data/ai-alpha',
    readOnly: true,
    createHostPath: false,
  },
  {
    service: 'gon-stock03',
    source: './data/warehouse',
    target: '/app/data/warehouse',
    readOnly: true,
    createHostPath: false,
  },
  {
    service: 'gon-stock03',
    source: './volumes/backups',
    target: '/app/volumes/backups',
    readOnly: false,
    createHostPath: false,
  },
  {
    service: 'gon-stock03',
    source: './volumes/state',
    target: '/app/volumes/state',
    readOnly: false,
    createHostPath: false,
  },
]);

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
  /** 단위 테스트용 추가 호스트 보호 디렉터리 물리 `(dev, ino)` 목록 주입. */
  protectedDeviceInodesForTest?: readonly DirectoryDeviceInode[];
}

export interface ContainerPreflightSummary {
  readonly ok: true;
  readonly prepared: boolean;
  readonly repoDir: string;
  readonly createdDirs: readonly string[];
  readonly verifiedDirs: readonly string[];
}

function inodeKey(id: DirectoryDeviceInode): string {
  return `${id.dev.toString()}:${id.ino.toString()}`;
}

/**
 * 실존하는 호스트 보호 디렉터리들의 물리 `(dev, ino)` 집합을 수집한다(`lstatSync` 및 `statSync` 모두 포함).
 */
function collectExistingProtectedHostInodes(
  protectedPaths: readonly string[],
  extraForTest?: readonly DirectoryDeviceInode[],
): Map<string, string> {
  const inodes = new Map<string, string>();
  for (const p of protectedPaths) {
    try {
      const lst = lstatSync(p, { bigint: true, throwIfNoEntry: false });
      if (lst) {
        inodes.set(inodeKey({ dev: lst.dev, ino: lst.ino }), p);
      }
    } catch {
      // 접근 불가 경로 무시
    }
    try {
      const st = statSync(p, { bigint: true, throwIfNoEntry: false });
      if (st) {
        inodes.set(inodeKey({ dev: st.dev, ino: st.ino }), p);
      }
    } catch {
      // 접근 불가 경로 무시
    }
  }
  if (extraForTest) {
    for (const id of extraForTest) {
      inodes.set(inodeKey(id), 'protectedDeviceInodesForTest');
    }
  }
  return inodes;
}

/**
 * 대상 경로와 루트까지의 모든 실존 상위 디렉터리(`dirname` climbing)를 순회하며
 * 보호 디렉터리 물리 `(dev, ino)` 집합과 일치하는 지점이 있으면 즉시 `PREFLIGHT_LIVE_PATH_OVERLAP`을 던진다.
 */
function assertNoAncestorInodeOverlapWithProtected(
  targetPath: string,
  protectedInodes: ReadonlyMap<string, string>,
  readIdentity: (p: string) => DirectoryDeviceInode,
): void {
  if (protectedInodes.size === 0) return;
  let current = resolve(targetPath);
  const rootPath = parse(current).root;

  while (true) {
    const st = lstatSync(current, { throwIfNoEntry: false });
    if (st) {
      const id = readIdentity(current);
      const matchedProtected = protectedInodes.get(inodeKey(id));
      if (matchedProtected !== undefined) {
        throw new ContainerPreflightError(
          'PREFLIGHT_LIVE_PATH_OVERLAP',
          `바인드 마운트 경로 체인(${current})의 물리 디바이스·inode가 호스트 보호 경로(${matchedProtected})와 일치합니다.`,
        );
      }
    }
    if (current === rootPath) break;
    const next = dirname(current);
    if (next === current) break;
    current = next;
  }
}

/**
 * `start-container.ts`와 동일한 공용 마커 검증 함수(`readVerifiedDemoLedgerMarkerReadOnly`) 및
 * 임시 사본 무결성·`ledgerId` 대조 함수(`verifySqliteIntegrityAndOriginViaTempCopy`)를 사용해 호스트 `./data/ledger`를 읽기 전용으로 검증한다.
 */
function verifyExistingHostDemoLedgerDirReadOnly(
  ledgerDir: string,
  expectedUid: number | null,
  expectedGid: number | null,
): void {
  const markerPath = join(ledgerDir, DEMO_LEDGER_MARKER_FILENAME);
  const workspaceDbPath = join(ledgerDir, WORKSPACE_DB_FILENAME);
  const researchDbPath = join(ledgerDir, RESEARCH_DB_FILENAME);

  const inspectFamily = (basePath: string, label: string) => {
    let mainStat: ReturnType<typeof lstatSync> | undefined;
    let sidecars = 0;
    for (const suffix of SQLITE_SIDECARS) {
      const candidate = `${basePath}${suffix}`;
      const st = lstatSync(candidate, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
        throw new ContainerPreflightError(
          'PREFLIGHT_UNMARKED_OR_UNSAFE_DB',
          `원장 파일(${label}${suffix})이 심볼릭 링크이거나 다중 하드링크(nlink !== 1)입니다.`,
        );
      }
      if (
        (expectedUid !== null && st.uid !== expectedUid) ||
        (expectedGid !== null && st.gid !== expectedGid)
      ) {
        throw new ContainerPreflightError(
          'PREFLIGHT_UID_GID_INVALID',
          `원장 파일(${label}${suffix})의 UID/GID가 일치하지 않습니다.`,
        );
      }
      if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o600) {
        throw new ContainerPreflightError(
          'PREFLIGHT_PERMISSION_INVALID',
          `원장 파일(${label}${suffix}) 권한은 정확히 0600이어야 합니다.`,
        );
      }
      if (suffix === '') mainStat = st;
      else if ((SQLITE_ONLY_SIDECARS as readonly string[]).includes(suffix)) sidecars += 1;
    }
    return { mainStat, sidecars };
  };

  const ws = inspectFamily(workspaceDbPath, WORKSPACE_DB_FILENAME);
  const res = inspectFamily(researchDbPath, RESEARCH_DB_FILENAME);

  if ((!ws.mainStat && ws.sidecars > 0) || (!res.mainStat && res.sidecars > 0)) {
    throw new ContainerPreflightError(
      'PREFLIGHT_UNMARKED_OR_UNSAFE_DB',
      '메인 SQLite 원장 없이 -wal/-shm/-journal 사이드카만 단독 존재합니다.',
    );
  }
  if ((ws.mainStat && ws.mainStat.size <= 0) || (res.mainStat && res.mainStat.size <= 0)) {
    throw new ContainerPreflightError(
      'PREFLIGHT_UNMARKED_OR_UNSAFE_DB',
      '0바이트 빈 SQLite 파일은 허용되지 않습니다.',
    );
  }

  const markerStat = lstatSync(markerPath, { throwIfNoEntry: false });
  if (!ws.mainStat && !res.mainStat && !markerStat) {
    return;
  }

  try {
    const marker = readVerifiedDemoLedgerMarkerReadOnly({
      markerPath,
      expectedUid,
      expectedGid,
    });
    if (!ws.mainStat) {
      throw new ContainerPreflightError(
        'PREFLIGHT_UNMARKED_OR_UNSAFE_DB',
        'DEMO 마커만 존재하고 workspace.sqlite가 누락되어 있습니다.',
      );
    }
    verifySqliteIntegrityAndOriginViaTempCopy({
      dbFilePath: workspaceDbPath,
      label: WORKSPACE_DB_FILENAME,
      expectedLedgerId: marker.ledgerId,
    });
    if (res.mainStat) {
      verifySqliteIntegrityAndOriginViaTempCopy({
        dbFilePath: researchDbPath,
        label: RESEARCH_DB_FILENAME,
      });
    }
  } catch (err) {
    if (err instanceof ContainerPreflightError) {
      throw err;
    }
    if (err instanceof ContainerBootstrapError) {
      throw new ContainerPreflightError('PREFLIGHT_UNMARKED_OR_UNSAFE_DB', err.message);
    }
    throw new ContainerPreflightError(
      'PREFLIGHT_UNMARKED_OR_UNSAFE_DB',
      '기존 DEMO 원장 또는 마커 검증에 실패했습니다.',
    );
  }
}

/**
 * 호스트 Docker Compose 바인드 마운트 경로의 보안 불변식을 2단계(Phase 1 읽기 전용 → Phase 2 선택 생성)로 검증한다.
 */
export function runContainerPreflight(
  options: ContainerPreflightOptions = {},
): ContainerPreflightSummary {
  const env = options.env ?? process.env;
  const prepare = options.prepare === true;
  const repoDir = resolve(options.repoDir ?? process.cwd());
  const composePath = join(repoDir, options.composeFileName ?? 'docker-compose.yml');

  const readIdentity =
    options.statIdentityForTest ??
    ((targetPath: string): DirectoryDeviceInode => {
      const st = lstatSync(targetPath, { bigint: true });
      return { dev: st.dev, ino: st.ino };
    });

  // =========================================================================
  // PHASE 1: 100% 읽기 전용 검증 (단 하나의 mkdirSync / chmodSync도 실행 금지!)
  // =========================================================================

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

  // [m1] gon-stock03 서비스의 5대 필수 마운트 튜플(service, source, target, readOnly, createHostPath:false) 1:1 정확 검증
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
  }

  const gonMounts = mounts.filter((m) => m.service === 'gon-stock03');
  if (gonMounts.length !== EXPECTED_GON_STOCK03_BIND_MOUNTS.length) {
    throw new ContainerPreflightError(
      'PREFLIGHT_MISSING_REQUIRED_MOUNTS',
      `gon-stock03 서비스의 바인드 마운트 수(${gonMounts.length})가 필수 5개와 일치하지 않습니다.`,
    );
  }
  for (const expectedTuple of EXPECTED_GON_STOCK03_BIND_MOUNTS) {
    const exactMatch = gonMounts.find(
      (m) =>
        m.source === expectedTuple.source &&
        m.target === expectedTuple.target &&
        m.readOnly === expectedTuple.readOnly &&
        m.createHostPath === false,
    );
    if (!exactMatch) {
      throw new ContainerPreflightError(
        'PREFLIGHT_MISSING_REQUIRED_MOUNTS',
        `gon-stock03 필수 마운트 계약 불일치 또는 누락: ${expectedTuple.source} -> ${expectedTuple.target} (ro=${expectedTuple.readOnly})`,
      );
    }
  }

  const parentDirs = [resolve(repoDir, 'data'), resolve(repoDir, 'volumes')];
  const resolvedBindDirs = [...new Set(mounts.map((m) => m.source))]
    .sort()
    .map((relSrc) => resolve(repoDir, relSrc));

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

  // [B1] 호스트 보호 경로 문자열/정규 경로 비교 + 실존 보호 디렉터리 물리 (dev, ino) 조상 체인 비교
  const protectedLivePaths = buildProtectedHostMountTargets(env);
  const protectedInodes = collectExistingProtectedHostInodes(
    protectedLivePaths,
    options.protectedDeviceInodesForTest,
  );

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
    assertNoAncestorInodeOverlapWithProtected(candidateDir, protectedInodes, readIdentity);
  }

  // [M3] 기존 상위 디렉터리(./data, ./volumes) 정확한 0700 권한 및 소유권 검증
  const missingParentDirs: string[] = [];
  for (const pDir of parentDirs) {
    const st = lstatSync(pDir, { throwIfNoEntry: false });
    if (!st) {
      missingParentDirs.push(pDir);
      continue;
    }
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
    if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o700) {
      throw new ContainerPreflightError(
        'PREFLIGHT_PERMISSION_INVALID',
        `상위 볼륨 디렉터리(${pDir}) 권한은 정확히 0700이어야 합니다(현재 0${(st.mode & 0o777).toString(8)}).`,
      );
    }
  }

  // [M3] 기존 바인드 소스 디렉터리 검증 + 생성 전 기존 소스 간 realpath 및 seenInodes 중복 선차단!
  const missingBindDirs: string[] = [];
  const existingBindDirs: string[] = [];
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
    existingBindDirs.push(bDir);
  }

  const preCreateRealPaths = existingBindDirs.map((d) => realpathSync(d));
  for (let i = 0; i < preCreateRealPaths.length; i += 1) {
    for (let j = i + 1; j < preCreateRealPaths.length; j += 1) {
      if (
        isSameOrInsidePath(preCreateRealPaths[i]!, preCreateRealPaths[j]!) ||
        isSameOrInsidePath(preCreateRealPaths[j]!, preCreateRealPaths[i]!)
      ) {
        throw new ContainerPreflightError(
          'PREFLIGHT_OVERLAP_OR_ALIAS',
          '기존 호스트 바인드 마운트 디렉터리 간 경로 중첩이 감지되었습니다.',
        );
      }
    }
  }

  const seenInodes = new Set<string>();
  for (const existingDir of existingBindDirs) {
    const key = inodeKey(readIdentity(existingDir));
    if (seenInodes.has(key)) {
      throw new ContainerPreflightError(
        'PREFLIGHT_OVERLAP_OR_ALIAS',
        '서로 다른 기존 호스트 바인드 마운트 소스가 동일한 디바이스·inode를 가리킵니다.',
      );
    }
    seenInodes.add(key);
  }

  const ledgerHostDir = resolve(repoDir, './data/ledger');
  if (lstatSync(ledgerHostDir, { throwIfNoEntry: false })) {
    verifyExistingHostDemoLedgerDirReadOnly(ledgerHostDir, expectedUid, expectedGid);
  }

  // =========================================================================
  // PHASE 2: 모든 읽기 전용 검증 전수 통과 후에만 누락 디렉터리 0700 생성 + 사후 재검증(실패 시 롤백)
  // =========================================================================

  const createdBindDirs: string[] = [];
  const rollbackStack: string[] = [];
  if (prepare && (missingParentDirs.length > 0 || missingBindDirs.length > 0)) {
    try {
      const verifyNewlyCreatedDir = (dirPath: string, trackBindInode: boolean) => {
        const st = lstatSync(dirPath, { throwIfNoEntry: false });
        if (!st || st.isSymbolicLink() || !st.isDirectory()) {
          throw new ContainerPreflightError(
            'PREFLIGHT_SYMLINK_FORBIDDEN',
            `생성된 디렉터리(${dirPath}) 검증에 실패했습니다.`,
          );
        }
        if (
          (expectedUid !== null && st.uid !== expectedUid) ||
          (expectedGid !== null && st.gid !== expectedGid)
        ) {
          throw new ContainerPreflightError(
            'PREFLIGHT_UID_GID_INVALID',
            `생성된 디렉터리(${dirPath})의 소유권(${st.uid}:${st.gid})이 기대값(${expectedUid}:${expectedGid})과 다릅니다.`,
          );
        }
        if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o700) {
          throw new ContainerPreflightError(
            'PREFLIGHT_PERMISSION_INVALID',
            `생성된 디렉터리(${dirPath})의 권한이 0700이 아닙니다.`,
          );
        }
        const id = readIdentity(dirPath);
        const key = inodeKey(id);
        if (protectedInodes.has(key)) {
          throw new ContainerPreflightError(
            'PREFLIGHT_LIVE_PATH_OVERLAP',
            `생성된 디렉터리(${dirPath})가 호스트 보호 경로와 동일한 inode입니다.`,
          );
        }
        if (trackBindInode) {
          if (seenInodes.has(key)) {
            throw new ContainerPreflightError(
              'PREFLIGHT_OVERLAP_OR_ALIAS',
              '생성된 호스트 바인드 마운트 소스가 기존 소스와 동일한 디바이스·inode를 가리킵니다.',
            );
          }
          seenInodes.add(key);
        }
      };

      for (const pDir of missingParentDirs) {
        mkdirSync(pDir, { mode: 0o700 });
        rollbackStack.push(pDir);
        if (process.platform !== 'win32') chmodSync(pDir, 0o700);
        verifyNewlyCreatedDir(pDir, false);
      }
      for (const bDir of missingBindDirs) {
        mkdirSync(bDir, { mode: 0o700 });
        rollbackStack.push(bDir);
        if (process.platform !== 'win32') chmodSync(bDir, 0o700);
        verifyNewlyCreatedDir(bDir, true);
        createdBindDirs.push(bDir);
      }
    } catch (err) {
      for (let i = rollbackStack.length - 1; i >= 0; i -= 1) {
        try {
          rmdirSync(rollbackStack[i]!);
        } catch {
          // 롤백 정리 보조 예외 무시
        }
      }
      throw err;
    }
  }

  // 최종 전체 바인드 디렉터리 realpath 비중첩 확인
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

  return {
    ok: true,
    prepared: prepare,
    repoDir,
    createdDirs: createdBindDirs,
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
