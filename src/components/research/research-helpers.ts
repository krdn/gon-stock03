/**
 * 전략 스튜디오 v2 순수 프런트엔드 헬퍼·포맷터·계통수·Diff·블록 부트스트랩 분포 유틸리티.
 * - Node 전용 API(`node:crypto` 등) 없이 브라우저와 단위 테스트 양쪽에서 결정론적으로 실행된다.
 */
import type { RawExecutionDiagnosticCode } from '../../../shared/quant/corporate-actions';
import type {
  AdaptiveGuardrailRule,
  FailureClusterId,
  GuardrailKind,
  PromotionRejectionCode,
  PromotionStage,
  SignalSpec,
  SizingSpec,
  StrategyFamily,
  StrategyGenomeV1,
} from '../../../shared/quant/types';
import type {
  ArenaSessionState,
  ArenaSpeedMode,
  ResearchBudgetPreset,
  ResearchDatasetSummary,
  ResearchGenomeRecord,
  ResearchRunMode,
  ResearchRunState,
  ResearchTrialRecord,
} from './research-api';

/** 전략 스튜디오 v2 8개 탭 식별자. */
export type StudioTabId =
  | 'overview'
  | 'evolution'
  | 'genomes'
  | 'guardrails'
  | 'validation'
  | 'arena'
  | 'ai-alpha'
  | 'operations';

/** 8개 탭 메타데이터 목록. */
export interface StudioTabMeta {
  id: StudioTabId;
  label: string;
  shortLabel: string;
  description: string;
}

/** 전략 스튜디오 v2 8개 탭 정의. */
export const STUDIO_TABS: readonly StudioTabMeta[] = [
  {
    id: 'overview',
    label: '개요',
    shortLabel: '개요',
    description: '4평면 상태·표본 진단·누적 시행·RSI 성적표 및 운영 전략 연동',
  },
  {
    id: 'evolution',
    label: '진화 랩',
    shortLabel: '진화 랩',
    description: '원클릭 진화 라운드·파레토 프런티어·계통수 분기·bwrap RSI 등반 이력',
  },
  {
    id: 'genomes',
    label: '게놈 빌더',
    shortLabel: '게놈 빌더',
    description: '20종 신호·5종 사이징·무제한↔15종 적응형 가드레일 편집 및 Diff 비교',
  },
  {
    id: 'guardrails',
    label: '가드레일 Ablation',
    shortLabel: '가드레일',
    description: 'U(무제한) vs H(수동) vs E(자율) 3팔 비교·95% CI·LOO 기여도 검증',
  },
  {
    id: 'validation',
    label: '검증 랩',
    shortLabel: '검증 랩',
    description: 'Purged WFO·CPCV(진단 전용)·PSR/DSR 민감도·블록 부트스트랩·비용 스트레스',
  },
  {
    id: 'arena',
    label: '아레나·승격',
    shortLabel: '아레나·승격',
    description: 'DEMO Shadow Arena 토너먼트·PromotionGuard 체크리스트·Plane L 영구 잠금',
  },
  {
    id: 'ai-alpha',
    label: 'AI Alpha Lab',
    shortLabel: 'AI Alpha',
    description: '읽기 전용 AI 알파 아티팩트·3중 진실 게이트·동일 테이프 정면 스코어카드·최신 스코어',
  },
  {
    id: 'operations',
    label: '운영 전략',
    shortLabel: '운영 전략',
    description: 'DEMO 합성 봉 및 KIS 모의 저장 전략 관리·편집·봉 재생',
  },
] as const;

const VALID_TAB_SET = new Set<string>(STUDIO_TABS.map(t => t.id));

/** URL 쿼리에서 유효한 탭 ID를 해석한다(미지정·비정상 값은 `overview`로 안전 복구). */
export function parseStudioTabFromSearch(search: string | URLSearchParams): StudioTabId {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search;
  const raw = params.get('tab');
  if (raw && VALID_TAB_SET.has(raw)) {
    return raw as StudioTabId;
  }
  return 'overview';
}

/**
 * URL 쿼리 파라미터를 기존 파라미터(`environment` 등) 유실 없이 갱신한다.
 * - `environment` 파라미터가 존재하면 기존 회귀 테스트(`/environment=demo$/`) 호환을 위해 항상 마지막 순서로 배치한다.
 */
export function buildStudioSearchParams(
  current: URLSearchParams,
  updates: { tab?: StudioTabId | null; environment?: 'demo' | 'kis-paper'; run?: string | null },
): URLSearchParams {
  const next = new URLSearchParams();
  const envValue = updates.environment ?? current.get('environment');
  const tabValue = updates.tab === undefined ? current.get('tab') : updates.tab;
  const runValue = updates.run === undefined ? current.get('run') : updates.run;

  // 기타 비표준 파라미터 보존
  for (const [key, value] of current.entries()) {
    if (key === 'tab' || key === 'environment' || key === 'run') continue;
    next.append(key, value);
  }
  if (tabValue && VALID_TAB_SET.has(tabValue)) {
    next.set('tab', tabValue);
  }
  if (runValue) {
    next.set('run', runValue);
  }
  if (envValue) {
    next.set('environment', envValue);
  }
  return next;
}

/** 전략 패밀리 한국어 라벨. */
export const FAMILY_LABELS: Readonly<Record<StrategyFamily, string>> = {
  single_rule: '단일 규칙 (11종)',
  p1_alpha: 'P1 알파 (3종)',
  ensemble: '앙상블',
  portfolio_allocation: '다종목 자산배분 (5종)',
};

/** 승격 단계 한국어 라벨. */
export const STAGE_LABELS: Readonly<Record<PromotionStage, string>> = {
  research: 'Research (Plane R)',
  arena: 'DEMO Arena (Plane A)',
  candidate: 'Candidate (승격 심사)',
  paper_probation: 'KIS Paper Probation (Plane P)',
};

/** 연구 라운드 상태 한국어 라벨. */
export const RUN_STATE_LABELS: Readonly<Record<ResearchRunState, string>> = {
  queued: '대기 중',
  running: '실행 중',
  paused: '일시정지',
  completed: '완료',
  cancelled: '중단됨 (부분 보존)',
  failed: '실패',
};

/** 연구 모드 한국어 라벨. */
export const RUN_MODE_LABELS: Readonly<Record<ResearchRunMode, string>> = {
  evolution: '자율 진화 (Evolution)',
  guardrail_induction: '실패 기반 가드레일 유도',
  ablation: '3팔 Ablation 집중',
};

/** 예산 프리셋 한국어 라벨. */
export const BUDGET_LABELS: Readonly<Record<ResearchBudgetPreset, string>> = {
  quick: '빠름 (Quick · 4회)',
  standard: '표준 (Standard · 8회)',
  deep: '심층 (Deep · 14회)',
};

/** Arena 배속 모드 라벨. */
export const ARENA_SPEED_LABELS: Readonly<Record<ArenaSpeedMode, string>> = {
  realtime: '실시간 보폭 (25봉/스텝)',
  accelerated: '가속 재생 (200봉/스텝)',
  batch: '일괄 완주 (Batch)',
};

/** Arena 세션 상태 라벨. */
export const ARENA_STATE_LABELS: Readonly<Record<ArenaSessionState, string>> = {
  ready: '준비됨',
  running: '진행 중',
  paused: '일시정지',
  completed: '완주',
  halted: '긴급정지 중단',
  cancelled: '취소됨',
};

/** 실패 부검 군집 6종 한국어 설명. */
export const FAILURE_CLUSTER_META: Readonly<
  Record<FailureClusterId, { label: string; description: string }>
> = {
  TAIL: { label: 'TAIL · 꼬리 손실', description: '일간 급락(CVaR95/최악 손실일) 집중 감지' },
  DD_CLUST: { label: 'DD_CLUST · 낙폭 군집', description: '장기 회복 지연·연속 낙폭 구간 감지' },
  RUIN: { label: 'RUIN · 자본 훼손', description: '계좌 파산 경계 근접·심각한 자본 손실 위험' },
  OVERTRADE: { label: 'OVERTRADE · 과매매', description: '과도한 회전율 및 연속 손실 진입 반복' },
  FRICTION: { label: 'FRICTION · 마찰 잠식', description: '수수료·거래세·충격비용이 총이익을 과도하게 잠식' },
  GAP: { label: 'GAP · 시가 갭 손실', description: '전일 대비 급격한 시가 갭 직후 손실 거래 발생' },
};

/** PromotionGuard 거부 사유 코드 한국어 설명. */
export const PROMOTION_REASON_LABELS: Readonly<Record<PromotionRejectionCode, string>> = {
  SYNTHETIC_NOT_PROMOTABLE: '합성 벤치마크 데이터셋은 연구·RSI 실증 전용이며 승격 불가',
  RAW_NOT_PROMOTABLE: '원주가(미수정) 일봉은 권리락·액면분할 왜곡으로 승격 불가',
  DEMO_FIXTURE_NOT_PROMOTABLE: 'DEMO 합성 픽스처는 승격 불가',
  UNSUPPORTED_DATASET_KIND: '허용되지 않은 데이터셋 등급',
  INVALID_SPLIT_COUNTS: '학습/홀드아웃 분할 거래일 합계 불일치',
  INVALID_THRESHOLD: '활동성 하한 임계값 오류',
  INVALID_METRIC_RANGE: '성과 지표 범위 오류(비유한·범위 이탈)',
  INVALID_TRIAL_COUNTS: '시행 횟수(N_budget ≤ N_cumulative) 정합성 오류',
  INSUFFICIENT_DATA: '관측 일봉 표본이 연구 최소 기준(252거래일) 미만',
  INSUFFICIENT_FOR_PROMOTION: '승격 최소 표본(756거래일 · Train 630 · Holdout 126) 미달',
  MISSING_RAW_EXECUTION_BASIS: '실행일 원가격·KRX 호가/가격제한/세금 대조 증거 부재',
  HALTED_BLOCKED: '전역 긴급정지(Fail-Closed) 활성 상태로 승격 차단',
  LOW_DSR_CUMULATIVE: '누적 시행 반영 DSR(N_cumulative) 기준 미달',
  LOW_OOS_POSITIVE_FOLD_RATIO: 'Walk-Forward OOS 양수 폴드 비율 미달',
  MIN_ROUND_TRIPS: '독립 왕복 거래 횟수 최소 하한(10회) 미달',
  MIN_TRADE_DAYS: '서로 다른 거래일 수 최소 하한(10일) 미달',
  MIN_EXPOSURE: '시간가중 자본노출 비중 최소 하한(5%) 미달',
  FAILED_2X_COST_STRESS: '×2 마찰 비용 스트레스 테스트 탈락',
  HARD_GATES_FAILED: 'C군 안전 Hard Gate 미통과',
};

/** 실행일 원가격·기업행위 원장·브로커 체결 대조 구조화 진단 사유 한국어 라벨. */
export const RAW_EXECUTION_DIAGNOSTIC_LABELS: Readonly<
  Record<RawExecutionDiagnosticCode, string>
> = {
  LEDGER_MISSING: '독립 기업행위(corporate_action_factors) 원장 미구축 또는 거부 상태',
  LEDGER_UNVERIFIED: "기업행위 원장 버전 미검증('draft' 등 교차검증 미통과 차단)",
  LEDGER_INTEGRITY_ERROR: '기업행위 원장 물리 격리·이벤트 체인·해시(events_sha256) 무결성 위반',
  COVERAGE_INCOMPLETE: '기업행위 원장 종목·기간([tradeDate, asOf]) 커버리지 불완전',
  FACTOR_MISMATCH: '원주가×독립 조정계수 대 수정주가 정합성(0.1%) 불일치',
  EX_DATE_BASE_UNRESOLVED: '권리락·분할 기준일(ex_date) 가격제한 기준가 유도 불가',
  UNIT_MIXED: '비단위 조정계수(ratioNum !== ratioDen) 구간 수량·가격 단위 혼용 차단',
  PRICE_BOUNDS_OR_TICK_VIOLATION: '원주가 시가·실체결가의 KRX 호가단위·일중 고저·±30% 가격제한 위반',
  RAW_BAR_MISSING: '실행일 또는 전일 원주가(observed_daily_raw) 일봉 원천 부재',
  BROKER_EXECUTION_MISSING: '검증된 브로커 실체결(주문·체결번호·실체결가·일시·매도세) 원천 부재',
  VERIFIED_OK: '독립 기업행위 원장·원주가·브로커 실체결 3중 대조 검증 통과',
};

/** 구조화 진단 사유 코드를 안전한 한국어 라벨로 변환한다. */
export function formatRawExecutionDiagnosticLabel(
  code: string | null | undefined,
): string {
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(RAW_EXECUTION_DIAGNOSTIC_LABELS, code)) {
    return RAW_EXECUTION_DIAGNOSTIC_LABELS[code as RawExecutionDiagnosticCode];
  }
  return '원주가 실행 대조 상태 미확인';
}

/** 20종 신호 라벨. */
export const SIGNAL_KIND_LABELS: Readonly<Record<SignalSpec['kind'], string>> = {
  ma_crossover: '이동평균 교차 (MA Crossover)',
  donchian_breakout: '돈치안 채널 돌파 (Donchian)',
  volatility_breakout: '변동성 돌파 (Volatility Breakout)',
  rsi2_pullback: 'RSI(2) 눌림목 평균회귀',
  macd_momentum: 'MACD 모멘텀',
  adx_dmi_trend: 'ADX/DMI 추세 추종',
  bollinger_squeeze: '볼린저 밴드 스퀴즈',
  ttm_squeeze: 'TTM 스퀴즈',
  bollinger_percent_b: '볼린저 %B + RSI',
  low_volume_pullback: '저거래량 눌림목',
  disparity_reversion: '이격도 평균회귀',
  ts_momentum: 'P1 시계열 모멘텀 (TS Momentum)',
  zscore_reversion: 'P1 Z-Score 평균회귀',
  ibs_reversion: 'P1 IBS 단기 회귀',
  ensemble: '다중 알파 앙상블 (Ensemble)',
  dual_momentum: 'ETF 듀얼 모멘텀 (다종목)',
  faber_gtaa: '파버 GTAA (다종목)',
  krx_sector_rs: 'KRX 섹터 상대강도 (다종목)',
  clenow_momentum: '클레노우 회귀 모멘텀 (다종목)',
  price_regime: '가격 레짐 자산배분 (다종목)',
};

/** 패밀리별 허용 신호 목록. */
export const SIGNALS_BY_FAMILY: Readonly<Record<StrategyFamily, readonly SignalSpec['kind'][]>> = {
  single_rule: [
    'ma_crossover',
    'donchian_breakout',
    'volatility_breakout',
    'rsi2_pullback',
    'macd_momentum',
    'adx_dmi_trend',
    'bollinger_squeeze',
    'ttm_squeeze',
    'bollinger_percent_b',
    'low_volume_pullback',
    'disparity_reversion',
  ],
  p1_alpha: ['ts_momentum', 'zscore_reversion', 'ibs_reversion'],
  ensemble: ['ensemble'],
  portfolio_allocation: [
    'dual_momentum',
    'faber_gtaa',
    'krx_sector_rs',
    'clenow_momentum',
    'price_regime',
  ],
};

/** 5종 포지션 사이징 라벨. */
export const SIZING_KIND_LABELS: Readonly<Record<SizingSpec['kind'], string>> = {
  all_in: '전액 투입 (All-In)',
  fixed_fraction: '고정 비중 (Fixed Fraction)',
  vol_target: '변동성 타깃 (Vol Target)',
  atr_risk: 'ATR 위험예산 (ATR Risk)',
  fractional_kelly: '축소 켈리 (Fractional Kelly)',
};

/** 15종 적응형 가드레일 메타데이터(라벨·기본 파라미터·파라미터 스키마). */
export interface GuardrailParamField {
  key: string;
  label: string;
  type: 'number' | 'boolean';
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
}

export interface GuardrailMeta {
  kind: GuardrailKind;
  label: string;
  clusterHint: FailureClusterId;
  defaultParams: Record<string, number | boolean>;
  fields: GuardrailParamField[];
}

/** 15종 적응형 가드레일 카탈로그(`shared/quant/genome.ts` 검증 범위와 100% 일치). */
export const GUARDRAIL_CATALOG: readonly GuardrailMeta[] = [
  {
    kind: 'stop_pct',
    label: '고정 비율 손절 (stop_pct)',
    clusterHint: 'TAIL',
    defaultParams: { pct: 7 },
    fields: [{ key: 'pct', label: '손절 비율 (%)', type: 'number', min: 0.5, max: 35, step: 0.5 }],
  },
  {
    kind: 'stop_atr',
    label: 'ATR 배수 손절 (stop_atr)',
    clusterHint: 'TAIL',
    defaultParams: { atrPeriod: 14, atrMult: 2.5 },
    fields: [
      { key: 'atrPeriod', label: 'ATR 기간 (봉)', type: 'number', min: 5, max: 60, step: 1, integer: true },
      { key: 'atrMult', label: 'ATR 배수', type: 'number', min: 0.5, max: 8, step: 0.1 },
    ],
  },
  {
    kind: 'trailing_chandelier',
    label: '샹들리에 추적 손절 (trailing_chandelier)',
    clusterHint: 'DD_CLUST',
    defaultParams: { atrPeriod: 14, atrMultiplier: 2.8 },
    fields: [
      { key: 'atrPeriod', label: 'ATR 기간 (봉)', type: 'number', min: 5, max: 60, step: 1, integer: true },
      { key: 'atrMultiplier', label: 'ATR 배수', type: 'number', min: 1, max: 8, step: 0.1 },
    ],
  },
  {
    kind: 'time_stop',
    label: '최대 보유일 청산 (time_stop)',
    clusterHint: 'OVERTRADE',
    defaultParams: { maxBars: 15 },
    fields: [{ key: 'maxBars', label: '최대 보유 봉 수', type: 'number', min: 1, max: 252, step: 1, integer: true }],
  },
  {
    kind: 'portfolio_daily_loss',
    label: '일간 포트폴리오 손실 제한 (portfolio_daily_loss)',
    clusterHint: 'RUIN',
    defaultParams: { maxDailyLossPct: 3, flattenOnTrigger: false },
    fields: [
      { key: 'maxDailyLossPct', label: '일간 최대 손실 (%)', type: 'number', min: 0.5, max: 25, step: 0.5 },
      { key: 'flattenOnTrigger', label: '발동 시 전량 청산', type: 'boolean' },
    ],
  },
  {
    kind: 'drawdown_throttle',
    label: '낙폭 연동 비중 축소 (drawdown_throttle)',
    clusterHint: 'DD_CLUST',
    defaultParams: { ddThresholdPct: 10, scaleFactor: 0.5 },
    fields: [
      { key: 'ddThresholdPct', label: '발동 낙폭 (%)', type: 'number', min: 2, max: 50, step: 0.5 },
      { key: 'scaleFactor', label: '축소 배율 (0.1~0.95)', type: 'number', min: 0.1, max: 0.95, step: 0.05 },
    ],
  },
  {
    kind: 'max_concurrent',
    label: '동시 보유 종목 상한 (max_concurrent)',
    clusterHint: 'RUIN',
    defaultParams: { maxPositions: 4 },
    fields: [{ key: 'maxPositions', label: '최대 동시 종목 수', type: 'number', min: 1, max: 20, step: 1, integer: true }],
  },
  {
    kind: 'max_weight',
    label: '단일 종목 비중 상한 (max_weight)',
    clusterHint: 'RUIN',
    defaultParams: { maxWeightPct: 50 },
    fields: [{ key: 'maxWeightPct', label: '최대 비중 (%)', type: 'number', min: 5, max: 100, step: 5 }],
  },
  {
    kind: 'vol_target',
    label: '변동성 타깃 가드 (vol_target)',
    clusterHint: 'TAIL',
    defaultParams: { volLookback: 20, targetAnnualVolPct: 18, maxScale: 1 },
    fields: [
      { key: 'volLookback', label: '변동성 관측 (봉)', type: 'number', min: 5, max: 60, step: 1, integer: true },
      { key: 'targetAnnualVolPct', label: '목표 연변동성 (%)', type: 'number', min: 5, max: 60, step: 1 },
      { key: 'maxScale', label: '최대 스케일 (0.1~1.5)', type: 'number', min: 0.1, max: 1.5, step: 0.1 },
    ],
  },
  {
    kind: 'regime_block',
    label: '약세·고변동 레짐 차단 (regime_block)',
    clusterHint: 'DD_CLUST',
    defaultParams: { trendMaPeriod: 60, volLookback: 20, maxAnnualVolPct: 32 },
    fields: [
      { key: 'trendMaPeriod', label: '추세 SMA (봉)', type: 'number', min: 20, max: 250, step: 5, integer: true },
      { key: 'volLookback', label: '변동성 관측 (봉)', type: 'number', min: 10, max: 60, step: 1, integer: true },
      { key: 'maxAnnualVolPct', label: '허용 연변동성 (%)', type: 'number', min: 10, max: 100, step: 2 },
    ],
  },
  {
    kind: 'liquidity_cap',
    label: '유동성 참여율 상한 (liquidity_cap)',
    clusterHint: 'FRICTION',
    defaultParams: { advLookback: 20, maxParticipationPct: 2 },
    fields: [
      { key: 'advLookback', label: 'ADV 관측 (봉)', type: 'number', min: 5, max: 60, step: 1, integer: true },
      { key: 'maxParticipationPct', label: '최대 ADV 참여율 (%)', type: 'number', min: 0.1, max: 25, step: 0.5 },
    ],
  },
  {
    kind: 'gap_block',
    label: '시가 갭 진입 차단 (gap_block)',
    clusterHint: 'GAP',
    defaultParams: { maxGapPct: 3 },
    fields: [{ key: 'maxGapPct', label: '허용 시가 갭 (%)', type: 'number', min: 1, max: 25, step: 0.5 }],
  },
  {
    kind: 'limit_proximity_block',
    label: '상·하한가 근접 차단 (limit_proximity_block)',
    clusterHint: 'GAP',
    defaultParams: { bufferPct: 6 },
    fields: [{ key: 'bufferPct', label: '가격제한 버퍼 (%)', type: 'number', min: 1, max: 20, step: 0.5 }],
  },
  {
    kind: 'loss_streak_cooldown',
    label: '연속 손실 쿨다운 (loss_streak_cooldown)',
    clusterHint: 'OVERTRADE',
    defaultParams: { maxConsecutiveLosses: 2, cooldownBars: 5 },
    fields: [
      { key: 'maxConsecutiveLosses', label: '연속 손실 횟수', type: 'number', min: 1, max: 10, step: 1, integer: true },
      { key: 'cooldownBars', label: '휴식 봉 수', type: 'number', min: 1, max: 60, step: 1, integer: true },
    ],
  },
  {
    kind: 'max_trades_per_day',
    label: '일간 최대 매매 횟수 (max_trades_per_day)',
    clusterHint: 'OVERTRADE',
    defaultParams: { maxTrades: 2 },
    fields: [{ key: 'maxTrades', label: '일간 최대 매매 수', type: 'number', min: 1, max: 20, step: 1, integer: true }],
  },
] as const;

/** 가드레일 ID로 메타데이터를 찾는다. */
export function getGuardrailMeta(kind: GuardrailKind): GuardrailMeta {
  return GUARDRAIL_CATALOG.find(g => g.kind === kind) ?? GUARDRAIL_CATALOG[0];
}

/** 신호 종류별 유효한 기본 SignalSpec을 생성한다. */
export function buildDefaultSignal(kind: SignalSpec['kind'], codes: string[]): SignalSpec {
  const safeCodes = codes.length >= 2 ? codes.slice(0, 4) : ['900001', '900002', '900003'];
  switch (kind) {
    case 'ma_crossover':
      return { kind: 'ma_crossover', maType: 'ema', fast: 10, slow: 40, regimePeriod: null, minRelativeVolume: 0 };
    case 'donchian_breakout':
      return { kind: 'donchian_breakout', entryLookback: 20, exitLookback: 10, volumeMultiplier: 1 };
    case 'volatility_breakout':
      return { kind: 'volatility_breakout', k: 0.5, useAdaptiveNoise: false, noiseLookback: 20, trendMaPeriod: 20, holdDays: 1 };
    case 'rsi2_pullback':
      return { kind: 'rsi2_pullback', rsiPeriod: 2, oversoldThreshold: 15, longTrendMa: 100, exitShortMa: 5, maxHoldingDays: 10 };
    case 'macd_momentum':
      return { kind: 'macd_momentum', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, requireZeroLineAbove: false };
    case 'adx_dmi_trend':
      return { kind: 'adx_dmi_trend', diPeriod: 14, adxThreshold: 25 };
    case 'bollinger_squeeze':
      return { kind: 'bollinger_squeeze', period: 20, stdDevMultiplier: 2, squeezeLookback: 60, squeezePercentile: 20 };
    case 'ttm_squeeze':
      return { kind: 'ttm_squeeze', period: 20, bbMult: 2, kcMult: 1.5 };
    case 'bollinger_percent_b':
      return { kind: 'bollinger_percent_b', bbPeriod: 20, bbStdDev: 2, rsiPeriod: 14, rsiOversold: 30, exitPercentB: 0.8 };
    case 'low_volume_pullback':
      return { kind: 'low_volume_pullback', pullbackDays: 3, maxVolumeRatio: 0.7, trendFastMa: 20, trendSlowMa: 60 };
    case 'disparity_reversion':
      return { kind: 'disparity_reversion', maPeriod: 20, buyDisparity: 94, sellDisparity: 102, stopLossPct: 5 };
    case 'ts_momentum':
      return { kind: 'ts_momentum', lookbackDays: 60, skipDays: 5, volLookback: 20, targetAnnualVolPct: 18, threshold: 0 };
    case 'zscore_reversion':
      return { kind: 'zscore_reversion', lookback: 20, entryZ: 1.5, exitZ: 0.2, trendMaPeriod: 80, stopZ: 3.5 };
    case 'ibs_reversion':
      return { kind: 'ibs_reversion', entryIbs: 0.2, exitIbs: 0.8, trendMaPeriod: 80, maxHoldDays: 8 };
    case 'ensemble':
      return {
        kind: 'ensemble',
        threshold: 0.35,
        members: [
          { id: 'donchian', weight: 0.5, signal: { kind: 'donchian_breakout', entryLookback: 20, exitLookback: 10, volumeMultiplier: 1 } },
          { id: 'ts_mom', weight: 0.5, signal: { kind: 'ts_momentum', lookbackDays: 60, skipDays: 5, volLookback: 20, targetAnnualVolPct: 18, threshold: 0 } },
        ],
      };
    case 'dual_momentum':
      return { kind: 'dual_momentum', assets: safeCodes, safeAsset: null, rebalanceDays: 20, lookbackDays: 60 };
    case 'faber_gtaa':
      return { kind: 'faber_gtaa', assets: safeCodes, safeAsset: null, rebalanceDays: 20, smaPeriod: 120 };
    case 'krx_sector_rs':
      return { kind: 'krx_sector_rs', assets: safeCodes, safeAsset: null, rebalanceDays: 20, rsLookbackDays: 60, topK: 2, maxWeightPct: 60 };
    case 'clenow_momentum':
      return {
        kind: 'clenow_momentum',
        assets: safeCodes,
        safeAsset: null,
        rebalanceDays: 20,
        regressionDays: 90,
        atrPeriod: 20,
        regimeSmaPeriod: 120,
        topK: 2,
        riskPerAssetBps: 20,
      };
    case 'price_regime':
      return {
        kind: 'price_regime',
        assets: safeCodes,
        safeAsset: null,
        rebalanceDays: 20,
        trendSmaPeriod: 120,
        volLookback: 20,
        maxAnnualVolPct: 25,
        cautionExposurePct: 50,
      };
  }
}

/** 사이징 종류별 유효한 기본 SizingSpec을 생성한다. */
export function buildDefaultSizing(kind: SizingSpec['kind']): SizingSpec {
  switch (kind) {
    case 'all_in':
      return { kind: 'all_in' };
    case 'fixed_fraction':
      return { kind: 'fixed_fraction', fraction: 0.7 };
    case 'vol_target':
      return { kind: 'vol_target', volLookback: 20, targetAnnualVolPct: 18, maxAllocationPct: 90 };
    case 'atr_risk':
      return { kind: 'atr_risk', atrPeriod: 14, riskPerTradeBps: 100, atrStopMultiple: 2.5, maxAllocationPct: 90 };
    case 'fractional_kelly':
      return { kind: 'fractional_kelly', lambda: 0.25, lookbackTrades: 30, minFraction: 0.1, maxFraction: 0.6 };
  }
}

const LEGACY_SINGLE_SET = new Set<string>(SIGNALS_BY_FAMILY.single_rule);
const LEGACY_PORTFOLIO_SET = new Set<string>(SIGNALS_BY_FAMILY.portfolio_allocation);

/**
 * 브라우저 안전 레거시 실행기 호환성 판정(`shared/quant/genome.ts`의 `toLegacyProjection` 규칙과 동일).
 */
export function checkGenomeLegacyCompatibility(genome: StrategyGenomeV1): {
  compatible: boolean;
  label: 'legacy_compatible' | 'research_only';
  details: string[];
} {
  const details: string[] = [];
  if (LEGACY_PORTFOLIO_SET.has(genome.signal.kind)) {
    const sig = genome.signal as Extract<SignalSpec, { assets: string[] }>;
    if (genome.sizing.kind !== 'all_in') {
      details.push(`다종목 레거시는 ${genome.sizing.kind} 사이징 미지원`);
    } else if (genome.sizing.maxAllocationPct !== undefined && genome.sizing.maxAllocationPct < 100) {
      details.push(`maxAllocationPct(${genome.sizing.maxAllocationPct}%) < 100 미지원`);
    }
    if (!genome.risk.unconstrained && genome.risk.rules.length > 0) {
      details.push('다종목 레거시는 추가 가드레일 미지원');
    }
    if (genome.execution.timing !== 'next_open') {
      details.push(`실행 타이밍 '${genome.execution.timing}' 미지원`);
    }
    if (
      genome.universe.codes.length !== sig.assets.length ||
      genome.universe.codes.some((c, i) => c !== sig.assets[i])
    ) {
      details.push('유니버스 코드와 자산 목록 불일치');
    }
    return {
      compatible: details.length === 0,
      label: details.length === 0 ? 'legacy_compatible' : 'research_only',
      details,
    };
  }

  if (!LEGACY_SINGLE_SET.has(genome.signal.kind)) {
    details.push(`신규 연구 전용 신호(${genome.signal.kind})`);
  }
  if (genome.universe.codes.length !== 1) {
    details.push(`다중 종목(${genome.universe.codes.length}종목)은 연구 전용`);
  }
  if (genome.universe.safeAsset) {
    details.push('단일 레거시는 대피 자산(safeAsset) 미지원');
  }
  const expectedTiming = genome.signal.kind === 'volatility_breakout' ? 'intraday_breakout' : 'next_open';
  if (genome.execution.timing !== expectedTiming) {
    details.push(`실행 타이밍 '${genome.execution.timing}' 불일치`);
  }
  if (genome.sizing.kind === 'all_in') {
    if (genome.sizing.maxAllocationPct !== undefined && genome.sizing.maxAllocationPct < 100) {
      details.push(`all_in maxAllocationPct(${genome.sizing.maxAllocationPct}%) < 100`);
    }
  } else if (genome.sizing.kind !== 'vol_target') {
    details.push(`사이징 '${genome.sizing.kind}'은 레거시 오버레이 표현 불가`);
  }
  if (!genome.risk.unconstrained && genome.risk.rules.length > 0) {
    const onlyChandelier =
      genome.risk.rules.length === 1 && genome.risk.rules[0].kind === 'trailing_chandelier';
    if (!onlyChandelier) {
      details.push(`적응형 가드레일(${genome.risk.rules.map(r => r.kind).join(', ')})은 연구 전용`);
    }
  }
  return {
    compatible: details.length === 0,
    label: details.length === 0 ? 'legacy_compatible' : 'research_only',
    details,
  };
}

/** 재귀 키 정렬된 결정론 JSON 문자열을 생성한다. */
export function canonicalizeJsonDisplay(value: unknown): string {
  const sortRec = (v: unknown): unknown => {
    if (typeof v === 'number') return Object.is(v, -0) ? 0 : v;
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(sortRec);
    const rec = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(rec).sort()) {
      if (rec[k] !== undefined) out[k] = sortRec(rec[k]);
    }
    return out;
  };
  return JSON.stringify(sortRec(value), null, 2);
}

/** 두 게놈 JSON의 키 경로별 Diff 항목. */
export interface GenomeDiffEntry {
  path: string;
  kind: 'added' | 'removed' | 'changed';
  left: string;
  right: string;
}

/** 두 게놈 객체 간의 구조화된 차이점을 계산한다. */
export function diffGenomes(left: StrategyGenomeV1, right: StrategyGenomeV1): GenomeDiffEntry[] {
  const diffs: GenomeDiffEntry[] = [];
  const fmt = (val: unknown) => (val === undefined ? '—' : JSON.stringify(val));

  const walk = (a: unknown, b: unknown, prefix: string) => {
    if (a === b) return;
    if (
      typeof a !== 'object' ||
      a === null ||
      typeof b !== 'object' ||
      b === null ||
      Array.isArray(a) !== Array.isArray(b)
    ) {
      diffs.push({
        path: prefix,
        kind: a === undefined ? 'added' : b === undefined ? 'removed' : 'changed',
        left: fmt(a),
        right: fmt(b),
      });
      return;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        diffs.push({ path: prefix, kind: 'changed', left: fmt(a), right: fmt(b) });
      }
      return;
    }
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(objA), ...Object.keys(objB)])].sort();
    for (const k of keys) {
      if (prefix === '' && (k === 'id' || k === 'parentId' || k === 'parents')) continue;
      const nextPath = prefix ? `${prefix}.${k}` : k;
      if (!(k in objA)) {
        diffs.push({ path: nextPath, kind: 'added', left: '—', right: fmt(objB[k]) });
      } else if (!(k in objB)) {
        diffs.push({ path: nextPath, kind: 'removed', left: fmt(objA[k]), right: '—' });
      } else {
        walk(objA[k], objB[k], nextPath);
      }
    }
  };

  walk(left, right, '');
  return diffs;
}

/** 계통수 트리 노드. */
export interface LineageTreeNode {
  genomeId: string;
  parentGenomeId: string | null;
  lineageId: string;
  family: StrategyFamily;
  signalKind: string;
  unconstrained: boolean;
  ruleCount: number;
  trainScore: number | null;
  holdoutScore: number | null;
  stage: PromotionStage;
  isChampion: boolean;
  children: LineageTreeNode[];
}

/** 게놈 카탈로그와 시행 기록으로부터 부모-자식 계통수를 구성한다. */
export function buildLineageTree(
  genomes: readonly ResearchGenomeRecord[],
  trials: readonly ResearchTrialRecord[],
  championGenomeId?: string | null,
): LineageTreeNode[] {
  const nodeMap = new Map<string, LineageTreeNode>();

  for (const g of genomes) {
    nodeMap.set(g.genomeId, {
      genomeId: g.genomeId,
      parentGenomeId: g.parentGenomeId,
      lineageId: g.lineageId,
      family: g.family,
      signalKind: g.genome.signal.kind,
      unconstrained: g.unconstrained,
      ruleCount: g.genome.risk.rules.length,
      trainScore: g.latestMetrics?.totalScore ?? null,
      holdoutScore: null,
      stage: g.stage,
      isChampion: g.genomeId === championGenomeId,
      children: [],
    });
  }

  for (const t of trials) {
    const existing = nodeMap.get(t.genomeId);
    if (existing) {
      if (t.trainScore !== null) existing.trainScore = t.trainScore;
      if (t.holdoutScore !== null) existing.holdoutScore = t.holdoutScore;
      if (!existing.parentGenomeId && t.parentGenomeId && t.parentGenomeId !== t.genomeId) {
        existing.parentGenomeId = t.parentGenomeId;
      }
      if (t.genomeId === championGenomeId) existing.isChampion = true;
    } else {
      nodeMap.set(t.genomeId, {
        genomeId: t.genomeId,
        parentGenomeId: t.parentGenomeId !== t.genomeId ? t.parentGenomeId : null,
        lineageId: t.lineageId,
        family: t.family,
        signalKind: t.genome?.signal.kind ?? t.family,
        unconstrained: t.unconstrained,
        ruleCount: t.genome?.risk.rules.length ?? 0,
        trainScore: t.trainScore,
        holdoutScore: t.holdoutScore,
        stage: 'research',
        isChampion: t.genomeId === championGenomeId,
        children: [],
      });
    }
  }

  const roots: LineageTreeNode[] = [];
  for (const node of nodeMap.values()) {
    const parent =
      node.parentGenomeId && node.parentGenomeId !== node.genomeId
        ? nodeMap.get(node.parentGenomeId)
        : undefined;
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const sortNodes = (list: LineageTreeNode[]) => {
    list.sort((a, b) => {
      if (a.isChampion !== b.isChampion) return a.isChampion ? -1 : 1;
      const sa = a.trainScore ?? -Infinity;
      const sb = b.trainScore ?? -Infinity;
      if (sb !== sa) return sb - sa;
      return a.genomeId < b.genomeId ? -1 : a.genomeId > b.genomeId ? 1 : 0;
    });
    for (const item of list) sortNodes(item.children);
  };
  sortNodes(roots);
  return roots;
}

/** 블록 부트스트랩 히스토그램 빈(bin) 항목. */
export interface HistogramBin {
  from: number;
  to: number;
  count: number;
}

/** 결정론 블록 부트스트랩 분포 결과. */
export interface BootstrapHistogramResult {
  bins: HistogramBin[];
  mean: number;
  ciLow: number;
  ciHigh: number;
  b: number;
  avgBlockLength: number;
  minVal: number;
  maxVal: number;
}

/** 문자열 시드로부터 결정론 32비트 PRNG(Mulberry32)를 생성한다. */
function createBrowserSeededRng(seed: string): () => number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  let state = h || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * 데이터셋 충분성 진단 배지 문구와 톤을 서버 `sufficiencyStatus` 그대로 정직하게 매핑한다.
 * - `INSUFFICIENT_FOR_PROMOTION`(252~755거래일)과 `INSUFFICIENT_DATA`(<252거래일)를 엄격 구분한다.
 */
export function describeDatasetBadge(
  ds: Pick<ResearchDatasetSummary, 'datasetKind' | 'promotable' | 'sufficiencyStatus'>,
): {
  tone: 'teal' | 'warn' | 'danger' | 'neutral';
  text: string;
} {
  if (ds.datasetKind === 'synthetic_regime_benchmark' || ds.sufficiencyStatus === 'SYNTHETIC_BENCHMARK') {
    return { tone: 'neutral', text: '연구·RSI 실증 전용 (승격 영구 불가)' };
  }
  if (ds.sufficiencyStatus === 'INSUFFICIENT_FOR_PROMOTION') {
    return { tone: 'warn', text: '승격 표본 부족 · 연구 전용 (INSUFFICIENT_FOR_PROMOTION)' };
  }
  if (ds.sufficiencyStatus === 'INSUFFICIENT_DATA') {
    return { tone: 'danger', text: '표본 부족 · 승격 불가 (INSUFFICIENT_DATA)' };
  }
  if (ds.promotable && ds.sufficiencyStatus === 'SUFFICIENT_FOR_PROMOTION') {
    return { tone: 'teal', text: '수정주가 756거래일 충족 (승격 심사 가능)' };
  }
  return { tone: 'warn', text: '관측 일봉 · 원주가 또는 미충족 (승격 불가)' };
}

/**
 * 실제 일간 수익률 시계열(단일 또는 E-U 쌍체 차이)에 대해 Politis-Romano 정상 블록 부트스트랩
 * 누적 수익률(%) 분포 히스토그램을 결정론적으로 계산한다.
 * - 입력 배열의 모든 원소와 중간 누적값·평균·분산·표준편차·구간 경계에 대해 `Number.isFinite`를 엄격 검증하며,
 *   비유한(`NaN`, `Infinity`, `-Infinity`) 또는 오버플로 입력 시 예외 없이 `null`을 반환한다.
 */
export function computeBlockBootstrapHistogram(params: {
  returnsA: readonly number[];
  returnsB?: readonly number[];
  seed: string;
  bootstrapB?: number;
  avgBlockLength?: number;
  binCount?: number;
}): BootstrapHistogramResult | null {
  const { returnsA, returnsB } = params;
  const n = returnsB ? Math.min(returnsA.length, returnsB.length) : returnsA.length;
  if (n < 5) return null;

  // 입력 원소 유한성 사전 엄격 검증 (NaN/Infinity를 0으로 묵인하지 않고 계산 불가 null 반환)
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(returnsA[i])) return null;
    if (returnsB && !Number.isFinite(returnsB[i])) return null;
  }

  const b = Math.max(20, Math.min(300, Math.floor(params.bootstrapB ?? 120)));
  const avgBlockLength = Math.max(2, Math.floor(params.avgBlockLength ?? Math.round(Math.cbrt(n))));
  const pRestart = 1 / avgBlockLength;
  const rng = createBrowserSeededRng(params.seed);

  const samples: number[] = new Array<number>(b);
  let sum = 0;
  for (let rep = 0; rep < b; rep++) {
    let idx = Math.floor(rng() * n);
    let eqA = 1;
    let eqB = 1;
    for (let i = 0; i < n; i++) {
      eqA *= 1 + returnsA[idx];
      if (!Number.isFinite(eqA)) return null;
      if (returnsB) {
        eqB *= 1 + returnsB[idx];
        if (!Number.isFinite(eqB)) return null;
      }
      if (rng() < pRestart) {
        idx = Math.floor(rng() * n);
      } else {
        idx = (idx + 1) % n;
      }
    }
    const retA = (eqA - 1) * 100;
    const retB = returnsB ? (eqB - 1) * 100 : 0;
    const val = returnsB ? retA - retB : retA;
    if (!Number.isFinite(val)) return null;
    samples[rep] = val;
    sum += val;
    if (!Number.isFinite(sum)) return null;
  }

  const mean = sum / b;
  if (!Number.isFinite(mean)) return null;

  // 제곱합·분산·표준편차 오버플로(Infinity) 여부 검증
  let sumSq = 0;
  for (let rep = 0; rep < b; rep++) {
    const diff = samples[rep] - mean;
    const sq = diff * diff;
    sumSq += sq;
    if (!Number.isFinite(diff) || !Number.isFinite(sq) || !Number.isFinite(sumSq)) {
      return null;
    }
  }
  const variance = sumSq / b;
  const std = Math.sqrt(variance);
  if (!Number.isFinite(variance) || !Number.isFinite(std)) return null;

  const sorted = [...samples].sort((x, y) => x - y);
  const ciLow = sorted[Math.max(0, Math.floor(0.025 * (b - 1)))];
  const ciHigh = sorted[Math.min(b - 1, Math.ceil(0.975 * (b - 1)))];
  const minVal = sorted[0];
  const maxVal = sorted[b - 1];
  if (
    !Number.isFinite(ciLow) ||
    !Number.isFinite(ciHigh) ||
    !Number.isFinite(minVal) ||
    !Number.isFinite(maxVal)
  ) {
    return null;
  }

  const binCount = Math.max(6, Math.min(20, params.binCount ?? 12));
  const rawSpan = maxVal - minVal;
  if (!Number.isFinite(rawSpan)) return null;
  const span = Math.max(rawSpan, 0.01);
  const step = span / binCount;
  if (!Number.isFinite(step) || step <= 0) return null;

  const bins: HistogramBin[] = Array.from({ length: binCount }, (_, i) => ({
    from: minVal + i * step,
    to: minVal + (i + 1) * step,
    count: 0,
  }));
  if (bins.some(bin => !Number.isFinite(bin.from) || !Number.isFinite(bin.to))) {
    return null;
  }

  for (const val of samples) {
    const rawIdx = Math.floor((val - minVal) / step);
    if (!Number.isFinite(rawIdx)) return null;
    const bi = Math.max(0, Math.min(binCount - 1, rawIdx));
    bins[bi].count += 1;
  }

  return { bins, mean, ciLow, ciHigh, b, avgBlockLength, minVal, maxVal };
}

/**
 * 시계열 배열을 유한 좌표 구간별 SVG polyline `points` 문자열 배열로 변환한다.
 * - `NaN`/`Infinity`/`-Infinity` 항목에서 구간을 안전하게 분리하고 건너뛰어 비유한 좌표 생성을 0건으로 보장한다.
 */
export function buildFinitePolylineSegments(
  values: readonly number[],
  opts: {
    minV: number;
    maxV: number;
    totalLen: number;
    padLeft: number;
    padTop: number;
    plotW: number;
    plotH: number;
  },
): string[] {
  const { minV, maxV, totalLen, padLeft, padTop, plotW, plotH } = opts;
  if (
    !Number.isFinite(minV) ||
    !Number.isFinite(maxV) ||
    !Number.isFinite(plotW) ||
    !Number.isFinite(plotH) ||
    plotW <= 0 ||
    plotH <= 0
  ) {
    return [];
  }
  const halfMin = minV * 0.5;
  const halfMax = maxV * 0.5;
  const halfSpan = halfMax - halfMin;
  if (!Number.isFinite(halfSpan)) return [];
  const safeHalfSpan = Math.max(halfSpan, 0.5e-6);
  const denom = Math.max(totalLen - 1, 1);

  const segments: string[] = [];
  let current: string[] = [];

  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) {
      if (current.length >= 2) segments.push(current.join(' '));
      current = [];
      continue;
    }
    const x = padLeft + (i / denom) * plotW;
    const normY = (v * 0.5 - halfMin) / safeHalfSpan;
    const y = padTop + (1 - Math.max(0, Math.min(1, normY))) * plotH;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      if (current.length >= 2) segments.push(current.join(' '));
      current = [];
      continue;
    }
    current.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }
  if (current.length >= 2) segments.push(current.join(' '));
  return segments;
}

/** 파레토 산점도 점에서 비유한 좌표를 제거한다. */
export function filterFiniteParetoPoints<T extends { x: number; y: number }>(points: readonly T[]): T[] {
  return points.filter(pt => Number.isFinite(pt.x) && Number.isFinite(pt.y));
}

/** LOO 기여도 항목에서 평균·신뢰구간이 모두 유한한 항목만 남긴다. */
export function sanitizeFiniteLooItems<T extends { mean: number; ciLow: number; ciHigh: number }>(
  items: readonly T[],
): T[] {
  return items.filter(
    item => Number.isFinite(item.mean) && Number.isFinite(item.ciLow) && Number.isFinite(item.ciHigh),
  );
}

/**
 * LOO 막대 및 95% CI 수염의 SVG X 좌표를 오버플로 없이 계산한다.
 * - `Number.MAX_VALUE` / `-Number.MAX_VALUE` 입력에서도 `v + absMax`·`2 * absMax` 오버플로(`Infinity/Infinity=NaN`)가
 *   발생하지 않도록 먼저 `norm = v / absMax` (`[-1, 1]`)로 정규화한 뒤 픽셀 좌표를 산출한다.
 */
export function computeLooBarGeometry(
  item: { mean: number; ciLow: number; ciHigh: number },
  opts: { absMax: number; padLeft: number; plotW: number },
): { zeroX: number; xVal: number; barX: number; barW: number; ciL: number; ciH: number } | null {
  const { absMax, padLeft, plotW } = opts;
  if (
    !Number.isFinite(absMax) ||
    absMax <= 0 ||
    !Number.isFinite(padLeft) ||
    !Number.isFinite(plotW) ||
    plotW <= 0 ||
    !Number.isFinite(item.mean) ||
    !Number.isFinite(item.ciLow) ||
    !Number.isFinite(item.ciHigh)
  ) {
    return null;
  }
  const scaleNorm = (v: number): number => {
    const norm = Math.max(-1, Math.min(1, v / absMax));
    return padLeft + (norm + 1) * 0.5 * plotW;
  };
  const zeroX = padLeft + 0.5 * plotW;
  const xVal = scaleNorm(item.mean);
  const ciLowX = scaleNorm(item.ciLow);
  const ciHighX = scaleNorm(item.ciHigh);
  const ciL = Math.min(ciLowX, ciHighX);
  const ciH = Math.max(ciLowX, ciHighX);
  const barX = Math.min(zeroX, xVal);
  const barW = Math.max(2, Math.abs(xVal - zeroX));
  if (
    !Number.isFinite(zeroX) ||
    !Number.isFinite(xVal) ||
    !Number.isFinite(barX) ||
    !Number.isFinite(barW) ||
    !Number.isFinite(ciL) ||
    !Number.isFinite(ciH)
  ) {
    return null;
  }
  return { zeroX, xVal, barX, barW, ciL, ciH };
}

/** 숫자 포맷터: 소수 자릿수 안전 출력. */
export function fmtNum(value: number | null | undefined, digits = 2, suffix = ''): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `${value.toFixed(digits)}${suffix}`;
}

/** 비율(0~1 소수)을 백분율 문자열로 포맷한다. */
export function fmtPctFromRatio(value: number | null | undefined, digits = 2): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(digits)}%`;
}

/** 부호 포함 백분율 포맷터(이미 % 단위인 값). */
export function fmtSignedPct(value: number | null | undefined, digits = 2): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(digits)}%`;
}

/** 긴 해시/ID를 가독성 있게 줄인다. */
export function shortHash(hash: string | null | undefined, len = 10): string {
  if (!hash) return '—';
  return hash.length <= len ? hash : `${hash.slice(0, len)}…`;
}

/** 가드레일 규칙 파라미터를 읽기 쉬운 요약 문자열로 변환한다. */
export function formatGuardrailParams(rule: AdaptiveGuardrailRule): string {
  return Object.entries(rule.params)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(', ');
}
