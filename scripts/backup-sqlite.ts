/**
 * SQLite 온라인 백업 및 사본 복원 리허설 CLI / 워커 진입점 (`scripts/backup-sqlite.ts`).
 *
 * 사용법:
 * - 백업 실행: `npm run backup:sqlite -- [--data-dir <dir>] [--backup-dir <dir>] [--retention-days <N>] [--max-snapshots <N>]`
 * - 복원 리허설: `npm run backup:verify -- [--backup-dir <dir>] [--file <path>] [--live-data-dir <dir>] [--temp-dir <dir>]`
 */
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import {
  runSqliteBackup,
  SqliteBackupError,
  verifySqliteBackup,
  type SqliteBackupOptions,
} from '../server/backup.ts';
import { P0AlertNotifier, redactSensitive } from '../server/notifier.ts';

interface ParsedCliArgs {
  verify: boolean;
  dataDir?: string;
  stockDbPath?: string;
  backupDir?: string;
  backupFile?: string;
  liveDataDir?: string;
  tempRootDir?: string;
  snapshotName?: string;
  retentionDays?: number;
  maxSnapshots?: number;
  busyTimeoutMs?: number;
}

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const out: ParsedCliArgs = { verify: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const nextVal = () => {
      const v = argv[++i];
      if (!v || v.startsWith('--')) {
        throw new Error(`옵션 ${arg}의 인자 값이 필요합니다.`);
      }
      return v;
    };
    if (arg === '--verify') {
      out.verify = true;
    } else if (arg === '--data-dir') {
      out.dataDir = nextVal();
    } else if (arg === '--stock-db') {
      out.stockDbPath = nextVal();
    } else if (arg === '--backup-dir') {
      out.backupDir = nextVal();
    } else if (arg === '--file') {
      out.backupFile = nextVal();
    } else if (arg === '--live-data-dir') {
      out.liveDataDir = nextVal();
    } else if (arg === '--temp-dir') {
      out.tempRootDir = nextVal();
    } else if (arg === '--snapshot-name') {
      out.snapshotName = nextVal();
    } else if (arg === '--retention-days') {
      const n = Number(nextVal());
      if (!Number.isInteger(n) || n < 0) throw new Error('--retention-days는 0 이상의 정수여야 합니다.');
      out.retentionDays = n;
    } else if (arg === '--max-snapshots') {
      const n = Number(nextVal());
      if (!Number.isInteger(n) || n < 1) throw new Error('--max-snapshots는 1 이상의 정수여야 합니다.');
      out.maxSnapshots = n;
    } else if (arg === '--busy-timeout-ms') {
      const n = Number(nextVal());
      if (!Number.isInteger(n) || n < 100) throw new Error('--busy-timeout-ms는 100 이상의 정수여야 합니다.');
      out.busyTimeoutMs = n;
    } else {
      throw new Error(`알 수 없는 인자입니다: ${arg}`);
    }
  }
  return out;
}

async function runWorkerMode(): Promise<void> {
  const payload = workerData as {
    mode?: string;
    options?: Omit<SqliteBackupOptions, 'notifier'>;
  } | null;
  try {
    const summary = await runSqliteBackup(payload?.options ?? {});
    parentPort?.postMessage({ ok: true, summary });
  } catch (err) {
    parentPort?.postMessage({
      ok: false,
      code: err instanceof SqliteBackupError ? err.code : 'BACKUP_FAILED',
      error: redactSensitive(err instanceof Error ? err.message : '워커 백업 실패'),
    });
  }
}

async function runCliMain(): Promise<void> {
  const notifier = P0AlertNotifier.fromEnvironment();
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.verify) {
      const verified = verifySqliteBackup({
        backupDir: args.backupDir,
        backupFile: args.backupFile,
        liveDataDir: args.liveDataDir ?? args.dataDir,
        tempRootDir: args.tempRootDir,
        busyTimeoutMs: args.busyTimeoutMs,
        notifier,
      });
      console.log(redactSensitive(JSON.stringify({ event: 'sqlite_backup_verified', ...verified })));
    } else {
      const summary = await runSqliteBackup({
        dataDir: args.dataDir,
        stockDbPath: args.stockDbPath,
        backupRootDir: args.backupDir,
        snapshotName: args.snapshotName,
        retentionDays: args.retentionDays,
        maxSnapshots: args.maxSnapshots,
        busyTimeoutMs: args.busyTimeoutMs,
        notifier,
      });
      console.log(redactSensitive(JSON.stringify({ event: 'sqlite_backup_completed', ...summary })));
    }
    await notifier.close(2_000);
  } catch (err) {
    const msg = redactSensitive(err instanceof Error ? err.message : 'SQLite 백업/검증 실행 실패');
    console.error(JSON.stringify({ event: 'sqlite_backup_error', error: msg }));
    await notifier.close(2_000);
    process.exitCode = 1;
  }
}

if (!isMainThread && workerData && typeof workerData === 'object' && workerData.mode === 'worker_backup') {
  void runWorkerMode();
} else {
  void runCliMain();
}
