/**
 * 장기 수정주가·원주가 일봉 수집 및 읽기 전용 교차검증 오케스트레이터 CLI 진입점 (`scripts/sync-adjusted-daily.ts`).
 * - 2022~2027 공식 KRX 거래일 스냅샷과 `069500` 양방향 선검증을 거쳐 수정주가(`adjusted`)·원주가(`raw`) 일봉을 안전·순차 수집한다.
 * - `--adjustment both` 모드에서는 동반 수집한 원주가·수정주가 일봉을 독립 공시 이벤트(`--events-file` 선택)와 읽기 전용 교차검증한다.
 * - 순환 유도 금지: KIS `adjusted / raw` 비율로 `corporate_action_factors`를 생성하거나 자동 수정하는 로직이 0줄이다.
 * - 로컬 백엔드 일봉 수집·동기화 조회·데이터셋 조회 화이트리스트 경로만 호출하며 주문·매매 경로를 일절 호출하지 않는다.
 * - Node 24 네이티브 erasable TypeScript 및 `npx tsx` 양쪽 실행을 지원한다.
 * - 허용 Node 내장 모듈: `node:crypto`, `node:fs`, `node:fs/promises`, `node:net`(`createServer` 로컬 소켓 뮤텍스 전용), `node:path`, `node:url`.
 * - 허용 저장소 내부 유틸: `../shared/krx-calendar.ts`, `../shared/market-data.ts`, `../shared/quant/corporate-actions.ts`, 및 내부 분할 모듈 `./sync-adjusted-daily/*.ts` (`server/*` 값·타입 import 0건).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSyncDailyArgs } from './sync-adjusted-daily/cli-args.ts';
import { runSyncAdjustedDaily } from './sync-adjusted-daily/orchestrator.ts';
import {
  EX_FAIL,
  EX_OK,
  SYNC_ADJUSTED_DAILY_HELP_TEXT,
  SyncDailyCliError,
  type SyncDailyReport,
} from './sync-adjusted-daily/types.ts';

export {
  ADJUSTED_SYNC_DRY_RUN_NOTE,
  ADJUSTED_SYNC_PROMOTION_NOTICE,
  ALLOWED_SYNC_ADJUSTMENTS,
  DEFAULT_CROSS_CHECK_TOLERANCE,
  DEFAULT_KIS_LOCK_PATH,
  DEFAULT_SYNC_CODES,
  SYNC_ADJUSTED_DAILY_HELP_TEXT,
  SYNC_CROSS_CHECK_RULE_VERSION,
  SyncDailyCliError,
} from './sync-adjusted-daily/types.ts';
export type {
  CrossCheckDailyBarsInput,
  CrossCheckDailyBarsSeriesInput,
  ExportedCrossCheckPayload,
  MidnightSafetyCheckResult,
  ObservedDatasetSnapshot,
  ReferenceCalendarCheckResult,
  SingleDailyAdjustment,
  SymbolSyncResult,
  SyncAdjustmentMode,
  SyncDailyCliOptions,
  SyncDailyCrossCheckFailureReason,
  SyncDailyCrossCheckReport,
  SyncDailyIncompleteCollectionSymbol,
  SyncDailyReport,
  SyncDailyStatus,
  SyncDailySymbolCrossCheckSummary,
} from './sync-adjusted-daily/types.ts';
export {
  assertAllowedDailyEndpoint,
  assertSafeCrossCheckOutPath,
  assertSafeEventsFilePath,
  buildDeterministicUuid,
  checkMidnightSafety,
  getKstClockParts,
  isNearKstMidnight,
  isValidYmd,
  parseAndNormalizeCodes,
  parseSyncAdjustment,
  parseSyncDailyArgs,
  resolveDefaultFromDate,
  resolveDefaultTargetToDate,
  validateLoopbackDailyBaseUrl,
} from './sync-adjusted-daily/cli-args.ts';
export {
  assertSafeLockPath,
  computeKernelSocketHash,
} from './sync-adjusted-daily/lock.ts';
export { loadIndependentCorporateActionEvents } from './sync-adjusted-daily/events-schema.ts';
export {
  buildExportedCrossCheckPayload,
  crossCheckDailyBars,
} from './sync-adjusted-daily/cross-check.ts';
export { isJsonMimeContentType } from './sync-adjusted-daily/kis-client.ts';
export { runSyncAdjustedDaily } from './sync-adjusted-daily/orchestrator.ts';

/** 비-JSON CLI 표준출력 텍스트 요약(첫 줄 핵심 지표·`ccSummary` + 상세/승격 안내)을 생성한다. */
export function formatSyncDailyTextReport(report: SyncDailyReport): string {
  const passedCount = report.symbols.filter((s) => s.status === 'passed').length;
  const totalRuns = report.adjustment === 'both' ? report.codes.length * 2 : report.codes.length;
  const obsSummary = report.observedAfter
    ? `${report.observedAfter.datasetKind}(${report.observedAfter.tradingDays}일/${report.observedAfter.assetCount}종목/promotable=${String(report.observedAfter.promotable)})`
    : report.observedBefore
      ? `${report.observedBefore.datasetKind}(${report.observedBefore.tradingDays}일/${report.observedBefore.assetCount}종목)`
      : 'none';
  const ccStateLabel =
    report.crossCheck === null
      ? null
      : report.crossCheck.passed
        ? 'passed'
        : report.crossCheck.failureReason === 'COLLECTION_INCOMPLETE'
          ? 'incomplete'
          : report.crossCheck.failureReason === 'EMPTY_SERIES'
            ? 'empty'
            : 'mismatch';
  const ccSkippedSuffix =
    report.crossCheck && report.crossCheck.skippedIncompleteSymbols.length > 0
      ? `,skipped=${report.crossCheck.skippedIncompleteSymbols.length}`
      : '';
  const ccSummary = report.crossCheck
    ? ` crossCheck=${ccStateLabel}(checked=${report.crossCheck.totalCheckedDays},mismatch=${report.crossCheck.totalMismatchDays}${ccSkippedSuffix})`
    : '';
  return (
    `[sync-adjusted-daily] status=${report.status} adjustment=${report.adjustment} range=${report.from}..${report.to} ` +
    `expectedDays=${report.expectedTradingDays} symbols=${passedCount}/${totalRuns} ` +
    `observed=${obsSummary}${ccSummary} exit=${report.exitCode}\n` +
    `${report.detail}\n` +
    `안내: ${report.promotionNotice}\n`
  );
}

async function runCliMain(argv: readonly string[]): Promise<void> {
  const wantsJson = argv.includes('--json');
  try {
    const opts = parseSyncDailyArgs(argv);
    if (opts.help) {
      process.stdout.write(`${SYNC_ADJUSTED_DAILY_HELP_TEXT}\n`);
      process.exitCode = EX_OK;
      return;
    }
    const report = await runSyncAdjustedDaily(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatSyncDailyTextReport(report));
    }
    process.exitCode = report.exitCode;
  } catch (err) {
    const exitCode = err instanceof SyncDailyCliError ? err.exitCode : EX_FAIL;
    const code = err instanceof SyncDailyCliError ? err.code : 'SYNC_DAILY_ERROR';
    const message = err instanceof Error ? err.message : String(err);
    if (wantsJson) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, code, error: message, exitCode }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`[sync-adjusted-daily] ERROR (${code}): ${message}\n`);
    }
    process.exitCode = exitCode;
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  void runCliMain(process.argv.slice(2));
}
