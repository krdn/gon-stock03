/**
 * 2단계 `live_paper` 컨테이너 송신 경계 가드 (`scripts/live-paper-outbound-guard.ts`).
 *
 * 핵심 보안 불변식:
 * 1. transport 참조 캡처(`fetchKisSecretsViaUniversalAuth`, `KisClient`, `P0AlertNotifier`, `EtfPdfSyncService`,
 *    `MacroHistoryService`, `WebSocket`) 이전에 프로세스 전역에 선설치되어 모든 HTTP(S)·WS·TLS·TCP·DNS·UDP·자식 프로세스를 통제한다.
 * 2. `(스킴, 호스트, 포트)` 튜플 허용목록 강제:
 *    - `https://openapivts.koreainvestment.com:29443` (KIS VTS 모의 REST)
 *    - `ws://ops.koreainvestment.com:31000` (KIS VTS 모의 WS · `Upgrade: websocket` 핸드셰이크 전용)
 *    - 실전 KIS REST(`openapi.koreainvestment.com`) 및 실전 KIS WS(`ws://ops.koreainvestment.com:21000`) 영구 하드 차단!
 *    - 고정 Infisical 인증 HTTPS origin (`infisical-auth.json`의 검증된 `domain`, 기본 `https://app.infisical.com:443`)
 *    - 공식 데이터 수집 HTTPS(`:443`) 도메인 12종(OpenDART/DART/KRX 마스터 3종, FRED/CBOE/Fed 4종, ETF PDF 2종, 장전 공식 피드 7종 합집합)
 *    - 선택 알림 웹훅(`alert-webhook.env`) 검증된 단일 HTTPS origin
 *    - 컨테이너 루프백 `http://127.0.0.1:<4303|4304>` 및 Docker 내장 DNS `127.0.0.11:53`(UDP/TCP)
 * 3. `fetch(redirect: 'error')` 강제 + `dns.lookup` 반환 IP 전수 공인 라우팅 가능성 검사
 *    (사설망 `10/8`·`172.16/12`·`192.168/16`·`100.64/10`·`0/8`, 루프백 `127/8`·`::1`, 링크로컬/메타데이터 `169.254/16`·`fe80::/10`,
 *    ULA `fc00::/7`, IPv4-mapped IPv6 `::ffff:*`, 멀티캐스트/예약 대역 전면 거부) +
 *    `net.Socket.prototype.connect` 수준 DNS 해석 결과-연결 IP+포트 일치 핀닝 + Unix 소켓·HTTP 프록시(`CONNECT`/절대 URI)·비인가 자식 프로세스 차단.
 */
import childProcess from 'node:child_process';
import cluster from 'node:cluster';
import dgram from 'node:dgram';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { lstatSync, realpathSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import inspector from 'node:inspector';
import inspectorPromises from 'node:inspector/promises';
import { syncBuiltinESMExports } from 'node:module';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import workerThreads, { type WorkerOptions } from 'node:worker_threads';

export const KIS_VTS_REST_HOST = 'openapivts.koreainvestment.com' as const;
export const KIS_VTS_REST_PORT = 29443 as const;
export const KIS_VTS_WS_HOST = 'ops.koreainvestment.com' as const;
export const KIS_VTS_WS_PORT = 31000 as const;
export const FORBIDDEN_KIS_LIVE_REST_HOST = 'openapi.koreainvestment.com' as const;
export const FORBIDDEN_KIS_LIVE_WS_PORT = 21000 as const;
export const DOCKER_EMBEDDED_DNS_IP = '127.0.0.11' as const;
export const DOCKER_EMBEDDED_DNS_PORT = 53 as const;

/**
 * 코드베이스(`server/morning-news.ts`, `server/morning-analysis.ts`, `server/macro-history.ts`,
 * `server/etf-pdf-sync.ts`, `shared/market-data.ts`) 실측 기반 공식 수집 HTTPS(`:443`) 허용 호스트 정준 목록.
 */
export const LIVE_PAPER_OFFICIAL_HTTPS_443_HOSTS: readonly string[] = Object.freeze([
  // OpenDART / DART / KRX 마스터
  'opendart.fss.or.kr',
  'dart.fss.or.kr',
  'new.real.download.dws.co.kr',
  // FRED / CBOE / 미 연준(H.15 및 공식 RSS)
  'fred.stlouisfed.org',
  'api.stlouisfed.org',
  'cdn-api.cboe.com',
  'www.federalreserve.gov',
  // KODEX / TIGER ETF PDF
  'www.samsungfund.com',
  'investments.miraeasset.com',
  // 장전 공식 피드 7종(위 dart.fss.or.kr · www.federalreserve.gov 포함 총 7종)
  'news.samsung.com',
  'nvidianews.nvidia.com',
  'blogs.nvidia.com',
  'www.bok.or.kr',
  'www.ecb.europa.eu',
]);

export const FORBIDDEN_PROXY_ENV_KEYS: readonly string[] = Object.freeze([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'WS_PROXY',
  'WSS_PROXY',
  'NODE_USE_ENV_PROXY',
]);

export type LivePaperGuardErrorCode =
  | 'LIVE_PAPER_OUTBOUND_FORBIDDEN'
  | 'LIVE_PAPER_PROXY_FORBIDDEN'
  | 'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN';

export type LivePaperGuardErrorFactory = (
  code: LivePaperGuardErrorCode,
  message: string,
) => Error;

export interface AllowedOutboundTuple {
  readonly scheme: 'https:' | 'ws:' | 'http:';
  readonly host: string;
  readonly port: number;
}

export type LivePaperDnsLookupFn = (
  hostname: string,
  optionsOrCb: unknown,
  maybeCb?: unknown,
) => void;

export interface InstallLivePaperOutboundGuardOptions {
  /** 검증된 Infisical HTTPS origin (`infisical-auth.json` `domain`, 기본 `https://app.infisical.com`). */
  readonly infisicalOrigin?: string;
  /** 선택 `/app/secrets/alert-webhook.env`에서 검증된 단방향 P0 알림 웹훅 HTTPS origin. */
  readonly alertWebhookOrigin?: string | null;
  /** 컨테이너 내부 루프백 자기 점검·듀얼 리스너 허용 포트 목록(기본 `[4303, 4304]`). */
  readonly allowedLoopbackHttpPorts?: readonly number[];
  /** 검증된 DNS 해석 결과 캐시 TTL(ms, 기본 `60_000`). */
  readonly verifiedDnsCacheTtlMs?: number;
  /** `ContainerBootstrapError` 등 호출부 표준 에러 생성기. */
  readonly createError?: LivePaperGuardErrorFactory;
  /** 단위 테스트 전용 DNS 리졸버 주입(반환 IP는 여전히 공인 라우팅 검증을 100% 통과해야 함). */
  readonly dnsLookupForTest?: LivePaperDnsLookupFn;
  /**
   * 단위 테스트 전용 오프라인 소켓 리다이렉트 훅.
   * 모든 스킴·호스트·포트·공인 IP·DNS 핀닝 검증을 100% 통과한 직후 실제 OS 커널 `connect` 직전에만 호출된다.
   */
  readonly kernelConnectRewriteForTest?: (verifiedTarget: {
    readonly hostname: string;
    readonly resolvedIp: string;
    readonly port: number;
  }) => { readonly host: string; readonly port: number } | null | undefined;
}

export interface LivePaperOutboundGuardHandle {
  readonly allowedTuples: readonly AllowedOutboundTuple[];
  readonly uninstall: () => void;
  readonly restore: () => void;
}

function defaultCreateGuardError(code: LivePaperGuardErrorCode, message: string): Error {
  const err = new Error(message) as Error & { code: LivePaperGuardErrorCode };
  err.name = 'LivePaperOutboundGuardError';
  err.code = code;
  return err;
}

function stripIpv6Brackets(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPubliclyRoutableIpv4Octets(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return false; // 0.0.0.0/8 (현재 네트워크 / 미지정)
  if (a === 10) return false; // 10.0.0.0/8 (RFC 1918 사설망)
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 127) return false; // 127.0.0.0/8 (루프백)
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 (링크로컬 / 클라우드 IMDS 메타데이터)
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 (RFC 1918 사설망 / Docker 브리지)
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 (IETF 프로토콜 예약)
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 (TEST-NET-1, RFC 5737)
  if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24 (6to4 릴레이 애니캐스트 예약)
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 (RFC 1918 사설망 · 홈서버 LAN 포함)
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 (벤치마크 시험 대역, RFC 2544)
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 (TEST-NET-2, RFC 5737)
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 (TEST-NET-3, RFC 5737)
  if (a >= 224) return false; // 224.0.0.0/4 멀티캐스트 및 240.0.0.0/4 예약/브로드캐스트
  return true;
}

/**
 * IPv6 문자열(축약 `::` 및 하위 32비트 dotted-quad `::ffff:192.168.0.5` 포함)을 8개의 16비트 워드로 정규화한다.
 */
function parseIpv6Words(rawIp: string): number[] | null {
  if (rawIp.includes('%')) return null; // Zone index 거부
  let working = rawIp.toLowerCase();

  if (working.includes('.')) {
    const lastColon = working.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4Part = working.slice(lastColon + 1);
    const octets = parseIpv4Octets(v4Part);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (side.length === 0) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const words = parseSide(doubleColonParts[0]!);
    return words && words.length === 8 ? words : null;
  }

  const left = parseSide(doubleColonParts[0]!);
  const right = parseSide(doubleColonParts[1]!);
  if (!left || !right || left.length + right.length >= 8) return null;
  const zeroCount = 8 - (left.length + right.length);
  return [...left, ...new Array<number>(zeroCount).fill(0), ...right];
}

/**
 * 외부 허용 도메인이 DNS로 해석된 IP가 공인 라우팅 가능한 순수 유니캐스트 주소인지 검증한다.
 * - 모든 사설망(`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `0/8`), 루프백(`127/8`, `::1`),
 *   링크로컬/메타데이터(`169.254/16`, `fe80::/10`), ULA(`fc00::/7`), 멀티캐스트, 그리고
 *   **모든 IPv4-mapped IPv6(`::ffff:*`)** 및 IPv4-compatible/NAT64 임베디드 주소를 전면 거부한다.
 */
export function isGloballyRoutablePublicIp(rawAddress: unknown): boolean {
  if (typeof rawAddress !== 'string') return false;
  const cleaned = stripIpv6Brackets(rawAddress).trim().toLowerCase();
  if (!cleaned || cleaned.includes('%')) return false;

  const family = net.isIP(cleaned);
  if (family === 4) {
    const octets = parseIpv4Octets(cleaned);
    return octets !== null && isPubliclyRoutableIpv4Octets(octets);
  }
  if (family !== 6) {
    return false;
  }

  const w = parseIpv6Words(cleaned);
  if (!w || w.length !== 8) return false;

  // :: (unspecified) 및 ::1 (loopback) 및 ::x.y.z.w (IPv4-compatible ::/96)
  if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) {
    return false;
  }
  // ::ffff:0:0/96 (모든 IPv4-mapped IPv6 ::ffff:* 무조건 차단)
  if (
    w[0] === 0 &&
    w[1] === 0 &&
    w[2] === 0 &&
    w[3] === 0 &&
    w[4] === 0 &&
    w[5] === 0xffff
  ) {
    return false;
  }
  // ::ffff:0:0:0/96 (SIIT IPv4-translated)
  if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0xffff && w[5] === 0) {
    return false;
  }
  // 64:ff9b::/96 및 64:ff9b:1::/48 (NAT64 IPv4 변환 대역 차단)
  if (w[0] === 0x0064 && w[1] === 0xff9b) {
    return false;
  }
  // 100::/64 (Discard-Only, RFC 6666)
  if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) {
    return false;
  }
  // fc00::/7 (Unique Local Address: fc00::/8, fd00::/8)
  if ((w[0]! & 0xfe00) === 0xfc00) {
    return false;
  }
  // fe80::/10 (Link-Local) 및 fec0::/10 (Site-Local)
  if ((w[0]! & 0xffc0) === 0xfe80 || (w[0]! & 0xffc0) === 0xfec0) {
    return false;
  }
  // ff00::/8 (Multicast)
  if ((w[0]! & 0xff00) === 0xff00) {
    return false;
  }
  // 2001:db8::/32 (문서 예약 대역), 2001:0000::/32 (Teredo 터널링), 2001:2::/48 (벤치마크 RFC 5180),
  // 2001:10::/28 (ORCHID RFC 4843), 2001:20::/28 (ORCHIDv2 RFC 7343)
  if (
    w[0] === 0x2001 &&
    (w[1] === 0x0db8 ||
      w[1] === 0x0000 ||
      (w[1] === 0x0002 && w[2] === 0) ||
      (w[1]! & 0xfff0) === 0x0010 ||
      (w[1]! & 0xfff0) === 0x0020)
  ) {
    return false;
  }
  // 3fff::/20 (문서 예약 대역 RFC 9637)
  if (w[0] === 0x3fff && (w[1]! & 0xf000) === 0x0000) {
    return false;
  }
  // 2002::/16 (6to4 임베디드 IPv4 사설망 우회 차단)
  if (w[0] === 0x2002) {
    const embedded: [number, number, number, number] = [
      (w[1]! >> 8) & 0xff,
      w[1]! & 0xff,
      (w[2]! >> 8) & 0xff,
      w[2]! & 0xff,
    ];
    if (!isPubliclyRoutableIpv4Octets(embedded)) {
      return false;
    }
  }
  return true;
}

export function findForbiddenProxyEnvKeys(env: NodeJS.ProcessEnv): string[] {
  const detected: string[] = [];
  for (const key of Object.keys(env)) {
    if (!Object.prototype.hasOwnProperty.call(env, key)) continue;
    if (env[key] === undefined) continue;
    const upper = key.toUpperCase();
    if (
      FORBIDDEN_PROXY_ENV_KEYS.includes(upper) ||
      upper.startsWith('GLOBAL_AGENT_') ||
      upper.startsWith('UNDICI_PROXY')
    ) {
      detected.push(key);
    }
  }
  return detected.sort();
}

export function parseValidatedExternalHttpsOriginTuple(
  rawOriginUrl: string,
  label: string,
  createError: LivePaperGuardErrorFactory = defaultCreateGuardError,
): { readonly scheme: 'https:'; readonly host: string; readonly port: number } {
  let parsed: URL;
  try {
    parsed = new URL(rawOriginUrl.trim());
  } catch {
    throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', `${label} URL 형식이 유효하지 않습니다.`);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw createError(
      'LIVE_PAPER_OUTBOUND_FORBIDDEN',
      `${label}은 자격증명이 없는 https:// 스킴만 허용됩니다.`,
    );
  }
  const host = stripIpv6Brackets(parsed.hostname).toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    net.isIP(host) !== 0 ||
    host === FORBIDDEN_KIS_LIVE_REST_HOST
  ) {
    throw createError(
      'LIVE_PAPER_OUTBOUND_FORBIDDEN',
      `${label} 호스트(${host || 'empty'})는 허용되지 않습니다(IP 리터럴·루프백·실전 KIS 도메인 금지).`,
    );
  }
  const port = parsed.port ? Number(parsed.port) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', `${label} 포트가 유효하지 않습니다.`);
  }
  if (host === KIS_VTS_WS_HOST && port === FORBIDDEN_KIS_LIVE_WS_PORT) {
    throw createError(
      'LIVE_PAPER_OUTBOUND_FORBIDDEN',
      '실전 KIS WebSocket 포트(21000)는 허용되지 않습니다.',
    );
  }
  return { scheme: 'https:', host, port };
}

function parseHostHeaderAuthority(
  rawHostHeader: string,
  defaultPort: number,
): { host: string; port: number } | null {
  const trimmed = rawHostHeader.trim();
  if (!trimmed || /[\s/@\\]/.test(trimmed)) return null;
  try {
    const u = new URL(`http://${trimmed}`);
    if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null;
    const host = stripIpv6Brackets(u.hostname).toLowerCase();
    const port = u.port ? Number(u.port) : defaultPort;
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  } catch {
    return null;
  }
}

function extractHeaderCaseInsensitive(
  headers: unknown,
  targetNameLower: string,
): string | undefined {
  if (!headers) return undefined;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.get(targetNameLower) ?? undefined;
  }
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (
        Array.isArray(entry) &&
        typeof entry[0] === 'string' &&
        entry[0].toLowerCase() === targetNameLower &&
        typeof entry[1] === 'string'
      ) {
        return entry[1];
      }
    }
    return undefined;
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
      if (k.toLowerCase() === targetNameLower) {
        if (typeof v === 'string') return v;
        if (Array.isArray(v) && v.length > 0) return String(v[0]);
      }
    }
  }
  return undefined;
}

const DNS_RESOLVE_METHODS = [
  'resolve',
  'resolve4',
  'resolve6',
  'resolveAny',
  'resolveCaa',
  'resolveCname',
  'resolveMx',
  'resolveNaptr',
  'resolveNs',
  'resolvePtr',
  'resolveSoa',
  'resolveSrv',
  'resolveTlsa',
  'resolveTxt',
] as const;

/**
 * `live_paper` 컨테이너 프로세스 전역 송신 경계 가드를 설치한다.
 */
export function installLivePaperOutboundGuard(
  options: InstallLivePaperOutboundGuardOptions = {},
): LivePaperOutboundGuardHandle {
  const createError = options.createError ?? defaultCreateGuardError;
  const ttlMs = Math.max(1_000, Math.floor(options.verifiedDnsCacheTtlMs ?? 60_000));
  const loopbackPorts = new Set<number>(
    (options.allowedLoopbackHttpPorts ?? [4303, 4304]).filter(
      (p) => Number.isInteger(p) && p >= 1 && p <= 65535,
    ),
  );
  if (loopbackPorts.size === 0) {
    throw createError(
      'LIVE_PAPER_OUTBOUND_FORBIDDEN',
      '최소 1개 이상의 유효한 루프백 허용 포트가 필요합니다.',
    );
  }

  const infisicalTuple = parseValidatedExternalHttpsOriginTuple(
    options.infisicalOrigin ?? 'https://app.infisical.com',
    'Infisical domain',
    createError,
  );
  const webhookTuple =
    options.alertWebhookOrigin !== undefined &&
    options.alertWebhookOrigin !== null &&
    options.alertWebhookOrigin.trim().length > 0
      ? parseValidatedExternalHttpsOriginTuple(
          options.alertWebhookOrigin,
          '알림 웹훅 URL',
          createError,
        )
      : null;

  const allowedHttpsPortsByHost = new Map<string, Set<number>>();
  const addAllowedHttps = (host: string, port: number) => {
    const norm = host.toLowerCase();
    if (norm === FORBIDDEN_KIS_LIVE_REST_HOST) {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        '실전 KIS REST 도메인(openapi.koreainvestment.com)은 허용목록에 등록할 수 없습니다.',
      );
    }
    let set = allowedHttpsPortsByHost.get(norm);
    if (!set) {
      set = new Set<number>();
      allowedHttpsPortsByHost.set(norm, set);
    }
    set.add(port);
  };

  addAllowedHttps(KIS_VTS_REST_HOST, KIS_VTS_REST_PORT);
  addAllowedHttps(infisicalTuple.host, infisicalTuple.port);
  for (const host of LIVE_PAPER_OFFICIAL_HTTPS_443_HOSTS) {
    addAllowedHttps(host, 443);
  }
  if (webhookTuple) {
    addAllowedHttps(webhookTuple.host, webhookTuple.port);
  }

  const allowedExternalTcpPortsByHost = new Map<string, Set<number>>();
  for (const [host, ports] of allowedHttpsPortsByHost.entries()) {
    allowedExternalTcpPortsByHost.set(host, new Set(ports));
  }
  {
    const wsSet = allowedExternalTcpPortsByHost.get(KIS_VTS_WS_HOST) ?? new Set<number>();
    wsSet.add(KIS_VTS_WS_PORT);
    allowedExternalTcpPortsByHost.set(KIS_VTS_WS_HOST, wsSet);
  }

  const allowedExternalHostnames = new Set<string>(allowedExternalTcpPortsByHost.keys());

  const allowedTuplesList: AllowedOutboundTuple[] = [];
  for (const [host, ports] of allowedHttpsPortsByHost.entries()) {
    for (const port of ports) {
      allowedTuplesList.push({ scheme: 'https:', host, port });
    }
  }
  allowedTuplesList.push({ scheme: 'ws:', host: KIS_VTS_WS_HOST, port: KIS_VTS_WS_PORT });
  for (const port of loopbackPorts) {
    allowedTuplesList.push({ scheme: 'http:', host: '127.0.0.1', port });
  }

  // hostname -> (ip -> expiresAtMs)
  const verifiedDnsIpByHost = new Map<string, Map<string, number>>();
  const authorizedSockets = new WeakMap<net.Socket, { hostname: string; port: number }>();

  interface ActiveProtocolConnectPermit {
    readonly protocol: 'tls' | 'ws';
    readonly hostname: string;
    readonly port: number;
    consumed: boolean;
  }
  const activeProtocolPermits: ActiveProtocolConnectPermit[] = [];

  const withProtocolConnectPermit = <T>(
    protocol: 'tls' | 'ws',
    hostname: string,
    port: number,
    fn: () => T,
  ): T => {
    const permit: ActiveProtocolConnectPermit = {
      protocol,
      hostname,
      port,
      consumed: false,
    };
    activeProtocolPermits.push(permit);
    try {
      return fn();
    } finally {
      const idx = activeProtocolPermits.lastIndexOf(permit);
      if (idx >= 0) {
        activeProtocolPermits.splice(idx, 1);
      }
    }
  };

  const consumeProtocolConnectPermitOrThrow = (
    sock: net.Socket,
    hostname: string,
    port: number,
  ): void => {
    if (hostname === KIS_VTS_WS_HOST && port === KIS_VTS_WS_PORT) {
      if (sock instanceof tls.TLSSocket) {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          `평문 WS 전용 포트(${hostname}:${port})로의 TLS 소켓 연결은 허용되지 않습니다.`,
        );
      }
      for (let i = activeProtocolPermits.length - 1; i >= 0; i -= 1) {
        const p = activeProtocolPermits[i]!;
        if (!p.consumed && p.protocol === 'ws' && p.hostname === hostname && p.port === port) {
          p.consumed = true;
          return;
        }
      }
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        `WS 전용 포트(${hostname}:${port})로의 비인가 원시 net.Socket 연결이 차단되었습니다(WebSocket Upgrade 전용).`,
      );
    }

    const allowedHttps = allowedHttpsPortsByHost.get(hostname);
    if (!allowedHttps || !allowedHttps.has(port)) {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        `허용목록에 없는 외부 포트(${hostname}:${port}) 연결이 차단되었습니다.`,
      );
    }
    if (!(sock instanceof tls.TLSSocket)) {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        `TLS 전용 HTTPS 포트(${hostname}:${port})로의 비-TLS 평문 net.Socket 직접 연결이 차단되었습니다(tls.connect/https/fetch 전용).`,
      );
    }
    for (let i = activeProtocolPermits.length - 1; i >= 0; i -= 1) {
      const p = activeProtocolPermits[i]!;
      if (!p.consumed && p.protocol === 'tls' && p.hostname === hostname && p.port === port) {
        p.consumed = true;
        return;
      }
    }
    throw createError(
      'LIVE_PAPER_OUTBOUND_FORBIDDEN',
      `인가된 tls.connect 경로를 거치지 않은 소켓(${hostname}:${port}) 연결이 차단되었습니다.`,
    );
  };

  const recordVerifiedDnsIp = (hostname: string, ip: string): void => {
    const normIp = stripIpv6Brackets(ip).toLowerCase();
    let ipMap = verifiedDnsIpByHost.get(hostname);
    if (!ipMap) {
      ipMap = new Map<string, number>();
      verifiedDnsIpByHost.set(hostname, ipMap);
    }
    ipMap.set(normIp, Date.now() + ttlMs);
  };

  const findAuthorizedHostnameForResolvedIpAndPort = (
    rawIp: string,
    port: number,
  ): string | null => {
    const normIp = stripIpv6Brackets(rawIp).toLowerCase();
    const now = Date.now();
    for (const [host, allowedPorts] of allowedExternalTcpPortsByHost.entries()) {
      if (!allowedPorts.has(port)) continue;
      const ipMap = verifiedDnsIpByHost.get(host);
      if (!ipMap) continue;
      const exp = ipMap.get(normIp);
      if (exp !== undefined) {
        if (exp >= now) {
          return host;
        }
        ipMap.delete(normIp);
      }
    }
    return null;
  };

  const assertNotExplicitlyForbiddenKisTarget = (host: string, port?: number): void => {
    if (host === FORBIDDEN_KIS_LIVE_REST_HOST) {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        '실전 KIS REST 도메인(openapi.koreainvestment.com) 송신은 영구 차단되어 있습니다.',
      );
    }
    if (host === KIS_VTS_WS_HOST && port === FORBIDDEN_KIS_LIVE_WS_PORT) {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        '실전 KIS WebSocket(ops.koreainvestment.com:21000) 송신은 영구 차단되어 있습니다.',
      );
    }
  };

  const assertAllowedHttpOrWsTuple = (params: {
    protocol: string;
    hostname: string;
    port: number;
    isWebSocketUpgrade: boolean;
    explicitHostHeader?: string;
  }): void => {
    const host = stripIpv6Brackets(params.hostname).toLowerCase();
    const { protocol, port, isWebSocketUpgrade, explicitHostHeader } = params;

    assertNotExplicitlyForbiddenKisTarget(host, port);

    if (explicitHostHeader !== undefined) {
      const parsedHeader = parseHostHeaderAuthority(explicitHostHeader, port);
      if (!parsedHeader || parsedHeader.host !== host || parsedHeader.port !== port) {
        throw createError(
          'LIVE_PAPER_PROXY_FORBIDDEN',
          `요청 Host 헤더(${explicitHostHeader})가 대상(${host}:${port})과 일치하지 않아 프록시/스푸핑 의심으로 차단했습니다.`,
        );
      }
    }

    if (protocol === 'http:') {
      if (host === '127.0.0.1' && loopbackPorts.has(port) && !isWebSocketUpgrade) {
        return;
      }
      if (host === KIS_VTS_WS_HOST && port === KIS_VTS_WS_PORT && isWebSocketUpgrade) {
        return;
      }
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        `허용되지 않은 HTTP/WS 송신 튜플입니다(${protocol}//${host}:${port}, wsUpgrade=${String(isWebSocketUpgrade)}).`,
      );
    }

    if (protocol === 'ws:') {
      if (host === KIS_VTS_WS_HOST && port === KIS_VTS_WS_PORT) {
        return;
      }
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        `허용되지 않은 WebSocket 송신 튜플입니다(ws://${host}:${port}).`,
      );
    }

    if (protocol === 'https:') {
      if (isWebSocketUpgrade) {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          `live_paper 컨테이너에서는 외부 WSS 업그레이드(wss://${host}:${port})가 허용되지 않습니다.`,
        );
      }
      const allowedPorts = allowedHttpsPortsByHost.get(host);
      if (allowedPorts && allowedPorts.has(port)) {
        return;
      }
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        `허용목록에 없는 HTTPS 송신 튜플입니다(https://${host}:${port}).`,
      );
    }

    throw createError(
      'LIVE_PAPER_OUTBOUND_FORBIDDEN',
      `허용되지 않은 아웃바운드 프로토콜(${protocol})입니다.`,
    );
  };

  // 원본 참조 캡처
  const origFetch = globalThis.fetch;
  const origHttpRequest = http.request;
  const origHttpGet = http.get;
  const origHttpsRequest = https.request;
  const origHttpsGet = https.get;
  const origSocketConnect = net.Socket.prototype.connect;
  const origServerListen = net.Server.prototype.listen;
  const origTlsConnect = tls.connect;

  const origDnsLookup = dns.lookup;
  const origDnsLookupService = dns.lookupService;
  const origDnsReverse = dns.reverse;
  const origDnsSetServers = dns.setServers;
  const origDnsPromisesLookup = dnsPromises.lookup;
  const origDnsPromisesLookupService = dnsPromises.lookupService;
  const origDnsPromisesReverse = dnsPromises.reverse;
  const origDnsPromisesSetServers = dnsPromises.setServers;

  const baseDnsLookup: LivePaperDnsLookupFn =
    options.dnsLookupForTest ?? (origDnsLookup.bind(dns) as unknown as LivePaperDnsLookupFn);

  const origDnsResolves = new Map<string, (...args: unknown[]) => unknown>();
  const origDnsPromiseResolves = new Map<string, (...args: unknown[]) => unknown>();
  const origResolverProtoMethods = new Map<string, (...args: unknown[]) => unknown>();
  const origPromiseResolverProtoMethods = new Map<string, (...args: unknown[]) => unknown>();

  const dnsCallbackTarget = dns as unknown as Record<string, (...args: unknown[]) => unknown>;
  const dnsPromisesTarget = dnsPromises as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  const resolverProtoTarget = dns.Resolver.prototype as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  const promiseResolverProtoTarget = dnsPromises.Resolver.prototype as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;

  for (const method of DNS_RESOLVE_METHODS) {
    origDnsResolves.set(method, dnsCallbackTarget[method]!);
    origDnsPromiseResolves.set(method, dnsPromisesTarget[method]!);
    origResolverProtoMethods.set(method, resolverProtoTarget[method]!);
    origPromiseResolverProtoMethods.set(method, promiseResolverProtoTarget[method]!);
  }
  origResolverProtoMethods.set('reverse', resolverProtoTarget.reverse!);
  origPromiseResolverProtoMethods.set('reverse', promiseResolverProtoTarget.reverse!);
  origResolverProtoMethods.set('setServers', resolverProtoTarget.setServers!);
  origPromiseResolverProtoMethods.set('setServers', promiseResolverProtoTarget.setServers!);

  const origDgramCreateSocket = dgram.createSocket;
  const origDgramSend = dgram.Socket.prototype.send;
  const origDgramConnect = dgram.Socket.prototype.connect;
  const origDgramAddMembership = dgram.Socket.prototype.addMembership;
  const origDgramAddSourceSpecificMembership = dgram.Socket.prototype.addSourceSpecificMembership;

  const origCpSpawn = childProcess.spawn;
  const origCpExec = childProcess.exec;
  const origCpExecFile = childProcess.execFile;
  const origCpFork = childProcess.fork;
  const origCpSpawnSync = childProcess.spawnSync;
  const origCpExecSync = childProcess.execSync;
  const origCpExecFileSync = childProcess.execFileSync;
  const origCpClass = childProcess.ChildProcess;
  const origCpProto = origCpClass.prototype as unknown as {
    spawn?: (...args: unknown[]) => unknown;
  };
  const origCpProtoSpawn = origCpProto.spawn;
  const origCpProtoCtorDesc = Object.getOwnPropertyDescriptor(origCpClass.prototype, 'constructor');
  const cpRecord = childProcess as unknown as Record<string, unknown>;
  const origCpForkChild = cpRecord._forkChild;
  const origClusterFork = cluster.fork;
  const origClusterSetupPrimary = cluster.setupPrimary;
  const origClusterSetupMaster = cluster.setupMaster;
  const clusterInternal = cluster as unknown as {
    Worker?: new (...args: unknown[]) => unknown;
  };
  const origClusterWorkerClass = clusterInternal.Worker;
  const origClusterWorkerProtoCtorDesc = origClusterWorkerClass?.prototype
    ? Object.getOwnPropertyDescriptor(origClusterWorkerClass.prototype, 'constructor')
    : undefined;
  const origWorkerThreadClass = workerThreads.Worker;
  const origWorkerProtoCtorDesc = Object.getOwnPropertyDescriptor(
    origWorkerThreadClass.prototype,
    'constructor',
  );
  const origBroadcastChannelClass = workerThreads.BroadcastChannel;
  const origBroadcastChannelProtoCtorDesc = origBroadcastChannelClass?.prototype
    ? Object.getOwnPropertyDescriptor(origBroadcastChannelClass.prototype, 'constructor')
    : undefined;
  const origBroadcastChannelProtoPostMessage = origBroadcastChannelClass?.prototype?.postMessage;
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const origGlobalBroadcastChannel = globalRecord.BroadcastChannel;
  const origSetEnvironmentData = workerThreads.setEnvironmentData;
  const origGetEnvironmentData = workerThreads.getEnvironmentData;
  const wtRecord = workerThreads as unknown as Record<string, unknown>;
  const hasPostMessageToThread = 'postMessageToThread' in wtRecord;
  const origPostMessageToThread = wtRecord.postMessageToThread;

  const origInspectorOpen = inspector.open;
  const origInspectorWaitForDebugger = inspector.waitForDebugger;
  const origInspectorSessionClass = inspector.Session;
  const origInspectorSessionConnect = origInspectorSessionClass.prototype.connect;
  const origInspectorSessionConnectMain = origInspectorSessionClass.prototype.connectToMainThread;
  const origInspectorSessionPost = origInspectorSessionClass.prototype.post;
  const origInspectorSessionProtoCtorDesc = Object.getOwnPropertyDescriptor(
    origInspectorSessionClass.prototype,
    'constructor',
  );

  const origInspectorPromisesOpen = inspectorPromises.open;
  const origInspectorPromisesWaitForDebugger = inspectorPromises.waitForDebugger;
  const origInspectorPromisesSessionClass = inspectorPromises.Session;
  const origInspectorPromisesSessionConnect = origInspectorPromisesSessionClass.prototype.connect;
  const origInspectorPromisesSessionConnectMain =
    origInspectorPromisesSessionClass.prototype.connectToMainThread;
  const origInspectorPromisesSessionPost = origInspectorPromisesSessionClass.prototype.post;
  const origInspectorPromisesSessionProtoCtorDesc = Object.getOwnPropertyDescriptor(
    origInspectorPromisesSessionClass.prototype,
    'constructor',
  );

  const procInternalRecord = process as unknown as Record<string, unknown>;
  const origProcessBinding = procInternalRecord.binding;
  const origProcessLinkedBinding = procInternalRecord._linkedBinding;
  const origProcessDlopen = process.dlopen;

  let inServerListenInaddrAnyDepth = 0;

  function parseLookupOptions(rawOptions: unknown): { family: 0 | 4 | 6; all: boolean } {
    if (rawOptions === undefined || rawOptions === null) {
      return { family: 0, all: false };
    }
    if (typeof rawOptions === 'number') {
      if (rawOptions === 0 || rawOptions === 4 || rawOptions === 6) {
        return { family: rawOptions, all: false };
      }
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        `유효하지 않은 DNS lookup family 옵션(${rawOptions})입니다.`,
      );
    }
    if (typeof rawOptions === 'object') {
      const opt = rawOptions as { family?: unknown; all?: unknown };
      let family: 0 | 4 | 6 = 0;
      if (opt.family === undefined || opt.family === 0) family = 0;
      else if (opt.family === 4 || opt.family === 'IPv4') family = 4;
      else if (opt.family === 6 || opt.family === 'IPv6') family = 6;
      else {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          '유효하지 않은 DNS lookup family 옵션입니다.',
        );
      }
      return { family, all: opt.all === true };
    }
    throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', '유효하지 않은 DNS lookup 옵션입니다.');
  }

  function executeVerifiedDnsLookup(
    rawHostname: unknown,
    rawOptions: unknown,
    allowScopedInaddrAny: boolean,
    cb: (err: Error | null, addressOrList?: unknown, family?: number) => void,
    rewriteTargetPortForTest?: number,
  ): void {
    if (typeof rawHostname !== 'string' || rawHostname.trim() !== rawHostname || !rawHostname) {
      throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', '유효하지 않은 DNS 조회 호스트명입니다.');
    }
    const { family, all } = parseLookupOptions(rawOptions);
    const normalized = stripIpv6Brackets(rawHostname).toLowerCase();

    assertNotExplicitlyForbiddenKisTarget(normalized);

    if (allowScopedInaddrAny && normalized === '0.0.0.0') {
      if (family === 6) {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          'IPv4 바인딩 주소(0.0.0.0)는 IPv6 family로 조회할 수 없습니다.',
        );
      }
      process.nextTick(() => {
        if (all) cb(null, [{ address: '0.0.0.0', family: 4 }]);
        else cb(null, '0.0.0.0', 4);
      });
      return;
    }

    if (normalized === '127.0.0.1' || normalized === DOCKER_EMBEDDED_DNS_IP) {
      if (family === 6) {
        const notFound = new Error(`getaddrinfo ENOTFOUND ${normalized}`) as NodeJS.ErrnoException;
        notFound.code = 'ENOTFOUND';
        process.nextTick(() => cb(notFound));
        return;
      }
      process.nextTick(() => {
        if (all) cb(null, [{ address: normalized, family: 4 }]);
        else cb(null, normalized, 4);
      });
      return;
    }

    if (!allowedExternalHostnames.has(normalized)) {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        `허용목록에 없는 도메인 또는 IP(${normalized})에 대한 DNS 조회가 차단되었습니다.`,
      );
    }

    const onResolved = (err: Error | null, addressOrList?: unknown, resolvedFamily?: number) => {
      if (err) {
        cb(err);
        return;
      }
      if (Array.isArray(addressOrList)) {
        if (addressOrList.length === 0) {
          cb(
            createError(
              'LIVE_PAPER_OUTBOUND_FORBIDDEN',
              `도메인(${normalized}) DNS 응답이 비어 있어 연결을 차단했습니다.`,
            ),
          );
          return;
        }
        const rewrittenList: Array<{ address: string; family: number }> = [];
        for (const item of addressOrList) {
          const addr =
            item && typeof item === 'object' ? (item as { address?: unknown }).address : undefined;
          const fam =
            item &&
            typeof item === 'object' &&
            typeof (item as { family?: unknown }).family === 'number'
              ? ((item as { family: number }).family as number)
              : net.isIP(typeof addr === 'string' ? addr : '');
          if (typeof addr !== 'string' || !isGloballyRoutablePublicIp(addr)) {
            cb(
              createError(
                'LIVE_PAPER_OUTBOUND_FORBIDDEN',
                `도메인(${normalized})이 비공인/사설/루프백/매핑 IP(${String(addr)})로 해석되어 연결을 차단했습니다.`,
              ),
            );
            return;
          }
          recordVerifiedDnsIp(normalized, addr);
          if (
            rewriteTargetPortForTest !== undefined &&
            options.kernelConnectRewriteForTest !== undefined
          ) {
            const rw = options.kernelConnectRewriteForTest({
              hostname: normalized,
              resolvedIp: addr,
              port: rewriteTargetPortForTest,
            });
            if (rw) {
              rewrittenList.push({ address: rw.host, family: net.isIP(rw.host) || 4 });
              continue;
            }
          }
          rewrittenList.push({ address: addr, family: fam });
        }
        cb(null, rewrittenList);
        return;
      }

      if (typeof addressOrList !== 'string' || !isGloballyRoutablePublicIp(addressOrList)) {
        cb(
          createError(
            'LIVE_PAPER_OUTBOUND_FORBIDDEN',
            `도메인(${normalized})이 비공인/사설/루프백/매핑 IP(${String(addressOrList)})로 해석되어 연결을 차단했습니다.`,
          ),
        );
        return;
      }
      recordVerifiedDnsIp(normalized, addressOrList);
      if (
        rewriteTargetPortForTest !== undefined &&
        options.kernelConnectRewriteForTest !== undefined
      ) {
        const rw = options.kernelConnectRewriteForTest({
          hostname: normalized,
          resolvedIp: addressOrList,
          port: rewriteTargetPortForTest,
        });
        if (rw) {
          cb(null, rw.host, net.isIP(rw.host) || 4);
          return;
        }
      }
      cb(null, addressOrList, resolvedFamily ?? net.isIP(addressOrList));
    };

    if (rawOptions !== undefined) {
      Reflect.apply(baseDnsLookup, dns, [normalized, rawOptions, onResolved]);
    } else {
      Reflect.apply(baseDnsLookup, dns, [normalized, onResolved]);
    }
  }

  const guardedDnsLookup = function (
    this: unknown,
    hostname: string,
    optionsOrCb: unknown,
    maybeCb?: unknown,
  ): void {
    const hasOptions = typeof optionsOrCb !== 'function';
    const rawOptions = hasOptions ? optionsOrCb : undefined;
    const rawCb = (hasOptions ? maybeCb : optionsOrCb) as
      | ((err: Error | null, address?: unknown, family?: number) => void)
      | undefined;
    if (typeof rawCb !== 'function') {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        'DNS lookup 콜백 형식이 유효하지 않습니다.',
      );
    }
    executeVerifiedDnsLookup(
      hostname,
      rawOptions,
      inServerListenInaddrAnyDepth > 0,
      rawCb,
    );
  } as unknown as typeof dns.lookup;

  const guardedDnsPromisesLookup = (async (
    hostname: string,
    lookupOptions?: unknown,
  ): Promise<dns.LookupAddress | dns.LookupAddress[]> => {
    const parsedOpt = parseLookupOptions(lookupOptions);
    return await new Promise<dns.LookupAddress | dns.LookupAddress[]>(
      (resolvePromise, rejectPromise) => {
        try {
          executeVerifiedDnsLookup(
            hostname,
            lookupOptions,
            false,
            (err, addrOrList, fam) => {
              if (err) {
                rejectPromise(err);
                return;
              }
              if (parsedOpt.all) {
                resolvePromise(addrOrList as dns.LookupAddress[]);
              } else {
                resolvePromise({ address: addrOrList as string, family: fam ?? 4 });
              }
            },
          );
        } catch (syncErr) {
          rejectPromise(syncErr);
        }
      },
    );
  }) as unknown as typeof dnsPromises.lookup;

  Object.defineProperty(guardedDnsLookup, promisify.custom, {
    value: guardedDnsPromisesLookup,
    configurable: true,
  });

  const throwDnsApiForbidden = (apiLabel: string): never => {
    throw createError(
      'LIVE_PAPER_OUTBOUND_FORBIDDEN',
      `live_paper 컨테이너에서는 커스텀 DNS 리졸버 우회 API(${apiLabel}) 호출이 차단되어 있습니다.`,
    );
  };

  const guardedFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', '유효하지 않은 fetch URL입니다.');
    }
    if (parsed.username || parsed.password) {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        '아웃바운드 fetch URL에 사용자 자격증명을 포함할 수 없습니다.',
      );
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        `fetch에서는 http:/https: 외 스킴(${parsed.protocol})이 허용되지 않습니다.`,
      );
    }
    const effectivePort = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === 'https:'
        ? 443
        : 80;
    const explicitHostHeader =
      extractHeaderCaseInsensitive(init?.headers, 'host') ??
      (typeof Request !== 'undefined' && input instanceof Request
        ? extractHeaderCaseInsensitive(input.headers, 'host')
        : undefined);
    const upgradeHeader =
      extractHeaderCaseInsensitive(init?.headers, 'upgrade') ??
      (typeof Request !== 'undefined' && input instanceof Request
        ? extractHeaderCaseInsensitive(input.headers, 'upgrade')
        : undefined);
    if (upgradeHeader !== undefined) {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        'fetch API를 통한 프로토콜 업그레이드 헤더는 허용되지 않습니다.',
      );
    }

    assertAllowedHttpOrWsTuple({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: effectivePort,
      isWebSocketUpgrade: false,
      explicitHostHeader,
    });

    const safeInit: RequestInit = { ...init, redirect: 'error' };
    if (typeof Request !== 'undefined' && input instanceof Request) {
      return await origFetch(new Request(input, safeInit));
    }
    return await origFetch(input, safeInit);
  }) as typeof fetch;

  const validateNodeHttpCall = (
    defaultProtocol: 'http:' | 'https:',
    isGetHelper: boolean,
    args: unknown[],
  ): {
    readonly protocol: string;
    readonly resolvedHost: string;
    readonly resolvedPort: number;
    readonly isWsUpgrade: boolean;
  } => {
    const first = args[0];
    const second = args[1];

    let protocol: string = defaultProtocol;
    let urlHost: string | undefined;
    let urlPort: number | undefined;
    let optObj: Record<string, unknown> | undefined;

    if (typeof first === 'string' || first instanceof URL) {
      let parsed: URL;
      try {
        parsed = first instanceof URL ? first : new URL(first);
      } catch {
        throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', '유효하지 않은 HTTP 요청 URL입니다.');
      }
      if (parsed.username || parsed.password) {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          'HTTP 요청 URL에 사용자 자격증명을 포함할 수 없습니다.',
        );
      }
      protocol = parsed.protocol;
      urlHost = stripIpv6Brackets(parsed.hostname).toLowerCase();
      if (parsed.port) {
        urlPort = Number(parsed.port);
      }
      if (second && typeof second === 'object' && !(second instanceof URL)) {
        optObj = second as Record<string, unknown>;
      }
    } else if (first && typeof first === 'object') {
      optObj = first as Record<string, unknown>;
    } else {
      throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', '유효하지 않은 HTTP 요청 인자입니다.');
    }

    if (optObj) {
      if (optObj.socketPath !== undefined) {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          'HTTP 요청에서 Unix 도메인 소켓(socketPath)은 허용되지 않습니다.',
        );
      }
      if (optObj.createConnection !== undefined && typeof optObj.createConnection !== 'function') {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          '유효하지 않은 HTTP createConnection 옵션입니다.',
        );
      }
      if (typeof optObj.auth === 'string' && optObj.auth.length > 0) {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          'HTTP 요청 auth 옵션 자격증명은 허용되지 않습니다.',
        );
      }
      if (typeof optObj.method === 'string' && optObj.method.trim().toUpperCase() === 'CONNECT') {
        throw createError(
          'LIVE_PAPER_PROXY_FORBIDDEN',
          'HTTP CONNECT 터널 프록시 요청은 허용되지 않습니다.',
        );
      }
      if (typeof optObj.path === 'string' && /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(optObj.path.trim())) {
        throw createError(
          'LIVE_PAPER_PROXY_FORBIDDEN',
          'HTTP forward-proxy 절대 URI path 형식은 허용되지 않습니다.',
        );
      }
      if (typeof optObj.protocol === 'string' && optObj.protocol.length > 0) {
        if (urlHost !== undefined && optObj.protocol !== protocol) {
          throw createError(
            'LIVE_PAPER_OUTBOUND_FORBIDDEN',
            'URL 스킴과 options.protocol 불일치는 허용되지 않습니다.',
          );
        }
        protocol = optObj.protocol;
      }
    }

    const optHostname =
      typeof optObj?.hostname === 'string' && optObj.hostname.length > 0
        ? stripIpv6Brackets(optObj.hostname).toLowerCase()
        : undefined;
    const optHostRaw =
      typeof optObj?.host === 'string' && optObj.host.length > 0 ? optObj.host.trim() : undefined;
    let optHostOnly: string | undefined;
    let optHostPort: number | undefined;
    if (optHostRaw !== undefined) {
      if (optHostRaw.startsWith('[')) {
        const closeIdx = optHostRaw.indexOf(']');
        optHostOnly =
          closeIdx >= 0
            ? optHostRaw.slice(1, closeIdx).toLowerCase()
            : stripIpv6Brackets(optHostRaw).toLowerCase();
        const after = closeIdx >= 0 ? optHostRaw.slice(closeIdx + 1) : '';
        if (after.startsWith(':')) optHostPort = Number(after.slice(1));
      } else if ((optHostRaw.match(/:/g) ?? []).length === 1) {
        const [h, p] = optHostRaw.split(':');
        optHostOnly = h!.toLowerCase();
        optHostPort = Number(p);
      } else {
        optHostOnly = optHostRaw.toLowerCase();
      }
    }

    const hostCandidates = [urlHost, optHostname, optHostOnly].filter(
      (v): v is string => v !== undefined && v.length > 0,
    );
    const resolvedHost = hostCandidates[0];
    if (!resolvedHost) {
      throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', 'HTTP 요청 대상 호스트가 누락되었습니다.');
    }
    for (const h of hostCandidates) {
      if (h !== resolvedHost) {
        throw createError(
          'LIVE_PAPER_PROXY_FORBIDDEN',
          'URL 호스트와 HTTP options host/hostname 불일치가 감지되어 차단했습니다.',
        );
      }
    }

    const defaultPort = protocol === 'https:' ? 443 : 80;
    const explicitOptPort =
      optObj?.port !== undefined && optObj.port !== '' && optObj.port !== null
        ? Number(optObj.port)
        : undefined;
    const portCandidates = [urlPort, explicitOptPort, optHostPort].filter(
      (v): v is number => v !== undefined,
    );
    const resolvedPort = portCandidates[0] ?? defaultPort;
    if (!Number.isInteger(resolvedPort) || resolvedPort < 1 || resolvedPort > 65535) {
      throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', '유효하지 않은 HTTP 요청 포트입니다.');
    }
    for (const p of portCandidates) {
      if (p !== resolvedPort) {
        throw createError(
          'LIVE_PAPER_PROXY_FORBIDDEN',
          'URL 포트와 HTTP options port 불일치가 감지되어 차단했습니다.',
        );
      }
    }

    if (
      typeof optObj?.servername === 'string' &&
      optObj.servername.length > 0 &&
      stripIpv6Brackets(optObj.servername).toLowerCase() !== resolvedHost
    ) {
      throw createError(
        'LIVE_PAPER_PROXY_FORBIDDEN',
        'HTTP TLS servername(SNI) 불일치가 감지되어 차단했습니다.',
      );
    }

    const upgradeVal = extractHeaderCaseInsensitive(optObj?.headers, 'upgrade');
    const isWsUpgrade =
      !isGetHelper &&
      typeof upgradeVal === 'string' &&
      upgradeVal.trim().toLowerCase() === 'websocket';
    if (upgradeVal !== undefined && !isWsUpgrade) {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        `허용되지 않은 HTTP Upgrade 헤더(${upgradeVal})입니다.`,
      );
    }

    const explicitHostHeader = extractHeaderCaseInsensitive(optObj?.headers, 'host');
    assertAllowedHttpOrWsTuple({
      protocol,
      hostname: resolvedHost,
      port: resolvedPort,
      isWebSocketUpgrade: isWsUpgrade,
      explicitHostHeader,
    });

    // ws 라이브러리 등 createConnection이 전달된 경우 반환 스트림이 guardedSocketConnect 인가 소켓인지 강제 검증
    if (optObj && typeof optObj.createConnection === 'function') {
      const origCreateConn = optObj.createConnection as (...cArgs: unknown[]) => unknown;
      optObj.createConnection = ((...cArgs: unknown[]) => {
        const invokeCreate = () => origCreateConn(...cArgs);
        const stream =
          protocol === 'http:' &&
          isWsUpgrade &&
          resolvedHost === KIS_VTS_WS_HOST &&
          resolvedPort === KIS_VTS_WS_PORT
            ? withProtocolConnectPermit('ws', resolvedHost, resolvedPort, invokeCreate)
            : invokeCreate();
        if (!(stream instanceof net.Socket)) {
          throw createError(
            'LIVE_PAPER_OUTBOUND_FORBIDDEN',
            '비인가 커스텀 스트림 기반 createConnection 우회는 허용되지 않습니다.',
          );
        }
        if (resolvedHost === '127.0.0.1' && loopbackPorts.has(resolvedPort)) {
          return stream;
        }
        const authMeta = authorizedSockets.get(stream);
        if (!authMeta || authMeta.hostname !== resolvedHost || authMeta.port !== resolvedPort) {
          stream.destroy();
          throw createError(
            'LIVE_PAPER_OUTBOUND_FORBIDDEN',
            'guardedSocketConnect를 거치지 않은 비인가 createConnection 소켓이 차단되었습니다.',
          );
        }
        return stream;
      }) as unknown;
    }

    return { protocol, resolvedHost, resolvedPort, isWsUpgrade };
  };

  const guardedHttpRequest = ((...args: unknown[]) => {
    const validated = validateNodeHttpCall('http:', false, args);
    if (
      validated.protocol === 'http:' &&
      validated.isWsUpgrade &&
      validated.resolvedHost === KIS_VTS_WS_HOST &&
      validated.resolvedPort === KIS_VTS_WS_PORT
    ) {
      return withProtocolConnectPermit('ws', validated.resolvedHost, validated.resolvedPort, () =>
        Reflect.apply(origHttpRequest, http, args),
      );
    }
    return Reflect.apply(origHttpRequest, http, args);
  }) as typeof http.request;

  const guardedHttpGet = ((...args: unknown[]) => {
    validateNodeHttpCall('http:', true, args);
    return Reflect.apply(origHttpGet, http, args);
  }) as typeof http.get;

  const guardedHttpsRequest = ((...args: unknown[]) => {
    validateNodeHttpCall('https:', false, args);
    return Reflect.apply(origHttpsRequest, https, args);
  }) as typeof https.request;

  const guardedHttpsGet = ((...args: unknown[]) => {
    validateNodeHttpCall('https:', true, args);
    return Reflect.apply(origHttpsGet, https, args);
  }) as typeof https.get;

  const guardedTlsConnect = function (...rawArgs: unknown[]) {
    const first = rawArgs[0];
    const second = rawArgs[1];
    const third = rawArgs[2];
    const fourth = rawArgs[3];

    let portArg: number | undefined;
    let hostArg: string | undefined;
    let optObj: Record<string, unknown> = {};
    let cb: (() => void) | undefined;

    if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
      portArg = Number(first);
      if (typeof second === 'string') {
        hostArg = second;
        if (third && typeof third === 'object') {
          optObj = third as Record<string, unknown>;
          if (typeof fourth === 'function') cb = fourth as () => void;
        } else if (typeof third === 'function') {
          cb = third as () => void;
        }
      } else if (second && typeof second === 'object') {
        optObj = second as Record<string, unknown>;
        if (typeof third === 'function') cb = third as () => void;
      } else if (typeof second === 'function') {
        cb = second as () => void;
      }
    } else if (typeof first === 'string') {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        'Unix 도메인 TLS 소켓 연결은 허용되지 않습니다.',
      );
    } else if (first && typeof first === 'object') {
      optObj = first as Record<string, unknown>;
      if (typeof second === 'function') cb = second as () => void;
    } else {
      throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', '알 수 없는 tls.connect 인자 형식입니다.');
    }

    if (optObj.path !== undefined || optObj.fd !== undefined) {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        'IPC/FD 기반 TLS 소켓 연결은 허용되지 않습니다.',
      );
    }

    if (optObj.socket !== undefined) {
      const sock = optObj.socket;
      const authorized = sock instanceof net.Socket ? authorizedSockets.get(sock) : undefined;
      if (!authorized) {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          '사전 검증되지 않은 커스텀 소켓 TLS 업그레이드는 허용되지 않습니다.',
        );
      }
      const allowedHttps = allowedHttpsPortsByHost.get(authorized.hostname);
      if (!allowedHttps || !allowedHttps.has(authorized.port)) {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          `TLS 업그레이드가 허용되지 않는 소켓 대상(${authorized.hostname}:${authorized.port})입니다.`,
        );
      }
      if (
        typeof optObj.servername === 'string' &&
        optObj.servername.length > 0 &&
        stripIpv6Brackets(optObj.servername).toLowerCase() !== authorized.hostname
      ) {
        throw createError(
          'LIVE_PAPER_PROXY_FORBIDDEN',
          'TLS 업그레이드 servername(SNI) 불일치가 감지되어 차단했습니다.',
        );
      }
      const safeUpgradeOpts: tls.ConnectionOptions = {
        ...(optObj as tls.ConnectionOptions),
        servername: authorized.hostname,
      };
      const callArgs = cb ? [safeUpgradeOpts, cb] : [safeUpgradeOpts];
      return Reflect.apply(origTlsConnect, tls, callArgs) as tls.TLSSocket;
    }

    const finalPort = portArg !== undefined ? portArg : Number(optObj.port);
    if (!Number.isInteger(finalPort) || finalPort < 1 || finalPort > 65535) {
      throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', '유효하지 않은 TLS 포트입니다.');
    }

    const rawCandidates = [
      hostArg,
      typeof optObj.host === 'string' ? optObj.host : undefined,
      typeof optObj.hostname === 'string' ? optObj.hostname : undefined,
    ]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => stripIpv6Brackets(v).toLowerCase());

    const sniHost =
      typeof optObj.servername === 'string' && optObj.servername.trim().length > 0
        ? stripIpv6Brackets(optObj.servername).toLowerCase()
        : undefined;

    const primaryHost = rawCandidates[0] ?? sniHost;
    if (!primaryHost) {
      throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', 'TLS 대상 호스트가 지정되지 않았습니다.');
    }

    let verifiedDomainHost: string;
    if (net.isIP(primaryHost) !== 0) {
      if (!isGloballyRoutablePublicIp(primaryHost)) {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          `비공인/사설/루프백/매핑 IP(${primaryHost})로의 직접 TLS 연결이 차단되었습니다.`,
        );
      }
      const pinnedHost = findAuthorizedHostnameForResolvedIpAndPort(primaryHost, finalPort);
      if (!pinnedHost) {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          `DNS 조회 결과와 일치하지 않는 IP(${primaryHost}:${finalPort})로의 직접 TLS 연결이 차단되었습니다.`,
        );
      }
      if (sniHost && sniHost !== pinnedHost) {
        throw createError(
          'LIVE_PAPER_PROXY_FORBIDDEN',
          `TLS servername(${sniHost})이 DNS 핀닝 호스트(${pinnedHost})와 일치하지 않습니다.`,
        );
      }
      verifiedDomainHost = pinnedHost;
    } else {
      for (const cand of rawCandidates) {
        if (cand !== primaryHost) {
          throw createError(
            'LIVE_PAPER_PROXY_FORBIDDEN',
            'TLS host/hostname 인자 불일치가 감지되어 차단했습니다.',
          );
        }
      }
      if (sniHost && sniHost !== primaryHost) {
        throw createError(
          'LIVE_PAPER_PROXY_FORBIDDEN',
          `TLS servername(${sniHost})이 대상 호스트(${primaryHost})와 일치하지 않습니다.`,
        );
      }
      verifiedDomainHost = primaryHost;
    }

    assertNotExplicitlyForbiddenKisTarget(verifiedDomainHost, finalPort);
    const allowedHttps = allowedHttpsPortsByHost.get(verifiedDomainHost);
    if (!allowedHttps || !allowedHttps.has(finalPort)) {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        `허용목록에 없는 TLS 연결 대상(${verifiedDomainHost}:${finalPort})입니다.`,
      );
    }

    const safeTlsOpts: tls.ConnectionOptions = {
      ...(optObj as tls.ConnectionOptions),
      host: primaryHost,
      port: finalPort,
      servername: verifiedDomainHost,
    };
    delete (safeTlsOpts as Record<string, unknown>).lookup;
    const callArgs = cb ? [safeTlsOpts, cb] : [safeTlsOpts];
    return withProtocolConnectPermit(
      'tls',
      verifiedDomainHost,
      finalPort,
      () => Reflect.apply(origTlsConnect, tls, callArgs) as tls.TLSSocket,
    );
  } as typeof tls.connect;

  const guardedSocketConnect = function (this: net.Socket, ...rawArgs: unknown[]) {
    const isTuple = Array.isArray(rawArgs[0]);
    const args = isTuple ? (rawArgs[0] as unknown[]) : rawArgs;
    const first = args[0];
    const second = args[1];
    const third = args[2];

    let port: number;
    let targetHost: string;
    let baseOpts: Record<string, unknown> = {};
    let connectCb: (() => void) | undefined;

    if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
      port = Number(first);
      targetHost =
        typeof second === 'string' && second.trim().length > 0
          ? stripIpv6Brackets(second).toLowerCase()
          : '127.0.0.1';
      connectCb =
        typeof second === 'function'
          ? (second as () => void)
          : typeof third === 'function'
            ? (third as () => void)
            : undefined;
    } else if (typeof first === 'string') {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        'Unix 도메인 소켓(IPC 경로) 아웃바운드 연결은 봉쇄되어 있습니다.',
      );
    } else if (first && typeof first === 'object') {
      baseOpts = first as Record<string, unknown>;
      if (baseOpts.fd !== undefined || baseOpts.path !== undefined) {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          'Unix 도메인 소켓(path) 또는 원시 FD 연결은 봉쇄되어 있습니다.',
        );
      }
      port = Number(baseOpts.port);
      const cands = [
        typeof baseOpts.host === 'string' && baseOpts.host.trim().length > 0
          ? stripIpv6Brackets(baseOpts.host).toLowerCase()
          : undefined,
        typeof baseOpts.hostname === 'string' && baseOpts.hostname.trim().length > 0
          ? stripIpv6Brackets(baseOpts.hostname).toLowerCase()
          : undefined,
      ].filter((v): v is string => v !== undefined);
      if (cands.length > 1 && cands[0] !== cands[1]) {
        throw createError(
          'LIVE_PAPER_PROXY_FORBIDDEN',
          '소켓 host/hostname 불일치가 감지되어 차단했습니다.',
        );
      }
      targetHost = cands[0] ?? '127.0.0.1';
      connectCb = typeof second === 'function' ? (second as () => void) : undefined;
    } else {
      throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', '유효하지 않은 소켓 connect 인자입니다.');
    }

    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', '유효하지 않은 TCP 소켓 포트입니다.');
    }

    assertNotExplicitlyForbiddenKisTarget(targetHost, port);

    // 1) 컨테이너 루프백 자기 점검/리스너 포트
    if (targetHost === '127.0.0.1' && loopbackPorts.has(port)) {
      const safeLoopbackOpts: net.TcpSocketConnectOpts = {
        ...(baseOpts as unknown as net.TcpSocketConnectOpts),
        host: '127.0.0.1',
        port,
        family: 4,
        lookup: ((_h, optsOrCb, maybeCb) => {
          const hasOpt = typeof optsOrCb !== 'function';
          const parsed = parseLookupOptions(hasOpt ? optsOrCb : undefined);
          const cb = (hasOpt ? maybeCb : optsOrCb) as (
            err: NodeJS.ErrnoException | null,
            addr: unknown,
            fam?: number,
          ) => void;
          process.nextTick(() => {
            if (parsed.all) cb(null, [{ address: '127.0.0.1', family: 4 }]);
            else cb(null, '127.0.0.1', 4);
          });
        }) as net.LookupFunction,
      };
      const callArgs = connectCb ? [safeLoopbackOpts, connectCb] : [safeLoopbackOpts];
      return Reflect.apply(origSocketConnect, this, callArgs) as net.Socket;
    }

    // 2) Docker 내장 DNS (127.0.0.11:53)
    if (targetHost === DOCKER_EMBEDDED_DNS_IP && port === DOCKER_EMBEDDED_DNS_PORT) {
      const safeDnsTcpOpts: net.TcpSocketConnectOpts = {
        ...(baseOpts as unknown as net.TcpSocketConnectOpts),
        host: DOCKER_EMBEDDED_DNS_IP,
        port: DOCKER_EMBEDDED_DNS_PORT,
        family: 4,
        lookup: ((_h, optsOrCb, maybeCb) => {
          const hasOpt = typeof optsOrCb !== 'function';
          const parsed = parseLookupOptions(hasOpt ? optsOrCb : undefined);
          const cb = (hasOpt ? maybeCb : optsOrCb) as (
            err: NodeJS.ErrnoException | null,
            addr: unknown,
            fam?: number,
          ) => void;
          process.nextTick(() => {
            if (parsed.all) cb(null, [{ address: DOCKER_EMBEDDED_DNS_IP, family: 4 }]);
            else cb(null, DOCKER_EMBEDDED_DNS_IP, 4);
          });
        }) as net.LookupFunction,
      };
      const callArgs = connectCb ? [safeDnsTcpOpts, connectCb] : [safeDnsTcpOpts];
      return Reflect.apply(origSocketConnect, this, callArgs) as net.Socket;
    }

    // 3) 직접 IP 리터럴 연결 시도: 공인 라우팅 가능 + 사전 검증된 DNS 결과(hostname, port) 일치 필수!
    if (net.isIP(targetHost) !== 0) {
      if (!isGloballyRoutablePublicIp(targetHost)) {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          `비공인/사설/루프백/링크로컬/매핑 IP(${targetHost}:${port}) 소켓 연결이 차단되었습니다.`,
        );
      }
      const pinnedHostname = findAuthorizedHostnameForResolvedIpAndPort(targetHost, port);
      if (!pinnedHostname) {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          `허용 도메인 DNS 해석 결과와 일치하지 않는 직접 IP(${targetHost}:${port}) 연결이 차단되었습니다.`,
        );
      }
      if (
        typeof baseOpts.servername === 'string' &&
        baseOpts.servername.trim().length > 0 &&
        stripIpv6Brackets(baseOpts.servername).toLowerCase() !== pinnedHostname
      ) {
        throw createError(
          'LIVE_PAPER_PROXY_FORBIDDEN',
          `소켓 servername(${baseOpts.servername})이 DNS 핀닝 도메인(${pinnedHostname})과 일치하지 않습니다.`,
        );
      }
      consumeProtocolConnectPermitOrThrow(this, pinnedHostname, port);
      authorizedSockets.set(this, { hostname: pinnedHostname, port });

      let finalHost = targetHost;
      let finalPort = port;
      if (options.kernelConnectRewriteForTest) {
        const rw = options.kernelConnectRewriteForTest({
          hostname: pinnedHostname,
          resolvedIp: targetHost,
          port,
        });
        if (rw) {
          finalHost = rw.host;
          finalPort = rw.port;
        }
      }

      const safeIpOpts: net.TcpSocketConnectOpts = {
        ...(baseOpts as unknown as net.TcpSocketConnectOpts),
        host: finalHost,
        port: finalPort,
        lookup: ((_h, optsOrCb, maybeCb) => {
          const hasOpt = typeof optsOrCb !== 'function';
          const parsed = parseLookupOptions(hasOpt ? optsOrCb : undefined);
          const cb = (hasOpt ? maybeCb : optsOrCb) as (
            err: NodeJS.ErrnoException | null,
            addr: unknown,
            fam?: number,
          ) => void;
          const fam = net.isIP(finalHost) || 4;
          process.nextTick(() => {
            if (parsed.all) cb(null, [{ address: finalHost, family: fam }]);
            else cb(null, finalHost, fam);
          });
        }) as net.LookupFunction,
      };
      const callArgs = connectCb ? [safeIpOpts, connectCb] : [safeIpOpts];
      return Reflect.apply(origSocketConnect, this, callArgs) as net.Socket;
    }

    // 4) 도메인 호스트명 연결: 허용목록 (hostname, port) 검증 + 사용자 정의 lookup 우회 무시(검증된 lookup 강제)
    const allowedPorts = allowedExternalTcpPortsByHost.get(targetHost);
    if (!allowedPorts || !allowedPorts.has(port)) {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        `허용목록에 없는 TCP 연결 튜플(${targetHost}:${port})이 차단되었습니다.`,
      );
    }
    if (
      typeof baseOpts.servername === 'string' &&
      baseOpts.servername.trim().length > 0 &&
      stripIpv6Brackets(baseOpts.servername).toLowerCase() !== targetHost
    ) {
      throw createError(
        'LIVE_PAPER_PROXY_FORBIDDEN',
        `소켓 servername(${baseOpts.servername})이 대상 도메인(${targetHost})과 일치하지 않습니다.`,
      );
    }

    consumeProtocolConnectPermitOrThrow(this, targetHost, port);
    authorizedSockets.set(this, { hostname: targetHost, port });

    // 테스트 전용 오프라인 커널 리다이렉트가 설정된 경우, 공인 DNS 검증을 먼저 수행한 뒤 최종 포트/주소를 매핑한다.
    if (options.kernelConnectRewriteForTest !== undefined) {
      executeVerifiedDnsLookup(
        targetHost,
        { family: typeof baseOpts.family === 'number' ? baseOpts.family : 0, all: false },
        false,
        (err, finalAddr, finalFam) => {
          if (err) {
            this.destroy(err);
            return;
          }
          const verifiedFirst = [...(verifiedDnsIpByHost.get(targetHost)?.keys() ?? [])][0];
          const rw =
            verifiedFirst !== undefined
              ? options.kernelConnectRewriteForTest?.({
                  hostname: targetHost,
                  resolvedIp: verifiedFirst,
                  port,
                })
              : undefined;
          const connectHost = rw ? rw.host : (finalAddr as string);
          const connectPort = rw ? rw.port : port;
          const connectFam = net.isIP(connectHost) || finalFam || 4;
          const deferredOpts: net.TcpSocketConnectOpts = {
            ...(baseOpts as unknown as net.TcpSocketConnectOpts),
            host: connectHost,
            port: connectPort,
            lookup: ((_h, optsOrCb, maybeCb) => {
              const hasOpt = typeof optsOrCb !== 'function';
              const parsed = parseLookupOptions(hasOpt ? optsOrCb : undefined);
              const cb = (hasOpt ? maybeCb : optsOrCb) as (
                e: NodeJS.ErrnoException | null,
                a: unknown,
                f?: number,
              ) => void;
              process.nextTick(() => {
                if (parsed.all) cb(null, [{ address: connectHost, family: connectFam }]);
                else cb(null, connectHost, connectFam);
              });
            }) as net.LookupFunction,
          };
          const callArgs = connectCb ? [deferredOpts, connectCb] : [deferredOpts];
          Reflect.apply(origSocketConnect, this, callArgs);
        },
      );
      return this;
    }

    const pinnedLookup: net.LookupFunction = ((_ignoredHost, optsOrCb, maybeCb) => {
      const hasOpt = typeof optsOrCb !== 'function';
      const rawOpt = hasOpt ? optsOrCb : undefined;
      const cb = (hasOpt ? maybeCb : optsOrCb) as (
        err: Error | null,
        address?: unknown,
        family?: number,
      ) => void;
      try {
        executeVerifiedDnsLookup(targetHost, rawOpt, false, cb);
      } catch (syncErr) {
        process.nextTick(() => cb(syncErr as Error));
      }
    }) as net.LookupFunction;

    const safeDomainOpts: net.TcpSocketConnectOpts = {
      ...(baseOpts as unknown as net.TcpSocketConnectOpts),
      host: targetHost,
      port,
      lookup: pinnedLookup,
    };
    const callArgs = connectCb ? [safeDomainOpts, connectCb] : [safeDomainOpts];
    return Reflect.apply(origSocketConnect, this, callArgs) as net.Socket;
  } as typeof net.Socket.prototype.connect;

  const guardedServerListen = function (this: net.Server, ...args: unknown[]) {
    const requestsInaddrAny =
      args.some((a) => a === '0.0.0.0') ||
      (args[0] !== null &&
        typeof args[0] === 'object' &&
        (args[0] as { host?: unknown }).host === '0.0.0.0');
    if (!requestsInaddrAny) {
      return Reflect.apply(origServerListen, this, args) as net.Server;
    }
    inServerListenInaddrAnyDepth += 1;
    try {
      return Reflect.apply(origServerListen, this, args) as net.Server;
    } finally {
      inServerListenInaddrAnyDepth -= 1;
    }
  } as typeof net.Server.prototype.listen;

  // UDP: Docker 내장 DNS (127.0.0.11:53) 단독 허용
  const assertDockerEmbeddedDnsUdpTarget = (rawPort: unknown, rawAddr: unknown): void => {
    const port = Number(rawPort);
    const addr = typeof rawAddr === 'string' ? stripIpv6Brackets(rawAddr).trim() : '';
    if (port !== DOCKER_EMBEDDED_DNS_PORT || addr !== DOCKER_EMBEDDED_DNS_IP) {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        `live_paper 컨테이너에서는 Docker 내장 DNS(127.0.0.11:53) 외 UDP 송신(${addr || 'unspecified'}:${String(rawPort)})이 봉쇄되어 있습니다.`,
      );
    }
  };

  const assertConnectedDgramIsDockerDns = (sock: dgram.Socket): void => {
    let remote: AddressInfo;
    try {
      remote = sock.remoteAddress();
    } catch {
      throw createError(
        'LIVE_PAPER_OUTBOUND_FORBIDDEN',
        '대상 주소가 지정되지 않은 비연결 UDP 송신이 봉쇄되어 있습니다.',
      );
    }
    assertDockerEmbeddedDnsUdpTarget(remote.port, remote.address);
  };

  const guardedDgramCreateSocket = ((typeOrOptions: unknown, callback?: unknown) => {
    let safeOptions: dgram.SocketOptions;
    const dnsOnlyLookup: dgram.SocketOptions['lookup'] = ((hostname, _opts, cb) => {
      if (stripIpv6Brackets(hostname).trim() !== DOCKER_EMBEDDED_DNS_IP) {
        process.nextTick(() =>
          cb(
            createError(
              'LIVE_PAPER_OUTBOUND_FORBIDDEN',
              'Docker 내장 DNS(127.0.0.11) 외 UDP 호스트 조회가 봉쇄되어 있습니다.',
            ) as NodeJS.ErrnoException,
            '',
            4,
          ),
        );
        return;
      }
      process.nextTick(() => cb(null, DOCKER_EMBEDDED_DNS_IP, 4));
    }) as dgram.SocketOptions['lookup'];

    if (typeof typeOrOptions === 'string') {
      if (typeOrOptions !== 'udp4') {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          'live_paper 컨테이너에서는 udp4(127.0.0.11:53) 외 UDP 소켓 생성이 봉쇄되어 있습니다.',
        );
      }
      safeOptions = { type: 'udp4', lookup: dnsOnlyLookup };
    } else if (typeOrOptions && typeof typeOrOptions === 'object') {
      const rawOpt = typeOrOptions as Record<string, unknown>;
      if (rawOpt.type !== 'udp4') {
        throw createError(
          'LIVE_PAPER_OUTBOUND_FORBIDDEN',
          'live_paper 컨테이너에서는 udp4(127.0.0.11:53) 외 UDP 소켓 생성이 봉쇄되어 있습니다.',
        );
      }
      safeOptions = { ...(rawOpt as unknown as dgram.SocketOptions), lookup: dnsOnlyLookup };
    } else {
      throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', '유효하지 않은 dgram.createSocket 인자입니다.');
    }
    const callArgs = typeof callback === 'function' ? [safeOptions, callback] : [safeOptions];
    return Reflect.apply(origDgramCreateSocket, dgram, callArgs) as dgram.Socket;
  }) as typeof dgram.createSocket;

  const guardedDgramConnect = function (
    this: dgram.Socket,
    port: number,
    addressOrCb?: unknown,
    maybeCb?: unknown,
  ) {
    assertDockerEmbeddedDnsUdpTarget(
      port,
      typeof addressOrCb === 'function' ? undefined : addressOrCb,
    );
    const callArgs: unknown[] = [port];
    if (addressOrCb !== undefined) callArgs.push(addressOrCb);
    if (maybeCb !== undefined) callArgs.push(maybeCb);
    return Reflect.apply(origDgramConnect, this, callArgs);
  } as typeof dgram.Socket.prototype.connect;

  const guardedDgramSend = function (this: dgram.Socket, ...args: unknown[]) {
    const hasCb = args.length > 0 && typeof args[args.length - 1] === 'function';
    const nonCb = hasCb ? args.slice(0, -1) : args;
    if (nonCb.length === 1) {
      assertConnectedDgramIsDockerDns(this);
    } else if (nonCb.length === 3) {
      if (typeof nonCb[2] === 'string') {
        assertDockerEmbeddedDnsUdpTarget(nonCb[1], nonCb[2]);
      } else if (typeof nonCb[1] === 'number' && typeof nonCb[2] === 'number') {
        assertConnectedDgramIsDockerDns(this);
      } else {
        throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', '비허용 UDP send 호출이 차단되었습니다.');
      }
    } else if (nonCb.length === 5) {
      assertDockerEmbeddedDnsUdpTarget(nonCb[3], nonCb[4]);
    } else {
      throw createError('LIVE_PAPER_OUTBOUND_FORBIDDEN', '대상 미지정 UDP send 호출이 차단되었습니다.');
    }
    return Reflect.apply(origDgramSend, this, args);
  } as typeof dgram.Socket.prototype.send;

  const guardedDgramAddMembership = function () {
    throw createError(
      'LIVE_PAPER_OUTBOUND_FORBIDDEN',
      'live_paper 컨테이너에서는 UDP 멀티캐스트 가입이 봉쇄되어 있습니다.',
    );
  } as typeof dgram.Socket.prototype.addMembership;

  const guardedDgramAddSourceSpecificMembership = function () {
    throw createError(
      'LIVE_PAPER_OUTBOUND_FORBIDDEN',
      'live_paper 컨테이너에서는 UDP 소스 멀티캐스트 가입이 봉쇄되어 있습니다.',
    );
  } as typeof dgram.Socket.prototype.addSourceSpecificMembership;

  // 자식 프로세스 실행 전면 차단 (morning-analysis 외부 CLI 등 비인가 바이너리 실행 및 /proc/child/environ 유출 원천 차단)
  const throwChildProcessForbidden = (apiName: string): never => {
    throw createError(
      'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN',
      `live_paper 컨테이너 런타임에서는 외부 자식 프로세스 실행(${apiName})이 비활성화되어 있습니다.`,
    );
  };

  interface PinnedRegularFileIdentity {
    readonly canonicalPath: string;
    readonly canonicalUrlHref: string;
    readonly dev: bigint;
    readonly ino: bigint;
  }

  /**
   * 루트(`/`)부터 대상 파일까지의 전 경로 체인에 심볼릭 링크가 0건이고 일반 파일임을 검증한다.
   */
  const inspectRegularFileNoSymlink = (targetPath: string): PinnedRegularFileIdentity | null => {
    try {
      const abs = path.resolve(targetPath);
      const parsed = path.parse(abs);
      const rel = abs.slice(parsed.root.length);
      const segments = rel.split(path.sep).filter((s) => s.length > 0);

      let cur = parsed.root;
      const rootStat = lstatSync(cur, { bigint: true, throwIfNoEntry: false });
      if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return null;
      }

      for (let i = 0; i < segments.length; i += 1) {
        cur = path.join(cur, segments[i]!);
        const st = lstatSync(cur, { bigint: true, throwIfNoEntry: false });
        if (!st || st.isSymbolicLink()) {
          return null;
        }
        const isLeaf = i === segments.length - 1;
        if (isLeaf) {
          if (!st.isFile()) return null;
          if (realpathSync(abs) !== abs) return null;
          return {
            canonicalPath: abs,
            canonicalUrlHref: pathToFileURL(abs).href,
            dev: st.dev,
            ino: st.ino,
          };
        }
        if (!st.isDirectory()) {
          return null;
        }
      }
      return null;
    } catch {
      return null;
    }
  };

  const guardModulePath = fileURLToPath(import.meta.url);
  const guardScriptsDir = path.dirname(guardModulePath);
  const pinnedResearchDir = path.resolve(guardScriptsDir, '..', 'server', 'research');
  const pinnedPreloadIdentity =
    inspectRegularFileNoSymlink(path.resolve(guardScriptsDir, 'live-paper-worker-lockdown.js')) ??
    inspectRegularFileNoSymlink(path.resolve(guardScriptsDir, 'live-paper-worker-lockdown.ts'));

  const pinnedAllowedWorkersByPath = new Map<string, PinnedRegularFileIdentity>();
  for (const baseName of ['research-worker', 'compute-worker'] as const) {
    for (const ext of ['.js', '.ts'] as const) {
      const candidate = inspectRegularFileNoSymlink(path.join(pinnedResearchDir, `${baseName}${ext}`));
      if (candidate) {
        pinnedAllowedWorkersByPath.set(candidate.canonicalPath, candidate);
      }
    }
  }

  const isStrictPlainObject = (val: unknown): val is Record<string, unknown> => {
    if (typeof val !== 'object' || val === null || Array.isArray(val)) {
      return false;
    }
    const proto = Object.getPrototypeOf(val);
    return proto === Object.prototype || proto === null;
  };

  const ALLOWED_WORKER_OPTION_KEYS = new Set([
    'env',
    'execArgv',
    'resourceLimits',
    'workerData',
    'name',
    'eval',
    'stdin',
  ]);
  const SAFE_WORKER_NODE_ENV_RE = /^[A-Za-z0-9._-]{1,32}$/;
  const MAX_WORKER_OLD_GEN_MB = 512;
  const MIN_WORKER_OLD_GEN_MB = 16;
  const MAX_WORKER_YOUNG_GEN_MB = 64;
  const MIN_WORKER_YOUNG_GEN_MB = 8;

  const guardedCpSpawn = (() =>
    throwChildProcessForbidden('child_process.spawn')) as unknown as typeof childProcess.spawn;
  const guardedCpExec = (() =>
    throwChildProcessForbidden('child_process.exec')) as unknown as typeof childProcess.exec;
  const guardedCpExecFile = (() =>
    throwChildProcessForbidden('child_process.execFile')) as unknown as typeof childProcess.execFile;
  const guardedCpFork = (() =>
    throwChildProcessForbidden('child_process.fork')) as unknown as typeof childProcess.fork;
  const guardedCpSpawnSync = (() =>
    throwChildProcessForbidden(
      'child_process.spawnSync',
    )) as unknown as typeof childProcess.spawnSync;
  const guardedCpExecSync = (() =>
    throwChildProcessForbidden('child_process.execSync')) as unknown as typeof childProcess.execSync;
  const guardedCpExecFileSync = (() =>
    throwChildProcessForbidden(
      'child_process.execFileSync',
    )) as unknown as typeof childProcess.execFileSync;
  const guardedCpProtoSpawn = (..._args: unknown[]): never =>
    throwChildProcessForbidden('ChildProcess.prototype.spawn');
  const guardedCpClass = function (this: unknown) {
    return throwChildProcessForbidden('child_process.ChildProcess');
  } as unknown as typeof childProcess.ChildProcess;
  (
    guardedCpClass.prototype as unknown as { spawn?: (...args: unknown[]) => unknown }
  ).spawn = guardedCpProtoSpawn;
  Object.defineProperty(guardedCpClass.prototype, 'constructor', {
    value: guardedCpClass,
    writable: false,
    enumerable: false,
    configurable: true,
  });
  const guardedCpForkChild = () => throwChildProcessForbidden('child_process._forkChild');
  const guardedClusterFork = (() =>
    throwChildProcessForbidden('cluster.fork')) as unknown as typeof cluster.fork;
  const guardedClusterSetupPrimary = (() =>
    throwChildProcessForbidden('cluster.setupPrimary')) as unknown as typeof cluster.setupPrimary;
  const guardedClusterSetupMaster = (() =>
    throwChildProcessForbidden('cluster.setupMaster')) as unknown as typeof cluster.setupMaster;
  const guardedClusterWorkerClass = function (this: unknown) {
    return throwChildProcessForbidden('cluster.Worker');
  } as unknown as new (...args: unknown[]) => unknown;
  Object.defineProperty(guardedClusterWorkerClass.prototype, 'constructor', {
    value: guardedClusterWorkerClass,
    writable: false,
    enumerable: false,
    configurable: true,
  });

  const guardedBroadcastChannelClass = function (this: unknown) {
    return throwChildProcessForbidden('worker_threads.BroadcastChannel');
  } as unknown as typeof workerThreads.BroadcastChannel;
  Object.defineProperty(guardedBroadcastChannelClass.prototype, 'constructor', {
    value: guardedBroadcastChannelClass,
    writable: false,
    enumerable: false,
    configurable: true,
  });
  const guardedBroadcastChannelPostMessage = (() =>
    throwChildProcessForbidden(
      'worker_threads.BroadcastChannel.prototype.postMessage',
    )) as unknown as typeof workerThreads.BroadcastChannel.prototype.postMessage;
  const guardedSetEnvironmentData = (() =>
    throwChildProcessForbidden(
      'worker_threads.setEnvironmentData',
    )) as unknown as typeof workerThreads.setEnvironmentData;
  const guardedGetEnvironmentData = (() =>
    throwChildProcessForbidden(
      'worker_threads.getEnvironmentData',
    )) as unknown as typeof workerThreads.getEnvironmentData;
  const guardedPostMessageToThread = async () =>
    throwChildProcessForbidden('worker_threads.postMessageToThread');

  const guardedInspectorOpen = (() =>
    throwChildProcessForbidden('inspector.open')) as unknown as typeof inspector.open;
  const guardedInspectorWaitForDebugger = (() =>
    throwChildProcessForbidden(
      'inspector.waitForDebugger',
    )) as unknown as typeof inspector.waitForDebugger;
  const guardedInspectorSessionClass = function (this: unknown) {
    return throwChildProcessForbidden('inspector.Session');
  } as unknown as typeof inspector.Session;
  Object.defineProperty(guardedInspectorSessionClass.prototype, 'constructor', {
    value: guardedInspectorSessionClass,
    writable: false,
    enumerable: false,
    configurable: true,
  });
  const guardedInspectorSessionConnect = (() =>
    throwChildProcessForbidden(
      'inspector.Session.prototype.connect',
    )) as unknown as typeof inspector.Session.prototype.connect;
  const guardedInspectorSessionConnectMain = (() =>
    throwChildProcessForbidden(
      'inspector.Session.prototype.connectToMainThread',
    )) as unknown as typeof inspector.Session.prototype.connectToMainThread;
  const guardedInspectorSessionPost = (() =>
    throwChildProcessForbidden(
      'inspector.Session.prototype.post',
    )) as unknown as typeof inspector.Session.prototype.post;

  const guardedInspectorPromisesOpen = (() =>
    throwChildProcessForbidden(
      'inspector/promises.open',
    )) as unknown as typeof inspectorPromises.open;
  const guardedInspectorPromisesWaitForDebugger = (() =>
    throwChildProcessForbidden(
      'inspector/promises.waitForDebugger',
    )) as unknown as typeof inspectorPromises.waitForDebugger;
  const guardedInspectorPromisesSessionClass = function (this: unknown) {
    return throwChildProcessForbidden('inspector/promises.Session');
  } as unknown as typeof inspectorPromises.Session;
  Object.defineProperty(guardedInspectorPromisesSessionClass.prototype, 'constructor', {
    value: guardedInspectorPromisesSessionClass,
    writable: false,
    enumerable: false,
    configurable: true,
  });
  const guardedInspectorPromisesSessionConnect = (() =>
    throwChildProcessForbidden(
      'inspector/promises.Session.prototype.connect',
    )) as unknown as typeof inspectorPromises.Session.prototype.connect;
  const guardedInspectorPromisesSessionConnectMain = (() =>
    throwChildProcessForbidden(
      'inspector/promises.Session.prototype.connectToMainThread',
    )) as unknown as typeof inspectorPromises.Session.prototype.connectToMainThread;
  const guardedInspectorPromisesSessionPost = (async () =>
    throwChildProcessForbidden(
      'inspector/promises.Session.prototype.post',
    )) as unknown as typeof inspectorPromises.Session.prototype.post;

  const guardedProcessBinding = () => throwChildProcessForbidden('process.binding');
  const guardedProcessLinkedBinding = () => throwChildProcessForbidden('process._linkedBinding');
  const guardedProcessDlopen = (() =>
    throwChildProcessForbidden('process.dlopen')) as unknown as typeof process.dlopen;

  const readOwnOnce = (obj: Record<string, unknown>, key: string): unknown =>
    Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;

  const guardedWorkerPrototype = Object.create(EventEmitter.prototype) as object;

  /**
   * `worker_threads.Worker` Caller Gate:
   * - 임의 `eval: true`, 문자열 코드/경로, 비허용 파일, 심볼릭 링크, `SHARE_ENV`/부모 `process.env` 상속,
   *   `NODE_ENV` 외 환경변수, 비허용 `execArgv`, 메모리 상한 초과는 모두 `LIVE_PAPER_CHILD_PROCESS_FORBIDDEN`으로 거부한다.
   * - 오직 고정된 2종 오프라인 연구 워커(`server/research/research-worker.{ts,js}`, `compute-worker.{ts,js}`)만
   *   `env: { NODE_ENV }` 강제 격리 + `live-paper-worker-lockdown` 오프라인 프리로드 강제 주입 상태로 허용하며,
   *   원본 `origWorkerThreadClass` 생성자와 프로토타입이 호출자에게 절대 노출되지 않도록 불투명 파사드만 반환한다.
   */
  const guardedWorkerThreadClass = function GuardedWorker(
    this: unknown,
    filename: unknown,
    rawOptions?: unknown,
  ) {
    if ((new.target as unknown) !== (GuardedWorker as unknown) || !pinnedPreloadIdentity) {
      return throwChildProcessForbidden('worker_threads.Worker');
    }

    if (
      !(filename instanceof URL) ||
      filename.protocol !== 'file:' ||
      filename.username !== '' ||
      filename.password !== '' ||
      filename.search !== '' ||
      filename.hash !== ''
    ) {
      return throwChildProcessForbidden('worker_threads.Worker');
    }

    let resolvedCandidatePath: string;
    try {
      resolvedCandidatePath = path.resolve(fileURLToPath(filename));
    } catch {
      return throwChildProcessForbidden('worker_threads.Worker');
    }

    const pinnedWorker = pinnedAllowedWorkersByPath.get(resolvedCandidatePath);
    if (!pinnedWorker) {
      return throwChildProcessForbidden('worker_threads.Worker');
    }

    // 스폰 직전 워커 스크립트 및 오프라인 프리로드 파일의 비-심볼릭 일반 파일·(dev, ino) 불변성 재검증(TOCTOU 차단)
    const verifiedWorkerNow = inspectRegularFileNoSymlink(pinnedWorker.canonicalPath);
    const verifiedPreloadNow = inspectRegularFileNoSymlink(pinnedPreloadIdentity.canonicalPath);
    if (
      !verifiedWorkerNow ||
      verifiedWorkerNow.dev !== pinnedWorker.dev ||
      verifiedWorkerNow.ino !== pinnedWorker.ino ||
      !verifiedPreloadNow ||
      verifiedPreloadNow.dev !== pinnedPreloadIdentity.dev ||
      verifiedPreloadNow.ino !== pinnedPreloadIdentity.ino
    ) {
      return throwChildProcessForbidden('worker_threads.Worker');
    }

    // options 미전달 시 Node 기본 동작(부모 process.env 상속)이 발동하므로 명시적 순수 객체가 없으면 즉시 거부
    if (
      !isStrictPlainObject(rawOptions) ||
      Object.getOwnPropertySymbols(rawOptions).length > 0
    ) {
      return throwChildProcessForbidden('worker_threads.Worker');
    }

    const optionKeys = Object.getOwnPropertyNames(rawOptions);
    for (const key of optionKeys) {
      if (!ALLOWED_WORKER_OPTION_KEYS.has(key)) {
        return throwChildProcessForbidden('worker_threads.Worker');
      }
    }

    // Getter TOCTOU 방어를 위해 각 필드를 정확히 1회만 로컬 상수로 스냅샷한 뒤 새 불변 옵션 객체를 조립한다.
    const snapEval = readOwnOnce(rawOptions, 'eval');
    const snapStdin = readOwnOnce(rawOptions, 'stdin');
    const snapEnv = readOwnOnce(rawOptions, 'env');
    const snapExecArgv = readOwnOnce(rawOptions, 'execArgv');
    const snapLimits = readOwnOnce(rawOptions, 'resourceLimits');
    const snapWorkerData = readOwnOnce(rawOptions, 'workerData');
    const snapName = readOwnOnce(rawOptions, 'name');

    if (snapEval !== undefined && snapEval !== false) {
      return throwChildProcessForbidden('worker_threads.Worker');
    }
    if (snapStdin !== undefined && snapStdin !== false) {
      return throwChildProcessForbidden('worker_threads.Worker');
    }
    if (snapName !== undefined && (typeof snapName !== 'string' || snapName.length > 120)) {
      return throwChildProcessForbidden('worker_threads.Worker');
    }

    // env 검증: SHARE_ENV, 비순수 프로토타입 체인 및 undefined 거부, 오직 NODE_ENV 단일 안전 키만 1회 스냅샷 검증
    if (
      snapEnv === (workerThreads.SHARE_ENV as unknown) ||
      !isStrictPlainObject(snapEnv) ||
      Object.getOwnPropertySymbols(snapEnv).length > 0
    ) {
      return throwChildProcessForbidden('worker_threads.Worker');
    }
    const envKeys = Object.getOwnPropertyNames(snapEnv);
    for (const k of envKeys) {
      if (k !== 'NODE_ENV') {
        return throwChildProcessForbidden('worker_threads.Worker');
      }
    }
    const rawNodeEnv = readOwnOnce(snapEnv, 'NODE_ENV');
    let safeNodeEnv = 'production';
    if (rawNodeEnv !== undefined) {
      if (typeof rawNodeEnv !== 'string') {
        return throwChildProcessForbidden('worker_threads.Worker');
      }
      const trimmedNodeEnv = rawNodeEnv.trim();
      if (!SAFE_WORKER_NODE_ENV_RE.test(trimmedNodeEnv)) {
        return throwChildProcessForbidden('worker_threads.Worker');
      }
      safeNodeEnv = trimmedNodeEnv;
    }

    // execArgv 검증: 각 원소를 인덱스 기준 정확히 1회만 읽어 '--no-warnings'만 허용
    if (snapExecArgv !== undefined) {
      if (!Array.isArray(snapExecArgv)) {
        return throwChildProcessForbidden('worker_threads.Worker');
      }
      const argLen = snapExecArgv.length;
      for (let i = 0; i < argLen; i += 1) {
        const argItem = snapExecArgv[i];
        if (typeof argItem !== 'string' || argItem !== '--no-warnings') {
          return throwChildProcessForbidden('worker_threads.Worker');
        }
      }
    }

    // resourceLimits 검증: 각 속성을 정확히 1회만 원시 상수로 읽고 512MB / 64MB 상한을 강제
    let safeOldGenMb = MAX_WORKER_OLD_GEN_MB;
    let safeYoungGenMb = MAX_WORKER_YOUNG_GEN_MB;
    if (snapLimits !== undefined) {
      if (
        !isStrictPlainObject(snapLimits) ||
        Object.getOwnPropertySymbols(snapLimits).length > 0
      ) {
        return throwChildProcessForbidden('worker_threads.Worker');
      }
      for (const limitKey of Object.getOwnPropertyNames(snapLimits)) {
        if (limitKey !== 'maxOldGenerationSizeMb' && limitKey !== 'maxYoungGenerationSizeMb') {
          return throwChildProcessForbidden('worker_threads.Worker');
        }
      }
      const rawOldMb = readOwnOnce(snapLimits, 'maxOldGenerationSizeMb');
      if (rawOldMb !== undefined) {
        if (
          typeof rawOldMb !== 'number' ||
          !Number.isInteger(rawOldMb) ||
          rawOldMb < MIN_WORKER_OLD_GEN_MB ||
          rawOldMb > MAX_WORKER_OLD_GEN_MB
        ) {
          return throwChildProcessForbidden('worker_threads.Worker');
        }
        safeOldGenMb = Math.min(MAX_WORKER_OLD_GEN_MB, Math.max(MIN_WORKER_OLD_GEN_MB, rawOldMb));
      }
      const rawYoungMb = readOwnOnce(snapLimits, 'maxYoungGenerationSizeMb');
      if (rawYoungMb !== undefined) {
        if (
          typeof rawYoungMb !== 'number' ||
          !Number.isInteger(rawYoungMb) ||
          rawYoungMb < MIN_WORKER_YOUNG_GEN_MB ||
          rawYoungMb > MAX_WORKER_YOUNG_GEN_MB
        ) {
          return throwChildProcessForbidden('worker_threads.Worker');
        }
        safeYoungGenMb = Math.min(
          MAX_WORKER_YOUNG_GEN_MB,
          Math.max(MIN_WORKER_YOUNG_GEN_MB, rawYoungMb),
        );
      }
    }

    const frozenResourceLimits = Object.freeze({
      maxOldGenerationSizeMb: safeOldGenMb,
      maxYoungGenerationSizeMb: safeYoungGenMb,
    });
    const sanitizedOptions: WorkerOptions = Object.freeze({
      env: Object.freeze({ NODE_ENV: safeNodeEnv }),
      execArgv: [
        '--no-warnings',
        '--import',
        pinnedPreloadIdentity.canonicalUrlHref,
      ],
      resourceLimits: frozenResourceLimits,
      workerData: snapWorkerData,
      ...(typeof snapName === 'string' ? { name: snapName } : {}),
    });

    const rawWorker = Reflect.construct(
      origWorkerThreadClass,
      [new URL(pinnedWorker.canonicalUrlHref), sanitizedOptions],
      origWorkerThreadClass,
    ) as InstanceType<typeof origWorkerThreadClass>;

    // 원본 rawWorker 및 origWorkerThreadClass.prototype 노출을 차단하는 불투명 파사드 생성
    // [R2-B1] 모든 EventEmitter 콜백의 this를 facade로 고정해 비화살표 리스너를 통한 rawWorker 탈출을 원천 차단한다.
    const facade = Object.create(guardedWorkerPrototype) as Record<string, unknown>;
    type AnyListener = (...cbArgs: unknown[]) => unknown;
    interface WrappedListenerEntry {
      readonly original: AnyListener;
      readonly wrapped: AnyListener;
      readonly once: boolean;
    }
    const listenerBuckets = new Map<string | symbol, WrappedListenerEntry[]>();

    const assertListenerFn = (fn: unknown): AnyListener => {
      if (typeof fn !== 'function') {
        throw new TypeError('The "listener" argument must be of type function');
      }
      return fn as AnyListener;
    };

    const removeEntryRef = (eventName: string | symbol, target: WrappedListenerEntry): void => {
      const bucket = listenerBuckets.get(eventName);
      if (!bucket) return;
      const idx = bucket.indexOf(target);
      if (idx !== -1) {
        bucket.splice(idx, 1);
      }
      if (bucket.length === 0) {
        listenerBuckets.delete(eventName);
      }
    };

    const registerWrappedListener = (
      eventName: string | symbol,
      rawListener: unknown,
      opts: { once: boolean; prepend: boolean },
    ) => {
      const original = assertListenerFn(rawListener);
      let entry!: WrappedListenerEntry;
      const wrapped: AnyListener = opts.once
        ? (...cbArgs: unknown[]) => {
            removeEntryRef(eventName, entry);
            return Reflect.apply(original, facade, cbArgs);
          }
        : (...cbArgs: unknown[]) => Reflect.apply(original, facade, cbArgs);
      entry = { original, wrapped, once: opts.once };

      let bucket = listenerBuckets.get(eventName);
      if (!bucket) {
        bucket = [];
        listenerBuckets.set(eventName, bucket);
      }
      if (opts.prepend) {
        bucket.unshift(entry);
      } else {
        bucket.push(entry);
      }

      if (opts.once) {
        if (opts.prepend) {
          rawWorker.prependOnceListener(eventName, wrapped);
        } else {
          rawWorker.once(eventName, wrapped);
        }
      } else if (opts.prepend) {
        rawWorker.prependListener(eventName, wrapped);
      } else {
        rawWorker.on(eventName, wrapped);
      }
      return facade;
    };

    const unregisterWrappedListener = (eventName: string | symbol, rawListener: unknown) => {
      const targetFn = assertListenerFn(rawListener);
      const bucket = listenerBuckets.get(eventName);
      if (!bucket || bucket.length === 0) {
        return facade;
      }
      for (let i = bucket.length - 1; i >= 0; i -= 1) {
        const entry = bucket[i]!;
        if (entry.original === targetFn || entry.wrapped === targetFn) {
          bucket.splice(i, 1);
          if (bucket.length === 0) {
            listenerBuckets.delete(eventName);
          }
          rawWorker.removeListener(eventName, entry.wrapped);
          break;
        }
      }
      return facade;
    };

    Object.defineProperties(facade, {
      on: {
        value: (eventName: string | symbol, listener: unknown) =>
          registerWrappedListener(eventName, listener, { once: false, prepend: false }),
        enumerable: false,
      },
      addListener: {
        value: (eventName: string | symbol, listener: unknown) =>
          registerWrappedListener(eventName, listener, { once: false, prepend: false }),
        enumerable: false,
      },
      prependListener: {
        value: (eventName: string | symbol, listener: unknown) =>
          registerWrappedListener(eventName, listener, { once: false, prepend: true }),
        enumerable: false,
      },
      once: {
        value: (eventName: string | symbol, listener: unknown) =>
          registerWrappedListener(eventName, listener, { once: true, prepend: false }),
        enumerable: false,
      },
      prependOnceListener: {
        value: (eventName: string | symbol, listener: unknown) =>
          registerWrappedListener(eventName, listener, { once: true, prepend: true }),
        enumerable: false,
      },
      off: { value: unregisterWrappedListener, enumerable: false },
      removeListener: { value: unregisterWrappedListener, enumerable: false },
      removeAllListeners: {
        value: (eventName?: string | symbol) => {
          if (eventName === undefined) {
            listenerBuckets.clear();
            rawWorker.removeAllListeners();
          } else {
            listenerBuckets.delete(eventName);
            rawWorker.removeAllListeners(eventName);
          }
          return facade;
        },
        enumerable: false,
      },
      listeners: {
        value: (eventName: string | symbol) =>
          (listenerBuckets.get(eventName) ?? []).map((e) => e.original),
        enumerable: false,
      },
      rawListeners: {
        value: (eventName: string | symbol) =>
          (listenerBuckets.get(eventName) ?? []).map((e) => e.wrapped),
        enumerable: false,
      },
      listenerCount: {
        value: (eventName: string | symbol, listener?: unknown) => {
          const bucket = listenerBuckets.get(eventName);
          if (!bucket) return 0;
          if (typeof listener === 'function') {
            return bucket.filter((e) => e.original === listener || e.wrapped === listener).length;
          }
          return bucket.length;
        },
        enumerable: false,
      },
      eventNames: { value: () => [...listenerBuckets.keys()], enumerable: false },
      setMaxListeners: {
        value: (n: number) => {
          rawWorker.setMaxListeners(n);
          return facade;
        },
        enumerable: false,
      },
      getMaxListeners: { value: () => rawWorker.getMaxListeners(), enumerable: false },
      emit: {
        value: (eventName: string | symbol, ...emitArgs: unknown[]) => {
          const bucket = listenerBuckets.get(eventName);
          if (!bucket || bucket.length === 0) return false;
          for (const entry of [...bucket]) {
            entry.wrapped(...emitArgs);
          }
          return true;
        },
        enumerable: false,
      },
      postMessage: {
        value: (value: unknown, transferList?: readonly workerThreads.TransferListItem[]) => {
          if (transferList !== undefined) {
            rawWorker.postMessage(value, transferList);
          } else {
            rawWorker.postMessage(value);
          }
        },
        enumerable: false,
      },
      terminate: { value: () => rawWorker.terminate(), enumerable: false },
      ref: {
        value: () => {
          rawWorker.ref();
          return facade;
        },
        enumerable: false,
      },
      unref: {
        value: () => {
          rawWorker.unref();
          return facade;
        },
        enumerable: false,
      },
      threadId: { get: () => rawWorker.threadId, enumerable: false },
      resourceLimits: { get: () => frozenResourceLimits, enumerable: false },
    });

    return facade as unknown as InstanceType<typeof origWorkerThreadClass>;
  } as unknown as typeof workerThreads.Worker;

  Object.defineProperty(guardedWorkerPrototype, 'constructor', {
    value: guardedWorkerThreadClass,
    writable: false,
    enumerable: false,
    configurable: true,
  });
  Object.freeze(guardedWorkerPrototype);
  guardedWorkerThreadClass.prototype =
    guardedWorkerPrototype as typeof origWorkerThreadClass.prototype;

  const guardedDnsLookupService = (() =>
    throwDnsApiForbidden('dns.lookupService')) as unknown as typeof dns.lookupService;
  const guardedDnsPromisesLookupService = (async () =>
    throwDnsApiForbidden(
      'dns.promises.lookupService',
    )) as unknown as typeof dnsPromises.lookupService;
  const guardedDnsReverse = (() =>
    throwDnsApiForbidden('dns.reverse')) as unknown as typeof dns.reverse;
  const guardedDnsPromisesReverse = (async () =>
    throwDnsApiForbidden('dns.promises.reverse')) as unknown as typeof dnsPromises.reverse;
  const guardedDnsSetServers = (() =>
    throwDnsApiForbidden('dns.setServers')) as unknown as typeof dns.setServers;
  const guardedDnsPromisesSetServers = (() =>
    throwDnsApiForbidden('dns.promises.setServers')) as unknown as typeof dnsPromises.setServers;

  const guardedDnsResolves = new Map<string, (...args: unknown[]) => unknown>();
  const guardedDnsPromiseResolves = new Map<string, (...args: unknown[]) => unknown>();
  const guardedResolverProtoMethods = new Map<string, (...args: unknown[]) => unknown>();
  const guardedPromiseResolverProtoMethods = new Map<string, (...args: unknown[]) => unknown>();

  for (const method of DNS_RESOLVE_METHODS) {
    guardedDnsResolves.set(method, () => throwDnsApiForbidden(`dns.${method}`));
    guardedDnsPromiseResolves.set(method, async () =>
      throwDnsApiForbidden(`dns.promises.${method}`),
    );
    guardedResolverProtoMethods.set(method, () =>
      throwDnsApiForbidden(`dns.Resolver.prototype.${method}`),
    );
    guardedPromiseResolverProtoMethods.set(method, async () =>
      throwDnsApiForbidden(`dns.promises.Resolver.prototype.${method}`),
    );
  }
  const guardedResolverProtoReverse = () => throwDnsApiForbidden('dns.Resolver.prototype.reverse');
  const guardedPromiseResolverProtoReverse = async () =>
    throwDnsApiForbidden('dns.promises.Resolver.prototype.reverse');
  const guardedResolverProtoSetServers = () =>
    throwDnsApiForbidden('dns.Resolver.prototype.setServers');
  const guardedPromiseResolverProtoSetServers = () =>
    throwDnsApiForbidden('dns.promises.Resolver.prototype.setServers');

  guardedResolverProtoMethods.set('reverse', guardedResolverProtoReverse);
  guardedPromiseResolverProtoMethods.set('reverse', guardedPromiseResolverProtoReverse);
  guardedResolverProtoMethods.set('setServers', guardedResolverProtoSetServers);
  guardedPromiseResolverProtoMethods.set('setServers', guardedPromiseResolverProtoSetServers);

  // 전역 훅 설치
  globalThis.fetch = guardedFetch;
  http.request = guardedHttpRequest;
  http.get = guardedHttpGet;
  https.request = guardedHttpsRequest;
  https.get = guardedHttpsGet;
  net.Socket.prototype.connect = guardedSocketConnect;
  net.Server.prototype.listen = guardedServerListen;
  tls.connect = guardedTlsConnect;

  dns.lookup = guardedDnsLookup;
  dns.lookupService = guardedDnsLookupService;
  dns.reverse = guardedDnsReverse;
  dns.setServers = guardedDnsSetServers;
  dnsPromises.lookup = guardedDnsPromisesLookup;
  dnsPromises.lookupService = guardedDnsPromisesLookupService;
  dnsPromises.reverse = guardedDnsPromisesReverse;
  dnsPromises.setServers = guardedDnsPromisesSetServers;

  for (const method of DNS_RESOLVE_METHODS) {
    dnsCallbackTarget[method] = guardedDnsResolves.get(method)!;
    dnsPromisesTarget[method] = guardedDnsPromiseResolves.get(method)!;
    resolverProtoTarget[method] = guardedResolverProtoMethods.get(method)!;
    promiseResolverProtoTarget[method] = guardedPromiseResolverProtoMethods.get(method)!;
  }
  resolverProtoTarget.reverse = guardedResolverProtoReverse;
  promiseResolverProtoTarget.reverse = guardedPromiseResolverProtoReverse;
  resolverProtoTarget.setServers = guardedResolverProtoSetServers;
  promiseResolverProtoTarget.setServers = guardedPromiseResolverProtoSetServers;

  dgram.createSocket = guardedDgramCreateSocket;
  dgram.Socket.prototype.send = guardedDgramSend;
  dgram.Socket.prototype.connect = guardedDgramConnect;
  dgram.Socket.prototype.addMembership = guardedDgramAddMembership;
  dgram.Socket.prototype.addSourceSpecificMembership = guardedDgramAddSourceSpecificMembership;

  childProcess.spawn = guardedCpSpawn;
  childProcess.exec = guardedCpExec;
  childProcess.execFile = guardedCpExecFile;
  childProcess.fork = guardedCpFork;
  childProcess.spawnSync = guardedCpSpawnSync;
  childProcess.execSync = guardedCpExecSync;
  childProcess.execFileSync = guardedCpExecFileSync;
  childProcess.ChildProcess = guardedCpClass;
  origCpProto.spawn = guardedCpProtoSpawn;
  Object.defineProperty(origCpClass.prototype, 'constructor', {
    value: guardedCpClass,
    writable: false,
    enumerable: false,
    configurable: true,
  });
  cpRecord._forkChild = guardedCpForkChild;
  cluster.fork = guardedClusterFork;
  cluster.setupPrimary = guardedClusterSetupPrimary;
  cluster.setupMaster = guardedClusterSetupMaster;
  clusterInternal.Worker = guardedClusterWorkerClass;
  if (origClusterWorkerClass?.prototype) {
    Object.defineProperty(origClusterWorkerClass.prototype, 'constructor', {
      value: guardedClusterWorkerClass,
      writable: false,
      enumerable: false,
      configurable: true,
    });
  }
  workerThreads.Worker = guardedWorkerThreadClass;
  Object.defineProperty(origWorkerThreadClass.prototype, 'constructor', {
    value: guardedWorkerThreadClass,
    writable: false,
    enumerable: false,
    configurable: true,
  });
  workerThreads.BroadcastChannel = guardedBroadcastChannelClass;
  globalRecord.BroadcastChannel = guardedBroadcastChannelClass;
  if (origBroadcastChannelClass?.prototype) {
    origBroadcastChannelClass.prototype.postMessage = guardedBroadcastChannelPostMessage;
    Object.defineProperty(origBroadcastChannelClass.prototype, 'constructor', {
      value: guardedBroadcastChannelClass,
      writable: false,
      enumerable: false,
      configurable: true,
    });
  }
  workerThreads.setEnvironmentData = guardedSetEnvironmentData;
  workerThreads.getEnvironmentData = guardedGetEnvironmentData;
  if (hasPostMessageToThread) {
    wtRecord.postMessageToThread = guardedPostMessageToThread;
  }

  inspector.open = guardedInspectorOpen;
  inspector.waitForDebugger = guardedInspectorWaitForDebugger;
  inspector.Session = guardedInspectorSessionClass;
  origInspectorSessionClass.prototype.connect = guardedInspectorSessionConnect;
  origInspectorSessionClass.prototype.connectToMainThread = guardedInspectorSessionConnectMain;
  origInspectorSessionClass.prototype.post = guardedInspectorSessionPost;
  Object.defineProperty(origInspectorSessionClass.prototype, 'constructor', {
    value: guardedInspectorSessionClass,
    writable: false,
    enumerable: false,
    configurable: true,
  });

  inspectorPromises.open = guardedInspectorPromisesOpen;
  inspectorPromises.waitForDebugger = guardedInspectorPromisesWaitForDebugger;
  inspectorPromises.Session = guardedInspectorPromisesSessionClass;
  origInspectorPromisesSessionClass.prototype.connect = guardedInspectorPromisesSessionConnect;
  origInspectorPromisesSessionClass.prototype.connectToMainThread =
    guardedInspectorPromisesSessionConnectMain;
  origInspectorPromisesSessionClass.prototype.post = guardedInspectorPromisesSessionPost;
  Object.defineProperty(origInspectorPromisesSessionClass.prototype, 'constructor', {
    value: guardedInspectorPromisesSessionClass,
    writable: false,
    enumerable: false,
    configurable: true,
  });

  procInternalRecord.binding = guardedProcessBinding;
  procInternalRecord._linkedBinding = guardedProcessLinkedBinding;
  process.dlopen = guardedProcessDlopen;

  syncBuiltinESMExports();

  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    if (globalThis.fetch === guardedFetch) globalThis.fetch = origFetch;
    if (http.request === guardedHttpRequest) http.request = origHttpRequest;
    if (http.get === guardedHttpGet) http.get = origHttpGet;
    if (https.request === guardedHttpsRequest) https.request = origHttpsRequest;
    if (https.get === guardedHttpsGet) https.get = origHttpsGet;
    if (net.Socket.prototype.connect === guardedSocketConnect) {
      net.Socket.prototype.connect = origSocketConnect;
    }
    if (net.Server.prototype.listen === guardedServerListen) {
      net.Server.prototype.listen = origServerListen;
    }
    if (tls.connect === guardedTlsConnect) tls.connect = origTlsConnect;

    if (dns.lookup === guardedDnsLookup) dns.lookup = origDnsLookup;
    if (dns.lookupService === guardedDnsLookupService) dns.lookupService = origDnsLookupService;
    if (dns.reverse === guardedDnsReverse) dns.reverse = origDnsReverse;
    if (dns.setServers === guardedDnsSetServers) dns.setServers = origDnsSetServers;
    if (dnsPromises.lookup === guardedDnsPromisesLookup) {
      dnsPromises.lookup = origDnsPromisesLookup;
    }
    if (dnsPromises.lookupService === guardedDnsPromisesLookupService) {
      dnsPromises.lookupService = origDnsPromisesLookupService;
    }
    if (dnsPromises.reverse === guardedDnsPromisesReverse) {
      dnsPromises.reverse = origDnsPromisesReverse;
    }
    if (dnsPromises.setServers === guardedDnsPromisesSetServers) {
      dnsPromises.setServers = origDnsPromisesSetServers;
    }

    for (const method of DNS_RESOLVE_METHODS) {
      if (dnsCallbackTarget[method] === guardedDnsResolves.get(method)) {
        dnsCallbackTarget[method] = origDnsResolves.get(method)!;
      }
      if (dnsPromisesTarget[method] === guardedDnsPromiseResolves.get(method)) {
        dnsPromisesTarget[method] = origDnsPromiseResolves.get(method)!;
      }
      if (resolverProtoTarget[method] === guardedResolverProtoMethods.get(method)) {
        resolverProtoTarget[method] = origResolverProtoMethods.get(method)!;
      }
      if (promiseResolverProtoTarget[method] === guardedPromiseResolverProtoMethods.get(method)) {
        promiseResolverProtoTarget[method] = origPromiseResolverProtoMethods.get(method)!;
      }
    }
    if (resolverProtoTarget.reverse === guardedResolverProtoReverse) {
      resolverProtoTarget.reverse = origResolverProtoMethods.get('reverse')!;
    }
    if (promiseResolverProtoTarget.reverse === guardedPromiseResolverProtoReverse) {
      promiseResolverProtoTarget.reverse = origPromiseResolverProtoMethods.get('reverse')!;
    }
    if (resolverProtoTarget.setServers === guardedResolverProtoSetServers) {
      resolverProtoTarget.setServers = origResolverProtoMethods.get('setServers')!;
    }
    if (promiseResolverProtoTarget.setServers === guardedPromiseResolverProtoSetServers) {
      promiseResolverProtoTarget.setServers = origPromiseResolverProtoMethods.get('setServers')!;
    }

    if (dgram.createSocket === guardedDgramCreateSocket) {
      dgram.createSocket = origDgramCreateSocket;
    }
    if (dgram.Socket.prototype.send === guardedDgramSend) {
      dgram.Socket.prototype.send = origDgramSend;
    }
    if (dgram.Socket.prototype.connect === guardedDgramConnect) {
      dgram.Socket.prototype.connect = origDgramConnect;
    }
    if (dgram.Socket.prototype.addMembership === guardedDgramAddMembership) {
      dgram.Socket.prototype.addMembership = origDgramAddMembership;
    }
    if (
      dgram.Socket.prototype.addSourceSpecificMembership ===
      guardedDgramAddSourceSpecificMembership
    ) {
      dgram.Socket.prototype.addSourceSpecificMembership = origDgramAddSourceSpecificMembership;
    }

    if (childProcess.spawn === guardedCpSpawn) childProcess.spawn = origCpSpawn;
    if (childProcess.exec === guardedCpExec) childProcess.exec = origCpExec;
    if (childProcess.execFile === guardedCpExecFile) childProcess.execFile = origCpExecFile;
    if (childProcess.fork === guardedCpFork) childProcess.fork = origCpFork;
    if (childProcess.spawnSync === guardedCpSpawnSync) childProcess.spawnSync = origCpSpawnSync;
    if (childProcess.execSync === guardedCpExecSync) childProcess.execSync = origCpExecSync;
    if (childProcess.execFileSync === guardedCpExecFileSync) {
      childProcess.execFileSync = origCpExecFileSync;
    }
    if (childProcess.ChildProcess === guardedCpClass) {
      childProcess.ChildProcess = origCpClass;
    }
    if (origCpProto.spawn === guardedCpProtoSpawn) {
      origCpProto.spawn = origCpProtoSpawn;
    }
    if (origCpProtoCtorDesc) {
      Object.defineProperty(origCpClass.prototype, 'constructor', origCpProtoCtorDesc);
    }
    if (cpRecord._forkChild === guardedCpForkChild) {
      cpRecord._forkChild = origCpForkChild;
    }
    if (cluster.fork === guardedClusterFork) cluster.fork = origClusterFork;
    if (cluster.setupPrimary === guardedClusterSetupPrimary) {
      cluster.setupPrimary = origClusterSetupPrimary;
    }
    if (cluster.setupMaster === guardedClusterSetupMaster) {
      cluster.setupMaster = origClusterSetupMaster;
    }
    if (clusterInternal.Worker === guardedClusterWorkerClass) {
      clusterInternal.Worker = origClusterWorkerClass;
    }
    if (origClusterWorkerClass?.prototype && origClusterWorkerProtoCtorDesc) {
      Object.defineProperty(
        origClusterWorkerClass.prototype,
        'constructor',
        origClusterWorkerProtoCtorDesc,
      );
    }
    if (workerThreads.Worker === guardedWorkerThreadClass) {
      workerThreads.Worker = origWorkerThreadClass;
    }
    if (origWorkerProtoCtorDesc) {
      Object.defineProperty(
        origWorkerThreadClass.prototype,
        'constructor',
        origWorkerProtoCtorDesc,
      );
    }
    if (workerThreads.BroadcastChannel === guardedBroadcastChannelClass) {
      workerThreads.BroadcastChannel = origBroadcastChannelClass;
    }
    if (globalRecord.BroadcastChannel === guardedBroadcastChannelClass) {
      globalRecord.BroadcastChannel = origGlobalBroadcastChannel;
    }
    if (origBroadcastChannelClass?.prototype) {
      if (
        origBroadcastChannelClass.prototype.postMessage === guardedBroadcastChannelPostMessage &&
        origBroadcastChannelProtoPostMessage
      ) {
        origBroadcastChannelClass.prototype.postMessage = origBroadcastChannelProtoPostMessage;
      }
      if (origBroadcastChannelProtoCtorDesc) {
        Object.defineProperty(
          origBroadcastChannelClass.prototype,
          'constructor',
          origBroadcastChannelProtoCtorDesc,
        );
      }
    }
    if (workerThreads.setEnvironmentData === guardedSetEnvironmentData) {
      workerThreads.setEnvironmentData = origSetEnvironmentData;
    }
    if (workerThreads.getEnvironmentData === guardedGetEnvironmentData) {
      workerThreads.getEnvironmentData = origGetEnvironmentData;
    }
    if (hasPostMessageToThread && wtRecord.postMessageToThread === guardedPostMessageToThread) {
      wtRecord.postMessageToThread = origPostMessageToThread;
    }

    if (inspector.open === guardedInspectorOpen) {
      inspector.open = origInspectorOpen;
    }
    if (inspector.waitForDebugger === guardedInspectorWaitForDebugger) {
      inspector.waitForDebugger = origInspectorWaitForDebugger;
    }
    if (inspector.Session === guardedInspectorSessionClass) {
      inspector.Session = origInspectorSessionClass;
    }
    if (origInspectorSessionClass.prototype.connect === guardedInspectorSessionConnect) {
      origInspectorSessionClass.prototype.connect = origInspectorSessionConnect;
    }
    if (
      origInspectorSessionClass.prototype.connectToMainThread ===
      guardedInspectorSessionConnectMain
    ) {
      origInspectorSessionClass.prototype.connectToMainThread = origInspectorSessionConnectMain;
    }
    if (origInspectorSessionClass.prototype.post === guardedInspectorSessionPost) {
      origInspectorSessionClass.prototype.post = origInspectorSessionPost;
    }
    if (origInspectorSessionProtoCtorDesc) {
      Object.defineProperty(
        origInspectorSessionClass.prototype,
        'constructor',
        origInspectorSessionProtoCtorDesc,
      );
    }

    if (inspectorPromises.open === guardedInspectorPromisesOpen) {
      inspectorPromises.open = origInspectorPromisesOpen;
    }
    if (inspectorPromises.waitForDebugger === guardedInspectorPromisesWaitForDebugger) {
      inspectorPromises.waitForDebugger = origInspectorPromisesWaitForDebugger;
    }
    if (inspectorPromises.Session === guardedInspectorPromisesSessionClass) {
      inspectorPromises.Session = origInspectorPromisesSessionClass;
    }
    if (
      origInspectorPromisesSessionClass.prototype.connect ===
      guardedInspectorPromisesSessionConnect
    ) {
      origInspectorPromisesSessionClass.prototype.connect = origInspectorPromisesSessionConnect;
    }
    if (
      origInspectorPromisesSessionClass.prototype.connectToMainThread ===
      guardedInspectorPromisesSessionConnectMain
    ) {
      origInspectorPromisesSessionClass.prototype.connectToMainThread =
        origInspectorPromisesSessionConnectMain;
    }
    if (origInspectorPromisesSessionClass.prototype.post === guardedInspectorPromisesSessionPost) {
      origInspectorPromisesSessionClass.prototype.post = origInspectorPromisesSessionPost;
    }
    if (origInspectorPromisesSessionProtoCtorDesc) {
      Object.defineProperty(
        origInspectorPromisesSessionClass.prototype,
        'constructor',
        origInspectorPromisesSessionProtoCtorDesc,
      );
    }

    if (procInternalRecord.binding === guardedProcessBinding) {
      procInternalRecord.binding = origProcessBinding;
    }
    if (procInternalRecord._linkedBinding === guardedProcessLinkedBinding) {
      procInternalRecord._linkedBinding = origProcessLinkedBinding;
    }
    if (process.dlopen === guardedProcessDlopen) {
      process.dlopen = origProcessDlopen;
    }

    syncBuiltinESMExports();
  };

  return {
    allowedTuples: Object.freeze(allowedTuplesList),
    uninstall: restore,
    restore,
  };
}
