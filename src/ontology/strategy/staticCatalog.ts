/**
 * 전략 렌즈 정적 5층 데크 · X축 눈금 · SignalBook 4계통 · P1 알파 4종 · 가드레일 15종 · 클러스터 허브 좌표 SSOT.
 * 100% 프론트엔드 읽기 전용 모듈이며 민감 식별자를 포함하지 않는다.
 */
import type { GuardrailKind, P1SignalSpec } from '../../../shared/quant/types';
import { STRATEGY_CATALOG, type StrategyRule } from '../../../shared/strategy-rules';
import type {
  OntologyDeck,
  OntologyLink,
  OntologyXAxisTick,
  StrategyClusterId,
  StrategyUnavailableBadge,
} from '../types';

export const MAX_SAVED_USER_STRATEGIES = 30;

/** 4대 미제공 역량 배지 (후속 확장 범위 안내). */
export const STRATEGY_UNAVAILABLE_BADGES: readonly StrategyUnavailableBadge[] = Object.freeze([
  {
    id: 'per-strategy-pnl',
    label: '전략별 보유·손익',
    badge: '미제공',
    reason: '현재 계좌 단위 잔고·평가손익만 집계하며 전략 귀속 손익 원장은 제공되지 않습니다.',
  },
  {
    id: 'per-strategy-risk-limit',
    label: '전략별 개별 리스크 한도',
    badge: '미제공',
    reason: '전역 effectiveLimits와 계좌 일일 손실 한도를 공통 적용하며 전략별 분리 한도는 없습니다.',
  },
  {
    id: 'cold-start-unified-api',
    label: '콜드스타트 통합 읽기 API',
    badge: '미제공',
    reason: '연구 게놈·후보 조회는 별도 저장소 초기화 부작용이 있어 전략 렌즈에서 호출하지 않습니다.',
  },
  {
    id: 'saved-strategy-genome-link',
    label: '저장전략 ↔ genomeId 역링크',
    badge: '미제공',
    reason: '저장 전략 모델에 연구 게놈 식별자 역참조 필드가 아직 연결되지 않았습니다.',
  },
]);

/** 전략 렌즈 5층 유리 데크 정의 (`L5 → L1`, 데이터 흐름 상향 축). */
export const STRATEGY_LENS_DECKS: readonly OntologyDeck[] = [
  {
    id: 'L5',
    label: 'L5 주문 · 원장 경로 (표시 전용)',
    shortLabel: 'L5 주문·원장',
    baseY: 7.2,
    accent: '#f43f5e',
    description: 'Shadow/백테스트 · DEMO 합성 · Autopilot SignalBook · strategy_contract 표시 전용 경로',
  },
  {
    id: 'L4',
    label: 'L4 리스크 가드레일 · 환경 호환',
    shortLabel: 'L4 리스크·호환',
    baseY: 3.6,
    accent: '#f59e0b',
    description: 'assertCloseOnly · assertRealtimeRule · effectiveLimits · A군 리스크 가드레일 15종',
  },
  {
    id: 'L3',
    label: 'L3 전략 6계통 (클러스터)',
    shortLabel: 'L3 전략 계통',
    baseY: 0.0,
    accent: '#a78bfa',
    description: '정적 단일 11 · 포트폴리오 5 · P1/앙상블 4 · 초보 프리셋 5 · 저장 전략(최대 30) · SignalBook 4계통',
  },
  {
    id: 'L2',
    label: 'L2 지표 · SignalSpec 필요 필드',
    shortLabel: 'L2 지표·필드',
    baseY: -3.6,
    accent: '#34d399',
    description: '추세·변동성/밴드·과매도/회귀·채널/거래량·자산간 비교/레짐 지표군',
  },
  {
    id: 'L1',
    label: 'L1 시장데이터 · 유니버스',
    shortLabel: 'L1 데이터·유니버스',
    baseY: -7.2,
    accent: '#38bdf8',
    description: '단일 code · 다종목 assets · universe.codes · SignalBook 구독 풀 · OHLCV 필드',
  },
] as const;

/** 전략 렌즈 X축 데이터 흐름 레일 눈금. */
export const STRATEGY_LENS_X_AXIS_TICKS: readonly OntologyXAxisTick[] = [
  { x: -9.0, label: 'L1 유니버스', phase: '01 입력' },
  { x: -4.5, label: 'L2 지표·필드', phase: '02 특징' },
  { x: 0.0, label: 'L3 6계통 전략', phase: '03 판단' },
  { x: 4.5, label: 'L4 가드레일·호환', phase: '04 검증' },
  { x: 9.0, label: 'L5 주문·원장(표시)', phase: '05 경로' },
] as const;

/** Autopilot SignalBook 4계통 투표 규칙 매핑 (`server/autopilot/signal-book.ts` 기준). */
export interface SignalBookFamilySpec {
  id: 'trend' | 'squeeze' | 'meanReversion' | 'breakout';
  nodeId: string;
  label: string;
  shortLabel: string;
  memberKinds: readonly StrategyRule['kind'][];
  extraSourceLabel?: string;
  requiredFields: readonly string[];
  indicators: readonly string[];
  l2Ids: readonly string[];
  summary: string;
}

export const SIGNALBOOK_FAMILIES: readonly SignalBookFamilySpec[] = [
  {
    id: 'trend',
    nodeId: 'sl-sb-trend',
    label: 'SignalBook · 추세 계통',
    shortLabel: 'SB 추세',
    memberKinds: ['ma_crossover', 'macd_momentum', 'adx_dmi_trend'],
    requiredFields: ['close', 'high', 'low'],
    indicators: ['SMA(5/20)', 'MACD(12/26/9)', 'ADX·DMI(14)'],
    l2Ids: ['sl-l2-trend-ind'],
    summary: '이동평균 교차·MACD·ADX/DMI 3종 기본 규칙 표를 합산해 -1/0/+1 추세 투표를 산출합니다.',
  },
  {
    id: 'squeeze',
    nodeId: 'sl-sb-squeeze',
    label: 'SignalBook · 변동성 수축 계통',
    shortLabel: 'SB 수축',
    memberKinds: ['bollinger_squeeze', 'ttm_squeeze', 'bollinger_percent_b'],
    requiredFields: ['close', 'high', 'low', 'volume'],
    indicators: ['Bollinger Band', 'Keltner/ATR', 'TTM 모멘텀', '%B·RSI'],
    l2Ids: ['sl-l2-vol-band', 'sl-l2-reversion-ind'],
    summary: '볼린저 스퀴즈·TTM 스퀴즈·%B 반등 3종 표를 합산해 수축 해제 시점을 투표합니다.',
  },
  {
    id: 'meanReversion',
    nodeId: 'sl-sb-mean-reversion',
    label: 'SignalBook · 눌림목·평균회귀 계통',
    shortLabel: 'SB 회귀',
    memberKinds: ['rsi2_pullback', 'low_volume_pullback', 'disparity_reversion'],
    requiredFields: ['open', 'high', 'low', 'close', 'volume'],
    indicators: ['RSI(2)', '거래량 비율', '이격도(20)'],
    l2Ids: ['sl-l2-reversion-ind', 'sl-l2-channel-vol'],
    summary: 'RSI 단기 눌림목·거래량 고갈 눌림목·이격도 복원 3종으로 과매도 반등을 투표합니다.',
  },
  {
    id: 'breakout',
    nodeId: 'sl-sb-breakout',
    label: 'SignalBook · 채널 돌파 계통',
    shortLabel: 'SB 돌파',
    memberKinds: ['donchian_breakout'],
    extraSourceLabel: '장전 20일 신고가·거래량 돌파',
    requiredFields: ['close', 'high', 'low', 'volume'],
    indicators: ['Donchian(20/10)', '20일 최고가', '20일 평균 거래량'],
    l2Ids: ['sl-l2-channel-vol'],
    summary: '돈키안 채널 돌파와 20일 신고가·거래량 돌파 신호를 합산해 상방 돌파를 투표합니다.',
  },
] as const;

export const SIGNALBOOK_RULE_TO_FAMILY: Readonly<Record<string, SignalBookFamilySpec['id']>> = {
  ma_crossover: 'trend',
  macd_momentum: 'trend',
  adx_dmi_trend: 'trend',
  bollinger_squeeze: 'squeeze',
  ttm_squeeze: 'squeeze',
  bollinger_percent_b: 'squeeze',
  rsi2_pullback: 'meanReversion',
  low_volume_pullback: 'meanReversion',
  disparity_reversion: 'meanReversion',
  donchian_breakout: 'breakout',
};

/** P1 알파 · 앙상블 4종 정적 카탈로그 명세 (`shared/quant/types.ts` `P1SignalSpec` 기준). */
export interface P1CatalogEntry {
  kind: P1SignalSpec['kind'];
  title: string;
  shortLabel: string;
  sample: P1SignalSpec;
  fields: readonly string[];
  indicators: readonly string[];
  l2Ids: readonly string[];
}

export const P1_ENSEMBLE_CATALOG: readonly P1CatalogEntry[] = [
  {
    kind: 'ts_momentum',
    title: '시계열 모멘텀 (TS-Mom)',
    shortLabel: 'TS 모멘텀',
    sample: {
      kind: 'ts_momentum',
      lookbackDays: 60,
      skipDays: 5,
      volLookback: 20,
      targetAnnualVolPct: 15,
      threshold: 0,
    },
    fields: ['close'],
    indicators: ['누적 수익률(60d, skip 5d)', '롤링 연변동성(20d)'],
    l2Ids: ['sl-l2-trend-ind', 'sl-l2-vol-band'],
  },
  {
    kind: 'zscore_reversion',
    title: 'Z-Score 평균회귀',
    shortLabel: 'Z-Score 회귀',
    sample: {
      kind: 'zscore_reversion',
      lookback: 20,
      entryZ: 2.0,
      exitZ: 0.2,
      trendMaPeriod: 60,
      stopZ: 3.5,
    },
    fields: ['close'],
    indicators: ['Z-Score(20)', 'SMA 추세선(60)'],
    l2Ids: ['sl-l2-reversion-ind', 'sl-l2-trend-ind'],
  },
  {
    kind: 'ibs_reversion',
    title: 'IBS 단기 반전',
    shortLabel: 'IBS 반전',
    sample: {
      kind: 'ibs_reversion',
      entryIbs: 0.2,
      exitIbs: 0.8,
      trendMaPeriod: 60,
      maxHoldDays: 5,
    },
    fields: ['high', 'low', 'close'],
    indicators: ['IBS = (종가-저가)/(고가-저가)', 'SMA 추세선(60)'],
    l2Ids: ['sl-l2-reversion-ind', 'sl-l2-trend-ind'],
  },
  {
    kind: 'ensemble',
    title: '가중 투표 앙상블',
    shortLabel: '앙상블',
    sample: {
      kind: 'ensemble',
      members: [
        { weight: 0.4, signal: STRATEGY_CATALOG.ma_crossover.presets.basic },
        { weight: 0.3, signal: STRATEGY_CATALOG.rsi2_pullback.presets.basic },
        { weight: 0.3, signal: STRATEGY_CATALOG.donchian_breakout.presets.basic },
      ],
      threshold: 0.5,
      regimeWeighting: {
        enabled: true,
        trendMaPeriod: 120,
        volLookback: 20,
        volThresholdAnnualPct: 22,
      },
    },
    fields: ['open', 'high', 'low', 'close', 'volume'],
    indicators: ['구성원 가중 합산 점수', '4분면 추세×변동성 레짐'],
    l2Ids: ['sl-l2-cross-asset', 'sl-l2-trend-ind', 'sl-l2-reversion-ind'],
  },
] as const;

export const GUARDRAIL_GROUPS: Readonly<Record<'stop' | 'risk' | 'market', readonly GuardrailKind[]>> = {
  stop: ['stop_pct', 'stop_atr', 'trailing_chandelier', 'time_stop', 'loss_streak_cooldown'],
  risk: ['portfolio_daily_loss', 'drawdown_throttle', 'max_concurrent', 'max_weight', 'vol_target'],
  market: ['regime_block', 'liquidity_cap', 'gap_block', 'limit_proximity_block', 'max_trades_per_day'],
};

export const CLUSTER_HUB_COORDS: Readonly<Record<StrategyClusterId, { x: number; z: number; hubId: string }>> = {
  single: { x: -8.4, z: 1.8, hubId: 'sl-cluster-single' },
  portfolio: { x: -5.0, z: -2.0, hubId: 'sl-cluster-portfolio' },
  p1: { x: -1.6, z: 2.0, hubId: 'sl-cluster-p1' },
  preset: { x: 1.8, z: -2.0, hubId: 'sl-cluster-preset' },
  user: { x: 5.2, z: 2.0, hubId: 'sl-cluster-user' },
  signalbook: { x: 8.6, z: -1.8, hubId: 'sl-cluster-signalbook' },
};

/** 전략 렌즈 기본 척추 링크 22개(클러스터 허브 단위, 정적 캐시 공유). */
export const STRATEGY_BACKBONE_LINKS: readonly OntologyLink[] = Object.freeze([
  // L1 → L2 (6 backbone)
  { id: 'sl-bb-1', source: 'sl-l1-single-code', target: 'sl-l2-trend-ind', relation: '데이터 공급', isBackbone: true, summary: '단일 종목 시세를 추세·모멘텀 지표에 공급' },
  { id: 'sl-bb-2', source: 'sl-l1-ohlcv-close', target: 'sl-l2-reversion-ind', relation: '데이터 공급', isBackbone: true, summary: '종가 시계열을 과매도·회귀 지표에 공급' },
  { id: 'sl-bb-3', source: 'sl-l1-ohlcv-full', target: 'sl-l2-vol-band', relation: '데이터 공급', isBackbone: true, summary: '시고저·거래량으로 변동성·밴드·스퀴즈 산출' },
  { id: 'sl-bb-4', source: 'sl-l1-signalbook-pool', target: 'sl-l2-channel-vol', relation: '데이터 공급', isBackbone: true, summary: 'SignalBook 감시 풀을 채널·거래량 지표에 공급' },
  { id: 'sl-bb-5', source: 'sl-l1-portfolio-assets', target: 'sl-l2-cross-asset', relation: '데이터 공급', isBackbone: true, summary: '다종목 바스켓으로 자산간 모멘텀·레짐 산출' },
  { id: 'sl-bb-6', source: 'sl-l1-universe-codes', target: 'sl-l2-cross-asset', relation: '데이터 공급', isBackbone: true, summary: '연구 유니버스 코퍼스로 P1·앙상블 지표 산출' },

  // L2 → L3 클러스터 허브 (6 backbone)
  { id: 'sl-bb-7', source: 'sl-l2-trend-ind', target: 'sl-cluster-single', relation: '지표 산출', isBackbone: true, summary: '추세·변동성·회귀 지표를 단일 규칙 11종에 연결' },
  { id: 'sl-bb-8', source: 'sl-l2-cross-asset', target: 'sl-cluster-portfolio', relation: '지표 산출', isBackbone: true, summary: '자산간 모멘텀·레짐 지표를 포트폴리오 5종에 연결' },
  { id: 'sl-bb-9', source: 'sl-l2-reversion-ind', target: 'sl-cluster-p1', relation: '지표 산출', isBackbone: true, summary: '통계 회귀·레짐 지표를 P1·앙상블 4종에 연결' },
  { id: 'sl-bb-10', source: 'sl-l2-trend-ind', target: 'sl-cluster-preset', relation: '지표 산출', isBackbone: true, summary: '입문 종가 지표를 초보 프리셋 5종에 연결' },
  { id: 'sl-bb-11', source: 'sl-l2-reversion-ind', target: 'sl-cluster-user', relation: '지표 산출', isBackbone: true, summary: '저장 사용자 전략 규칙별 필요 지표 연결' },
  { id: 'sl-bb-12', source: 'sl-l2-channel-vol', target: 'sl-cluster-signalbook', relation: '지표 산출', isBackbone: true, summary: '4계통 비상관 투표 지표를 SignalBook에 연결' },

  // L3 클러스터 허브 → L4 (6 backbone)
  { id: 'sl-bb-13', source: 'sl-cluster-single', target: 'sl-l4-compat-demo', relation: '환경·한도 검증', isBackbone: true, summary: '단일 규칙의 DEMO 종가 호환 검증' },
  { id: 'sl-bb-14', source: 'sl-cluster-portfolio', target: 'sl-l4-guardrails-risk', relation: '환경·한도 검증', isBackbone: true, summary: '포트폴리오 배분의 노출·레짐 가드레일 검증' },
  { id: 'sl-bb-15', source: 'sl-cluster-p1', target: 'sl-l4-guardrails-stop', relation: '환경·한도 검증', isBackbone: true, summary: 'P1·앙상블의 A군 리스크 가드레일 15종 검증' },
  { id: 'sl-bb-16', source: 'sl-cluster-preset', target: 'sl-l4-compat-realtime', relation: '환경·한도 검증', isBackbone: true, summary: '초보 프리셋의 실시간·확정일봉 호환 검증' },
  { id: 'sl-bb-17', source: 'sl-cluster-user', target: 'sl-l4-effective-limits', relation: '환경·한도 검증', isBackbone: true, summary: '저장 전략의 전역 effectiveLimits 한도 검증' },
  { id: 'sl-bb-18', source: 'sl-cluster-signalbook', target: 'sl-l4-effective-limits', relation: '환경·한도 검증', isBackbone: true, summary: 'SignalBook 투표의 한도·손실래치·원장 상한 검증' },

  // L4 → L5 (4 backbone)
  { id: 'sl-bb-19', source: 'sl-l4-guardrails-risk', target: 'sl-l5-shadow-backtest', relation: '실행 경로(표시)', isBackbone: true, summary: '백테스트·Shadow 무주문 관측 경로(표시 전용)' },
  { id: 'sl-bb-20', source: 'sl-l4-compat-demo', target: 'sl-l5-demo-sim', relation: '실행 경로(표시)', isBackbone: true, summary: 'DEMO 모의 체결 경로(표시 전용)' },
  { id: 'sl-bb-21', source: 'sl-l4-effective-limits', target: 'sl-l5-signalbook-autopilot', relation: '실행 경로(표시)', isBackbone: true, summary: 'Autopilot SignalBook 실행 경로(표시 전용)' },
  { id: 'sl-bb-22', source: 'sl-l4-compat-realtime', target: 'sl-l5-strategy-contract', relation: '실행 경로(표시)', isBackbone: true, summary: 'strategy_contract 전용 원장 경로(표시 전용)' },
]);
