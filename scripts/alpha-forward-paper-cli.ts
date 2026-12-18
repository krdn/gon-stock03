/**
 * Alpha AB v1 사전 등록형 모의 전진 검증(Slice 1) — 무네트워크 오프라인 결정론적 리플레이 · 해시 체인 검증 · SQLite 뷰 빌드 CLI.
 *
 * 안전 불변식:
 * - 외부 네트워크(`fetch`, `http`, `https`, `net`), KIS OpenAPI, `/tmp/gon-stock03-kis.lock`, 상시 운영 원장(`~/.local/share/gon-stock03/data`) 접근 0건.
 * - 로컬 JSON 픽스처(`--fixture-file`) 또는 오프라인 동결 캐시(`--cache-dir`)를 날짜순으로 한 거래일씩(`b.date <= D` 시점 절단) 주입해
 *   `T_0 Bootstrap & Seal -> T_1..T_k Settle & Seal` 2단계 파이프라인 전체를 오프라인 재현하고 `verify-chain` 및 `journal_mode=DELETE` SQLite 뷰를 생성한다.
 *
 * 사용 예시:
 *   npx tsx scripts/alpha-forward-paper-cli.ts replay --ledger-dir /tmp/fp-test --fixture-file ./fixture.json --json
 *   npx tsx scripts/alpha-forward-paper-cli.ts replay --ledger-dir /tmp/fp-2026 --cache-dir /tmp/gon-stock03-alpha-2024-2026-cache --from 2026-10-01 --to 2026-12-09 --json
 *   npx tsx scripts/alpha-forward-paper-cli.ts verify-chain --ledger-dir /tmp/fp-2026 --json
 *   npx tsx scripts/alpha-forward-paper-cli.ts rebuild-sqlite --ledger-dir /tmp/fp-2026 --json
 *   npx tsx scripts/alpha-forward-paper-cli.ts status --ledger-dir /tmp/fp-2026 --json
 */
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AI_ALPHA_LATEST_SCORES_FILENAME,
  resolveAiAlphaDirInput,
} from '../server/research/ai-alpha-store.ts';
import { compareAsciiLex, type CorporateActionEventRecord } from '../shared/quant/corporate-actions.ts';
import {
  bootstrapForwardPaperRun,
  catchUpForwardPaperThroughDate,
  toCompactYmd,
  toIsoCalendarDate,
} from '../shared/research/alpha-forward-paper-engine.ts';
import {
  rebuildForwardPaperSqliteView,
  recoverForwardPaperTruncatedTails,
  resolveSafeForwardLedgerPaths,
  verifyAiAlphaLatestScoresAgainstForwardChain,
  verifyForwardPaperChain,
  type AiAlphaLatestScoresChainVerificationResult,
  type ForwardChainVerificationReport,
  type RebuildSqliteResult,
  type TailRecoveryResult,
} from '../shared/research/alpha-forward-paper-ledger.ts';
import {
  ForwardPaperError,
  type AlphaForwardPaperConfigInput,
  type ForwardCorporateActionBundle,
  type ForwardGateEvaluationSummary,
  type ForwardPaperAuxEvent,
  type ForwardPortfolioSettlementSummary,
  type ForwardSymbolBarBundle,
  type SettlementSealedPayload,
  type UnverifiedCorporateActionSuspect,
} from '../shared/research/alpha-forward-paper-types.ts';
import { loadStage3ExtendedResearchDataset } from '../shared/research/alpha-2024-2026-strategies.ts';
import type { ResearchDailyBar } from '../shared/research/alpha-2024-2026-types.ts';

export type ForwardPaperCliCommand =
  | 'replay'
  | 'verify-chain'
  | 'rebuild-sqlite'
  | 'recover-tail'
  | 'status';

export interface ParsedForwardPaperCliArgs {
  command: ForwardPaperCliCommand;
  ledgerDir: string;
  fixtureFile?: string;
  cacheDir?: string;
  eventsFile?: string;
  runId: string;
  fromDate?: string;
  toDate?: string;
  expectedConfigSha256?: string;
  allowHistoricalYears: boolean;
  allowAdjustedConflatedReplay: boolean;
  strictDualSeries: boolean;
  quarantineTail: boolean;
  buildSqlite: boolean;
  aiAlphaDir?: string;
  latestScoresFile?: string;
  json: boolean;
}

export interface ForwardOfflineFixturePayload {
  readonly runId?: string;
  readonly startedDate: string;
  readonly evalDates: readonly string[];
  readonly configInput?: AlphaForwardPaperConfigInput;
  readonly symbols: readonly ForwardSymbolBarBundle[];
  readonly corporateActions?: {
    readonly verifiedEvents?: readonly CorporateActionEventRecord[];
    readonly auxEvents?: readonly ForwardPaperAuxEvent[];
  };
  /** B2 테스트/리허설용: 지정된 날짜에서는 직전일 봉인을 건너뛴 것처럼 시뮬레이션하지 않고 해당 날짜 실행 자체를 생략(익일에 MISSED_SEAL_HOLD 유발). */
  readonly skipExecutionDates?: readonly string[];
  readonly allowHistoricalYears?: boolean;
}

export interface ForwardCliReplaySummary {
  readonly ok: boolean;
  readonly command: 'replay';
  readonly runId: string;
  readonly ledgerDir: string;
  readonly startedDate: string;
  readonly lastProcessedDate: string;
  readonly processedStepCount: number;
  readonly settledTradingDays: number;
  readonly missedSealCount: number;
  readonly configFreezeSha256: string;
  readonly chainVerified: boolean;
  readonly recordCount: number;
  readonly headSha256: string | null;
  readonly lifecycleStatus: string;
  readonly rawAdjustedConflated: boolean;
  readonly conflatedReplayWarning: string | null;
  readonly pendingCorporateActions: readonly UnverifiedCorporateActionSuspect[];
  readonly sqlite: RebuildSqliteResult | null;
  readonly gateSummary: ForwardGateEvaluationSummary | null;
  readonly latestSummaries10bp: readonly ForwardPortfolioSettlementSummary[];
  readonly latestSummaries5bp: readonly ForwardPortfolioSettlementSummary[];
}

export interface ForwardCliRecoverTailResult {
  readonly command: 'recover-tail';
  readonly chainTailRecovery: TailRecoveryResult;
  readonly snapshotTailRecovery: TailRecoveryResult;
  readonly corruptTailFiles: readonly string[];
}

export function parseForwardPaperCliArgs(
  argv: readonly string[],
): ParsedForwardPaperCliArgs {
  let command: ForwardPaperCliCommand | null = null;
  let ledgerDir = '';
  let fixtureFile: string | undefined;
  let cacheDir: string | undefined;
  let eventsFile: string | undefined;
  let runId = 'alpha-ab-v1-offline-replay';
  let fromDate: string | undefined;
  let toDate: string | undefined;
  let expectedConfigSha256: string | undefined;
  let allowHistoricalYears = false;
  let allowAdjustedConflatedReplay = false;
  let strictDualSeries = false;
  let quarantineTail = false;
  let buildSqlite = true;
  let aiAlphaDir: string | undefined;
  let latestScoresFile: string | undefined;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const nextVal = (): string => {
      const val = argv[++i];
      if (!val || val.startsWith('--')) {
        throw new Error(`옵션 '${arg}'의 인자 값이 필요합니다.`);
      }
      return val;
    };

    if (
      arg === 'replay' ||
      arg === 'verify-chain' ||
      arg === 'rebuild-sqlite' ||
      arg === 'recover-tail' ||
      arg === 'status'
    ) {
      command = arg;
    } else if (arg === '--replay' || arg === '--dry-run-replay') {
      command = 'replay';
    } else if (arg === '--verify-chain') {
      command = 'verify-chain';
    } else if (arg === '--rebuild-sqlite') {
      command = 'rebuild-sqlite';
    } else if (arg === '--recover-tail') {
      command = 'recover-tail';
    } else if (arg === '--status') {
      command = 'status';
    } else if (arg === '--ledger-dir') {
      ledgerDir = nextVal();
    } else if (arg === '--fixture-file') {
      fixtureFile = nextVal();
    } else if (arg === '--cache-dir') {
      cacheDir = nextVal();
    } else if (arg === '--events-file') {
      eventsFile = nextVal();
    } else if (arg === '--run-id') {
      runId = nextVal();
    } else if (arg === '--from') {
      fromDate = nextVal();
    } else if (arg === '--to') {
      toDate = nextVal();
    } else if (arg === '--expected-config-sha256') {
      expectedConfigSha256 = nextVal();
    } else if (arg === '--allow-historical-years') {
      allowHistoricalYears = true;
    } else if (arg === '--allow-adjusted-conflated-replay') {
      allowAdjustedConflatedReplay = true;
    } else if (arg === '--strict-dual-series') {
      strictDualSeries = true;
    } else if (arg === '--quarantine-tail') {
      quarantineTail = true;
    } else if (arg === '--no-sqlite') {
      buildSqlite = false;
    } else if (arg === '--ai-alpha-dir') {
      aiAlphaDir = nextVal();
    } else if (arg === '--latest-scores-file') {
      latestScoresFile = nextVal();
    } else if (arg === '--json') {
      json = true;
    } else {
      throw new Error(`알 수 없는 CLI 인자입니다: ${arg}`);
    }
  }

  if (!command) {
    throw new Error(
      '실행 명령(replay | verify-chain | rebuild-sqlite | recover-tail | status)을 지정해야 합니다.',
    );
  }
  if (!ledgerDir) {
    throw new Error('--ledger-dir <경로> 옵션이 필수입니다.');
  }
  if (command === 'replay' && !fixtureFile && !cacheDir) {
    throw new Error(
      'replay 명령에는 --fixture-file <JSON> 또는 --cache-dir <캐시경로> 중 하나가 필요합니다.',
    );
  }
  if (command === 'replay' && fixtureFile && cacheDir) {
    throw new Error('--fixture-file과 --cache-dir는 동시에 지정할 수 없습니다.');
  }

  return {
    command,
    ledgerDir,
    fixtureFile,
    cacheDir,
    eventsFile,
    runId,
    fromDate,
    toDate,
    expectedConfigSha256,
    allowHistoricalYears,
    allowAdjustedConflatedReplay,
    strictDualSeries,
    quarantineTail,
    buildSqlite,
    ...(aiAlphaDir !== undefined ? { aiAlphaDir } : {}),
    ...(latestScoresFile !== undefined ? { latestScoresFile } : {}),
    json,
  };
}

function sliceSymbolBundlesUpToDate(
  fullSymbols: ReadonlyMap<string, ForwardSymbolBarBundle>,
  asOfIso: string,
): Map<string, ForwardSymbolBarBundle> {
  const asOfYmd = toCompactYmd(asOfIso);
  const sliced = new Map<string, ForwardSymbolBarBundle>();
  for (const [code, bundle] of fullSymbols.entries()) {
    // 미래 일봉(b.date > asOfYmd)을 물리적으로 제거해 시점 무결성(Point-in-Time)을 100% 강제한다.
    const rawBars = bundle.rawBars.filter((b) => b.date <= asOfYmd);
    const adjustedBars = bundle.adjustedBars.filter((b) => b.date <= asOfYmd);
    if (rawBars.length === 0 && adjustedBars.length === 0) continue;
    sliced.set(code, {
      code: bundle.code,
      name: bundle.name,
      instrumentKind: bundle.instrumentKind,
      rawBars,
      adjustedBars,
    });
  }
  return sliced;
}

function loadCorporateActionsFromJsonFile(
  eventsFile: string | undefined,
): ForwardCorporateActionBundle | undefined {
  if (!eventsFile) return undefined;
  const parsed = JSON.parse(readFileSync(resolve(eventsFile), 'utf8')) as {
    verifiedEvents?: CorporateActionEventRecord[];
    events?: CorporateActionEventRecord[];
    auxEvents?: ForwardPaperAuxEvent[];
  };
  return {
    verifiedEvents: parsed.verifiedEvents ?? parsed.events ?? [],
    auxEvents: parsed.auxEvents ?? [],
  };
}

function loadReplayDatasetFromCacheDir(
  cacheDir: string,
  fromDateOpt?: string,
  toDateOpt?: string,
): {
  startedDate: string;
  evalDates: string[];
  fullSymbols: Map<string, ForwardSymbolBarBundle>;
  allowHistoricalYears: boolean;
  detectedAdjustedOnlyCache: boolean;
} {
  const absCacheDir = resolve(cacheDir);
  let detectedAdjustedOnlyCache = true;
  const manifestPath = join(absCacheDir, 'manifest.json');
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        adjustment?: string;
        hasRawDailySeries?: boolean;
      };
      detectedAdjustedOnlyCache =
        manifest.hasRawDailySeries !== true &&
        (manifest.adjustment === 'adjusted' || manifest.adjustment === undefined);
    } catch {
      detectedAdjustedOnlyCache = true;
    }
  }

  const s3 = loadStage3ExtendedResearchDataset(absCacheDir);
  const allIsoDates = s3.calendarDates.map((d) => toIsoCalendarDate(d));
  const defaultFrom =
    allIsoDates.find((d) => d >= '2026-01-01') ?? allIsoDates[Math.max(0, allIsoDates.length - 60)]!;
  const fromIso = fromDateOpt ? toIsoCalendarDate(fromDateOpt, '--from') : defaultFrom;
  const toIso = toDateOpt
    ? toIsoCalendarDate(toDateOpt, '--to')
    : allIsoDates[allIsoDates.length - 1]!;

  const evalDates = allIsoDates.filter(
    (d) => compareAsciiLex(d, fromIso) >= 0 && compareAsciiLex(d, toIso) <= 0,
  );
  if (evalDates.length < 2) {
    throw new Error(
      `오프라인 캐시 리플레이 구간(${fromIso}..${toIso})에 최소 2거래일(T_0 및 T_1) 이상이 필요합니다(현재 ${evalDates.length}일).`,
    );
  }

  const fullSymbols = new Map<string, ForwardSymbolBarBundle>();
  for (const [code, series] of s3.allAssetsByCode.entries()) {
    const validBars = series.alignedBars.filter(
      (b): b is ResearchDailyBar => b !== null,
    );
    fullSymbols.set(code, {
      code,
      name: series.actualName,
      instrumentKind: series.spec.instrumentKind ?? 'etf',
      rawBars: validBars,
      adjustedBars: validBars,
    });
  }

  const minYear = Number(evalDates[0]!.slice(0, 4));
  return {
    startedDate: evalDates[0]!,
    evalDates,
    fullSymbols,
    allowHistoricalYears: minYear < 2026,
    detectedAdjustedOnlyCache,
  };
}

const WRITER_LOCK_CONFLICT_EXIT_CODE = 75;

export class ForwardLedgerWriterBusyError extends Error {
  readonly code = 'LEDGER_WRITER_BUSY' as const;

  constructor(lockPath: string) {
    super(
      `LEDGER_WRITER_BUSY: 전진 원장 단일 기록자 잠금('${lockPath}')이 이미 다른 프로세스에 의해 점유 중입니다.`,
    );
    this.name = 'ForwardLedgerWriterBusyError';
  }
}

export interface AcquiredLedgerWriterFlock {
  readonly lockPath: string;
  readonly fd: number;
  readonly dev: number;
  readonly ino: number;
  release(): void;
}

/**
 * S3-m5: 원장을 변경하는 모든 명령 진입 시 `paper-forward/.writer.lock`에 비차단 배타 `flock -x -n`을 획득한다.
 * - 심볼릭 링크·특수 파일·타 UID 소유 파일을 즉시 거부하며, 이미 다른 기록자가 점유 중이면 대기 없이 `ForwardLedgerWriterBusyError`(`LEDGER_WRITER_BUSY`)를 던진다.
 */
export function acquireNonBlockingLedgerWriterFlockSync(
  ledgerDir: string,
): AcquiredLedgerWriterFlock {
  const paths = resolveSafeForwardLedgerPaths(ledgerDir, { ensureDir: true });
  const lockPath = paths.writerLockPath;
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const expectedUid =
    typeof process.getuid === 'function' ? process.getuid() : null;

  let fd: number;
  try {
    fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_RDONLY | noFollow, 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    throw new ForwardPaperError(
      'UNSAFE_LEDGER_PATH',
      `원장 단일 기록자 잠금 파일('${lockPath}') 열기에 실패했습니다(${code ?? 'OPEN_FAILED'}).`,
    );
  }

  let transferred = false;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) {
      throw new ForwardPaperError(
        'UNSAFE_LEDGER_PATH',
        `원장 단일 기록자 잠금 경로('${lockPath}')가 단일 일반 파일이 아닙니다.`,
      );
    }
    if (expectedUid !== null && st.uid !== expectedUid) {
      throw new ForwardPaperError(
        'UNSAFE_LEDGER_PATH',
        `원장 단일 기록자 잠금('${lockPath}') 소유자 UID(${st.uid})가 현재 UID(${expectedUid})와 일치하지 않습니다.`,
      );
    }
    try {
      fchmodSync(fd, 0o600);
    } catch {
      // ignore chmod restriction if already 0600
    }

    const flockRes = spawnSync(
      '/usr/bin/flock',
      ['-x', '-n', '-E', String(WRITER_LOCK_CONFLICT_EXIT_CODE), '3'],
      {
        stdio: ['ignore', 'ignore', 'pipe', fd],
        encoding: 'utf8',
      },
    );
    if (flockRes.error || flockRes.status !== 0) {
      throw new ForwardLedgerWriterBusyError(lockPath);
    }

    transferred = true;
    let released = false;
    return {
      lockPath,
      fd,
      dev: Number(st.dev),
      ino: Number(st.ino),
      release: () => {
        if (!released) {
          released = true;
          try {
            closeSync(fd);
          } catch {
            // ignore duplicate close
          }
        }
      },
    };
  } finally {
    if (!transferred) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * 오프라인 리플레이·검증·절단꼬리 복구·SQLite 빌드·상태 조회 CLI 본체를 실행한다.
 */
export function runForwardPaperCli(
  argv: readonly string[],
  writeLine: (line: string) => void = (line) => {
    process.stdout.write(`${line}\n`);
  },
): {
  readonly exitCode: number;
  readonly result:
    | ForwardCliReplaySummary
    | ForwardChainVerificationReport
    | RebuildSqliteResult
    | ForwardCliRecoverTailResult;
} {
  const args = parseForwardPaperCliArgs(argv);

  if (args.command === 'recover-tail') {
    const writerLock = acquireNonBlockingLedgerWriterFlockSync(args.ledgerDir);
    try {
      const rec = recoverForwardPaperTruncatedTails(args.ledgerDir);
      const out: ForwardCliRecoverTailResult = {
        command: 'recover-tail',
        ...rec,
      };
      if (args.json) {
        writeLine(JSON.stringify(out));
      } else {
        writeLine(
          `[recover-tail] chainRecovered=${rec.chainTailRecovery.recovered}(${rec.chainTailRecovery.quarantinedBytes}B) snapshotRecovered=${rec.snapshotTailRecovery.recovered}(${rec.snapshotTailRecovery.quarantinedBytes}B) corruptTailFiles=${rec.corruptTailFiles.length}`,
        );
      }
      return { exitCode: 0, result: out };
    } finally {
      writerLock.release();
    }
  }

  if (args.command === 'verify-chain' || args.command === 'status') {
    const maybeLock = args.quarantineTail
      ? acquireNonBlockingLedgerWriterFlockSync(args.ledgerDir)
      : null;
    try {
      const report = verifyForwardPaperChain(args.ledgerDir, {
        expectedConfigFreezeSha256: args.expectedConfigSha256,
        quarantineTruncatedTail: args.quarantineTail,
      });
      let latestScoresVerification: AiAlphaLatestScoresChainVerificationResult | null = null;
      if (args.latestScoresFile !== undefined || args.aiAlphaDir !== undefined) {
        const scoresPath =
          args.latestScoresFile !== undefined
            ? resolve(args.latestScoresFile)
            : join(resolveAiAlphaDirInput(args.aiAlphaDir), AI_ALPHA_LATEST_SCORES_FILENAME);
        latestScoresVerification = verifyAiAlphaLatestScoresAgainstForwardChain({
          ledgerDir: args.ledgerDir,
          latestScoresFilePath: scoresPath,
        });
      }
      const overallValid =
        report.valid && (latestScoresVerification === null || latestScoresVerification.valid);
      if (args.json) {
        writeLine(
          JSON.stringify({
            command: args.command,
            valid: overallValid,
            errorCode:
              report.errorCode ??
              (latestScoresVerification && !latestScoresVerification.valid
                ? latestScoresVerification.errorCode
                : null),
            tamperedSeq: report.tamperedSeq,
            detail:
              latestScoresVerification && !latestScoresVerification.valid
                ? `${report.detail} | ${latestScoresVerification.detail}`
                : report.detail,
            recordCount: report.recordCount,
            headSha256: report.headSha256,
            configFreezeSha256: report.configFreezeSha256,
            chainTailRecovery: report.chainTailRecovery,
            corruptTailFiles: report.corruptTailFiles,
            status: report.state?.status ?? 'empty',
            startedDate: report.state?.startedDate ?? null,
            latestStepIndex: report.state?.latestStepIndex ?? null,
            settledTradingDays: report.state?.settledTradingDays ?? 0,
            missedSealCount: report.state?.missedSealCount ?? 0,
            consecutiveWitnessMissing: report.state?.consecutiveWitnessMissing ?? 0,
            pendingCorporateActionHolds: report.state
              ? Array.from(report.state.pendingCorporateActionHolds.values())
              : [],
            orphanPreSettlementWarnings: report.state?.orphanPreSettlementWarnings ?? [],
            latestGateSummary: report.state?.latestGateSummary ?? null,
            ...(latestScoresVerification !== null ? { latestScoresVerification } : {}),
          }),
        );
      } else {
        const scoresSuffix =
          latestScoresVerification !== null
            ? ` latestScoresValid=${latestScoresVerification.valid} latestScoresSha=${latestScoresVerification.recomputedSnapshotSha256?.slice(0, 12) ?? 'none'}`
            : '';
        writeLine(
          `[${args.command}] valid=${overallValid} records=${report.recordCount} status=${report.state?.status ?? 'empty'} step=${report.state?.latestStepIndex ?? -1} settledDays=${report.state?.settledTradingDays ?? 0} corruptTails=${report.corruptTailFiles.length}${scoresSuffix} detail=${report.detail}`,
        );
      }
      return { exitCode: overallValid ? 0 : 1, result: report };
    } finally {
      maybeLock?.release();
    }
  }

  if (args.command === 'rebuild-sqlite') {
    const writerLock = acquireNonBlockingLedgerWriterFlockSync(args.ledgerDir);
    try {
      const rebuilt = rebuildForwardPaperSqliteView(args.ledgerDir, {
        expectedConfigFreezeSha256: args.expectedConfigSha256,
      });
      if (args.json) {
        writeLine(JSON.stringify({ command: 'rebuild-sqlite', ...rebuilt }));
      } else {
        writeLine(
          `[rebuild-sqlite] path=${rebuilt.sqlitePath} journal_mode=${rebuilt.journalMode} integrity=${rebuilt.integrityCheck} intents=${rebuilt.intentRowCount} settlements=${rebuilt.settlementRowCount} trades=${rebuilt.tradeRowCount}`,
        );
      }
      return { exitCode: 0, result: rebuilt };
    } finally {
      writerLock.release();
    }
  }

  // command === 'replay'
  const replayWriterLock = acquireNonBlockingLedgerWriterFlockSync(args.ledgerDir);
  try {
  let runId = args.runId;
  let startedDate: string;
  let evalDates: string[];
  let configInput: AlphaForwardPaperConfigInput | undefined;
  let fullSymbols = new Map<string, ForwardSymbolBarBundle>();
  let corporateActions = loadCorporateActionsFromJsonFile(args.eventsFile);
  let skipDates = new Set<string>();
  let allowHist = args.allowHistoricalYears;
  let rawAdjustedConflated = args.allowAdjustedConflatedReplay;

  if (args.fixtureFile) {
    const fixture = JSON.parse(
      readFileSync(resolve(args.fixtureFile), 'utf8'),
    ) as ForwardOfflineFixturePayload;
    if (fixture.runId) runId = fixture.runId;
    startedDate = toIsoCalendarDate(fixture.startedDate, 'fixture.startedDate');
    evalDates = fixture.evalDates.map((d, idx) =>
      toIsoCalendarDate(d, `fixture.evalDates[${idx}]`),
    );
    configInput = fixture.configInput;
    for (const sym of fixture.symbols) {
      fullSymbols.set(sym.code, sym);
    }
    if (fixture.corporateActions) {
      corporateActions = {
        verifiedEvents: [
          ...(corporateActions?.verifiedEvents ?? []),
          ...(fixture.corporateActions.verifiedEvents ?? []),
        ],
        auxEvents: [
          ...(corporateActions?.auxEvents ?? []),
          ...(fixture.corporateActions.auxEvents ?? []),
        ],
      };
    }
    if (fixture.skipExecutionDates) {
      skipDates = new Set(
        fixture.skipExecutionDates.map((d) => toIsoCalendarDate(d)),
      );
    }
    if (fixture.allowHistoricalYears) {
      allowHist = true;
    }
  } else {
    const loaded = loadReplayDatasetFromCacheDir(
      args.cacheDir!,
      args.fromDate,
      args.toDate,
    );
    if (loaded.detectedAdjustedOnlyCache) {
      if (args.strictDualSeries && !args.allowAdjustedConflatedReplay) {
        throw new Error(
          `--strict-dual-series 모드 거부: 지정된 캐시('${args.cacheDir}')는 원시(raw) 일봉 없이 수정주가(adjusted) 단일 시계열만 포함합니다. 오프라인 수정주가 호환 리플레이를 허용하려면 --allow-adjusted-conflated-replay를 사용하세요.`,
        );
      }
      rawAdjustedConflated = true;
    }
    startedDate = loaded.startedDate;
    evalDates = loaded.evalDates;
    fullSymbols = loaded.fullSymbols;
    allowHist = allowHist || loaded.allowHistoricalYears;
  }

  const conflatedReplayWarning = rawAdjustedConflated
    ? '주의(M-2): 오프라인 백테스트 수정주가(adjusted) 단일 캐시를 raw/adjusted 겸용으로 리플레이했습니다(C1 ② adj/raw 괴리 탐지 비가시 및 역산 반올림 1호가 허용 오차 적용; 실전 Slice 3에서는 반드시 원시+수정 이중 스냅샷을 수집함).'
    : null;

  const hasOfflineAiTracks = Boolean(configInput?.aiAlphaTracks?.length);
  const t0Symbols = sliceSymbolBundlesUpToDate(fullSymbols, startedDate);
  const boot = bootstrapForwardPaperRun({
    ledgerDir: args.ledgerDir,
    runId,
    startedDate,
    recordedAtIso: `${startedDate}T18:15:00+09:00`,
    configInput,
    initialSymbolsByCode: t0Symbols,
    corporateActions,
    allowHistoricalReplayYears: allowHist,
    ...(hasOfflineAiTracks
      ? { aiAlphaQuarantineReason: 'OFFLINE_REPLAY_NO_AI_SNAPSHOT' }
      : {}),
  });

  let lastProcessedDate = startedDate;
  let processedStepCount = 1;
  let pendingCorporateActions: readonly UnverifiedCorporateActionSuspect[] = [];

  for (const rawDate of evalDates) {
    const isoDate = toIsoCalendarDate(rawDate);
    if (isoDate === startedDate) continue;
    if (skipDates.has(isoDate)) continue;

    const daySymbols = sliceSymbolBundlesUpToDate(fullSymbols, isoDate);
    const catchUpRes = catchUpForwardPaperThroughDate({
      ledgerDir: args.ledgerDir,
      targetEvalDate: isoDate,
      recordedAtIso: `${isoDate}T18:15:00+09:00`,
      symbolsByCode: daySymbols,
      corporateActions,
      expectedConfig: boot.frozenConfig,
      allowHistoricalReplayYears: allowHist,
      adjustedConflatedReplayTolerance: rawAdjustedConflated,
      ...(hasOfflineAiTracks
        ? { aiAlphaQuarantineReason: 'OFFLINE_REPLAY_NO_AI_SNAPSHOT' }
        : {}),
    });
    const stepRes = catchUpRes.finalStep;

    lastProcessedDate = stepRes.evalDate;
    processedStepCount += catchUpRes.steps.length;

    if (stepRes.status === 'CORP_ACTION_PENDING') {
      pendingCorporateActions = stepRes.pendingCorporateActions;
      break;
    }
    if (
      stepRes.status === 'SETTLED_AND_HALTED' ||
      stepRes.status === 'SETTLED_AND_PAUSED' ||
      stepRes.status === 'COMPLETED_244D'
    ) {
      break;
    }
  }

  const verifiedAfter = verifyForwardPaperChain(args.ledgerDir, {
    expectedConfigFreezeSha256: boot.configFreezeSha256,
    quarantineTruncatedTail: false,
  });

  const sqlite =
    args.buildSqlite && verifiedAfter.valid
      ? rebuildForwardPaperSqliteView(args.ledgerDir, {
          expectedConfigFreezeSha256: boot.configFreezeSha256,
        })
      : null;

  const latestSettlementRec = [...verifiedAfter.records]
    .reverse()
    .find((r) => r.recordType === 'SETTLEMENT_SEALED');
  const latestSettlePayload = latestSettlementRec
    ? (latestSettlementRec.payload as SettlementSealedPayload)
    : null;

  const summary: ForwardCliReplaySummary = {
    ok: verifiedAfter.valid && pendingCorporateActions.length === 0,
    command: 'replay',
    runId,
    ledgerDir: resolve(args.ledgerDir),
    startedDate,
    lastProcessedDate,
    processedStepCount,
    settledTradingDays: verifiedAfter.state?.settledTradingDays ?? 0,
    missedSealCount: verifiedAfter.state?.missedSealCount ?? 0,
    configFreezeSha256: boot.configFreezeSha256,
    chainVerified: verifiedAfter.valid,
    recordCount: verifiedAfter.recordCount,
    headSha256: verifiedAfter.headSha256,
    lifecycleStatus:
      pendingCorporateActions.length > 0
        ? 'corp_action_pending'
        : (verifiedAfter.state?.status ?? 'unknown'),
    rawAdjustedConflated,
    conflatedReplayWarning,
    pendingCorporateActions,
    sqlite,
    gateSummary: verifiedAfter.state?.latestGateSummary ?? null,
    latestSummaries10bp: latestSettlePayload?.summaries10bp ?? [],
    latestSummaries5bp: latestSettlePayload?.summaries5bp ?? [],
  };

  if (args.json) {
    writeLine(JSON.stringify(summary));
  } else {
    const comb10 = summary.latestSummaries10bp.find(
      (s) => s.portfolioId === 'combined_ab_50_50_pension',
    );
    const bm3_10 = summary.latestSummaries10bp.find(
      (s) => s.portfolioId === 'bm3_two_account_no_transfer',
    );
    writeLine(
      `[replay] status=${summary.lifecycleStatus} chainVerified=${summary.chainVerified} settledDays=${summary.settledTradingDays} records=${summary.recordCount} rawAdjustedConflated=${summary.rawAdjustedConflated} AB_10bp_eq=${comb10?.equityWon ?? 100_000_000} BM3_10bp_eq=${bm3_10?.equityWon ?? 100_000_000} sqlite=${sqlite?.journalMode ?? 'skipped'}`,
    );
  }

  return {
    exitCode: summary.ok ? 0 : 1,
    result: summary,
  };
  } finally {
    replayWriterLock.release();
  }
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
    const { exitCode } = runForwardPaperCli(process.argv.slice(2));
    process.exitCode = exitCode;
  } catch (err) {
    const code =
      err instanceof ForwardPaperError
        ? err.code
        : err instanceof ForwardLedgerWriterBusyError
          ? err.code
          : 'CLI_ERROR';
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `${JSON.stringify({ ok: false, errorCode: code, message })}\n`,
    );
    process.exitCode = 1;
  }
}
