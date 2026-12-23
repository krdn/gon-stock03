import { z } from 'zod';

/** 애널리스트 통합 차트 계약 버전 식별자. */
export const ANALYST_CHART_SCHEMA_VERSION = 'analyst-chart/v1' as const;

/** 차트 데이터 원천 모드(실전 모의 · 교과서 합성 · 로컬 미리보기 · 백테스트 실험). */
export const analystChartSourceModeSchema = z.enum([
  'live_paper',
  'textbook_synthetic',
  'local_preview',
  'backtest_experiment',
]);
export type AnalystChartSourceMode = z.infer<typeof analystChartSourceModeSchema>;

/** 시간축 구분 (`daily`: 일봉, `intraday`: 당일 분봉). */
export const analystChartTimeframeSchema = z.enum(['daily', 'intraday']);
export type AnalystChartTimeframe = z.infer<typeof analystChartTimeframeSchema>;

/** 차트 보조 시계열 선 스타일. */
export const analystChartLineStyleSchema = z.enum(['solid', 'dashed', 'dotted']);
export type AnalystChartLineStyle = z.infer<typeof analystChartLineStyleSchema>;

/** 차트 캔들 레코드 (일봉 `YYYY-MM-DD`, 분봉 KST ISO 타임스탬프). */
export const analystChartCandleSchema = z.strictObject({
  time: z.string().min(1).max(40),
  open: z.number().finite().positive(),
  high: z.number().finite().positive(),
  low: z.number().finite().positive(),
  close: z.number().finite().positive(),
  volume: z.number().finite().nonnegative(),
});
export type AnalystChartCandle = z.infer<typeof analystChartCandleSchema>;

/** 보조 지표선 또는 히스토그램 포인트. */
export const analystChartPointSchema = z.strictObject({
  time: z.string().min(1).max(40),
  value: z.number().finite(),
  color: z.string().min(1).max(32).optional(),
});
export type AnalystChartPoint = z.infer<typeof analystChartPointSchema>;

/** 지표 오버레이·거래량·오실레이터 시계열 정의. */
export const analystChartLineSeriesSchema = z.strictObject({
  id: z.string().min(1).max(80),
  label: z.string().min(1).max(80),
  pane: z.enum(['price', 'volume', 'oscillator']),
  color: z.string().min(1).max(32),
  lineStyle: analystChartLineStyleSchema.optional(),
  lineWidth: z.number().int().min(1).max(6).optional(),
  kind: z.enum(['line', 'histogram']).optional(),
  points: z.array(analystChartPointSchema),
});
export type AnalystChartLineSeries = z.infer<typeof analystChartLineSeriesSchema>;

/** 차트 위 체결·타점 마커 정의. */
export const analystChartMarkerSchema = z.strictObject({
  id: z.string().min(1).max(80),
  time: z.string().min(1).max(40),
  position: z.enum(['aboveBar', 'belowBar', 'inBar']),
  shape: z.enum(['arrowUp', 'arrowDown', 'circle']),
  color: z.string().min(1).max(32),
  text: z.string().max(80),
  side: z.enum(['buy', 'sell']).optional(),
  price: z.number().finite().positive().optional(),
  qty: z.number().finite().positive().optional(),
});
export type AnalystChartMarker = z.infer<typeof analystChartMarkerSchema>;

/** 수평 기준선(진입·평균단가·손절·샹들리에·익절·현재가 등) 정의. */
export const analystChartPriceLineSchema = z.strictObject({
  id: z.string().min(1).max(80),
  price: z.number().finite().positive(),
  label: z.string().min(1).max(80),
  color: z.string().min(1).max(32),
  lineStyle: analystChartLineStyleSchema,
  role: z.enum([
    'entry',
    'avg_cost',
    'stop_loss',
    'chandelier_stop',
    'take_profit',
    'current',
    'reference',
  ]),
});
export type AnalystChartPriceLine = z.infer<typeof analystChartPriceLineSchema>;

/** 차트 구간 음영 존(스퀴즈·과매도·보유 손익·돌파·주의) 정의. */
export const analystChartZoneSchema = z.strictObject({
  id: z.string().min(1).max(80),
  startTime: z.string().min(1).max(40),
  endTime: z.string().min(1).max(40),
  label: z.string().min(1).max(80),
  tone: z.enum(['squeeze', 'oversold', 'holding_profit', 'holding_loss', 'breakout', 'caution']),
  calloutStep: z.number().int().positive().optional(),
});
export type AnalystChartZone = z.infer<typeof analystChartZoneSchema>;

/** 애널리스트 주석 성격 톤. */
export const analystChartAnnotationToneSchema = z.enum([
  'buy',
  'sell',
  'defense',
  'watch',
  'caution',
]);
export type AnalystChartAnnotationTone = z.infer<typeof analystChartAnnotationToneSchema>;

/** 차트 위 번호 말풍선(①②③) 정의. */
export const analystChartCalloutSchema = z.strictObject({
  step: z.number().int().positive(),
  id: z.string().min(1).max(80),
  time: z.string().min(1).max(40),
  price: z.number().finite().positive(),
  shortLabel: z.string().min(1).max(60),
  headline: z.string().min(1).max(160),
  detail: z.string().min(1).max(600),
  tone: analystChartAnnotationToneSchema,
  anchor: z.enum(['above', 'below']),
});
export type AnalystChartCallout = z.infer<typeof analystChartCalloutSchema>;

/** 말풍선과 양방향으로 연동되는 단계별 해설 브리핑 카드 정의. */
export const analystChartBriefingStepSchema = z.strictObject({
  step: z.number().int().positive(),
  title: z.string().min(1).max(120),
  summary: z.string().min(1).max(600),
  metricBadge: z.string().max(80).optional(),
  tone: analystChartAnnotationToneSchema,
  targetTime: z.string().min(1).max(40).optional(),
  targetPrice: z.number().finite().positive().optional(),
  zoneId: z.string().min(1).max(80).optional(),
});
export type AnalystChartBriefingStep = z.infer<typeof analystChartBriefingStepSchema>;

/** 현재 주가·진입가·손절선·익절 목표·손익비 진단 요약. */
export const analystChartPositionDiagnosisSchema = z.strictObject({
  stageLabel: z.string().min(1).max(80),
  headline: z.string().min(1).max(240),
  currentPrice: z.number().finite().positive().nullable(),
  entryTriggerPrice: z.number().finite().positive().nullable(),
  avgEntryPrice: z.number().finite().positive().nullable(),
  stopPrice: z.number().finite().nonnegative().nullable(),
  chandelierStopPrice: z.number().finite().positive().nullable(),
  effectiveStopPrice: z.number().finite().nonnegative().nullable(),
  takeProfitPrice: z.number().finite().positive().nullable(),
  distanceToEntryPct: z.number().finite().nullable(),
  distanceToStopPct: z.number().finite().nullable(),
  distanceToTakeProfitPct: z.number().finite().nullable(),
  riskRewardRatio: z.number().finite().nullable(),
  strategyTags: z.array(z.string().min(1).max(80)),
});
export type AnalystChartPositionDiagnosis = z.infer<typeof analystChartPositionDiagnosisSchema>;

/** 단일 종목 애널리스트 통합 차트 모델 (`analyst-chart/v1`). */
export const singleSymbolAnalystChartModelSchema = z.strictObject({
  schemaVersion: z.literal(ANALYST_CHART_SCHEMA_VERSION),
  kind: z.literal('single_symbol'),
  code: z.string().min(1).max(20),
  name: z.string().min(1).max(100),
  timeframe: analystChartTimeframeSchema,
  sourceMode: analystChartSourceModeSchema,
  candles: z.array(analystChartCandleSchema),
  lineSeries: z.array(analystChartLineSeriesSchema),
  markers: z.array(analystChartMarkerSchema),
  priceLines: z.array(analystChartPriceLineSchema),
  zones: z.array(analystChartZoneSchema),
  callouts: z.array(analystChartCalloutSchema),
  briefingSteps: z.array(analystChartBriefingStepSchema),
  positionDiagnosis: analystChartPositionDiagnosisSchema,
});
export type SingleSymbolAnalystChartModel = z.infer<typeof singleSymbolAnalystChartModelSchema>;

/** 다종목 자산배분 정규화 수익률 레그 시계열 (Phase 2·3 공용). */
export const analystChartMultiLegSeriesSchema = z.strictObject({
  code: z.string().min(1).max(20),
  name: z.string().min(1).max(100),
  color: z.string().min(1).max(32),
  normalizedValues: z.array(
    z.strictObject({
      time: z.string().min(1).max(40),
      value: z.number().finite(),
    }),
  ),
});
export type AnalystChartMultiLegSeries = z.infer<typeof analystChartMultiLegSeriesSchema>;

/** 다종목 비중 전환·리밸런싱 단계 레코드 (Phase 2·3 공용). */
export const analystChartWeightStepSchema = z.strictObject({
  date: z.string().min(1).max(40),
  signalDate: z.string().min(1).max(40).optional(),
  reason: z.string().min(1).max(240),
  weights: z.array(
    z.strictObject({
      code: z.string().min(1).max(20),
      name: z.string().min(1).max(100),
      weight: z.number().finite().min(0).max(1),
    }),
  ),
});
export type AnalystChartWeightStep = z.infer<typeof analystChartWeightStepSchema>;

/** 다종목 자산배분 애널리스트 통합 차트 모델 (`analyst-chart/v1`, Phase 2·3 선행 동결). */
export const multiAssetAllocationAnalystChartModelSchema = z.strictObject({
  schemaVersion: z.literal(ANALYST_CHART_SCHEMA_VERSION),
  kind: z.literal('multi_asset_allocation'),
  sourceMode: analystChartSourceModeSchema,
  title: z.string().min(1).max(160),
  dates: z.array(z.string().min(1).max(40)),
  multiLegSeries: z.array(analystChartMultiLegSeriesSchema),
  weightSteps: z.array(analystChartWeightStepSchema),
  callouts: z.array(analystChartCalloutSchema),
  briefingSteps: z.array(analystChartBriefingStepSchema),
});
export type MultiAssetAllocationAnalystChartModel = z.infer<
  typeof multiAssetAllocationAnalystChartModelSchema
>;

/** 애널리스트 차트 판별 유니온 계약 `v1`. */
export const analystChartModelSchema = z.discriminatedUnion('kind', [
  singleSymbolAnalystChartModelSchema,
  multiAssetAllocationAnalystChartModelSchema,
]);
export type AnalystChartModel = z.infer<typeof analystChartModelSchema>;

/** `GET /api/chart/symbol` 일봉 DTO (원시 확정 일봉). */
export const chartBarDtoSchema = z.strictObject({
  date: z.string().regex(/^\d{8}$/),
  open: z.number().finite().positive(),
  high: z.number().finite().positive(),
  low: z.number().finite().positive(),
  close: z.number().finite().positive(),
  volume: z.number().finite().nonnegative(),
});
export type ChartBarDto = z.infer<typeof chartBarDtoSchema>;

/** `GET /api/chart/symbol` 체결 마커 화이트리스트 7필드 DTO. */
export const chartFillDtoSchema = z.strictObject({
  tradeDate: z.string().regex(/^\d{8}$/),
  side: z.enum(['buy', 'sell']),
  price: z.number().finite().positive(),
  qty: z.number().finite().positive(),
  strategyId: z.string().nullable(),
  signalSource: z.string().nullable(),
  observedAt: z.string().min(1).max(60),
});
export type ChartFillDto = z.infer<typeof chartFillDtoSchema>;

/** `GET /api/chart/symbol` 읽기 전용 응답 스키마. */
export const chartSymbolResponseSchema = z.strictObject({
  code: z.string().regex(/^[0-9A-Z]{6}$/),
  name: z.string().min(1).max(100),
  source: z.enum(['daily_run', 'morning_daily_bars', 'none']),
  adjustment: z.literal('raw'),
  asOfDate: z.string().regex(/^\d{8}$/).nullable(),
  barScope: z.enum(['prior_confirmed', 'confirmed_latest', 'none']),
  includesSessionDate: z.boolean(),
  signalBookAligned: z.boolean(),
  provisional: z.boolean().optional(),
  barCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  unadjustedSplitWarning: z.boolean(),
  reason: z.enum(['not_collected', 'conflict']).optional(),
  bars: z.array(chartBarDtoSchema),
  fills: z.array(chartFillDtoSchema),
});
export type ChartSymbolResponse = z.infer<typeof chartSymbolResponseSchema>;

/** `GET /api/chart/symbols` 개별 종목 요약 스키마. */
export const chartSymbolSummarySchema = z.strictObject({
  code: z.string().regex(/^[0-9A-Z]{6}$/),
  name: z.string().min(1).max(100),
  source: z.enum(['daily_run', 'morning_daily_bars']),
  asOfDate: z.string().regex(/^\d{8}$/),
  barCount: z.number().int().nonnegative(),
  barScope: z.enum(['prior_confirmed', 'confirmed_latest']),
});
export type ChartSymbolSummary = z.infer<typeof chartSymbolSummarySchema>;

/** `GET /api/chart/symbols` 읽기 전용 응답 스키마. */
export const chartSymbolsResponseSchema = z.strictObject({
  symbols: z.array(chartSymbolSummarySchema),
});
export type ChartSymbolsResponse = z.infer<typeof chartSymbolsResponseSchema>;
