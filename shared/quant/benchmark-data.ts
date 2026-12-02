/**
 * 결정론 멀티레짐 합성 벤치마크 데이터 생성기(KIS 원천 데이터 0건).
 * - datasetKind: 'synthetic_regime_benchmark' (PromotionGuard에서 승격 영구 불가)
 * - 학습 시드: 10종목(대형주·중소형주·ETF 혼재, isEtf 명시) × 1,000거래일
 * - 홀드아웃 시드: 500거래일 + 미노출 종목 포함
 * - 상승·횡보·2020-03형 급락·고변동 반등·장기 약세 레짐, GARCH형 변동성 클러스터링,
 *   시가 갭, 개별 종목 ±30% 상하한가 이벤트 및 2023 KRX 호가단위 반올림을 포함한다.
 */
import { createHash } from 'node:crypto';
import { createSeededRng } from './bootstrap.ts';
import { roundToKrxTick } from './friction.ts';
import type { AssetSeries, Bar, UniverseSeries } from './types.ts';

interface SyntheticAssetProfile {
  code: string;
  name: string;
  isEtf: boolean;
  sector: string;
  initialPrice: number;
  beta: number;
  idioVol: number;
  baseDailyVolume: number;
  driftAdj: number;
}

const TRAIN_ASSET_PROFILES: readonly SyntheticAssetProfile[] = [
  { code: '900001', name: '합성 대형반도체', isEtf: false, sector: 'IT', initialPrice: 72_000, beta: 1.1, idioVol: 0.011, baseDailyVolume: 9_000_000, driftAdj: 0.00025 },
  { code: '900002', name: '합성 대형바이오', isEtf: false, sector: 'Bio', initialPrice: 145_000, beta: 1.0, idioVol: 0.016, baseDailyVolume: 1_800_000, driftAdj: 0.0001 },
  { code: '900003', name: '합성 대형자동차', isEtf: false, sector: 'Auto', initialPrice: 215_000, beta: 0.95, idioVol: 0.012, baseDailyVolume: 1_200_000, driftAdj: 0.00015 },
  { code: '900004', name: '합성 대형금융', isEtf: false, sector: 'Finance', initialPrice: 58_000, beta: 0.85, idioVol: 0.01, baseDailyVolume: 2_500_000, driftAdj: 0.00008 },
  { code: '900005', name: '합성 중소소부장', isEtf: false, sector: 'Materials', initialPrice: 18_500, beta: 1.35, idioVol: 0.022, baseDailyVolume: 750_000, driftAdj: 0.0002 },
  { code: '900006', name: '합성 중소소프트', isEtf: false, sector: 'Software', initialPrice: 34_200, beta: 1.4, idioVol: 0.024, baseDailyVolume: 480_000, driftAdj: 0.00005 },
  { code: '900007', name: '합성 소형로봇', isEtf: false, sector: 'Robotics', initialPrice: 4_650, beta: 1.5, idioVol: 0.028, baseDailyVolume: 1_100_000, driftAdj: -0.00005 },
  { code: '900008', name: '합성 코스피200 ETF', isEtf: true, sector: 'IndexETF', initialPrice: 36_500, beta: 1.0, idioVol: 0.003, baseDailyVolume: 5_200_000, driftAdj: 0.00015 },
  { code: '900009', name: '합성 2차전지 ETF', isEtf: true, sector: 'ThemeETF', initialPrice: 24_800, beta: 1.25, idioVol: 0.011, baseDailyVolume: 3_100_000, driftAdj: 0.0001 },
  { code: '900010', name: '합성 단기채권 ETF', isEtf: true, sector: 'BondETF', initialPrice: 102_500, beta: 0.05, idioVol: 0.0012, baseDailyVolume: 1_400_000, driftAdj: 0.00012 },
];

const HOLDOUT_UNSEEN_PROFILES: readonly SyntheticAssetProfile[] = [
  { code: '900101', name: '합성 미노출 에너지', isEtf: false, sector: 'Energy', initialPrice: 86_000, beta: 1.15, idioVol: 0.015, baseDailyVolume: 1_100_000, driftAdj: 0.00018 },
  { code: '900102', name: '합성 미노출 헬스케어', isEtf: false, sector: 'Health', initialPrice: 14_200, beta: 1.3, idioVol: 0.021, baseDailyVolume: 650_000, driftAdj: 0.00012 },
  { code: '900103', name: '합성 미노출 배당 ETF', isEtf: true, sector: 'DivETF', initialPrice: 15_400, beta: 0.78, idioVol: 0.005, baseDailyVolume: 2_200_000, driftAdj: 0.00014 },
  { code: '900104', name: '합성 미노출 국채 ETF', isEtf: true, sector: 'BondETF', initialPrice: 54_200, beta: -0.08, idioVol: 0.0025, baseDailyVolume: 1_900_000, driftAdj: 0.0001 },
];

/** 표준정규 난수(Box-Muller 변환). */
function nextGaussian(rng: () => number): number {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/** 평일 거래일 날짜 배열(YYYYMMDD)을 결정론적으로 생성한다. */
function buildWeekdayDates(startYyyyMmDd: string, tradingDays: number): string[] {
  const iso = `${startYyyyMmDd.slice(0, 4)}-${startYyyyMmDd.slice(4, 6)}-${startYyyyMmDd.slice(6, 8)}T00:00:00Z`;
  const cursor = new Date(iso);
  const dates: string[] = [];
  while (dates.length < tradingDays) {
    const dow = cursor.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      dates.push(cursor.toISOString().slice(0, 10).replaceAll('-', ''));
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

interface RegimeSpec {
  drift: number;
  baseVol: number;
  gapProb: number;
  gapScale: number;
}

/** 거래일 진행률에 따라 5개 멀티레짐(상승·횡보·2020-03형 급락·반등·약세)을 배정한다. */
function regimeAt(dayIndex: number, totalDays: number): RegimeSpec {
  const frac = dayIndex / Math.max(1, totalDays);
  if (frac < 0.28) {
    // 완만한 상승장
    return { drift: 0.00075, baseVol: 0.009, gapProb: 0.03, gapScale: 0.012 };
  }
  if (frac < 0.48) {
    // 변동 횡보장
    return { drift: 0.00005, baseVol: 0.012, gapProb: 0.04, gapScale: 0.016 };
  }
  if (frac < 0.56) {
    // 2020-03형 급락 쇼크
    return { drift: -0.0075, baseVol: 0.034, gapProb: 0.14, gapScale: 0.035 };
  }
  if (frac < 0.78) {
    // 고변동 반등장
    return { drift: 0.0014, baseVol: 0.018, gapProb: 0.06, gapScale: 0.02 };
  }
  // 장기 완만 약세·조정 후 회복
  return frac < 0.9
    ? { drift: -0.0006, baseVol: 0.015, gapProb: 0.05, gapScale: 0.018 }
    : { drift: 0.0009, baseVol: 0.011, gapProb: 0.03, gapScale: 0.014 };
}

/** 합성 벤치마크 생성 옵션. */
export interface SyntheticBenchmarkOptions {
  seed: string;
  tradingDays: number;
  startDate: string;
  includeUnseenAssets?: boolean;
  datasetId?: string;
}

/**
 * 결정론 멀티레짐 합성 벤치마크 유니버스를 생성한다.
 */
export function generateSyntheticBenchmarkUniverse(
  options: SyntheticBenchmarkOptions,
): UniverseSeries {
  const rng = createSeededRng(options.seed);
  const totalDays = Math.max(60, Math.floor(options.tradingDays));
  const dates = buildWeekdayDates(options.startDate, totalDays);

  const profiles: readonly SyntheticAssetProfile[] = options.includeUnseenAssets
    ? [...TRAIN_ASSET_PROFILES.slice(0, 6), ...HOLDOUT_UNSEEN_PROFILES]
    : TRAIN_ASSET_PROFILES;

  // 시장 공통 팩터(GARCH(1,1) 변동성 클러스터링 포함)
  const marketReturns = new Array<number>(totalDays);
  const marketVols = new Array<number>(totalDays);
  let garchVar = 0.01 * 0.01;
  for (let d = 0; d < totalDays; d++) {
    const reg = regimeAt(d, totalDays);
    const omega = 0.08 * reg.baseVol * reg.baseVol;
    const prevShock = d > 0 ? marketReturns[d - 1] - regimeAt(d - 1, totalDays).drift : 0;
    garchVar = omega + 0.14 * prevShock * prevShock + 0.78 * garchVar;
    const sigma = Math.min(0.055, Math.max(0.005, Math.sqrt(garchVar)));
    marketVols[d] = sigma;
    marketReturns[d] = reg.drift + sigma * nextGaussian(rng);
  }

  const assets: AssetSeries[] = profiles.map((prof, assetIdx) => {
    const bars: Bar[] = [];
    let prevClose = roundToKrxTick(prof.initialPrice, prof.isEtf, 'nearest');

    // 개별 주식에 상한가(+30%)·하한가(-30%) 결정론 이벤트 주입 인덱스
    const limitUpDay = !prof.isEtf ? Math.floor(totalDays * (0.2 + 0.03 * (assetIdx % 4))) : -1;
    const limitDownDay = !prof.isEtf ? Math.floor(totalDays * (0.51 + 0.01 * (assetIdx % 3))) : -1;

    for (let d = 0; d < totalDays; d++) {
      const reg = regimeAt(d, totalDays);
      let open: number;
      let close: number;
      let high: number;
      let low: number;

      if (d === limitUpDay) {
        // KRX +30% 상한가 갭상승 이벤트
        open = roundToKrxTick(prevClose * 1.298, prof.isEtf, 'down');
        close = roundToKrxTick(prevClose * 1.3, prof.isEtf, 'down');
        high = Math.max(open, close);
        low = Math.min(open, close);
      } else if (d === limitDownDay) {
        // KRX -30% 하한가 갭하락 이벤트
        open = roundToKrxTick(prevClose * 0.702, prof.isEtf, 'up');
        close = roundToKrxTick(prevClose * 0.7, prof.isEtf, 'up');
        high = Math.max(open, close);
        low = Math.min(open, close);
      } else {
        // 야간 시가 갭
        const hasGap = rng() < reg.gapProb;
        const gapRet = hasGap
          ? Math.max(-0.12, Math.min(0.12, nextGaussian(rng) * reg.gapScale * Math.max(0.3, prof.beta)))
          : nextGaussian(rng) * marketVols[d] * 0.25 * Math.max(0.2, prof.beta);
        const rawOpen = Math.max(100, prevClose * (1 + gapRet));
        open = roundToKrxTick(rawOpen, prof.isEtf, 'nearest');

        // 일중 변동성 및 종가 수익률(±28% 내부 제한)
        const idioShock = nextGaussian(rng) * prof.idioVol * (marketVols[d] / 0.012);
        const totalRet = Math.max(
          -0.28,
          Math.min(0.28, prof.beta * marketReturns[d] + prof.driftAdj + idioShock),
        );
        const rawClose = Math.max(100, prevClose * (1 + totalRet));
        close = roundToKrxTick(rawClose, prof.isEtf, 'nearest');

        // 고가/저가 생성(OHLC 불변식 low <= min(open, close) <= max(open, close) <= high 엄수)
        const wickScale = Math.max(0.003, (prof.idioVol + marketVols[d] * Math.abs(prof.beta)) * 0.65);
        const upperWick = Math.abs(nextGaussian(rng)) * wickScale;
        const lowerWick = Math.abs(nextGaussian(rng)) * wickScale;
        const bodyHigh = Math.max(open, close);
        const bodyLow = Math.min(open, close);
        high = Math.max(
          bodyHigh,
          roundToKrxTick(Math.min(prevClose * 1.3, bodyHigh * (1 + upperWick)), prof.isEtf, 'up'),
        );
        low = Math.min(
          bodyLow,
          Math.max(
            100,
            roundToKrxTick(Math.max(prevClose * 0.7, bodyLow * (1 - lowerWick)), prof.isEtf, 'down'),
          ),
        );
      }

      const volMult = Math.exp(0.35 * nextGaussian(rng)) * (1 + Math.abs(close / prevClose - 1) * 12);
      const volume = Math.max(1_000, Math.round(prof.baseDailyVolume * volMult));

      bars.push({ date: dates[d], open, high, low, close, volume });
      prevClose = close;
    }

    return {
      code: prof.code,
      name: prof.name,
      isEtf: prof.isEtf,
      sector: prof.sector,
      bars,
    };
  });

  const shaHash = createHash('sha256');
  shaHash.update(`seed:${options.seed}\nkind:synthetic_regime_benchmark\ndates:${dates.join(',')}\n`);
  for (const asset of assets) {
    shaHash.update(`asset:${asset.code}:${asset.isEtf ? 1 : 0}:${asset.bars.length}\n`);
    for (const bar of asset.bars) {
      shaHash.update(`${bar.date},${bar.open},${bar.high},${bar.low},${bar.close},${bar.volume};`);
    }
    shaHash.update('\n');
  }
  const datasetSha = shaHash.digest('hex');

  return {
    datasetKind: 'synthetic_regime_benchmark',
    datasetId: options.datasetId ?? `synth:${options.seed}`,
    datasetSha,
    dates,
    assets,
    benchmarkCode: assets.find((a) => a.code === '900008')?.code ?? assets[0].code,
  };
}

/**
 * 학습용 결정론 합성 벤치마크(10종목 × 1,000거래일)를 생성한다.
 */
export function createTrainBenchmarkUniverse(seed = 'krx-synth-train-v1'): UniverseSeries {
  return generateSyntheticBenchmarkUniverse({
    seed,
    tradingDays: 1_000,
    startDate: '20210104',
    includeUnseenAssets: false,
    datasetId: `train:${seed}`,
  });
}

/**
 * 홀드아웃용 결정론 합성 벤치마크(500거래일 + 미노출 4종목 포함 10종목)를 생성한다.
 */
export function createHoldoutBenchmarkUniverse(seed = 'krx-synth-holdout-v1'): UniverseSeries {
  return generateSyntheticBenchmarkUniverse({
    seed,
    tradingDays: 500,
    startDate: '20250102',
    includeUnseenAssets: true,
    datasetId: `holdout:${seed}`,
  });
}
