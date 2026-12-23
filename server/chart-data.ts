import { z } from 'zod';
import type {
  ChartBarDto,
  ChartFillDto,
  ChartSymbolResponse,
  ChartSymbolSummary,
  ChartSymbolsResponse,
} from '../shared/analyst-chart/contract.ts';
import { resolveConfirmedKrxHours } from '../shared/krx-calendar.ts';
import { addDays, masterCodeSchema, type StoredBar } from '../shared/market-data.ts';
import type {
  PaperAutopilotPositionState,
  PaperAutopilotSignalBook,
} from '../shared/paper-autopilot.ts';
import type { ExchangeNotice } from '../shared/trading-policy.ts';
import {
  captureWindowPriority,
  compareQualifiedDailyRuns,
  isQualifiedRawDailyRun,
  normalizeCanonicalBarDate,
  resolveBarCaptureWindowFromRun,
  resolveMorningBarsCaptureWindow,
  sanitizeConfirmedBars,
  shouldReplaceConfirmedSeries,
  type EffectiveDailyCaptureWindow,
} from './confirmed-bars.ts';
import { seoulDay } from './morning.ts';
import type { Store } from './store.ts';

const CHART_DEFAULT_LIMIT = 250;
const CHART_MAX_LIMIT = 1_000;
const CHART_LOOKBACK_CALENDAR_DAYS = 1_550;
const FAR_FUTURE_CUTOFF_ISO = '9999-12-31T23:59:59.999Z';
const KST_OFFSET_MS = 9 * 60 * 60 * 1_000;

/** `/api/chart/*` 쿼리 검증 오류 (`HTTP 400`). */
export class ChartQueryValidationError extends Error {
  readonly status = 400;
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ChartQueryValidationError';
    this.code = code;
  }
}

const chartSymbolQuerySchema = z.strictObject({
  code: masterCodeSchema,
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.int().min(1).max(CHART_MAX_LIMIT))
    .optional(),
});

const chartSymbolsQuerySchema = z.strictObject({});

/** `GET /api/chart/symbol` 쿼리 파라미터를 `Zod strict` 규칙으로 엄격히 검증한다. */
export function parseChartSymbolQuery(url: URL): { code: string; limit: number } {
  const rawSearch = url.search.startsWith('?') ? url.search.slice(1) : '';
  if (rawSearch.length === 0 || rawSearch.split('&').some(seg => seg.length === 0)) {
    throw new ChartQueryValidationError(
      'INVALID_CHART_QUERY',
      '조회 쿼리 형식을 확인하세요. code(6자리 종목코드)가 필요합니다.',
    );
  }

  const rawRecord: Record<string, string> = {};
  for (const [key, value] of url.searchParams.entries()) {
    if (Object.hasOwn(rawRecord, key)) {
      throw new ChartQueryValidationError(
        'DUPLICATE_QUERY_PARAM',
        '중복된 조회 쿼리 항목이 포함되어 있습니다.',
      );
    }
    rawRecord[key] = value;
  }

  const parsed = chartSymbolQuerySchema.safeParse(rawRecord);
  if (!parsed.success) {
    throw new ChartQueryValidationError(
      'INVALID_CHART_QUERY',
      '입력값을 확인하세요. code는 6자리 영숫자, limit은 1~1000 정수여야 합니다.',
    );
  }

  return {
    code: parsed.data.code,
    limit: parsed.data.limit ?? CHART_DEFAULT_LIMIT,
  };
}

/** `GET /api/chart/symbols` 쿼리 파라미터를 검증한다(알 수 없는 쿼리 키·빈 세그먼트 400 거부). */
export function parseChartSymbolsQuery(url: URL): void {
  const rawSearch = url.search.startsWith('?') ? url.search.slice(1) : '';
  if (rawSearch.length > 0) {
    throw new ChartQueryValidationError(
      'UNKNOWN_QUERY_PARAM',
      '허용되지 않는 조회 쿼리 항목입니다.',
    );
  }
  chartSymbolsQuerySchema.parse({});
}

/** 활성 KIS 모의 계좌 컨텍스트 (클라이언트 입력이 아닌 서버 런타임 상태로만 결정). */
export interface ActiveChartAccountScope {
  configured: boolean;
  mode: string;
  accountFingerprint: string | null | undefined;
}

/** 일봉 시리즈 조회 옵션. */
export interface ResolveChartSeriesOptions {
  nowMs?: number;
  exchangeNotice?: ExchangeNotice;
}

/** 확정 일봉 선택 결과. */
export interface ResolvedChartSeries {
  source: 'daily_run' | 'morning_daily_bars' | 'none';
  bars: StoredBar[];
  asOfDate: string | null;
  barScope: 'prior_confirmed' | 'confirmed_latest' | 'none';
  includesSessionDate: boolean;
  captureWindow?: EffectiveDailyCaptureWindow | null;
  provisional?: boolean;
  reason?: 'not_collected' | 'conflict';
}

function toKstIsoString(rawIso: string): string {
  const ms = Date.parse(rawIso);
  if (!Number.isFinite(ms)) return rawIso;
  const kst = new Date(ms + KST_OFFSET_MS).toISOString();
  return `${kst.slice(0, 23)}+09:00`;
}

function isSessionCloseReached(nowMs: number, kstTodayIso: string, exchangeNotice?: ExchangeNotice): boolean {
  const official = resolveConfirmedKrxHours(kstTodayIso, exchangeNotice);
  if (!official) {
    // 주말·공휴일 등 정규장 개장이 없는 날은 진행 중인 장중 미확정 봉이 없으므로 확정 종가 기준 허용
    return true;
  }
  const closeAtMs = Date.parse(`${kstTodayIso}T${official.close}:00+09:00`);
  return Number.isFinite(closeAtMs) && nowMs >= closeAtMs;
}

function selectConfirmedSeriesForCode(
  code: string,
  morningEntry:
    | {
        bars: readonly StoredBar[];
        meta?: { toDate: string; checkedAt: string; source: 'morning_scan' | 'post_close_sync' | 'manual_sync' };
      }
    | undefined,
  dailyRunsForCode: readonly ReturnType<Store['dailyRuns']>[number][],
  readRunBars: (runId: string) => StoredBar[],
  nowMs: number,
  exchangeNotice?: ExchangeNotice,
): ResolvedChartSeries {
  const kstTodayIso = seoulDay(nowMs);
  const kstTodayCompact = kstTodayIso.replaceAll('-', '');
  const allowSessionDate = isSessionCloseReached(nowMs, kstTodayIso, exchangeNotice);

  let bestBars: StoredBar[] = [];
  let bestSource: 'daily_run' | 'morning_daily_bars' | 'none' = 'none';
  let bestPriority = -1;
  let bestCaptureWindow: EffectiveDailyCaptureWindow | null = null;
  let hadConflict = false;

  if (morningEntry && morningEntry.bars.length > 0) {
    const sanitized = sanitizeConfirmedBars(morningEntry.bars, { beforeDayCompact: kstTodayCompact });
    if (!sanitized.ok) {
      hadConflict = true;
    } else if (sanitized.bars.length > 0) {
      const morningWindow = resolveMorningBarsCaptureWindow({
        bars: sanitized.bars,
        meta: morningEntry.meta,
        matchingDailyRuns: dailyRunsForCode,
        notice: exchangeNotice,
      });
      const morningPriority = captureWindowPriority(morningWindow);
      if (
        shouldReplaceConfirmedSeries(bestBars, sanitized.bars, {
          existingPriority: bestPriority,
          candidatePriority: morningPriority,
        })
      ) {
        bestBars = sanitized.bars;
        bestSource = 'morning_daily_bars';
        bestPriority = morningPriority;
        bestCaptureWindow = morningWindow;
      }
    }
  }

  for (const run of dailyRunsForCode) {
    const rawRunBars = readRunBars(run.id);
    const includeToday = allowSessionDate && run.to >= kstTodayCompact;
    const sanitized = sanitizeConfirmedBars(
      rawRunBars,
      includeToday
        ? { throughDayCompact: kstTodayCompact }
        : { beforeDayCompact: kstTodayCompact },
    );
    if (!sanitized.ok) {
      hadConflict = true;
      continue;
    }
    if (sanitized.bars.length === 0) continue;
    const runWindow = resolveBarCaptureWindowFromRun(run, sanitized.bars.at(-1)!.date, exchangeNotice);
    const runPriority = captureWindowPriority(runWindow);
    if (
      shouldReplaceConfirmedSeries(bestBars, sanitized.bars, {
        existingPriority: bestPriority,
        candidatePriority: runPriority,
      })
    ) {
      bestBars = sanitized.bars;
      bestSource = 'daily_run';
      bestPriority = runPriority;
      bestCaptureWindow = runWindow;
    }
  }

  if (bestBars.length === 0 || bestSource === 'none') {
    return {
      source: 'none',
      bars: [],
      asOfDate: null,
      barScope: 'none',
      includesSessionDate: false,
      captureWindow: null,
      provisional: false,
      reason: hadConflict ? 'conflict' : 'not_collected',
    };
  }

  const lastDate = bestBars.at(-1)!.date;
  const isProvisionalOnly = bestCaptureWindow === 'after_market_provisional';
  const includesSessionDate = !isProvisionalOnly && allowSessionDate && lastDate === kstTodayCompact;
  return {
    source: bestSource,
    bars: bestBars,
    asOfDate: lastDate,
    barScope: isProvisionalOnly ? 'none' : includesSessionDate ? 'confirmed_latest' : 'prior_confirmed',
    includesSessionDate,
    captureWindow: bestCaptureWindow,
    provisional: isProvisionalOnly,
  };
}

/**
 * `server/confirmed-bars.ts` 공용 규칙과 서버 KST 장중·장후 기준일 정책에 따라
 * 지정 종목의 원시(`raw`) 확정 일봉 시계열을 읽기 전용으로 선택한다.
 * 동일 날짜 상이 OHLCV 충돌 시 Fail-Closed(`reason: 'conflict'`)를 반환한다.
 */
export function resolveConfirmedChartSeries(
  store: Store,
  code: string,
  options?: ResolveChartSeriesOptions,
): ResolvedChartSeries {
  const nowMs = options?.nowMs ?? Date.now();
  const kstTodayCompact = seoulDay(nowMs).replaceAll('-', '');
  const morningBarsMap =
    typeof store.morningRecentBarsWithMeta === 'function'
      ? store.morningRecentBarsWithMeta(
          addDays(kstTodayCompact, -CHART_LOOKBACK_CALENDAR_DAYS),
          kstTodayCompact,
          FAR_FUTURE_CUTOFF_ISO,
        )
      : new Map(
          [
            ...store
              .morningRecentBars(
                addDays(kstTodayCompact, -CHART_LOOKBACK_CALENDAR_DAYS),
                kstTodayCompact,
                FAR_FUTURE_CUTOFF_ISO,
              )
              .entries(),
          ].map(([c, bars]) => [c, { bars, meta: undefined }] as const),
        );
  const runs = store
    .dailyRuns()
    .filter(r => r.code === code && isQualifiedRawDailyRun(r))
    .sort((a, b) => compareQualifiedDailyRuns(a, b, options?.exchangeNotice));

  return selectConfirmedSeriesForCode(
    code,
    morningBarsMap.get(code),
    runs,
    runId => store.dailyBars(runId),
    nowMs,
    options?.exchangeNotice,
  );
}

/**
 * 활성 모의 계좌(`accountFingerprint`)로 스코핑된 체결 마커 DTO를 조회한다.
 * - 미연결·비모의 모드·`accountFingerprint` 부재 시 `store.brokerExecutions()`를 호출하지 않고 `[]` 반환(Fail-Closed).
 * - 누적 평균가(`derivedAvgPrice`) 대신 체결 델타 단가(`deltaFilledAmtWon / deltaFilledQty`)만 사용한다.
 * - 화이트리스트 7필드만 새 객체로 직렬화하여 민감·브로커 내부 식별자를 0바이트 차단한다.
 */
export function readScopedChartFills(
  store: Store,
  code: string,
  activeAccount: ActiveChartAccountScope,
): ChartFillDto[] {
  if (
    !activeAccount.configured ||
    activeAccount.mode !== 'paper' ||
    typeof activeAccount.accountFingerprint !== 'string'
  ) {
    return [];
  }
  const fp = activeAccount.accountFingerprint.trim();
  if (fp === '' || fp === 'unconfigured') {
    return [];
  }

  const rows = store.brokerExecutions(fp);
  const fills: ChartFillDto[] = [];
  for (const row of rows) {
    if (row.accountFingerprint !== fp || row.code !== code) continue;
    if (
      !Number.isFinite(row.deltaFilledQty) ||
      !Number.isFinite(row.deltaFilledAmtWon) ||
      row.deltaFilledQty <= 0 ||
      row.deltaFilledAmtWon <= 0
    ) {
      continue;
    }
    const tradeDate = normalizeCanonicalBarDate(row.tradeDate);
    if (!tradeDate) continue;
    const price = row.deltaFilledAmtWon / row.deltaFilledQty;
    if (!Number.isFinite(price) || price <= 0) continue;

    fills.push({
      tradeDate,
      side: row.side === 'sell' ? 'sell' : 'buy',
      price,
      qty: row.deltaFilledQty,
      strategyId: typeof row.strategyId === 'string' && row.strategyId.length > 0 ? row.strategyId : null,
      signalSource:
        typeof row.signalSource === 'string' && row.signalSource.length > 0 ? row.signalSource : null,
      observedAt: toKstIsoString(row.observedAt),
    });
  }
  return fills;
}

function resolveInstrumentName(
  store: Store,
  code: string,
  signalBook?: PaperAutopilotSignalBook | null,
  positions?: readonly PaperAutopilotPositionState[],
): string {
  const fromMaster = store.masterData().instruments.find(item => item.code === code)?.name;
  if (fromMaster) return fromMaster;
  const fromSignalBook = signalBook?.candidates.find(c => c.code === code)?.name;
  if (fromSignalBook) return fromSignalBook;
  const fromPos = positions?.find(p => p.code === code)?.name;
  if (fromPos) return fromPos;
  const fromDemo = store.read().instruments.find(item => item.code === code)?.name;
  if (fromDemo) return fromDemo;
  return code;
}

function computeSignalBookAligned(
  code: string,
  series: ResolvedChartSeries,
  signalBook: PaperAutopilotSignalBook | null | undefined,
): boolean {
  if (
    !signalBook ||
    series.bars.length === 0 ||
    series.asOfDate === null ||
    series.provisional === true ||
    series.captureWindow === 'after_market_provisional'
  ) {
    return false;
  }
  const sbCand = signalBook.candidates.find(c => c.code === code);
  if (!sbCand) return false;
  const sbDate = normalizeCanonicalBarDate(sbCand.asOfDate);
  if (!sbDate) return false;
  let targetBar: StoredBar | undefined;
  if (series.asOfDate === sbDate) {
    targetBar = series.bars.at(-1);
  } else if (
    series.barScope === 'confirmed_latest' &&
    series.bars.length >= 2 &&
    series.bars[series.bars.length - 2]!.date === sbDate
  ) {
    targetBar = series.bars[series.bars.length - 2];
  } else {
    return false;
  }
  return (
    targetBar !== undefined &&
    targetBar.close === sbCand.lastClose &&
    targetBar.low <= sbCand.lastClose &&
    sbCand.lastClose <= targetBar.high
  );
}

function toChartBarDto(bar: StoredBar): ChartBarDto {
  return {
    date: bar.date,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
  };
}

/**
 * `GET /api/chart/symbol` 읽기 전용 응답 페이로드를 조립한다.
 */
export function getChartSymbolPayload(params: {
  store: Store;
  code: string;
  limit: number;
  activeAccount: ActiveChartAccountScope;
  signalBook?: PaperAutopilotSignalBook | null;
  positions?: readonly PaperAutopilotPositionState[];
  nowMs?: number;
  exchangeNotice?: ExchangeNotice;
}): ChartSymbolResponse {
  const { store, code, limit, activeAccount, signalBook, positions, nowMs, exchangeNotice } = params;
  const series = resolveConfirmedChartSeries(store, code, { nowMs, exchangeNotice });
  const name = resolveInstrumentName(store, code, signalBook, positions);
  const fills = readScopedChartFills(store, code, activeAccount);

  if (series.bars.length === 0) {
    return {
      code,
      name,
      source: 'none',
      adjustment: 'raw',
      asOfDate: null,
      barScope: 'none',
      includesSessionDate: false,
      signalBookAligned: false,
      barCount: 0,
      truncated: false,
      unadjustedSplitWarning: false,
      reason: series.reason ?? 'not_collected',
      bars: [],
      fills,
    };
  }

  const truncated = series.bars.length > limit;
  const sliced = truncated ? series.bars.slice(-limit) : series.bars;
  const firstYear = sliced[0]!.date.slice(0, 4);
  const lastYear = sliced.at(-1)!.date.slice(0, 4);
  const unadjustedSplitWarning = sliced.length >= 200 || firstYear !== lastYear;

  return {
    code,
    name,
    source: series.source,
    adjustment: 'raw',
    asOfDate: series.asOfDate,
    barScope: series.barScope,
    includesSessionDate: series.includesSessionDate,
    signalBookAligned: computeSignalBookAligned(code, series, signalBook),
    ...(series.provisional ? { provisional: true } : {}),
    barCount: sliced.length,
    truncated,
    unadjustedSplitWarning,
    bars: sliced.map(toChartBarDto),
    fills,
  };
}

/**
 * `GET /api/chart/symbols` 로컬 저장 확정 일봉 보유 종목 요약 목록을 조립한다.
 */
export function getChartSymbolsPayload(params: {
  store: Store;
  signalBook?: PaperAutopilotSignalBook | null;
  positions?: readonly PaperAutopilotPositionState[];
  nowMs?: number;
  exchangeNotice?: ExchangeNotice;
}): ChartSymbolsResponse {
  const { store, signalBook, positions, nowMs = Date.now(), exchangeNotice } = params;
  const kstTodayCompact = seoulDay(nowMs).replaceAll('-', '');
  const morningBarsMap =
    typeof store.morningRecentBarsWithMeta === 'function'
      ? store.morningRecentBarsWithMeta(
          addDays(kstTodayCompact, -CHART_LOOKBACK_CALENDAR_DAYS),
          kstTodayCompact,
          FAR_FUTURE_CUTOFF_ISO,
        )
      : new Map(
          [
            ...store
              .morningRecentBars(
                addDays(kstTodayCompact, -CHART_LOOKBACK_CALENDAR_DAYS),
                kstTodayCompact,
                FAR_FUTURE_CUTOFF_ISO,
              )
              .entries(),
          ].map(([c, bars]) => [c, { bars, meta: undefined }] as const),
        );

  const runsByCode = new Map<string, ReturnType<Store['dailyRuns']>[number][]>();
  for (const run of store.dailyRuns()) {
    if (!masterCodeSchema.safeParse(run.code).success || !isQualifiedRawDailyRun(run)) continue;
    const list = runsByCode.get(run.code);
    if (list) list.push(run);
    else runsByCode.set(run.code, [run]);
  }
  for (const list of runsByCode.values()) {
    list.sort((a, b) => compareQualifiedDailyRuns(a, b, exchangeNotice));
  }

  const allCodes = new Set<string>([
    ...[...morningBarsMap.keys()].filter(code => masterCodeSchema.safeParse(code).success),
    ...runsByCode.keys(),
  ]);

  const masterNameByCode = new Map(
    store.masterData().instruments.map(inst => [inst.code, inst.name] as const),
  );
  const demoNameByCode = new Map(
    store.read().instruments.map(inst => [inst.code, inst.name] as const),
  );

  const symbols: ChartSymbolSummary[] = [];
  for (const code of allCodes) {
    const series = selectConfirmedSeriesForCode(
      code,
      morningBarsMap.get(code),
      runsByCode.get(code) ?? [],
      runId => store.dailyBars(runId),
      nowMs,
      exchangeNotice,
    );
    if (
      series.bars.length === 0 ||
      series.source === 'none' ||
      series.asOfDate === null ||
      series.barScope === 'none'
    ) {
      continue;
    }
    const name =
      masterNameByCode.get(code) ??
      signalBook?.candidates.find(c => c.code === code)?.name ??
      positions?.find(p => p.code === code)?.name ??
      demoNameByCode.get(code) ??
      code;
    symbols.push({
      code,
      name,
      source: series.source,
      asOfDate: series.asOfDate,
      barCount: series.bars.length,
      barScope: series.barScope,
    });
  }

  symbols.sort((a, b) => b.asOfDate.localeCompare(a.asOfDate) || a.code.localeCompare(b.code));
  return { symbols };
}
