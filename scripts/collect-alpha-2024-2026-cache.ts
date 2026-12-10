/**
 * 2024-2026 3개년 연 40%+ 알파 리서치용 단 1회 읽기 전용 배치 시세·거시 동결 수집기.
 *
 * 운영 안전 불변식:
 * - 반드시 `flock -w 120 /tmp/gon-stock03-kis.lock` 잠금 하에서 실행한다.
 * - `:memory:` SQLite `Store` + 임시 격리 `leaseDir`을 사용하여 상시 운영 서버(`4303`/`4304`) 및
 *   운영 원장(`~/.local/share/gon-stock03/data`, `~/srv/gon-stock03/active`)에 단 1바이트도 접근하지 않는다.
 * - 네트워크 방화벽 래퍼(`createReadOnlyCollectorTransport`)가 KIS `/oauth2/tokenP`, `FHKST03010100`(일봉 조회),
 *   KIS 공개 종목 마스터 ZIP, FRED 공식 CSV 외의 모든 요청(주문·정정·취소·잔고·무장 API 등)을 원천 차단한다.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KisClient, PAPER_KIS_REST_ORIGIN } from '../server/kis.ts';
import {
  FRED_FIXED_CSV_PATH,
  FRED_FIXED_ORIGIN,
  MacroHistoryService,
} from '../server/macro-history.ts';
import { MarketData } from '../server/market-data.ts';
import { Store } from '../server/store.ts';
import { extractZipEntry } from '../server/zip-extract.ts';
import type { MacroObservation, MacroSeriesId } from '../shared/macro-history.ts';
import { addDays, masterUrl, type Exchange } from '../shared/market-data.ts';
import {
  ALPHA_2024_2026_CANDIDATE_SPECS,
  DEFAULT_MIN_2023_MEDIAN_TRADING_VALUE_WON,
  HISTORICAL_2022_SURVIVORSHIP_AUDIT_STOCKS,
  UNIVERSE_LIQUIDITY_EVAL_FROM_YMD,
  UNIVERSE_LIQUIDITY_EVAL_TO_YMD,
  UNIVERSE_MAX_FIRST_BAR_YMD,
  UNIVERSE_REQUIRED_LAST_BAR_YMD,
  buildDomesticCommonStockSpec,
  classifyKrxEtfFromMaster,
  type AlphaUniverseCandidateSpec,
} from '../shared/research/alpha-2024-2026-universe.ts';
import {
  applyKisRecords,
  fetchKisSecretsViaUniversalAuth,
  kisVariables,
  readMachineAuthConfig,
} from './infisical-dev.ts';

export const DEFAULT_CACHE_DIR = '/tmp/gon-stock03-alpha-2024-2026-cache';
export const COLLECT_FROM_YMD = '20220101';
export const COLLECT_TO_YMD = '20261209';
export const MACRO_COLLECT_FROM_YMD = '20210601';

export interface FrozenDailyBar {
  readonly date: string;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly tradingValue: number;
  readonly tradingValueSource: 'kis_acml_tr_pbmn' | 'ohlc4_x_volume';
}

export interface FrozenSymbolPayload {
  readonly code: string;
  readonly name: string;
  readonly from: string;
  readonly to: string;
  readonly adjustment: 'adjusted';
  readonly collectedAt: string;
  readonly bars: readonly FrozenDailyBar[];
}

export interface FrozenSymbolManifestEntry extends AlphaUniverseCandidateSpec {
  readonly actualName: string;
  readonly firstBarDate: string | null;
  readonly lastBarDate: string | null;
  readonly totalBars: number;
  readonly warmupBarsBefore2023: number;
  readonly warmupBarsBefore2024: number;
  readonly bars2023Count: number;
  readonly median2023TradingValueWon: number;
  readonly mean2023TradingValueWon: number;
  readonly eligibleDateRange: boolean;
  readonly eligibleLiquidity10BWon: boolean;
  readonly eligibleLiquidity5BWon: boolean;
  readonly admittedPrimary: boolean;
  readonly rejectionReason: string | null;
  readonly fileRelPath: string;
  readonly sha256: string;
}

export interface FrozenDatasetManifest {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly collectFrom: string;
  readonly collectTo: string;
  readonly macroCollectFrom: string;
  readonly min2023MedianTradingValueWon: number;
  readonly safetyAudit: {
    readonly storePath: ':memory:';
    readonly orderMutationApiCalls: 0;
    readonly httpCallCounts: Readonly<Record<string, number>>;
  };
  readonly macroFile: {
    readonly fileRelPath: string;
    readonly sha256: string;
    readonly seriesCounts: Readonly<Record<MacroSeriesId, number>>;
    readonly firstDates: Readonly<Record<MacroSeriesId, string | null>>;
    readonly lastDates: Readonly<Record<MacroSeriesId, string | null>>;
  };
  readonly symbols: readonly FrozenSymbolManifestEntry[];
}

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function writeAtomicJson(targetPath: string, data: unknown): string {
  mkdirSync(dirname(targetPath), { recursive: true });
  const raw = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmpPath, raw, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, targetPath);
  return sha256Hex(raw);
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function computeMean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return Math.round(sum / values.length);
}

function resolveCandidateAuthCwds(): string[] {
  const cwds = [process.cwd()];
  try {
    const gitCommonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (gitCommonDir) {
      const mainRoot = dirname(resolve(process.cwd(), gitCommonDir));
      if (!cwds.includes(mainRoot)) cwds.push(mainRoot);
    }
  } catch {
    // ignore git lookup errors
  }
  return cwds;
}

export async function resolveReadOnlyKisCredentials(): Promise<{
  key: string;
  secret: string;
  account: string;
  product: string;
}> {
  const localEnv: NodeJS.ProcessEnv = {
    KIS_APP_KEY: process.env.KIS_APP_KEY,
    KIS_APP_SECRET: process.env.KIS_APP_SECRET,
    KIS_CANO: process.env.KIS_CANO,
    KIS_ACNT_PRDT_CD: process.env.KIS_ACNT_PRDT_CD,
  };
  if (kisVariables.every((k) => Boolean(localEnv[k]?.trim()))) {
    return {
      key: localEnv.KIS_APP_KEY!.trim(),
      secret: localEnv.KIS_APP_SECRET!.trim(),
      account: localEnv.KIS_CANO!.trim(),
      product: localEnv.KIS_ACNT_PRDT_CD!.trim(),
    };
  }

  for (const candidateCwd of resolveCandidateAuthCwds()) {
    const auth = readMachineAuthConfig(process.env, candidateCwd);
    if (auth.kind === 'error') {
      throw new Error(`Infisical 머신 인증 설정 오류: ${auth.reason}`);
    }
    if (auth.kind === 'ok') {
      const secretsRes = await fetchKisSecretsViaUniversalAuth(auth.config);
      if (!secretsRes.ok) {
        throw new Error(`Infisical KIS 비밀 조회 실패: ${secretsRes.reason}`);
      }
      const applied = applyKisRecords(localEnv, secretsRes.records);
      if (!applied.ok) {
        throw new Error(`KIS 필수 비밀 누락 또는 충돌${applied.diagnosis}`);
      }
      return {
        key: localEnv.KIS_APP_KEY!.trim(),
        secret: localEnv.KIS_APP_SECRET!.trim(),
        account: localEnv.KIS_CANO!.trim(),
        product: localEnv.KIS_ACNT_PRDT_CD!.trim(),
      };
    }
  }

  throw new Error('KIS 읽기 전용 시세 인증 정보를 환경변수 또는 Infisical Machine Identity에서 찾지 못했습니다.');
}

/**
 * 읽기 전용 수집 방화벽 및 `acml_tr_pbmn`(일별 거래대금) 비파괴 관측 transport 생성기.
 */
export function createReadOnlyCollectorTransport(baseTransport: typeof fetch = fetch): {
  transport: typeof fetch;
  tradingValueByCodeDate: Map<string, number>;
  tradingValueBySeriesCodeDate: Map<string, number>;
  httpCallCounts: Record<string, number>;
} {
  const tradingValueByCodeDate = new Map<string, number>();
  const tradingValueBySeriesCodeDate = new Map<string, number>();
  const httpCallCounts: Record<string, number> = {};

  const transport: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (
      init?.method ??
      (typeof input === 'object' && !(input instanceof URL) ? input.method : 'GET') ??
      'GET'
    ).toUpperCase();
    const parsed = new URL(rawUrl);

    const isKisToken =
      method === 'POST' &&
      parsed.origin === PAPER_KIS_REST_ORIGIN &&
      parsed.pathname === '/oauth2/tokenP';
    const isKisDailyChart =
      method === 'GET' &&
      parsed.origin === PAPER_KIS_REST_ORIGIN &&
      parsed.pathname === '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice';
    const isKisMasterZip =
      method === 'GET' &&
      parsed.origin === 'https://new.real.download.dws.co.kr' &&
      (parsed.pathname === '/common/master/kospi_code.mst.zip' ||
        parsed.pathname === '/common/master/kosdaq_code.mst.zip');
    const isFredCsv =
      method === 'GET' &&
      parsed.origin === FRED_FIXED_ORIGIN &&
      parsed.pathname === FRED_FIXED_CSV_PATH;

    if (!isKisToken && !isKisDailyChart && !isKisMasterZip && !isFredCsv) {
      throw new Error(
        `READ_ONLY_FIREWALL_BLOCKED: 허용되지 않은 네트워크 호출(${method} ${parsed.origin}${parsed.pathname})을 즉시 차단했습니다.`,
      );
    }

    const countKey = `${method} ${parsed.origin}${parsed.pathname}`;
    httpCallCounts[countKey] = (httpCallCounts[countKey] ?? 0) + 1;

    const response = await baseTransport(input, init);

    if (isKisDailyChart && response.ok) {
      const code = parsed.searchParams.get('FID_INPUT_ISCD')?.trim() ?? '';
      const adjSeries =
        parsed.searchParams.get('FID_ORG_ADJ_PRC')?.trim() === '0' ? 'adjusted' : 'raw';
      if (code) {
        try {
          const clonedJson = (await response.clone().json()) as {
            rt_cd?: unknown;
            output2?: unknown;
          };
          if (clonedJson?.rt_cd === '0' && Array.isArray(clonedJson.output2)) {
            for (const item of clonedJson.output2) {
              if (!item || typeof item !== 'object') continue;
              const rec = item as Record<string, unknown>;
              const d = typeof rec.stck_bsop_date === 'string' ? rec.stck_bsop_date.trim() : '';
              const pbmn = typeof rec.acml_tr_pbmn === 'string' ? rec.acml_tr_pbmn.trim() : '';
              if (/^\d{8}$/.test(d) && /^\d+$/.test(pbmn)) {
                const val = Number(pbmn);
                if (Number.isSafeInteger(val) && val >= 0) {
                  tradingValueBySeriesCodeDate.set(`${adjSeries}:${code}:${d}`, val);
                  if (adjSeries === 'raw' || !tradingValueByCodeDate.has(`${code}:${d}`)) {
                    tradingValueByCodeDate.set(`${code}:${d}`, val);
                  }
                }
              }
            }
          }
        } catch {
          // 본문 파싱 검증은 KisClient.dailyPage가 수행하므로 관측 실패만 격리
        }
      }
    }

    return response;
  };

  return {
    transport,
    tradingValueByCodeDate,
    tradingValueBySeriesCodeDate,
    httpCallCounts,
  };
}

async function runBatchFreeze(cacheDir = DEFAULT_CACHE_DIR): Promise<void> {
  mkdirSync(join(cacheDir, 'bars'), { recursive: true });
  const ephemeralLeaseDir = join(cacheDir, 'ephemeral-lease');
  mkdirSync(ephemeralLeaseDir, { recursive: true });

  const { transport, tradingValueByCodeDate, httpCallCounts } =
    createReadOnlyCollectorTransport(fetch);
  const creds = await resolveReadOnlyKisCredentials();

  const store = new Store(':memory:', {
    leaseOptions: { leaseDir: ephemeralLeaseDir },
  });
  const kis = new KisClient(creds, transport, 1100, PAPER_KIS_REST_ORIGIN, Date.now);
  const marketData = new MarketData(store, kis, transport);
  const macroService = new MacroHistoryService({ transport });

  try {
    process.stdout.write(`[1/3] FRED 거시 지표 4종(${MACRO_COLLECT_FROM_YMD}..${COLLECT_TO_YMD}) 수집 시작...\n`);
    const macroSeriesIds: readonly MacroSeriesId[] = ['SP500', 'NASDAQCOM', 'VIXCLS', 'DGS10'];
    const macroResp = await macroService.query({
      series: [...macroSeriesIds],
      from: MACRO_COLLECT_FROM_YMD,
      to: COLLECT_TO_YMD,
    });

    const macroData: Record<MacroSeriesId, readonly MacroObservation[]> = {
      SP500: [],
      NASDAQCOM: [],
      VIXCLS: [],
      DGS10: [],
    };
    const seriesCounts = {} as Record<MacroSeriesId, number>;
    const firstDates = {} as Record<MacroSeriesId, string | null>;
    const lastDates = {} as Record<MacroSeriesId, string | null>;

    for (const id of macroSeriesIds) {
      const item = macroResp.series[id];
      if (!item?.ok || item.observations.length === 0) {
        throw new Error(`FRED ${id} 수집 실패: ${item?.error ?? '관측치 0건'}`);
      }
      macroData[id] = item.observations;
      seriesCounts[id] = item.observations.length;
      firstDates[id] = item.observations[0]?.date ?? null;
      lastDates[id] = item.observations.at(-1)?.date ?? null;
    }

    const macroRelPath = 'macro.json';
    const macroSha256 = writeAtomicJson(join(cacheDir, macroRelPath), {
      from: MACRO_COLLECT_FROM_YMD,
      to: COLLECT_TO_YMD,
      collectedAt: new Date().toISOString(),
      series: macroData,
    });
    process.stdout.write(
      `[1/3] FRED 거시 지표 동결 완료: SP500=${seriesCounts.SP500}, NASDAQCOM=${seriesCounts.NASDAQCOM}, VIXCLS=${seriesCounts.VIXCLS}, DGS10=${seriesCounts.DGS10}\n`,
    );

    process.stdout.write(`[2/3] KIS 공식 종목 마스터(KOSPI/KOSDAQ) 인메모리 동기화...\n`);
    await marketData.syncMastersAtomic('alpha-2024-2026-freeze');
    const masterMap = new Map(
      store.masterData().instruments.map((inst) => [inst.code, inst]),
    );

    process.stdout.write(
      `[3/3] 2계층 ETF 후보 ${ALPHA_2024_2026_CANDIDATE_SPECS.length}종 수정주가 일봉(${COLLECT_FROM_YMD}..${COLLECT_TO_YMD}) 배치 수집 시작...\n`,
    );

    const rawSymbolEntries: Array<{
      spec: AlphaUniverseCandidateSpec;
      actualName: string;
      bars: readonly FrozenDailyBar[];
      fileRelPath: string;
      sha256: string;
    }> = [];

    for (let idx = 0; idx < ALPHA_2024_2026_CANDIDATE_SPECS.length; idx++) {
      const spec = ALPHA_2024_2026_CANDIDATE_SPECS[idx];
      const masterRow = masterMap.get(spec.code);
      const actualName = masterRow?.name ?? spec.expectedName;
      const barRelPath = `bars/${spec.code}.json`;
      const barAbsPath = join(cacheDir, barRelPath);

      let frozenBars: FrozenDailyBar[] | null = null;
      let fileSha = '';

      if (existsSync(barAbsPath)) {
        try {
          const rawExisting = readFileSync(barAbsPath, 'utf8');
          const parsed = JSON.parse(rawExisting) as FrozenSymbolPayload;
          if (
            parsed.code === spec.code &&
            parsed.from === COLLECT_FROM_YMD &&
            parsed.to === COLLECT_TO_YMD &&
            parsed.adjustment === 'adjusted' &&
            Array.isArray(parsed.bars) &&
            parsed.bars.length > 0 &&
            parsed.bars.at(-1)?.date === UNIVERSE_REQUIRED_LAST_BAR_YMD
          ) {
            frozenBars = [...parsed.bars];
            fileSha = sha256Hex(rawExisting);
            process.stdout.write(
              `  [${idx + 1}/${ALPHA_2024_2026_CANDIDATE_SPECS.length}] ${spec.code} (${actualName}) 기존 동결 캐시 재사용 (${frozenBars.length}봉)\n`,
            );
          }
        } catch {
          frozenBars = null;
        }
      }

      if (!frozenBars) {
        const runId = randomUUID();
        let run = marketData.start({
          id: runId,
          code: spec.code,
          from: COLLECT_FROM_YMD,
          to: COLLECT_TO_YMD,
          adjustment: 'adjusted',
        });

        while (!run.coverageComplete) {
          run = await marketData.step(runId);
          if (run.status.error) {
            throw new Error(
              `종목 ${spec.code}(${actualName}) 일봉 수집 오류: ${run.status.error}`,
            );
          }
        }

        const storedBars = store
          .dailyBars(runId)
          .slice()
          .sort((a, b) => a.date.localeCompare(b.date));

        frozenBars = storedBars.map((b) => {
          const kisPbmn = tradingValueByCodeDate.get(`${spec.code}:${b.date}`);
          if (kisPbmn !== undefined && kisPbmn > 0) {
            return {
              date: b.date,
              open: b.open,
              high: b.high,
              low: b.low,
              close: b.close,
              volume: b.volume,
              tradingValue: kisPbmn,
              tradingValueSource: 'kis_acml_tr_pbmn' as const,
            };
          }
          const fallbackVal = Math.round(((b.open + b.high + b.low + b.close) / 4) * b.volume);
          return {
            date: b.date,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
            volume: b.volume,
            tradingValue: fallbackVal,
            tradingValueSource: 'ohlc4_x_volume' as const,
          };
        });

        const payload: FrozenSymbolPayload = {
          code: spec.code,
          name: actualName,
          from: COLLECT_FROM_YMD,
          to: COLLECT_TO_YMD,
          adjustment: 'adjusted',
          collectedAt: new Date().toISOString(),
          bars: frozenBars,
        };
        fileSha = writeAtomicJson(barAbsPath, payload);
        process.stdout.write(
          `  [${idx + 1}/${ALPHA_2024_2026_CANDIDATE_SPECS.length}] ${spec.code} (${actualName}) 수집 완료: ${frozenBars.length}봉 (${frozenBars[0]?.date ?? 'none'}..${frozenBars.at(-1)?.date ?? 'none'})\n`,
        );
      }

      rawSymbolEntries.push({
        spec,
        actualName,
        bars: frozenBars,
        fileRelPath: barRelPath,
        sha256: fileSha,
      });
    }

    // 1차 자격 평가 (날짜 범위 + 2023년 중앙값 거래대금)
    const prelim = rawSymbolEntries.map((entry) => {
      const { spec, actualName, bars, fileRelPath, sha256 } = entry;
      const firstBarDate = bars[0]?.date ?? null;
      const lastBarDate = bars.at(-1)?.date ?? null;
      const warmupBarsBefore2023 = bars.filter((b) => b.date < '20230102').length;
      const warmupBarsBefore2024 = bars.filter((b) => b.date < '20240102').length;
      const bars2023 = bars.filter(
        (b) => b.date >= UNIVERSE_LIQUIDITY_EVAL_FROM_YMD && b.date <= UNIVERSE_LIQUIDITY_EVAL_TO_YMD,
      );
      const tv2023 = bars2023.map((b) => b.tradingValue);
      const median2023TradingValueWon = computeMedian(tv2023);
      const mean2023TradingValueWon = computeMean(tv2023);

      const eligibleDateRange =
        firstBarDate !== null &&
        firstBarDate <= UNIVERSE_MAX_FIRST_BAR_YMD &&
        lastBarDate === UNIVERSE_REQUIRED_LAST_BAR_YMD &&
        warmupBarsBefore2024 >= 250;
      const eligibleLiquidity10BWon =
        median2023TradingValueWon >= DEFAULT_MIN_2023_MEDIAN_TRADING_VALUE_WON;
      const eligibleLiquidity5BWon = median2023TradingValueWon >= 500_000_000;

      return {
        spec,
        actualName,
        firstBarDate,
        lastBarDate,
        totalBars: bars.length,
        warmupBarsBefore2023,
        warmupBarsBefore2024,
        bars2023Count: bars2023.length,
        median2023TradingValueWon,
        mean2023TradingValueWon,
        eligibleDateRange,
        eligibleLiquidity10BWon,
        eligibleLiquidity5BWon,
        fileRelPath,
        sha256,
      };
    });

    // 동일 duplicateBenchmarkGroup 내에서 2023 중앙값 거래대금 최상위 1종목 선정 (사전 중복 제거)
    const bestCodeByGroup = new Map<string, string>();
    const bestTvByGroup = new Map<string, number>();
    for (const row of prelim) {
      if (!row.eligibleDateRange || !row.eligibleLiquidity10BWon) continue;
      const prevTv = bestTvByGroup.get(row.spec.duplicateBenchmarkGroup) ?? -1;
      if (row.median2023TradingValueWon > prevTv) {
        bestTvByGroup.set(row.spec.duplicateBenchmarkGroup, row.median2023TradingValueWon);
        bestCodeByGroup.set(row.spec.duplicateBenchmarkGroup, row.spec.code);
      }
    }

    const manifestSymbols: FrozenSymbolManifestEntry[] = prelim.map((row) => {
      let admittedPrimary = false;
      let rejectionReason: string | null = null;
      if (!row.eligibleDateRange) {
        rejectionReason = `상장일/연속거래 미달 (first=${row.firstBarDate ?? 'none'} > ${UNIVERSE_MAX_FIRST_BAR_YMD} 또는 last=${row.lastBarDate ?? 'none'})`;
      } else if (!row.eligibleLiquidity10BWon) {
        rejectionReason = `2023년 중앙값 거래대금 미달 (${(row.median2023TradingValueWon / 1e8).toFixed(2)}억 < 10.00억)`;
      } else if (bestCodeByGroup.get(row.spec.duplicateBenchmarkGroup) !== row.spec.code) {
        const winner = bestCodeByGroup.get(row.spec.duplicateBenchmarkGroup)!;
        rejectionReason = `동일 기초지수(${row.spec.duplicateBenchmarkGroup}) 내 2023 유동성 상위 대표종목(${winner})으로 일원화`;
      } else {
        admittedPrimary = true;
      }

      return {
        ...row.spec,
        actualName: row.actualName,
        firstBarDate: row.firstBarDate,
        lastBarDate: row.lastBarDate,
        totalBars: row.totalBars,
        warmupBarsBefore2023: row.warmupBarsBefore2023,
        warmupBarsBefore2024: row.warmupBarsBefore2024,
        bars2023Count: row.bars2023Count,
        median2023TradingValueWon: row.median2023TradingValueWon,
        mean2023TradingValueWon: row.mean2023TradingValueWon,
        eligibleDateRange: row.eligibleDateRange,
        eligibleLiquidity10BWon: row.eligibleLiquidity10BWon,
        eligibleLiquidity5BWon: row.eligibleLiquidity5BWon,
        admittedPrimary,
        rejectionReason,
        fileRelPath: row.fileRelPath,
        sha256: row.sha256,
      };
    });

    const manifest: FrozenDatasetManifest = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      collectFrom: COLLECT_FROM_YMD,
      collectTo: COLLECT_TO_YMD,
      macroCollectFrom: MACRO_COLLECT_FROM_YMD,
      min2023MedianTradingValueWon: DEFAULT_MIN_2023_MEDIAN_TRADING_VALUE_WON,
      safetyAudit: {
        storePath: ':memory:',
        orderMutationApiCalls: 0,
        httpCallCounts,
      },
      macroFile: {
        fileRelPath: macroRelPath,
        sha256: macroSha256,
        seriesCounts,
        firstDates,
        lastDates,
      },
      symbols: manifestSymbols,
    };

    const manifestSha = writeAtomicJson(join(cacheDir, 'manifest.json'), manifest);
    const tierAAdmitted = manifestSymbols.filter((s) => s.tier === 'A' && s.admittedPrimary).length;
    const tierBAdmitted = manifestSymbols.filter((s) => s.tier === 'B' && s.admittedPrimary).length;
    process.stdout.write(
      `\n[완료] manifest.json 동결 완료 (sha256=${manifestSha.slice(0, 16)}...)\n` +
        `  - Tier A 편입: ${tierAAdmitted}종 / 후보 ${manifestSymbols.filter((s) => s.tier === 'A').length}종\n` +
        `  - Tier B 편입: ${tierBAdmitted}종 / 후보 ${manifestSymbols.filter((s) => s.tier === 'B').length}종\n` +
        `  - KIS 주문/변경 API 호출: 0건 (검증 완료)\n`,
    );
  } finally {
    macroService.close();
    marketData.close();
    kis.close();
    store.close();
    rmSync(ephemeralLeaseDir, { recursive: true, force: true });
  }
}

export interface Stage3SymbolManifestEntry extends FrozenSymbolManifestEntry {
  readonly median2022TradingValueWon: number;
  readonly mean2022TradingValueWon: number;
  readonly bars2022Count: number;
  readonly delistedOrMergedBeforeEnd: boolean;
  readonly rank2022StockMedianTv: number | null;
  readonly rank2022StockMeanTv: number | null;
}

export interface Stage3ExtendedManifest {
  readonly schemaVersion: 2;
  readonly generatedAt: string;
  readonly collectFrom: string;
  readonly collectTo: string;
  readonly macroCollectFrom: string;
  readonly safetyAudit: {
    readonly storePath: ':memory:';
    readonly orderMutationApiCalls: 0;
    readonly httpCallCounts: Readonly<Record<string, number>>;
  };
  readonly macroFile: FrozenDatasetManifest['macroFile'];
  readonly etfMasterCensusSummary: {
    readonly totalPre202206EtfsProbed: number;
    readonly cachedFullBarEtfsCount: number;
    readonly censusFileRelPath: string;
    readonly censusSha256: string;
  };
  readonly stock2022CensusSummary: {
    readonly totalCandidateStocksProbed: number;
    readonly cachedTop2022StocksCount: number;
    readonly mergedOrDelistedIncludedCodes: readonly string[];
    readonly censusFileRelPath: string;
    readonly censusSha256: string;
  };
  readonly symbols: readonly Stage3SymbolManifestEntry[];
}

interface RawMasterRow {
  readonly exchange: Exchange;
  readonly code: string;
  readonly name: string;
  readonly group: string;
  readonly listedAt: string;
  readonly basePrice: number;
  readonly sharesK: number;
  readonly approxAumOrMcap100M: number;
  readonly isKospi200: boolean;
  readonly isKosdaq150: boolean;
  readonly liquidation: boolean;
}

async function fetchRawMasterRows(transport: typeof fetch): Promise<RawMasterRow[]> {
  const rows: RawMasterRow[] = [];
  for (const exchange of ['KOSPI', 'KOSDAQ'] as const) {
    const resp = await transport(masterUrl(exchange), { redirect: 'error' });
    if (!resp.ok) {
      throw new Error(`${exchange} 종목 마스터 다운로드 실패: status=${resp.status}`);
    }
    const zipBuf = Buffer.from(await resp.arrayBuffer());
    const mstBytes = extractZipEntry(zipBuf, `${exchange.toLowerCase()}_code.mst`);
    const text = new TextDecoder('euc-kr', { fatal: true }).decode(mstBytes);
    const tail = exchange === 'KOSPI' ? 227 : 221;
    const flagOffset = exchange === 'KOSPI' ? 60 : 55;
    for (const line of text.split(/\r?\n/)) {
      if (!line || line.length <= 21 + tail) continue;
      const code = line.slice(0, 9).trim();
      const name = line.slice(21, -tail).trim();
      const t = line.slice(-tail);
      const group = t.slice(0, 2);
      const basePrice = Number(exchange === 'KOSPI' ? t.slice(41, 50) : t.slice(36, 45));
      const listedAt = exchange === 'KOSPI' ? t.slice(105, 113) : t.slice(100, 108);
      const sharesK = Number(exchange === 'KOSPI' ? t.slice(113, 128) : t.slice(108, 123));
      const approxAumOrMcap100M = Math.round((basePrice * sharesK * 1000) / 1e8);
      const liquidation = t[flagOffset + 1] === 'Y';
      const isKospi200 =
        exchange === 'KOSPI' && t[19] !== '0' && t[19] !== 'N' && t[19] !== ' ';
      const isKosdaq150 = exchange === 'KOSDAQ' && t[17] === 'Y';
      rows.push({
        exchange,
        code,
        name,
        group,
        listedAt,
        basePrice,
        sharesK,
        approxAumOrMcap100M,
        isKospi200,
        isKosdaq150,
        liquidation,
      });
    }
  }
  return rows;
}

async function fetchWindowBarsViaKis(params: {
  kis: KisClient;
  tradingValueByCodeDate: ReadonlyMap<string, number>;
  code: string;
  from: string;
  to: string;
}): Promise<FrozenDailyBar[]> {
  const { kis, tradingValueByCodeDate, code, from, to } = params;
  const byDate = new Map<string, FrozenDailyBar>();
  let cur = from;
  while (cur <= to) {
    // 127 달력일 창은 항상 KRX 거래일 92일 이하(< 100봉 상한)이므로 절단 0건 보장
    const chunkEnd = [addDays(cur, 127), to].sort()[0];
    const page = await kis.dailyPage(
      { id: randomUUID(), code, from, to, adjustment: 'adjusted' },
      cur,
      chunkEnd,
    );
    for (const b of page) {
      const kisPbmn = tradingValueByCodeDate.get(`${code}:${b.date}`);
      const suspended = b.open === 0 && b.high === 0 && b.low === 0 && b.volume === 0;
      const fallbackVal = suspended
        ? 0
        : Math.round(((b.open + b.high + b.low + b.close) / 4) * b.volume);
      byDate.set(b.date, {
        date: b.date,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
        tradingValue: kisPbmn !== undefined && kisPbmn >= 0 ? kisPbmn : fallbackVal,
        tradingValueSource:
          kisPbmn !== undefined && kisPbmn >= 0 ? 'kis_acml_tr_pbmn' : 'ohlc4_x_volume',
      });
    }
    cur = addDays(chunkEnd, 1);
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function tryReadCachedBars(
  cacheDir: string,
  code: string,
  allowEarlyEndForMerged = false,
): { payload: FrozenSymbolPayload; sha256: string } | null {
  const abs = join(cacheDir, `bars/${code}.json`);
  if (!existsSync(abs)) return null;
  try {
    const raw = readFileSync(abs, 'utf8');
    const parsed = JSON.parse(raw) as FrozenSymbolPayload;
    if (
      parsed.code === code &&
      parsed.from === COLLECT_FROM_YMD &&
      parsed.to === COLLECT_TO_YMD &&
      parsed.adjustment === 'adjusted' &&
      Array.isArray(parsed.bars) &&
      parsed.bars.length > 0 &&
      (allowEarlyEndForMerged || parsed.bars.at(-1)?.date === UNIVERSE_REQUIRED_LAST_BAR_YMD)
    ) {
      return { payload: parsed, sha256: sha256Hex(raw) };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Stage 3 무스누핑(Zero-Snooping) KRX ETF 마스터 전수 점검 및 2022년 거래대금 상위 국내 대형주 보충 동결 수집기.
 * - 기존 `manifest.json` 및 50종 ETF 캐시를 100% 보존하면서,
 *   ① `2022-06-01` 이전 상장된 KRX 전수 ETF(`493`종)의 2023H2/2025H2 유동성 전수 조사(`etf-master-census.json`) + 고유동성 누락 ETF 전 기간(`2022..2026`) 보충,
 *   ② KRX 보통주 대형주 + 흡수합병·이전상장·급락 생존편향 점검 종목(`셀트리온헬스케어 091990`, `메리츠증권 008560`, `엘앤에프 066970`, `위메이드 112040` 등)의
 *      2022년 연간 거래대금 전수 조사(`stock-2022-census.json`) + 기계적 상위 40종목(중앙값 Top 40 ∪ 평균 Top 40) 전 기간 보충,
 *   ③ 통합 확장 매니페스트(`manifest-stage3.json`)를 생성한다.
 */
export async function runStage3SupplementFreeze(cacheDir = DEFAULT_CACHE_DIR): Promise<void> {
  mkdirSync(join(cacheDir, 'bars'), { recursive: true });
  const ephemeralLeaseDir = join(cacheDir, 'ephemeral-lease-stage3');
  mkdirSync(ephemeralLeaseDir, { recursive: true });

  const baseManifestRaw = readFileSync(join(cacheDir, 'manifest.json'), 'utf8');
  const baseManifest = JSON.parse(baseManifestRaw) as FrozenDatasetManifest;

  const { transport, tradingValueByCodeDate, httpCallCounts } =
    createReadOnlyCollectorTransport(fetch);
  const creds = await resolveReadOnlyKisCredentials();
  const store = new Store(':memory:', {
    leaseOptions: { leaseDir: ephemeralLeaseDir },
  });
  const kis = new KisClient(creds, transport, 1100, PAPER_KIS_REST_ORIGIN, Date.now);

  try {
    process.stdout.write(`[Stage3 1/4] KIS 공식 KOSPI/KOSDAQ 마스터 전수 파싱...\n`);
    const masterRows = await fetchRawMasterRows(transport);
    const masterByCode = new Map(masterRows.map((r) => [r.code, r]));

    // =========================================================================
    // Phase A: 2022-06-01 이전 상장 KRX ETF 마스터 493종 전수 유동성 센서스
    // =========================================================================
    const pre202206Etfs = masterRows.filter(
      (r) =>
        r.group === 'EF' &&
        /^\d{8}$/.test(r.listedAt) &&
        r.listedAt <= UNIVERSE_MAX_FIRST_BAR_YMD &&
        !r.liquidation,
    );
    process.stdout.write(
      `[Stage3 2/4] 2022-06-01 이전 상장 KRX ETF 마스터 전수 ${pre202206Etfs.length}종 유동성 센서스 시작...\n`,
    );

    interface EtfCensusRow {
      code: string;
      name: string;
      listedAt: string;
      approxAum100M: number;
      inStage1List: boolean;
      spec: AlphaUniverseCandidateSpec;
      probe2023H2Bars: number;
      median2023H2TradingValueWon: number;
      probe2025H2Bars: number;
      median2025H2TradingValueWon: number;
      selectedForFullBars: boolean;
      selectionReason: string;
    }

    const etfCensusPath = join(cacheDir, 'etf-master-census.json');
    let etfCensusRows: EtfCensusRow[] = [];
    const existingEtfCensusMap = new Map<string, EtfCensusRow>();
    if (existsSync(etfCensusPath)) {
      try {
        const prev = JSON.parse(readFileSync(etfCensusPath, 'utf8')) as {
          rows?: EtfCensusRow[];
        };
        if (Array.isArray(prev.rows)) {
          for (const r of prev.rows) existingEtfCensusMap.set(r.code, r);
        }
      } catch {
        // ignore partial census
      }
    }

    const stage1Set = new Set(ALPHA_2024_2026_CANDIDATE_SPECS.map((s) => s.code));

    for (let i = 0; i < pre202206Etfs.length; i++) {
      const row = pre202206Etfs[i];
      const spec = classifyKrxEtfFromMaster(row.code, row.name);
      const cachedFull = tryReadCachedBars(cacheDir, row.code, false);

      if (cachedFull) {
        const b23 = cachedFull.payload.bars.filter(
          (b) => b.date >= '20230715' && b.date <= '20231228',
        );
        const b25 = cachedFull.payload.bars.filter(
          (b) => b.date >= '20250715' && b.date <= '20251230',
        );
        const med23 = computeMedian(b23.map((b) => b.tradingValue));
        const med25 = computeMedian(b25.map((b) => b.tradingValue));
        etfCensusRows.push({
          code: row.code,
          name: row.name,
          listedAt: row.listedAt,
          approxAum100M: row.approxAumOrMcap100M,
          inStage1List: stage1Set.has(row.code),
          spec,
          probe2023H2Bars: b23.length,
          median2023H2TradingValueWon: med23,
          probe2025H2Bars: b25.length,
          median2025H2TradingValueWon: med25,
          selectedForFullBars: true,
          selectionReason: stage1Set.has(row.code) ? 'stage1_cached' : 'stage3_cached',
        });
        continue;
      }

      const prevCensus = existingEtfCensusMap.get(row.code);
      let b23Len = prevCensus?.probe2023H2Bars ?? 0;
      let med23 = prevCensus?.median2023H2TradingValueWon ?? 0;
      let b25Len = prevCensus?.probe2025H2Bars ?? 0;
      let med25 = prevCensus?.median2025H2TradingValueWon ?? 0;

      if (!prevCensus) {
        try {
          const page23 = await fetchWindowBarsViaKis({
            kis,
            tradingValueByCodeDate,
            code: row.code,
            from: '20230715',
            to: '20231228',
          });
          b23Len = page23.length;
          med23 = computeMedian(page23.map((b) => b.tradingValue));

          if (
            med23 < 1_000_000_000 &&
            row.approxAumOrMcap100M >= 1200 &&
            spec.role !== 'cash_parking_1x'
          ) {
            const page25 = await fetchWindowBarsViaKis({
              kis,
              tradingValueByCodeDate,
              code: row.code,
              from: '20250715',
              to: '20251230',
            });
            b25Len = page25.length;
            med25 = computeMedian(page25.map((b) => b.tradingValue));
          }
        } catch (err) {
          process.stderr.write(
            `  [경고] ETF ${row.code}(${row.name}) 센서스 조회 건너뜀: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }

      const isTopCashParkingRef = row.code === '423160' || row.code === '357870';
      const maxMed = Math.max(med23, med25);
      const selected =
        isTopCashParkingRef ||
        (spec.role !== 'cash_parking_1x' && maxMed >= 1_000_000_000) ||
        (spec.role !== 'cash_parking_1x' &&
          med23 >= 500_000_000 &&
          spec.duplicateBenchmarkGroup.startsWith('MASTER_ETF_'));

      etfCensusRows.push({
        code: row.code,
        name: row.name,
        listedAt: row.listedAt,
        approxAum100M: row.approxAumOrMcap100M,
        inStage1List: false,
        spec,
        probe2023H2Bars: b23Len,
        median2023H2TradingValueWon: med23,
        probe2025H2Bars: b25Len,
        median2025H2TradingValueWon: med25,
        selectedForFullBars: selected,
        selectionReason: selected
          ? isTopCashParkingRef
            ? 'top_cash_parking_reference'
            : `liquidity_pass(med23=${(med23 / 1e8).toFixed(1)}억,med25=${(med25 / 1e8).toFixed(1)}억)`
          : 'below_10B_liquidity_threshold',
      });

      if ((i + 1) % 50 === 0 || i + 1 === pre202206Etfs.length) {
        writeAtomicJson(etfCensusPath, {
          generatedAt: new Date().toISOString(),
          totalPre202206Etfs: etfCensusRows.length,
          selectedForFullBarsCount: etfCensusRows.filter((r) => r.selectedForFullBars).length,
          rows: etfCensusRows,
        });
        process.stdout.write(
          `  [ETF 센서스] ${i + 1}/${pre202206Etfs.length} 완료 (현재 전 기간 수집 대상=${etfCensusRows.filter((x) => x.selectedForFullBars).length}종)\n`,
        );
      }
    }

    const etfCensusSha256 = writeAtomicJson(etfCensusPath, {
      generatedAt: new Date().toISOString(),
      totalPre202206Etfs: etfCensusRows.length,
      selectedForFullBarsCount: etfCensusRows.filter((r) => r.selectedForFullBars).length,
      rows: etfCensusRows.sort(
        (a, b) => b.median2023H2TradingValueWon - a.median2023H2TradingValueWon,
      ),
    });

    const newEtfsToCollect = etfCensusRows.filter(
      (r) => r.selectedForFullBars && !tryReadCachedBars(cacheDir, r.code, false),
    );
    process.stdout.write(
      `[Stage3 2/4] 신규 고유동성 ETF ${newEtfsToCollect.length}종 전 기간(${COLLECT_FROM_YMD}..${COLLECT_TO_YMD}) 일봉 보충 수집...\n`,
    );
    for (let i = 0; i < newEtfsToCollect.length; i++) {
      const item = newEtfsToCollect[i];
      try {
        const bars = await fetchWindowBarsViaKis({
          kis,
          tradingValueByCodeDate,
          code: item.code,
          from: COLLECT_FROM_YMD,
          to: COLLECT_TO_YMD,
        });
        if (bars.length === 0) continue;
        const payload: FrozenSymbolPayload = {
          code: item.code,
          name: item.name,
          from: COLLECT_FROM_YMD,
          to: COLLECT_TO_YMD,
          adjustment: 'adjusted',
          collectedAt: new Date().toISOString(),
          bars,
        };
        writeAtomicJson(join(cacheDir, `bars/${item.code}.json`), payload);
        process.stdout.write(
          `  [신규 ETF ${i + 1}/${newEtfsToCollect.length}] ${item.code} (${item.name}) ${bars.length}봉 동결 (${bars[0]?.date}..${bars.at(-1)?.date})\n`,
        );
      } catch (err) {
        process.stderr.write(
          `  [경고] 신규 ETF ${item.code}(${item.name}) 전 기간 수집 건너뜀: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }

    // =========================================================================
    // Phase B: 2022년 연간 거래대금 기준 국내 대형 보통주 전수 스크리닝 및 Top-40 추출
    // =========================================================================
    const stockCandidateMap = new Map<
      string,
      { code: string; name: string; exchangeLabel: 'KOSPI' | 'KOSDAQ' | 'MERGED_EX_2022'; note: string }
    >();

    for (const r of masterRows) {
      if (r.group !== 'ST' || !/^[0-9]{6}$/.test(r.code) || r.liquidation) continue;
      if (r.name.endsWith('우') || r.name.endsWith('우B') || r.name.includes('스팩')) continue;
      if (r.code >= '415000') continue;
      if (r.isKospi200 || (r.isKosdaq150 && r.approxAumOrMcap100M >= 5000) || r.approxAumOrMcap100M >= 10000) {
        stockCandidateMap.set(r.code, {
          code: r.code,
          name: r.name,
          exchangeLabel: r.exchange,
          note: r.isKospi200 ? 'KOSPI200' : r.isKosdaq150 ? 'KOSDAQ150' : 'MCAP_GE_1T',
        });
      }
    }
    for (const h of HISTORICAL_2022_SURVIVORSHIP_AUDIT_STOCKS) {
      const m = masterByCode.get(h.code);
      stockCandidateMap.set(h.code, {
        code: h.code,
        name: m?.name ?? h.name,
        exchangeLabel: m ? m.exchange : 'MERGED_EX_2022',
        note: h.note,
      });
    }

    const stockCandidates = [...stockCandidateMap.values()];
    process.stdout.write(
      `[Stage3 3/4] 국내 대형주 + 합병/상장폐지/급락 점검 후보 ${stockCandidates.length}종 2022년 거래대금 전수 측정 시작...\n`,
    );

    interface Stock2022ProbeRow {
      code: string;
      name: string;
      exchangeLabel: 'KOSPI' | 'KOSDAQ' | 'MERGED_EX_2022';
      note: string;
      in2026Master: boolean;
      h2Bars2022: FrozenDailyBar[];
      h2Median2022TvWon: number;
      fullBars2022: FrozenDailyBar[];
      firstBar2022: string | null;
      bars2022Count: number;
      median2022TradingValueWon: number;
      mean2022TradingValueWon: number;
    }

    const stockProbes: Stock2022ProbeRow[] = [];
    for (let i = 0; i < stockCandidates.length; i++) {
      const cand = stockCandidates[i];
      const cached = tryReadCachedBars(cacheDir, cand.code, true);
      if (cached) {
        const b22 = cached.payload.bars.filter((b) => b.date >= '20220103' && b.date <= '20221229');
        const h2 = b22.filter((b) => b.date >= '20220801');
        stockProbes.push({
          code: cand.code,
          name: cand.name,
          exchangeLabel: cand.exchangeLabel,
          note: cand.note,
          in2026Master: masterByCode.has(cand.code),
          h2Bars2022: h2,
          h2Median2022TvWon: computeMedian(h2.map((b) => b.tradingValue)),
          fullBars2022: b22,
          firstBar2022: b22[0]?.date ?? null,
          bars2022Count: b22.length,
          median2022TradingValueWon: computeMedian(b22.map((b) => b.tradingValue)),
          mean2022TradingValueWon: computeMean(b22.map((b) => b.tradingValue)),
        });
        continue;
      }

      let h2Bars: FrozenDailyBar[] = [];
      try {
        h2Bars = await fetchWindowBarsViaKis({
          kis,
          tradingValueByCodeDate,
          code: cand.code,
          from: '20220801',
          to: '20221229',
        });
      } catch (err) {
        process.stderr.write(
          `  [경고] 주식 후보 ${cand.code}(${cand.name}) 2022H2 조회 건너뜀: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
      stockProbes.push({
        code: cand.code,
        name: cand.name,
        exchangeLabel: cand.exchangeLabel,
        note: cand.note,
        in2026Master: masterByCode.has(cand.code),
        h2Bars2022: h2Bars,
        h2Median2022TvWon: computeMedian(h2Bars.map((b) => b.tradingValue)),
        fullBars2022: h2Bars,
        firstBar2022: h2Bars[0]?.date ?? null,
        bars2022Count: h2Bars.length,
        median2022TradingValueWon: computeMedian(h2Bars.map((b) => b.tradingValue)),
        mean2022TradingValueWon: computeMean(h2Bars.map((b) => b.tradingValue)),
      });
      if ((i + 1) % 40 === 0 || i + 1 === stockCandidates.length) {
        process.stdout.write(`  [주식 2022H2 1차 측정] ${i + 1}/${stockCandidates.length} 완료\n`);
      }
    }

    // 2022H2 거래대금 상위 85종목(+ 합병 소멸 점검 종목 전체)에 대해 2022년 상반기(2022-01-03..2022-07-31)까지 전수 확보해
    // 2022년 연간 전체(246거래일) 정확한 중앙값·평균 거래대금과 첫 거래일을 산출한다.
    stockProbes.sort((a, b) => b.h2Median2022TvWon - a.h2Median2022TvWon);
    const needFull2022 = stockProbes.filter(
      (s, idx) =>
        s.h2Bars2022.length > 0 &&
        s.fullBars2022.length < 200 &&
        (idx < 85 || !s.in2026Master),
    );
    process.stdout.write(
      `  [주식 2022 연간 정밀 확정] 상위 ${needFull2022.length}종목 2022 상반기(20220103..20220731) 일봉 결합 중...\n`,
    );
    for (const s of needFull2022) {
      try {
        const h1Bars = await fetchWindowBarsViaKis({
          kis,
          tradingValueByCodeDate,
          code: s.code,
          from: '20220103',
          to: '20220731',
        });
        const mergedMap = new Map<string, FrozenDailyBar>();
        for (const b of [...h1Bars, ...s.h2Bars2022]) mergedMap.set(b.date, b);
        const full22 = [...mergedMap.values()].sort((a, b) => a.date.localeCompare(b.date));
        s.fullBars2022 = full22;
        s.firstBar2022 = full22[0]?.date ?? null;
        s.bars2022Count = full22.length;
        s.median2022TradingValueWon = computeMedian(full22.map((b) => b.tradingValue));
        s.mean2022TradingValueWon = computeMean(full22.map((b) => b.tradingValue));
      } catch (err) {
        process.stderr.write(
          `  [경고] 주식 ${s.code}(${s.name}) 2022H1 조회 건너뜀: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }

    // 자격 필터: 2022-02-01 이전 상장 (2022-01-27 상장 LG에너지솔루션 포함, 이후 신규 상장주 제외) 및 2022년 거래일 >= 220일
    const eligible2022Stocks = stockProbes.filter(
      (s) => s.firstBar2022 !== null && s.firstBar2022 <= '20220201' && s.bars2022Count >= 220,
    );

    const byMedian2022 = [...eligible2022Stocks].sort(
      (a, b) => b.median2022TradingValueWon - a.median2022TradingValueWon,
    );
    const byMean2022 = [...eligible2022Stocks].sort(
      (a, b) => b.mean2022TradingValueWon - a.mean2022TradingValueWon,
    );
    const rankMedianMap = new Map<string, number>();
    const rankMeanMap = new Map<string, number>();
    byMedian2022.forEach((s, i) => rankMedianMap.set(s.code, i + 1));
    byMean2022.forEach((s, i) => rankMeanMap.set(s.code, i + 1));

    const top2022SelectedCodes = new Set<string>([
      ...byMedian2022.slice(0, 40).map((s) => s.code),
      ...byMean2022.slice(0, 40).map((s) => s.code),
      // 합병 소멸 대형주(셀트리온헬스케어 등)가 40위 밖이더라도 생존편향 실측 대조를 위해 캐시 확보
      ...eligible2022Stocks.filter((s) => !s.in2026Master).map((s) => s.code),
    ]);

    const stockCensusPath = join(cacheDir, 'stock-2022-census.json');
    const stockCensusSha256 = writeAtomicJson(stockCensusPath, {
      generatedAt: new Date().toISOString(),
      totalProbedCandidates: stockProbes.length,
      eligiblePre202202Count: eligible2022Stocks.length,
      selectedTop40UnionCount: top2022SelectedCodes.size,
      rows: byMedian2022.map((s) => ({
        code: s.code,
        name: s.name,
        exchangeLabel: s.exchangeLabel,
        note: s.note,
        in2026Master: s.in2026Master,
        firstBar2022: s.firstBar2022,
        bars2022Count: s.bars2022Count,
        median2022TradingValueWon: s.median2022TradingValueWon,
        mean2022TradingValueWon: s.mean2022TradingValueWon,
        rank2022MedianTv: rankMedianMap.get(s.code) ?? null,
        rank2022MeanTv: rankMeanMap.get(s.code) ?? null,
        selectedTop40Union: top2022SelectedCodes.has(s.code),
      })),
    });

    const stocksToCollect = eligible2022Stocks.filter((s) => top2022SelectedCodes.has(s.code));
    process.stdout.write(
      `[Stage3 3/4] 2022년 거래대금 기계적 상위 국내 대형주 ${stocksToCollect.length}종 전 기간(2022..2026) 일봉 동결 수집...\n`,
    );

    for (let i = 0; i < stocksToCollect.length; i++) {
      const s = stocksToCollect[i];
      if (tryReadCachedBars(cacheDir, s.code, true)) {
        continue;
      }
      try {
        const post2022Bars = await fetchWindowBarsViaKis({
          kis,
          tradingValueByCodeDate,
          code: s.code,
          from: '20230101',
          to: COLLECT_TO_YMD,
        });
        const allMap = new Map<string, FrozenDailyBar>();
        for (const b of [...s.fullBars2022, ...post2022Bars]) allMap.set(b.date, b);
        const bars = [...allMap.values()].sort((a, b) => a.date.localeCompare(b.date));
        if (bars.length === 0) continue;
        const payload: FrozenSymbolPayload = {
          code: s.code,
          name: s.name,
          from: COLLECT_FROM_YMD,
          to: COLLECT_TO_YMD,
          adjustment: 'adjusted',
          collectedAt: new Date().toISOString(),
          bars,
        };
        writeAtomicJson(join(cacheDir, `bars/${s.code}.json`), payload);
        process.stdout.write(
          `  [대형주 ${i + 1}/${stocksToCollect.length}] ${s.code} (${s.name}, 22순위=#${rankMedianMap.get(s.code)}) ${bars.length}봉 (${bars[0]?.date}..${bars.at(-1)?.date})\n`,
        );
      } catch (err) {
        process.stderr.write(
          `  [경고] 대형주 ${s.code}(${s.name}) 전 기간 수집 건너뜀: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }

    // =========================================================================
    // Phase C: Stage 3 통합 확장 매니페스트(manifest-stage3.json) 생성
    // =========================================================================
    process.stdout.write(`[Stage3 4/4] manifest-stage3.json 통합 매니페스트 작성 및 SHA-256 검증...\n`);
    const allStage3Specs = new Map<string, { spec: AlphaUniverseCandidateSpec; actualName: string }>();

    for (const s of ALPHA_2024_2026_CANDIDATE_SPECS) {
      const m = masterByCode.get(s.code);
      allStage3Specs.set(s.code, {
        spec: { ...s, instrumentKind: 'etf', sellTransactionTaxBps: 0 },
        actualName: m?.name ?? s.expectedName,
      });
    }
    for (const e of etfCensusRows) {
      if (!e.selectedForFullBars || allStage3Specs.has(e.code)) continue;
      allStage3Specs.set(e.code, {
        spec: e.spec,
        actualName: e.name,
      });
    }
    for (const s of stocksToCollect) {
      allStage3Specs.set(s.code, {
        spec: buildDomesticCommonStockSpec(s.code, s.name, s.exchangeLabel),
        actualName: s.name,
      });
    }

    const stage3Symbols: Stage3SymbolManifestEntry[] = [];
    const mergedIncludedCodes: string[] = [];

    for (const [code, { spec, actualName }] of allStage3Specs.entries()) {
      const allowEarlyEnd = spec.instrumentKind === 'stock';
      const cached = tryReadCachedBars(cacheDir, code, allowEarlyEnd);
      if (!cached) continue;
      const bars = cached.payload.bars;
      const firstBarDate = bars[0]?.date ?? null;
      const lastBarDate = bars.at(-1)?.date ?? null;
      const delistedOrMergedBeforeEnd = lastBarDate !== UNIVERSE_REQUIRED_LAST_BAR_YMD;
      if (delistedOrMergedBeforeEnd) mergedIncludedCodes.push(code);

      const warmupBarsBefore2023 = bars.filter((b) => b.date < '20230102').length;
      const warmupBarsBefore2024 = bars.filter((b) => b.date < '20240102').length;
      const bars2022 = bars.filter((b) => b.date >= '20220103' && b.date <= '20221229');
      const bars2023 = bars.filter(
        (b) => b.date >= UNIVERSE_LIQUIDITY_EVAL_FROM_YMD && b.date <= UNIVERSE_LIQUIDITY_EVAL_TO_YMD,
      );

      const med22 = computeMedian(bars2022.map((b) => b.tradingValue));
      const mean22 = computeMean(bars2022.map((b) => b.tradingValue));
      const med23 = computeMedian(bars2023.map((b) => b.tradingValue));
      const mean23 = computeMean(bars2023.map((b) => b.tradingValue));

      const eligibleDateRange =
        firstBarDate !== null &&
        firstBarDate <= UNIVERSE_MAX_FIRST_BAR_YMD &&
        (lastBarDate === UNIVERSE_REQUIRED_LAST_BAR_YMD || spec.instrumentKind === 'stock') &&
        warmupBarsBefore2023 >= 140;

      stage3Symbols.push({
        ...spec,
        actualName,
        firstBarDate,
        lastBarDate,
        totalBars: bars.length,
        warmupBarsBefore2023,
        warmupBarsBefore2024,
        bars2022Count: bars2022.length,
        median2022TradingValueWon: med22,
        mean2022TradingValueWon: mean22,
        bars2023Count: bars2023.length,
        median2023TradingValueWon: med23,
        mean2023TradingValueWon: mean23,
        eligibleDateRange,
        eligibleLiquidity10BWon: med23 >= 1_000_000_000,
        eligibleLiquidity5BWon: med23 >= 500_000_000,
        admittedPrimary: eligibleDateRange && med23 >= 1_000_000_000,
        rejectionReason: null,
        delistedOrMergedBeforeEnd,
        rank2022StockMedianTv: rankMedianMap.get(code) ?? null,
        rank2022StockMeanTv: rankMeanMap.get(code) ?? null,
        fileRelPath: `bars/${code}.json`,
        sha256: cached.sha256,
      });
    }

    const stage3Manifest: Stage3ExtendedManifest = {
      schemaVersion: 2,
      generatedAt: new Date().toISOString(),
      collectFrom: COLLECT_FROM_YMD,
      collectTo: COLLECT_TO_YMD,
      macroCollectFrom: MACRO_COLLECT_FROM_YMD,
      safetyAudit: {
        storePath: ':memory:',
        orderMutationApiCalls: 0,
        httpCallCounts,
      },
      macroFile: baseManifest.macroFile,
      etfMasterCensusSummary: {
        totalPre202206EtfsProbed: etfCensusRows.length,
        cachedFullBarEtfsCount: stage3Symbols.filter((s) => s.instrumentKind !== 'stock').length,
        censusFileRelPath: 'etf-master-census.json',
        censusSha256: etfCensusSha256,
      },
      stock2022CensusSummary: {
        totalCandidateStocksProbed: stockProbes.length,
        cachedTop2022StocksCount: stage3Symbols.filter((s) => s.instrumentKind === 'stock').length,
        mergedOrDelistedIncludedCodes: mergedIncludedCodes,
        censusFileRelPath: 'stock-2022-census.json',
        censusSha256: stockCensusSha256,
      },
      symbols: stage3Symbols,
    };

    const s3Sha = writeAtomicJson(join(cacheDir, 'manifest-stage3.json'), stage3Manifest);
    process.stdout.write(
      `\n[Stage3 동결 완료] manifest-stage3.json (sha256=${s3Sha.slice(0, 16)}...)\n` +
        `  - KRX 마스터 전수 점검 ETF: ${etfCensusRows.length}종 -> 전 기간 캐시 ETF: ${stage3Manifest.etfMasterCensusSummary.cachedFullBarEtfsCount}종\n` +
        `  - 2022 거래대금 점검 대형주: ${stockProbes.length}종 -> 전 기간 캐시 대형주: ${stage3Manifest.stock2022CensusSummary.cachedTop2022StocksCount}종 (합병/상폐 포함: ${mergedIncludedCodes.join(', ') || '없음'})\n` +
        `  - KIS 주문/변경 API 호출: 0건\n`,
    );
  } finally {
    kis.close();
    store.close();
    rmSync(ephemeralLeaseDir, { recursive: true, force: true });
  }
}

const isMain =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const mode = process.argv.includes('--stage3-supplement')
    ? runStage3SupplementFreeze()
    : runBatchFreeze();
  mode.catch((err) => {
    process.stderr.write(
      `[collect-alpha-2024-2026-cache] FAILED: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  });
}
