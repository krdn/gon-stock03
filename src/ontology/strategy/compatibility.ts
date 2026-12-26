/**
 * 전략 규칙 환경 호환성 검증(`assertCloseOnly`/`assertRealtimeRule`) · 파라미터 추출 · L1/L2 흐름 ID 해석 · 멤버 좌표 계산.
 */
import { isPortfolioRule, type PortfolioRule } from '../../../shared/portfolio-rules';
import type { P1SignalSpec } from '../../../shared/quant/types';
import {
  STRATEGY_CATALOG,
  assertCloseOnly,
  assertRealtimeRule,
  isBasicRealtimeSma,
  type ExitOverlay,
  type StrategyRule,
} from '../../../shared/strategy-rules';
import { sanitizeOntologyText } from '../liveAdapter';
import type { StrategyCompatibilityInfo, StrategyParamItem } from '../types';

/** 단일/포트폴리오 규칙의 일봉·DEMO·KIS 모의 환경 호환성을 판정한다. */
export function evaluateRuleCompatibility(
  rule?: StrategyRule | PortfolioRule,
  overlay?: ExitOverlay,
  slow?: number,
): StrategyCompatibilityInfo {
  if (isPortfolioRule(rule)) {
    return {
      daily: '지원 (다종목 저장 일봉)',
      demo: '미지원 (다종목 백테스트 전용)',
      kisPaper: '미지원 (다종목 백테스트 전용)',
      closeOnlyOk: false,
      realtimeOk: false,
    };
  }
  let closeOnlyOk = true;
  let demoMsg = '지원 (종가 전용)';
  try {
    assertCloseOnly(rule, overlay);
  } catch (err) {
    closeOnlyOk = false;
    demoMsg = err instanceof Error ? '미지원 (고저·거래량/오버레이 필요)' : '미지원';
  }

  let realtimeOk = true;
  let kisMsg = '지원 (확정 일봉 기반)';
  try {
    assertRealtimeRule(rule, overlay, slow);
    if (isBasicRealtimeSma(rule, overlay, slow)) {
      kisMsg = '지원 (실시간 체결가 기본 SMA ≤ 100)';
    }
  } catch {
    realtimeOk = false;
    kisMsg = '미지원 (일봉 백테스트 전용)';
  }

  return {
    daily: '지원 (저장 일봉)',
    demo: demoMsg,
    kisPaper: kisMsg,
    closeOnlyOk,
    realtimeOk,
  };
}

/** 파라미터 항목 목록을 포맷팅하며 프레젠테이션 모드에서는 값을 마스킹한다. */
export function formatParamEntries(
  entries: Array<[string, string | number | boolean | null | undefined]>,
  presentationMode: boolean,
): StrategyParamItem[] {
  return entries
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([label, value]) => ({
      label,
      value: presentationMode ? '•••' : sanitizeOntologyText(String(value)),
    }));
}

/** 규칙·오버레이 객체에서 핵심 파라미터 항목을 추출한다. */
export function extractRuleParams(
  rule: StrategyRule | PortfolioRule | P1SignalSpec | undefined,
  fallbackFast: number,
  fallbackSlow: number,
  presentationMode: boolean,
  overlay?: ExitOverlay,
): StrategyParamItem[] {
  const entries: Array<[string, string | number | boolean | null | undefined]> = [];
  if (!rule) {
    entries.push(['단기 기간(fast)', fallbackFast], ['장기 기간(slow)', fallbackSlow], ['평균 유형', 'SMA']);
  } else {
    switch (rule.kind) {
      case 'ma_crossover':
        entries.push(
          ['평균 유형', rule.maType.toUpperCase()],
          ['단기(fast)', rule.fast],
          ['장기(slow)', rule.slow],
          ['추세 필터(regime)', rule.regimePeriod ?? '없음'],
          ['최소 상대거래량', rule.minRelativeVolume ?? '없음'],
        );
        break;
      case 'volatility_breakout':
        entries.push(
          ['돌파 계수(k)', rule.k],
          ['적응형 노이즈', rule.useAdaptiveNoise ? '사용' : '고정'],
          ['노이즈 기간', rule.noiseLookback],
          ['추세선 기간', rule.trendMaPeriod],
          ['보유 거래일', rule.holdDays],
        );
        break;
      case 'donchian_breakout':
        entries.push(
          ['진입 채널', rule.entryLookback],
          ['청산 채널', rule.exitLookback],
          ['거래량 배수', `${rule.volumeMultiplier}x`],
        );
        break;
      case 'rsi2_pullback':
        entries.push(
          ['RSI 기간', rule.rsiPeriod],
          ['과매도 기준', rule.oversoldThreshold],
          ['장기 추세선', rule.longTrendMa],
          ['단기 청산선', rule.exitShortMa],
          ['최대 보유일', rule.maxHoldingDays],
        );
        break;
      case 'macd_momentum':
        entries.push(
          ['단기 EMA', rule.fastPeriod],
          ['장기 EMA', rule.slowPeriod],
          ['시그널 기간', rule.signalPeriod],
          ['제로선 상단 필수', rule.requireZeroLineAbove ? '예' : '아니오'],
        );
        break;
      case 'adx_dmi_trend':
        entries.push(['DI 기간', rule.diPeriod], ['ADX 기준', rule.adxThreshold]);
        break;
      case 'bollinger_squeeze':
        entries.push(
          ['밴드 기간', rule.period],
          ['표준편차 배수', rule.stdDevMultiplier],
          ['수축 룩백', rule.squeezeLookback],
          ['수축 백분위', `${rule.squeezePercentile}%`],
        );
        break;
      case 'ttm_squeeze':
        entries.push(['기간', rule.period], ['BB 배수', rule.bbMult], ['KC 배수', rule.kcMult]);
        break;
      case 'bollinger_percent_b':
        entries.push(
          ['BB 기간', rule.bbPeriod],
          ['BB 표준편차', rule.bbStdDev],
          ['RSI 기간', rule.rsiPeriod],
          ['RSI 과매도', rule.rsiOversold],
          ['청산 %B', rule.exitPercentB],
        );
        break;
      case 'low_volume_pullback':
        entries.push(
          ['눌림 기간', rule.pullbackDays],
          ['최대 거래량비', rule.maxVolumeRatio],
          ['단기 추세선', rule.trendFastMa],
          ['장기 추세선', rule.trendSlowMa],
        );
        break;
      case 'disparity_reversion':
        entries.push(
          ['평균 기간', rule.maPeriod],
          ['매수 이격도', `${rule.buyDisparity}%`],
          ['매도 이격도', `${rule.sellDisparity}%`],
          ['손절 비율', `${rule.stopLossPct}%`],
        );
        break;
      case 'dual_momentum':
        entries.push(['룩백 거래일', rule.lookbackDays], ['리밸런싱 주기', `${rule.rebalanceDays}일`]);
        break;
      case 'faber_gtaa':
        entries.push(['장기 SMA', rule.smaPeriod], ['리밸런싱 주기', `${rule.rebalanceDays}일`]);
        break;
      case 'krx_sector_rs':
        entries.push(
          ['상대강도 기간', rule.rsLookbackDays],
          ['상위 종목 수(topK)', rule.topK],
          ['최대 비중', `${rule.maxWeightPct}%`],
          ['리밸런싱 주기', `${rule.rebalanceDays}일`],
        );
        break;
      case 'clenow_momentum':
        entries.push(
          ['회귀 기간', rule.regressionDays],
          ['ATR 기간', rule.atrPeriod],
          ['레짐 SMA', rule.regimeSmaPeriod],
          ['상위 종목 수(topK)', rule.topK],
          ['종목당 리스크', `${rule.riskPerAssetBps}bps`],
        );
        break;
      case 'price_regime':
        entries.push(
          ['추세 SMA', rule.trendSmaPeriod],
          ['변동성 룩백', rule.volLookback],
          ['최대 연변동성', `${rule.maxAnnualVolPct}%`],
          ['경계 노출 비중', `${rule.cautionExposurePct}%`],
        );
        break;
      case 'ts_momentum':
        entries.push(
          ['룩백 거래일', rule.lookbackDays],
          ['직전 제외일', rule.skipDays],
          ['변동성 기간', rule.volLookback],
          ['목표 연변동성', `${rule.targetAnnualVolPct}%`],
          ['진입 임계값', rule.threshold],
        );
        break;
      case 'zscore_reversion':
        entries.push(
          ['Z-Score 룩백', rule.lookback],
          ['진입 Z', -Math.abs(rule.entryZ)],
          ['청산 Z', rule.exitZ],
          ['추세선 기간', rule.trendMaPeriod],
          ['손절 Z', rule.stopZ ?? '없음'],
        );
        break;
      case 'ibs_reversion':
        entries.push(
          ['진입 IBS', rule.entryIbs],
          ['청산 IBS', rule.exitIbs],
          ['추세선 기간', rule.trendMaPeriod],
          ['최대 보유일', rule.maxHoldDays],
        );
        break;
      case 'ensemble':
        entries.push(
          ['구성 신호 수', `${rule.members.length}개`],
          ['합산 임계값', rule.threshold],
          ['4분면 레짐 가중', rule.regimeWeighting?.enabled ? '사용' : '미사용'],
        );
        break;
    }
  }
  if (overlay?.chandelier) {
    entries.push(
      ['샹들리에 ATR 기간', overlay.chandelier.atrPeriod],
      ['샹들리에 배수', `${overlay.chandelier.atrMultiplier}x`],
    );
  }
  if (overlay?.volatilityParity) {
    entries.push(
      ['변동성 패리티 기간', overlay.volatilityParity.volLookback],
      ['목표 연변동성', `${overlay.volatilityParity.targetAnnualVolPct}%`],
      ['최대 배정 비중', `${overlay.volatilityParity.maxAllocationPct}%`],
    );
  }
  return formatParamEntries(entries, presentationMode);
}

/** 단일 종목 전략 규칙이 소비하는 L1 데이터 및 L2 지표 노드 ID를 해석한다. */
export function resolveSingleRuleFlowIds(kind: StrategyRule['kind']): {
  l1Ids: string[];
  l2Ids: string[];
  indicators: string[];
  fields: string[];
} {
  const cat = STRATEGY_CATALOG[kind];
  const fields: string[] = [...cat.fields];
  const needsFull = fields.some(f => f !== 'close');
  const l1Ids = needsFull
    ? ['sl-l1-single-code', 'sl-l1-ohlcv-close', 'sl-l1-ohlcv-full']
    : ['sl-l1-single-code', 'sl-l1-ohlcv-close'];

  switch (kind) {
    case 'ma_crossover':
      return { l1Ids, l2Ids: ['sl-l2-trend-ind'], indicators: ['SMA / EMA 교차', '장기 추세 필터'], fields };
    case 'macd_momentum':
      return { l1Ids, l2Ids: ['sl-l2-trend-ind'], indicators: ['MACD 히스토그램', '시그널 EMA'], fields };
    case 'adx_dmi_trend':
      return { l1Ids, l2Ids: ['sl-l2-trend-ind'], indicators: ['+DI / -DI', 'ADX 추세 강도'], fields };
    case 'volatility_breakout':
      return { l1Ids, l2Ids: ['sl-l2-vol-band', 'sl-l2-trend-ind'], indicators: ['전일 변동폭 k배', '적응형 노이즈', '추세 SMA'], fields };
    case 'bollinger_squeeze':
      return { l1Ids, l2Ids: ['sl-l2-vol-band', 'sl-l2-channel-vol'], indicators: ['볼린저 밴드폭 백분위', '상대 거래량'], fields };
    case 'ttm_squeeze':
      return { l1Ids, l2Ids: ['sl-l2-vol-band'], indicators: ['볼린저 vs 켈트너 채널', 'ATR', 'TTM 모멘텀'], fields };
    case 'bollinger_percent_b':
      return { l1Ids, l2Ids: ['sl-l2-reversion-ind', 'sl-l2-vol-band'], indicators: ['볼린저 %B', 'RSI 과매도'], fields };
    case 'rsi2_pullback':
      return { l1Ids, l2Ids: ['sl-l2-reversion-ind', 'sl-l2-trend-ind'], indicators: ['RSI(2)', '장기/단기 SMA'], fields };
    case 'low_volume_pullback':
      return { l1Ids, l2Ids: ['sl-l2-reversion-ind', 'sl-l2-channel-vol'], indicators: ['추세 SMA', '거래량 고갈 비율', '눌림 저점'], fields };
    case 'disparity_reversion':
      return { l1Ids, l2Ids: ['sl-l2-reversion-ind'], indicators: ['이동평균 이격도(%)', '장중 반등 마감비'], fields };
    case 'donchian_breakout':
      return { l1Ids, l2Ids: ['sl-l2-channel-vol'], indicators: ['돈키안 고가/저가 채널', '평균 거래량 배수'], fields };
  }
}

/** 포트폴리오 자산배분 규칙이 소비하는 L1/L2 노드 ID를 해석한다. */
export function resolvePortfolioRuleFlowIds(kind: PortfolioRule['kind']): {
  l1Ids: string[];
  l2Ids: string[];
  indicators: string[];
  fields: string[];
} {
  switch (kind) {
    case 'dual_momentum':
      return {
        l1Ids: ['sl-l1-portfolio-assets', 'sl-l1-ohlcv-close'],
        l2Ids: ['sl-l2-cross-asset', 'sl-l2-trend-ind'],
        indicators: ['절대·상대 모멘텀 수익률', '안전자산 전환'],
        fields: ['assets(2~6종)', 'safeAsset', 'close'],
      };
    case 'faber_gtaa':
      return {
        l1Ids: ['sl-l1-portfolio-assets', 'sl-l1-ohlcv-close'],
        l2Ids: ['sl-l2-cross-asset', 'sl-l2-trend-ind'],
        indicators: ['자산별 장기 SMA', '동일가중 안전자산 배분'],
        fields: ['assets(2~6종)', 'safeAsset', 'close'],
      };
    case 'krx_sector_rs':
      return {
        l1Ids: ['sl-l1-portfolio-assets', 'sl-l1-ohlcv-close', 'sl-l1-ohlcv-full'],
        l2Ids: ['sl-l2-cross-asset', 'sl-l2-channel-vol'],
        indicators: ['상대강도 수익률 × 고점 유지율', 'topK 상한 배분'],
        fields: ['assets(2~6종)', 'safeAsset', 'high', 'low', 'close'],
      };
    case 'clenow_momentum':
      return {
        l1Ids: ['sl-l1-portfolio-assets', 'sl-l1-ohlcv-close', 'sl-l1-ohlcv-full'],
        l2Ids: ['sl-l2-cross-asset', 'sl-l2-vol-band'],
        indicators: ['로그 회귀 기울기 × R²', 'ATR 역가중 비중'],
        fields: ['assets(2~6종)', 'safeAsset', 'high', 'low', 'close'],
      };
    case 'price_regime':
      return {
        l1Ids: ['sl-l1-portfolio-assets', 'sl-l1-ohlcv-close', 'sl-l1-ohlcv-full'],
        l2Ids: ['sl-l2-cross-asset', 'sl-l2-vol-band'],
        indicators: ['기준자산 추세 SMA', '연율화 변동성 레짐'],
        fields: ['assets(2~6종)', 'safeAsset', 'high', 'low', 'close'],
      };
  }
}

/** 클러스터 허브 주위에 동형 전략 멤버 노드를 겹침 없이 이중 타원 궤도로 배치한다. */
export function computeMemberCoords(
  hubX: number,
  hubZ: number,
  index: number,
  total: number,
): { x: number; z: number } {
  if (total <= 1) {
    return {
      x: Number(Math.max(-10.8, Math.min(10.8, hubX)).toFixed(3)),
      z: Number(Math.max(-4.1, Math.min(4.1, hubZ + (hubZ > 0 ? -1.35 : 1.35))).toFixed(3)),
    };
  }
  const innerCap = total > 12 ? 12 : total;
  const isOuter = index >= innerCap;
  const ringIdx = isOuter ? index - innerCap : index;
  const ringCount = isOuter ? total - innerCap : innerCap;
  const rx = isOuter ? 2.45 : total > 6 ? 1.75 : 1.45;
  const rz = isOuter ? 1.85 : total > 6 ? 1.35 : 1.15;
  const angle = (ringIdx / Math.max(1, ringCount)) * Math.PI * 2 + (isOuter ? Math.PI / ringCount : -Math.PI / 2);
  const rawX = hubX + Math.cos(angle) * rx;
  const rawZ = hubZ + Math.sin(angle) * rz;
  return {
    x: Number(Math.max(-10.8, Math.min(10.8, rawX)).toFixed(3)),
    z: Number(Math.max(-4.15, Math.min(4.15, rawZ)).toFixed(3)),
  };
}

/** 전략 평가 상태 코드를 읽기 쉬운 한글 배지로 변환한다. */
export function evalStatusLabel(status: string): string {
  switch (status) {
    case 'hold':
      return '관망';
    case 'blocked':
      return '가드 차단';
    case 'sending':
      return '전송 중';
    case 'accepted':
      return '접수';
    case 'unknown':
      return '응답 불명';
    case 'rejected':
      return '거부';
    default:
      return sanitizeOntologyText(status, '관측');
  }
}

/** 프레젠테이션 모드에서 유니버스 종목명·종목코드를 일괄 마스킹한다. */
export function maskUniverseList(items: readonly string[], presentationMode: boolean): string[] {
  if (!presentationMode) return items.map(item => sanitizeOntologyText(item));
  if (items.length === 0) return ['유니버스 비공개'];
  return items.map((_, idx) => `유니버스 종목 #${idx + 1}`);
}
