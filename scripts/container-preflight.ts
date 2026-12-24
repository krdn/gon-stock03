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
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, parse, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertNoSymlinkInChain,
  isSameOrInsidePath,
  RESEARCH_DB_FILENAME,
  resolveCanonicalPhysicalPath,
  WORKSPACE_DB_FILENAME,
} from '../server/backup.ts';
import {
  assertSafeContainerTmpDir,
  buildProtectedHostMountTargets,
  ContainerBootstrapError,
  DEFAULT_CONTAINER_GID,
  DEFAULT_CONTAINER_UID,
  DEMO_LEDGER_MARKER_FILENAME,
  findForbiddenProxyEnvKeys,
  isPosixSameOrInside,
  isPosixStrictDescendant,
  LIVE_PAPER_ALERT_WEBHOOK_ENV_FILENAME,
  LIVE_PAPER_INFISICAL_AUTH_FILENAME,
  parseLinuxMountInfo,
  parseValidatedExternalHttpsOriginTuple,
  readOptionalLivePaperAlertWebhookEnvFile,
  readVerifiedDemoLedgerMarkerReadOnly,
  verifySqliteIntegrityAndOriginViaTempCopy,
  type ContainerRuntimeMode,
  type DirectoryDeviceInode,
  type ParsedMountInfoEntry,
} from './start-container.ts';
import { ProdBootstrapError, readStrictProductionMachineAuthFile } from './start-prod.ts';

const SQLITE_SIDECARS = ['', '-wal', '-shm', '-journal'] as const;
const SQLITE_ONLY_SIDECARS = ['-wal', '-shm', '-journal'] as const;
const APPROVED_REL_SOURCE_RE = /^\.\/(?:data|volumes)\/[a-zA-Z0-9._/-]+$/;
const MAX_BIND_SUBTREE_DEPTH = 16;
const MAX_BIND_SUBTREE_ENTRIES = 50_000;

export const ALLOWED_COMPOSE_SERVICE_KEYS: ReadonlySet<string> = new Set([
  'image',
  'build',
  'container_name',
  'restart',
  'init',
  'stop_grace_period',
  'user',
  'read_only',
  'tmpfs',
  'cap_drop',
  'security_opt',
  'cpus',
  'mem_limit',
  'pids_limit',
  'logging',
  'networks',
  'dns',
  'ports',
  'environment',
  'volumes',
  'healthcheck',
]);

export interface ComposeBindMountSpec {
  readonly service: string;
  readonly type?: string;
  readonly source: string;
  readonly target: string;
  readonly readOnly: boolean;
  readonly createHostPath: boolean | null;
  readonly anonymous?: boolean;
}

export interface ComposeNetworkSpec {
  readonly name: string;
  readonly driver?: string;
  readonly internal?: boolean;
  readonly driverOpts: Readonly<Record<string, string>>;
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

export const EXPECTED_LIVE_PAPER_GON_STOCK03_BIND_MOUNTS: readonly ComposeBindMountSpec[] =
  Object.freeze([
    ...EXPECTED_GON_STOCK03_BIND_MOUNTS,
    {
      service: 'gon-stock03',
      source: './volumes/secrets',
      target: '/app/secrets',
      readOnly: true,
      createHostPath: false,
    },
  ]);

const FORBIDDEN_COMPOSE_ENV_PREFIXES = [
  'KIS_',
  'INFISICAL_',
  'OPENDART_',
  'FRED_',
  'GON_STOCK_ALERT_',
  'STOCK_MORNING_',
] as const;

const ALLOWED_COMPOSE_OVERRIDE_TAG_SECTIONS: ReadonlySet<string> = new Set([
  'networks',
  'dns',
  'ports',
  'volumes',
  'tmpfs',
  'cap_drop',
  'security_opt',
]);

export type ContainerPreflightErrorCode =
  | 'PREFLIGHT_CLI_ARG_INVALID'
  | 'PREFLIGHT_COMPOSE_INVALID'
  | 'PREFLIGHT_COMPOSE_SECRET_ENV_FORBIDDEN'
  | 'PREFLIGHT_NETWORK_CONFIG_INVALID'
  | 'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX'
  | 'PREFLIGHT_CREATE_HOST_PATH_MUST_BE_FALSE'
  | 'PREFLIGHT_INVALID_SOURCE'
  | 'PREFLIGHT_MISSING_REQUIRED_MOUNTS'
  | 'PREFLIGHT_SYMLINK_FORBIDDEN'
  | 'PREFLIGHT_LIVE_PATH_OVERLAP'
  | 'PREFLIGHT_PROTECTED_PATH_PROBE_FAILED'
  | 'PREFLIGHT_SUBMOUNT_FORBIDDEN'
  | 'PREFLIGHT_UID_GID_INVALID'
  | 'PREFLIGHT_DIR_MISSING'
  | 'PREFLIGHT_PERMISSION_INVALID'
  | 'PREFLIGHT_OVERLAP_OR_ALIAS'
  | 'PREFLIGHT_AUTH_FILE_INVALID'
  | 'PREFLIGHT_DEMO_LEDGER_FORBIDDEN'
  | 'PREFLIGHT_UNMARKED_OR_UNSAFE_DB';

export class ContainerPreflightError extends Error {
  readonly code: ContainerPreflightErrorCode;

  constructor(code: ContainerPreflightErrorCode, message: string) {
    super(message);
    this.name = 'ContainerPreflightError';
    this.code = code;
  }
}

function stripYamlComment(rawLine: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i]!;
    if (quote !== null) {
      if (quote === '"' && ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(rawLine[i - 1]!))) {
      return rawLine.slice(0, i);
    }
  }
  return rawLine;
}

function unquoteYamlScalar(rawVal: string): string {
  const trimmed = rawVal.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function maskQuotedYamlLiterals(noCommentLine: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < noCommentLine.length; i += 1) {
    const ch = noCommentLine[i]!;
    if (quote !== null) {
      if (quote === '"' && ch === '\\') {
        out += '  ';
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        out += ch;
      } else {
        out += ' ';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * [Major 5 & R2 Major 2] 간이 YAML 파서 우회 가능성이 있는 Compose 문법·인용 매핑 키·간접 볼륨 선언을 Phase 1에서 전수 탐지해 Fail-Closed 거부한다:
 * 1) 모든 인용된 YAML 매핑 키(`'volumes':`, `"volumes_from":`, `'other-svc':`, `- 'type': ...` 등) 및 미인식 키/태그/명시 키(`? `) 문법
 * 2) YAML 앵커(`&anchor`), 별칭(`*alias`), 머지 키(`<<:`), `include:`, `x-*:` 확장, 서비스 `extends:`, `configs:`, `secrets:`, `devices:`
 * 3) 서비스 `volumes:` 인라인 배열/객체/스칼라(`volumes: [...]` / `volumes: {...}`) 및 인라인 플로우 항목(`- {...}`)
 * 4) 임의 서비스의 `volumes_from:` 간접 볼륨 상속 및 최상위 `volumes:`(named volume · `driver_opts.device` 바인드 포함)
 */
export function assertStrictSupportedComposeStructure(
  yamlContent: string,
  options: { allowComposeOverrideTags?: boolean } = {},
): void {
  const allowOverrideTags = options.allowComposeOverrideTags === true;
  const lines = yamlContent.split(/\r?\n/);

  let topKey: string | null = null;
  let serviceIndent = -1;
  let currentService: string | null = null;
  let sectionIndent = -1;
  let currentSection: string | null = null;
  let volItemIndent = -1;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    const noComment = stripYamlComment(lines[idx]!);
    if (!noComment.trim()) continue;

    const unquoted = maskQuotedYamlLiterals(noComment);
    const indent = noComment.match(/^ */)?.[0].length ?? 0;
    const trimmed = noComment.trim();
    const unquotedTrimmed = unquoted.trim();

    // 인용된 YAML 매핑 키(단일/이중 따옴표 키: 'volumes':, "volumes_from":, - 'type': 등) 전수 거부
    if (/^(?:-\s*)?(?:"[^"]*"|'[^']*')+\s*:/.test(unquotedTrimmed)) {
      throw new ContainerPreflightError(
        'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
        `docker-compose.yml(${lineNo}행)에 인용된 YAML 매핑 키 문법은 Fail-Closed 정책에 의해 허용되지 않습니다.`,
      );
    }

    // live_paper 오버라이드 파일에 한해 승인된 서비스 섹션의 공식 Docker Compose 병합 태그(!override / dns: !reset [])만 선택 허용
    let tagCheckUnquoted = unquoted;
    let approvedOverrideTagOnSection = false;
    if (
      allowOverrideTags &&
      topKey === 'services' &&
      currentService !== null &&
      indent > serviceIndent &&
      (sectionIndent === -1 || indent <= sectionIndent)
    ) {
      const secPreview = /^([a-zA-Z0-9._-]+)\s*:\s*(.*)$/.exec(unquotedTrimmed);
      if (secPreview && ALLOWED_COMPOSE_OVERRIDE_TAG_SECTIONS.has(secPreview[1]!)) {
        const keyName = secPreview[1]!;
        const restPart = secPreview[2]!.trim();
        if (
          (keyName === 'dns' && /^!reset\s*\[\s*\]$/.test(restPart)) ||
          (keyName === 'networks' && /^!override(?:\s+\[\s*[a-zA-Z0-9._-]+\s*\])?$/.test(restPart)) ||
          (keyName !== 'dns' && keyName !== 'networks' && restPart === '!override')
        ) {
          tagCheckUnquoted = unquoted.replace(/!(?:override|reset)\b/, ' ');
          approvedOverrideTagOnSection = true;
        }
      }
    }

    // YAML 명시적 복합 키(? key), 모든 위치의 비승인 태그(!tag / !!str / ! foo), 문서 구분자(--- / ...), 매핑·목록 블록 스칼라(| / >) 거부
    if (
      /^\?(?:\s|$)/.test(unquotedTrimmed) ||
      /(?:^|[\s:,\[\{])!(?:!|[a-zA-Z0-9_<]|\s|$)/.test(tagCheckUnquoted) ||
      /^(?:---|\.\.\.)(?:\s|$)/.test(unquotedTrimmed) ||
      /(?:^|:\s*|-\s*)[|>][+-0-9]*\s*$/.test(unquotedTrimmed)
    ) {
      throw new ContainerPreflightError(
        'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
        `docker-compose.yml(${lineNo}행)에 허용되지 않는 고급 YAML 문법(태그/복합 키/블록 스칼라)이 포함되어 있습니다.`,
      );
    }
    if (/^(?:-\s+)?<<\s*:/.test(unquotedTrimmed)) {
      throw new ContainerPreflightError(
        'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
        `docker-compose.yml(${lineNo}행)에 YAML 머지 키(<<:)는 Fail-Closed 정책에 의해 허용되지 않습니다.`,
      );
    }
    if (/(?:^|[\s:,\[\{])(?:&|\*)[a-zA-Z0-9_.-]+/.test(unquoted)) {
      throw new ContainerPreflightError(
        'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
        `docker-compose.yml(${lineNo}행)에 YAML 앵커(&) 또는 별칭(*) 문법은 허용되지 않습니다.`,
      );
    }

    if (indent === 0) {
      const topMatch = /^([a-zA-Z0-9._-]+)\s*:(.*)$/.exec(trimmed);
      if (!topMatch) {
        throw new ContainerPreflightError(
          'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
          `docker-compose.yml(${lineNo}행) 최상위 매핑 키 문법을 인식할 수 없습니다.`,
        );
      }
      topKey = topMatch[1]!;
      const topInlineRest = topMatch[2]!.trim();
      serviceIndent = -1;
      currentService = null;
      sectionIndent = -1;
      currentSection = null;
      volItemIndent = -1;

      if (topKey !== 'services' && topKey !== 'networks') {
        throw new ContainerPreflightError(
          'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
          `docker-compose.yml(${lineNo}행)의 최상위 '${topKey}:' 섹션은 허용되지 않습니다(services, networks만 허용).`,
        );
      }
      if (topInlineRest.length > 0) {
        throw new ContainerPreflightError(
          'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
          `docker-compose.yml(${lineNo}행)의 최상위 '${topKey}:' 인라인 선언은 허용되지 않습니다.`,
        );
      }
      continue;
    }

    if (topKey === 'services') {
      if (serviceIndent === -1 || indent <= serviceIndent) {
        if (
          (serviceIndent !== -1 && indent !== serviceIndent) ||
          !/^[a-zA-Z0-9._-]+\s*:\s*$/.test(trimmed)
        ) {
          throw new ContainerPreflightError(
            'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
            `docker-compose.yml(${lineNo}행) 서비스 선언 키 문법을 인식할 수 없습니다.`,
          );
        }
        serviceIndent = indent;
        currentService = trimmed.replace(/:\s*$/, '').trim();
        sectionIndent = -1;
        currentSection = null;
        volItemIndent = -1;
        continue;
      }
      if (!currentService) continue;

      if (sectionIndent === -1 || indent <= sectionIndent) {
        if (sectionIndent !== -1 && indent !== sectionIndent) {
          throw new ContainerPreflightError(
            'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
            `서비스(${currentService}, ${lineNo}행) 속성 들여쓰기가 일관되지 않습니다.`,
          );
        }
        const secMatch = /^([a-zA-Z0-9._-]+)\s*:(.*)$/.exec(trimmed);
        if (!secMatch) {
          throw new ContainerPreflightError(
            'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
            `서비스(${currentService}, ${lineNo}행) 속성 매핑 키 문법을 인식할 수 없습니다.`,
          );
        }
        sectionIndent = indent;
        currentSection = secMatch[1]!;
        volItemIndent = -1;
        const inlineRest = secMatch[2]!.trim();

        if (!ALLOWED_COMPOSE_SERVICE_KEYS.has(currentSection)) {
          throw new ContainerPreflightError(
            'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
            `서비스(${currentService}, ${lineNo}행)의 '${currentSection}:' 속성은 허용 목록(ALLOWED_COMPOSE_SERVICE_KEYS)에 없어 차단되었습니다.`,
          );
        }
        if (
          currentSection === 'volumes' &&
          inlineRest.length > 0 &&
          !(approvedOverrideTagOnSection && inlineRest === '!override')
        ) {
          throw new ContainerPreflightError(
            'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
            `서비스(${currentService}, ${lineNo}행)의 인라인 'volumes: ${inlineRest}' 문법은 허용되지 않습니다.`,
          );
        }
        if (
          currentSection === 'tmpfs' &&
          inlineRest.length > 0 &&
          !(approvedOverrideTagOnSection && inlineRest === '!override')
        ) {
          throw new ContainerPreflightError(
            'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
            `서비스(${currentService}, ${lineNo}행)의 인라인 'tmpfs:' 문법은 허용되지 않습니다.`,
          );
        }
        continue;
      }

      if (currentSection === 'volumes' && indent > sectionIndent) {
        if (trimmed.startsWith('-')) {
          if (volItemIndent !== -1 && indent !== volItemIndent) {
            throw new ContainerPreflightError(
              'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
              `서비스(${currentService}, ${lineNo}행) volumes 목록 들여쓰기가 유효하지 않습니다.`,
            );
          }
          volItemIndent = indent;
          const afterDash = trimmed.slice(1).trim();
          if (!afterDash || afterDash.startsWith('{') || afterDash.startsWith('[')) {
            throw new ContainerPreflightError(
              'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
              `서비스(${currentService}, ${lineNo}행) volumes 항목의 인라인 플로우 객체/배열 또는 빈 항목 문법은 허용되지 않습니다.`,
            );
          }
          const unquotedAfterDash = unquotedTrimmed.replace(/^-\s*/, '');
          if (/^[^:]+:(?:\s+.*)?$/.test(unquotedAfterDash)) {
            const keyPart = unquotedAfterDash.split(':')[0]!.trim();
            if (!/^[a-zA-Z0-9_]+$/.test(keyPart)) {
              throw new ContainerPreflightError(
                'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
                `서비스(${currentService}, ${lineNo}행) volumes 매핑 키(${keyPart}) 문법은 허용되지 않습니다.`,
              );
            }
          }
        } else {
          if (volItemIndent === -1 || indent <= volItemIndent) {
            throw new ContainerPreflightError(
              'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
              `서비스(${currentService}, ${lineNo}행) volumes 하위 매핑 들여쓰기를 인식할 수 없습니다.`,
            );
          }
          if (!/^([a-zA-Z0-9_]+)\s*:(.*)$/.test(trimmed)) {
            throw new ContainerPreflightError(
              'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
              `서비스(${currentService}, ${lineNo}행) volumes 하위 속성 키 문법을 인식할 수 없습니다.`,
            );
          }
        }
      }

      if (currentSection === 'tmpfs' && currentService === 'gon-stock03' && indent > sectionIndent) {
        if (trimmed.startsWith('-')) {
          const rawTmpfs = unquoteYamlScalar(trimmed.slice(1).trim());
          const tmpfsTarget = posix.normalize((rawTmpfs.split(':')[0] ?? '').trim());
          if (tmpfsTarget !== '/tmp') {
            throw new ContainerPreflightError(
              'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
              `gon-stock03 서비스의 tmpfs 마운트는 '/tmp'만 허용됩니다(감지됨: ${tmpfsTarget}).`,
            );
          }
        }
      }
    }
  }
}

function isHostPathLikeVolumeSource(src: string): boolean {
  return src.startsWith('.') || src.startsWith('/') || src.startsWith('~');
}

/**
 * `docker-compose.yml`에서 서비스별 모든 `volumes` 항목(`bind`, `volume`, `tmpfs`, 익명 단축 볼륨 포함)을 빠짐없이 파싱한다.
 */
export function parseComposeVolumes(yamlContent: string): ComposeBindMountSpec[] {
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
    const rawSource = (activeItem.source ?? '').trim();
    const resolvedType =
      activeItem.type && activeItem.type.length > 0
        ? activeItem.type
        : rawSource.length > 0 && isHostPathLikeVolumeSource(rawSource)
          ? 'bind'
          : 'volume';
    const anonymous = resolvedType !== 'bind' && rawSource.length === 0;
    mounts.push({
      service: activeItem.service,
      type: resolvedType,
      source: rawSource,
      target: (activeItem.target ?? '').trim(),
      readOnly: activeItem.readOnly,
      createHostPath: activeItem.createHostPath,
      anonymous,
    });
    activeItem = null;
    itemIndent = -1;
  };

  for (const rawLine of lines) {
    const noComment = stripYamlComment(rawLine);
    if (!noComment.trim()) continue;
    const unquotedTrimmed = maskQuotedYamlLiterals(noComment).trim();
    if (/^(?:-\s*)?(?:"[^"]*"|'[^']*')+\s*:/.test(unquotedTrimmed)) {
      throw new ContainerPreflightError(
        'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
        'docker-compose.yml에 인용된 YAML 매핑 키 문법은 허용되지 않습니다.',
      );
    }
    const indent = noComment.match(/^ */)?.[0].length ?? 0;
    const trimmed = noComment.trim();

    if (indent === 0) {
      flushActive();
      currentService = null;
      currentSection = null;
      serviceIndent = -1;
      sectionIndent = -1;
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
      // YAML long-syntax 매핑 키는 `key:` 뒤가 줄 끝이거나 공백이어야 한다(`source:target` 단축 문법과 구분).
      const longMappingMatch = /^([a-zA-Z_][a-zA-Z0-9_-]*)\s*:(?:\s+(.*))?$/.exec(afterDash);

      if (!longMappingMatch) {
        const unquoted = unquoteYamlScalar(afterDash);
        if (!unquoted.includes(':')) {
          // 단축 익명 볼륨 (예: `- /app/extra` 또는 `- "/app/extra"`)
          mounts.push({
            service: currentService,
            type: 'volume',
            source: '',
            target: unquoted.trim(),
            readOnly: false,
            createHostPath: null,
            anonymous: true,
          });
          continue;
        }
        const parts = unquoted.split(':');
        const srcPart = (parts[0] ?? '').trim();
        const targetPart = (parts[1] ?? '').trim();
        const modeTokens = (parts[2] ?? '')
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean);
        const isBind = srcPart.length > 0 && isHostPathLikeVolumeSource(srcPart);
        mounts.push({
          service: currentService,
          type: isBind ? 'bind' : 'volume',
          source: srcPart,
          target: targetPart,
          readOnly: modeTokens.includes('ro'),
          createHostPath: isBind ? true : null,
          anonymous: srcPart.length === 0,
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
      const k = longMappingMatch[1]!;
      const v = unquoteYamlScalar(longMappingMatch[2] ?? '');
      if (k === 'type') activeItem.type = v;
      else if (k === 'source') activeItem.source = v;
      else if (k === 'target') activeItem.target = v;
      else if (k === 'read_only') activeItem.readOnly = v === 'true';
      else if (k === 'bind') {
        activeItem.inBindBlock = true;
        activeItem.bindBlockIndent = indent;
        const inlineMatch = /create_host_path\s*:\s*(true|false)/.exec(v);
        if (inlineMatch) {
          activeItem.createHostPath = inlineMatch[1] === 'true';
          activeItem.inBindBlock = false;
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
      const v = unquoteYamlScalar(kv[2] ?? '');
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

export const parseComposeBindMounts = parseComposeVolumes;

/**
 * `docker-compose.yml`의 최상위 `networks` 블록을 주석·키 순서·들여쓰기(2칸/4칸 등)에 무관하게 구조적으로 파싱한다.
 */
export function parseComposeNetworks(yamlContent: string): Map<string, ComposeNetworkSpec> {
  const lines = yamlContent.split(/\r?\n/);
  const networks = new Map<
    string,
    { name: string; driver?: string; internal?: boolean; driverOpts: Record<string, string> }
  >();

  let inNetworks = false;
  let networkIndent = -1;
  let currentNet: {
    name: string;
    driver?: string;
    internal?: boolean;
    driverOpts: Record<string, string>;
  } | null = null;
  let propIndent = -1;
  let inDriverOpts = false;
  let driverOptsIndent = -1;

  for (const rawLine of lines) {
    const noComment = stripYamlComment(rawLine);
    if (!noComment.trim()) continue;
    const unquotedTrimmed = maskQuotedYamlLiterals(noComment).trim();
    if (/^(?:-\s*)?(?:"[^"]*"|'[^']*')+\s*:/.test(unquotedTrimmed)) {
      throw new ContainerPreflightError(
        'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
        'docker-compose.yml에 인용된 YAML 매핑 키 문법은 허용되지 않습니다.',
      );
    }
    const indent = noComment.match(/^ */)?.[0].length ?? 0;
    const trimmed = noComment.trim();

    if (indent === 0) {
      currentNet = null;
      networkIndent = -1;
      propIndent = -1;
      inDriverOpts = false;
      driverOptsIndent = -1;
      inNetworks = /^networks\s*:\s*$/.test(trimmed);
      continue;
    }
    if (!inNetworks) continue;

    if (
      (networkIndent === -1 && indent > 0 && /^[a-zA-Z0-9._-]+\s*:\s*$/.test(trimmed)) ||
      (networkIndent !== -1 && indent === networkIndent && /^[a-zA-Z0-9._-]+\s*:\s*$/.test(trimmed))
    ) {
      networkIndent = indent;
      const netName = unquoteYamlScalar(trimmed.replace(/:\s*$/, ''));
      currentNet = { name: netName, driverOpts: {} };
      networks.set(netName, currentNet);
      propIndent = -1;
      inDriverOpts = false;
      driverOptsIndent = -1;
      continue;
    }
    if (!currentNet) continue;

    if (inDriverOpts && indent > driverOptsIndent) {
      const optMatch = /^(['"]?[a-zA-Z0-9._-]+['"]?)\s*:\s*(.*)$/.exec(trimmed);
      if (optMatch) {
        const optKey = unquoteYamlScalar(optMatch[1]!);
        const optVal = unquoteYamlScalar(optMatch[2]!);
        currentNet.driverOpts[optKey] = optVal;
      }
      continue;
    }
    if (inDriverOpts && indent <= driverOptsIndent) {
      inDriverOpts = false;
      driverOptsIndent = -1;
    }

    if (indent > networkIndent && (propIndent === -1 || indent === propIndent)) {
      const propMatch = /^([a-zA-Z0-9._-]+)\s*:\s*(.*)$/.exec(trimmed);
      if (!propMatch) continue;
      propIndent = indent;
      const key = propMatch[1]!;
      const rawVal = propMatch[2]!.trim();
      if (key === 'driver') {
        currentNet.driver = unquoteYamlScalar(rawVal);
      } else if (key === 'internal') {
        const u = unquoteYamlScalar(rawVal);
        currentNet.internal = u === 'true' ? true : u === 'false' ? false : undefined;
      } else if (key === 'driver_opts') {
        if (!rawVal) {
          inDriverOpts = true;
          driverOptsIndent = indent;
        } else if (rawVal.startsWith('{') && rawVal.endsWith('}')) {
          const inner = rawVal.slice(1, -1).trim();
          if (inner.length > 0) {
            for (const pair of inner.split(',')) {
              const kv = /^(['"]?[a-zA-Z0-9._-]+['"]?)\s*:\s*(.*)$/.exec(pair.trim());
              if (kv) {
                currentNet.driverOpts[unquoteYamlScalar(kv[1]!)] = unquoteYamlScalar(kv[2]!);
              }
            }
          }
        }
      }
    }
  }

  return networks;
}

export interface ParsedComposeServiceContract {
  readonly image?: string;
  readonly user?: string;
  readonly readOnly?: boolean;
  readonly dnsResetEmpty: boolean;
  readonly networks: readonly string[];
  readonly ports: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
}

/**
 * 지정 서비스의 핵심 스칼라·네트워크·포트·`dns: !reset []`·`environment` 키/값을 구조적으로 파싱한다.
 */
export function parseComposeServiceContract(
  yamlContent: string,
  targetService = 'gon-stock03',
): ParsedComposeServiceContract {
  const lines = yamlContent.split(/\r?\n/);
  let inServices = false;
  let serviceIndent = -1;
  let currentService: string | null = null;
  let sectionIndent = -1;
  let currentSection: string | null = null;

  let image: string | undefined;
  let user: string | undefined;
  let readOnly: boolean | undefined;
  let dnsResetEmpty = false;
  const networks: string[] = [];
  const ports: string[] = [];
  const environment: Record<string, string> = {};

  for (const rawLine of lines) {
    const noComment = stripYamlComment(rawLine);
    if (!noComment.trim()) continue;
    const indent = noComment.match(/^ */)?.[0].length ?? 0;
    const trimmed = noComment.trim();

    if (indent === 0) {
      inServices = /^services\s*:\s*$/.test(trimmed);
      serviceIndent = -1;
      currentService = null;
      sectionIndent = -1;
      currentSection = null;
      continue;
    }
    if (!inServices) continue;

    if (
      (serviceIndent === -1 && indent > 0 && /^[a-zA-Z0-9._-]+\s*:\s*$/.test(trimmed)) ||
      (serviceIndent !== -1 && indent === serviceIndent && /^[a-zA-Z0-9._-]+\s*:\s*$/.test(trimmed))
    ) {
      serviceIndent = indent;
      currentService = trimmed.replace(/:\s*$/, '').trim();
      sectionIndent = -1;
      currentSection = null;
      continue;
    }
    if (currentService !== targetService) continue;

    if (indent > serviceIndent && (sectionIndent === -1 || indent <= sectionIndent)) {
      const m = /^([a-zA-Z0-9._-]+)\s*:\s*(.*)$/.exec(trimmed);
      if (!m) continue;
      sectionIndent = indent;
      currentSection = m[1]!;
      const rest = m[2]!.trim();

      if (currentSection === 'image' && rest) {
        image = unquoteYamlScalar(rest);
      } else if (currentSection === 'user' && rest) {
        user = unquoteYamlScalar(rest);
      } else if (currentSection === 'read_only' && rest) {
        const u = unquoteYamlScalar(rest);
        readOnly = u === 'true' ? true : u === 'false' ? false : undefined;
      } else if (currentSection === 'dns' && /^!reset\s*\[\s*\]$/.test(rest)) {
        dnsResetEmpty = true;
      } else if (currentSection === 'networks') {
        const inlineNet = /^(?:!override\s+)?\[\s*([^\]]*)\s*\]$/.exec(rest);
        if (inlineNet && inlineNet[1]!.trim().length > 0) {
          for (const item of inlineNet[1]!.split(',')) {
            const n = unquoteYamlScalar(item.trim());
            if (n) networks.push(n);
          }
        }
      }
      continue;
    }

    if (indent > sectionIndent && currentSection === 'networks' && trimmed.startsWith('-')) {
      const n = unquoteYamlScalar(trimmed.slice(1).trim());
      if (n) networks.push(n);
    } else if (indent > sectionIndent && currentSection === 'ports' && trimmed.startsWith('-')) {
      const p = unquoteYamlScalar(trimmed.slice(1).trim());
      if (p) ports.push(p);
    } else if (indent > sectionIndent && currentSection === 'environment') {
      if (trimmed.startsWith('-')) {
        const item = unquoteYamlScalar(trimmed.slice(1).trim());
        const eqIdx = item.indexOf('=');
        if (eqIdx > 0) {
          environment[item.slice(0, eqIdx).trim()] = item.slice(eqIdx + 1).trim();
        } else if (item) {
          environment[item] = '';
        }
      } else {
        const kv = /^([a-zA-Z0-9_]+)\s*:\s*(.*)$/.exec(trimmed);
        if (kv) {
          environment[kv[1]!] = unquoteYamlScalar(kv[2] ?? '');
        }
      }
    }
  }

  return {
    image,
    user,
    readOnly,
    dnsResetEmpty,
    networks,
    ports,
    environment,
  };
}

export interface ProtectedPathFsProbe {
  readonly lstatBigInt?: (targetPath: string) => { dev: bigint; ino: bigint };
  readonly statBigInt?: (targetPath: string) => { dev: bigint; ino: bigint };
  readonly realpath?: (targetPath: string) => string;
}

export interface ResolveMergedComposeConfigParams {
  readonly repoDir: string;
  readonly mode: ContainerRuntimeMode;
  readonly composeFiles: readonly string[];
}

export type ResolveMergedComposeConfigFn = (
  params: ResolveMergedComposeConfigParams,
) => unknown;

export interface ContainerPreflightOptions {
  repoDir?: string;
  mode?: ContainerRuntimeMode;
  composeFileName?: string;
  livePaperComposeFileName?: string;
  prepare?: boolean;
  env?: NodeJS.ProcessEnv;
  expectedUid?: number | null;
  expectedGid?: number | null;
  getUid?: () => number;
  getGid?: () => number;
  statIdentityForTest?: (targetPath: string) => DirectoryDeviceInode;
  /** 단위 테스트용 추가 호스트 보호 디렉터리 물리 `(dev, ino)` 목록 주입. */
  protectedDeviceInodesForTest?: readonly DirectoryDeviceInode[];
  /** 단위 테스트용 보호 경로 조회(`lstatSync`/`statSync`/`realpathSync`) 예외(EACCES/EPERM/EIO 등) 시뮬레이션 훅. */
  protectedPathFsProbeForTest?: ProtectedPathFsProbe;
  /** 단위 테스트용 하위 디렉터리 탐색 깊이 상한 오버라이드(기본 16). */
  maxSubtreeDepthForTest?: number;
  /** 단위 테스트용 호스트 `/proc/self/mountinfo` 원문 주입 콜백(동일 dev 비순환 하위 bind mount 시뮬레이션용). */
  readHostMountInfo?: () => string;
  /**
   * 단위 테스트 또는 커스텀 검증용 Docker Compose 최종 병합 설정(`docker compose ... config --no-interpolate --format json`) 해석 콜백.
   * 미지정 시 실제 `docker compose` CLI를 데몬 비접촉(`DOCKER_HOST=unix:///dev/null`)으로 호출해 최종 병합 JSON을 파싱한다.
   */
  resolveMergedComposeConfig?: ResolveMergedComposeConfigFn;
}

export interface ContainerPreflightSummary {
  readonly ok: true;
  readonly mode: ContainerRuntimeMode;
  readonly prepared: boolean;
  readonly repoDir: string;
  readonly mergedComposeVerified: true;
  readonly createdDirs: readonly string[];
  readonly verifiedDirs: readonly string[];
}

const SAFE_COMPOSE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,120}$/;

function sanitizeComposeEnvKeyName(rawKey: string): string {
  return SAFE_COMPOSE_ENV_KEY_RE.test(rawKey) ? rawKey : 'REDACTED_ENV_KEY';
}

/**
 * 실제 `docker compose -f ... config --no-interpolate --format json`을 실행해 Docker 최종 병합 모델을 반환한다.
 * - `DOCKER_HOST=unix:///dev/null`로 고정해 호스트 `docker.sock`에 절대 접촉하지 않는다.
 * - 실패 시 시크릿 값 유출 방지를 위해 원시 stdout/stderr를 에러 메시지에 포함하지 않는다.
 */
export function resolveMergedComposeConfigViaDockerCli(
  params: ResolveMergedComposeConfigParams,
  cliOverridesForTest?: {
    readonly dockerBin?: string;
    readonly envPath?: string;
    readonly timeoutMs?: number;
  },
): unknown {
  const args: string[] = ['compose'];
  for (const file of params.composeFiles) {
    args.push('-f', file);
  }
  args.push('config', '--no-interpolate', '--format', 'json');

  let rawJson: string;
  try {
    rawJson = execFileSync(cliOverridesForTest?.dockerBin ?? 'docker', args, {
      cwd: params.repoDir,
      env: {
        PATH: cliOverridesForTest?.envPath ?? process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: process.env.HOME ?? '/tmp',
        DOCKER_HOST: 'unix:///dev/null',
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: cliOverridesForTest?.timeoutMs ?? 15_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      'docker compose config --no-interpolate --format json 실행에 실패하여 최종 병합 구성을 검증할 수 없습니다.',
    );
  }

  try {
    return JSON.parse(rawJson) as unknown;
  } catch {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      'docker compose config --format json 출력이 유효한 JSON이 아닙니다.',
    );
  }
}

function extractMergedEnvironmentKeyInfo(rawEnv: unknown): {
  readonly rawKeys: readonly string[];
  readonly sanitizedKeys: readonly string[];
  readonly containerModeState: 'demo' | 'live_paper' | 'invalid' | 'missing';
} {
  if (rawEnv === undefined || rawEnv === null) {
    return { rawKeys: [], sanitizedKeys: [], containerModeState: 'missing' };
  }
  const rawKeys: string[] = [];
  let containerModeState: 'demo' | 'live_paper' | 'invalid' | 'missing' = 'missing';

  const inspectPair = (key: string, val: unknown) => {
    rawKeys.push(key);
    if (key === 'GON_STOCK_CONTAINER_MODE') {
      if (val === 'demo') containerModeState = 'demo';
      else if (val === 'live_paper') containerModeState = 'live_paper';
      else containerModeState = 'invalid';
    }
  };

  if (Array.isArray(rawEnv)) {
    for (const item of rawEnv) {
      if (typeof item !== 'string') {
        throw new ContainerPreflightError(
          'PREFLIGHT_COMPOSE_INVALID',
          '병합된 Compose environment 배열에 문자열이 아닌 항목이 포함되어 있습니다.',
        );
      }
      const eqIdx = item.indexOf('=');
      if (eqIdx >= 0) {
        inspectPair(item.slice(0, eqIdx).trim(), item.slice(eqIdx + 1));
      } else {
        inspectPair(item.trim(), undefined);
      }
    }
  } else if (typeof rawEnv === 'object') {
    for (const [k, v] of Object.entries(rawEnv as Record<string, unknown>)) {
      inspectPair(k, v);
    }
  } else {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      '병합된 Compose environment 형식을 인식할 수 없습니다.',
    );
  }

  return {
    rawKeys,
    sanitizedKeys: rawKeys.map(sanitizeComposeEnvKeyName),
    containerModeState,
  };
}

/**
 * Docker Compose가 최종 병합한 JSON 모델(`services.gon-stock03`, `networks`)에서 직접
 * 포트·브리지 네트워크·하드닝 옵션·볼륨·환경변수(키 이름 전용, 값 비노출) 계약을 전수 검증한다.
 */
export function validateMergedComposeConfigJson(params: {
  mergedConfig: unknown;
  mode: ContainerRuntimeMode;
  repoDir: string;
  expectedMounts: readonly ComposeBindMountSpec[];
}): void {
  const { mergedConfig, mode, repoDir, expectedMounts } = params;
  if (!mergedConfig || typeof mergedConfig !== 'object' || Array.isArray(mergedConfig)) {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      'Docker 최종 병합 Compose 설정이 유효한 객체가 아닙니다.',
    );
  }
  const root = mergedConfig as Record<string, unknown>;
  const servicesObj = root.services;
  if (!servicesObj || typeof servicesObj !== 'object' || Array.isArray(servicesObj)) {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      'Docker 최종 병합 Compose 설정에 services 블록이 존재하지 않습니다.',
    );
  }
  const serviceNames = Object.keys(servicesObj as Record<string, unknown>);
  if (serviceNames.length !== 1 || serviceNames[0] !== 'gon-stock03') {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      `Docker 최종 병합 Compose에는 단일 'gon-stock03' 서비스만 허용됩니다(감지된 서비스 수: ${serviceNames.length}).`,
    );
  }
  const svcRaw = (servicesObj as Record<string, unknown>)['gon-stock03'];
  if (!svcRaw || typeof svcRaw !== 'object' || Array.isArray(svcRaw)) {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      'Docker 최종 병합 gon-stock03 서비스 정의가 유효하지 않습니다.',
    );
  }
  const svc = svcRaw as Record<string, unknown>;

  // 1) environment: 키 이름만 검사하여 KIS_* / INFISICAL_* / 프록시 / 인라인 매핑 우회 선차단 (값 절대 비출력!)
  const envInfo = extractMergedEnvironmentKeyInfo(svc.environment);
  const forbiddenSecretKeys = envInfo.rawKeys
    .filter((k) => FORBIDDEN_COMPOSE_ENV_PREFIXES.some((prefix) => k.startsWith(prefix)))
    .map(sanitizeComposeEnvKeyName);
  const proxyCheckObj: NodeJS.ProcessEnv = {};
  for (const k of envInfo.rawKeys) {
    proxyCheckObj[k] = '1';
  }
  const forbiddenProxyKeys = findForbiddenProxyEnvKeys(proxyCheckObj).map(sanitizeComposeEnvKeyName);
  if (forbiddenSecretKeys.length > 0 || forbiddenProxyKeys.length > 0) {
    const uniqueBadKeys = [...new Set([...forbiddenSecretKeys, ...forbiddenProxyKeys])].sort();
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_SECRET_ENV_FORBIDDEN',
      `Docker 최종 병합 Compose environment에 금지된 시크릿·오버라이드·프록시 키(${uniqueBadKeys.join(', ')})가 포함되어 있습니다(값 비출력 · /proc/PID/environ 노출 차단).`,
    );
  }
  if (envInfo.containerModeState !== mode) {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      `Docker 최종 병합 GON_STOCK_CONTAINER_MODE가 기대 모드('${mode}')와 일치하지 않습니다.`,
    );
  }

  // 2) 컨테이너 이미지 및 런타임 하드닝 불변식(user, read_only, init, cap_drop, security_opt)
  const expectedImage =
    mode === 'live_paper' ? 'gon-stock03:phase2-live-paper' : 'gon-stock03:phase1-demo';
  if (svc.image !== expectedImage) {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      `Docker 최종 병합 image는 '${expectedImage}'여야 합니다.`,
    );
  }
  if (svc.user !== '1000:1000') {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      "Docker 최종 병합 user는 정확히 '1000:1000'이어야 합니다.",
    );
  }
  if (svc.read_only !== true) {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      'Docker 최종 병합 read_only는 true여야 합니다.',
    );
  }
  if (svc.init !== true) {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      'Docker 최종 병합 init(좀비 회수 및 PID 1 신호 전달)은 true여야 합니다.',
    );
  }
  if (
    !Array.isArray(svc.cap_drop) ||
    !svc.cap_drop.some((cap) => typeof cap === 'string' && cap.toUpperCase() === 'ALL')
  ) {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      "Docker 최종 병합 cap_drop에 'ALL'이 포함되어야 합니다.",
    );
  }
  if (
    !Array.isArray(svc.security_opt) ||
    !svc.security_opt.includes('no-new-privileges:true')
  ) {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      "Docker 최종 병합 security_opt에 'no-new-privileges:true'가 포함되어야 합니다.",
    );
  }

  // 3) ports: 정확히 127.0.0.1:4303->4303/tcp 및 127.0.0.1:4304->4304/tcp 루프백 2건만 존재 (비루프백·병합 누적으로 인한 3개 포트·누락 즉시 거부)
  if (!Array.isArray(svc.ports) || svc.ports.length !== 2) {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      `Docker 최종 병합 gon-stock03 포트는 정확히 2개(127.0.0.1:4303, 127.0.0.1:4304)여야 합니다(현재: ${Array.isArray(svc.ports) ? svc.ports.length : 0}개).`,
    );
  }
  const verifiedPortTuples = new Set<string>();
  for (const rawPort of svc.ports) {
    if (!rawPort || typeof rawPort !== 'object' || Array.isArray(rawPort)) {
      throw new ContainerPreflightError(
        'PREFLIGHT_COMPOSE_INVALID',
        'Docker 최종 병합 포트 항목 형식이 유효하지 않습니다.',
      );
    }
    const pObj = rawPort as Record<string, unknown>;
    const hostIp = typeof pObj.host_ip === 'string' ? pObj.host_ip.trim() : '';
    const protocol =
      pObj.protocol === undefined ? 'tcp' : typeof pObj.protocol === 'string' ? pObj.protocol : '';
    const published =
      typeof pObj.published === 'string' || typeof pObj.published === 'number'
        ? String(pObj.published)
        : '';
    const target =
      typeof pObj.target === 'number' || typeof pObj.target === 'string'
        ? String(pObj.target)
        : '';
    if (hostIp !== '127.0.0.1' || protocol !== 'tcp') {
      throw new ContainerPreflightError(
        'PREFLIGHT_COMPOSE_INVALID',
        `비루프백 또는 비-TCP 포트 노출이 감지되어 차단했습니다(host_ip=${hostIp || '0.0.0.0'}, protocol=${protocol || 'unknown'}).`,
      );
    }
    verifiedPortTuples.add(`${hostIp}:${published}->${target}/${protocol}`);
  }
  if (
    verifiedPortTuples.size !== 2 ||
    !verifiedPortTuples.has('127.0.0.1:4303->4303/tcp') ||
    !verifiedPortTuples.has('127.0.0.1:4304->4304/tcp')
  ) {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      'Docker 최종 병합 포트는 오직 127.0.0.1:4303->4303/tcp 및 127.0.0.1:4304->4304/tcp 2건만 허용됩니다.',
    );
  }

  // 4) services.gon-stock03.networks, dns 및 최상위 networks 브리지 계약 검증
  let svcNetNames: string[] = [];
  if (Array.isArray(svc.networks)) {
    svcNetNames = svc.networks.filter((n): n is string => typeof n === 'string');
    if (svcNetNames.length !== svc.networks.length) {
      throw new ContainerPreflightError(
        'PREFLIGHT_NETWORK_CONFIG_INVALID',
        '서비스 networks 배열에 비문자열 항목이 포함되어 있습니다.',
      );
    }
  } else if (svc.networks && typeof svc.networks === 'object') {
    svcNetNames = Object.keys(svc.networks as Record<string, unknown>);
  }
  const expectedNetKey = mode === 'live_paper' ? 'live_paper_egress' : 'demo_isolated';
  const expectedBridgeName = mode === 'live_paper' ? 'br-gonstocklp' : 'br-gonstock03';
  const expectedMasquerade = mode === 'live_paper' ? 'true' : 'false';

  if (svcNetNames.length !== 1 || svcNetNames[0] !== expectedNetKey) {
    throw new ContainerPreflightError(
      'PREFLIGHT_NETWORK_CONFIG_INVALID',
      `Docker 최종 병합 gon-stock03 네트워크는 단독 '${expectedNetKey}'여야 합니다(현재: ${svcNetNames.join(', ') || 'none'}).`,
    );
  }

  const topNetworks = root.networks;
  if (!topNetworks || typeof topNetworks !== 'object' || Array.isArray(topNetworks)) {
    throw new ContainerPreflightError(
      'PREFLIGHT_NETWORK_CONFIG_INVALID',
      'Docker 최종 병합 Compose 설정에 최상위 networks 정의가 없습니다.',
    );
  }
  const netDefRaw = (topNetworks as Record<string, unknown>)[expectedNetKey];
  if (!netDefRaw || typeof netDefRaw !== 'object' || Array.isArray(netDefRaw)) {
    throw new ContainerPreflightError(
      'PREFLIGHT_NETWORK_CONFIG_INVALID',
      `최상위 networks에 '${expectedNetKey}' 정의가 존재하지 않습니다.`,
    );
  }
  const netDef = netDefRaw as Record<string, unknown>;
  const driverOpts =
    netDef.driver_opts && typeof netDef.driver_opts === 'object' && !Array.isArray(netDef.driver_opts)
      ? (netDef.driver_opts as Record<string, unknown>)
      : {};
  const actualBridgeName =
    typeof driverOpts['com.docker.network.bridge.name'] === 'string'
      ? driverOpts['com.docker.network.bridge.name']
      : '';
  const actualMasq = String(driverOpts['com.docker.network.bridge.enable_ip_masquerade'] ?? '');
  const actualIcc = String(driverOpts['com.docker.network.bridge.enable_icc'] ?? '');
  if (
    netDef.driver !== 'bridge' ||
    (mode === 'live_paper' && netDef.internal === true) ||
    actualBridgeName !== expectedBridgeName ||
    Buffer.byteLength(actualBridgeName, 'utf8') > 15 ||
    actualMasq !== expectedMasquerade ||
    actualIcc !== 'false'
  ) {
    throw new ContainerPreflightError(
      'PREFLIGHT_NETWORK_CONFIG_INVALID',
      `Docker 최종 병합 브리지 계약(${expectedNetKey}: driver=bridge, name=${expectedBridgeName}, masquerade=${expectedMasquerade}, icc=false)이 일치하지 않습니다.`,
    );
  }

  if (mode === 'demo') {
    if (!Array.isArray(svc.dns) || svc.dns.length !== 1 || svc.dns[0] !== '127.0.0.1') {
      throw new ContainerPreflightError(
        'PREFLIGHT_NETWORK_CONFIG_INVALID',
        "DEMO 모드 최종 병합 dns는 정확히 ['127.0.0.1'] 블랙홀이어야 합니다.",
      );
    }
  } else {
    if (svc.dns !== undefined && (!Array.isArray(svc.dns) || svc.dns.length !== 0)) {
      throw new ContainerPreflightError(
        'PREFLIGHT_NETWORK_CONFIG_INVALID',
        "live_paper 모드 최종 병합 dns는 'dns: !reset []'에 의해 완전히 비워져야 합니다.",
      );
    }
  }

  // 5) volumes: demo 5대 / live_paper 6대 bind + create_host_path === false + read_only 일치 검증
  if (!Array.isArray(svc.volumes) || svc.volumes.length !== expectedMounts.length) {
    throw new ContainerPreflightError(
      'PREFLIGHT_MISSING_REQUIRED_MOUNTS',
      `Docker 최종 병합 volumes 수(${Array.isArray(svc.volumes) ? svc.volumes.length : 0})가 필수 ${expectedMounts.length}개와 일치하지 않습니다.`,
    );
  }
  for (const rawVol of svc.volumes) {
    if (!rawVol || typeof rawVol !== 'object' || Array.isArray(rawVol)) {
      throw new ContainerPreflightError(
        'PREFLIGHT_MISSING_REQUIRED_MOUNTS',
        'Docker 최종 병합 volumes 항목이 객체 형식이 아닙니다.',
      );
    }
    const vObj = rawVol as Record<string, unknown>;
    if (vObj.type !== 'bind') {
      throw new ContainerPreflightError(
        'PREFLIGHT_MISSING_REQUIRED_MOUNTS',
        `gon-stock03 서비스에는 type='bind' 볼륨만 허용됩니다(감지됨: ${String(vObj.type)}).`,
      );
    }
    const bindSub =
      vObj.bind && typeof vObj.bind === 'object' && !Array.isArray(vObj.bind)
        ? (vObj.bind as Record<string, unknown>)
        : null;
    if (!bindSub || bindSub.create_host_path !== false) {
      throw new ContainerPreflightError(
        'PREFLIGHT_CREATE_HOST_PATH_MUST_BE_FALSE',
        `Docker 최종 병합 바인드 볼륨(target=${String(vObj.target ?? '')})에 bind.create_host_path: false가 누락되었습니다.`,
      );
    }
  }

  for (const exp of expectedMounts) {
    const expAbsSource = resolve(repoDir, exp.source);
    const matches = (svc.volumes as Array<Record<string, unknown>>).filter((vObj) => {
      const srcStr = typeof vObj.source === 'string' ? vObj.source : '';
      if (!srcStr) return false;
      const actualAbsSource = isAbsolute(srcStr) ? resolve(srcStr) : resolve(repoDir, srcStr);
      return (
        vObj.type === 'bind' &&
        actualAbsSource === expAbsSource &&
        vObj.target === exp.target &&
        Boolean(vObj.read_only) === exp.readOnly
      );
    });
    if (matches.length !== 1) {
      throw new ContainerPreflightError(
        'PREFLIGHT_MISSING_REQUIRED_MOUNTS',
        `Docker 최종 병합 필수 마운트 계약 불일치 또는 누락: ${exp.source} -> ${exp.target} (ro=${exp.readOnly})`,
      );
    }
  }
}

function inodeKey(id: DirectoryDeviceInode): string {
  return `${id.dev.toString()}:${id.ino.toString()}`;
}

function isMissingPathErrno(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

interface ProbedProtectedHostState {
  readonly protectedInodes: Map<string, string>;
  readonly protectedAncestorInodes: Map<string, string>;
  readonly canonicalProtectedPaths: readonly string[];
}

/**
 * 호스트 보호 경로 집합을 `lstatSync`/`statSync`/`realpathSync`로 조회한다.
 * - `ENOENT`/`ENOTDIR`만 미존재로 간주하며, `EACCES`/`EPERM`/`EIO`/`ELOOP` 등 모든 조회 오류는 즉시 Fail-Closed 차단한다.
 * - 실존 보호 경로 자체의 `(dev, ino)`(`protectedInodes`)와 실존 보호 경로의 루트까지 모든 조상 체인 `(dev, ino)`(`protectedAncestorInodes`)를 함께 수집한다.
 */
function collectProbedProtectedHostState(params: {
  protectedPaths: readonly string[];
  readIdentity: (targetPath: string) => DirectoryDeviceInode;
  extraForTest?: readonly DirectoryDeviceInode[];
  fsProbe?: ProtectedPathFsProbe;
}): ProbedProtectedHostState {
  const { protectedPaths, readIdentity, extraForTest, fsProbe } = params;
  const doLstat =
    fsProbe?.lstatBigInt ??
    ((targetPath: string) => {
      const st = lstatSync(targetPath, { bigint: true });
      return { dev: st.dev, ino: st.ino };
    });
  const doStat =
    fsProbe?.statBigInt ??
    ((targetPath: string) => {
      const st = statSync(targetPath, { bigint: true });
      return { dev: st.dev, ino: st.ino };
    });
  const doRealpath = fsProbe?.realpath ?? ((targetPath: string) => realpathSync(targetPath));

  const safeProbeLstat = (targetPath: string): DirectoryDeviceInode | undefined => {
    try {
      return doLstat(targetPath);
    } catch (err) {
      if (isMissingPathErrno(err)) return undefined;
      const errCode = (err as NodeJS.ErrnoException | undefined)?.code ?? 'UNKNOWN';
      throw new ContainerPreflightError(
        'PREFLIGHT_PROTECTED_PATH_PROBE_FAILED',
        `호스트 보호 경로(${targetPath}) lstat 조회 중 오류(${errCode})가 발생해 Fail-Closed 중단했습니다.`,
      );
    }
  };

  const safeProbeStat = (targetPath: string): DirectoryDeviceInode | undefined => {
    try {
      return doStat(targetPath);
    } catch (err) {
      if (isMissingPathErrno(err)) return undefined;
      const errCode = (err as NodeJS.ErrnoException | undefined)?.code ?? 'UNKNOWN';
      throw new ContainerPreflightError(
        'PREFLIGHT_PROTECTED_PATH_PROBE_FAILED',
        `호스트 보호 경로(${targetPath}) stat 조회 중 오류(${errCode})가 발생해 Fail-Closed 중단했습니다.`,
      );
    }
  };

  const safeProbeRealpath = (targetPath: string): string | undefined => {
    try {
      return doRealpath(targetPath);
    } catch (err) {
      if (isMissingPathErrno(err)) return undefined;
      const errCode = (err as NodeJS.ErrnoException | undefined)?.code ?? 'UNKNOWN';
      throw new ContainerPreflightError(
        'PREFLIGHT_PROTECTED_PATH_PROBE_FAILED',
        `호스트 보호 경로(${targetPath}) realpath 조회 중 오류(${errCode})가 발생해 Fail-Closed 중단했습니다.`,
      );
    }
  };

  const protectedInodes = new Map<string, string>();
  const protectedAncestorInodes = new Map<string, string>();
  const canonicalSet = new Set<string>();

  const recordProtectedAncestorChain = (existingPath: string, originLabel: string) => {
    let curr = resolve(existingPath);
    const rootPath = parse(curr).root;
    while (true) {
      const lst = safeProbeLstat(curr);
      if (lst) {
        protectedAncestorInodes.set(inodeKey(lst), originLabel);
        try {
          const customId = readIdentity(curr);
          protectedAncestorInodes.set(inodeKey(customId), originLabel);
        } catch (err) {
          if (!isMissingPathErrno(err)) {
            throw new ContainerPreflightError(
              'PREFLIGHT_PROTECTED_PATH_PROBE_FAILED',
              `호스트 보호 조상 경로(${curr}) 식별자 조회에 실패했습니다.`,
            );
          }
        }
      }
      if (curr === rootPath) break;
      const next = dirname(curr);
      if (next === curr) break;
      curr = next;
    }
  };

  for (const rawPath of protectedPaths) {
    const absPath = resolve(rawPath);
    canonicalSet.add(posix.normalize(absPath));

    const lst = safeProbeLstat(absPath);
    const st = safeProbeStat(absPath);
    const real = safeProbeRealpath(absPath);

    if (lst) {
      protectedInodes.set(inodeKey(lst), absPath);
      try {
        const customId = readIdentity(absPath);
        protectedInodes.set(inodeKey(customId), absPath);
      } catch (err) {
        if (!isMissingPathErrno(err)) {
          throw new ContainerPreflightError(
            'PREFLIGHT_PROTECTED_PATH_PROBE_FAILED',
            `호스트 보호 경로(${absPath}) 식별자 조회에 실패했습니다.`,
          );
        }
      }
      recordProtectedAncestorChain(absPath, absPath);
    }

    if (st) {
      protectedInodes.set(inodeKey(st), absPath);
    }

    if (real !== undefined) {
      const normReal = posix.normalize(real);
      canonicalSet.add(normReal);
      const realLst = safeProbeLstat(real);
      if (realLst) {
        protectedInodes.set(inodeKey(realLst), absPath);
      }
      recordProtectedAncestorChain(real, absPath);
    } else {
      // 미존재 보호 경로도 가장 깊은 실존 조상까지 lstat/realpath를 조회해 도중의 EACCES/EPERM/EIO를 놓치지 않는다.
      const parsed = parse(absPath);
      const trailing: string[] = [];
      let probe = absPath;
      while (probe !== parsed.root) {
        const pLst = safeProbeLstat(probe);
        if (pLst) break;
        trailing.unshift(posix.basename(probe));
        const next = dirname(probe);
        if (next === probe) break;
        probe = next;
      }
      const ancestorReal = safeProbeRealpath(probe);
      if (ancestorReal !== undefined) {
        const combined =
          trailing.length > 0
            ? posix.normalize(join(ancestorReal, ...trailing))
            : posix.normalize(ancestorReal);
        canonicalSet.add(combined);
      }
    }
  }

  if (extraForTest) {
    for (const id of extraForTest) {
      protectedInodes.set(inodeKey(id), 'protectedDeviceInodesForTest');
      protectedAncestorInodes.set(inodeKey(id), 'protectedDeviceInodesForTest');
    }
  }

  return {
    protectedInodes,
    protectedAncestorInodes,
    canonicalProtectedPaths: [...canonicalSet],
  };
}

/**
 * [정방향] 대상 경로와 루트까지의 모든 실존 상위 디렉터리(`dirname` climbing)를 순회하며
 * 실존 보호 경로의 물리 `(dev, ino)` 집합과 일치하는 지점이 있으면 즉시 `PREFLIGHT_LIVE_PATH_OVERLAP`을 던진다.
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
    let lst: ReturnType<typeof lstatSync> | undefined;
    try {
      lst = lstatSync(current, { bigint: true });
    } catch (err) {
      if (!isMissingPathErrno(err)) {
        const errCode = (err as NodeJS.ErrnoException | undefined)?.code ?? 'UNKNOWN';
        throw new ContainerPreflightError(
          'PREFLIGHT_PROTECTED_PATH_PROBE_FAILED',
          `바인드 후보 조상 경로(${current}) 조회 중 오류(${errCode})가 발생해 Fail-Closed 중단했습니다.`,
        );
      }
      lst = undefined;
    }
    if (lst) {
      for (const id of [{ dev: lst.dev, ino: lst.ino }, readIdentity(current)]) {
        const matchedProtected = protectedInodes.get(inodeKey(id));
        if (matchedProtected !== undefined) {
          throw new ContainerPreflightError(
            'PREFLIGHT_LIVE_PATH_OVERLAP',
            `바인드 마운트 경로 체인(${current})의 물리 디바이스·inode가 호스트 보호 경로(${matchedProtected})와 일치합니다.`,
          );
        }
      }
    }
    if (current === rootPath) break;
    const next = dirname(current);
    if (next === current) break;
    current = next;
  }
}

/**
 * [역방향] 실존하는 후보 바인드(또는 상위 볼륨) 디렉터리의 `(dev, ino)`가
 * 실존 호스트 보호 경로의 조상 체인 `(dev, ino)`와 일치하면(후보가 보호 경로의 물리적 상위 디렉터리인 경우) 즉시 차단한다.
 */
function assertNoReverseProtectedAncestorInodeOverlap(
  candidateDir: string,
  protectedAncestorInodes: ReadonlyMap<string, string>,
  readIdentity: (p: string) => DirectoryDeviceInode,
): void {
  if (protectedAncestorInodes.size === 0) return;
  let lst: ReturnType<typeof lstatSync> | undefined;
  try {
    lst = lstatSync(candidateDir, { bigint: true });
  } catch (err) {
    if (isMissingPathErrno(err)) return;
    const errCode = (err as NodeJS.ErrnoException | undefined)?.code ?? 'UNKNOWN';
    throw new ContainerPreflightError(
      'PREFLIGHT_PROTECTED_PATH_PROBE_FAILED',
      `후보 바인드 디렉터리(${candidateDir}) 역방향 inode 조회 중 오류(${errCode})가 발생했습니다.`,
    );
  }
  if (!lst) return;

  for (const id of [{ dev: lst.dev, ino: lst.ino }, readIdentity(candidateDir)]) {
    const matchedProtected = protectedAncestorInodes.get(inodeKey(id));
    if (matchedProtected !== undefined) {
      throw new ContainerPreflightError(
        'PREFLIGHT_LIVE_PATH_OVERLAP',
        `후보 바인드 디렉터리(${candidateDir})가 호스트 보호 경로(${matchedProtected})의 물리적 상위 디렉터리와 일치하여 차단했습니다.`,
      );
    }
  }
}

function findCoveringMountEntry(
  entries: readonly ParsedMountInfoEntry[],
  targetPosixPath: string,
): ParsedMountInfoEntry | undefined {
  const normTarget = posix.normalize(targetPosixPath).replace(/\/+$/, '') || '/';
  let best: ParsedMountInfoEntry | undefined;
  let bestLen = -1;
  for (const entry of entries) {
    if (isPosixSameOrInside(normTarget, entry.mountPoint)) {
      const mpLen = entry.mountPoint === '/' ? 1 : entry.mountPoint.length;
      if (mpLen >= bestLen) {
        best = entry;
        bestLen = mpLen;
      }
    }
  }
  return best;
}

function loadAndParseHostMountInfo(
  readHostMountInfo?: () => string,
): readonly ParsedMountInfoEntry[] {
  if (process.platform !== 'linux' && readHostMountInfo === undefined) {
    return [];
  }
  let raw: string;
  try {
    raw = readHostMountInfo ? readHostMountInfo() : readFileSync('/proc/self/mountinfo', 'utf8');
  } catch {
    throw new ContainerPreflightError(
      'PREFLIGHT_SUBMOUNT_FORBIDDEN',
      '호스트 /proc/self/mountinfo를 읽지 못해 동일 파일시스템 하위 바인드 마운트 부재를 검증할 수 없습니다.',
    );
  }
  if (!raw || raw.trim().length === 0) {
    throw new ContainerPreflightError(
      'PREFLIGHT_SUBMOUNT_FORBIDDEN',
      '호스트 /proc/self/mountinfo가 비어 있어 하위 바인드 마운트 부재를 검증할 수 없습니다.',
    );
  }
  let parsed: ParsedMountInfoEntry[];
  try {
    parsed = parseLinuxMountInfo(raw);
  } catch {
    throw new ContainerPreflightError(
      'PREFLIGHT_SUBMOUNT_FORBIDDEN',
      '호스트 /proc/self/mountinfo 형식을 안전하게 파싱할 수 없어 Fail-Closed 중단했습니다.',
    );
  }
  if (parsed.length === 0) {
    throw new ContainerPreflightError(
      'PREFLIGHT_SUBMOUNT_FORBIDDEN',
      '호스트 /proc/self/mountinfo 엔트리가 0건이어서 Fail-Closed 중단했습니다.',
    );
  }
  return parsed;
}

function assertNoHostSubmountsUnderBindCandidates(
  hostMounts: readonly ParsedMountInfoEntry[],
  candidatePaths: readonly string[],
): void {
  if (hostMounts.length === 0) return;
  for (const rawCandidate of candidatePaths) {
    const normCand = posix.normalize(rawCandidate).replace(/\/+$/, '') || '/';
    const exactMatches = hostMounts.filter((e) => e.mountPoint === normCand);
    if (exactMatches.length > 1) {
      throw new ContainerPreflightError(
        'PREFLIGHT_SUBMOUNT_FORBIDDEN',
        `호스트 바인드 후보 디렉터리(${normCand})에 중복 중첩 마운트(${exactMatches.length}개)가 감지되어 차단했습니다.`,
      );
    }
    const covering = findCoveringMountEntry(hostMounts, normCand);
    for (const entry of hostMounts) {
      if (isPosixStrictDescendant(entry.mountPoint, normCand)) {
        throw new ContainerPreflightError(
          'PREFLIGHT_SUBMOUNT_FORBIDDEN',
          `호스트 바인드 후보 디렉터리(${normCand}) 하위에 별도 서브마운트(${entry.mountPoint}, mountId=${entry.mountId}, parentCover=${covering?.mountId ?? 'none'})가 감지되어 차단했습니다.`,
        );
      }
    }
  }
}

/**
 * [하위 경계 검사] 실존하는 후보 바인드 디렉터리 내부의 직속·하위 항목을 안전하게 순회하며:
 * 1) 심볼릭 링크 발견 시 `PREFLIGHT_SYMLINK_FORBIDDEN`,
 * 2) 보호 경로(및 조상) `(dev, ino)` 일치 시 `PREFLIGHT_LIVE_PATH_OVERLAP`,
 * 3) 서로 다른 파일시스템(`st.dev !== parentDev`)·`/proc/self/mountinfo` `mountId` 불일치(동일 `st.dev` 비순환 bind mount 포함)·탐색 깊이 상한 초과 시 `PREFLIGHT_SUBMOUNT_FORBIDDEN`으로 Fail-Closed 차단한다.
 */
function assertExistingBindDirSubtreeSafe(params: {
  bindDir: string;
  protectedInodes: ReadonlyMap<string, string>;
  protectedAncestorInodes: ReadonlyMap<string, string>;
  readIdentity: (p: string) => DirectoryDeviceInode;
  maxDepth: number;
  hostMounts: readonly ParsedMountInfoEntry[];
}): void {
  const {
    bindDir,
    protectedInodes,
    protectedAncestorInodes,
    readIdentity,
    maxDepth,
    hostMounts,
  } = params;
  const rootStat = lstatSync(bindDir, { bigint: true });
  const rootId = readIdentity(bindDir);
  const realBindDir = posix.normalize(realpathSync(bindDir));
  const rootCoveringMount =
    hostMounts.length > 0 ? findCoveringMountEntry(hostMounts, realBindDir) : undefined;
  if (hostMounts.length > 0 && !rootCoveringMount) {
    throw new ContainerPreflightError(
      'PREFLIGHT_SUBMOUNT_FORBIDDEN',
      `호스트 바인드 디렉터리(${bindDir})의 상위 마운트 엔트리를 /proc/self/mountinfo에서 확인할 수 없습니다.`,
    );
  }
  let visitedEntries = 0;

  const activeAncestry = new Set<string>([
    inodeKey({ dev: rootStat.dev, ino: rootStat.ino }),
    inodeKey(rootId),
  ]);

  const walk = (
    currentDir: string,
    parentKernelDev: bigint,
    parentCustomDev: bigint,
    depth: number,
  ): void => {
    let names: string[];
    try {
      names = readdirSync(currentDir);
    } catch (err) {
      const errCode = (err as NodeJS.ErrnoException | undefined)?.code ?? 'UNKNOWN';
      throw new ContainerPreflightError(
        'PREFLIGHT_PROTECTED_PATH_PROBE_FAILED',
        `후보 바인드 디렉터리 하위 경로(${currentDir}) 읽기 중 오류(${errCode})가 발생해 Fail-Closed 중단했습니다.`,
      );
    }

    for (const name of names) {
      visitedEntries += 1;
      if (visitedEntries > MAX_BIND_SUBTREE_ENTRIES) {
        throw new ContainerPreflightError(
          'PREFLIGHT_SUBMOUNT_FORBIDDEN',
          `후보 바인드 디렉터리(${bindDir}) 내부 항목 수가 안전 상한(${MAX_BIND_SUBTREE_ENTRIES})을 초과했습니다.`,
        );
      }

      const childPath = join(currentDir, name);
      let childStat: ReturnType<typeof lstatSync>;
      try {
        childStat = lstatSync(childPath, { bigint: true });
      } catch (err) {
        const errCode = (err as NodeJS.ErrnoException | undefined)?.code ?? 'UNKNOWN';
        throw new ContainerPreflightError(
          'PREFLIGHT_PROTECTED_PATH_PROBE_FAILED',
          `후보 바인드 디렉터리 하위 항목(${childPath}) 메타데이터 조회 중 오류(${errCode})가 발생했습니다.`,
        );
      }

      if (childStat.isSymbolicLink()) {
        throw new ContainerPreflightError(
          'PREFLIGHT_SYMLINK_FORBIDDEN',
          `후보 바인드 디렉터리(${bindDir}) 내부에 심볼릭 링크(${childPath})는 허용되지 않습니다.`,
        );
      }

      const childKernelId: DirectoryDeviceInode = { dev: childStat.dev, ino: childStat.ino };
      const childCustomId = readIdentity(childPath);

      for (const id of [childKernelId, childCustomId]) {
        const key = inodeKey(id);
        const matchedProtected = protectedInodes.get(key) ?? protectedAncestorInodes.get(key);
        if (matchedProtected !== undefined) {
          throw new ContainerPreflightError(
            'PREFLIGHT_LIVE_PATH_OVERLAP',
            `후보 바인드 디렉터리(${bindDir}) 하위 항목(${childPath})이 호스트 보호 경로(${matchedProtected})와 물리적으로 겹칩니다.`,
          );
        }
      }

      if (childKernelId.dev !== parentKernelDev || childCustomId.dev !== parentCustomDev) {
        throw new ContainerPreflightError(
          'PREFLIGHT_SUBMOUNT_FORBIDDEN',
          `후보 바인드 디렉터리(${bindDir}) 내부 하위 경로(${childPath})에서 서브마운트 파일시스템 경계(dev 불일치)가 감지되어 차단했습니다.`,
        );
      }

      if (rootCoveringMount !== undefined) {
        for (const probePath of [
          posix.normalize(resolve(childPath)),
          posix.normalize(realpathSync(childPath)),
        ]) {
          const childCover = findCoveringMountEntry(hostMounts, probePath);
          if (!childCover || childCover.mountId !== rootCoveringMount.mountId) {
            throw new ContainerPreflightError(
              'PREFLIGHT_SUBMOUNT_FORBIDDEN',
              `후보 바인드 디렉터리(${bindDir}) 내부 하위 경로(${childPath})의 mountId(${childCover?.mountId ?? 'none'})가 상위 마운트(${rootCoveringMount.mountId})와 달라 동일 파일시스템 서브마운트로 차단했습니다.`,
            );
          }
        }
      }

      if (childStat.isDirectory()) {
        if (depth >= maxDepth) {
          throw new ContainerPreflightError(
            'PREFLIGHT_SUBMOUNT_FORBIDDEN',
            `후보 바인드 디렉터리(${bindDir}) 하위 디렉터리 탐색 깊이(${depth + 1})가 안전 상한(${maxDepth})을 초과했습니다.`,
          );
        }
        const kernelKey = inodeKey(childKernelId);
        if (activeAncestry.has(kernelKey)) {
          throw new ContainerPreflightError(
            'PREFLIGHT_SUBMOUNT_FORBIDDEN',
            `후보 바인드 디렉터리(${bindDir}) 내부에서 순환 디렉터리 마운트가 감지되어 차단했습니다.`,
          );
        }
        activeAncestry.add(kernelKey);
        try {
          walk(childPath, childKernelId.dev, childCustomId.dev, depth + 1);
        } finally {
          activeAncestry.delete(kernelKey);
        }
      }
    }
  };

  walk(bindDir, rootStat.dev, rootId.dev, 0);
}

/**
 * `start-container.ts`와 동일한 공용 마커 검증 함수(`readVerifiedDemoLedgerMarkerReadOnly`) 및
 * 임시 사본 무결성·`ledgerId` 대조 함수(`verifySqliteIntegrityAndOriginViaTempCopy`)를 사용해 호스트 `./data/ledger`를 읽기 전용으로 검증한다.
 */
function verifyExistingHostDemoLedgerDirReadOnly(params: {
  ledgerDir: string;
  expectedUid: number | null;
  expectedGid: number | null;
  env: NodeJS.ProcessEnv;
  forbiddenDirs: readonly string[];
  boundaryRoot: string;
}): void {
  const { ledgerDir, expectedUid, expectedGid, env, forbiddenDirs, boundaryRoot } = params;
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
      expectedCreatedAt: marker.createdAt,
      expectedUid,
      expectedGid,
      env,
      forbiddenDirs,
      boundaryRoot,
    });
    if (res.mainStat) {
      verifySqliteIntegrityAndOriginViaTempCopy({
        dbFilePath: researchDbPath,
        label: RESEARCH_DB_FILENAME,
        expectedUid,
        expectedGid,
        env,
        forbiddenDirs,
        boundaryRoot,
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
 * `--mode live_paper`에서 호스트 `./data/ledger`(`workspace.sqlite` 실존 · `DEMO` 마커/`_gon_demo_ledger_origin` 부재)와
 * `./volumes/secrets`(`infisical-auth.json` `0600` · `O_NOFOLLOW` · `nlink === 1` · 스키마 및 선택 `alert-webhook.env`)를
 * 시크릿 값을 절대 출력·반환하지 않고 읽기 전용으로 검증한다.
 */
function verifyHostLivePaperSecretsAndLedgerReadOnly(params: {
  secretsDir: string;
  ledgerDir: string;
  requireFilesPresent: boolean;
  expectedUid: number | null;
  expectedGid: number | null;
  env: NodeJS.ProcessEnv;
  forbiddenDirs: readonly string[];
  boundaryRoot: string;
}): void {
  const {
    secretsDir,
    ledgerDir,
    requireFilesPresent,
    expectedUid,
    expectedGid,
    env,
    forbiddenDirs,
    boundaryRoot,
  } = params;

  const secretsDirStat = lstatSync(secretsDir, { throwIfNoEntry: false });
  if (secretsDirStat) {
    const authFilePath = join(secretsDir, LIVE_PAPER_INFISICAL_AUTH_FILENAME);
    const authStat = lstatSync(authFilePath, { throwIfNoEntry: false });
    if (requireFilesPresent || authStat !== undefined) {
      try {
        const machineAuth = readStrictProductionMachineAuthFile({
          env: {},
          expectedUid,
          expectedGid,
          pinnedAuthFilePath: authFilePath,
          requireSingleHardlink: true,
          ignoreEnvDomainFallback: true,
        });
        parseValidatedExternalHttpsOriginTuple(
          machineAuth.domain,
          'Infisical domain',
          (_code, message) => new ContainerPreflightError('PREFLIGHT_AUTH_FILE_INVALID', message),
        );
      } catch (err) {
        if (err instanceof ContainerPreflightError) {
          throw err;
        }
        if (err instanceof ProdBootstrapError) {
          if (err.code === 'AUTH_FILE_SYMLINK_FORBIDDEN') {
            throw new ContainerPreflightError('PREFLIGHT_SYMLINK_FORBIDDEN', err.message);
          }
          if (err.code === 'AUTH_FILE_PERMISSION_INVALID') {
            throw new ContainerPreflightError('PREFLIGHT_PERMISSION_INVALID', err.message);
          }
          if (err.code === 'AUTH_FILE_UID_MISMATCH') {
            throw new ContainerPreflightError('PREFLIGHT_UID_GID_INVALID', err.message);
          }
          throw new ContainerPreflightError('PREFLIGHT_AUTH_FILE_INVALID', err.message);
        }
        throw new ContainerPreflightError(
          'PREFLIGHT_AUTH_FILE_INVALID',
          '호스트 ./volumes/secrets/infisical-auth.json 검증에 실패했습니다.',
        );
      }
    }

    const webhookEnvPath = join(secretsDir, LIVE_PAPER_ALERT_WEBHOOK_ENV_FILENAME);
    try {
      readOptionalLivePaperAlertWebhookEnvFile({
        filePath: webhookEnvPath,
        expectedUid,
        expectedGid,
      });
    } catch (err) {
      if (err instanceof ContainerBootstrapError) {
        if (err.code === 'CONTAINER_STORAGE_SYMLINK_FORBIDDEN') {
          throw new ContainerPreflightError('PREFLIGHT_SYMLINK_FORBIDDEN', err.message);
        }
        if (err.code === 'CONTAINER_STORAGE_PERMISSION_INVALID') {
          throw new ContainerPreflightError('PREFLIGHT_PERMISSION_INVALID', err.message);
        }
        if (err.code === 'CONTAINER_UID_GID_INVALID') {
          throw new ContainerPreflightError('PREFLIGHT_UID_GID_INVALID', err.message);
        }
        throw new ContainerPreflightError('PREFLIGHT_AUTH_FILE_INVALID', err.message);
      }
      throw new ContainerPreflightError(
        'PREFLIGHT_AUTH_FILE_INVALID',
        '호스트 ./volumes/secrets/alert-webhook.env 검증에 실패했습니다.',
      );
    }
  } else if (requireFilesPresent) {
    throw new ContainerPreflightError(
      'PREFLIGHT_DIR_MISSING',
      `호스트 시크릿 바인드 디렉터리(${secretsDir})가 존재하지 않습니다.`,
    );
  }

  const ledgerDirStat = lstatSync(ledgerDir, { throwIfNoEntry: false });
  if (!ledgerDirStat) {
    if (requireFilesPresent) {
      throw new ContainerPreflightError(
        'PREFLIGHT_DIR_MISSING',
        `호스트 원장 바인드 디렉터리(${ledgerDir})가 존재하지 않습니다.`,
      );
    }
    return;
  }

  const markerPath = join(ledgerDir, DEMO_LEDGER_MARKER_FILENAME);
  if (lstatSync(markerPath, { throwIfNoEntry: false })) {
    throw new ContainerPreflightError(
      'PREFLIGHT_DEMO_LEDGER_FORBIDDEN',
      'live_paper 모드에서는 DEMO 원장 마커(.gon-stock03-demo-ledger.json)가 존재하는 디렉터리를 사용할 수 없습니다.',
    );
  }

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
  if (!ws.mainStat && requireFilesPresent) {
    throw new ContainerPreflightError(
      'PREFLIGHT_UNMARKED_OR_UNSAFE_DB',
      'live_paper 컷오버 검증에는 기존 비공백 workspace.sqlite 원장이 반드시 존재해야 합니다.',
    );
  }

  try {
    if (ws.mainStat) {
      verifySqliteIntegrityAndOriginViaTempCopy({
        dbFilePath: workspaceDbPath,
        label: WORKSPACE_DB_FILENAME,
        forbidDemoOriginTable: true,
        expectedUid,
        expectedGid,
        env,
        forbiddenDirs,
        boundaryRoot,
      });
    }
    if (res.mainStat) {
      verifySqliteIntegrityAndOriginViaTempCopy({
        dbFilePath: researchDbPath,
        label: RESEARCH_DB_FILENAME,
        forbidDemoOriginTable: true,
        expectedUid,
        expectedGid,
        env,
        forbiddenDirs,
        boundaryRoot,
      });
    }
  } catch (err) {
    if (err instanceof ContainerPreflightError) {
      throw err;
    }
    if (err instanceof ContainerBootstrapError) {
      if (err.code === 'LIVE_PAPER_DEMO_LEDGER_FORBIDDEN') {
        throw new ContainerPreflightError('PREFLIGHT_DEMO_LEDGER_FORBIDDEN', err.message);
      }
      throw new ContainerPreflightError('PREFLIGHT_UNMARKED_OR_UNSAFE_DB', err.message);
    }
    throw new ContainerPreflightError(
      'PREFLIGHT_UNMARKED_OR_UNSAFE_DB',
      'live_paper 원장 무결성 또는 출처 검증에 실패했습니다.',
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
  const mode: ContainerRuntimeMode = options.mode ?? 'demo';
  if (mode !== 'demo' && mode !== 'live_paper') {
    throw new ContainerPreflightError(
      'PREFLIGHT_CLI_ARG_INVALID',
      `지원되지 않는 컨테이너 프리플라이트 모드입니다: ${String(mode)}`,
    );
  }
  const prepare = options.prepare === true;
  const repoDir = resolve(options.repoDir ?? process.cwd());
  const composePath = join(repoDir, options.composeFileName ?? 'docker-compose.yml');
  const livePaperComposePath = join(
    repoDir,
    options.livePaperComposeFileName ?? 'docker-compose.live-paper.yml',
  );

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

  const composeRaw = readFileSync(composePath, 'utf8');
  assertStrictSupportedComposeStructure(composeRaw);

  let mounts = parseComposeVolumes(composeRaw);
  if (mounts.length === 0) {
    throw new ContainerPreflightError(
      'PREFLIGHT_COMPOSE_INVALID',
      'docker-compose.yml에서 볼륨 마운트 설정을 찾지 못했습니다.',
    );
  }

  // 기본 docker-compose.yml 5대 바인드 마운트 계약은 두 모드 모두에서 100% 무변경 확인
  const baseGonMounts = mounts.filter((m) => m.service === 'gon-stock03');
  if (baseGonMounts.length !== EXPECTED_GON_STOCK03_BIND_MOUNTS.length) {
    throw new ContainerPreflightError(
      'PREFLIGHT_MISSING_REQUIRED_MOUNTS',
      `gon-stock03 서비스의 기본 바인드 마운트 수(${baseGonMounts.length})가 필수 5개와 일치하지 않습니다.`,
    );
  }
  for (const expectedTuple of EXPECTED_GON_STOCK03_BIND_MOUNTS) {
    const matching = baseGonMounts.filter(
      (m) =>
        m.type === 'bind' &&
        m.anonymous !== true &&
        m.source === expectedTuple.source &&
        m.target === expectedTuple.target &&
        m.readOnly === expectedTuple.readOnly &&
        m.createHostPath === false,
    );
    if (matching.length !== 1) {
      throw new ContainerPreflightError(
        'PREFLIGHT_MISSING_REQUIRED_MOUNTS',
        `gon-stock03 필수 마운트 계약 불일치 또는 누락: ${expectedTuple.source} -> ${expectedTuple.target} (ro=${expectedTuple.readOnly})`,
      );
    }
  }

  let overrideRaw: string | null = null;
  if (mode === 'live_paper') {
    try {
      assertNoSymlinkInChain(livePaperComposePath);
    } catch {
      throw new ContainerPreflightError(
        'PREFLIGHT_SYMLINK_FORBIDDEN',
        'docker-compose.live-paper.yml 경로 체인에 심볼릭 링크는 허용되지 않습니다.',
      );
    }
    const overStat = lstatSync(livePaperComposePath, { throwIfNoEntry: false });
    if (!overStat || overStat.isSymbolicLink() || !overStat.isFile()) {
      throw new ContainerPreflightError(
        'PREFLIGHT_COMPOSE_INVALID',
        `유효한 일반 docker-compose.live-paper.yml 파일을 찾을 수 없습니다: ${livePaperComposePath}`,
      );
    }
    overrideRaw = readFileSync(livePaperComposePath, 'utf8');
    assertStrictSupportedComposeStructure(overrideRaw, { allowComposeOverrideTags: true });

    mounts = parseComposeVolumes(overrideRaw);
    if (mounts.length === 0) {
      throw new ContainerPreflightError(
        'PREFLIGHT_COMPOSE_INVALID',
        'docker-compose.live-paper.yml에서 6대 바인드 마운트 설정을 찾지 못했습니다.',
      );
    }
  }

  const expectedRequiredMounts =
    mode === 'live_paper'
      ? EXPECTED_LIVE_PAPER_GON_STOCK03_BIND_MOUNTS
      : EXPECTED_GON_STOCK03_BIND_MOUNTS;

  // [m1 · Major 5] gon-stock03 및 모든 서비스의 비승인·익명·named·tmpfs 볼륨을 전수 차단하고 승인된 bind 마운트만 허용
  const gonMounts = mounts.filter((m) => m.service === 'gon-stock03');
  for (const gm of gonMounts) {
    if (gm.type !== 'bind' || gm.anonymous === true || gm.source.length === 0) {
      throw new ContainerPreflightError(
        'PREFLIGHT_MISSING_REQUIRED_MOUNTS',
        `gon-stock03 서비스에는 승인된 ${expectedRequiredMounts.length}대 bind 마운트 외의 볼륨(type=${gm.type ?? 'unknown'}, target=${gm.target})을 사용할 수 없습니다.`,
      );
    }
  }

  interface HostMountCandidate {
    readonly spec: ComposeBindMountSpec;
    readonly absSource: string;
    readonly expectedCanonical: string;
  }
  const hostMountCandidates: HostMountCandidate[] = [];

  for (const m of mounts) {
    if (m.type !== 'bind' || m.anonymous === true || m.source.length === 0) {
      throw new ContainerPreflightError(
        'PREFLIGHT_INVALID_SOURCE',
        `허용되지 않은 볼륨 마운트 형식입니다(service=${m.service}, type=${m.type ?? 'unknown'}, source=${m.source}).`,
      );
    }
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
    const absSource = resolve(repoDir, m.source);
    try {
      assertNoSymlinkInChain(absSource);
    } catch {
      throw new ContainerPreflightError(
        'PREFLIGHT_SYMLINK_FORBIDDEN',
        `바인드 마운트 경로 체인에 심볼릭 링크가 감지되었습니다: ${absSource}`,
      );
    }
    let expectedCanonical: string;
    try {
      expectedCanonical = posix.normalize(resolveCanonicalPhysicalPath(absSource));
    } catch {
      throw new ContainerPreflightError(
        'PREFLIGHT_SYMLINK_FORBIDDEN',
        `바인드 마운트 경로(${absSource})의 예상 정규 물리 경로 계산에 실패했습니다.`,
      );
    }
    hostMountCandidates.push({ spec: m, absSource, expectedCanonical });
  }

  if (gonMounts.length !== expectedRequiredMounts.length) {
    throw new ContainerPreflightError(
      'PREFLIGHT_MISSING_REQUIRED_MOUNTS',
      `gon-stock03 서비스의 바인드 마운트 수(${gonMounts.length})가 필수 ${expectedRequiredMounts.length}개와 일치하지 않습니다.`,
    );
  }
  for (const expectedTuple of expectedRequiredMounts) {
    const matching = gonMounts.filter(
      (m) =>
        m.type === 'bind' &&
        m.anonymous !== true &&
        m.source === expectedTuple.source &&
        m.target === expectedTuple.target &&
        m.readOnly === expectedTuple.readOnly &&
        m.createHostPath === false,
    );
    if (matching.length !== 1) {
      throw new ContainerPreflightError(
        'PREFLIGHT_MISSING_REQUIRED_MOUNTS',
        `gon-stock03 필수 마운트 계약 불일치 또는 누락: ${expectedTuple.source} -> ${expectedTuple.target} (ro=${expectedTuple.readOnly})`,
      );
    }
  }

  // [M3] Phase 1 선행 중첩 검사: 미존재 바인드 소스를 포함한 전체 예상 정규 경로(및 타 서비스 볼륨 소스) 간 조상/자손/동일 중첩을 mkdirSync 전에 전수 차단!
  for (let i = 0; i < hostMountCandidates.length; i += 1) {
    for (let j = i + 1; j < hostMountCandidates.length; j += 1) {
      const a = hostMountCandidates[i]!;
      const b = hostMountCandidates[j]!;
      if (
        isSameOrInsidePath(a.expectedCanonical, b.expectedCanonical) ||
        isSameOrInsidePath(b.expectedCanonical, a.expectedCanonical)
      ) {
        throw new ContainerPreflightError(
          'PREFLIGHT_OVERLAP_OR_ALIAS',
          `호스트 바인드 마운트 예상 정규 경로 간 조상/자손 또는 중복 중첩이 감지되었습니다(${a.spec.service}:${a.spec.source} <-> ${b.spec.service}:${b.spec.source}).`,
        );
      }
    }
  }

  // [PR #544 1R Major 3] Docker Compose 최종 병합 모델(`docker compose ... config --no-interpolate --format json`) 직접 검증!
  // 인라인 environment 매핑 우회, !override 누락으로 인한 포트/네트워크 병합 노출, 하드닝 옵션·볼륨 불일치를 단 하나의 mkdirSync 전에 원천 차단한다.
  const composeFilesForMerge =
    mode === 'live_paper' ? [composePath, livePaperComposePath] : [composePath];
  const resolveMerged =
    options.resolveMergedComposeConfig ?? resolveMergedComposeConfigViaDockerCli;
  const mergedComposeConfig = resolveMerged({
    repoDir,
    mode,
    composeFiles: composeFilesForMerge,
  });
  validateMergedComposeConfigJson({
    mergedConfig: mergedComposeConfig,
    mode,
    repoDir,
    expectedMounts: expectedRequiredMounts,
  });
  if (mode === 'live_paper' && overrideRaw !== null) {
    const overSvc = parseComposeServiceContract(overrideRaw, 'gon-stock03');
    if (!overSvc.dnsResetEmpty) {
      throw new ContainerPreflightError(
        'PREFLIGHT_NETWORK_CONFIG_INVALID',
        "docker-compose.live-paper.yml에는 DEMO DNS 블랙홀을 해제하는 명시적 'dns: !reset []' 선언이 필수입니다.",
      );
    }
  }

  const resolvedBindDirs = [...new Set(hostMountCandidates.map((c) => c.absSource))].sort();
  const bindDirSet = new Set<string>(resolvedBindDirs);
  const parentDirSet = new Set<string>([resolve(repoDir, 'data'), resolve(repoDir, 'volumes')]);
  for (const bDir of resolvedBindDirs) {
    const rel = relative(repoDir, bDir);
    const parts = rel.split(sep).filter(Boolean);
    let cursor = repoDir;
    for (let idx = 0; idx < parts.length - 1; idx += 1) {
      cursor = join(cursor, parts[idx]!);
      if (!bindDirSet.has(cursor)) {
        parentDirSet.add(cursor);
      }
    }
  }
  const parentDirs = [...parentDirSet].sort((a, b) => a.length - b.length || a.localeCompare(b));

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

  // [B1-a] 호스트 보호 경로 조회(ENOENT/ENOTDIR만 미존재, EACCES/EPERM/EIO 즉시 Fail-Closed) + 양방향 조상 inode 검증
  const protectedLivePaths = buildProtectedHostMountTargets(env);
  const { protectedInodes, protectedAncestorInodes, canonicalProtectedPaths } =
    collectProbedProtectedHostState({
      protectedPaths: protectedLivePaths,
      readIdentity,
      extraForTest: options.protectedDeviceInodesForTest,
      fsProbe: options.protectedPathFsProbeForTest,
    });

  for (const candidateDir of [repoDir, ...parentDirs, ...resolvedBindDirs]) {
    const canonical = posix.normalize(resolveCanonicalPhysicalPath(candidateDir));
    for (const protectedPath of canonicalProtectedPaths) {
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
    if (candidateDir !== repoDir) {
      assertNoReverseProtectedAncestorInodeOverlap(
        candidateDir,
        protectedAncestorInodes,
        readIdentity,
      );
    }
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

  // [Major 1] 호스트 /proc/self/mountinfo 기반 동일 dev 비순환 하위 bind mount 선차단
  const hostMounts = loadAndParseHostMountInfo(options.readHostMountInfo);
  const candidateMountCheckPaths = new Set<string>();
  for (const c of hostMountCandidates) {
    candidateMountCheckPaths.add(posix.normalize(c.absSource));
    candidateMountCheckPaths.add(c.expectedCanonical);
  }
  for (const existingDir of existingBindDirs) {
    candidateMountCheckPaths.add(posix.normalize(realpathSync(existingDir)));
  }
  assertNoHostSubmountsUnderBindCandidates(hostMounts, [...candidateMountCheckPaths]);

  const maxSubtreeDepth = options.maxSubtreeDepthForTest ?? MAX_BIND_SUBTREE_DEPTH;
  for (const existingDir of existingBindDirs) {
    assertExistingBindDirSubtreeSafe({
      bindDir: existingDir,
      protectedInodes,
      protectedAncestorInodes,
      readIdentity,
      maxDepth: maxSubtreeDepth,
      hostMounts,
    });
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

  const tmpForbiddenDirs = [...resolvedBindDirs, ...canonicalProtectedPaths];
  try {
    assertSafeContainerTmpDir({
      env,
      forbiddenDirs: tmpForbiddenDirs,
      boundaryRoot: repoDir,
    });
  } catch (err) {
    throw new ContainerPreflightError(
      'PREFLIGHT_OVERLAP_OR_ALIAS',
      err instanceof Error ? err.message : '임시 검증 디렉터리(TMPDIR)가 바인드/보호 경로와 중첩됩니다.',
    );
  }

  const ledgerHostDir = resolve(repoDir, './data/ledger');
  if (mode === 'demo') {
    if (lstatSync(ledgerHostDir, { throwIfNoEntry: false })) {
      verifyExistingHostDemoLedgerDirReadOnly({
        ledgerDir: ledgerHostDir,
        expectedUid,
        expectedGid,
        env,
        forbiddenDirs: tmpForbiddenDirs,
        boundaryRoot: repoDir,
      });
    }
  } else {
    const secretsHostDir = resolve(repoDir, './volumes/secrets');
    verifyHostLivePaperSecretsAndLedgerReadOnly({
      secretsDir: secretsHostDir,
      ledgerDir: ledgerHostDir,
      requireFilesPresent: !prepare,
      expectedUid,
      expectedGid,
      env,
      forbiddenDirs: tmpForbiddenDirs,
      boundaryRoot: repoDir,
    });
  }

  // =========================================================================
  // PHASE 2: 모든 읽기 전용 검증 전수 통과 후에만 누락 디렉터리 0700 생성 + 사후 재검증(실패 시 생성 시점 dev/ino 일치 롤백)
  // =========================================================================

  interface RollbackDirEntry {
    readonly dirPath: string;
    readonly dev: bigint;
    readonly ino: bigint;
  }

  const createdBindDirs: string[] = [];
  const rollbackStack: RollbackDirEntry[] = [];
  if (prepare && (missingParentDirs.length > 0 || missingBindDirs.length > 0)) {
    try {
      const createAndVerifyDir = (dirPath: string, trackBindInode: boolean) => {
        mkdirSync(dirPath, { mode: 0o700 });
        const createdKernelStat = lstatSync(dirPath, { bigint: true, throwIfNoEntry: false });
        if (
          !createdKernelStat ||
          createdKernelStat.isSymbolicLink() ||
          !createdKernelStat.isDirectory()
        ) {
          throw new ContainerPreflightError(
            'PREFLIGHT_SYMLINK_FORBIDDEN',
            `생성된 디렉터리(${dirPath}) 초기 메타데이터 확인에 실패했습니다.`,
          );
        }
        rollbackStack.push({
          dirPath,
          dev: createdKernelStat.dev,
          ino: createdKernelStat.ino,
        });

        if (process.platform !== 'win32') {
          chmodSync(dirPath, 0o700);
        }

        const st = lstatSync(dirPath, { bigint: true, throwIfNoEntry: false });
        if (
          !st ||
          st.isSymbolicLink() ||
          !st.isDirectory() ||
          st.dev !== createdKernelStat.dev ||
          st.ino !== createdKernelStat.ino
        ) {
          throw new ContainerPreflightError(
            'PREFLIGHT_SYMLINK_FORBIDDEN',
            `생성된 디렉터리(${dirPath}) 검증에 실패했습니다.`,
          );
        }
        if (
          (expectedUid !== null && Number(st.uid) !== expectedUid) ||
          (expectedGid !== null && Number(st.gid) !== expectedGid)
        ) {
          throw new ContainerPreflightError(
            'PREFLIGHT_UID_GID_INVALID',
            `생성된 디렉터리(${dirPath})의 소유권(${st.uid.toString()}:${st.gid.toString()})이 기대값(${expectedUid}:${expectedGid})과 다릅니다.`,
          );
        }
        if (process.platform !== 'win32' && Number(st.mode & 0o777n) !== 0o700) {
          throw new ContainerPreflightError(
            'PREFLIGHT_PERMISSION_INVALID',
            `생성된 디렉터리(${dirPath})의 권한이 0700이 아닙니다.`,
          );
        }
        const id = readIdentity(dirPath);
        const key = inodeKey(id);
        const kernelKey = inodeKey({ dev: st.dev, ino: st.ino });
        if (
          protectedInodes.has(key) ||
          protectedInodes.has(kernelKey) ||
          protectedAncestorInodes.has(key) ||
          protectedAncestorInodes.has(kernelKey)
        ) {
          throw new ContainerPreflightError(
            'PREFLIGHT_LIVE_PATH_OVERLAP',
            `생성된 디렉터리(${dirPath})가 호스트 보호 경로(또는 상위 조상)와 동일한 inode입니다.`,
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
        createAndVerifyDir(pDir, false);
      }
      for (const bDir of missingBindDirs) {
        createAndVerifyDir(bDir, true);
        createdBindDirs.push(bDir);
      }
    } catch (err) {
      for (let i = rollbackStack.length - 1; i >= 0; i -= 1) {
        const entry = rollbackStack[i]!;
        try {
          const curStat = lstatSync(entry.dirPath, { bigint: true, throwIfNoEntry: false });
          if (
            curStat &&
            !curStat.isSymbolicLink() &&
            curStat.isDirectory() &&
            curStat.dev === entry.dev &&
            curStat.ino === entry.ino
          ) {
            rmdirSync(entry.dirPath);
          }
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
    mode,
    prepared: prepare,
    repoDir,
    mergedComposeVerified: true,
    createdDirs: createdBindDirs,
    verifiedDirs: resolvedBindDirs,
  };
}

export function parseContainerPreflightArgs(argv: readonly string[]): {
  repoDir?: string;
  mode: ContainerRuntimeMode;
  prepare: boolean;
  json: boolean;
} {
  let repoDir: string | undefined;
  let mode: ContainerRuntimeMode = 'demo';
  let prepare = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--prepare') {
      prepare = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--mode') {
      const val = argv[++i];
      if (val !== 'demo' && val !== 'live_paper') {
        throw new ContainerPreflightError(
          'PREFLIGHT_CLI_ARG_INVALID',
          "--mode 옵션은 'demo' 또는 'live_paper'만 허용됩니다.",
        );
      }
      mode = val;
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
  return { repoDir, mode, prepare, json };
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
    const summary = runContainerPreflight({
      repoDir: cli.repoDir,
      mode: cli.mode,
      prepare: cli.prepare,
    });
    console.log(JSON.stringify({ event: 'container_preflight_ok', ...summary }));
  } catch (err) {
    const code = err instanceof ContainerPreflightError ? err.code : 'PREFLIGHT_FAILED';
    const message = err instanceof Error ? err.message : '컨테이너 호스트 사전 검증 실패';
    console.error(JSON.stringify({ event: 'container_preflight_error', code, error: message }));
    process.exitCode = 1;
    process.exit(1);
  }
}
