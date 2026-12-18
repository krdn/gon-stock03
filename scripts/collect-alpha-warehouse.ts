/**
 * AI Alpha Engine v1 — Phase 0 PR-0B2 300+종 × 5년+ 물리 분리 PIT 데이터 웨어하우스 수집기.
 *
 * ### 안전 불변식
 * - 상시 운영 라이브 SQLite(`~/.local/share/gon-stock03/data/{workspace,research}.sqlite`)를 `DatabaseSync`나 `fs`로 직접 열지 않는다.
 * - 로컬 서버(`127.0.0.1:4304`) 접근은 순수 읽기 전용 `GET`(`master`, `etf-pdf`, `macro-series`)만 허용하며 `POST`/`PUT`/`DELETE` 및 재기동을 절대 수행하지 않는다.
 * - KIS API(`FHKST03010100`, `FHKST01010900`) 호출 시 모의 전용 `PAPER_KIS_REST_ORIGIN` 불변식을 유지하고 10종목 청크 단위로 `/tmp/gon-stock03-kis.lock`을 획득·즉시 양보한다.
 * - 모든 로그 및 실패 사유 문자열은 `server/redact.ts`의 `redactSensitive`로 마스킹한다.
 * - 가짜(합성) 데이터나 미래 데이터 소급(Look-Ahead)을 절대 생성하지 않는다.
 */
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isKrxHistoricalTradingDay, resolveConfirmedKrxHours } from '../shared/krx-calendar.ts';
import { addDays, masterUrl, type Exchange } from '../shared/market-data.ts';
import { KisClient, PAPER_KIS_REST_ORIGIN } from '../server/kis.ts';

type KisCredentials = NonNullable<ConstructorParameters<typeof KisClient>[0]>;
import { FRED_FIXED_CSV_PATH, FRED_FIXED_ORIGIN } from '../server/macro-history.ts';
import {
  readMicrostructureSpoolSnapshot,
  sharedMicrostructureAggregator,
} from '../server/microstructure-aggregator.ts';
import { redactSensitive } from '../server/redact.ts';
import {
  buildDualTrackUniversePlan,
  buildPitFundamentalRowFromOpenDart,
  buildUniverseSurvivorshipSummary,
  convertKisFlowRowsToPit,
  derivePitQuarterlyUniverseRows,
  enumeratePitQuarters,
  extractVerifiedEtfGraphRows,
  mergeDualDailyBars,
  mergeInvestorFlowRows,
  parseFredCsvToPitMacroRows,
  parseNaverAdjustedChartJson,
  parseNaverTrendPageJson,
  parseNaverUnadjustedPricePageJson,
  type MasterInstrumentCandidateInput,
  type ParsedAdjustedDailyBar,
  type ParsedRawDailyBar,
  type PlannedUniverseSymbol,
} from '../server/research/alpha-warehouse-adapters.ts';
import {
  AlphaWarehouseStore,
  addPitCalendarDays,
  normalizePitIsoDate,
  resolveAlphaWarehouseDbPath,
  type AlphaWarehouseStats,
  type AlphaWarehouseTrack,
  type PitDailyBarDualRow,
  type PitFundamentalRow,
  type WarehouseCollectionRunInput,
  type WarehouseCollectionSource,
} from '../server/research/alpha-warehouse-store.ts';
import { extractZipEntry } from '../server/zip-extract.ts';
import {
  applyKisRecords,
  fetchKisSecretsViaUniversalAuth,
  readMachineAuthConfig,
} from './infisical-dev.ts';
import {
  DEFAULT_KIS_FLOCK_PATH,
  acquireExclusiveKisFlock,
  formatSystemNowAsKstIso,
} from './run-alpha-forward-paper-daily.ts';

/** 기본 수집 시작일 (`5년+` 시계열 확보). */
export const DEFAULT_WAREHOUSE_FROM_DATE = '2021-01-01';
/** 거시 지표(`macro`) 기본 수집 시작일 (장기 이동평균·레짐 워밍업 포함). */
export const DEFAULT_MACRO_FROM_DATE = '2020-01-01';
/** 분기 초 `ADV20` 계산을 위한 일봉 사전 워밍업 일수 (달력일 50일 ≈ ~34거래일). */
export const BARS_WARMUP_CALENDAR_DAYS = 50;
/** 기본 로컬 읽기 전용 API Origin. */
export const DEFAULT_READONLY_API_ORIGIN = 'http://127.0.0.1:4304';
/** FRED 수집 대상 5대 거시 시계열 ID. */
export const WAREHOUSE_MACRO_SERIES_IDS = [
  'SP500',
  'NASDAQCOM',
  'VIXCLS',
  'DGS10',
  'DEXKOUS',
] as const;

export const ALL_WAREHOUSE_SOURCES: readonly WarehouseCollectionSource[] = Object.freeze([
  'universe',
  'bars',
  'flows',
  'fundamentals',
  'macro',
  'etf-graph',
  'microstructure',
]);

/** CLI 파싱 결과 계약. */
export interface CollectAlphaWarehouseCliConfig {
  dbPath: string;
  dryRun: boolean;
  tracks: AlphaWarehouseTrack[];
  fromDate: string;
  toDate: string;
  sources: WarehouseCollectionSource[];
  limit: number | null;
  resume: boolean;
  concurrency: number;
  delayMs: number;
  apiOrigin: string;
  targetTrackSCount: number;
  kisFlowsMaxSymbols: number;
  microstructureSpoolPath?: string;
  help: boolean;
}

/** KIS 읽기 전용 최소 클라이언트 인터페이스 (단위 테스트 모킹 지원). */
export interface WarehouseKisAdapter {
  fetchInvestorDailyFlows: KisClient['fetchInvestorDailyFlows'];
  dailyPage: KisClient['dailyPage'];
  close(): void;
}

/** 수집기 실행 의존성 주입 옵션 (오프라인 단위 테스트 및 실측 공용). */
export interface RunAlphaWarehouseCollectionOptions {
  config: CollectAlphaWarehouseCliConfig;
  transport?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  log?: (line: string) => void;
  kisLockPath?: string;
  skipKisFlock?: boolean;
  resolveSecretsFn?: (env: NodeJS.ProcessEnv) => Promise<{
    kisCredentials: KisCredentials | null;
    openDartApiKey: string | null;
    extraSecrets: string[];
  }>;
  createKisClientFn?: (creds: KisCredentials, transport: typeof fetch) => WarehouseKisAdapter;
}

/** 수집기 실행 결과 요약 계약. */
export interface RunAlphaWarehouseCollectionResult {
  runId: string;
  dryRun: boolean;
  dbPath: string;
  plannedSymbolsCount: number;
  trackSCount: number;
  trackECount: number;
  delistedPlannedCount: number;
  stats: AlphaWarehouseStats | null;
}

function assertSafeLoopbackReadOnlyOrigin(rawOrigin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin.trim());
  } catch {
    throw new Error(`--api-origin 형식이 유효한 URL이 아닙니다('${rawOrigin}').`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`--api-origin은 http/https만 허용됩니다('${rawOrigin}').`);
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error(
      `--api-origin은 로컬 루프백(127.0.0.1 또는 localhost)만 허용됩니다('${parsed.hostname}').`,
    );
  }
  return parsed.origin;
}

/**
 * CLI 인자 배열을 파싱·검증하여 `CollectAlphaWarehouseCliConfig`를 반환한다.
 */
export function parseCollectAlphaWarehouseCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  nowDate: Date = new Date(),
): CollectAlphaWarehouseCliConfig {
  const kstNowIso = formatSystemNowAsKstIso(nowDate);
  const todayKst = kstNowIso.slice(0, 10);

  let explicitDb: string | undefined;
  let dryRun = false;
  let rawTracks = 'S,E';
  let fromDate = DEFAULT_WAREHOUSE_FROM_DATE;
  let toDate = todayKst;
  let rawSources = ALL_WAREHOUSE_SOURCES.join(',');
  let limit: number | null = null;
  let resume = false;
  let concurrency = 8;
  let delayMs = 20;
  let apiOrigin = DEFAULT_READONLY_API_ORIGIN;
  let targetTrackSCount = 230;
  let kisFlowsMaxSymbols = 40;
  let microstructureSpoolPath: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const nextVal = (): string => {
      const val = argv[i + 1];
      if (val === undefined || val.startsWith('--')) {
        throw new Error(`옵션 '${arg}'에 인자값이 필요합니다.`);
      }
      i += 1;
      return val;
    };

    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--resume') {
      resume = true;
    } else if (arg === '--db') {
      explicitDb = nextVal();
    } else if (arg.startsWith('--db=')) {
      explicitDb = arg.slice('--db='.length);
    } else if (arg === '--tracks') {
      rawTracks = nextVal();
    } else if (arg.startsWith('--tracks=')) {
      rawTracks = arg.slice('--tracks='.length);
    } else if (arg === '--from') {
      fromDate = normalizePitIsoDate(nextVal(), '--from');
    } else if (arg.startsWith('--from=')) {
      fromDate = normalizePitIsoDate(arg.slice('--from='.length), '--from');
    } else if (arg === '--to') {
      toDate = normalizePitIsoDate(nextVal(), '--to');
    } else if (arg.startsWith('--to=')) {
      toDate = normalizePitIsoDate(arg.slice('--to='.length), '--to');
    } else if (arg === '--sources') {
      rawSources = nextVal();
    } else if (arg.startsWith('--sources=')) {
      rawSources = arg.slice('--sources='.length);
    } else if (arg === '--limit') {
      const n = Number(nextVal());
      if (!Number.isInteger(n) || n < 1) throw new Error('--limit은 1 이상의 정수여야 합니다.');
      limit = n;
    } else if (arg.startsWith('--limit=')) {
      const n = Number(arg.slice('--limit='.length));
      if (!Number.isInteger(n) || n < 1) throw new Error('--limit은 1 이상의 정수여야 합니다.');
      limit = n;
    } else if (arg === '--concurrency') {
      const n = Number(nextVal());
      if (!Number.isInteger(n) || n < 1 || n > 32) {
        throw new Error('--concurrency는 1~32 범위 정수여야 합니다.');
      }
      concurrency = n;
    } else if (arg.startsWith('--concurrency=')) {
      const n = Number(arg.slice('--concurrency='.length));
      if (!Number.isInteger(n) || n < 1 || n > 32) {
        throw new Error('--concurrency는 1~32 범위 정수여야 합니다.');
      }
      concurrency = n;
    } else if (arg === '--delay-ms') {
      const n = Number(nextVal());
      if (!Number.isInteger(n) || n < 0 || n > 10_000) {
        throw new Error('--delay-ms는 0~10000 범위 정수여야 합니다.');
      }
      delayMs = n;
    } else if (arg.startsWith('--delay-ms=')) {
      const n = Number(arg.slice('--delay-ms='.length));
      if (!Number.isInteger(n) || n < 0 || n > 10_000) {
        throw new Error('--delay-ms는 0~10000 범위 정수여야 합니다.');
      }
      delayMs = n;
    } else if (arg === '--api-origin') {
      apiOrigin = assertSafeLoopbackReadOnlyOrigin(nextVal());
    } else if (arg.startsWith('--api-origin=')) {
      apiOrigin = assertSafeLoopbackReadOnlyOrigin(arg.slice('--api-origin='.length));
    } else if (arg === '--track-s-size') {
      const n = Number(nextVal());
      if (!Number.isInteger(n) || n < 40 || n > 350) {
        throw new Error('--track-s-size는 40~350 범위 정수여야 합니다.');
      }
      targetTrackSCount = n;
    } else if (arg === '--kis-flows-max') {
      const n = Number(nextVal());
      if (!Number.isInteger(n) || n < 0) {
        throw new Error('--kis-flows-max는 0 이상의 정수여야 합니다.');
      }
      kisFlowsMaxSymbols = n;
    } else if (arg === '--microstructure-spool') {
      microstructureSpoolPath = nextVal();
    } else {
      throw new Error(`알 수 없는 CLI 옵션입니다: '${arg}'`);
    }
  }

  if (fromDate > toDate) {
    throw new Error(`--from(${fromDate})이 --to(${toDate})보다 늦을 수 없습니다.`);
  }

  const trackSet = new Set<AlphaWarehouseTrack>();
  for (const token of rawTracks.split(',').map((t) => t.trim().toUpperCase()).filter(Boolean)) {
    if (token === 'S' || token === 'KRX_STOCK_S') {
      trackSet.add('krx_stock_s');
    } else if (token === 'E' || token === 'KRX_ETF_E') {
      trackSet.add('krx_etf_e');
    } else {
      throw new Error(`허용되지 않는 --tracks 값입니다('${token}'; 허용: S, E).`);
    }
  }
  if (trackSet.size === 0) {
    throw new Error('--tracks에 최소 1개 이상의 트랙(S 또는 E)을 지정해야 합니다.');
  }

  const allowedSourcesSet = new Set<string>(ALL_WAREHOUSE_SOURCES);
  const sourceSet = new Set<WarehouseCollectionSource>();
  for (const token of rawSources.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (!allowedSourcesSet.has(token)) {
      throw new Error(
        `허용되지 않는 --sources 값입니다('${token}'; 허용: ${ALL_WAREHOUSE_SOURCES.join(',')}).`,
      );
    }
    sourceSet.add(token as WarehouseCollectionSource);
  }
  if (sourceSet.size === 0) {
    throw new Error('--sources에 최소 1개 이상의 수집 소스를 지정해야 합니다.');
  }

  const dbPath = resolveAlphaWarehouseDbPath({
    dbPath: explicitDb,
    env,
  });

  return {
    dbPath,
    dryRun,
    tracks: [...trackSet],
    fromDate,
    toDate,
    sources: [...sourceSet],
    limit,
    resume,
    concurrency,
    delayMs,
    apiOrigin: assertSafeLoopbackReadOnlyOrigin(apiOrigin),
    targetTrackSCount,
    kisFlowsMaxSymbols,
    microstructureSpoolPath,
    help,
  };
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 기준 종료일(`toIsoDate`) 및 현재 KST 시각(`YYYY-MM-DDTHH:MM:SS+09:00`)으로부터
 * 일봉/수급 확정이 기대되는 최신 KRX 거래일(`YYYY-MM-DD`)을 계산한다 (`--resume` 판정용).
 */
export function resolveLatestCompletedKrxTradingDate(
  toIsoDate: string,
  nowKstIso: string,
): string {
  const nowDate = nowKstIso.slice(0, 10);
  const nowHms = nowKstIso.slice(11, 19).replaceAll(':', '');
  let cursor = normalizePitIsoDate(toIsoDate);
  if (cursor > nowDate) {
    cursor = nowDate;
  }
  // 당일 정규장 마감 시각(일반 15:30, 수능일 등 특별 개장일 16:30) + 10분 정산 버퍼 이전이면 직전 달력일부터 탐색
  const closeHm = resolveConfirmedKrxHours(nowDate)?.close ?? '15:30';
  const settleMins = Number(closeHm.slice(0, 2)) * 60 + Number(closeHm.slice(3, 5)) + 10;
  const settleHms = `${String(Math.floor(settleMins / 60)).padStart(2, '0')}${String(settleMins % 60).padStart(2, '0')}00`;
  if (cursor === nowDate && nowHms < settleHms) {
    cursor = addPitCalendarDays(cursor, -1);
  }
  for (let step = 0; step < 15; step += 1) {
    const year = Number(cursor.slice(0, 4));
    if (year >= 2022 && year <= 2027) {
      if (isKrxHistoricalTradingDay(cursor)) return cursor;
    } else {
      const wd = new Date(`${cursor}T00:00:00Z`).getUTCDay();
      if (wd >= 1 && wd <= 5) return cursor;
    }
    cursor = addPitCalendarDays(cursor, -1);
  }
  return cursor;
}

async function fetchJsonWithTimeout(
  transport: typeof fetch,
  url: string,
  options?: { timeoutMs?: number; headers?: Record<string, string> },
): Promise<unknown> {
  const timeoutMs = options?.timeoutMs ?? 12_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await transport(url, {
      method: 'GET',
      redirect: 'error',
      headers: {
        'User-Agent': 'gon-stock03-alpha-warehouse/1.0',
        Accept: 'application/json, text/plain, */*',
        ...(options?.headers ?? {}),
      },
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} (${new URL(url).pathname})`);
    }
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTextWithTimeout(
  transport: typeof fetch,
  url: string,
  timeoutMs = 15_000,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await transport(url, {
      method: 'GET',
      redirect: 'error',
      headers: {
        'User-Agent': 'gon-stock03-alpha-warehouse/1.0',
      },
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} (${new URL(url).pathname})`);
    }
    return await resp.text();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 로컬 운영 서버(`127.0.0.1:4304`)에 대해 오직 읽기 전용 `GET`만 수행한다.
 * (`POST`/`PUT`/`DELETE` 호출 경로가 코드상 존재하지 않도록 물리 고정.)
 */
async function readOnlyLocalApiGetJson(
  transport: typeof fetch,
  apiOrigin: string,
  apiPathAndQuery: string,
  timeoutMs = 8_000,
): Promise<unknown> {
  const safeOrigin = assertSafeLoopbackReadOnlyOrigin(apiOrigin);
  if (!apiPathAndQuery.startsWith('/api/data/')) {
    throw new Error(`허용되지 않은 로컬 읽기 전용 API 경로입니다('${apiPathAndQuery}').`);
  }
  return fetchJsonWithTimeout(transport, `${safeOrigin}${apiPathAndQuery}`, { timeoutMs });
}

function resolveCandidateAuthCwds(): string[] {
  const cwds = [process.cwd()];
  try {
    const gitCommonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (gitCommonDir) {
      const mainRoot = path.dirname(path.resolve(process.cwd(), gitCommonDir));
      if (!cwds.includes(mainRoot)) cwds.push(mainRoot);
    }
  } catch {
    // ignore
  }
  return cwds;
}

/**
 * 환경변수 및 Infisical Machine Auth로부터 읽기 전용 KIS 자격증명과 `OPENDART_API_KEY`를 안전하게 해석한다.
 */
export async function resolveWarehouseCollectorSecrets(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  kisCredentials: KisCredentials | null;
  openDartApiKey: string | null;
  extraSecrets: string[];
}> {
  const scratchEnv: NodeJS.ProcessEnv = {
    KIS_APP_KEY: env.KIS_APP_KEY,
    KIS_APP_SECRET: env.KIS_APP_SECRET,
    KIS_CANO: env.KIS_CANO,
    KIS_ACNT_PRDT_CD: env.KIS_ACNT_PRDT_CD,
    OPENDART_API_KEY: env.OPENDART_API_KEY,
  };

  const hasKisInEnv = Boolean(
    scratchEnv.KIS_APP_KEY &&
      scratchEnv.KIS_APP_SECRET &&
      scratchEnv.KIS_CANO &&
      scratchEnv.KIS_ACNT_PRDT_CD,
  );
  const hasDartInEnv = Boolean(scratchEnv.OPENDART_API_KEY?.trim());

  if (!hasKisInEnv || !hasDartInEnv) {
    for (const candidateCwd of resolveCandidateAuthCwds()) {
      const auth = readMachineAuthConfig(env, candidateCwd);
      if (auth.kind !== 'ok') continue;
      const secretsRes = await fetchKisSecretsViaUniversalAuth(auth.config);
      if (!secretsRes.ok) continue;
      applyKisRecords(scratchEnv, secretsRes.records);
      for (const rec of secretsRes.records) {
        if (rec.secretKey === 'OPENDART_API_KEY' && rec.secretValue.trim() && !scratchEnv.OPENDART_API_KEY) {
          scratchEnv.OPENDART_API_KEY = rec.secretValue.trim();
        }
      }
      break;
    }
  }

  const kisCredentials =
    scratchEnv.KIS_APP_KEY &&
    scratchEnv.KIS_APP_SECRET &&
    scratchEnv.KIS_CANO &&
    scratchEnv.KIS_ACNT_PRDT_CD
      ? {
          key: scratchEnv.KIS_APP_KEY,
          secret: scratchEnv.KIS_APP_SECRET,
          account: scratchEnv.KIS_CANO,
          product: scratchEnv.KIS_ACNT_PRDT_CD,
        }
      : null;

  const openDartApiKey = scratchEnv.OPENDART_API_KEY?.trim() || null;
  const extraSecrets = [
    kisCredentials?.key,
    kisCredentials?.secret,
    kisCredentials?.account,
    openDartApiKey,
  ].filter((v): v is string => Boolean(v && v.length >= 4));

  return {
    kisCredentials,
    openDartApiKey,
    extraSecrets,
  };
}

async function fetchDwsMasterEnrichment(
  transport: typeof fetch,
): Promise<Map<string, MasterInstrumentCandidateInput>> {
  const map = new Map<string, MasterInstrumentCandidateInput>();
  for (const exchange of ['KOSPI', 'KOSDAQ'] as readonly Exchange[]) {
    const resp = await transport(masterUrl(exchange), { method: 'GET', redirect: 'error' });
    if (!resp.ok) {
      throw new Error(`${exchange} 마스터 ZIP 조회 실패(HTTP ${resp.status})`);
    }
    const zipBuf = Buffer.from(await resp.arrayBuffer());
    const mstBytes = extractZipEntry(zipBuf, `${exchange.toLowerCase()}_code.mst`);
    const text = new TextDecoder('euc-kr', { fatal: true }).decode(mstBytes);
    const tail = exchange === 'KOSPI' ? 227 : 221;
    const flagOffset = exchange === 'KOSPI' ? 60 : 55;

    for (const line of text.split(/\r?\n/)) {
      if (!line || line.length <= 21 + tail) continue;
      const code = line.slice(0, 9).trim();
      if (!/^\d{6}$/.test(code)) continue;
      const name = line.slice(21, -tail).trim();
      const t = line.slice(-tail);
      const group = t.slice(0, 2);
      const basePrice = Number(exchange === 'KOSPI' ? t.slice(41, 50) : t.slice(36, 45));
      const sharesK = Number(exchange === 'KOSPI' ? t.slice(113, 128) : t.slice(108, 123));
      const approxMarketCapKrw =
        Number.isFinite(basePrice) && Number.isFinite(sharesK) && basePrice > 0 && sharesK > 0
          ? Math.round(basePrice * sharesK * 1000)
          : null;
      const liquidation = t[flagOffset + 1] === 'Y';
      const isKospi200 =
        exchange === 'KOSPI' && t[19] !== '0' && t[19] !== 'N' && t[19] !== ' ';
      const isKosdaq150 = exchange === 'KOSDAQ' && t[17] === 'Y';
      map.set(code, {
        code,
        name,
        group,
        kind: group === 'EF' ? 'etf' : 'stock',
        exchange,
        liquidation,
        isKospi200,
        isKosdaq150,
        approxMarketCapKrw,
      });
    }
  }
  return map;
}

async function resolveUniverseSymbols(params: {
  transport: typeof fetch;
  apiOrigin: string;
  tracks: readonly AlphaWarehouseTrack[];
  targetTrackSCount: number;
  limit: number | null;
  safeRedact: (msg: string) => string;
  log: (line: string) => void;
}): Promise<{
  symbols: PlannedUniverseSymbol[];
  masterSourceLabel: string;
}> {
  const byCode = new Map<string, MasterInstrumentCandidateInput>();
  const removedCodes = new Set<string>();
  const sourcesUsed: string[] = [];

  // 1) 127.0.0.1:4304/api/data/master 읽기 전용 GET 우선 조회
  try {
    const localPayload = (await readOnlyLocalApiGetJson(
      params.transport,
      params.apiOrigin,
      '/api/data/master',
      6_000,
    )) as Record<string, unknown>;
    if (Array.isArray(localPayload?.instruments)) {
      for (const item of localPayload.instruments) {
        if (typeof item !== 'object' || item === null) continue;
        const rec = item as Record<string, unknown>;
        const code = typeof rec.code === 'string' ? rec.code.trim() : '';
        const name = typeof rec.name === 'string' ? rec.name.trim() : '';
        if (!/^\d{6}$/.test(code) || !name) continue;
        byCode.set(code, {
          code,
          name,
          group: typeof rec.group === 'string' ? rec.group : undefined,
          kind: typeof rec.kind === 'string' ? rec.kind : undefined,
          exchange: typeof rec.exchange === 'string' ? rec.exchange : undefined,
          liquidation: Boolean(rec.liquidation),
        });
      }
      if (byCode.size > 0) sourcesUsed.push('local_api_master');
    }
    if (Array.isArray(localPayload?.removed)) {
      for (const item of localPayload.removed) {
        if (typeof item === 'object' && item !== null) {
          const code = (item as Record<string, unknown>).code;
          if (typeof code === 'string' && /^\d{6}$/.test(code.trim())) {
            removedCodes.add(code.trim());
          }
        }
      }
    }
  } catch (err) {
    params.log(
      `[universe] 로컬 마스터(${params.apiOrigin}/api/data/master) 미응답 -> 공개 KRX/DWS 마스터 폴백 (${params.safeRedact(err instanceof Error ? err.message : String(err))})`,
    );
  }

  // 2) KOSPI200/KOSDAQ150/시총 순위 보강 및 로컬 API 미응답 시 폴백을 위한 공개 DWS 마스터 조회
  try {
    const dwsMap = await fetchDwsMasterEnrichment(params.transport);
    for (const [code, dwsItem] of dwsMap.entries()) {
      const existing = byCode.get(code);
      if (existing) {
        byCode.set(code, {
          ...existing,
          isKospi200: dwsItem.isKospi200,
          isKosdaq150: dwsItem.isKosdaq150,
          approxMarketCapKrw: dwsItem.approxMarketCapKrw,
        });
      } else {
        byCode.set(code, dwsItem);
      }
    }
    if (dwsMap.size > 0) sourcesUsed.push('dws_public_mst');
  } catch (err) {
    params.log(
      `[universe] 공개 DWS 마스터 ZIP 보강 건너뜀 (${params.safeRedact(err instanceof Error ? err.message : String(err))})`,
    );
  }

  let planned = buildDualTrackUniversePlan({
    masterInstruments: [...byCode.values()],
    removedCodes,
    includeTrackS: params.tracks.includes('krx_stock_s'),
    includeTrackE: params.tracks.includes('krx_etf_e'),
    targetTrackSCount: params.targetTrackSCount,
  });

  if (params.limit !== null && planned.length > params.limit) {
    // --limit 지정 시 선택된 트랙들과 상폐 복원 종목이 균형 있게 포함되도록 슬라이스
    if (params.tracks.length === 2 && params.limit >= 4) {
      const halfS = Math.ceil(params.limit * 0.65);
      const halfE = params.limit - halfS;
      const trackS = planned.filter((s) => s.track === 'krx_stock_s');
      const delistedS = trackS.filter((s) => s.isDelisted);
      const activeS = trackS.filter((s) => !s.isDelisted);
      const pickedS = [...delistedS.slice(0, Math.min(3, halfS)), ...activeS].slice(0, halfS);
      const pickedE = planned.filter((s) => s.track === 'krx_etf_e').slice(0, halfE);
      planned = [...pickedS, ...pickedE];
    } else {
      planned = planned.slice(0, params.limit);
    }
  }

  return {
    symbols: planned,
    masterSourceLabel: sourcesUsed.length > 0 ? sourcesUsed.join('+') : 'frozen_builtin_fallback',
  };
}

async function fetchNaverAdjustedBarsForSymbol(params: {
  transport: typeof fetch;
  code: string;
  fromDate: string;
  toDate: string;
}): Promise<ParsedAdjustedDailyBar[]> {
  const startCompact = params.fromDate.replaceAll('-', '');
  const endCompact = params.toDate.replaceAll('-', '');
  const url = `https://api.stock.naver.com/chart/domestic/item/${params.code}/day?startDateTime=${startCompact}0000&endDateTime=${endCompact}2359`;
  const json = await fetchJsonWithTimeout(params.transport, url, { timeoutMs: 12_000 });
  return parseNaverAdjustedChartJson(json);
}

async function fetchNaverRawBarsForSymbol(params: {
  transport: typeof fetch;
  code: string;
  stopBeforeDate: string;
  delayMs: number;
  maxPages?: number;
}): Promise<ParsedRawDailyBar[]> {
  const pageSize = 60;
  const maxPages = params.maxPages ?? 40;
  const all = new Map<string, ParsedRawDailyBar>();

  for (let page = 1; page <= maxPages; page += 1) {
    const url = `https://m.stock.naver.com/api/stock/${params.code}/price?pageSize=${pageSize}&page=${page}`;
    const json = await fetchJsonWithTimeout(params.transport, url, { timeoutMs: 10_000 });
    const parsed = parseNaverUnadjustedPricePageJson(json);
    if (parsed.length === 0) break;
    for (const row of parsed) {
      all.set(row.date, row);
    }
    const oldestDate = parsed[0]!.date;
    if (oldestDate <= params.stopBeforeDate || parsed.length < pageSize) {
      break;
    }
    if (params.delayMs > 0) {
      await sleepMs(params.delayMs);
    }
  }

  return [...all.values()].sort((a, b) => a.date.localeCompare(b.date));
}

async function fetchNaverTrendFlowsForSymbol(params: {
  transport: typeof fetch;
  code: string;
  stopBeforeDate: string;
  delayMs: number;
  maxPages?: number;
}) {
  const pageSize = 60;
  const maxPages = params.maxPages ?? 40;
  const all = new Map<string, ReturnType<typeof parseNaverTrendPageJson>[number]>();
  let cursorBizDateCompact: string | null = null;
  let prevOldestDate: string | null = null;

  for (let page = 1; page <= maxPages; page += 1) {
    const bizQuery = cursorBizDateCompact ? `&bizdate=${cursorBizDateCompact}` : '';
    const url = `https://m.stock.naver.com/api/stock/${params.code}/trend?pageSize=${pageSize}${bizQuery}`;
    const json = await fetchJsonWithTimeout(params.transport, url, { timeoutMs: 10_000 });
    const parsed = parseNaverTrendPageJson(params.code, json);
    if (parsed.length === 0) break;
    for (const row of parsed) {
      all.set(row.date, row);
    }
    const oldestDate = parsed[0]!.date;
    if (
      oldestDate <= params.stopBeforeDate ||
      (prevOldestDate !== null && oldestDate >= prevOldestDate) ||
      !Array.isArray(json) ||
      json.length < pageSize
    ) {
      break;
    }
    prevOldestDate = oldestDate;
    cursorBizDateCompact = addPitCalendarDays(oldestDate, -1).replaceAll('-', '');
    if (params.delayMs > 0) {
      await sleepMs(params.delayMs);
    }
  }

  return [...all.values()].sort((a, b) => a.date.localeCompare(b.date));
}

async function fetchKisRawBarsForSymbol(params: {
  kis: WarehouseKisAdapter;
  code: string;
  fromDate: string;
  toDate: string;
}): Promise<ParsedRawDailyBar[]> {
  const fromYmd = params.fromDate.replaceAll('-', '');
  const toYmd = params.toDate.replaceAll('-', '');
  const byDate = new Map<string, ParsedRawDailyBar>();
  let cur = fromYmd;
  while (cur <= toYmd) {
    const chunkEnd = [addDays(cur, 127), toYmd].sort()[0]!;
    const page = await params.kis.dailyPage(
      {
        id: randomUUID(),
        code: params.code,
        from: fromYmd,
        to: toYmd,
        adjustment: 'raw',
      },
      cur,
      chunkEnd,
    );
    for (const b of page) {
      const date = normalizePitIsoDate(b.date);
      byDate.set(date, {
        date,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      });
    }
    cur = addDays(chunkEnd, 1);
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  const runners = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      await worker(items[idx]!, idx);
    }
  });
  await Promise.all(runners);
}

async function withOptionalKisChunkLock<T>(
  skipLock: boolean,
  lockPath: string,
  work: () => Promise<T>,
): Promise<T> {
  if (skipLock) {
    return work();
  }
  const handle = await acquireExclusiveKisFlock({
    lockPath,
    timeoutMs: 30_000,
  });
  try {
    return await work();
  } finally {
    await handle.release();
  }
}

type OpenDartStatusCheck =
  | { kind: 'ok' }
  | { kind: 'empty' }
  | { kind: 'abort_source'; code: string; isRateLimit: boolean; reason: string }
  | { kind: 'symbol_error'; code: string; reason: string };

/**
 * OpenDART JSON 응답의 `status` 코드를 판별한다(`M3`).
 * - `'000'`: 정상 응답
 * - `'013'`: 조회된 데이터 없음 (정상 empty)
 * - `'020'`(요청 제한 초과), `'010'`/`'011'`(키 오류), `'800'`(시스템 점검): 즉시 실패 기록 및 잔여 호출 중단
 * - 그 외 모든 비정상/누락 코드: `symbol_error` 실패 처리 (`NULL` 행을 정상 적재하지 않음)
 */
export function classifyOpenDartResponseStatus(
  payload: Record<string, unknown>,
  endpointLabel: string,
): OpenDartStatusCheck {
  const status = typeof payload.status === 'string' ? payload.status.trim() : '';
  const message = typeof payload.message === 'string' ? payload.message.trim() : '';
  if (status === '000') {
    return { kind: 'ok' };
  }
  if (status === '013') {
    return { kind: 'empty' };
  }
  const detail = message ? `${status || 'MISSING_STATUS'}(${message})` : status || 'MISSING_STATUS';
  if (status === '020') {
    return {
      kind: 'abort_source',
      code: '020',
      isRateLimit: true,
      reason: `opendart_rate_limited(${endpointLabel}): ${detail}`,
    };
  }
  if (status === '010' || status === '011' || status === '800') {
    return {
      kind: 'abort_source',
      code: status,
      isRateLimit: false,
      reason: `opendart_global_error(${endpointLabel}): ${detail}`,
    };
  }
  return {
    kind: 'symbol_error',
    code: status || 'MISSING_STATUS',
    reason: `opendart_api_error(${endpointLabel}): ${detail}`,
  };
}

/**
 * OpenDART 금액/주식수 문자열을 숫자로 안전하게 파싱한다.
 * 빈 문자열(`""`)·공백·`"-"`은 `Number("") === 0` 오파싱을 막기 위해 `null`을 반환한다.
 */
export function parseOpenDartAmount(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/,/g, '').trim();
  if (cleaned === '' || cleaned === '-' || cleaned === '—') return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

export interface OpenDartParsedAccountMetrics {
  revenueCurrent: number | null;
  revenuePrior: number | null;
  netIncomeCurrent: number | null;
  netIncomePrior: number | null;
  netIncomeCumulative: number | null;
  totalEquity: number | null;
  latestRceptNoDate: string | null;
}

/**
 * OpenDART 주요계정 행 목록에서 `CFS`(연결) 우선으로 핵심 재무 항목을 추출한다.
 * `CFS` 행이 하나라도 있으면 `OFS`(개별) 행과 절대 혼용하지 않아 금융사 등에서 자본총계가 덮어쓰이는 버그를 차단한다.
 */
export function extractOpenDartAccountMetrics(
  acntList: readonly Record<string, unknown>[],
): OpenDartParsedAccountMetrics {
  const hasCfs = acntList.some((r) => typeof r.fs_div === 'string' && r.fs_div.trim() === 'CFS');
  const scoped = hasCfs
    ? acntList.filter((r) => typeof r.fs_div === 'string' && r.fs_div.trim() === 'CFS')
    : acntList;

  let revenueCurrent: number | null = null;
  let revenuePrior: number | null = null;
  let netIncomeCurrent: number | null = null;
  let netIncomePrior: number | null = null;
  let netIncomeCumulative: number | null = null;
  let totalEquity: number | null = null;
  let latestRceptNoDate: string | null = null;

  for (const aRec of scoped) {
    const rceptNo = typeof aRec.rcept_no === 'string' ? aRec.rcept_no.trim() : '';
    if (/^\d{8}/.test(rceptNo)) {
      const dt = rceptNo.slice(0, 8);
      if (latestRceptNoDate === null || dt > latestRceptNoDate) {
        latestRceptNoDate = dt;
      }
    }

    const accountNm = typeof aRec.account_nm === 'string' ? aRec.account_nm.trim() : '';
    const curAmt = parseOpenDartAmount(aRec.thstrm_amount);
    const prevAmt = parseOpenDartAmount(aRec.frmtrm_amount);
    const addAmt = parseOpenDartAmount(aRec.thstrm_add_amount);

    if (accountNm === '매출액' || accountNm === '영업수익') {
      if (curAmt !== null && revenueCurrent === null) revenueCurrent = curAmt;
      if (prevAmt !== null && revenuePrior === null) revenuePrior = prevAmt;
    } else if (
      (accountNm === '당기순이익' || accountNm.includes('당기순이익')) &&
      !accountNm.includes('비지배')
    ) {
      if (curAmt !== null && netIncomeCurrent === null) netIncomeCurrent = curAmt;
      if (prevAmt !== null && netIncomePrior === null) netIncomePrior = prevAmt;
      if (addAmt !== null && netIncomeCumulative === null) netIncomeCumulative = addAmt;
    } else if (accountNm === '자본총계') {
      if (curAmt !== null && totalEquity === null) totalEquity = curAmt;
    }
  }

  return {
    revenueCurrent,
    revenuePrior,
    netIncomeCurrent,
    netIncomePrior,
    netIncomeCumulative,
    totalEquity,
    latestRceptNoDate,
  };
}

interface PeriodicFilingEntry {
  rceptDt: string;
  bsnsYear: string;
  reprtCode: string;
}

/**
 * `list.json` 정기공시 응답에서 `(bsnsYear, reprtCode)`당 **최신 `rcept_dt` 1건**만 선택한다.
 * OpenDART `fnlttSinglAcnt`/`fnlttMultiAcnt`는 최신 정정 반영본을 반환하므로,
 * 원공시 `rcept_dt`에 정정 수치가 매핑되는 Look-ahead 위험을 제거하고 중복 호출을 방지한다.
 */
export function selectLatestPeriodicFilings(
  listArr: readonly unknown[],
): PeriodicFilingEntry[] {
  const byPeriod = new Map<string, PeriodicFilingEntry>();
  for (const item of listArr) {
    if (typeof item !== 'object' || item === null) continue;
    const rec = item as Record<string, unknown>;
    const rceptDt = typeof rec.rcept_dt === 'string' ? rec.rcept_dt.trim() : '';
    const reportNm = typeof rec.report_nm === 'string' ? rec.report_nm.trim() : '';
    if (!/^\d{8}$/.test(rceptDt)) continue;
    if (!/(사업보고서|반기보고서|분기보고서)/.test(reportNm)) continue;

    const ymMatch = /\((\d{4})\.(\d{2})\)/.exec(reportNm);
    if (!ymMatch) continue;
    const bsnsYear = ymMatch[1]!;
    const month = ymMatch[2]!;
    const reprtCode =
      month === '03'
        ? '11013'
        : month === '06'
          ? '11012'
          : month === '09'
            ? '11014'
            : '11011';

    const key = `${bsnsYear}:${reprtCode}`;
    const existing = byPeriod.get(key);
    if (!existing || rceptDt > existing.rceptDt) {
      byPeriod.set(key, { rceptDt, bsnsYear, reprtCode });
    }
  }
  return Array.from(byPeriod.values()).sort((a, b) => a.rceptDt.localeCompare(b.rceptDt));
}

function findLatestBarOnOrBefore(
  bars: readonly PitDailyBarDualRow[],
  isoDate: string,
): PitDailyBarDualRow | null {
  let lo = 0;
  let hi = bars.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid]!.date <= isoDate) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  while (best >= 0) {
    const bar = bars[best]!;
    if (bar.rawC !== null && Number.isFinite(bar.rawC) && bar.rawC > 0) {
      return bar;
    }
    best -= 1;
  }
  return null;
}

function toIsoDateFromYmd(ymd: string): string {
  return `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
}

function reprtCodeToPeriodSuffix(reprtCode: string): 'FY' | 'Q1' | 'Q2' | 'Q3' {
  switch (reprtCode) {
    case '11011':
      return 'FY';
    case '11013':
      return 'Q1';
    case '11012':
      return 'Q2';
    case '11014':
      return 'Q3';
    default:
      return 'FY';
  }
}

function computeAnnualizedOpenDartNetIncome(
  reprtCode: string,
  metrics: OpenDartParsedAccountMetrics,
): number | null {
  if (reprtCode === '11011') return metrics.netIncomeCurrent;
  if (reprtCode === '11013') {
    return metrics.netIncomeCurrent !== null ? metrics.netIncomeCurrent * 4 : null;
  }
  if (reprtCode === '11012') {
    if (metrics.netIncomeCumulative !== null) return metrics.netIncomeCumulative * 2;
    return metrics.netIncomeCurrent !== null ? metrics.netIncomeCurrent * 4 : null;
  }
  if (metrics.netIncomeCumulative !== null) return (metrics.netIncomeCumulative * 4) / 3;
  return metrics.netIncomeCurrent !== null ? metrics.netIncomeCurrent * 4 : null;
}

/**
 * 요청 시작 시각을 최소 `minIntervalMs` 간격으로 직렬화해 동시 워커 버스트를 방지한다(`n4`).
 */
export function createSerialRatePacer(
  minIntervalMs: number,
  options: { nowMs?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): {
  acquire: () => Promise<void>;
  cooldown: (extraMs: number) => void;
} {
  const interval = Math.max(0, Math.floor(minIntervalMs));
  const nowMs = options.nowMs ?? (() => Date.now());
  const sleep = options.sleep ?? sleepMs;
  let nextAllowedMs = 0;
  let chain: Promise<void> = Promise.resolve();

  return {
    acquire: async () => {
      if (interval <= 0 && nextAllowedMs <= 0) return;
      const ticket = chain.then(async () => {
        const now = nowMs();
        const waitMs = Math.max(0, nextAllowedMs - now);
        if (waitMs > 0) {
          await sleep(waitMs);
        }
        nextAllowedMs = Math.max(nowMs(), nextAllowedMs) + interval;
      });
      chain = ticket.catch(() => {});
      await ticket;
    },
    cooldown: (extraMs: number) => {
      if (extraMs <= 0) return;
      nextAllowedMs = Math.max(nextAllowedMs, nowMs() + Math.floor(extraMs));
    },
  };
}

/**
 * `--resume` 모드에서 종목의 `stockTotqySttus` 재조회를 생략해도 안전한지 판정한다(`m1`).
 * `pbr` 1행 보유만으로 스킵하면 부분 실패 시 결손이 영구 고착되므로,
 * 사업/반기(11011/11012) 및 이후 분기 공시 중 시총 결합 가능한 모든 행의 `per`/`pbr` 충족 여부를 검증한다.
 */
export function shouldSkipStockShareQueriesOnResume(params: {
  existingRows: readonly PitFundamentalRow[];
  filings: readonly PeriodicFilingEntry[];
  corpCode: string;
  endDe: string;
  accountsByCorpPeriod: ReadonlyMap<string, Record<string, unknown>[]>;
  hasBarOnOrBefore: (isoDate: string) => boolean;
}): boolean {
  if (params.existingRows.length === 0) return false;

  const existingByKey = new Map<string, PitFundamentalRow>();
  for (const row of params.existingRows) {
    existingByKey.set(`${row.filingDate}|${row.fiscalPeriod}`, row);
  }

  let earliestShareRceptDt: string | null = null;
  const resolvedFilings: Array<{
    filing: PeriodicFilingEntry;
    effectiveRceptDt: string;
    metrics: OpenDartParsedAccountMetrics;
  }> = [];

  for (const filing of params.filings) {
    const acntRows = params.accountsByCorpPeriod.get(
      `${params.corpCode}:${filing.bsnsYear}:${filing.reprtCode}`,
    );
    if (!acntRows || acntRows.length === 0) continue;
    const metrics = extractOpenDartAccountMetrics(acntRows);
    const effectiveRceptDt =
      metrics.latestRceptNoDate !== null && metrics.latestRceptNoDate > filing.rceptDt
        ? metrics.latestRceptNoDate
        : filing.rceptDt;
    if (effectiveRceptDt > params.endDe) continue;

    if (filing.reprtCode === '11011' || filing.reprtCode === '11012') {
      if (earliestShareRceptDt === null || effectiveRceptDt < earliestShareRceptDt) {
        earliestShareRceptDt = effectiveRceptDt;
      }
    }
    resolvedFilings.push({ filing, effectiveRceptDt, metrics });
  }

  if (earliestShareRceptDt === null) return false;

  let checkedCount = 0;
  for (const item of resolvedFilings) {
    const isSharePeriod =
      item.filing.reprtCode === '11011' || item.filing.reprtCode === '11012';
    if (!isSharePeriod && item.effectiveRceptDt < earliestShareRceptDt) {
      continue;
    }

    const niAnn = computeAnnualizedOpenDartNetIncome(item.filing.reprtCode, item.metrics);
    const needsPbr = item.metrics.totalEquity !== null && item.metrics.totalEquity > 0;
    const needsPer = niAnn !== null && niAnn > 0;
    if (!needsPbr && !needsPer) continue;

    const filingIso = toIsoDateFromYmd(item.effectiveRceptDt);
    const fiscalPeriod = `${item.filing.bsnsYear}${reprtCodeToPeriodSuffix(item.filing.reprtCode)}`;
    const existing = existingByKey.get(`${filingIso}|${fiscalPeriod}`);
    const satisfied =
      existing !== undefined &&
      (!needsPbr || existing.pbr !== null) &&
      (!needsPer || existing.per !== null);

    if (!satisfied) {
      // 공시일 이전 일봉이 없는 상장 전 공시는 시총 계산이 구조적으로 불가하므로 결손으로 보지 않는다.
      if (!params.hasBarOnOrBefore(filingIso)) continue;
      return false;
    }
    checkedCount += 1;
  }

  return checkedCount > 0;
}

async function collectOpenDartFundamentals(params: {
  store: AlphaWarehouseStore;
  transport: typeof fetch;
  openDartApiKey: string;
  symbols: readonly PlannedUniverseSymbol[];
  fromDate: string;
  toDate: string;
  runId: string;
  nowIso: () => string;
  safeRedact: (msg: string) => string;
  concurrency?: number;
  delayMs?: number;
  resume?: boolean;
  log?: (line: string) => void;
}): Promise<number> {
  const stockSymbols = params.symbols.filter((s) => s.track === 'krx_stock_s');
  if (stockSymbols.length === 0) return 0;
  const log = params.log ?? (() => {});
  const delayMs = params.delayMs ?? 0;
  // OpenDART 분당 요청 제한(~1,000 req/min) 및 버스트 ECONNRESET 방지를 위해 동시성 2·최소 간격 적용
  const stockConcurrency = Math.min(2, Math.max(1, params.concurrency ?? 2));

  // 1) OpenDART corpCode 매핑 조회 (ZIP 또는 테스트용 XML 텍스트 지원)
  const corpUrl = `https://opendart.fss.or.kr/api/corpCode.xml?crtfc_key=${encodeURIComponent(params.openDartApiKey)}`;
  const resp = await params.transport(corpUrl, { method: 'GET', redirect: 'error' });
  if (!resp.ok) {
    throw new Error(`OpenDART corpCode 조회 실패(HTTP ${resp.status})`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  let xmlText: string;
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b) {
    // OpenDART CORPCODE.xml은 전 상장·비상장 법인(~11만 건) 포함으로 해제 크기가 ~30MB 이상이다.
    xmlText = extractZipEntry(buf, 'CORPCODE.xml', {
      maxArchiveBytes: 16 * 1024 * 1024,
      maxEntryBytes: 64 * 1024 * 1024,
      maxTotalBytes: 64 * 1024 * 1024,
      maxEntries: 4,
    }).toString('utf8');
  } else {
    xmlText = buf.toString('utf8');
  }

  // corpCode.xml이 오류 XML/JSON(<status>010</status> 등)으로 반환된 경우 즉시 실패 처리
  const xmlStatusMatch = /<status>\s*([0-9]{3})\s*<\/status>/.exec(xmlText);
  if (xmlStatusMatch && xmlStatusMatch[1] !== '000') {
    const xmlMsgMatch = /<message>\s*([^<]+)\s*<\/message>/.exec(xmlText);
    throw new Error(
      `opendart_corp_code_error: ${xmlStatusMatch[1]}${xmlMsgMatch ? `(${xmlMsgMatch[1].trim()})` : ''}`,
    );
  }

  const corpCodeByStock = new Map<string, string>();
  const listRegex = /<list>([\s\S]*?)<\/list>/g;
  let match: RegExpExecArray | null;
  while ((match = listRegex.exec(xmlText)) !== null) {
    const block = match[1]!;
    const corpMatch = /<corp_code>\s*([0-9]{8})\s*<\/corp_code>/.exec(block);
    const stockMatch = /<stock_code>\s*([0-9]{6})\s*<\/stock_code>/.exec(block);
    if (corpMatch && stockMatch) {
      corpCodeByStock.set(stockMatch[1]!, corpMatch[1]!);
    }
  }

  const bgnDe = params.fromDate.replaceAll('-', '');
  const endDe = params.toDate.replaceAll('-', '');

  const plannedByCode = new Map<
    string,
    { sym: PlannedUniverseSymbol; corpCode: string; startedAt: string; filings: PeriodicFilingEntry[] }
  >();
  let listAborted: Extract<OpenDartStatusCheck, { kind: 'abort_source' }> | null = null;

  // 2) 종목별 정기공시 목록(`list.json`) 순차 조회 (020/010 즉시 중단 보장)
  for (let idx = 0; idx < stockSymbols.length; idx += 1) {
    const sym = stockSymbols[idx]!;
    const startedAt = params.nowIso();
    const corpCode = corpCodeByStock.get(sym.code);
    if (!corpCode) {
      params.store.recordCollectionRun({
        runId: params.runId,
        sourceName: 'fundamentals',
        code: sym.code,
        fromDate: params.fromDate,
        toDate: params.toDate,
        status: 'skipped',
        rowsWritten: 0,
        reason: 'opendart_corp_code_not_found',
        startedAt,
        finishedAt: params.nowIso(),
      });
      continue;
    }

    try {
      const listUrl =
        `https://opendart.fss.or.kr/api/list.json?crtfc_key=${encodeURIComponent(params.openDartApiKey)}` +
        `&corp_code=${corpCode}&bgn_de=${bgnDe}&end_de=${endDe}&pblntf_ty=A&page_count=100`;
      const listJson = (await fetchJsonWithTimeout(params.transport, listUrl)) as Record<
        string,
        unknown
      >;
      const listStatus = classifyOpenDartResponseStatus(listJson, 'list.json');
      if (listStatus.kind === 'empty') {
        params.store.recordCollectionRun({
          runId: params.runId,
          sourceName: 'fundamentals',
          code: sym.code,
          fromDate: params.fromDate,
          toDate: params.toDate,
          status: 'skipped',
          rowsWritten: 0,
          reason: 'no_periodic_filings_in_range(013)',
          startedAt,
          finishedAt: params.nowIso(),
        });
        continue;
      }
      if (listStatus.kind === 'abort_source') {
        listAborted = listStatus;
        params.store.recordCollectionRun({
          runId: params.runId,
          sourceName: 'fundamentals',
          code: sym.code,
          fromDate: params.fromDate,
          toDate: params.toDate,
          status: 'failed',
          rowsWritten: 0,
          reason: params.safeRedact(listStatus.reason),
          startedAt,
          finishedAt: params.nowIso(),
        });
        if (idx + 1 < stockSymbols.length) {
          params.store.recordCollectionRun({
            runId: params.runId,
            sourceName: 'fundamentals',
            code: null,
            fromDate: params.fromDate,
            toDate: params.toDate,
            status: 'failed',
            rowsWritten: 0,
            reason: params.safeRedact(
              `${listStatus.isRateLimit ? 'rate_limited' : 'aborted'}_remaining_${stockSymbols.length - idx - 1}_symbols(${listStatus.code})`,
            ),
            startedAt: params.nowIso(),
            finishedAt: params.nowIso(),
          });
        }
        break;
      }
      if (listStatus.kind === 'symbol_error') {
        throw new Error(listStatus.reason);
      }

      const listArr = Array.isArray(listJson.list) ? listJson.list : [];
      const filings = selectLatestPeriodicFilings(listArr);
      if (filings.length === 0) {
        params.store.recordCollectionRun({
          runId: params.runId,
          sourceName: 'fundamentals',
          code: sym.code,
          fromDate: params.fromDate,
          toDate: params.toDate,
          status: 'skipped',
          rowsWritten: 0,
          reason: 'no_periodic_filings_matched',
          startedAt,
          finishedAt: params.nowIso(),
        });
        continue;
      }
      plannedByCode.set(sym.code, { sym, corpCode, startedAt, filings });
    } catch (err) {
      params.store.recordCollectionRun({
        runId: params.runId,
        sourceName: 'fundamentals',
        code: sym.code,
        fromDate: params.fromDate,
        toDate: params.toDate,
        status: 'failed',
        rowsWritten: 0,
        reason: params.safeRedact(err instanceof Error ? err.message : String(err)),
        startedAt,
        finishedAt: params.nowIso(),
      });
    }

    if ((idx + 1) % 50 === 0 || idx + 1 === stockSymbols.length) {
      log(`[fundamentals] list.json 진행 ${idx + 1}/${stockSymbols.length} (유효=${plannedByCode.size})`);
    }
    if (delayMs > 0 && idx + 1 < stockSymbols.length) {
      await sleepMs(delayMs);
    }
  }

  // 3) `(bsnsYear, reprtCode)` 단위 주요계정 조회 (1건: fnlttSinglAcnt, 2~100건: fnlttMultiAcnt 배치)
  const periodTargets = new Map<
    string,
    Array<{ code: string; corpCode: string; filing: PeriodicFilingEntry }>
  >();
  for (const plan of plannedByCode.values()) {
    for (const filing of plan.filings) {
      const pKey = `${filing.bsnsYear}:${filing.reprtCode}`;
      const bucket = periodTargets.get(pKey) ?? [];
      bucket.push({ code: plan.sym.code, corpCode: plan.corpCode, filing });
      periodTargets.set(pKey, bucket);
    }
  }

  const accountsByCorpPeriod = new Map<string, Record<string, unknown>[]>();
  let globalAbort: Extract<OpenDartStatusCheck, { kind: 'abort_source' }> | null = listAborted;
  const sortedPeriodKeys = Array.from(periodTargets.keys()).sort();

  if (globalAbort === null) {
    let acntCalls = 0;
    for (const pKey of sortedPeriodKeys) {
      if (globalAbort !== null) break;
      const [bsnsYear, reprtCode] = pKey.split(':') as [string, string];
      const targets = periodTargets.get(pKey)!;
      const BATCH_SIZE = 100;
      for (let off = 0; off < targets.length; off += BATCH_SIZE) {
        const batch = targets.slice(off, off + BATCH_SIZE);
        const isMulti = batch.length > 1;
        const endpoint = isMulti ? 'fnlttMultiAcnt.json' : 'fnlttSinglAcnt.json';
        const corpParam = batch.map((t) => t.corpCode).join(',');
        const acntUrl =
          `https://opendart.fss.or.kr/api/${endpoint}?crtfc_key=${encodeURIComponent(params.openDartApiKey)}` +
          `&corp_code=${encodeURIComponent(corpParam)}&bsns_year=${bsnsYear}&reprt_code=${reprtCode}`;
        acntCalls += 1;
        try {
          const acntJson = (await fetchJsonWithTimeout(params.transport, acntUrl)) as Record<
            string,
            unknown
          >;
          const acntStatus = classifyOpenDartResponseStatus(acntJson, endpoint);
          if (acntStatus.kind === 'empty') {
            continue;
          }
          if (acntStatus.kind === 'abort_source') {
            globalAbort = acntStatus;
            break;
          }
          if (acntStatus.kind === 'symbol_error') {
            log(`[fundamentals] ${endpoint} ${pKey} 오류(스킵): ${params.safeRedact(acntStatus.reason)}`);
            continue;
          }
          const acntList = Array.isArray(acntJson.list) ? acntJson.list : [];
          for (const rawItem of acntList) {
            if (typeof rawItem !== 'object' || rawItem === null) continue;
            const rec = rawItem as Record<string, unknown>;
            const recCorp =
              typeof rec.corp_code === 'string' && /^\d{8}$/.test(rec.corp_code.trim())
                ? rec.corp_code.trim()
                : batch.length === 1
                  ? batch[0]!.corpCode
                  : '';
            if (!recCorp) continue;
            const key = `${recCorp}:${pKey}`;
            const rows = accountsByCorpPeriod.get(key) ?? [];
            rows.push(rec);
            accountsByCorpPeriod.set(key, rows);
          }
        } catch (err) {
          log(
            `[fundamentals] ${endpoint} ${pKey} 예외(스킵): ${params.safeRedact(err instanceof Error ? err.message : String(err))}`,
          );
        }
        if (delayMs > 0) {
          await sleepMs(delayMs);
        }
      }
    }
    log(
      `[fundamentals] 주요계정 조회 완료: ${sortedPeriodKeys.length}기간, ${acntCalls}콜, ${accountsByCorpPeriod.size}건 확보`,
    );
  }

  // 4) 공시 시점 시가총액(`marketCapAtFiling`) 산출용 발행주식 총수(`stockTotqySttus.json`) 조회 (사업·반기보고서)
  interface ShareSnapshot {
    rceptDt: string;
    issuedShares: number;
  }
  const barFromDate = addPitCalendarDays(params.fromDate, -30);
  const sharesByCode = new Map<string, ShareSnapshot[]>();
  const shareTasks: Array<{ code: string; corpCode: string; filing: PeriodicFilingEntry }> = [];
  const skipShareCodes = new Set<string>();
  if (params.resume) {
    for (const plan of plannedByCode.values()) {
      const existing = params.store.queryFundamentalsAsOf(plan.sym.code, '9999-12-31');
      let cachedBars: PitDailyBarDualRow[] | null = null;
      const isComplete = shouldSkipStockShareQueriesOnResume({
        existingRows: existing,
        filings: plan.filings,
        corpCode: plan.corpCode,
        endDe,
        accountsByCorpPeriod,
        hasBarOnOrBefore: (isoDate) => {
          if (cachedBars === null) {
            cachedBars = params.store.queryDailyBarsAsOf(plan.sym.code, params.toDate, {
              fromDate: barFromDate,
            });
          }
          return findLatestBarOnOrBefore(cachedBars, isoDate) !== null;
        },
      });
      if (isComplete) {
        skipShareCodes.add(plan.sym.code);
      }
    }
    if (skipShareCodes.size > 0) {
      log(
        `[fundamentals] resume: 전체 시총 대상 공시 PER/PBR 충족 ${skipShareCodes.size}종목 stockTotqySttus 스킵`,
      );
    }
  }
  for (const plan of plannedByCode.values()) {
    if (skipShareCodes.has(plan.sym.code)) continue;
    for (const filing of plan.filings) {
      if (filing.reprtCode !== '11011' && filing.reprtCode !== '11012') continue;
      if (!accountsByCorpPeriod.has(`${plan.corpCode}:${filing.bsnsYear}:${filing.reprtCode}`)) {
        continue;
      }
      shareTasks.push({ code: plan.sym.code, corpCode: plan.corpCode, filing });
    }
  }

  if (globalAbort === null && shareTasks.length > 0) {
    let shareDone = 0;
    let shareHits = 0;
    let consecutiveShareErrors = 0;
    let shareStoppedByErrors = false;
    // OpenDART 분당 버스트(~1,000 req/min) ECONNRESET 방지를 위해 요청 시작 간격을 직렬화(250ms ≈ 240 req/min)
    const shareDelayMs = shareTasks.length > 10 ? Math.max(delayMs, 250) : delayMs;
    const sharePacer = createSerialRatePacer(shareDelayMs);
    const shareMaxRetries = 2;
    const shareBackoffBaseMs = shareDelayMs > 0 ? 1500 : 0;
    await runWithConcurrency(shareTasks, stockConcurrency, async (task) => {
      if (globalAbort !== null || shareStoppedByErrors) return;
      const stUrl =
        `https://opendart.fss.or.kr/api/stockTotqySttus.json?crtfc_key=${encodeURIComponent(params.openDartApiKey)}` +
        `&corp_code=${task.corpCode}&bsns_year=${task.filing.bsnsYear}&reprt_code=${task.filing.reprtCode}`;
      try {
        for (let attempt = 0; attempt <= shareMaxRetries; attempt += 1) {
          if (globalAbort !== null || shareStoppedByErrors) return;
          await sharePacer.acquire();
          try {
            const stJson = (await fetchJsonWithTimeout(params.transport, stUrl)) as Record<
              string,
              unknown
            >;
            consecutiveShareErrors = 0;
            const stStatus = classifyOpenDartResponseStatus(stJson, 'stockTotqySttus.json');
            if (stStatus.kind === 'abort_source') {
              globalAbort = stStatus;
              return;
            }
            if (stStatus.kind === 'ok' && Array.isArray(stJson.list)) {
              let totalShares: number | null = null;
              let commonShares: number | null = null;
              let latestDt = task.filing.rceptDt;
              for (const rawRow of stJson.list) {
                if (typeof rawRow !== 'object' || rawRow === null) continue;
                const rec = rawRow as Record<string, unknown>;
                const se = typeof rec.se === 'string' ? rec.se.trim() : '';
                const rceptNo = typeof rec.rcept_no === 'string' ? rec.rcept_no.trim() : '';
                if (/^\d{8}/.test(rceptNo) && rceptNo.slice(0, 8) > latestDt) {
                  latestDt = rceptNo.slice(0, 8);
                }
                const qty = parseOpenDartAmount(rec.istc_totqy);
                if (qty !== null && qty > 0) {
                  if (se === '합계' && totalShares === null) totalShares = qty;
                  if (se === '보통주' && commonShares === null) commonShares = qty;
                }
              }
              const chosen = totalShares ?? commonShares;
              if (chosen !== null && latestDt <= endDe) {
                const list = sharesByCode.get(task.code) ?? [];
                list.push({ rceptDt: latestDt, issuedShares: chosen });
                sharesByCode.set(task.code, list);
                shareHits += 1;
              }
            }
            break;
          } catch (err) {
            if (attempt < shareMaxRetries) {
              const backoffMs = shareBackoffBaseMs * (2 ** attempt);
              sharePacer.cooldown(backoffMs);
              log(
                `[fundamentals] stockTotqySttus 일시 오류 재시도(${attempt + 1}/${shareMaxRetries}, ${task.code} ${task.filing.bsnsYear}:${task.filing.reprtCode}, backoff=${backoffMs}ms): ${params.safeRedact(err instanceof Error ? err.message : String(err))}`,
              );
              continue;
            }
            consecutiveShareErrors += 1;
            if (consecutiveShareErrors >= 5 && !shareStoppedByErrors) {
              shareStoppedByErrors = true;
              log(
                `[fundamentals] stockTotqySttus 연속 전송 오류(${consecutiveShareErrors}회)로 중단: ${params.safeRedact(err instanceof Error ? err.message : String(err))}`,
              );
            }
          }
        }
      } finally {
        shareDone += 1;
        if (shareDone % 250 === 0 || shareDone === shareTasks.length) {
          log(`[fundamentals] stockTotqySttus 진행 ${shareDone}/${shareTasks.length} (확보=${shareHits})`);
        }
      }
    });
  }

  for (const list of sharesByCode.values()) {
    list.sort((a, b) => a.rceptDt.localeCompare(b.rceptDt));
  }

  // 5) PIT 행 조립 및 업서트
  let totalWritten = 0;

  for (const plan of plannedByCode.values()) {
    const { sym, corpCode, startedAt, filings } = plan;
    const shareList = sharesByCode.get(sym.code) ?? [];
    const bars =
      shareList.length > 0
        ? params.store.queryDailyBarsAsOf(sym.code, params.toDate, { fromDate: barFromDate })
        : [];

    const rowsToUpsert = [];
    for (const filing of filings) {
      const acntRows = accountsByCorpPeriod.get(
        `${corpCode}:${filing.bsnsYear}:${filing.reprtCode}`,
      );
      if (!acntRows || acntRows.length === 0) continue;

      const metrics = extractOpenDartAccountMetrics(acntRows);
      const effectiveRceptDt =
        metrics.latestRceptNoDate !== null && metrics.latestRceptNoDate > filing.rceptDt
          ? metrics.latestRceptNoDate
          : filing.rceptDt;
      // toDate 이후 정정공시는 현재 수집 윈도우에 유입하지 않음(PIT 보호)
      if (effectiveRceptDt > endDe) continue;

      let marketCapAtFiling: number | null = null;
      if (shareList.length > 0 && bars.length > 0) {
        let matchedShare: ShareSnapshot | null = null;
        for (const snap of shareList) {
          if (snap.rceptDt <= effectiveRceptDt) {
            matchedShare = snap;
          } else {
            break;
          }
        }
        if (matchedShare !== null) {
          const filingBar = findLatestBarOnOrBefore(bars, toIsoDateFromYmd(effectiveRceptDt));
          if (filingBar !== null && filingBar.rawC !== null && filingBar.rawC > 0) {
            let effectiveShares = matchedShare.issuedShares;
            const shareBar = findLatestBarOnOrBefore(bars, toIsoDateFromYmd(matchedShare.rceptDt));
            if (
              shareBar !== null &&
              shareBar.rawC !== null &&
              shareBar.rawC > 0 &&
              shareBar.adjC > 0 &&
              filingBar.adjC > 0
            ) {
              // 두 시점 간 분할/병합 비율만 반영 (effectiveRceptDt 이후 미래 분할은 상쇄됨)
              const splitRatio =
                (shareBar.rawC / shareBar.adjC) / (filingBar.rawC / filingBar.adjC);
              if (Number.isFinite(splitRatio) && splitRatio > 0) {
                effectiveShares = matchedShare.issuedShares * splitRatio;
              }
            }
            const mcap = effectiveShares * filingBar.rawC;
            if (Number.isFinite(mcap) && mcap > 0) {
              marketCapAtFiling = mcap;
            }
          }
        }
      }

      const netIncomeAnnualized = computeAnnualizedOpenDartNetIncome(filing.reprtCode, metrics);

      const candidateRow = buildPitFundamentalRowFromOpenDart({
        code: sym.code,
        rceptDt: effectiveRceptDt,
        bsnsYear: filing.bsnsYear,
        reprtCode: filing.reprtCode,
        revenueCurrent: metrics.revenueCurrent,
        revenuePrior: metrics.revenuePrior,
        netIncomeCurrent: metrics.netIncomeCurrent,
        netIncomeAnnualized,
        netIncomePrior: metrics.netIncomePrior,
        totalEquity: metrics.totalEquity,
        marketCapAtFiling,
      });
      if (
        candidateRow.per !== null ||
        candidateRow.pbr !== null ||
        candidateRow.roe !== null ||
        candidateRow.epsGrowth !== null ||
        candidateRow.revenueGrowth !== null
      ) {
        rowsToUpsert.push(candidateRow);
      }
    }

    const written = params.store.upsertFundamentals(rowsToUpsert);
    totalWritten += written;
    params.store.recordCollectionRun({
      runId: params.runId,
      sourceName: 'fundamentals',
      code: sym.code,
      fromDate: params.fromDate,
      toDate: params.toDate,
      status: written > 0 ? 'ok' : globalAbort !== null ? 'failed' : 'skipped',
      rowsWritten: written,
      reason:
        written > 0
          ? null
          : globalAbort !== null
            ? params.safeRedact(globalAbort.reason)
            : 'no_usable_fundamental_metrics',
      startedAt,
      finishedAt: params.nowIso(),
    });
  }

  if (globalAbort !== null && listAborted === null) {
    params.store.recordCollectionRun({
      runId: params.runId,
      sourceName: 'fundamentals',
      code: null,
      fromDate: params.fromDate,
      toDate: params.toDate,
      status: 'failed',
      rowsWritten: 0,
      reason: params.safeRedact(globalAbort.reason),
      startedAt: params.nowIso(),
      finishedAt: params.nowIso(),
    });
    log(`[fundamentals] API 중단: ${params.safeRedact(globalAbort.reason)}`);
  }

  return totalWritten;
}

/**
 * PIT 데이터 웨어하우스 멀티모달 수집 메인 파이프라인을 실행한다.
 */
export async function runAlphaWarehouseCollection(
  options: RunAlphaWarehouseCollectionOptions,
): Promise<RunAlphaWarehouseCollectionResult> {
  const { config } = options;
  const transport = options.transport ?? fetch;
  const env = options.env ?? process.env;
  const nowFn = options.now ?? (() => new Date());
  const nowIso = () => nowFn().toISOString();
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const kisLockPath = options.kisLockPath ?? DEFAULT_KIS_FLOCK_PATH;
  const skipKisFlock = options.skipKisFlock ?? false;
  const runId = randomUUID();

  const nowKstIso = formatSystemNowAsKstIso(nowFn());
  // M2: 장전·장중·휴장일·미래 날짜 입력 시에도 항상 확정 완료된 최신 KRX 거래일로 클램프(Fail-Closed)
  const effectiveTradingToDate = resolveLatestCompletedKrxTradingDate(config.toDate, nowKstIso);

  // Minor 9: --dry-run 실행 시 외부 시크릿(Infisical) 조회를 전혀 수행하지 않고 마스터/유니버스 플랜만 산출 후 조기 반환
  const preSecretRedact = (msg: string): string => redactSensitive(msg, [], env);
  const { symbols, masterSourceLabel } = await resolveUniverseSymbols({
    transport,
    apiOrigin: config.apiOrigin,
    tracks: config.tracks,
    targetTrackSCount: config.targetTrackSCount,
    limit: config.limit,
    safeRedact: preSecretRedact,
    log,
  });

  const trackSCount = symbols.filter((s) => s.track === 'krx_stock_s').length;
  const trackECount = symbols.filter((s) => s.track === 'krx_etf_e').length;
  const delistedPlannedCount = symbols.filter((s) => s.isDelisted).length;

  log(
    `[alpha-warehouse] runId=${runId} db=${config.dbPath} dryRun=${config.dryRun} ` +
      `range=${config.fromDate}..${config.toDate} (effectiveTradingTo=${effectiveTradingToDate}) symbols=${symbols.length} ` +
      `(S=${trackSCount}, E=${trackECount}, delisted=${delistedPlannedCount}, master=${masterSourceLabel})`,
  );

  if (config.dryRun) {
    return {
      runId,
      dryRun: true,
      dbPath: config.dbPath,
      plannedSymbolsCount: symbols.length,
      trackSCount,
      trackECount,
      delistedPlannedCount,
      stats: null,
    };
  }

  const resolveSecrets = options.resolveSecretsFn ?? resolveWarehouseCollectorSecrets;
  const { kisCredentials, openDartApiKey, extraSecrets } = await resolveSecrets(env);
  const safeRedact = (msg: string): string => redactSensitive(msg, extraSecrets, env);

  const store = new AlphaWarehouseStore({ dbPath: config.dbPath, env });
  const createKis =
    options.createKisClientFn ??
    ((creds: KisCredentials, tr: typeof fetch): WarehouseKisAdapter =>
      new KisClient(creds, tr, 1100, PAPER_KIS_REST_ORIGIN, Date.now, {
        onOrderbookSnapshot: null,
      }));
  const kisClient = kisCredentials ? createKis(kisCredentials, transport) : null;

  try {
    const latestExpectedTradingDate = effectiveTradingToDate;
    const warmupFromDate = addPitCalendarDays(config.fromDate, -BARS_WARMUP_CALENDAR_DAYS);

    // 종목별 외인소진율 캐시 (bars 수집 시 확보된 일별 foreignRetentionRate를 flows 병합에 재사용)
    const foreignExhaustCache = new Map<string, Map<string, number>>();
    // 유니버스 ADV20 산출용 일봉 메모리 맵 및 일봉 확보 성공/실패 종목 추적(R2 Major 1)
    const barsForUniverse = new Map<string, PitDailyBarDualRow[]>();
    const succeededBarCodes = new Set<string>();
    const failedBarCodes = new Set<string>();

    // =========================================================================
    // 1. BARS (`pit_daily_bars_dual`) — M2: effectiveTradingToDate 클램프 강제
    // =========================================================================
    if (config.sources.includes('bars')) {
      if (config.fromDate > effectiveTradingToDate) {
        store.recordCollectionRun({
          runId,
          sourceName: 'bars',
          code: null,
          fromDate: config.fromDate,
          toDate: effectiveTradingToDate,
          status: 'skipped',
          rowsWritten: 0,
          reason: `clamped_to_completed_trading_day(effectiveTo=${effectiveTradingToDate} < from=${config.fromDate})`,
          startedAt: nowIso(),
          finishedAt: nowIso(),
        });
      } else {
        const existingCoverage = config.resume ? store.getBarCoverageByCode() : new Map();
        const completedReqFrom = config.resume
          ? store.getMinCompletedRequestedFromByCode('bars')
          : new Map<string, string>();
        const runLogs: WarehouseCollectionRunInput[] = [];
        const needKisRawDelisted: Array<{
          sym: PlannedUniverseSymbol;
          adjBars: ParsedAdjustedDailyBar[];
        }> = [];
        let completedBarsSymbols = 0;

        await runWithConcurrency(symbols, config.concurrency, async (sym) => {
          const startedAt = nowIso();
          const cov = existingCoverage.get(sym.code);
          const priorReqFrom = completedReqFrom.get(sym.code);
          const historyCoversFrom =
            cov !== undefined &&
            (cov.minDate <= addPitCalendarDays(config.fromDate, 45) ||
              (priorReqFrom !== undefined && priorReqFrom <= config.fromDate));
          const resumeSatisfied =
            config.resume &&
            cov !== undefined &&
            cov.rowCount > 0 &&
            historyCoversFrom &&
            (sym.isDelisted
              ? cov.hasRaw || kisClient === null
              : cov.maxDate >= latestExpectedTradingDate);

          if (resumeSatisfied) {
            succeededBarCodes.add(sym.code);
            if (config.sources.includes('universe')) {
              barsForUniverse.set(
                sym.code,
                store.queryDailyBarsAsOf(sym.code, effectiveTradingToDate, {
                  fromDate: warmupFromDate,
                }),
              );
            }
            runLogs.push({
              runId,
              sourceName: 'bars',
              code: sym.code,
              fromDate: config.fromDate,
              toDate: effectiveTradingToDate,
              status: 'skipped',
              rowsWritten: 0,
              reason: `resume_up_to_date(max=${cov!.maxDate})`,
              startedAt,
              finishedAt: nowIso(),
            });
            return;
          }

          try {
            const adjBars = (
              await fetchNaverAdjustedBarsForSymbol({
                transport,
                code: sym.code,
                fromDate: warmupFromDate,
                toDate: effectiveTradingToDate,
              })
            ).filter((b) => b.date <= effectiveTradingToDate);
            if (adjBars.length === 0) {
              if (config.sources.includes('universe')) {
                // 부분 기간(--from) 실행 시 warmupFromDate 이전에 상장폐지된 종목은 기존 저장 일봉으로 상폐 시점을 확인한다.
                const priorBars = store.queryDailyBarsAsOf(sym.code, effectiveTradingToDate);
                if (priorBars.length > 0) {
                  barsForUniverse.set(sym.code, priorBars);
                  succeededBarCodes.add(sym.code);
                }
              }
              runLogs.push({
                runId,
                sourceName: 'bars',
                code: sym.code,
                fromDate: config.fromDate,
                toDate: effectiveTradingToDate,
                status: 'skipped',
                rowsWritten: 0,
                reason: 'no_public_adjusted_bars',
                startedAt,
                finishedAt: nowIso(),
              });
              return;
            }

            const exhaustMap = new Map<string, number>();
            for (const b of adjBars) {
              if (b.foreignExhaustPct !== null && b.date <= effectiveTradingToDate) {
                exhaustMap.set(b.date, b.foreignExhaustPct);
              }
            }
            if (exhaustMap.size > 0) {
              foreignExhaustCache.set(sym.code, exhaustMap);
            }

            const stopBefore =
              config.resume && cov ? addPitCalendarDays(cov.maxDate, -5) : warmupFromDate;
            const rawBars = (
              await fetchNaverRawBarsForSymbol({
                transport,
                code: sym.code,
                stopBeforeDate: stopBefore,
                delayMs: config.delayMs,
              })
            ).filter((b) => b.date <= effectiveTradingToDate);

            if (rawBars.length === 0 && sym.isDelisted && kisClient !== null) {
              needKisRawDelisted.push({ sym, adjBars });
              return;
            }

            const dualRows = mergeDualDailyBars({
              code: sym.code,
              adjustedBars: adjBars,
              rawBars,
              fromDate: warmupFromDate,
              toDate: effectiveTradingToDate,
              adjProvider: 'naver',
              rawProvider: 'naver',
            });

            const written = store.upsertDailyBarsDual(dualRows);
            succeededBarCodes.add(sym.code);
            if (config.sources.includes('universe')) {
              barsForUniverse.set(sym.code, dualRows);
            }
            runLogs.push({
              runId,
              sourceName: 'bars',
              code: sym.code,
              fromDate: config.fromDate,
              toDate: effectiveTradingToDate,
              status: rawBars.length > 0 ? 'ok' : 'partial',
              rowsWritten: written,
              reason: rawBars.length > 0 ? null : 'raw_unavailable_public_adj_only',
              startedAt,
              finishedAt: nowIso(),
            });
          } catch (err) {
            failedBarCodes.add(sym.code);
            runLogs.push({
              runId,
              sourceName: 'bars',
              code: sym.code,
              fromDate: config.fromDate,
              toDate: effectiveTradingToDate,
              status: 'failed',
              rowsWritten: 0,
              reason: safeRedact(err instanceof Error ? err.message : String(err)),
              startedAt,
              finishedAt: nowIso(),
            });
          } finally {
            completedBarsSymbols += 1;
            if (completedBarsSymbols % 50 === 0 || completedBarsSymbols === symbols.length) {
              log(`[bars] 진행 ${completedBarsSymbols}/${symbols.length}`);
            }
          }
        });

        // 상장폐지 종목 중 공개 `/price` 원주가가 비어 있는 소수 종목은 KIS `FHKST03010100(raw)`으로 정밀 보강
        if (needKisRawDelisted.length > 0 && kisClient !== null) {
          log(`[bars] 상폐 종목 ${needKisRawDelisted.length}건 KIS 원주가(raw) 보강 시작...`);
          for (const item of needKisRawDelisted) {
            const startedAt = nowIso();
            const firstAdjDate = item.adjBars[0]?.date ?? warmupFromDate;
            const lastAdjDate = item.adjBars.at(-1)?.date ?? effectiveTradingToDate;
            try {
              const kisRawBars = (
                await withOptionalKisChunkLock(skipKisFlock, kisLockPath, () =>
                  fetchKisRawBarsForSymbol({
                    kis: kisClient,
                    code: item.sym.code,
                    fromDate: firstAdjDate,
                    toDate: lastAdjDate,
                  }),
                )
              ).filter((b) => b.date <= effectiveTradingToDate);
              const dualRows = mergeDualDailyBars({
                code: item.sym.code,
                adjustedBars: item.adjBars,
                rawBars: kisRawBars,
                fromDate: warmupFromDate,
                toDate: effectiveTradingToDate,
                adjProvider: 'naver',
                rawProvider: 'kis',
              });
              const written = store.upsertDailyBarsDual(dualRows);
              succeededBarCodes.add(item.sym.code);
              if (config.sources.includes('universe')) {
                barsForUniverse.set(item.sym.code, dualRows);
              }
              runLogs.push({
                runId,
                sourceName: 'bars',
                code: item.sym.code,
                fromDate: config.fromDate,
                toDate: effectiveTradingToDate,
                status: kisRawBars.length > 0 ? 'ok' : 'partial',
                rowsWritten: written,
                reason:
                  kisRawBars.length > 0 ? 'delisted_kis_raw_restored' : 'raw_unavailable_adj_only',
                startedAt,
                finishedAt: nowIso(),
              });
            } catch (err) {
              // KIS 잠금/통신 실패 시에도 이미 확보한 adjusted 일봉은 가짜 raw 없이 정직하게 적재
              const fallbackRows = mergeDualDailyBars({
                code: item.sym.code,
                adjustedBars: item.adjBars,
                rawBars: [],
                fromDate: warmupFromDate,
                toDate: effectiveTradingToDate,
                adjProvider: 'naver',
                rawProvider: 'naver',
              });
              const written = store.upsertDailyBarsDual(fallbackRows);
              succeededBarCodes.add(item.sym.code);
              if (config.sources.includes('universe')) {
                barsForUniverse.set(item.sym.code, fallbackRows);
              }
              runLogs.push({
                runId,
                sourceName: 'bars',
                code: item.sym.code,
                fromDate: config.fromDate,
                toDate: effectiveTradingToDate,
                status: 'partial',
                rowsWritten: written,
                reason: `kis_raw_fallback_adj_only: ${safeRedact(err instanceof Error ? err.message : String(err))}`,
                startedAt,
                finishedAt: nowIso(),
              });
            }
            await sleepMs(80);
          }
        }

        store.recordCollectionRunsBatch(runLogs);
      }
    }

    // =========================================================================
    // 2. UNIVERSE (`pit_universe_membership`) — Point-in-Time 분기별 ADV20·생존편향 고지(M4)·범위 한정 비파괴 정리(R2 Major 1)
    // =========================================================================
    if (config.sources.includes('universe')) {
      const startedAt = nowIso();
      if (config.fromDate > effectiveTradingToDate) {
        store.recordCollectionRun({
          runId,
          sourceName: 'universe',
          code: null,
          fromDate: config.fromDate,
          toDate: effectiveTradingToDate,
          status: 'skipped',
          rowsWritten: 0,
          reason: `clamped_to_completed_trading_day(effectiveTo=${effectiveTradingToDate} < from=${config.fromDate})`,
          startedAt,
          finishedAt: nowIso(),
        });
      } else {
        try {
          const universeToDate = effectiveTradingToDate;
          const quarters = enumeratePitQuarters(config.fromDate, universeToDate);
          // R3 Major 1 (조치 1): 분기 중간 --from 실행 시에도 첫 분기 시작일(quarters[0].startDate) 직전 20거래일(달력일 60일, 설·추석 연휴 포함)을 DB에서 항상 보충 로드
          const firstQuarterLookbackFrom =
            quarters.length > 0
              ? addPitCalendarDays(quarters[0]!.startDate, -60)
              : warmupFromDate;
          const universeBarsFromDate =
            warmupFromDate <= firstQuarterLookbackFrom ? warmupFromDate : firstQuarterLookbackFrom;

          if (!config.sources.includes('bars')) {
            for (const sym of symbols) {
              const existingBars = store.queryDailyBarsAsOf(sym.code, universeToDate, {
                fromDate: universeBarsFromDate,
              });
              if (existingBars.length > 0) {
                barsForUniverse.set(sym.code, existingBars);
                succeededBarCodes.add(sym.code);
              } else {
                const fullHistoryBars = store.queryDailyBarsAsOf(sym.code, universeToDate);
                if (fullHistoryBars.length > 0) {
                  barsForUniverse.set(sym.code, fullHistoryBars);
                  succeededBarCodes.add(sym.code);
                }
              }
            }
          }

          // bars 수집에 실패한 종목(failedBarCodes)과 일봉 미확보 종목은 제외하여 기존 pit_universe_membership 이력을 보존한다.
          const eligibleUniverseSymbols = symbols.filter(
            (sym) => !failedBarCodes.has(sym.code) && succeededBarCodes.has(sym.code),
          );

          // bars 소스와 함께 실행된 경우에도 첫 분기 시작일 - 60일까지 DB 기존 저장 일봉을 보충 병합한다(R3 Major 1).
          if (config.sources.includes('bars')) {
            for (const sym of eligibleUniverseSymbols) {
              const currentBars = barsForUniverse.get(sym.code) ?? [];
              const dbBars = store.queryDailyBarsAsOf(sym.code, universeToDate, {
                fromDate: universeBarsFromDate,
              });
              if (dbBars.length > 0) {
                const mergedByDate = new Map<string, PitDailyBarDualRow>();
                for (const b of dbBars) mergedByDate.set(b.date, b);
                for (const b of currentBars) mergedByDate.set(b.date, b);
                barsForUniverse.set(
                  sym.code,
                  [...mergedByDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
                );
              } else if (currentBars.length === 0) {
                const fullHistoryBars = store.queryDailyBarsAsOf(sym.code, universeToDate);
                if (fullHistoryBars.length > 0) {
                  barsForUniverse.set(sym.code, fullHistoryBars);
                }
              }
            }
          }

          let written = 0;
          if (quarters.length > 0 && eligibleUniverseSymbols.length > 0) {
            const firstQuarter = quarters[0]!;
            const lastQuarter = quarters.at(-1)!;
            const isMidQuarterStart = config.fromDate > firstQuarter.startDate;

            const fullScopeSymbols: PlannedUniverseSymbol[] = [];
            const protectedFirstQuarterSymbols: PlannedUniverseSymbol[] = [];

            // R3 Major 1 (조치 2): 분기 중간 --from(fromDate > firstQuarter.startDate) 실행 시 첫 분기 직전 유효 일봉이
            // 20거래일 미만이면 첫 분기 기존 정상 adv20_krw 행을 삭제·덮어쓰기 대상에서 제외한다(이중 안전장치).
            for (const sym of eligibleUniverseSymbols) {
              if (!isMidQuarterStart) {
                fullScopeSymbols.push(sym);
                continue;
              }
              const symBars = barsForUniverse.get(sym.code) ?? [];
              const activeBars = symBars.filter((b) => !b.halted && b.adjV > 0 && b.adjC > 0);
              const lastActiveBarDate = activeBars.at(-1)?.date ?? symBars.at(-1)?.date ?? null;
              const alreadyDelistedBeforeFirstQ =
                sym.isDelisted &&
                lastActiveBarDate !== null &&
                lastActiveBarDate < firstQuarter.startDate;
              const priorActiveCount = activeBars.filter(
                (b) => b.date < firstQuarter.startDate,
              ).length;

              if (!alreadyDelistedBeforeFirstQ && priorActiveCount < 20) {
                protectedFirstQuarterSymbols.push(sym);
              } else {
                fullScopeSymbols.push(sym);
              }
            }

            if (fullScopeSymbols.length > 0) {
              const fullRows = derivePitQuarterlyUniverseRows({
                symbols: fullScopeSymbols,
                barsByCode: barsForUniverse,
                fromDate: config.fromDate,
                toDate: universeToDate,
              });
              written += store.replaceScopedUniverseMembership({
                codes: fullScopeSymbols.map((sym) => sym.code),
                startQuarter: firstQuarter.quarter,
                endQuarter: lastQuarter.quarter,
                rows: fullRows,
              });
            }

            if (protectedFirstQuarterSymbols.length > 0) {
              const candidateRows = derivePitQuarterlyUniverseRows({
                symbols: protectedFirstQuarterSymbols,
                barsByCode: barsForUniverse,
                fromDate: config.fromDate,
                toDate: universeToDate,
              });
              const firstQuarterFallbackRows = candidateRows.filter(
                (r) => r.asOfQuarter === firstQuarter.quarter,
              );
              // 기존 DB에 해당 분기 행이 이미 존재하면 보존(ON CONFLICT DO NOTHING)하고, 없을 때만 비파괴 삽입한다.
              written += store.insertUniverseMembershipIfAbsent(firstQuarterFallbackRows);

              if (quarters.length >= 2) {
                const subsequentRows = candidateRows.filter(
                  (r) => r.asOfQuarter >= quarters[1]!.quarter,
                );
                written += store.replaceScopedUniverseMembership({
                  codes: protectedFirstQuarterSymbols.map((sym) => sym.code),
                  startQuarter: quarters[1]!.quarter,
                  endQuarter: lastQuarter.quarter,
                  rows: subsequentRows,
                });
              }
            }
          }
          const survivorshipSummary = buildUniverseSurvivorshipSummary({
            masterSourceLabel,
            trackSCount,
            trackECount,
            delistedRestoredCount: delistedPlannedCount,
          });
          const universeStatus = failedBarCodes.size > 0 ? 'partial' : 'ok';
          const universeReason =
            failedBarCodes.size > 0
              ? `master=${masterSourceLabel};survivorshipCaveat=true;failedBarsPreserved=${failedBarCodes.size}`
              : `master=${masterSourceLabel};survivorshipCaveat=true`;
          store.recordCollectionRun({
            runId,
            sourceName: 'universe',
            code: null,
            fromDate: config.fromDate,
            toDate: universeToDate,
            status: universeStatus,
            rowsWritten: written,
            reason: universeReason,
            summaryJson: JSON.stringify(survivorshipSummary),
            startedAt,
            finishedAt: nowIso(),
          });
          log(`[universe] 분기별 PIT 멤버십 ${written}행 적재 완료 (status=${universeStatus})`);
        } catch (err) {
          store.recordCollectionRun({
            runId,
            sourceName: 'universe',
            code: null,
            fromDate: config.fromDate,
            toDate: config.toDate,
            status: 'failed',
            rowsWritten: 0,
            reason: safeRedact(err instanceof Error ? err.message : String(err)),
            startedAt,
            finishedAt: nowIso(),
          });
        }
      }
    }

    // =========================================================================
    // 3. FLOWS (`pit_investor_flows`) — M2: effectiveTradingToDate 클램프 강제
    // =========================================================================
    if (config.sources.includes('flows')) {
      if (config.fromDate > effectiveTradingToDate) {
        store.recordCollectionRun({
          runId,
          sourceName: 'flows',
          code: null,
          fromDate: config.fromDate,
          toDate: effectiveTradingToDate,
          status: 'skipped',
          rowsWritten: 0,
          reason: `clamped_to_completed_trading_day(effectiveTo=${effectiveTradingToDate} < from=${config.fromDate})`,
          startedAt: nowIso(),
          finishedAt: nowIso(),
        });
      } else {
        const existingFlowCov = config.resume ? store.getFlowCoverageByCode() : new Map();
        const completedFlowReqFrom = config.resume
          ? store.getMinCompletedRequestedFromByCode('flows')
          : new Map<string, string>();
        const isFlowResumeComplete = (sym: PlannedUniverseSymbol): boolean => {
          if (!config.resume) return false;
          const cov = existingFlowCov.get(sym.code);
          if (!cov || cov.rowCount <= 0) return false;
          const priorReqFrom = completedFlowReqFrom.get(sym.code);
          const historyCoversFrom =
            cov.minDate <= addPitCalendarDays(config.fromDate, 45) ||
            (priorReqFrom !== undefined && priorReqFrom <= config.fromDate);
          if (!historyCoversFrom) return false;
          return sym.isDelisted ? true : cov.maxDate >= latestExpectedTradingDate;
        };
        const kisFlowByCode = new Map<string, ReturnType<typeof convertKisFlowRowsToPit>>();
        const kisFallbackNotes = new Map<string, string>();

        // KIS FHKST01010900 조회 가능 시 우선 대상 종목(비상폐 보통주 중심, 상한 내 10종목 청크 잠금 양보) 호출
        if (kisClient !== null && config.kisFlowsMaxSymbols > 0) {
          const kisTargets = symbols
            .filter((s) => {
              if (s.isDelisted) return false;
              if (isFlowResumeComplete(s)) return false;
              return true;
            })
            .slice(0, config.kisFlowsMaxSymbols);

          const chunkSize = 10;
          for (let offset = 0; offset < kisTargets.length; offset += chunkSize) {
            const chunk = kisTargets.slice(offset, offset + chunkSize);
            try {
              await withOptionalKisChunkLock(skipKisFlock, kisLockPath, async () => {
                for (const sym of chunk) {
                  const res = await kisClient.fetchInvestorDailyFlows(sym.code);
                  if (res.ok) {
                    kisFlowByCode.set(
                      sym.code,
                      convertKisFlowRowsToPit(res.rows, {
                        fromDate: config.fromDate,
                        toDate: effectiveTradingToDate,
                      }),
                    );
                  } else if (res.fallbackRecommended) {
                    kisFallbackNotes.set(
                      sym.code,
                      `kis_fallback_to_public(${safeRedact(res.msgCd ?? res.reason)})`,
                    );
                  }
                }
              });
            } catch (err) {
              for (const sym of chunk) {
                kisFallbackNotes.set(
                  sym.code,
                  `kis_lock_or_transport_fallback(${safeRedact(err instanceof Error ? err.message : String(err))})`,
                );
              }
            }
            if (offset + chunkSize < kisTargets.length) {
              await sleepMs(80);
            }
          }
        }

        const flowRunLogs: WarehouseCollectionRunInput[] = [];
        let completedFlowsSymbols = 0;

        await runWithConcurrency(symbols, config.concurrency, async (sym) => {
          const startedAt = nowIso();
          const cov = existingFlowCov.get(sym.code);
          const resumeSatisfied = isFlowResumeComplete(sym);

          if (resumeSatisfied) {
            flowRunLogs.push({
              runId,
              sourceName: 'flows',
              code: sym.code,
              fromDate: config.fromDate,
              toDate: effectiveTradingToDate,
              status: 'skipped',
              rowsWritten: 0,
              reason: `resume_up_to_date(max=${cov!.maxDate})`,
              startedAt,
              finishedAt: nowIso(),
            });
            return;
          }

          try {
            const stopBefore =
              config.resume && cov ? addPitCalendarDays(cov.maxDate, -5) : config.fromDate;
            let publicRows: ReturnType<typeof parseNaverTrendPageJson> = [];
            let publicErr: string | null = null;
            try {
              publicRows = (
                await fetchNaverTrendFlowsForSymbol({
                  transport,
                  code: sym.code,
                  stopBeforeDate: stopBefore,
                  delayMs: config.delayMs,
                })
              ).filter((r) => r.date <= effectiveTradingToDate);
            } catch (err) {
              publicErr = safeRedact(err instanceof Error ? err.message : String(err));
            }

            const kisRows = kisFlowByCode.get(sym.code) ?? [];
            if (publicRows.length === 0 && kisRows.length === 0) {
              flowRunLogs.push({
                runId,
                sourceName: 'flows',
                code: sym.code,
                fromDate: config.fromDate,
                toDate: effectiveTradingToDate,
                status: publicErr ? 'failed' : 'skipped',
                rowsWritten: 0,
                reason: publicErr ?? kisFallbackNotes.get(sym.code) ?? 'no_flow_rows_available',
                startedAt,
                finishedAt: nowIso(),
              });
              return;
            }

            const mergedRows = mergeInvestorFlowRows({
              code: sym.code,
              publicRows,
              kisRows,
              foreignExhaustByDate: foreignExhaustCache.get(sym.code),
              fromDate: config.fromDate,
              toDate: effectiveTradingToDate,
            });
            const written = store.upsertInvestorFlows(mergedRows);
            flowRunLogs.push({
              runId,
              sourceName: 'flows',
              code: sym.code,
              fromDate: config.fromDate,
              toDate: effectiveTradingToDate,
              status: written > 0 ? 'ok' : 'skipped',
              rowsWritten: written,
              reason:
                written > 0 ? (kisFallbackNotes.get(sym.code) ?? null) : 'no_completed_flow_rows',
              startedAt,
              finishedAt: nowIso(),
            });
          } catch (err) {
            flowRunLogs.push({
              runId,
              sourceName: 'flows',
              code: sym.code,
              fromDate: config.fromDate,
              toDate: effectiveTradingToDate,
              status: 'failed',
              rowsWritten: 0,
              reason: safeRedact(err instanceof Error ? err.message : String(err)),
              startedAt,
              finishedAt: nowIso(),
            });
          } finally {
            completedFlowsSymbols += 1;
            if (completedFlowsSymbols % 50 === 0 || completedFlowsSymbols === symbols.length) {
              log(`[flows] 진행 ${completedFlowsSymbols}/${symbols.length}`);
            }
          }
        });

        store.recordCollectionRunsBatch(flowRunLogs);
      }
    }

    // =========================================================================
    // 4. FUNDAMENTALS (`pit_fundamentals`) — OpenDART `rcept_dt` 공표일 기준
    // =========================================================================
    if (config.sources.includes('fundamentals')) {
      const startedAt = nowIso();
      if (!openDartApiKey) {
        store.recordCollectionRun({
          runId,
          sourceName: 'fundamentals',
          code: null,
          fromDate: config.fromDate,
          toDate: config.toDate,
          status: 'skipped',
          rowsWritten: 0,
          reason: 'skipped (OPENDART_API_KEY missing)',
          startedAt,
          finishedAt: nowIso(),
        });
        log('[fundamentals] skipped (OPENDART_API_KEY missing) — 소급/합성 데이터 0건');
      } else {
        try {
          const written = await collectOpenDartFundamentals({
            store,
            transport,
            openDartApiKey,
            symbols,
            fromDate: config.fromDate,
            toDate: config.toDate,
            runId,
            nowIso,
            safeRedact,
            concurrency: config.concurrency,
            delayMs: config.delayMs,
            resume: config.resume,
            log,
          });
          log(`[fundamentals] OpenDART rcept_dt 기준 ${written}행 적재 완료`);
        } catch (err) {
          const safeReason = safeRedact(err instanceof Error ? err.message : String(err));
          log(`[fundamentals] 실패: ${safeReason}`);
          store.recordCollectionRun({
            runId,
            sourceName: 'fundamentals',
            code: null,
            fromDate: config.fromDate,
            toDate: config.toDate,
            status: 'failed',
            rowsWritten: 0,
            reason: safeReason,
            startedAt,
            finishedAt: nowIso(),
          });
        }
      }
    }

    // =========================================================================
    // 5. MACRO (`pit_macro_daily`) — FRED 5종 (`DGS10` `T+2` 영업일 지연 강제)
    // =========================================================================
    if (config.sources.includes('macro')) {
      const macroFrom =
        config.fromDate < DEFAULT_MACRO_FROM_DATE ? config.fromDate : DEFAULT_MACRO_FROM_DATE;
      for (const seriesId of WAREHOUSE_MACRO_SERIES_IDS) {
        const startedAt = nowIso();
        try {
          const url = `${FRED_FIXED_ORIGIN}${FRED_FIXED_CSV_PATH}?id=${seriesId}&cosd=${macroFrom}`;
          const csvText = await fetchTextWithTimeout(transport, url, 20_000);
          const rows = parseFredCsvToPitMacroRows({
            seriesId,
            csvText,
            fromDate: macroFrom,
            toDate: config.toDate,
            source: 'fred_csv',
          });
          const written = store.upsertMacroDaily(rows);
          store.recordCollectionRun({
            runId,
            sourceName: 'macro',
            code: seriesId,
            fromDate: macroFrom,
            toDate: config.toDate,
            status: written > 0 ? 'ok' : 'skipped',
            rowsWritten: written,
            reason: written > 0 ? null : 'no_observations_in_range',
            startedAt,
            finishedAt: nowIso(),
          });
        } catch (err) {
          store.recordCollectionRun({
            runId,
            sourceName: 'macro',
            code: seriesId,
            fromDate: macroFrom,
            toDate: config.toDate,
            status: 'failed',
            rowsWritten: 0,
            reason: safeRedact(err instanceof Error ? err.message : String(err)),
            startedAt,
            finishedAt: nowIso(),
          });
        }
      }
      log('[macro] FRED 5대 시계열(SP500, NASDAQCOM, VIXCLS, DGS10, DEXKOUS) 수집 완료');
    }

    // =========================================================================
    // 6. ETF GRAPH (`pit_etf_graph`) — 로컬 `4304/api/data/etf-pdf` verified 전용
    // =========================================================================
    if (config.sources.includes('etf-graph')) {
      const startedAt = nowIso();
      try {
        // 1차 요약 조회로 로컬 서버에 등록된 모든 verified ETF 코드 확보 + Track E 코드 합집합
        const summaryJson = (await readOnlyLocalApiGetJson(
          transport,
          config.apiOrigin,
          '/api/data/etf-pdf',
          8_000,
        )) as Record<string, unknown>;

        const targetEtfCodes = new Set<string>(
          symbols.filter((s) => s.track === 'krx_etf_e').map((s) => s.code),
        );
        if (Array.isArray(summaryJson?.snapshots)) {
          for (const item of summaryJson.snapshots) {
            if (typeof item === 'object' && item !== null) {
              const rec = item as Record<string, unknown>;
              if (rec.latestVerified && typeof rec.etfCode === 'string') {
                targetEtfCodes.add(rec.etfCode.trim());
              }
            }
          }
        }

        const codeList = [...targetEtfCodes].filter((c) => /^[0-9A-Z]{6}$/.test(c)).sort();
        const batchSize = 40; // 서버 계약: includeConstituents=1 시 최대 50종목
        let totalGraphRows = 0;

        for (let i = 0; i < codeList.length; i += batchSize) {
          const batch = codeList.slice(i, i + batchSize);
          const detailJson = await readOnlyLocalApiGetJson(
            transport,
            config.apiOrigin,
            `/api/data/etf-pdf?includeConstituents=1&codes=${batch.join(',')}`,
            10_000,
          );
          const rows = extractVerifiedEtfGraphRows(detailJson);
          totalGraphRows += store.upsertEtfGraph(rows);
        }

        store.recordCollectionRun({
          runId,
          sourceName: 'etf-graph',
          code: null,
          fromDate: config.fromDate,
          toDate: config.toDate,
          status: totalGraphRows > 0 ? 'ok' : 'skipped',
          rowsWritten: totalGraphRows,
          reason: totalGraphRows > 0 ? null : 'no_verified_etf_pdf_snapshots',
          startedAt,
          finishedAt: nowIso(),
        });
        log(`[etf-graph] verified ETF PDF 구성종목 ${totalGraphRows}행 적재 완료`);
      } catch (err) {
        store.recordCollectionRun({
          runId,
          sourceName: 'etf-graph',
          code: null,
          fromDate: config.fromDate,
          toDate: config.toDate,
          status: 'failed',
          rowsWritten: 0,
          reason: safeRedact(err instanceof Error ? err.message : String(err)),
          startedAt,
          finishedAt: nowIso(),
        });
      }
    }

    // =========================================================================
    // 7. MICROSTRUCTURE (`pit_microstructure_daily`) — M2: effectiveTradingToDate 클램프 & tickCount > 0
    // =========================================================================
    if (config.sources.includes('microstructure')) {
      const startedAt = nowIso();
      if (config.fromDate > effectiveTradingToDate) {
        store.recordCollectionRun({
          runId,
          sourceName: 'microstructure',
          code: null,
          fromDate: config.fromDate,
          toDate: effectiveTradingToDate,
          status: 'skipped',
          rowsWritten: 0,
          reason: `clamped_to_completed_trading_day(effectiveTo=${effectiveTradingToDate} < from=${config.fromDate})`,
          startedAt,
          finishedAt: nowIso(),
        });
      } else {
        try {
          const inProcessRows = sharedMicrostructureAggregator
            .getDailySummaries()
            .filter(
              (r) =>
                r.tickCount > 0 &&
                r.date >= config.fromDate &&
                r.date <= effectiveTradingToDate,
            );
          const spooledRows = readMicrostructureSpoolSnapshot({
            spoolPath: config.microstructureSpoolPath,
            env,
            fromDate: config.fromDate,
            toDate: effectiveTradingToDate,
          });

          const mergedByKey = new Map<string, (typeof inProcessRows)[number]>();
          for (const r of spooledRows) mergedByKey.set(`${r.date}:${r.code}`, r);
          for (const r of inProcessRows) {
            const prev = mergedByKey.get(`${r.date}:${r.code}`);
            if (!prev || r.tickCount >= prev.tickCount) {
              mergedByKey.set(`${r.date}:${r.code}`, r);
            }
          }

          const rowsToWrite = [...mergedByKey.values()];
          const written = store.upsertMicrostructureDaily(rowsToWrite);
          store.recordCollectionRun({
            runId,
            sourceName: 'microstructure',
            code: null,
            fromDate: config.fromDate,
            toDate: effectiveTradingToDate,
            status: written > 0 ? 'ok' : 'skipped',
            rowsWritten: written,
            reason:
              written > 0
                ? null
                : 'skipped (sharedMicrostructureAggregator in-process empty & no exported spool snapshot)',
            startedAt,
            finishedAt: nowIso(),
          });
          log(`[microstructure] tickCount > 0 미시구조 요약 ${written}행 적재 완료`);
        } catch (err) {
          store.recordCollectionRun({
            runId,
            sourceName: 'microstructure',
            code: null,
            fromDate: config.fromDate,
            toDate: effectiveTradingToDate,
            status: 'failed',
            rowsWritten: 0,
            reason: safeRedact(err instanceof Error ? err.message : String(err)),
            startedAt,
            finishedAt: nowIso(),
          });
        }
      }
    }

    const stats = store.getWarehouseStats();
    log(
      `[alpha-warehouse] 완료: digest=${stats.datasetDigest} size=${stats.fileSizeBytes ?? 0}B ` +
        `universe=${stats.tables.pit_universe_membership.rowCount} ` +
        `bars=${stats.tables.pit_daily_bars_dual.rowCount} ` +
        `flows=${stats.tables.pit_investor_flows.rowCount} ` +
        `macro=${stats.tables.pit_macro_daily.rowCount} ` +
        `etfGraph=${stats.tables.pit_etf_graph.rowCount} ` +
        `fundamentals=${stats.tables.pit_fundamentals.rowCount} ` +
        `microstructure=${stats.tables.pit_microstructure_daily.rowCount}`,
    );

    return {
      runId,
      dryRun: false,
      dbPath: config.dbPath,
      plannedSymbolsCount: symbols.length,
      trackSCount,
      trackECount,
      delistedPlannedCount,
      stats,
    };
  } finally {
    kisClient?.close();
    store.close();
  }
}

function printCliHelp(): void {
  process.stdout.write(
    [
      '사용법: npx tsx scripts/collect-alpha-warehouse.ts [옵션]',
      '',
      '옵션:',
      '  --db <path>                 PIT 웨어하우스 SQLite 경로 (기본: ~/.local/share/gon-stock03/data/alpha-warehouse.sqlite)',
      '  --dry-run                   DB 생성/쓰기 없이 유니버스 선정 및 실행 계획만 출력',
      '  --tracks S,E                수집 트랙 (S=보통주+상폐복원, E=연금적격 실물 1x ETF 98종; 기본: S,E)',
      '  --from YYYY-MM-DD           수집 시작일 (기본: 2021-01-01)',
      '  --to YYYY-MM-DD             수집 종료일 (기본: 오늘 KST)',
      '  --sources <csv>             universe,bars,flows,fundamentals,macro,etf-graph,microstructure',
      '  --limit <n>                 수집 종목 수 상한 (스모크·부분 점검용)',
      '  --resume                    최신 거래일까지 이미 적재된 종목 자동 스킵',
      '  --concurrency <n>           공개 소스 병렬 워커 수 (기본: 8)',
      '  --delay-ms <n>              공개 페이지 요청 간 지연 ms (기본: 20)',
      '  --api-origin <url>          로컬 읽기 전용 API Origin (기본: http://127.0.0.1:4304)',
      '  --help                      도움말 출력',
      '',
    ].join('\n'),
  );
}

const isExecutedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isExecutedDirectly && existsSync(fileURLToPath(import.meta.url))) {
  (async () => {
    const config = parseCollectAlphaWarehouseCliArgs(process.argv.slice(2));
    if (config.help) {
      printCliHelp();
      return;
    }
    const result = await runAlphaWarehouseCollection({ config });
    if (result.stats) {
      process.stdout.write(`${JSON.stringify(result.stats, null, 2)}\n`);
    }
  })().catch((err) => {
    const safeMsg = redactSensitive(err instanceof Error ? err.stack ?? err.message : String(err));
    process.stderr.write(`[alpha-warehouse] 치명적 오류: ${safeMsg}\n`);
    process.exitCode = 1;
  });
}
