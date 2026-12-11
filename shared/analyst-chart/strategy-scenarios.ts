import { PORTFOLIO_CATALOG, portfolioWarmup, type PortfolioRule } from '../portfolio-rules.ts';
import { signalWarmup } from '../quant/signals.ts';
import type { P1SignalSpec } from '../quant/types.ts';
import {
  STRATEGY_CATALOG,
  warmup,
  type ExitOverlay,
  type StrategyRule,
} from '../strategy-rules.ts';
import type { ChartBarDto } from './contract.ts';
import { compactDateToBusinessDay } from './indicators.ts';

/** 단일 전략 교과서 시나리오 생성 결과. */
export interface SingleStrategyScenario {
  code: string;
  name: string;
  bars: ChartBarDto[];
  cautionWindow: {
    startTime: string;
    endTime: string;
    headline: string;
    detail: string;
  };
}

/** 다종목 자산배분 교과서 시나리오 생성 결과. */
export interface PortfolioStrategyScenario {
  title: string;
  dates: string[];
  assetNames: Record<string, string>;
  barsByCode: Record<string, ChartBarDto[]>;
}

const DEFAULT_PORTFOLIO_ASSET_NAMES: Record<string, string> = {
  '069500': 'KODEX 200 (국내 대형주)',
  '005930': '삼성전자 (반도체 대표)',
  '143860': 'TIGER 헬스케어 (섹터)',
  '091160': 'KODEX 반도체 (섹터)',
  '360750': 'TIGER 미국S&P500',
  '148070': 'KOSEF 국고채10년 (안전자산)',
  '153130': 'KODEX 단기채권 (안전자산)',
};

/**
 * 결정론적 KRX 영업일(`YYYYMMDD`, 주말 제외) 시퀀스를 생성한다.
 * 난수 생성 없이 종료일 기준 역산 후 오름차순으로 정렬한다.
 */
export function generateBusinessDays(count: number, endCompact = '20261209'): string[] {
  const safeCount = Math.max(1, Math.trunc(count));
  const y = Number(endCompact.slice(0, 4));
  const m = Number(endCompact.slice(4, 6)) - 1;
  const d = Number(endCompact.slice(6, 8));
  let cursor = new Date(Date.UTC(y, m, d));
  const out: string[] = [];
  while (out.length < safeCount) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) {
      out.push(cursor.toISOString().slice(0, 10).replaceAll('-', ''));
    }
    cursor = new Date(cursor.getTime() - 86_400_000);
  }
  out.reverse();
  return out;
}

function makeBar(
  date: string,
  open: number,
  high: number,
  low: number,
  close: number,
  volume: number,
): ChartBarDto {
  const safeClose = Math.max(1_000, Math.round(close));
  const safeOpen = Math.max(1_000, Math.round(open));
  const safeHigh = Math.max(safeOpen, safeClose, Math.round(high));
  const safeLow = Math.max(500, Math.min(safeOpen, safeClose, Math.round(low)));
  return {
    date,
    open: safeOpen,
    high: safeHigh,
    low: safeLow,
    close: safeClose,
    volume: Math.max(1_000, Math.round(volume)),
  };
}

interface RawCandleSpec {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

function buildScenarioResult(
  code: string,
  name: string,
  specs: readonly RawCandleSpec[],
  cautionStartIdx: number,
  cautionEndIdx: number,
  cautionHeadline: string,
  cautionDetail: string,
): SingleStrategyScenario {
  const dates = generateBusinessDays(specs.length);
  const bars = specs.map((s, idx) =>
    makeBar(dates[idx]!, s.open, s.high, s.low, s.close, s.volume),
  );
  const sIdx = Math.max(0, Math.min(bars.length - 1, cautionStartIdx));
  const eIdx = Math.max(sIdx, Math.min(bars.length - 1, cautionEndIdx));
  return {
    code,
    name,
    bars,
    cautionWindow: {
      startTime: compactDateToBusinessDay(bars[sIdx]!.date),
      endTime: compactDateToBusinessDay(bars[eIdx]!.date),
      headline: cautionHeadline,
      detail: cautionDetail,
    },
  };
}

function pushSteadyDrift(
  out: RawCandleSpec[],
  count: number,
  startPrice: number,
  stepPct: number,
  spreadPct = 0.008,
  baseVolume = 1_000_000,
): number {
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    const prev = price;
    price = Math.max(2_000, prev * (1 + stepPct));
    const spread = price * spreadPct;
    out.push({
      open: prev,
      high: Math.max(prev, price) + spread * 0.5,
      low: Math.min(prev, price) - spread * 0.5,
      close: price,
      volume: baseVolume + (i % 3) * 80_000,
    });
  }
  return price;
}

/**
 * 단일 전략 15종(운영 11종 + 연구 P1 알파 3종 + 앙상블 1종)에 대한
 * 100% 결정론 교과서 모범 + 속임수 패턴 OHLCV 시나리오를 생성한다.
 */
export function generateSingleStrategyScenario(
  signal: StrategyRule | P1SignalSpec,
  overlay?: ExitOverlay,
): SingleStrategyScenario {
  const isP1OrEnsemble =
    signal.kind === 'ts_momentum' ||
    signal.kind === 'zscore_reversion' ||
    signal.kind === 'ibs_reversion' ||
    signal.kind === 'ensemble';

  const requiredWarmup = isP1OrEnsemble
    ? signalWarmup(signal)
    : warmup(signal, overlay);
  const specs: RawCandleSpec[] = [];

  switch (signal.kind) {
    case 'volatility_breakout': {
      const w = Math.max(requiredWarmup + 12, 36);
      let price = pushSteadyDrift(specs, w, 46_000, 0.004, 0.012, 900_000);
      // 전일 기준 변동폭이 충분한 기준 봉
      const baseOpen = price;
      const baseClose = price * 1.022;
      specs.push({
        open: baseOpen,
        high: baseClose + price * 0.006,
        low: baseOpen - price * 0.005,
        close: baseClose,
        volume: 1_150_000,
      });
      price = baseClose;
      // 돌파 진입 봉: 시가 대비 전일 범위의 1.25배 이상 강하게 돌파해 어떤 k에서도 체결 보장
      const prevRange = specs.at(-1)!.high - specs.at(-1)!.low;
      const trigOpen = price * 1.002;
      const trigHigh = trigOpen + Math.max(prevRange * 1.35, price * 0.045);
      const trigClose = trigOpen + Math.max(prevRange * 1.15, price * 0.038);
      specs.push({
        open: trigOpen,
        high: trigHigh,
        low: trigOpen - price * 0.004,
        close: trigClose,
        volume: 2_600_000,
      });
      price = trigClose;
      // 보유 기간 + 여유분 완만한 상승 후 청산
      price = pushSteadyDrift(specs, signal.holdDays + 3, price, 0.009, 0.009, 1_300_000);
      // 속임수(추세 SMA 하회 중 윗꼬리) 구간: 급락해 추세선 아래로 내려간 뒤 장중 윗꼬리 되밀림
      const cautionStart = specs.length;
      price = pushSteadyDrift(specs, Math.max(8, Math.min(20, Math.ceil(signal.trendMaPeriod / 2))), price, -0.022, 0.014, 1_100_000);
      specs.push({
        open: price,
        high: price * 1.045,
        low: price * 0.985,
        close: price * 0.988,
        volume: 850_000,
      });
      price = price * 0.988;
      pushSteadyDrift(specs, 5, price, -0.008, 0.01, 900_000);
      return buildScenarioResult(
        'EDU-VB',
        `${STRATEGY_CATALOG.volatility_breakout.title} 원리 도해`,
        specs,
        cautionStart,
        specs.length - 1,
        '추세선 하회 속임수 돌파',
        '전일 종가가 추세 이동평균 아래에 있을 때 나타난 장중 윗꼬리 급등은 필터에 의해 진입이 보류됩니다.',
      );
    }

    case 'ma_crossover': {
      const baseLen = Math.max(requiredWarmup + 12, 70);
      // 먼저 장기 완만 상승 후 단기 조정으로 fast < slow 상태 유도 (장기 regimePeriod도 상회하도록 충분한 기저 상승 확보)
      let price = pushSteadyDrift(specs, baseLen, 42_000, 0.0055, 0.008, 950_000);
      price = pushSteadyDrift(specs, Math.max(10, Math.min(24, signal.slow)), price, -0.006, 0.009, 850_000);
      // 거래량 동반 골든크로스 상승 구간
      price = pushSteadyDrift(specs, Math.max(16, signal.fast + 10), price, 0.014, 0.01, 2_400_000);
      // 데드크로스 하락 청산 구간
      price = pushSteadyDrift(specs, Math.max(16, signal.fast + 10), price, -0.014, 0.01, 1_300_000);
      // 횡보 휩소 주의 구간
      const cautionStart = specs.length;
      for (let i = 0; i < 16; i++) {
        const prev = price;
        price = prev * (i % 2 === 0 ? 1.007 : 0.993);
        specs.push({
          open: prev,
          high: Math.max(prev, price) * 1.005,
          low: Math.min(prev, price) * 0.995,
          close: price,
          volume: 800_000,
        });
      }
      return buildScenarioResult(
        'EDU-MA',
        `${STRATEGY_CATALOG.ma_crossover.title} 원리 도해`,
        specs,
        cautionStart,
        specs.length - 1,
        '횡보장 교차 휩소 주의',
        '방향성 없는 박스권에서는 단기선과 장기선이 잦은 교차를 반복해 불필요한 손실이 누적될 수 있습니다.',
      );
    }

    case 'donchian_breakout': {
      const w = Math.max(requiredWarmup + 12, 45);
      let price = 50_000;
      // 박스권 수축 구간
      for (let i = 0; i < w; i++) {
        const wave = Math.sin(i * 0.65) * 800;
        const close = 50_500 + wave;
        specs.push({
          open: price,
          high: Math.max(price, close) + 400,
          low: Math.min(price, close) - 400,
          close,
          volume: 950_000,
        });
        price = close;
      }
      // 거래량 동반 신고가 돌파 봉 (어느 volumeMultiplier(0.5~5)에서도 통과하도록 6배 거래량)
      const prevMax = Math.max(...specs.slice(-signal.entryLookback).map(b => b.high));
      const breakClose = prevMax * 1.035;
      specs.push({
        open: price,
        high: breakClose * 1.01,
        low: price * 0.995,
        close: breakClose,
        volume: 6_000_000,
      });
      price = breakClose;
      // 돌파 후 추세 상승
      price = pushSteadyDrift(specs, 12, price, 0.011, 0.01, 1_400_000);
      // 청산 저점 이탈 하락
      price = pushSteadyDrift(specs, signal.exitLookback + 6, price, -0.021, 0.012, 1_200_000);
      // 속임수: 거래량 부족 윗꼬리 되밀림
      const cautionStart = specs.length;
      const localMax = Math.max(...specs.slice(-signal.entryLookback).map(b => b.high));
      specs.push({
        open: price,
        high: localMax * 1.01,
        low: price * 0.99,
        close: price * 0.996,
        volume: 420_000,
      });
      price = price * 0.996;
      pushSteadyDrift(specs, 8, price, -0.008, 0.01, 750_000);
      return buildScenarioResult(
        'EDU-DONCHIAN',
        `${STRATEGY_CATALOG.donchian_breakout.title} 원리 도해`,
        specs,
        cautionStart,
        specs.length - 1,
        '거래량 미동반 윗꼬리 되밀림',
        '전고점을 장중 터치하더라도 거래량이 평균 대비 충분히 늘지 않으면 안착에 실패하고 되밀리기 쉽습니다.',
      );
    }

    case 'rsi2_pullback': {
      const w = Math.max(requiredWarmup + 14, signal.longTrendMa + 20);
      // 장기 상승 추세 형성
      let price = pushSteadyDrift(specs, w, 40_000, 0.0032, 0.007, 1_000_000);
      // 단기 급락 4봉 (장기선 위 유지하면서 RSI(2) < 5 유도)
      price = pushSteadyDrift(specs, Math.max(3, signal.rsiPeriod + 2), price, -0.022, 0.01, 1_100_000);
      // 단기 평균/RSI 회복 반등
      price = pushSteadyDrift(specs, 6, price, 0.024, 0.01, 1_500_000);
      // 장기 추세선 하향 이탈(주의 구간)
      const cautionStart = specs.length;
      price = pushSteadyDrift(specs, 18, price, -0.025, 0.014, 1_300_000);
      return buildScenarioResult(
        'EDU-RSI2',
        `${STRATEGY_CATALOG.rsi2_pullback.title} 원리 도해`,
        specs,
        cautionStart,
        specs.length - 1,
        '장기 추세 붕괴 과매도 주의',
        '가격이 장기 추세선 아래로 꺾인 상태에서는 단기 RSI가 낮아져도 하락 추세가 길게 이어질 수 있습니다.',
      );
    }

    case 'macd_momentum': {
      const w = Math.max(requiredWarmup + 15, 55);
      // 강한 상승 추세로 MACD > 0 선 위 확보
      let price = pushSteadyDrift(specs, w, 45_000, 0.007, 0.008, 1_000_000);
      // 얕은 조정으로 MACD 선은 0 위에 둔 채 히스토그램만 음수로 전환
      price = pushSteadyDrift(specs, 7, price, -0.006, 0.008, 900_000);
      // 재반등: MACD > 0 위에서 히스토그램 양전환(매수)
      price = pushSteadyDrift(specs, 14, price, 0.014, 0.009, 1_800_000);
      // 하락 반전: 히스토그램 음전환(매도)
      price = pushSteadyDrift(specs, 18, price, -0.015, 0.011, 1_400_000);
      // 제로선 아래 약반등 속임수 주의 구간
      const cautionStart = specs.length;
      price = pushSteadyDrift(specs, 5, price, 0.005, 0.009, 750_000);
      pushSteadyDrift(specs, 8, price, -0.01, 0.01, 800_000);
      return buildScenarioResult(
        'EDU-MACD',
        `${STRATEGY_CATALOG.macd_momentum.title} 원리 도해`,
        specs,
        cautionStart,
        specs.length - 1,
        '제로선 하단 약반등 주의',
        'MACD 본선이 0선 아래에 머무는 약세장에서는 히스토그램의 일시적 양전환 뒤 재하락이 잦습니다.',
      );
    }

    case 'adx_dmi_trend': {
      const w = Math.max(requiredWarmup + 10, 40);
      let price = 50_000;
      // 횡보로 ADX 진정
      for (let i = 0; i < w; i++) {
        const next = 50_000 + (i % 2 === 0 ? 150 : -150);
        specs.push({
          open: price,
          high: Math.max(price, next) + 180,
          low: Math.min(price, next) - 180,
          close: next,
          volume: 850_000,
        });
        price = next;
      }
      // 강한 방향성 상승 (+DI > -DI, ADX 상승하며 30 이상 돌파)
      price = pushSteadyDrift(specs, 22, price, 0.016, 0.009, 1_700_000);
      // 추세 반전 하락 (-DI > +DI 매도)
      price = pushSteadyDrift(specs, 18, price, -0.017, 0.011, 1_400_000);
      // 방향성 상실 횡보 구간
      const cautionStart = specs.length;
      for (let i = 0; i < 14; i++) {
        const next = price * (i % 2 === 0 ? 1.008 : 0.992);
        specs.push({
          open: price,
          high: Math.max(price, next) * 1.006,
          low: Math.min(price, next) * 0.994,
          close: next,
          volume: 700_000,
        });
        price = next;
      }
      return buildScenarioResult(
        'EDU-ADX',
        `${STRATEGY_CATALOG.adx_dmi_trend.title} 원리 도해`,
        specs,
        cautionStart,
        specs.length - 1,
        '저ADX 방향성 상실 구간',
        'ADX가 기준선 아래로 내려간 횡보장에서는 +DI/-DI 교차가 빈번해도 추세 수익으로 이어지기 어렵습니다.',
      );
    }

    case 'bollinger_squeeze': {
      const w = Math.max(requiredWarmup + 10, signal.period + signal.squeezeLookback + 8);
      let price = 50_000;
      const wideLen = Math.max(20, w - 14);
      // 전반: 변동폭이 넓은 횡보(밴드폭 기준 분포 확보)
      for (let i = 0; i < wideLen; i++) {
        const wave = Math.sin(i * 0.7) * 2_200;
        const close = 50_000 + wave;
        specs.push({
          open: price,
          high: Math.max(price, close) + 600,
          low: Math.min(price, close) - 600,
          close,
          volume: 1_000_000,
        });
        price = close;
      }
      // 직전 14봉: 극단적 초저변동성 수축(밴드폭 하위 5% 이하)
      for (let i = 0; i < 14; i++) {
        const close = 50_100 + (i % 2 === 0 ? 60 : -60);
        specs.push({
          open: price,
          high: Math.max(price, close) + 80,
          low: Math.min(price, close) - 80,
          close,
          volume: 700_000,
        });
        price = close;
      }
      // 거래량 3배 동반 상단 돌파
      const breakClose = price * 1.055;
      specs.push({
        open: price,
        high: breakClose * 1.01,
        low: price * 0.996,
        close: breakClose,
        volume: 3_200_000,
      });
      price = breakClose;
      price = pushSteadyDrift(specs, 8, price, 0.01, 0.008, 1_500_000);
      // 중심선 하향 이탈(매도)
      price = pushSteadyDrift(specs, 12, price, -0.018, 0.011, 1_300_000);
      // 속임수: 거래량 없는 반짝 반등 뒤 중심선 재이탈
      const cautionStart = specs.length;
      specs.push({
        open: price,
        high: price * 1.032,
        low: price * 0.992,
        close: price * 1.005,
        volume: 450_000,
      });
      price = price * 1.005;
      pushSteadyDrift(specs, 7, price, -0.01, 0.01, 800_000);
      return buildScenarioResult(
        'EDU-BBSQ',
        `${STRATEGY_CATALOG.bollinger_squeeze.title} 원리 도해`,
        specs,
        cautionStart,
        specs.length - 1,
        '거래량 없는 거짓 돌파',
        '수축 이후 상단 밴드를 건드리더라도 거래량(1.2배+)이 실리지 않으면 중심선 아래로 되밀리는 속임수가 잦습니다.',
      );
    }

    case 'ttm_squeeze': {
      const w = Math.max(requiredWarmup + 12, signal.period + 16);
      let price = 50_000;
      // 먼저 변동이 약간 있는 선행 구간 (ATR·모멘텀 초기화)
      for (let i = 0; i < w - signal.period; i++) {
        const close = 50_000 + Math.sin(i * 0.5) * 500;
        specs.push({
          open: price,
          high: Math.max(price, close) + 350,
          low: Math.min(price, close) - 350,
          close,
          volume: 900_000,
        });
        price = close;
      }
      // 스퀴즈 활성 구간: 켈트너(ATR ~ 420) 안에 볼린저(표준편차 극소)가 완전히 들어가도록 타이트한 횡보
      for (let i = 0; i < signal.period + 2; i++) {
        const close = 50_000 + (i % 2 === 0 ? 15 : -15);
        specs.push({
          open: price,
          high: close + 220,
          low: close - 220,
          close,
          volume: 700_000,
        });
        price = close;
      }
      // 스퀴즈 해제 + 양의 모멘텀 발산 봉(표준편차 급증으로 BB가 KC 밖으로 돌파)
      const fire1 = 55_500;
      specs.push({
        open: 50_100,
        high: fire1 + 250,
        low: 50_000,
        close: fire1,
        volume: 2_800_000,
      });
      price = fire1;
      // 추가 상승(양의 모멘텀 지속) 후 2봉 연속 둔화·하락(매도)
      price = pushSteadyDrift(specs, 5, price, 0.012, 0.008, 1_600_000);
      price = pushSteadyDrift(specs, 8, price, -0.014, 0.01, 1_300_000);
      // 주의 구간: 모멘텀 음전환 후 재약세
      const cautionStart = specs.length;
      pushSteadyDrift(specs, 8, price, -0.008, 0.011, 850_000);
      return buildScenarioResult(
        'EDU-TTM',
        `${STRATEGY_CATALOG.ttm_squeeze.title} 원리 도해`,
        specs,
        cautionStart,
        specs.length - 1,
        '모멘텀 둔화·음전환 주의',
        '스퀴즈 해제 후 추세 확장이 이어지지 못하고 모멘텀 막대가 2봉 연속 꺾이면 조기 청산 신호가 발생합니다.',
      );
    }

    case 'bollinger_percent_b': {
      const w = Math.max(requiredWarmup + 12, 36);
      let price = pushSteadyDrift(specs, w, 55_000, 0.002, 0.008, 950_000);
      // 급락 5봉 -> %B <= 0.05 및 RSI <= 25 동시 도달
      price = pushSteadyDrift(specs, 5, price, -0.025, 0.01, 1_300_000);
      // 반등 첫 양봉: 종가 상승 & %B 반등, RSI는 아직 과매도 기준 이하 유지
      const bounceClose = price * 1.015;
      specs.push({
        open: price,
        high: bounceClose * 1.005,
        low: price * 0.995,
        close: bounceClose,
        volume: 1_500_000,
      });
      price = bounceClose;
      // 목표 %B 이상 회복(매도)
      price = pushSteadyDrift(specs, 9, price, 0.02, 0.009, 1_400_000);
      // 주의 구간: 하락 추세 연장 속 과매도 연속
      const cautionStart = specs.length;
      pushSteadyDrift(specs, 12, price, -0.016, 0.012, 1_100_000);
      return buildScenarioResult(
        'EDU-BBPB',
        `${STRATEGY_CATALOG.bollinger_percent_b.title} 원리 도해`,
        specs,
        cautionStart,
        specs.length - 1,
        '하락 추세 과매도 연장 주의',
        '하단 밴드를 따라 하락하는 강한 약세장에서는 %B 0 이하 과매도가 여러 날 지속될 수 있습니다.',
      );
    }

    case 'low_volume_pullback': {
      const w = Math.max(requiredWarmup + 14, signal.trendSlowMa + 15);
      // 상승 추세 형성(fast > slow, 20일 평균 거래량 1,600,000)
      let price = pushSteadyDrift(specs, w, 45_000, 0.005, 0.008, 1_600_000);
      // 앵커 봉 이후 pullbackDays 동안 거래량 고갈(300,000 <= 0.3x) 눌림목
      for (let i = 0; i < signal.pullbackDays; i++) {
        const next = price * 0.992;
        specs.push({
          open: price,
          high: price * 1.002,
          low: next * 0.996,
          close: next,
          volume: 280_000,
        });
        price = next;
      }
      // 돌파 양봉(시가 < 종가, 직전 고가 상회)
      const prevHigh = specs.at(-1)!.high;
      const revOpen = price * 1.001;
      const revClose = prevHigh * 1.018;
      specs.push({
        open: revOpen,
        high: revClose * 1.005,
        low: revOpen * 0.997,
        close: revClose,
        volume: 2_300_000,
      });
      price = revClose;
      // 상승 후 단기 추세선 이탈 청산
      price = pushSteadyDrift(specs, 5, price, 0.01, 0.008, 1_500_000);
      price = pushSteadyDrift(specs, 12, price, -0.018, 0.011, 1_300_000);
      const cautionStart = specs.length;
      pushSteadyDrift(specs, 8, price, -0.007, 0.009, 450_000);
      return buildScenarioResult(
        'EDU-LVP',
        `${STRATEGY_CATALOG.low_volume_pullback.title} 원리 도해`,
        specs,
        cautionStart,
        specs.length - 1,
        '직전 고가 돌파 실패 주의',
        '거래량 감소 눌림목 이후에도 직전 봉 고가를 넘기지 못한 채 단기 추세선을 이탈하면 반전 실패로 봅니다.',
      );
    }

    case 'disparity_reversion': {
      const w = Math.max(requiredWarmup + 15, 38);
      let price = pushSteadyDrift(specs, w, 60_000, 0.001, 0.006, 1_000_000);
      // 급락 + 아래꼬리 반등 마감으로 이격도 <= 85% 및 (C-L)/(H-L) >= 0.7 동시 충족
      const dip1 = price * 0.94;
      specs.push({
        open: price,
        high: price * 1.002,
        low: dip1 * 0.992,
        close: dip1,
        volume: 1_300_000,
      });
      const dip2 = dip1 * 0.94;
      specs.push({
        open: dip1,
        high: dip1 * 1.002,
        low: dip2 * 0.992,
        close: dip2,
        volume: 1_500_000,
      });
      const hammerLow = dip2 * 0.91;
      const hammerClose = dip2 * 0.945; // 60,000 대비 ~83.5% 수준 → 이격도 <= 86% 보장
      specs.push({
        open: dip2 * 0.948,
        high: dip2 * 0.952,
        low: hammerLow,
        close: hammerClose,
        volume: 2_100_000,
      });
      price = hammerClose;
      // 이격도 복원 반등 (105% 이상 도달 → 매도)
      price = pushSteadyDrift(specs, 9, price, 0.028, 0.009, 1_500_000);
      // 주의 구간: 추가 급락으로 손절 이탈
      const cautionStart = specs.length;
      pushSteadyDrift(specs, 10, price, -0.022, 0.012, 1_200_000);
      return buildScenarioResult(
        'EDU-DISP',
        `${STRATEGY_CATALOG.disparity_reversion.title} 원리 도해`,
        specs,
        cautionStart,
        specs.length - 1,
        '손절선 이탈 급락 주의',
        '평균 대비 과대 이격 상태에서 반등 없이 시가 갭 하락이 이어지면 손절 기준에 도달할 수 있습니다.',
      );
    }

    case 'ts_momentum': {
      const w = Math.max(requiredWarmup + 12, 85);
      // 전반 하락으로 모멘텀 음수 상태 유도
      let price = pushSteadyDrift(specs, w, 68_000, -0.004, 0.008, 1_000_000);
      // V자 강한 반등: lookbackDays 대비 수익률 > threshold 양전환(매수)
      price = pushSteadyDrift(specs, Math.max(24, Math.ceil(signal.lookbackDays * 0.75)), price, 0.014, 0.009, 1_600_000);
      // 재하락: 모멘텀 기준 하회 청산(매도)
      const cautionStart = specs.length;
      pushSteadyDrift(specs, Math.max(20, Math.ceil(signal.lookbackDays * 0.6)), price, -0.015, 0.011, 1_200_000);
      return buildScenarioResult(
        'EDU-TSMOM',
        'P1 시계열 모멘텀 (TS Momentum) 원리 도해',
        specs,
        cautionStart,
        specs.length - 1,
        '모멘텀 역전 구간',
        '관측 기간 수익률이 임계값 아래로 내려가면 보유 포지션을 정리하고 변동성 스케일 축소로 방어합니다.',
      );
    }

    case 'zscore_reversion': {
      const w = Math.max(requiredWarmup + 14, signal.trendMaPeriod + 18);
      let price = pushSteadyDrift(specs, w, 42_000, 0.004, 0.007, 1_000_000);
      // 추세선 위에서 단기 급락(Z-score <= -2.0)
      price = pushSteadyDrift(specs, 4, price, -0.02, 0.008, 1_250_000);
      // 평균 회귀 반등(Z-score >= exitZ)
      price = pushSteadyDrift(specs, 7, price, 0.018, 0.008, 1_400_000);
      // 추세 이탈 하락 주의 구간
      const cautionStart = specs.length;
      pushSteadyDrift(specs, 14, price, -0.022, 0.012, 1_200_000);
      return buildScenarioResult(
        'EDU-ZSCORE',
        'P1 Z-Score 평균회귀 원리 도해',
        specs,
        cautionStart,
        specs.length - 1,
        '극단 Z-score 이탈 주의',
        '상승 추세 필터(SMA)를 하향 이탈하거나 Z-score가 손절 경계까지 더 밀리면 회귀 매수를 중단합니다.',
      );
    }

    case 'ibs_reversion': {
      const w = Math.max(requiredWarmup + 14, signal.trendMaPeriod + 16);
      let price = pushSteadyDrift(specs, w, 44_000, 0.0038, 0.007, 1_000_000);
      // 상승 추세 유지 중 장중 저점 부근 마감 봉 (IBS <= 0.1)
      specs.push({
        open: price,
        high: price * 1.012,
        low: price * 0.965,
        close: price * 0.968,
        volume: 1_300_000,
      });
      price = price * 0.968;
      // 익일 장중 고점 부근 반등 마감 (IBS >= 0.9)
      specs.push({
        open: price * 1.005,
        high: price * 1.045,
        low: price * 1.002,
        close: price * 1.042,
        volume: 1_650_000,
      });
      price = price * 1.042;
      price = pushSteadyDrift(specs, 5, price, 0.006, 0.008, 1_100_000);
      const cautionStart = specs.length;
      pushSteadyDrift(specs, 12, price, -0.02, 0.012, 1_200_000);
      return buildScenarioResult(
        'EDU-IBS',
        'P1 IBS 단기 반전 원리 도해',
        specs,
        cautionStart,
        specs.length - 1,
        '추세 하회 저가 마감 주의',
        '장기 이동평균 아래에서 저가 마감(낮은 IBS)이 나올 때는 반전보다 하락 추세 가속 위험이 큽니다.',
      );
    }

    case 'ensemble': {
      const w = Math.max(requiredWarmup + 14, 75);
      // 하락 기저 -> 박스권 -> 강한 거래량 동반 추세 반등 -> 고점 이후 이탈
      let price = pushSteadyDrift(specs, Math.max(35, Math.floor(w * 0.65)), 62_000, -0.004, 0.008, 950_000);
      price = pushSteadyDrift(specs, Math.max(15, w - specs.length), price, 0.001, 0.005, 850_000);
      // 다중 알파 합산 매수 유도를 위한 거래량 동반 돌파 + 연속 상승
      const preHigh = Math.max(...specs.slice(-22).map(b => b.high));
      const jumpClose = Math.max(price * 1.045, preHigh * 1.025);
      specs.push({
        open: price,
        high: jumpClose * 1.008,
        low: price * 0.996,
        close: jumpClose,
        volume: 3_600_000,
      });
      price = jumpClose;
      price = pushSteadyDrift(specs, 18, price, 0.011, 0.009, 1_800_000);
      // 청산 하락 구간
      price = pushSteadyDrift(specs, 20, price, -0.016, 0.012, 1_400_000);
      const cautionStart = specs.length;
      pushSteadyDrift(specs, 12, price, -0.005, 0.011, 800_000);
      return buildScenarioResult(
        'EDU-ENS',
        '다중 알파 앙상블 (Ensemble) 원리 도해',
        specs,
        cautionStart,
        specs.length - 1,
        '신호 불일치 · 레짐 감속 구간',
        '구성 알파의 가중 합의 점수가 임계값 미만으로 떨어지거나 변동성 레짐 배수가 낮아지면 비중을 줄입니다.',
      );
    }
  }
}

/**
 * 다종목 자산배분 5종(`dual_momentum`, `faber_gtaa`, `krx_sector_rs`, `clenow_momentum`, `price_regime`)에 대해
 * 선도주 교체 → 안전자산 대피 → 위험자산 재진입 레짐 전환이 명확히 드러나는 결정론적 바스켓 시나리오를 생성한다.
 */
export function generatePortfolioTextbookScenario(
  rule: PortfolioRule,
): PortfolioStrategyScenario {
  const warmupBars = portfolioWarmup(rule);
  const segLen = Math.max(rule.rebalanceDays * 2, 24);
  const totalBars = warmupBars + segLen * 4 + 12;
  const dates = generateBusinessDays(totalBars);

  const allCodes = rule.safeAsset ? [...rule.assets, rule.safeAsset] : [...rule.assets];
  const assetNames: Record<string, string> = {};
  for (const [idx, code] of allCodes.entries()) {
    assetNames[code] =
      DEFAULT_PORTFOLIO_ASSET_NAMES[code] ??
      (code === rule.safeAsset ? `안전자산 ${code}` : `위험자산 ${idx + 1} (${code})`);
  }

  const p1End = warmupBars + segLen;
  const p2End = p1End + segLen;
  const p3End = p2End + segLen;

  const barsByCode: Record<string, ChartBarDto[]> = {};

  for (const [assetIdx, code] of rule.assets.entries()) {
    const bars: ChartBarDto[] = [];
    let close = 10_000;
    for (let t = 0; t < totalBars; t++) {
      let dailyRet = 0;
      let rangePct = 0.006;
      if (code === rule.assets[0]) {
        // 자산 0: 구간1 강한 선도(+0.7%/일), 구간2 하락(-0.8%/일, 고변동), 구간3 약세(-0.5%/일), 구간4 재반등(+0.85%/일)
        if (t < p1End) {
          dailyRet = 0.0065;
          rangePct = 0.006;
        } else if (t < p2End) {
          dailyRet = rule.kind === 'price_regime' ? (t % 2 === 0 ? 0.028 : -0.025) : -0.008;
          rangePct = rule.kind === 'price_regime' ? 0.022 : 0.01;
        } else if (t < p3End) {
          dailyRet = -0.008;
          rangePct = 0.011;
        } else {
          dailyRet = 0.0095;
          rangePct = 0.006;
        }
      } else if (assetIdx === 1) {
        // 자산 1: 구간1 보합/약세(-0.1%/일), 구간2 선도주 교체 강세(+0.9%/일), 구간3 동반 하락(-0.9%/일), 구간4 완만한 회복(+0.2%/일)
        if (t < p1End) {
          dailyRet = -0.001;
          rangePct = 0.007;
        } else if (t < p2End) {
          dailyRet = rule.kind === 'price_regime' ? (t % 2 === 0 ? 0.022 : -0.019) : 0.009;
          rangePct = 0.007;
        } else if (t < p3End) {
          dailyRet = -0.0095;
          rangePct = 0.011;
        } else {
          dailyRet = 0.0025;
          rangePct = 0.007;
        }
      } else {
        // 추가 위험자산(3~6종): 구간1 완만 상승, 구간2 중간 상승, 구간3 하락, 구간4 보합
        if (t < p1End) dailyRet = 0.0018;
        else if (t < p2End) dailyRet = 0.003;
        else if (t < p3End) dailyRet = -0.007;
        else dailyRet = 0.0015;
      }

      const prevClose = close;
      close = Math.max(1_000, prevClose * (1 + dailyRet));
      const spread = close * rangePct;
      bars.push(
        makeBar(
          dates[t]!,
          prevClose,
          Math.max(prevClose, close) + spread * 0.4,
          Math.min(prevClose, close) - spread * 0.4,
          close,
          1_000_000 + (t % 5) * 120_000,
        ),
      );
    }
    barsByCode[code] = bars;
  }

  if (rule.safeAsset) {
    const safeBars: ChartBarDto[] = [];
    let close = 10_000;
    for (let t = 0; t < totalBars; t++) {
      const prevClose = close;
      close = prevClose * 1.00025;
      safeBars.push(
        makeBar(
          dates[t]!,
          prevClose,
          Math.max(prevClose, close) * 1.001,
          Math.min(prevClose, close) * 0.999,
          close,
          500_000,
        ),
      );
    }
    barsByCode[rule.safeAsset] = safeBars;
  }

  return {
    title: `${PORTFOLIO_CATALOG[rule.kind].title} 원리 도해 (비중 전환)`,
    dates,
    assetNames,
    barsByCode,
  };
}
