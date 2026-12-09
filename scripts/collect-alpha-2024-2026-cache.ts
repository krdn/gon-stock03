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
import type { MacroObservation, MacroSeriesId } from '../shared/macro-history.ts';
import {
  ALPHA_2024_2026_CANDIDATE_SPECS,
  DEFAULT_MIN_2023_MEDIAN_TRADING_VALUE_WON,
  UNIVERSE_LIQUIDITY_EVAL_FROM_YMD,
  UNIVERSE_LIQUIDITY_EVAL_TO_YMD,
  UNIVERSE_MAX_FIRST_BAR_YMD,
  UNIVERSE_REQUIRED_LAST_BAR_YMD,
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

async function resolveReadOnlyKisCredentials(): Promise<{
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
  httpCallCounts: Record<string, number>;
} {
  const tradingValueByCodeDate = new Map<string, number>();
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
                  tradingValueByCodeDate.set(`${code}:${d}`, val);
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

  return { transport, tradingValueByCodeDate, httpCallCounts };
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

const isMain =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  runBatchFreeze().catch((err) => {
    process.stderr.write(
      `[collect-alpha-2024-2026-cache] FAILED: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  });
}
