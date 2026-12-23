/**
 * 프로덕션·개발 공용 루프백(단일 및 듀얼 `4304` + `4303`) HTTP 리스너 바인딩 및
 * 직렬·멱등 종료 코디네이터 (`server/runtime-listeners.ts`).
 *
 * 핵심 불변식:
 * - 프로덕션(`NODE_ENV=production` 또는 `strictProductionLoopback: true`)에서는 오직 `127.0.0.1`만 허용하며
 *   `0.0.0.0`, `::`, `localhost`, `::1`, 외부 IP 바인딩을 즉시 거부한다.
 * - `STOCK_COMPAT_PORT` 지정 시 `1..65535` 정수 및 `STOCK_COMPAT_PORT !== STOCK_PORT` 중복 금지를 강제한다.
 * - `SIGINT`/`SIGTERM` 핸들러를 `listen()` 호출 이전에 선등록하여 부트스트랩 도중 시그널 수신 시에도
 *   원장·계좌 Lease 누수 없이 직렬 종료한다.
 * - 주 서버(`primary`, 기본 `4304`)와 호환 서버(`compat`, 기본 `4303`)를 원자적으로 바인딩하며,
 *   어느 한쪽이라도 `EADDRINUSE` 등 오류가 발생하면 이미 열린 다른 소켓을 즉시 닫고 `stopAndCloseStore()`를 완료한 뒤
 *   한국어 원인 메시지와 함께 실패한다.
 * - 종료 시 `compatServer` 유휴 소켓 즉시 종료 → `close()` 드레인 대기(타임아웃 시 `closeAllConnections()` 후
 *   `httpDrainedCleanly: false` 전파로 `store.close({ preserveHeldLeases: true })` 보장) →
 *   주 서버 `stopAndCloseStore(remainingMs)` 순서로 직렬·멱등 실행한다.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, parse, resolve, sep } from 'node:path';

export interface RuntimeListenerConfig {
  host: string;
  primaryPort: number;
  compatPort: number | null;
  allowedPorts: number[];
  pidFile?: string;
  shutdownTimeoutMs: number;
  forceExitTimeoutMs: number;
}

export interface ContainerRuntimeProbeOptions {
  /** Docker 컨테이너 커널 마커 경로(기본 `/.dockerenv`). */
  dockerenvPath?: string;
  /** OCI/Podman 컨테이너 마커 경로(기본 `/run/.containerenv`). */
  containerenvPath?: string;
}

export interface ResolveRuntimeListenerConfigOptions {
  /** `true`이면 `NODE_ENV` 값과 무관하게 `HOST === '127.0.0.1'`만 허용한다(컨테이너 4중 증명 통과 시 `0.0.0.0`만 예외 허용). */
  strictProductionLoopback?: boolean;
  /** `true`이면 `STOCK_PORT=0`(임시 동적 포트)을 거부하고 `1..65535`만 허용한다. */
  disallowZeroPort?: boolean;
  /**
   * `true`일 때만 컨테이너 내부 바인딩 4중 증명(`allowContainerBind` + `STOCK_CONTAINER_BIND=1` +
   * `HOST=0.0.0.0` + `isContainerRuntime()`)을 평가한다. 기본값 `false`로 기존 런처를 보호한다.
   */
  allowContainerBind?: boolean;
  /** 단위 테스트용 컨테이너 런타임 커널 마커 탐침 주입 콜백. */
  isContainerRuntime?: () => boolean;
}

/**
 * 대상 마커 파일과 루트부터의 모든 상위 디렉터리가 심볼릭 링크가 아닌 실제 디렉터리/일반 파일인지 검증한다.
 * 조회 오류·마운트 실패·권한 예외 발생 시 즉시 `false`(Fail-Closed)를 반환한다.
 */
function isNonSymlinkRegularFileWithCleanAncestors(rawPath: string): boolean {
  try {
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || !isAbsolute(rawPath)) {
      return false;
    }
    const normalized = resolve(rawPath);
    const parsed = parse(normalized);
    if (normalized === parsed.root) {
      return false;
    }

    const rootStat = lstatSync(parsed.root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return false;
    }

    const segments = normalized
      .slice(parsed.root.length)
      .split(sep)
      .filter((seg) => seg.length > 0);
    if (segments.length === 0) {
      return false;
    }

    let current = parsed.root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      current = resolve(current, segments[i]!);
      const ancestorStat = lstatSync(current);
      if (ancestorStat.isSymbolicLink() || !ancestorStat.isDirectory()) {
        return false;
      }
    }

    const leafPath = resolve(current, segments[segments.length - 1]!);
    const leafStat = lstatSync(leafPath);
    return !leafStat.isSymbolicLink() && leafStat.isFile();
  } catch {
    return false;
  }
}

/**
 * 현재 프로세스가 격리된 컨테이너 런타임 내부에서 실행 중인지 커널/런타임 마커(`/.dockerenv` 또는 `/run/.containerenv`)로 검증한다.
 * - 마커 파일 자체와 상위 조상 경로(`/run` 포함)에 심볼릭 링크가 단 하나라도 있으면 거부한다.
 */
export function isContainerRuntime(options: ContainerRuntimeProbeOptions = {}): boolean {
  const dockerenvPath = options.dockerenvPath ?? '/.dockerenv';
  const containerenvPath = options.containerenvPath ?? '/run/.containerenv';
  return (
    isNonSymlinkRegularFileWithCleanAncestors(dockerenvPath) ||
    isNonSymlinkRegularFileWithCleanAncestors(containerenvPath)
  );
}

export class RuntimeListenerBindError extends Error {
  readonly host: string;
  readonly port: number;
  readonly errnoCode?: string;

  constructor(message: string, info: { host: string; port: number; errnoCode?: string }) {
    super(message);
    this.name = 'RuntimeListenerBindError';
    this.host = info.host;
    this.port = info.port;
    this.errnoCode = info.errnoCode;
  }
}

export interface PrimaryManageableServer extends Server {
  closeHttpListener?: (budgetMs: number) => Promise<{
    ok: boolean;
    timedOut: boolean;
    error?: string;
  }>;
  stopAndCloseStore: (
    timeoutMs?: number,
    externalHttp?: { httpDrainedCleanly?: boolean; httpCloseError?: string },
  ) => Promise<{
    ok: boolean;
    drained: boolean;
    leasePreserved: boolean;
    errors: string[];
    steps: string[];
  }>;
}

export interface StopCoordinationResult {
  ok: boolean;
  drained: boolean;
  leasePreserved: boolean;
  compatTimedOut: boolean;
  errors: string[];
  steps: string[];
}

export interface DualLoopbackRuntimeHandle {
  readonly host: string;
  readonly primaryPort: number;
  readonly compatPort: number | null;
  readonly primaryServer: PrimaryManageableServer;
  readonly compatServer: Server | null;
  readonly stop: () => Promise<StopCoordinationResult>;
}

/**
 * 환경변수에서 루프백 호스트, 주 포트(`STOCK_PORT`), 선택 보조 호환 포트(`STOCK_COMPAT_PORT`),
 * CORS/Origin 허용 포트 목록, 종료 타임아웃을 검증·해석한다.
 */
export function resolveRuntimeListenerConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveRuntimeListenerConfigOptions = {},
): RuntimeListenerConfig {
  const host = env.HOST?.trim() || '127.0.0.1';
  const strictProd =
    options.strictProductionLoopback === true || env.NODE_ENV?.trim() === 'production';

  // 컨테이너 와일드카드 예외는 앞뒤 공백 정규화(.trim()) 없이 원문 리터럴('1' 및 '0.0.0.0') 정확 일치만 허용한다.
  let containerZeroBindAllowed = false;
  if (
    options.allowContainerBind === true &&
    env.STOCK_CONTAINER_BIND === '1' &&
    env.HOST === '0.0.0.0'
  ) {
    const probe = options.isContainerRuntime ?? (() => isContainerRuntime());
    try {
      containerZeroBindAllowed = probe() === true;
    } catch {
      containerZeroBindAllowed = false;
    }
  }

  if (!containerZeroBindAllowed) {
    if (strictProd) {
      if (host !== '127.0.0.1') {
        throw new Error(
          '보안 정책상 프로덕션 서버는 로컬 IPv4 루프백 인터페이스(127.0.0.1)에만 바인딩할 수 있습니다.',
        );
      }
    } else if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
      throw new Error(
        '보안 정책상 서버는 로컬 루프백 인터페이스(127.0.0.1)에만 바인딩할 수 있습니다.',
      );
    }
  }

  const rawPort = env.STOCK_PORT ?? env.PORT ?? '4304';
  const primaryPort = Number(rawPort);
  const minPort = options.disallowZeroPort ? 1 : 0;
  if (!Number.isInteger(primaryPort) || primaryPort < minPort || primaryPort > 65535) {
    throw new Error(
      options.disallowZeroPort
        ? '유효한 STOCK_PORT 포트 번호(1~65535)를 지정하세요.'
        : '유효한 STOCK_PORT / PORT 포트 번호(0~65535)를 지정하세요.',
    );
  }

  let compatPort: number | null = null;
  const rawCompat = env.STOCK_COMPAT_PORT?.trim();
  if (rawCompat !== undefined && rawCompat !== '') {
    const parsedCompat = Number(rawCompat);
    if (!Number.isInteger(parsedCompat) || parsedCompat < 1 || parsedCompat > 65535) {
      throw new Error('유효한 STOCK_COMPAT_PORT 포트 번호(1~65535)를 지정하세요.');
    }
    if (parsedCompat === primaryPort) {
      throw new Error(
        `STOCK_COMPAT_PORT(${parsedCompat})와 STOCK_PORT(${primaryPort})에 동일한 포트를 중복 지정할 수 없습니다.`,
      );
    }
    compatPort = parsedCompat;
  }

  let allowedPorts: number[];
  if (compatPort !== null) {
    allowedPorts = [compatPort, primaryPort];
  } else if (strictProd) {
    // 단일 포트 프로덕션(STOCK_COMPAT_PORT 미설정)에서는 실제 바인딩된 주 포트만 Origin/CORS 허용한다.
    allowedPorts = [primaryPort];
  } else if (env.STOCK_DEV_WEB_PORT?.trim()) {
    const devWebPort = Number(env.STOCK_DEV_WEB_PORT.trim());
    if (!Number.isInteger(devWebPort) || devWebPort < 1 || devWebPort > 65535) {
      throw new Error('유효한 STOCK_DEV_WEB_PORT 포트 번호(1~65535)를 지정하세요.');
    }
    allowedPorts = [...new Set([devWebPort, primaryPort])];
  } else if (env.STOCK_DEV_DEMO_ONLY?.trim() === '1') {
    allowedPorts = [...new Set([4323, primaryPort])];
  } else {
    allowedPorts = [...new Set([4303, primaryPort])];
  }

  const pidFile = env.STOCK_PID_FILE?.trim() ? resolve(env.STOCK_PID_FILE.trim()) : undefined;

  const rawShutdownMs = Number(env.STOCK_SHUTDOWN_TIMEOUT_MS ?? '2500');
  const shutdownTimeoutMs =
    Number.isFinite(rawShutdownMs) && rawShutdownMs >= 50 ? Math.floor(rawShutdownMs) : 2_500;

  const rawForceExitMs = Number(env.STOCK_FORCE_EXIT_TIMEOUT_MS ?? '10000');
  const forceExitTimeoutMs =
    Number.isFinite(rawForceExitMs) && rawForceExitMs >= 200 ? Math.floor(rawForceExitMs) : 10_000;

  return {
    host,
    primaryPort,
    compatPort,
    allowedPorts,
    pidFile,
    shutdownTimeoutMs,
    forceExitTimeoutMs,
  };
}

interface CompatMirrorHandle {
  server: Server;
  closeCompat: (budgetMs: number) => Promise<{
    ok: boolean;
    timedOut: boolean;
    error?: string;
  }>;
  forceCloseAll: () => void;
}

/**
 * 주 서버(`makeServer`)의 HTTP `request` 리스너를 공유하고 소켓별 활성 요청 수를 추적하는
 * 보조 루프백 호환 서버(예: `127.0.0.1:4303`)를 생성한다.
 */
function createCompatMirrorServer(primaryServer: Server, compatPortLabel: number): CompatMirrorHandle {
  const requestListeners = primaryServer.listeners('request') as Array<
    (req: IncomingMessage, res: ServerResponse) => void
  >;
  const mainRequestHandler = requestListeners[0];
  if (typeof mainRequestHandler !== 'function') {
    throw new Error('주 HTTP 서버에서 공유할 request 리스너를 찾지 못했습니다.');
  }

  const compatServer = createServer((req, res) => {
    mainRequestHandler.call(compatServer, req, res);
  });

  const compatSockets = new Map<Socket, number>();
  compatServer.on('connection', (socket) => {
    if (socket.destroyed) return;
    compatSockets.set(socket, 0);
    socket.once('close', () => {
      compatSockets.delete(socket);
    });
  });

  compatServer.on('request', (req, res) => {
    const socket = req.socket;
    if (!socket || socket.destroyed) {
      if (socket) compatSockets.delete(socket);
      return;
    }
    const active = compatSockets.get(socket);
    if (active === undefined) return;
    if (res.closed) {
      if (active <= 0 && !compatServer.listening) socket.destroy();
      return;
    }
    compatSockets.set(socket, active + 1);
    res.once('close', () => {
      const current = compatSockets.get(socket);
      if (current === undefined || socket.destroyed) {
        compatSockets.delete(socket);
        return;
      }
      const remaining = current - 1;
      if (remaining <= 0) {
        compatSockets.set(socket, 0);
        if (!compatServer.listening) socket.destroy();
      } else {
        compatSockets.set(socket, remaining);
      }
    });
  });

  const forceCloseAll = () => {
    compatServer.closeAllConnections?.();
    for (const [sock] of compatSockets) {
      if (!sock.destroyed) sock.destroy();
    }
  };

  const closeCompat = async (
    budgetMs: number,
  ): Promise<{ ok: boolean; timedOut: boolean; error?: string }> => {
    const waitMs = Math.max(20, Math.floor(budgetMs));
    compatServer.closeIdleConnections?.();
    for (const [sock, active] of compatSockets) {
      if (active <= 0 && !sock.destroyed) {
        sock.destroy();
      }
    }
    if (!compatServer.listening) {
      return { ok: true, timedOut: false };
    }

    return await new Promise<{ ok: boolean; timedOut: boolean; error?: string }>((resolveClose) => {
      let settled = false;
      const finish = (outcome: { ok: boolean; timedOut: boolean; error?: string }) => {
        if (settled) return;
        settled = true;
        resolveClose(outcome);
      };
      const timer = setTimeout(() => {
        forceCloseAll();
        finish({
          ok: false,
          timedOut: true,
          error: `Compat HTTP server (${compatPortLabel}) close timed out after ${waitMs}ms`,
        });
      }, waitMs);
      timer.unref?.();

      compatServer.close((err?: Error) => {
        clearTimeout(timer);
        if (err) {
          finish({
            ok: false,
            timedOut: false,
            error: `Compat HTTP server (${compatPortLabel}) close failed: ${err.message}`,
          });
          return;
        }
        finish({ ok: true, timedOut: false });
      });
    });
  };

  return {
    server: compatServer,
    closeCompat,
    forceCloseAll,
  };
}

function bindSingleServerOnce(server: Server, port: number, host: string): Promise<number> {
  return new Promise<number>((resolvePort, rejectBind) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      const code = err.code ?? '';
      rejectBind(
        new RuntimeListenerBindError(
          `루프백 포트 바인딩 실패(${host}:${port}${code ? `, ${code}` : ''}): 이미 다른 프로세스가 사용 중이거나 바인딩할 수 없는 포트입니다. 열린 소켓과 원장 연결을 안전하게 롤백 정리합니다.`,
          { host, port, errnoCode: code || undefined },
        ),
      );
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address() as AddressInfo | null;
      resolvePort(addr?.port ?? port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

export interface BindDualLoopbackOptions {
  primaryServer: PrimaryManageableServer;
  config: RuntimeListenerConfig;
  redactSensitive: (text: string) => string;
  onBeforeStop?: () => void;
  onEmergencyForceExit?: () => boolean | void;
  onReady?: (bound: { primaryPort: number; compatPort: number | null }) => void;
  /** 기본 `true`: `listen` 전에 `SIGINT`/`SIGTERM`을 선등록하고 종료 시 자동 해제한다. */
  registerProcessSignals?: boolean;
  /** 기본 `true`: 시그널 종료 완료 후 `process.exit(exitCode)`를 호출한다(단위 테스트에서는 `false`). */
  exitOnSignal?: boolean;
  /** 로그 출력 억제 여부(단위 테스트용). */
  silent?: boolean;
}

/**
 * 주 서버(`primaryServer`)와 선택적 호환 서버(`compatServer`)를 원자적으로 루프백에 바인딩하고,
 * 중복 시그널·부트스트랩 중 시그널·부분 오픈 롤백을 모두 처리하는 직렬 멱등 종료 핸들을 반환한다.
 */
export async function bindDualLoopbackRuntime(
  options: BindDualLoopbackOptions,
): Promise<DualLoopbackRuntimeHandle> {
  const {
    primaryServer,
    config,
    redactSensitive,
    onBeforeStop,
    onEmergencyForceExit,
    onReady,
    registerProcessSignals = true,
    exitOnSignal = true,
    silent = false,
  } = options;

  const compatMirror =
    config.compatPort !== null
      ? createCompatMirrorServer(primaryServer, config.compatPort)
      : null;

  let bindingInProgress = true;
  let bindSettledResolve: () => void = () => {};
  const bindSettledPromise = new Promise<void>((r) => {
    bindSettledResolve = r;
  });

  let signalTriggered = false;
  let stopPromise: Promise<StopCoordinationResult> | null = null;

  const cleanupPidFile = () => {
    if (!config.pidFile) return;
    try {
      rmSync(config.pidFile, { force: true });
    } catch {
      // 종료 시 PID 파일 정리 실패 무시
    }
  };

  const detachSignals = () => {
    if (!registerProcessSignals) return;
    process.off('SIGINT', onProcessSignal);
    process.off('SIGTERM', onProcessSignal);
  };

  const stop = (): Promise<StopCoordinationResult> => {
    if (stopPromise !== null) {
      return stopPromise;
    }
    stopPromise = (async (): Promise<StopCoordinationResult> => {
      onBeforeStop?.();

      if (bindingInProgress) {
        await bindSettledPromise;
      }

      const startedMs = Date.now();
      const totalBudgetMs = Math.max(50, config.shutdownTimeoutMs);
      let compatTimedOut = false;
      let externalHttpState: { httpDrainedCleanly?: boolean; httpCloseError?: string } | undefined;

      // compatServer와 primaryServer 모두 즉시 listen 소켓(신규 연결 수락)을 닫고 병렬로 인플라이트 HTTP 연결을 드레인한다.
      const httpBudgetMs = Math.min(3_000, Math.max(25, Math.floor(totalBudgetMs / 2)));
      const [compatOutcome, primaryHttpPreClose] = await Promise.all([
        compatMirror
          ? compatMirror.closeCompat(httpBudgetMs)
          : Promise.resolve({ ok: true, timedOut: false } as {
              ok: boolean;
              timedOut: boolean;
              error?: string;
            }),
        typeof primaryServer.closeHttpListener === 'function'
          ? primaryServer.closeHttpListener(httpBudgetMs)
          : Promise.resolve({ ok: true, timedOut: false } as {
              ok: boolean;
              timedOut: boolean;
              error?: string;
            }),
      ]);

      if (!compatOutcome.ok || !primaryHttpPreClose.ok) {
        compatTimedOut = compatOutcome.timedOut;
        const combinedHttpErrors = [compatOutcome.error, primaryHttpPreClose.error].filter(
          (msg): msg is string => typeof msg === 'string' && msg.length > 0,
        );
        externalHttpState = {
          httpDrainedCleanly: false,
          ...(combinedHttpErrors.length > 0
            ? { httpCloseError: combinedHttpErrors.join(' | ') }
            : {}),
        };
      }

      const remainingMs = Math.max(25, totalBudgetMs - (Date.now() - startedMs));
      let result: StopCoordinationResult;
      try {
        const primaryRes = await primaryServer.stopAndCloseStore(remainingMs, externalHttpState);
        result = {
          ok: primaryRes.ok && !compatTimedOut,
          drained: primaryRes.drained && !compatTimedOut,
          leasePreserved: primaryRes.leasePreserved,
          compatTimedOut,
          errors: primaryRes.errors,
          steps: compatMirror
            ? ['close_compat_listener', ...primaryRes.steps]
            : primaryRes.steps,
        };
      } catch (err) {
        const safeErr =
          err instanceof Error ? redactSensitive(err.message) : '알 수 없는 종료 코디네이터 오류';
        let emergencyLeasePreserved = false;
        try {
          emergencyLeasePreserved = onEmergencyForceExit?.() === true;
        } catch {
          emergencyLeasePreserved = false;
        }
        result = {
          ok: false,
          drained: false,
          leasePreserved: emergencyLeasePreserved,
          compatTimedOut,
          errors: [safeErr],
          steps: compatMirror ? ['close_compat_listener'] : [],
        };
      } finally {
        cleanupPidFile();
        detachSignals();
      }

      if (!result.ok && !silent) {
        console.error(
          `[Shutdown] 일부 종료 단계가 비정상 종료되었습니다: ${result.errors
            .map((e) => redactSensitive(e))
            .join(' | ')}`,
        );
      }
      return result;
    })();
    return stopPromise;
  };

  function onProcessSignal() {
    if (signalTriggered) {
      // 중복 시그널 수신 시 진행 중인 직렬 종료 Promise를 멱등 유지한다.
      return;
    }
    signalTriggered = true;

    let forceExitTimer: ReturnType<typeof setTimeout> | undefined;
    if (exitOnSignal) {
      forceExitTimer = setTimeout(() => {
        process.exitCode = 1;
        compatMirror?.forceCloseAll();
        primaryServer.closeAllConnections?.();
        onEmergencyForceExit?.();
        cleanupPidFile();
        process.exit(1);
      }, config.forceExitTimeoutMs);
      forceExitTimer.unref?.();
    }

    void stop().then((outcome) => {
      if (forceExitTimer !== undefined) {
        clearTimeout(forceExitTimer);
      }
      if (exitOnSignal) {
        const exitCode =
          !outcome.ok || (process.exitCode !== undefined && process.exitCode !== 0) ? 1 : 0;
        process.exitCode = exitCode;
        process.exit(exitCode);
      }
    });
  }

  // listen() 호출 이전에 시그널 핸들러를 먼저 등록한다.
  if (registerProcessSignals) {
    process.on('SIGINT', onProcessSignal);
    process.on('SIGTERM', onProcessSignal);
  }

  let actualPrimaryPort = config.primaryPort;
  let actualCompatPort: number | null = config.compatPort;

  try {
    actualPrimaryPort = await bindSingleServerOnce(
      primaryServer,
      config.primaryPort,
      config.host,
    );

    if (!signalTriggered && compatMirror && config.compatPort !== null) {
      actualCompatPort = await bindSingleServerOnce(
        compatMirror.server,
        config.compatPort,
        config.host,
      );
    }

    bindingInProgress = false;
    bindSettledResolve();

    if (!signalTriggered) {
      if (config.pidFile) {
        mkdirSync(dirname(config.pidFile), { recursive: true, mode: 0o700 });
        writeFileSync(config.pidFile, `${process.pid}\n`, { mode: 0o600 });
      }

      if (!silent) {
        console.log(`GON Stock local server: http://127.0.0.1:${actualPrimaryPort}`);
        if (compatMirror && actualCompatPort !== null) {
          console.log(`GON Stock compat loopback server: http://127.0.0.1:${actualCompatPort}`);
        }
      }

      onReady?.({
        primaryPort: actualPrimaryPort,
        compatPort: compatMirror ? actualCompatPort : null,
      });
    }
  } catch (bindErr) {
    if (bindingInProgress) {
      bindingInProgress = false;
      bindSettledResolve();
    }
    await stop();
    throw bindErr;
  }

  if (signalTriggered) {
    await stop();
    return {
      host: config.host,
      primaryPort: actualPrimaryPort,
      compatPort: compatMirror ? actualCompatPort : null,
      primaryServer,
      compatServer: compatMirror?.server ?? null,
      stop,
    };
  }

  return {
    host: config.host,
    primaryPort: actualPrimaryPort,
    compatPort: compatMirror ? actualCompatPort : null,
    primaryServer,
    compatServer: compatMirror?.server ?? null,
    stop,
  };
}
