/**
 * 2단계 `live_paper` 컨테이너 연구 워커 V8 Isolate 전용 오프라인 하드 잠금 프리로드 (`scripts/live-paper-worker-lockdown.ts`).
 *
 * 설계 불변식:
 * 1. `installLivePaperOutboundGuard`가 핀닝된 2종 연구 워커(`research-worker`, `compute-worker`)를 기동할 때
 *    `execArgv: ['--no-warnings', '--import', <본 파일 URL>]`로 강제 주입되어 워커 엔트리 코드 실행 전에 선실행된다.
 * 2. 워커 스레드(`!isMainThread`) 진입 즉시 `process.env`에서 `NODE_ENV` 외 모든 키를 인플레이스 소거하여
 *    `KIS_*`, `INFISICAL_*`, `OPENDART_*`, `FRED_*`, `GON_STOCK_ALERT_*` 등 시크릿 상주 가능성을 0건으로 만든다.
 * 3. 연구 워커는 `parentPort` 직렬화 메시지 기반 순수 CPU 계산만 수행하므로, 메인 스레드 허용목록(KIS VTS·Infisical·루프백·내장 DNS)을
 *    포함한 모든 네트워크(`fetch`, `WebSocket`, `http`, `https`, `http2`, `net`, `tls`, `dgram`, `dns`)와
 *    자식 프로세스(`child_process`), 중첩 `worker_threads.Worker`, 네이티브 애드온(`process.dlopen`)을 100% 차단한다.
 */
import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import tls from 'node:tls';
import workerThreads from 'node:worker_threads';

export const LIVE_PAPER_WORKER_NETWORK_FORBIDDEN = 'LIVE_PAPER_WORKER_NETWORK_FORBIDDEN' as const;
export const LIVE_PAPER_CHILD_PROCESS_FORBIDDEN = 'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN' as const;

export type WorkerLockdownErrorCode =
  | typeof LIVE_PAPER_WORKER_NETWORK_FORBIDDEN
  | typeof LIVE_PAPER_CHILD_PROCESS_FORBIDDEN;

const SAFE_NODE_ENV_RE = /^[A-Za-z0-9._-]{1,32}$/;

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

function createLockdownError(code: WorkerLockdownErrorCode, message: string): Error {
  const err = new Error(message) as Error & { code: WorkerLockdownErrorCode };
  err.name = 'LivePaperWorkerLockdownError';
  err.code = code;
  return err;
}

function throwWorkerNetworkForbidden(apiName: string): never {
  throw createLockdownError(
    LIVE_PAPER_WORKER_NETWORK_FORBIDDEN,
    `live_paper 연구 워커 Isolate에서는 모든 네트워크·소켓·DNS API(${apiName}) 호출이 영구 봉쇄되어 있습니다.`,
  );
}

function throwWorkerChildForbidden(apiName: string): never {
  throw createLockdownError(
    LIVE_PAPER_CHILD_PROCESS_FORBIDDEN,
    `live_paper 연구 워커 Isolate에서는 자식 프로세스 및 중첩 워커 실행(${apiName})이 비활성화되어 있습니다.`,
  );
}

let workerLockdownInstalled = false;

/**
 * 현재 V8 Isolate에 비가역 오프라인·무시크릿·무자식 하드 잠금을 설치한다.
 * - 메인 스레드에서 모듈 검증용으로 단순 `import`될 때는 자동 실행하지 않으며,
 *   워커 스레드(`!workerThreads.isMainThread`)에서 프리로드될 때 즉시 자동 설치된다.
 */
export function installLivePaperWorkerOfflineLockdown(): void {
  if (workerLockdownInstalled) return;
  workerLockdownInstalled = true;

  // 1) process.env 인플레이스 정화: NODE_ENV 단일 안전 키 외 전량 소거
  const rawNodeEnv = process.env.NODE_ENV;
  for (const key of Object.keys(process.env)) {
    if (key !== 'NODE_ENV') {
      delete process.env[key];
    }
  }
  if (typeof rawNodeEnv === 'string' && SAFE_NODE_ENV_RE.test(rawNodeEnv.trim())) {
    process.env.NODE_ENV = rawNodeEnv.trim();
  } else {
    process.env.NODE_ENV = 'production';
  }

  // 2) 전역 fetch / WebSocket 봉쇄
  globalThis.fetch = (async () =>
    throwWorkerNetworkForbidden('fetch')) as unknown as typeof globalThis.fetch;

  const BlockedWebSocket = function (this: unknown) {
    return throwWorkerNetworkForbidden('WebSocket');
  } as unknown as typeof globalThis.WebSocket;
  (globalThis as Record<string, unknown>).WebSocket = BlockedWebSocket;

  // 3) HTTP / HTTPS / HTTP2 / NET / TLS / DGRAM 전면 봉쇄
  http.ClientRequest = (function (this: unknown) {
    return throwWorkerNetworkForbidden('http.ClientRequest');
  }) as unknown as typeof http.ClientRequest;
  http.request = (() =>
    throwWorkerNetworkForbidden('http.request')) as unknown as typeof http.request;
  http.get = (() => throwWorkerNetworkForbidden('http.get')) as unknown as typeof http.get;
  http.createServer = (() =>
    throwWorkerNetworkForbidden('http.createServer')) as unknown as typeof http.createServer;
  http.Server.prototype.listen = (() =>
    throwWorkerNetworkForbidden(
      'http.Server.prototype.listen',
    )) as unknown as typeof http.Server.prototype.listen;

  https.request = (() =>
    throwWorkerNetworkForbidden('https.request')) as unknown as typeof https.request;
  https.get = (() => throwWorkerNetworkForbidden('https.get')) as unknown as typeof https.get;
  https.createServer = (() =>
    throwWorkerNetworkForbidden('https.createServer')) as unknown as typeof https.createServer;
  https.Server.prototype.listen = (() =>
    throwWorkerNetworkForbidden(
      'https.Server.prototype.listen',
    )) as unknown as typeof https.Server.prototype.listen;

  http2.connect = (() =>
    throwWorkerNetworkForbidden('http2.connect')) as unknown as typeof http2.connect;
  http2.createServer = (() =>
    throwWorkerNetworkForbidden('http2.createServer')) as unknown as typeof http2.createServer;
  http2.createSecureServer = (() =>
    throwWorkerNetworkForbidden(
      'http2.createSecureServer',
    )) as unknown as typeof http2.createSecureServer;

  net.Socket.prototype.connect = (() =>
    throwWorkerNetworkForbidden(
      'net.Socket.prototype.connect',
    )) as unknown as typeof net.Socket.prototype.connect;
  net.connect = (() => throwWorkerNetworkForbidden('net.connect')) as unknown as typeof net.connect;
  net.createConnection = (() =>
    throwWorkerNetworkForbidden(
      'net.createConnection',
    )) as unknown as typeof net.createConnection;
  net.createServer = (() =>
    throwWorkerNetworkForbidden('net.createServer')) as unknown as typeof net.createServer;
  net.Server.prototype.listen = (() =>
    throwWorkerNetworkForbidden(
      'net.Server.prototype.listen',
    )) as unknown as typeof net.Server.prototype.listen;

  tls.connect = (() => throwWorkerNetworkForbidden('tls.connect')) as unknown as typeof tls.connect;
  tls.createServer = (() =>
    throwWorkerNetworkForbidden('tls.createServer')) as unknown as typeof tls.createServer;

  dgram.createSocket = (() =>
    throwWorkerNetworkForbidden('dgram.createSocket')) as unknown as typeof dgram.createSocket;
  dgram.Socket.prototype.send = (() =>
    throwWorkerNetworkForbidden(
      'dgram.Socket.prototype.send',
    )) as unknown as typeof dgram.Socket.prototype.send;
  dgram.Socket.prototype.connect = (() =>
    throwWorkerNetworkForbidden(
      'dgram.Socket.prototype.connect',
    )) as unknown as typeof dgram.Socket.prototype.connect;
  dgram.Socket.prototype.bind = (() =>
    throwWorkerNetworkForbidden(
      'dgram.Socket.prototype.bind',
    )) as unknown as typeof dgram.Socket.prototype.bind;

  // 4) DNS 콜백·프로미스·Resolver 전면 봉쇄
  dns.lookup = (() => throwWorkerNetworkForbidden('dns.lookup')) as unknown as typeof dns.lookup;
  dns.lookupService = (() =>
    throwWorkerNetworkForbidden('dns.lookupService')) as unknown as typeof dns.lookupService;
  dns.reverse = (() => throwWorkerNetworkForbidden('dns.reverse')) as unknown as typeof dns.reverse;
  dns.setServers = (() =>
    throwWorkerNetworkForbidden('dns.setServers')) as unknown as typeof dns.setServers;

  dnsPromises.lookup = (async () =>
    throwWorkerNetworkForbidden('dns.promises.lookup')) as unknown as typeof dnsPromises.lookup;
  dnsPromises.lookupService = (async () =>
    throwWorkerNetworkForbidden(
      'dns.promises.lookupService',
    )) as unknown as typeof dnsPromises.lookupService;
  dnsPromises.reverse = (async () =>
    throwWorkerNetworkForbidden('dns.promises.reverse')) as unknown as typeof dnsPromises.reverse;
  dnsPromises.setServers = (() =>
    throwWorkerNetworkForbidden(
      'dns.promises.setServers',
    )) as unknown as typeof dnsPromises.setServers;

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
    dnsCallbackTarget[method] = () => throwWorkerNetworkForbidden(`dns.${method}`);
    dnsPromisesTarget[method] = async () => throwWorkerNetworkForbidden(`dns.promises.${method}`);
    resolverProtoTarget[method] = () =>
      throwWorkerNetworkForbidden(`dns.Resolver.prototype.${method}`);
    promiseResolverProtoTarget[method] = async () =>
      throwWorkerNetworkForbidden(`dns.promises.Resolver.prototype.${method}`);
  }
  resolverProtoTarget.reverse = () => throwWorkerNetworkForbidden('dns.Resolver.prototype.reverse');
  promiseResolverProtoTarget.reverse = async () =>
    throwWorkerNetworkForbidden('dns.promises.Resolver.prototype.reverse');
  resolverProtoTarget.setServers = () =>
    throwWorkerNetworkForbidden('dns.Resolver.prototype.setServers');
  promiseResolverProtoTarget.setServers = () =>
    throwWorkerNetworkForbidden('dns.promises.Resolver.prototype.setServers');

  // 5) 자식 프로세스 · 중첩 worker_threads.Worker · 네이티브 dlopen 전면 봉쇄
  childProcess.spawn = (() =>
    throwWorkerChildForbidden('child_process.spawn')) as unknown as typeof childProcess.spawn;
  childProcess.exec = (() =>
    throwWorkerChildForbidden('child_process.exec')) as unknown as typeof childProcess.exec;
  childProcess.execFile = (() =>
    throwWorkerChildForbidden('child_process.execFile')) as unknown as typeof childProcess.execFile;
  childProcess.fork = (() =>
    throwWorkerChildForbidden('child_process.fork')) as unknown as typeof childProcess.fork;
  childProcess.spawnSync = (() =>
    throwWorkerChildForbidden(
      'child_process.spawnSync',
    )) as unknown as typeof childProcess.spawnSync;
  childProcess.execSync = (() =>
    throwWorkerChildForbidden('child_process.execSync')) as unknown as typeof childProcess.execSync;
  childProcess.execFileSync = (() =>
    throwWorkerChildForbidden(
      'child_process.execFileSync',
    )) as unknown as typeof childProcess.execFileSync;

  workerThreads.Worker = (function (this: unknown) {
    return throwWorkerChildForbidden('worker_threads.Worker');
  }) as unknown as typeof workerThreads.Worker;

  process.dlopen = (() =>
    throwWorkerChildForbidden('process.dlopen')) as unknown as typeof process.dlopen;

  syncBuiltinESMExports();
}

if (!workerThreads.isMainThread) {
  installLivePaperWorkerOfflineLockdown();
}
