import type { KisIntraday } from '../model.ts';
import type {
  PaperAutopilotCandidate,
  PaperAutopilotPolicy,
  PaperAutopilotPositionState,
} from '../paper-autopilot.ts';
import {
  ANALYST_CHART_SCHEMA_VERSION,
  type AnalystChartBriefingStep,
  type AnalystChartCallout,
  type AnalystChartCandle,
  type AnalystChartLineSeries,
  type AnalystChartMarker,
  type AnalystChartPositionDiagnosis,
  type AnalystChartPriceLine,
  type AnalystChartZone,
  type ChartBarDto,
  type ChartFillDto,
  type SingleSymbolAnalystChartModel,
} from './contract.ts';
import {
  KRX_CHART_COLORS,
  buildStrategyIndicatorSeries,
  buildVolumeLineSeries,
  compactDateToBusinessDay,
  getStrategyTagLabel,
  parseSignalBookReasons,
} from './indicators.ts';

/** `/paper` 일봉 애널리스트 차트 모델 조립 입력. */
export interface BuildPaperDailyChartInput {
  code: string;
  name: string;
  bars: readonly ChartBarDto[];
  fills: readonly ChartFillDto[];
  candidate: PaperAutopilotCandidate | null;
  position: PaperAutopilotPositionState | null;
  policy?: PaperAutopilotPolicy | null;
}

/** `/paper` 장중 분봉 애널리스트 차트 모델 조립 입력. */
export interface BuildPaperIntradayChartInput {
  code: string;
  name: string;
  intraday: KisIntraday;
  fills: readonly ChartFillDto[];
  candidate: PaperAutopilotCandidate | null;
  position: PaperAutopilotPositionState | null;
}

function formatWon(value: number): string {
  return `${Math.round(value).toLocaleString('ko-KR')}원`;
}

function formatPct(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '미확인';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}%`;
}

function toKstIntradayIso(compactDate: string, hhmmss: string): string {
  const isoDay = compactDateToBusinessDay(compactDate);
  const hh = hhmmss.slice(0, 2);
  const mm = hhmmss.slice(2, 4);
  const ss = hhmmss.slice(4, 6) || '00';
  return `${isoDay}T${hh}:${mm}:${ss}+09:00`;
}

function buildAuthoritativePriceLines(
  candidate: PaperAutopilotCandidate | null,
  position: PaperAutopilotPositionState | null,
): AnalystChartPriceLine[] {
  const lines: AnalystChartPriceLine[] = [];

  if (candidate?.entryTriggerPrice && candidate.entryTriggerPrice > 0) {
    lines.push({
      id: 'price-entry',
      price: candidate.entryTriggerPrice,
      label: candidate.breakoutOnly ? '돌파 진입가' : '진입 기준가',
      color: KRX_CHART_COLORS.teal,
      lineStyle: 'dashed',
      role: 'entry',
    });
  }

  if (position && position.averagePrice > 0) {
    lines.push({
      id: 'price-avg-cost',
      price: position.averagePrice,
      label: '보유 평균단가',
      color: KRX_CHART_COLORS.neutral,
      lineStyle: 'solid',
      role: 'avg_cost',
    });
  }

  const stopPrice = position?.stopLossPrice ?? candidate?.stopPrice ?? null;
  if (stopPrice !== null && stopPrice > 0) {
    lines.push({
      id: 'price-stop-loss',
      price: stopPrice,
      label: '고정 손절선',
      color: KRX_CHART_COLORS.down,
      lineStyle: 'dashed',
      role: 'stop_loss',
    });
  }

  const chandelierPrice = position?.chandelierStopPrice ?? candidate?.chandelierStop ?? null;
  if (chandelierPrice !== null && chandelierPrice > 0) {
    lines.push({
      id: 'price-chandelier-stop',
      price: chandelierPrice,
      label: '샹들리에 추적손절',
      color: KRX_CHART_COLORS.indigo,
      lineStyle: 'dotted',
      role: 'chandelier_stop',
    });
  }

  const takeProfitPrice = position?.takeProfitPrice ?? candidate?.takeProfitPrice ?? null;
  if (takeProfitPrice !== null && takeProfitPrice > 0) {
    lines.push({
      id: 'price-take-profit',
      price: takeProfitPrice,
      label: '익절 목표가',
      color: KRX_CHART_COLORS.up,
      lineStyle: 'dashed',
      role: 'take_profit',
    });
  }

  if (position?.currentPrice && position.currentPrice > 0) {
    lines.push({
      id: 'price-current',
      price: position.currentPrice,
      label: '현재가',
      color: KRX_CHART_COLORS.amber,
      lineStyle: 'dotted',
      role: 'current',
    });
  }

  return lines;
}

function buildPositionDiagnosis(input: {
  name: string;
  currentPrice: number | null;
  candidate: PaperAutopilotCandidate | null;
  position: PaperAutopilotPositionState | null;
  strategyTags: string[];
}): AnalystChartPositionDiagnosis {
  const { name, currentPrice, candidate, position, strategyTags } = input;
  const entryTriggerPrice = candidate?.entryTriggerPrice ?? null;
  const avgEntryPrice =
    position && position.averagePrice > 0 ? position.averagePrice : null;
  const stopPrice = position?.stopLossPrice ?? candidate?.stopPrice ?? null;
  const chandelierStopPrice =
    position?.chandelierStopPrice ?? candidate?.chandelierStop ?? null;
  const effectiveStopPrice =
    position?.effectiveStopPrice ??
    (stopPrice !== null && chandelierStopPrice !== null
      ? Math.max(stopPrice, chandelierStopPrice)
      : stopPrice ?? chandelierStopPrice);
  const takeProfitPrice =
    position?.takeProfitPrice ?? candidate?.takeProfitPrice ?? null;

  const distanceToEntryPct =
    currentPrice !== null && entryTriggerPrice !== null && entryTriggerPrice > 0
      ? ((currentPrice - entryTriggerPrice) / entryTriggerPrice) * 100
      : null;

  const distanceToStopPct =
    position?.distanceToStopPct !== undefined && position?.distanceToStopPct !== null
      ? position.distanceToStopPct
      : currentPrice !== null && effectiveStopPrice !== null && effectiveStopPrice > 0
        ? ((currentPrice - effectiveStopPrice) / effectiveStopPrice) * 100
        : null;

  const distanceToTakeProfitPct =
    currentPrice !== null && takeProfitPrice !== null && currentPrice > 0
      ? ((takeProfitPrice - currentPrice) / currentPrice) * 100
      : null;

  const refAnchor = avgEntryPrice ?? entryTriggerPrice ?? currentPrice;
  const riskRewardRatio =
    refAnchor !== null &&
    takeProfitPrice !== null &&
    effectiveStopPrice !== null &&
    refAnchor > effectiveStopPrice &&
    takeProfitPrice > refAnchor
      ? (takeProfitPrice - refAnchor) / (refAnchor - effectiveStopPrice)
      : null;

  let stageLabel = '관찰 대기';
  let headline = `${name} 가격 흐름 및 방어 기준선 점검`;

  if (position) {
    if (!position.managedByAutopilot) {
      stageLabel = '비관리 보유';
      headline = `${name} 외부·수동 보유 상태 (자동 손절 제외 · 기준선 참고)`;
    } else if (
      chandelierStopPrice !== null &&
      stopPrice !== null &&
      chandelierStopPrice >= stopPrice
    ) {
      stageLabel = '추적손절 방어 중';
      headline = `${name} 보유 중 · 샹들리에 추적손절(${formatWon(chandelierStopPrice)})이 고정손절보다 상향 활성화`;
    } else {
      stageLabel = '보유 방어 중';
      headline = `${name} 보유 중 · 유효 손절 ${effectiveStopPrice !== null ? formatWon(effectiveStopPrice) : '미확인'} · 익절 ${takeProfitPrice !== null ? formatWon(takeProfitPrice) : '미확인'}`;
    }
  } else if (candidate) {
    if (candidate.vetoed) {
      stageLabel = '진입 거부';
      headline = `${name} SignalBook 거부 상태 (${candidate.vetoReasons[0] ?? '안전 가드 차단'})`;
    } else if (candidate.votes.totalScore >= 1 && candidate.allocatedBudget > 0) {
      stageLabel = '매수 감시 후보';
      headline = `${name} 합산 +${candidate.votes.totalScore}점 · 진입 기준 ${formatWon(candidate.entryTriggerPrice)} 돌파 감시`;
    } else {
      stageLabel = '관망 후보';
      headline = `${name} 합산 ${candidate.votes.totalScore}점 · 조건 충족 여부 관찰 중`;
    }
  }

  return {
    stageLabel,
    headline,
    currentPrice,
    entryTriggerPrice,
    avgEntryPrice,
    stopPrice,
    chandelierStopPrice,
    effectiveStopPrice,
    takeProfitPrice,
    distanceToEntryPct,
    distanceToStopPct,
    distanceToTakeProfitPct,
    riskRewardRatio,
    strategyTags,
  };
}

/**
 * `/paper` 관제판의 확정 일봉, 계좌 체결 마커, `SignalBook` 후보 및 보유 포지션 상태로부터
 * `SingleSymbolAnalystChartModel` (`analyst-chart/v1`)을 결정론적으로 생성한다.
 */
export function buildPaperDailyAnalystChart(
  input: BuildPaperDailyChartInput,
): SingleSymbolAnalystChartModel {
  const { code, name, bars, fills, candidate, position } = input;
  const candles: AnalystChartCandle[] = bars.map(bar => ({
    time: compactDateToBusinessDay(bar.date),
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
  }));

  const candleTimeSet = new Set(candles.map(c => c.time));
  const parsedReasons = parseSignalBookReasons(candidate?.reasons ?? []);
  const { priceSeries, oscillatorSeries, squeezeActiveTimes, activeKeys } =
    bars.length > 0
      ? buildStrategyIndicatorSeries(bars, parsedReasons)
      : { priceSeries: [], oscillatorSeries: [], squeezeActiveTimes: [], activeKeys: [] };
  const volumeSeries = bars.length > 0 ? buildVolumeLineSeries(bars, true) : [];
  const lineSeries: AnalystChartLineSeries[] = [
    ...priceSeries,
    ...volumeSeries,
    ...oscillatorSeries,
  ];

  const markers: AnalystChartMarker[] = [];
  if (candles.length > 0) {
    const firstTime = candles[0]!.time;
    const lastTime = candles.at(-1)!.time;
    const sortedFills = [...fills].sort((a, b) =>
      a.tradeDate.localeCompare(b.tradeDate) || a.observedAt.localeCompare(b.observedAt),
    );
    for (const [idx, fill] of sortedFills.entries()) {
      const bizDate = compactDateToBusinessDay(fill.tradeDate);
      if (bizDate < firstTime || bizDate > lastTime) continue;
      const matchedTime = candleTimeSet.has(bizDate)
        ? bizDate
        : candles.find(c => c.time >= bizDate)?.time;
      if (!matchedTime) continue;
      const isBuy = fill.side === 'buy';
      markers.push({
        id: `fill-${idx}-${matchedTime}-${fill.side}`,
        time: matchedTime,
        position: isBuy ? 'belowBar' : 'aboveBar',
        shape: isBuy ? 'arrowUp' : 'arrowDown',
        color: isBuy ? KRX_CHART_COLORS.up : KRX_CHART_COLORS.down,
        text: `${isBuy ? '매수' : '매도'} ${formatWon(fill.price)}`,
        side: fill.side,
        price: fill.price,
        qty: fill.qty,
      });
    }
  }

  const priceLines = buildAuthoritativePriceLines(candidate, position);

  const strategyTags = [
    ...new Set([
      ...activeKeys.filter(k => k !== 'general').map(getStrategyTagLabel),
      ...(candidate?.studioEvidence ? ['전략 스튜디오'] : []),
      ...(position?.managedByAutopilot ? ['자율 방어'] : []),
    ]),
  ];
  if (strategyTags.length === 0) {
    strategyTags.push('기본 추세 관측');
  }

  const currentPrice =
    position?.currentPrice ?? candidate?.lastClose ?? (bars.at(-1)?.close ?? null);
  const diagnosis = buildPositionDiagnosis({
    name,
    currentPrice,
    candidate,
    position,
    strategyTags,
  });

  const zones: AnalystChartZone[] = [];
  const callouts: AnalystChartCallout[] = [];
  const briefingSteps: AnalystChartBriefingStep[] = [];

  if (candles.length > 0) {
    const lastCandle = candles.at(-1)!;
    const setupIdx = Math.max(0, candles.length - Math.min(12, Math.max(2, Math.floor(candles.length / 4))));
    const setupCandle = candles[setupIdx]!;
    const triggerIdx = Math.max(0, candles.length - (candles.length >= 3 ? 2 : 1));
    const triggerCandle = candles[triggerIdx]!;

    // 1) 수축·신호 구간 음영 또는 보유 구간 음영 생성
    if (squeezeActiveTimes.length >= 2) {
      zones.push({
        id: 'zone-squeeze',
        startTime: squeezeActiveTimes[0]!,
        endTime: squeezeActiveTimes.at(-1)!,
        label: '변동성 수축 구간',
        tone: 'squeeze',
        calloutStep: 1,
      });
    } else if (
      activeKeys.some(k => k === 'bollinger_squeeze' || k === 'rsi2_pullback' || k === 'bollinger_percent_b')
    ) {
      const startTime = candles[Math.max(0, candles.length - Math.min(10, candles.length))]!.time;
      zones.push({
        id: 'zone-signal-setup',
        startTime,
        endTime: lastCandle.time,
        label: activeKeys.includes('bollinger_squeeze') ? '밴드 수축 관찰' : '눌림·과매도 관찰',
        tone: activeKeys.includes('bollinger_squeeze') ? 'squeeze' : 'oversold',
        calloutStep: 1,
      });
    }

    if (position) {
      const rawEntryBiz = compactDateToBusinessDay(position.entryDay);
      const startCandle =
        candles.find(c => c.time >= rawEntryBiz) ?? candles[Math.max(0, candles.length - 5)]!;
      const isProfit = (position.currentPrice ?? lastCandle.close) >= position.averagePrice;
      zones.push({
        id: 'zone-holding',
        startTime: startCandle.time,
        endTime: lastCandle.time,
        label: isProfit ? '보유 수익 구간' : '보유 방어 구간',
        tone: isProfit ? 'holding_profit' : 'holding_loss',
        calloutStep: 2,
      });
    } else if (candidate?.vetoed) {
      zones.push({
        id: 'zone-caution',
        startTime: candles[Math.max(0, candles.length - 4)]!.time,
        endTime: lastCandle.time,
        label: '안전 가드 거부 구간',
        tone: 'caution',
        calloutStep: 1,
      });
    }

    // 2) ① 전략 신호·투표 배경 말풍선 + 브리핑 카드
    const primaryReason = parsedReasons[0];
    const step1Headline = candidate
      ? `${strategyTags[0]} 신호 (${candidate.votes.totalScore >= 0 ? `+${candidate.votes.totalScore}` : candidate.votes.totalScore}점)`
      : `${name} 일봉 추세 관찰`;
    const step1Detail = candidate
      ? candidate.vetoed
        ? `거부 사유: ${candidate.vetoReasons.join(', ') || '안전 기준 미달'}`
        : primaryReason?.raw ?? `5대 투표 합산 ${candidate.votes.totalScore}점 · 상대거래량 ${candidate.relativeVolume.toFixed(2)}배`
      : '최근 확정 일봉 기준 이동평균과 거래량 흐름을 점검합니다.';

    callouts.push({
      step: 1,
      id: 'callout-step-1',
      time: setupCandle.time,
      price: setupCandle.high,
      shortLabel: `① ${strategyTags[0]}`,
      headline: step1Headline,
      detail: step1Detail,
      tone: candidate?.vetoed ? 'caution' : 'watch',
      anchor: 'above',
    });
    briefingSteps.push({
      step: 1,
      title: step1Headline,
      summary: step1Detail,
      metricBadge: candidate ? `상대거래량 ${candidate.relativeVolume.toFixed(2)}x` : `${candles.length}봉`,
      tone: candidate?.vetoed ? 'caution' : 'watch',
      targetTime: setupCandle.time,
      targetPrice: setupCandle.high,
      zoneId: zones[0]?.id,
    });

    // 3) ② 진입 기준·체결 타점 말풍선 + 브리핑 카드
    const latestFill = markers.at(-1);
    const step2Time = latestFill?.time ?? triggerCandle.time;
    const step2Price =
      latestFill?.price ??
      diagnosis.avgEntryPrice ??
      diagnosis.entryTriggerPrice ??
      triggerCandle.close;
    const step2Headline = latestFill?.price !== undefined
      ? `최근 ${latestFill.side === 'buy' ? '매수' : '매도'} 체결 (${formatWon(latestFill.price)})`
      : position
        ? `보유 평균단가 ${formatWon(position.averagePrice)} (${position.qty}주)`
        : candidate
          ? `진입 감시가 ${formatWon(candidate.entryTriggerPrice)}`
          : `최근 종가 ${formatWon(lastCandle.close)}`;
    const step2Detail = latestFill
      ? `${latestFill.time} ${latestFill.side === 'buy' ? '매수' : '매도'} ${latestFill.qty ?? ''}주 체결 기록이 원장 델타 단가로 반영되었습니다.`
      : diagnosis.distanceToEntryPct !== null
        ? `진입 기준가(${formatWon(diagnosis.entryTriggerPrice!)}) 대비 현재 위치 ${formatPct(diagnosis.distanceToEntryPct)}입니다.`
        : `직전 확정 종가 ${formatWon(lastCandle.close)} 기준으로 흐름을 추적합니다.`;

    callouts.push({
      step: 2,
      id: 'callout-step-2',
      time: step2Time,
      price: step2Price,
      shortLabel: latestFill
        ? `② ${latestFill.side === 'buy' ? '체결 매수' : '체결 매도'}`
        : position
          ? '② 보유 평단'
          : '② 진입 기준',
      headline: step2Headline,
      detail: step2Detail,
      tone: latestFill?.side === 'sell' ? 'sell' : 'buy',
      anchor: 'below',
    });
    briefingSteps.push({
      step: 2,
      title: step2Headline,
      summary: step2Detail,
      metricBadge:
        diagnosis.distanceToEntryPct !== null
          ? `진입 대비 ${formatPct(diagnosis.distanceToEntryPct)}`
          : undefined,
      tone: latestFill?.side === 'sell' ? 'sell' : 'buy',
      targetTime: step2Time,
      targetPrice: step2Price,
      zoneId: position ? 'zone-holding' : undefined,
    });

    // 4) ③ 손절·샹들리에·익절 방어 진단 말풍선 + 브리핑 카드
    const stopText =
      diagnosis.effectiveStopPrice !== null ? formatWon(diagnosis.effectiveStopPrice) : '미설정';
    const tpText =
      diagnosis.takeProfitPrice !== null ? formatWon(diagnosis.takeProfitPrice) : '미설정';
    const rrText =
      diagnosis.riskRewardRatio !== null ? `1 : ${diagnosis.riskRewardRatio.toFixed(2)}` : '미산출';
    const step3Headline = `유효 손절 ${stopText} · 익절 목표 ${tpText}`;
    const step3Detail =
      `손절 여유 ${formatPct(diagnosis.distanceToStopPct)}, 익절 여력 ${formatPct(diagnosis.distanceToTakeProfitPct)}, 예상 손익비 ${rrText}입니다.` +
      (diagnosis.chandelierStopPrice !== null
        ? ` (샹들리에 ATR 추적손절 ${formatWon(diagnosis.chandelierStopPrice)})`
        : '');

    callouts.push({
      step: 3,
      id: 'callout-step-3',
      time: lastCandle.time,
      price: lastCandle.close,
      shortLabel: `③ 손익비 ${rrText}`,
      headline: step3Headline,
      detail: step3Detail,
      tone: 'defense',
      anchor: 'above',
    });
    briefingSteps.push({
      step: 3,
      title: step3Headline,
      summary: step3Detail,
      metricBadge: `손익비 ${rrText}`,
      tone: 'defense',
      targetTime: lastCandle.time,
      targetPrice: lastCandle.close,
    });
  }

  return {
    schemaVersion: ANALYST_CHART_SCHEMA_VERSION,
    kind: 'single_symbol',
    code,
    name,
    timeframe: 'daily',
    sourceMode: 'live_paper',
    candles,
    lineSeries,
    markers,
    priceLines,
    zones,
    callouts,
    briefingSteps,
    positionDiagnosis: diagnosis,
  };
}

/**
 * `/paper` 온디맨드 `장중 분봉`(`POST /api/kis/intraday`) 응답으로부터
 * 일봉 지표 대신 가격 기준선(진입·평균·고정손절·샹들리에·익절)과 당일 체결 마커를 결합한
 * `SingleSymbolAnalystChartModel` (`timeframe: 'intraday'`)을 생성한다.
 */
export function buildPaperIntradayAnalystChart(
  input: BuildPaperIntradayChartInput,
): SingleSymbolAnalystChartModel {
  const { code, name, intraday, fills, candidate, position } = input;

  const candles: AnalystChartCandle[] = intraday.bars.map(bar => ({
    time: toKstIntradayIso(bar.date, bar.time),
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
  }));

  const lineSeries: AnalystChartLineSeries[] =
    candles.length > 0
      ? [
          {
            id: 'intraday-volume',
            label: '분봉 거래량',
            pane: 'volume',
            kind: 'histogram',
            color: KRX_CHART_COLORS.slate,
            points: candles.map(c => ({
              time: c.time,
              value: c.volume,
              color: c.close >= c.open ? KRX_CHART_COLORS.upFill : KRX_CHART_COLORS.downFill,
            })),
          },
        ]
      : [];

  const markers: AnalystChartMarker[] = [];
  if (candles.length > 0) {
    const todayFills = fills
      .filter(f => f.tradeDate === intraday.sessionDate)
      .sort((a, b) => a.observedAt.localeCompare(b.observedAt));

    for (const [idx, fill] of todayFills.entries()) {
      const obsMs = Date.parse(fill.observedAt);
      let chosenTime = candles.at(-1)!.time;
      if (Number.isFinite(obsMs)) {
        let bestDiff = Infinity;
        for (const c of candles) {
          const diff = Math.abs(Date.parse(c.time) - obsMs);
          if (diff < bestDiff) {
            bestDiff = diff;
            chosenTime = c.time;
          }
        }
      }
      const isBuy = fill.side === 'buy';
      markers.push({
        id: `intraday-fill-${idx}`,
        time: chosenTime,
        position: isBuy ? 'belowBar' : 'aboveBar',
        shape: isBuy ? 'arrowUp' : 'arrowDown',
        color: isBuy ? KRX_CHART_COLORS.up : KRX_CHART_COLORS.down,
        text: `${isBuy ? '체결 매수' : '체결 매도'} ${formatWon(fill.price)}`,
        side: fill.side,
        price: fill.price,
        qty: fill.qty,
      });
    }
  }

  const priceLines = buildAuthoritativePriceLines(candidate, position);
  const currentPrice =
    candles.at(-1)?.close ?? position?.currentPrice ?? candidate?.lastClose ?? null;
  const strategyTags = ['장중 분봉', ...(position?.managedByAutopilot ? ['자율 방어'] : [])];
  const diagnosis = buildPositionDiagnosis({
    name,
    currentPrice,
    candidate,
    position,
    strategyTags,
  });

  const callouts: AnalystChartCallout[] = [];
  const briefingSteps: AnalystChartBriefingStep[] = [];

  if (candles.length > 0) {
    const first = candles[0]!;
    const last = candles.at(-1)!;
    const latestFill = markers.at(-1);

    callouts.push({
      step: 1,
      id: 'intraday-callout-1',
      time: first.time,
      price: first.open,
      shortLabel: '① 장중 시가',
      headline: `당일 분봉 시작 (${formatWon(first.open)})`,
      detail: `${compactDateToBusinessDay(intraday.sessionDate)} 장중 ${candles.length}개 분봉 수신 (마감 클램프 ${intraday.clampedHour.slice(0, 2)}:${intraday.clampedHour.slice(2, 4)} KST).`,
      tone: 'watch',
      anchor: 'above',
    });
    briefingSteps.push({
      step: 1,
      title: `당일 분봉 시작 (${formatWon(first.open)})`,
      summary: `${candles.length}개 당일 체결 분봉 기준 실시간 가격 흐름을 표시합니다(일봉 지표 제외).`,
      metricBadge: `${candles.length}분봉`,
      tone: 'watch',
      targetTime: first.time,
      targetPrice: first.open,
    });

    const step2Time = latestFill?.time ?? last.time;
    const step2Price = latestFill?.price ?? diagnosis.entryTriggerPrice ?? last.close;
    const step2Title = latestFill?.price !== undefined
      ? `당일 ${latestFill.side === 'buy' ? '매수' : '매도'} 체결 ${formatWon(latestFill.price)}`
      : diagnosis.entryTriggerPrice !== null
        ? `진입 감시 기준 ${formatWon(diagnosis.entryTriggerPrice)}`
        : `최근 체결가 ${formatWon(last.close)}`;
    const step2Detail = latestFill
      ? '당일 계좌 체결 원장의 델타 단가 마커가 분봉 시각에 매핑되었습니다.'
      : `현재가(${formatWon(last.close)})와 진입·평균 기준선 간격을 확인하세요.`;

    callouts.push({
      step: 2,
      id: 'intraday-callout-2',
      time: step2Time,
      price: step2Price,
      shortLabel: latestFill ? '② 당일 체결' : '② 장중 가격',
      headline: step2Title,
      detail: step2Detail,
      tone: latestFill?.side === 'sell' ? 'sell' : 'buy',
      anchor: 'below',
    });
    briefingSteps.push({
      step: 2,
      title: step2Title,
      summary: step2Detail,
      metricBadge:
        diagnosis.distanceToEntryPct !== null
          ? `진입 대비 ${formatPct(diagnosis.distanceToEntryPct)}`
          : undefined,
      tone: latestFill?.side === 'sell' ? 'sell' : 'buy',
      targetTime: step2Time,
      targetPrice: step2Price,
    });

    const stopText =
      diagnosis.effectiveStopPrice !== null ? formatWon(diagnosis.effectiveStopPrice) : '미설정';
    const step3Title = `장중 방어선 ${stopText}`;
    const step3Detail = `손절 여유 ${formatPct(diagnosis.distanceToStopPct)} · 익절 목표까지 ${formatPct(diagnosis.distanceToTakeProfitPct)}.`;

    callouts.push({
      step: 3,
      id: 'intraday-callout-3',
      time: last.time,
      price: last.close,
      shortLabel: '③ 장중 방어',
      headline: step3Title,
      detail: step3Detail,
      tone: 'defense',
      anchor: 'above',
    });
    briefingSteps.push({
      step: 3,
      title: step3Title,
      summary: step3Detail,
      metricBadge:
        diagnosis.riskRewardRatio !== null ? `손익비 1:${diagnosis.riskRewardRatio.toFixed(2)}` : undefined,
      tone: 'defense',
      targetTime: last.time,
      targetPrice: last.close,
    });
  }

  return {
    schemaVersion: ANALYST_CHART_SCHEMA_VERSION,
    kind: 'single_symbol',
    code,
    name,
    timeframe: 'intraday',
    sourceMode: 'live_paper',
    candles,
    lineSeries,
    markers,
    priceLines,
    zones: [],
    callouts,
    briefingSteps,
    positionDiagnosis: diagnosis,
  };
}
