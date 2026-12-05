import type { AddressInfo } from 'node:net';
import { readPreparedRun } from './trading-plans.ts';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { Store } from './store.ts';
import { makeServer } from './http.ts';
import { advanceTick, halt, record } from './engine.ts';
import { paperApprovalSchema } from './paper.ts';
import { KisClient } from './kis.ts';
import { strategyContractSchema } from './strategy-contract.ts';
import { evaluateStartupProtectiveResume } from './autopilot/service.ts';
import { resolveRuntimeDatabasePathsFromEnv } from './db-paths.ts';

const sources = [
  process.env.KIS_STRATEGY_CONTRACT_FILE, process.env.KIS_PAPER_APPROVAL_FILE,
  process.env.KIS_STRATEGY_CONTRACT, process.env.KIS_PAPER_APPROVAL,
];
if (sources.filter(value => value !== undefined).length > 1) throw new Error('고정 파일과 실행 설정은 하나만 지정하세요.');
const db = process.env.STOCK_DB;
const file = process.env.KIS_STRATEGY_CONTRACT_FILE ?? process.env.KIS_PAPER_APPROVAL_FILE;
const prepared = file === undefined ? undefined : readPreparedRun(file, process.env.KIS_STRATEGY_CONTRACT_FILE !== undefined ? 'strategy' : 'once', db);
const rawContract = prepared && 'contractId' in prepared.config ? prepared.config : undefined;
const rawApproval = prepared && 'requestId' in prepared.config ? prepared.config : undefined;
const contract = process.env.KIS_STRATEGY_CONTRACT === undefined ? rawContract : strategyContractSchema.parse(JSON.parse(process.env.KIS_STRATEGY_CONTRACT));
const approval = process.env.KIS_PAPER_APPROVAL === undefined ? rawApproval : paperApprovalSchema.parse(JSON.parse(process.env.KIS_PAPER_APPROVAL));
if (process.env.KIS_STRATEGY_CONTRACT !== undefined && contract?.policy) throw new Error('확장 전략 정책은 매매설정에서 고정한 파일이 필요합니다.');
const rawPort = process.env.STOCK_PORT ?? process.env.PORT ?? '4304';
const port = Number(rawPort);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('유효한 STOCK_PORT / PORT 포트 번호(0~65535)를 지정하세요.');
}
const host = process.env.HOST?.trim() || '127.0.0.1';
if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
  throw new Error('보안 정책상 서버는 로컬 루프백 인터페이스(127.0.0.1)에만 바인딩할 수 있습니다.');
}
const resolvedDbPaths = resolveRuntimeDatabasePathsFromEnv({
  env: process.env,
  allowMemoryDb: true,
});
const path = prepared?.path ?? resolvedDbPaths.workspaceDbPath;
if (contract && (approval || (!prepared && !process.env.STOCK_DB) || path !== contract.ledgerPath || path === ':memory:' || basename(path) !== 'strategy-' + contract.contractId + '.sqlite')) throw new Error('별도 전략 계약에는 명시한 전용 영구 원장이 필요합니다.');
if (approval && (path === ':memory:' || (!prepared && !process.env.STOCK_DB))) throw new Error('1회 실행에는 확인한 영구 STOCK_DB 경로가 필요합니다.');
const kis = KisClient.fromEnvironment();
if (contract && (!existsSync(path) || realpathSync(path) !== contract.ledgerPath || kis.accountFingerprint() !== contract.accountFingerprint)) throw new Error('승인된 전용 원장·계좌가 아닙니다.');
if (approval?.ledgerPath && (approval.ledgerPath !== path || !existsSync(path) || realpathSync(path)!==path || approval.accountFingerprint !== kis.accountFingerprint())) throw new Error('승인된 전용 원장·계좌가 아닙니다.');
if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
const store = new Store(path, { contract });
if ((contract || approval) && kis.configured()) {
  try {
    store.accountLease.acquire(kis.accountFingerprint());
  } catch (err) {
    store.close();
    throw err;
  }
}
const server = makeServer(store, kis, [4303, port], approval, undefined, contract, prepared?.checkInstrument);
const pidFile = process.env.STOCK_PID_FILE?.trim()
  ? resolve(process.env.STOCK_PID_FILE.trim())
  : undefined;

const playback = setInterval(() => {
  if (!store.read().playing) return;
  try { store.update(advanceTick); }
  catch { store.update(state => { halt(state, true); record(state, '데모 재생 실패', '상태를 확인한 뒤 재개하세요.', 'error'); }); }
}, 3000);
playback.unref?.();

server.listen(port, host, () => {
  const actual = (server.address() as AddressInfo | null)?.port ?? port;
  if (pidFile) {
    mkdirSync(dirname(pidFile), { recursive: true, mode: 0o700 });
    writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });
  }
  console.log(`GON Stock local server: http://127.0.0.1:${actual}`);
  void evaluateStartupProtectiveResume(server.autopilot).catch((err) => {
    const safeMsg = err instanceof Error ? kis.redactSensitive(err.message) : '알 수 없는 오류';
    console.warn(`[ProtectiveResume] 기동 평가 중 예외 격리: ${safeMsg}`);
  });
});

let stopping = false;
function cleanupPidFile() {
  if (!pidFile) return;
  try {
    rmSync(pidFile, { force: true });
  } catch {
    // 종료 시 PID 파일 정리 실패 무시
  }
}

const shutdownTimeoutMs = (() => {
  const raw = Number(process.env.STOCK_SHUTDOWN_TIMEOUT_MS ?? '2500');
  return Number.isFinite(raw) && raw >= 50 ? Math.floor(raw) : 2_500;
})();
const forceExitTimeoutMs = (() => {
  const raw = Number(process.env.STOCK_FORCE_EXIT_TIMEOUT_MS ?? '10000');
  return Number.isFinite(raw) && raw >= 200 ? Math.floor(raw) : 10_000;
})();

function stop() {
  if (stopping) {
    server.closeAllConnections?.();
    return;
  }
  stopping = true;
  clearInterval(playback);

  let shutdownFailed = false;
  const forceExitTimer = setTimeout(() => {
    process.exitCode = 1;
    try {
      store.close();
    } catch {
      // ignore emergency close error
    }
    cleanupPidFile();
    process.exit(1);
  }, forceExitTimeoutMs);
  forceExitTimer.unref?.();

  server.closeIdleConnections?.();
  let httpCloseTimedOut = false;
  const httpClosed = new Promise<void>((resolveClose) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolveClose();
    };
    const fallbackTimer = setTimeout(() => {
      httpCloseTimedOut = true;
      server.closeAllConnections?.();
      finish();
    }, Math.min(3_000, Math.max(100, shutdownTimeoutMs)));
    fallbackTimer.unref?.();
    server.close((closeErr) => {
      clearTimeout(fallbackTimer);
      if (closeErr) {
        shutdownFailed = true;
      }
      finish();
    });
  });

  void httpClosed
    .then(async () => {
      if (httpCloseTimedOut) {
        shutdownFailed = true;
      }
      const result = await server.shutdownGracefully(shutdownTimeoutMs);
      if (!result.ok) {
        shutdownFailed = true;
        console.error(`[Shutdown] 일부 종료 단계가 비정상 종료되었습니다: ${result.errors.join(' | ')}`);
      }
    })
    .catch((err) => {
      shutdownFailed = true;
      console.error(
        `[Shutdown] 종료 코디네이터 오류: ${err instanceof Error ? kis.redactSensitive(err.message) : '알 수 없는 오류'}`,
      );
    })
    .finally(() => {
      clearTimeout(forceExitTimer);
      try {
        store.close();
      } catch {
        shutdownFailed = true;
      }
      cleanupPidFile();
      const exitCode =
        shutdownFailed || (process.exitCode !== undefined && process.exitCode !== 0) ? 1 : 0;
      process.exitCode = exitCode;
      process.exit(exitCode);
    });
}
process.on('SIGINT', stop); process.on('SIGTERM', stop);
