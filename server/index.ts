import { readPreparedRun } from './trading-plans.ts';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './store.ts';
import { makeServer } from './http.ts';
import { advanceTick, stopDemoPlayback } from './engine.ts';
import { paperApprovalSchema } from './paper.ts';
import { KisClient } from './kis.ts';
import { redactSensitive } from './redact.ts';
import { strategyContractSchema } from './strategy-contract.ts';
import { evaluateStartupProtectiveResume } from './autopilot/service.ts';
import { resolveRuntimeDatabasePathsFromEnv } from './db-paths.ts';
import {
  bindDualLoopbackRuntime,
  resolveRuntimeListenerConfig,
  type DualLoopbackRuntimeHandle,
} from './runtime-listeners.ts';

export interface StartConfiguredServerOptions {
  env?: NodeJS.ProcessEnv;
  strictProductionLoopback?: boolean;
  disallowZeroPort?: boolean;
  /** `true`일 때만 컨테이너 런처(`scripts/start-container.ts`)의 4중 증명 `0.0.0.0` 바인딩을 평가한다. */
  allowContainerBind?: boolean;
  /** 단위 테스트용 컨테이너 런타임 마커 탐침 콜백. */
  isContainerRuntime?: () => boolean;
  /** `true`이면 외부 네트워크 수집·전송 HTTP 라우트와 장전 스케줄러를 오프라인 차단(503)한다(`DEMO` 컨테이너 전용). */
  demoOfflineOnly?: boolean;
  /** `true`이면 `workspace.sqlite` 미존재 시 암묵적 빈 DB·디렉터리 생성을 거부한다(`start-prod.ts` · `live_paper` 전용). */
  requireExistingPersistentDb?: boolean;
  /** `true`이면 기동 직후 `Store`의 이전 `armed` 상태를 `disarmed` + `clearPriorRestartContext`로 초기화해 자동 `arm`을 차단한다(`live_paper` 첫 컷오버 기동용). */
  forceDisarmOnStartup?: boolean;
  /** `true`이면 외부 CLI 자식 프로세스(`morning-analysis` 등) 실행 경로를 비활성화한다. */
  disableExternalCliSubprocess?: boolean;
  /** 부팅 마커 확정 전 조기 HTTP 트래픽을 보류/거부하기 위한 게이트 콜백. */
  isTrafficGateOpen?: () => boolean;
  registerProcessSignals?: boolean;
  exitOnSignal?: boolean;
  silent?: boolean;
}

export interface ConfiguredServerHandle extends DualLoopbackRuntimeHandle {
  readonly store: Store;
  readonly kis: KisClient;
}

/**
 * 환경변수 및 실행 계약을 검증한 뒤 `Store` · `makeServer` · 단일/듀얼 루프백 리스너를 기동한다.
 * 프로덕션 런처(`scripts/start-prod.ts`)와 일반 엔트리(`server/index.ts`)가 동일 PID 내에서 공유한다.
 */
export async function startConfiguredServer(
  options: StartConfiguredServerOptions = {},
): Promise<ConfiguredServerHandle> {
  const env = options.env ?? process.env;
  const sources = [
    env.KIS_STRATEGY_CONTRACT_FILE,
    env.KIS_PAPER_APPROVAL_FILE,
    env.KIS_STRATEGY_CONTRACT,
    env.KIS_PAPER_APPROVAL,
  ];
  if (sources.filter((value) => value !== undefined).length > 1) {
    throw new Error('고정 파일과 실행 설정은 하나만 지정하세요.');
  }

  const listenerConfig = resolveRuntimeListenerConfig(env, {
    strictProductionLoopback: options.strictProductionLoopback,
    disallowZeroPort: options.disallowZeroPort,
    allowContainerBind: options.allowContainerBind,
    isContainerRuntime: options.isContainerRuntime,
  });

  const db = env.STOCK_DB;
  const file = env.KIS_STRATEGY_CONTRACT_FILE ?? env.KIS_PAPER_APPROVAL_FILE;
  const prepared =
    file === undefined
      ? undefined
      : readPreparedRun(
          file,
          env.KIS_STRATEGY_CONTRACT_FILE !== undefined ? 'strategy' : 'once',
          db,
        );
  const rawContract = prepared && 'contractId' in prepared.config ? prepared.config : undefined;
  const rawApproval = prepared && 'requestId' in prepared.config ? prepared.config : undefined;
  const contract =
    env.KIS_STRATEGY_CONTRACT === undefined
      ? rawContract
      : strategyContractSchema.parse(JSON.parse(env.KIS_STRATEGY_CONTRACT));
  const approval =
    env.KIS_PAPER_APPROVAL === undefined
      ? rawApproval
      : paperApprovalSchema.parse(JSON.parse(env.KIS_PAPER_APPROVAL));
  if (env.KIS_STRATEGY_CONTRACT !== undefined && contract?.policy) {
    throw new Error('확장 전략 정책은 매매설정에서 고정한 파일이 필요합니다.');
  }

  const resolvedDbPaths = resolveRuntimeDatabasePathsFromEnv({
    env,
    allowMemoryDb: !options.requireExistingPersistentDb,
  });
  const path = prepared?.path ?? resolvedDbPaths.workspaceDbPath;

  if (options.requireExistingPersistentDb) {
    if (path === ':memory:' || !existsSync(path)) {
      throw new Error(
        `프로덕션 기동에는 기존 영속 원장(${path})이 이미 존재해야 합니다(빈 DB 자동 생성 금지 · 'npm run prod:ctl -- init'을 먼저 실행하세요).`,
      );
    }
  }

  if (
    contract &&
    (approval ||
      (!prepared && !env.STOCK_DB) ||
      path !== contract.ledgerPath ||
      path === ':memory:' ||
      basename(path) !== 'strategy-' + contract.contractId + '.sqlite')
  ) {
    throw new Error('별도 전략 계약에는 명시한 전용 영구 원장이 필요합니다.');
  }
  if (approval && (path === ':memory:' || (!prepared && !env.STOCK_DB))) {
    throw new Error('1회 실행에는 확인한 영구 STOCK_DB 경로가 필요합니다.');
  }

  const kis =
    env === process.env
      ? KisClient.fromEnvironment()
      : new KisClient(
          {
            key: env.KIS_APP_KEY ?? '',
            secret: env.KIS_APP_SECRET ?? '',
            account: env.KIS_CANO ?? '',
            product: env.KIS_ACNT_PRDT_CD ?? '',
          },
          fetch,
          1100,
          undefined,
          Date.now,
          env.GON_STOCK_KIS_IPC_DIR ? { ipcDir: env.GON_STOCK_KIS_IPC_DIR } : { ipc: false },
        );
  if (
    contract &&
    (!existsSync(path) ||
      realpathSync(path) !== contract.ledgerPath ||
      kis.accountFingerprint() !== contract.accountFingerprint)
  ) {
    throw new Error('승인된 전용 원장·계좌가 아닙니다.');
  }
  if (
    approval?.ledgerPath &&
    (approval.ledgerPath !== path ||
      !existsSync(path) ||
      realpathSync(path) !== path ||
      approval.accountFingerprint !== kis.accountFingerprint())
  ) {
    throw new Error('승인된 전용 원장·계좌가 아닙니다.');
  }

  if (path !== ':memory:' && !options.requireExistingPersistentDb) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }

  const store = new Store(path, { contract, leaseOptions: { env } });
  if (options.forceDisarmOnStartup) {
    try {
      store.setAutopilotArmedState(false, null, { clearPriorRestartContext: true });
    } catch (err) {
      store.close();
      throw err;
    }
  }
  if ((contract || approval) && kis.configured()) {
    try {
      store.accountLease.acquire(kis.accountFingerprint());
    } catch (err) {
      store.close();
      throw err;
    }
  }

  const isolatedResearchOptions =
    env === process.env
      ? undefined
      : {
          rsiDir: env.GON_ORCA_RSI_DIR,
          forwardPaperDir: env.GON_ALPHA_FORWARD_PAPER_DIR?.trim() || undefined,
          aiAlphaDir: env.GON_AI_ALPHA_DIR,
          nodeEnv: env.NODE_ENV,
        };

  const securityOptions =
    options.demoOfflineOnly ||
    options.disableExternalCliSubprocess ||
    options.isTrafficGateOpen !== undefined ||
    env !== process.env
      ? {
          ...(options.demoOfflineOnly ? { demoOfflineOnly: true } : {}),
          ...(options.disableExternalCliSubprocess
            ? { disableExternalCliSubprocess: true }
            : {}),
          ...(options.isTrafficGateOpen !== undefined
            ? { isTrafficGateOpen: options.isTrafficGateOpen }
            : {}),
          ...(env !== process.env ? { runtimeEnv: env } : {}),
        }
      : undefined;

  const server = makeServer(
    store,
    kis,
    listenerConfig.allowedPorts,
    approval,
    undefined,
    contract,
    prepared?.checkInstrument,
    isolatedResearchOptions,
    undefined,
    undefined,
    undefined,
    securityOptions,
  );

  const playback = setInterval(() => {
    if (!store.read().playing) return;
    try {
      store.update(advanceTick);
    } catch {
      store.update((state) => {
        stopDemoPlayback(state, 'playback_error');
      });
    }
  }, 3000);
  playback.unref?.();

  const runtime = await bindDualLoopbackRuntime({
    primaryServer: server,
    config: listenerConfig,
    redactSensitive: (msg) => kis.redactSensitive(msg),
    onBeforeStop: () => {
      clearInterval(playback);
    },
    onEmergencyForceExit: () => {
      try {
        store.close({ preserveHeldLeases: true });
        return (
          store.accountLease.lastPreserveFailedLeaseCount() === 0 &&
          store.accountLease.lastPreserveLeaseError() === null &&
          store.accountLease.lastPreservedLeaseCount() > 0
        );
      } catch {
        // 긴급 강제 종료 시 2차 close 오류 무시
        return false;
      }
    },
    onReady: () => {
      if (options.demoOfflineOnly) {
        return;
      }
      void evaluateStartupProtectiveResume(server.autopilot).catch((err) => {
        const safeMsg = err instanceof Error ? kis.redactSensitive(err.message) : '알 수 없는 오류';
        console.warn(`[ProtectiveResume] 기동 평가 중 예외 격리: ${safeMsg}`);
      });
    },
    registerProcessSignals: options.registerProcessSignals,
    exitOnSignal: options.exitOnSignal,
    silent: options.silent,
  });

  return {
    ...runtime,
    store,
    kis,
  };
}

const shouldAutoStart = (() => {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    const resolvedEntry = resolve(entryArg);
    const selfPath = resolve(fileURLToPath(import.meta.url));
    const e2eServerPath = resolve(
      fileURLToPath(new URL('../scripts/e2e-server.ts', import.meta.url)),
    );
    return resolvedEntry === selfPath || resolvedEntry === e2eServerPath;
  } catch {
    return false;
  }
})();

if (shouldAutoStart) {
  try {
    await startConfiguredServer();
  } catch (err) {
    const safeMsg = redactSensitive(
      err instanceof Error ? err.message : '서버 기동 중 오류가 발생했습니다.',
    );
    console.error(`[ServerStartupFailed] ${safeMsg}`);
    process.exitCode = 1;
    process.exit(1);
  }
}
