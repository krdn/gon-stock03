/**
 * 쉬운 전략(`/strategies-easy`) 핵심 계산·점수·원금 시뮬레이터·프리셋 빌더 순수 모듈.
 * - 균형형 100점 점수(수익률 + 최대 손실 방어 + 검증/가동 건전성)를 순수 결정적으로 산출한다.
 * - 원금 시뮬레이터(프리셋 500만/1,000만/3,000만 원 + 직접 입력 클램핑)로 금액·일상어 번역을 계산한다.
 * - 지표가 없을 때는 임의 수치를 날조하지 않고 솔직한 표본 수집 안내를 반환한다.
 * - 초보용 추천 프리셋 5종은 기존 `POST /api/strategies` (`strategyInput` + `assertCloseOnly`) 계약과 100% 호환된다.
 */
import { stateSnapshotSchema } from '../../../shared/contracts.ts';
import {
  DEFAULT_SYNC_UNIVERSE_CODES,
  type MasterDataSnapshot,
  type MasterInstrument,
} from '../../../shared/market-data.ts';
import type { Instrument, Strategy } from '../../../shared/model.ts';
import { isPortfolioRule, portfolioCodes } from '../../../shared/portfolio-rules.ts';
import { STRATEGY_CATALOG, type StrategyRule } from '../../../shared/strategy-rules.ts';
import type { StrategyEnvironment } from '../../pages/research-rule-form.ts';
import type {
  AiAlphaHeadToHeadView,
  CompatibleContractDto,
  ResearchCandidateRecord,
  ResearchGenomeRecord,
} from './research-api.ts';
import {
  EASY_STYLE_LABELS,
  describeOperationalStrategyEasy,
  getSignalEasyMeta,
  translateRuleOrSignalToThreeLines,
  type EasyStrategyStyle,
  type EasyThreeLineExplanation,
} from './easy-strategy-translator.ts';

/** 신호등 단계(좋음 · 주의 · 위험). */
export type TrafficLight = 'good' | 'caution' | 'danger';

/** 신호등 단계 한국어 라벨. */
export const TRAFFIC_LIGHT_LABELS: Readonly<Record<TrafficLight, string>> = {
  good: '좋음',
  caution: '주의',
  danger: '위험',
};

/** 원금 시뮬레이터 프리셋 목록(단위: 만 원). */
export const PRINCIPAL_PRESETS_MANWON = [500, 1000, 3000] as const;

/** 원금 시뮬레이터 최소/최대/기본값(단위: 만 원). */
export const MIN_PRINCIPAL_MANWON = 100;
export const MAX_PRINCIPAL_MANWON = 100_000;
export const DEFAULT_PRINCIPAL_MANWON = 1000;

/** 정직한 표본 부족 기본 문구(수치 날조 금지). */
export const NO_SAMPLE_HONEST_MESSAGE = '아직 누적 성적 표본이 쌓이는 중입니다';

/**
 * 원금 입력값(만 원 단위)을 안전한 정수 범위(`[100, 100000]`)로 클램핑한다.
 * NaN·Infinity·음수·0·비수치 문자열 입력 시 기본값(`1000`만 원) 또는 하한(`100`만 원)으로 안전 복구한다.
 */
export function clampPrincipalManwon(raw: number | string | null | undefined): number {
  if (raw === null || raw === undefined) return DEFAULT_PRINCIPAL_MANWON;
  const parsed = typeof raw === 'number' ? raw : Number(String(raw).replaceAll(',', '').trim());
  if (!Number.isFinite(parsed)) return DEFAULT_PRINCIPAL_MANWON;
  const rounded = Math.round(parsed);
  if (rounded < MIN_PRINCIPAL_MANWON) return MIN_PRINCIPAL_MANWON;
  if (rounded > MAX_PRINCIPAL_MANWON) return MAX_PRINCIPAL_MANWON;
  return rounded;
}

/**
 * 원 단위 금액을 일상 한국어(예: `1,000만 원`, `+120만 원`, `-45만 원`, `1억 2,500만 원`)로 바꾼다.
 */
export function formatKoreanMoney(
  amountWon: number,
  options?: { signed?: boolean },
): string {
  if (!Number.isFinite(amountWon)) return '계산 불가';
  const rounded = Math.round(amountWon);
  const abs = Math.abs(rounded);
  const sign =
    rounded < 0 ? '-' : options?.signed && rounded > 0 ? '+' : '';

  if (abs === 0) return '0원';
  if (abs >= 100_000_000) {
    const eok = Math.floor(abs / 100_000_000);
    const remainMan = Math.round((abs % 100_000_000) / 10_000);
    if (remainMan === 0) return `${sign}${eok.toLocaleString('ko-KR')}억 원`;
    if (remainMan >= 10_000) return `${sign}${(eok + 1).toLocaleString('ko-KR')}억 원`;
    return `${sign}${eok.toLocaleString('ko-KR')}억 ${remainMan.toLocaleString('ko-KR')}만 원`;
  }
  if (abs >= 10_000) {
    const man = Math.round(abs / 10_000);
    return `${sign}${man.toLocaleString('ko-KR')}만 원`;
  }
  return `${sign}${abs.toLocaleString('ko-KR')}원`;
}

/**
 * 최대 낙폭 입력을 백분율 양수(`[0, 100]`)로 정규화한다.
 * - `PerformanceMetrics.maxDrawdown`은 소수(예: `0.15` = 15%)이며,
 * - 일부 화면/스냅샷은 백분율(예: `15` = 15%) 또는 음수(`-15`)로 들어올 수 있다.
 * - `unit: 'ratio'`이면 소수(0~1)로 해석해 ×100, `unit: 'percent'`이면 이미 백분율로 해석한다.
 */
export function normalizeDrawdownPct(
  value: number | null | undefined,
  unit: 'ratio' | 'percent' = 'ratio',
): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const abs = Math.abs(value);
  const pct = unit === 'ratio' ? abs * 100 : abs;
  if (!Number.isFinite(pct)) return null;
  return Math.min(100, Math.max(0, pct));
}

/** 원금 시뮬레이션 번역 결과. */
export interface PrincipalSimulationSummary {
  readonly hasMetrics: boolean;
  readonly principalWon: number;
  readonly principalLabel: string;
  readonly projectedProfitWon: number | null;
  readonly worstDrawdownWon: number | null;
  readonly sentence: string;
}

/**
 * 선택한 원금(만 원)과 과거 검증 수익률(%)·최대 낙폭(%)을 일상어 금액 문장으로 번역한다.
 * 지표가 없거나 비유한(NaN/Infinity)이면 임의 수치를 만들지 않고 정직한 안내 문구를 반환한다.
 */
export function simulatePrincipalTranslation(
  principalManwon: number,
  returnPct: number | null | undefined,
  maxDrawdownPct: number | null | undefined,
): PrincipalSimulationSummary {
  const safeManwon = clampPrincipalManwon(principalManwon);
  const principalWon = safeManwon * 10_000;
  const principalLabel = formatKoreanMoney(principalWon);

  const hasReturn = typeof returnPct === 'number' && Number.isFinite(returnPct);
  const hasMdd =
    typeof maxDrawdownPct === 'number' &&
    Number.isFinite(maxDrawdownPct) &&
    maxDrawdownPct >= 0;

  if (!hasReturn && !hasMdd) {
    return {
      hasMetrics: false,
      principalWon,
      principalLabel,
      projectedProfitWon: null,
      worstDrawdownWon: null,
      sentence: NO_SAMPLE_HONEST_MESSAGE,
    };
  }

  const clampedReturn = hasReturn ? Math.max(-100, Math.min(1000, returnPct!)) : null;
  const clampedMdd = hasMdd ? Math.min(100, Math.max(0, maxDrawdownPct!)) : null;

  const projectedProfitWon =
    clampedReturn !== null ? Math.round((principalWon * clampedReturn) / 100) : null;
  const worstDrawdownWon =
    clampedMdd !== null ? -Math.round((principalWon * clampedMdd) / 100) : null;

  const parts: string[] = [];
  if (projectedProfitWon !== null) {
    parts.push(`예상 ${formatKoreanMoney(projectedProfitWon, { signed: true })}`);
  }
  if (worstDrawdownWon !== null) {
    parts.push(
      `가장 크게 빠졌을 때 ${worstDrawdownWon === 0 ? '0원' : formatKoreanMoney(worstDrawdownWon, { signed: true })}`,
    );
  }
  return {
    hasMetrics: true,
    principalWon,
    principalLabel,
    projectedProfitWon,
    worstDrawdownWon,
    sentence: `${principalLabel} 넣었다면 ${parts.join(' · ')} (과거 검증 기준)`,
  };
}

/** 균형형 100점 점수 계산 입력. */
export interface BalancedScoreInput {
  /** 과거 누적 수익률(%, 예: 12.5). 없으면 null. */
  returnPct?: number | null;
  /** 최대 낙폭(%, 양수 0~100, 예: 8.2). 없으면 null. */
  maxDrawdownPct?: number | null;
  /** 연율화 샤프 비율(선택). */
  sharpe?: number | null;
  /** C군 Hard Gate 통과 여부(선택). */
  hardGatesPassed?: boolean | null;
  /** 승격 후보 적격 여부(선택). */
  eligible?: boolean | null;
  /** WFO OOS 양수 폴드 비율(0~1, 선택). */
  oosPositiveFoldRatio?: number | null;
  /** 표본 거래일 또는 왕복 거래 수(선택). */
  sampleDays?: number | null;
  roundTrips?: number | null;
  /** 전역 긴급정지 여부. */
  riskHalted?: boolean;
  /** 운영 전략의 최근 차단·거부·불명 이력 존재 여부. */
  hasExecutionProblem?: boolean;
  /** 운영 전략 가동 중 여부. */
  isActive?: boolean;
}

/** 균형형 100점 점수 및 신호등 판정 결과. */
export interface BalancedScoreResult {
  /** 지표가 있을 때 0~100 정수 점수, 성적 표본이 없으면 null. */
  readonly score: number | null;
  readonly hasMetrics: boolean;
  readonly light: TrafficLight;
  readonly lightLabel: string;
  /** 점수 세부 구성(표본이 있을 때만 유효). */
  readonly breakdown: {
    readonly returnPoints: number;
    readonly drawdownPoints: number;
    readonly healthPoints: number;
  } | null;
  /** 카드 앞면 1줄 결론. */
  readonly conclusion: string;
}

/**
 * 균형형 100점 점수(수익률 40점 + 최대 손실 방어 35점 + 검증·가동 건전성 25점)와
 * 신호등(좋음/주의/위험)을 결정적으로 계산한다.
 */
export function computeBalancedScore(input: BalancedScoreInput): BalancedScoreResult {
  const hasReturn = typeof input.returnPct === 'number' && Number.isFinite(input.returnPct);
  const hasMdd =
    typeof input.maxDrawdownPct === 'number' &&
    Number.isFinite(input.maxDrawdownPct) &&
    input.maxDrawdownPct >= 0;

  // 성적 표본이 없거나 수익률·최대 낙폭 중 한쪽이라도 누락된 경우: 임의 기본값(0/20) 대입 없이 null 처리
  if (!hasReturn || !hasMdd) {
    const isPartialSample = hasReturn !== hasMdd;
    if (input.riskHalted) {
      return {
        score: null,
        hasMetrics: false,
        light: 'danger',
        lightLabel: TRAFFIC_LIGHT_LABELS.danger,
        breakdown: null,
        conclusion: '긴급정지가 켜져 있어 신규 매매가 멈춘 상태입니다.',
      };
    }
    if (input.hasExecutionProblem) {
      return {
        score: null,
        hasMetrics: false,
        light: 'danger',
        lightLabel: TRAFFIC_LIGHT_LABELS.danger,
        breakdown: null,
        conclusion: '최근 주문이 안전장치에 막히거나 거부된 기록이 있어 확인이 필요합니다.',
      };
    }
    if (isPartialSample) {
      return {
        score: null,
        hasMetrics: false,
        light: 'caution',
        lightLabel: TRAFFIC_LIGHT_LABELS.caution,
        breakdown: null,
        conclusion: '수익률과 최대 손실 폭 중 일부 표본이 부족해 100점 종합 점수를 산정하지 않았습니다.',
      };
    }
    if (input.isActive) {
      return {
        score: null,
        hasMetrics: false,
        light: 'good',
        lightLabel: TRAFFIC_LIGHT_LABELS.good,
        breakdown: null,
        conclusion: '정상 가동 중이며, 아직 누적 성적 표본이 쌓이는 중입니다.',
      };
    }
    return {
      score: null,
      hasMetrics: false,
      light: 'caution',
      lightLabel: TRAFFIC_LIGHT_LABELS.caution,
      breakdown: null,
      conclusion: '현재 꺼져 있으며, 아직 누적 성적 표본이 쌓이는 중입니다.',
    };
  }

  // 1) 수익성 점수 (0 ~ 40점) — 여기서는 hasReturn && hasMdd 모두 보장됨
  // -20% 이하 -> 0점, 0% -> 16점, +15% -> 30점, +35% 이상 -> 40점
  const ret = input.returnPct!;
  let returnPoints: number;
  if (ret <= -20) {
    returnPoints = 0;
  } else if (ret < 0) {
    returnPoints = ((ret + 20) / 20) * 16;
  } else if (ret <= 15) {
    returnPoints = 16 + (ret / 15) * 14;
  } else {
    returnPoints = Math.min(40, 30 + ((ret - 15) / 20) * 10);
  }

  // 2) 최대 손실 방어 점수 (0 ~ 35점)
  // MDD 0~5% -> 35점, 5~15% -> 35->22점, 15~30% -> 22->8점, 45% 이상 -> 0점
  const mdd = Math.min(100, input.maxDrawdownPct!);
  let drawdownPoints: number;
  if (mdd <= 5) {
    drawdownPoints = 35;
  } else if (mdd <= 15) {
    drawdownPoints = 35 - ((mdd - 5) / 10) * 13;
  } else if (mdd <= 30) {
    drawdownPoints = 22 - ((mdd - 15) / 15) * 14;
  } else if (mdd < 45) {
    drawdownPoints = 8 - ((mdd - 30) / 15) * 8;
  } else {
    drawdownPoints = 0;
  }

  // 3) 검증·가동 건전성 점수 (0 ~ 25점)
  let healthPoints = 10;
  if (input.hardGatesPassed === true) healthPoints += 6;
  else if (input.hardGatesPassed === false) healthPoints -= 6;

  if (input.eligible === true) healthPoints += 4;

  if (typeof input.oosPositiveFoldRatio === 'number' && Number.isFinite(input.oosPositiveFoldRatio)) {
    const ratio = Math.min(1, Math.max(0, input.oosPositiveFoldRatio));
    healthPoints += ratio * 5;
  } else if (typeof input.sharpe === 'number' && Number.isFinite(input.sharpe)) {
    healthPoints += Math.min(5, Math.max(-3, input.sharpe * 2.5));
  }

  if (typeof input.roundTrips === 'number' && Number.isFinite(input.roundTrips) && input.roundTrips < 5) {
    healthPoints -= 4;
  }
  if (input.hasExecutionProblem) healthPoints -= 8;
  if (input.riskHalted) healthPoints -= 10;

  healthPoints = Math.min(25, Math.max(0, healthPoints));

  const score = Math.round(
    Math.min(100, Math.max(0, returnPoints + drawdownPoints + healthPoints)),
  );

  // 신호등 판정: 긴급정지·심각 낙폭·점수 미달 우선 차단
  let light: TrafficLight;
  if (input.riskHalted || input.hasExecutionProblem || mdd >= 25 || score < 45 || ret <= -15) {
    light = 'danger';
  } else if (
    score >= 70 &&
    mdd <= 15 &&
    ret > 0 &&
    input.hardGatesPassed !== false
  ) {
    light = 'good';
  } else {
    light = 'caution';
  }

  // 일상어 1줄 결론
  let conclusion: string;
  if (input.riskHalted) {
    conclusion = '긴급정지 상태여서 새 매매를 잠가 두었습니다.';
  } else if (light === 'good') {
    conclusion =
      mdd <= 10
        ? '과거 검증에서 손실을 작게 막으면서 안정적으로 수익을 낸 편입니다.'
        : '수익과 손실 방어가 고르게 균형 잡힌 검증 통과 전략입니다.';
  } else if (light === 'caution') {
    conclusion =
      mdd > 15
        ? '수익 기회는 있지만 중간에 흔들림이 커서 작은 금액으로 연습하는 편이 안전합니다.'
        : '무난한 흐름이지만 표본과 장세 변화를 지켜보며 연습하는 것을 권합니다.';
  } else {
    conclusion =
      mdd >= 25
        ? '과거 시험에서 크게 떨어진 구간이 있어 초보자가 바로 켜기엔 부담이 큽니다.'
        : '최근 성적이나 검증 건전성이 약해 전문가 스튜디오에서 세부 점검이 필요합니다.';
  }

  return {
    score,
    hasMetrics: true,
    light,
    lightLabel: TRAFFIC_LIGHT_LABELS[light],
    breakdown: {
      returnPoints: Math.round(returnPoints),
      drawdownPoints: Math.round(drawdownPoints),
      healthPoints: Math.round(healthPoints),
    },
    conclusion,
  };
}

/** 지표(최대 낙폭)와 기본 신호 성격을 합쳐 안정형/균형형/적극형을 판정한다. */
export function classifyStrategyStyle(
  defaultStyle: EasyStrategyStyle,
  maxDrawdownPct?: number | null,
): EasyStrategyStyle {
  if (typeof maxDrawdownPct === 'number' && Number.isFinite(maxDrawdownPct)) {
    if (maxDrawdownPct <= 9) return 'stable';
    if (maxDrawdownPct >= 18) return 'aggressive';
    return 'balanced';
  }
  return defaultStyle;
}

/** 상단 전체 상태 신호등 요약. */
export interface OverallDashboardStatus {
  readonly light: TrafficLight;
  readonly lightLabel: string;
  readonly headline: string;
  readonly detail: string;
}

/**
 * 상단 계기판 전체 상태 신호등 + 일상 한국어 1문장 요약을 계산한다.
 */
export function computeOverallDashboardStatus(input: {
  riskHalted: boolean;
  available: boolean;
  environment: StrategyEnvironment;
  activeCount: number;
  totalMyCount: number;
  verifiedCandidateCount: number;
}): OverallDashboardStatus {
  const envLabel = input.environment === 'kis-paper' ? 'KIS 모의계좌' : '연습용 DEMO';

  if (input.riskHalted) {
    return {
      light: 'danger',
      lightLabel: '긴급정지',
      headline: '전역 긴급정지가 켜져 있어 모든 전략 켜기·추가 버튼이 안전하게 잠겼습니다.',
      detail: '위험관리 화면에서 원인을 확인하고 해제하기 전까지 새 매매가 실행되지 않습니다.',
    };
  }

  if (!input.available) {
    return {
      light: 'caution',
      lightLabel: '연결 대기',
      headline: '로컬 서버 상태를 확인하는 중이라 전략 켜기와 추가가 잠시 대기 중입니다.',
      detail: '서버 연결이 확인되면 바로 연습용 DEMO와 KIS 모의계좌 전략을 관리할 수 있습니다.',
    };
  }

  if (input.activeCount > 0) {
    return {
      light: 'good',
      lightLabel: '정상 가동',
      headline: `지금 ${envLabel}에서 전략 ${input.activeCount}개가 켜져 있고, 연구실 검증 통과 추천 후보가 ${input.verifiedCandidateCount}개 있습니다.`,
      detail: '모든 작업은 모의 환경 전용이며, 실거래 계좌로는 주문이 나가지 않습니다.',
    };
  }

  if (input.verifiedCandidateCount > 0) {
    return {
      light: 'caution',
      lightLabel: '켜진 전략 없음',
      headline: `${envLabel}에 켜진 전략은 아직 없고, 연구실 검증을 통과한 추천 후보 ${input.verifiedCandidateCount}개를 바로 살펴볼 수 있습니다.`,
      detail:
        input.totalMyCount > 0
          ? `등록된 내 전략 ${input.totalMyCount}개 중 원하는 전략을 확인 후 켜 보세요.`
          : '아래 초보용 추천 프리셋이나 검증 후보를 모의 계좌에 추가해 연습해 보세요.',
    };
  }

  return {
    light: 'caution',
    lightLabel: '시작 준비',
    headline: `${envLabel}에 아직 켜진 전략이 없습니다. 아래 초보용 추천 프리셋으로 부담 없이 연습을 시작해 보세요.`,
    detail: '연구실 검증 후보가 쌓이면 이곳에 균형형 점수 순으로 자동 정리됩니다.',
  };
}

/** 초보용 추천 프리셋 정의. */
export interface EasyPresetItem {
  readonly id: string;
  readonly name: string;
  readonly style: EasyStrategyStyle;
  readonly styleLabel: string;
  readonly preferredCode: string;
  readonly preferredInstrumentName: string;
  readonly oneLiner: string;
  readonly rule: StrategyRule;
  readonly fast: number;
  readonly slow: number;
  readonly threeLines: EasyThreeLineExplanation;
}

/**
 * 초보용 추천 프리셋 5종(안정형 2 · 균형형 2 · 적극형 1).
 * 모든 규칙은 `DEMO`(종가 전용 `assertCloseOnly`)와 `KIS 모의계좌` 양쪽에서 100% 저장 가능하다.
 */
export const EASY_BEGINNER_PRESETS: readonly EasyPresetItem[] = [
  {
    id: 'preset-stable-kodex200-ma',
    name: '코스피200 느긋한 추세 따라가기',
    style: 'stable',
    styleLabel: EASY_STYLE_LABELS.stable,
    preferredCode: '069500',
    preferredInstrumentName: 'KODEX 200',
    oneLiner: '국내 대표 지수 ETF의 큰 추세가 올라갈 때만 천천히 따라가는 입문용 전략입니다.',
    rule: { kind: 'ma_crossover', maType: 'sma', fast: 20, slow: 60 },
    fast: 20,
    slow: 60,
    threeLines: translateRuleOrSignalToThreeLines({
      kind: 'ma_crossover',
      maType: 'sma',
      fast: 20,
      slow: 60,
    }),
  },
  {
    id: 'preset-stable-samsung-bb',
    name: '삼성전자 바닥권 반등 챙기기',
    style: 'stable',
    styleLabel: EASY_STYLE_LABELS.stable,
    preferredCode: '005930',
    preferredInstrumentName: '삼성전자',
    oneLiner: '대표 우량주가 평소 가격대 하단까지 눌렸다 고개를 들 때 사서 중간쯤에서 정리합니다.',
    rule: {
      kind: 'bollinger_percent_b',
      bbPeriod: 20,
      bbStdDev: 2.2,
      rsiPeriod: 14,
      rsiOversold: 30,
      exitPercentB: 0.5,
    },
    fast: 5,
    slow: 20,
    threeLines: translateRuleOrSignalToThreeLines({
      kind: 'bollinger_percent_b',
      bbPeriod: 20,
      bbStdDev: 2.2,
      rsiPeriod: 14,
      rsiOversold: 30,
      exitPercentB: 0.5,
    }),
  },
  {
    id: 'preset-balanced-kodex200-ma',
    name: '코스피200 기본 흐름 따라가기',
    style: 'balanced',
    styleLabel: EASY_STYLE_LABELS.balanced,
    preferredCode: '069500',
    preferredInstrumentName: 'KODEX 200',
    oneLiner: '단기(5일)와 중기(20일) 평균 흐름을 비교하는 가장 대중적인 균형형 전략입니다.',
    rule: { kind: 'ma_crossover', maType: 'sma', fast: 5, slow: 20 },
    fast: 5,
    slow: 20,
    threeLines: translateRuleOrSignalToThreeLines({
      kind: 'ma_crossover',
      maType: 'sma',
      fast: 5,
      slow: 20,
    }),
  },
  {
    id: 'preset-balanced-samsung-macd',
    name: '삼성전자 상승 탄력 올라타기',
    style: 'balanced',
    styleLabel: EASY_STYLE_LABELS.balanced,
    preferredCode: '005930',
    preferredInstrumentName: '삼성전자',
    oneLiner: '상승 추세 안에서 오르는 힘이 다시 붙을 때 매수하고 힘이 식으면 정리합니다.',
    rule: {
      kind: 'macd_momentum',
      fastPeriod: 12,
      slowPeriod: 26,
      signalPeriod: 9,
      requireZeroLineAbove: true,
    },
    fast: 5,
    slow: 20,
    threeLines: translateRuleOrSignalToThreeLines({
      kind: 'macd_momentum',
      fastPeriod: 12,
      slowPeriod: 26,
      signalPeriod: 9,
      requireZeroLineAbove: true,
    }),
  },
  {
    id: 'preset-aggressive-hynix-rsi2',
    name: 'SK하이닉스 짧은 눌림 반등 노리기',
    style: 'aggressive',
    styleLabel: EASY_STYLE_LABELS.aggressive,
    preferredCode: '000660',
    preferredInstrumentName: 'SK하이닉스',
    oneLiner: '장기 상승 흐름 속 며칠 급락한 틈을 타 짧은 반등을 노리는 적극형 전략입니다.',
    rule: {
      kind: 'rsi2_pullback',
      rsiPeriod: 2,
      oversoldThreshold: 10,
      longTrendMa: 200,
      exitShortMa: 5,
      maxHoldingDays: 10,
    },
    fast: 5,
    slow: 20,
    threeLines: translateRuleOrSignalToThreeLines({
      kind: 'rsi2_pullback',
      rsiPeriod: 2,
      oversoldThreshold: 10,
      longTrendMa: 200,
      exitShortMa: 5,
      maxHoldingDays: 10,
    }),
  },
];

/** 원금 대비 안전한 1회 매수 수량 및 1주 단가 한도 초과 여부 평가 결과. */
export interface SafeOrderQtyEvaluation {
  readonly qty: number;
  readonly targetSliceWon: number;
  readonly referencePrice: number | null;
  readonly estimatedOrderWon: number | null;
  readonly exceedsTargetSlice: boolean;
  readonly warningMessage: string | null;
}

/**
 * 선택한 원금(만 원), 기준 주가, 1회 최대 주문 한도에 맞춰 안전한 1회 매수 수량(`1 ~ 10000`)과
 * 1주 가격이 원금 권장 한도(`targetSliceWon`)를 초과하는지 여부를 함께 평가한다.
 * 기본 전략 1회 투입 비중은 원금의 10% 이내로 보수적으로 산출한다.
 */
export function evaluateSafeOrderQty(
  principalManwon: number,
  referencePrice: number | null | undefined,
  maxOrderWon?: number | null,
): SafeOrderQtyEvaluation {
  const safePrincipalWon = clampPrincipalManwon(principalManwon) * 10_000;
  const targetSliceWon = Math.min(
    safePrincipalWon * 0.1,
    typeof maxOrderWon === 'number' && Number.isFinite(maxOrderWon) && maxOrderWon > 0
      ? maxOrderWon
      : safePrincipalWon * 0.1,
  );
  const price =
    typeof referencePrice === 'number' && Number.isFinite(referencePrice) && referencePrice > 0
      ? referencePrice
      : null;
  if (!price) {
    return {
      qty: 1,
      targetSliceWon,
      referencePrice: null,
      estimatedOrderWon: null,
      exceedsTargetSlice: false,
      warningMessage: null,
    };
  }
  const rawQty = Math.floor(targetSliceWon / price);
  const qty = Math.min(10_000, Math.max(1, rawQty));
  const exceedsTargetSlice = price > targetSliceWon;
  const warningMessage = exceedsTargetSlice
    ? `1주 가격(${Math.round(price).toLocaleString('ko-KR')}원)이 선택한 원금 권장 한도(${formatKoreanMoney(targetSliceWon)})를 초과합니다(최소 1주 기준).`
    : null;
  return {
    qty,
    targetSliceWon,
    referencePrice: price,
    estimatedOrderWon: Math.round(price * qty),
    exceedsTargetSlice,
    warningMessage,
  };
}

/**
 * 선택한 원금(만 원), 기준 주가, 1회 최대 주문 한도에 맞춰 안전한 1회 매수 수량(`1 ~ 10000`)을 계산한다.
 */
export function computeSafeOrderQty(
  principalManwon: number,
  referencePrice: number | null | undefined,
  maxOrderWon?: number | null,
): number {
  return evaluateSafeOrderQty(principalManwon, referencePrice, maxOrderWon).qty;
}

/**
 * DEMO 토글 2단계 확인 제출 직전, 서버 최신 상태와 모달 오픈 시점 스냅샷의 일치 여부를 검증한다.
 * 3초 폴링이나 다른 탭에서 전략 상태가 이미 반전되었거나 삭제된 경우 블라인드 토글 호출을 차단한다.
 */
export function validateToggleSnapshotFreshness(
  strategies: readonly Strategy[],
  strategyId: string,
  expectedActive: boolean,
): { ok: true; strategy: Strategy } | { ok: false; message: string } {
  const latest = strategies.find(s => s.id === strategyId);
  if (!latest || latest.active !== expectedActive) {
    return {
      ok: false,
      message:
        '다른 화면에서 전략 상태가 이미 변경되어 요청을 취소했습니다. 최신 상태를 확인한 뒤 다시 시도해 주세요.',
    };
  }
  return { ok: true, strategy: latest };
}

/** `POST /api/strategies` 요청 페이로드 구조 (`strategyInput` 계약과 100% 일치). */
export interface EasyStrategyCreatePayload {
  name: string;
  code: string;
  fast: number;
  slow: number;
  qty: number;
  environment: StrategyEnvironment;
  rule: StrategyRule;
}

/**
 * 초보용 프리셋을 현재 환경(`demo` / `kis-paper`)과 종목 목록, 원금 기준에 맞는
 * `POST /api/strategies` 페이로드로 변환한다.
 */
export function buildPresetStrategyPayload(input: {
  preset: EasyPresetItem;
  environment: StrategyEnvironment;
  principalManwon: number;
  instruments: readonly Instrument[];
  maxOrderWon?: number;
}): {
  payload: EasyStrategyCreatePayload;
  instrumentName: string;
  referencePrice: number | null;
  qtyEvaluation: SafeOrderQtyEvaluation;
} {
  const matched =
    input.instruments.find(inst => inst.code === input.preset.preferredCode) ??
    input.instruments[0] ??
    null;
  const code = matched?.code ?? input.preset.preferredCode;
  const instrumentName = matched?.name ?? input.preset.preferredInstrumentName;
  const referencePrice = matched?.price ?? null;
  const qtyEvaluation = evaluateSafeOrderQty(
    input.principalManwon,
    referencePrice,
    input.maxOrderWon,
  );

  return {
    payload: {
      name: input.preset.name.slice(0, 60),
      code,
      fast: input.preset.fast,
      slow: input.preset.slow,
      qty: qtyEvaluation.qty,
      environment: input.environment,
      rule: input.preset.rule,
    },
    instrumentName,
    referencePrice,
    qtyEvaluation,
  };
}

/** 실시간 `/api/state` 재조회 스냅샷 파싱 결과. */
export interface LiveStateToggleCheckSnapshot {
  readonly strategies: readonly Strategy[];
  readonly halted: boolean;
}

/**
 * 실시간 `GET /api/state` 응답 JSON을 계약(`stateSnapshotSchema`)으로 검증해
 * 토글 사전·사후 확인에 필요한 전략 목록과 긴급정지 상태를 추출한다.
 */
export function parseLiveStateSnapshot(raw: unknown): LiveStateToggleCheckSnapshot | null {
  const parsed = stateSnapshotSchema.safeParse(raw);
  if (!parsed.success) return null;
  return {
    strategies: parsed.data.strategies,
    halted: parsed.data.risk.halted === true,
  };
}

/**
 * 토글 요청 전송 이후 실시간 `GET /api/state` 재조회 결과를 기반으로
 * 실제 서버 상태와 100% 일치하는 피드백 배너 문구를 결정한다.
 * 사후 조회가 실패하면 켜짐/꺼짐을 임의로 단정하지 않고 정직한 재확인 안내를 반환한다.
 */
export function resolvePostToggleBanner(input: {
  strategyId: string;
  strategyName: string;
  expectedActive?: boolean;
  postState: LiveStateToggleCheckSnapshot | null;
}): { tone: 'good' | 'danger'; text: string } {
  if (!input.postState) {
    return {
      tone: 'danger',
      text: '요청을 전송했지만 최신 상태 확인에 실패했습니다. 새로고침해 상태를 확인해 주세요.',
    };
  }
  const latest = input.postState.strategies.find(s => s.id === input.strategyId);
  if (!latest) {
    return {
      tone: 'danger',
      text: `'${input.strategyName}' 전략이 최신 목록에서 확인되지 않았습니다. 새로고침해 상태를 확인해 주세요.`,
    };
  }
  if (input.expectedActive !== undefined && latest.active !== input.expectedActive) {
    return {
      tone: 'danger',
      text: '요청 후 확인한 상태가 예상과 다릅니다. 현재 화면의 최신 상태를 확인해 주세요.',
    };
  }
  return {
    tone: 'good',
    text: latest.active
      ? `'${latest.name}' 전략을 연습용 DEMO에서 켰습니다. (현재 실행 중)`
      : `'${latest.name}' 전략을 안전하게 껐습니다. (현재 꺼짐)`,
  };
}

/** KRX 종목 마스터 조회 상태. */
export type MasterLoadStatus = 'idle' | 'loading' | 'ready' | 'error';

/** `server/http.ts`의 `isEligibleMasterStrategyInstrument`와 동일한 KRX 마스터 적격 기준. */
function isEligibleKisMasterRow(
  row: Pick<MasterInstrument, 'group' | 'tradingHalted' | 'liquidation'> | undefined,
): boolean {
  return Boolean(
    row &&
      row.tradingHalted === false &&
      row.liquidation === false &&
      (row.group === 'ST' || row.group === 'EF'),
  );
}

/**
 * `server/http.ts`의 `validateStrategyEnvironmentAndCode`(`kis-paper` 분기)와 동일한 기준으로
 * 종목 마스터 등재·거래정지·정리매매·제외 여부 및 마스터 로딩·오류 상태를 판정한다.
 */
export function checkKisMasterStrategyEligibility(
  payload: CompatibleContractDto['strategyPayload'],
  availableStateCodes: ReadonlySet<string>,
  masterData?: MasterDataSnapshot | null,
  masterStatus?: MasterLoadStatus,
): { eligible: boolean; reason: string } {
  if (masterStatus !== undefined && masterStatus !== 'ready') {
    if (masterStatus === 'error') {
      return {
        eligible: false,
        reason: '종목 목록을 불러오지 못했습니다. 다시 시도해 주세요.',
      };
    }
    return {
      eligible: false,
      reason: '종목 목록을 불러오는 중입니다. 잠시 후 다시 확인해 주세요.',
    };
  }

  const master = masterData?.instruments ?? [];
  const removed = masterData?.removed ?? [];

  if (isPortfolioRule(payload.rule)) {
    const codes = portfolioCodes(payload.rule);
    if (
      master.length === 0 ||
      !codes.every(code => {
        if (removed.some(r => r.code === code)) return false;
        return isEligibleKisMasterRow(master.find(row => row.code === code));
      })
    ) {
      return {
        eligible: false,
        reason:
          '다종목 구성 종목 중 KRX 종목 마스터에 없거나 거래 제한 종목이 있어 바로 등록할 수 없습니다. 전문가 스튜디오에서 세부 설정을 확인하세요.',
      };
    }
    return { eligible: true, reason: 'KIS 모의계좌에 바로 등록할 수 있습니다.' };
  }

  if (removed.some(r => r.code === payload.code)) {
    return {
      eligible: false,
      reason: `대상 종목(${payload.code})은 종목 마스터에서 제외되어 KIS 모의계좌에 등록할 수 없습니다. 전문가 스튜디오에서 종목을 변경해 주세요.`,
    };
  }

  const masterRow = master.find(row => row.code === payload.code);
  if (masterRow) {
    if (!isEligibleKisMasterRow(masterRow)) {
      return {
        eligible: false,
        reason: `대상 종목(${payload.code})은 거래정지·정리매매 또는 비대상 구분이어서 KIS 모의계좌에 등록할 수 없습니다. 전문가 스튜디오에서 확인하세요.`,
      };
    }
    return { eligible: true, reason: 'KIS 모의계좌에 바로 등록할 수 있습니다.' };
  }

  if (master.length === 0) {
    const isCore28 = (DEFAULT_SYNC_UNIVERSE_CODES as readonly string[]).includes(payload.code);
    if (!availableStateCodes.has(payload.code) && !isCore28) {
      return {
        eligible: false,
        reason: `대상 종목(${payload.code})은 종목 마스터가 아직 준비되지 않았거나 미지원 종목이어서 바로 등록할 수 없습니다. 전문가 스튜디오에서 확인하세요.`,
      };
    }
    return { eligible: true, reason: 'KIS 모의계좌에 바로 등록할 수 있습니다.' };
  }

  if (!availableStateCodes.has(payload.code)) {
    return {
      eligible: false,
      reason: `대상 종목(${payload.code})은 KRX 종목 마스터에 등재되지 않아 KIS 모의계좌에 바로 등록할 수 없습니다. 전문가 스튜디오에서 확인하세요.`,
    };
  }
  return { eligible: true, reason: 'KIS 모의계좌에 바로 등록할 수 있습니다.' };
}

/**
 * 연구실 승격 후보의 `compatibleContractDto`가 현재 선택한 환경(`demo` / `kis-paper`)에서
 * 바로 `POST /api/strategies`로 등록 가능한지 판정한다.
 */
export function checkCandidateRegistrationEligibility(
  dto: CompatibleContractDto | null | undefined,
  environment: StrategyEnvironment,
  availableDemoCodes: ReadonlySet<string>,
  masterData?: MasterDataSnapshot | null,
  masterStatus?: MasterLoadStatus,
): {
  canRegister: boolean;
  switchToKisSuggested: boolean;
  reason: string;
} {
  if (!dto) {
    return {
      canRegister: false,
      switchToKisSuggested: false,
      reason: '자동 변환 규격이 없는 고급 연구 전략입니다. 전문가 스튜디오에서 세부 설정을 확인하세요.',
    };
  }
  const payload = dto.strategyPayload;
  const kisEligibility = checkKisMasterStrategyEligibility(
    payload,
    availableDemoCodes,
    masterData,
    masterStatus,
  );
  if (environment === 'kis-paper') {
    return {
      canRegister: kisEligibility.eligible,
      switchToKisSuggested: false,
      reason: kisEligibility.reason,
    };
  }
  // DEMO 환경: 종가 전용 규칙(`assertCloseOnly`) + DEMO 종목 목록 포함 여부 확인
  if (isPortfolioRule(payload.rule)) {
    return {
      canRegister: false,
      switchToKisSuggested: kisEligibility.eligible,
      reason: kisEligibility.eligible
        ? '여러 종목 분산 전략은 연습용 DEMO 대신 KIS 모의계좌에서 등록할 수 있습니다.'
        : kisEligibility.reason,
    };
  }
  if (payload.overlay?.chandelier || payload.overlay?.volatilityParity) {
    return {
      canRegister: false,
      switchToKisSuggested: kisEligibility.eligible,
      reason: kisEligibility.eligible
        ? '고가·저가 기반 보호 규칙이 포함되어 있어 KIS 모의계좌에서 등록할 수 있습니다.'
        : kisEligibility.reason,
    };
  }
  const catalogEntry = STRATEGY_CATALOG[payload.rule.kind];
  if (!catalogEntry || catalogEntry.environments.demo === false) {
    return {
      canRegister: false,
      switchToKisSuggested: kisEligibility.eligible,
      reason: kisEligibility.eligible
        ? '이 전략은 일봉 고가·저가·거래량이 필요해 KIS 모의계좌에서 등록할 수 있습니다.'
        : kisEligibility.reason,
    };
  }
  if (payload.rule.kind === 'ma_crossover' && payload.rule.minRelativeVolume) {
    return {
      canRegister: false,
      switchToKisSuggested: kisEligibility.eligible,
      reason: kisEligibility.eligible
        ? '거래량 조건이 포함되어 있어 KIS 모의계좌에서 등록할 수 있습니다.'
        : kisEligibility.reason,
    };
  }
  if (availableDemoCodes.size > 0 && !availableDemoCodes.has(payload.code)) {
    return {
      canRegister: false,
      switchToKisSuggested: kisEligibility.eligible,
      reason: kisEligibility.eligible
        ? `대상 종목(${payload.code})은 연습용 DEMO 목록에 없어 KIS 모의계좌에서 등록할 수 있습니다.`
        : kisEligibility.reason,
    };
  }
  return {
    canRegister: true,
    switchToKisSuggested: false,
    reason: '연습용 DEMO에 바로 등록할 수 있습니다.',
  };
}

/**
 * `compatibleContractDto`를 현재 환경에 맞는 `POST /api/strategies` 페이로드로 만든다.
 */
export function buildCandidateCreatePayload(
  dto: CompatibleContractDto,
  environment: StrategyEnvironment,
  principalManwon: number,
  instruments: readonly Instrument[],
  maxOrderWon?: number,
): Record<string, unknown> {
  const base = dto.strategyPayload;
  const matched = instruments.find(inst => inst.code === base.code);
  const qty = matched
    ? computeSafeOrderQty(principalManwon, matched.price, maxOrderWon)
    : Math.min(10_000, Math.max(1, Math.round(base.qty || 1)));
  const payload: Record<string, unknown> = {
    name: base.name.trim().slice(0, 60) || '연구실 추천 전략',
    code: base.code,
    fast: base.fast,
    slow: base.slow,
    qty,
    environment,
    rule: base.rule,
  };
  if (environment === 'kis-paper' && !isPortfolioRule(base.rule) && base.overlay) {
    payload.overlay = base.overlay;
  }
  return payload;
}

/** 내 전략 카드 표시용 가공 모델. */
export interface EasyMyStrategyCardModel {
  readonly strategy: Strategy;
  readonly instrumentName: string;
  readonly easyTitle: string;
  readonly style: EasyStrategyStyle;
  readonly styleLabel: string;
  readonly scoreResult: BalancedScoreResult;
  readonly simulation: PrincipalSimulationSummary;
  readonly threeLines: EasyThreeLineExplanation;
  readonly oneLiner: string;
  readonly hasExecutionProblem: boolean;
}

/** 내 전략 목록을 카드 모델로 변환한다. */
export function buildMyStrategyCardModels(input: {
  strategies: readonly Strategy[];
  environment: StrategyEnvironment;
  instruments: readonly Instrument[];
  principalManwon: number;
  riskHalted: boolean;
}): EasyMyStrategyCardModel[] {
  const filtered = input.strategies.filter(
    s => (s.environment ?? 'demo') === input.environment,
  );
  return filtered.map(strategy => {
    const inst = input.instruments.find(i => i.code === strategy.code);
    const instrumentName = inst?.name ?? strategy.code;
    const { meta, threeLines } = describeOperationalStrategyEasy(strategy);
    const recentEval = strategy.evaluations?.[0];
    const hasExecutionProblem = Boolean(
      recentEval &&
        (recentEval.status === 'blocked' ||
          recentEval.status === 'rejected' ||
          recentEval.status === 'unknown'),
    );
    // 운영 전략 자체에 실측 수익률·낙폭 표본이 없으므로 수치 날조 없이 건전성/가동 상태만 판정
    const scoreResult = computeBalancedScore({
      returnPct: null,
      maxDrawdownPct: null,
      riskHalted: input.riskHalted,
      hasExecutionProblem,
      isActive: strategy.active,
    });
    const simulation = simulatePrincipalTranslation(input.principalManwon, null, null);
    return {
      strategy,
      instrumentName,
      easyTitle: meta.easyTitle,
      style: meta.style,
      styleLabel: EASY_STYLE_LABELS[meta.style],
      scoreResult,
      simulation,
      threeLines,
      oneLiner: meta.oneLiner,
      hasExecutionProblem,
    };
  });
}

/** 연구실 검증 통과 추천 후보 카드 표시용 가공 모델. */
export interface EasyCandidateCardModel {
  readonly id: string;
  readonly genomeId: string;
  readonly displayName: string;
  readonly style: EasyStrategyStyle;
  readonly styleLabel: string;
  readonly verifiedLabel: string;
  readonly isFullyEligible: boolean;
  readonly scoreResult: BalancedScoreResult;
  readonly simulation: PrincipalSimulationSummary;
  readonly oneLiner: string;
  readonly threeLines: EasyThreeLineExplanation;
  readonly candidate: ResearchCandidateRecord | null;
  readonly genome: ResearchGenomeRecord | null;
  readonly registration: {
    readonly canRegister: boolean;
    readonly switchToKisSuggested: boolean;
    readonly reason: string;
  };
  readonly expertMetrics: {
    readonly totalReturnPct: number | null;
    readonly maxDrawdownPct: number | null;
    readonly sharpe: number | null;
    readonly dsr: number | null;
    readonly psr: number | null;
    readonly wfoPositiveRatio: number | null;
    readonly winRate: number | null;
    readonly profitFactor: number | null;
    readonly roundTrips: number | null;
    readonly hardGatesPassed: boolean | null;
    readonly guardrailsCount: number;
  };
  readonly targetTab: 'arena' | 'genomes' | 'validation';
}

/**
 * `/api/research/candidates`와 `/api/research/genomes` 데이터를 결합해
 * 검증을 통과한 추천 전략을 균형형 100점 점수 순으로 정렬한다.
 */
export function buildEasyCandidateCardModels(input: {
  candidates: readonly ResearchCandidateRecord[];
  genomes: readonly ResearchGenomeRecord[];
  principalManwon: number;
  environment: StrategyEnvironment;
  availableDemoCodes: ReadonlySet<string>;
  riskHalted: boolean;
  masterData?: MasterDataSnapshot | null;
  masterStatus?: MasterLoadStatus;
}): EasyCandidateCardModel[] {
  const genomeMap = new Map<string, ResearchGenomeRecord>();
  for (const g of input.genomes) {
    genomeMap.set(g.genomeId, g);
  }

  const seenGenomeIds = new Set<string>();
  const cards: EasyCandidateCardModel[] = [];

  // 1) 승격 적격 검증 통과 후보 (`candidate.eligible === true`) 우선
  const eligibleCandidates = input.candidates.filter(c => c.eligible);
  for (const candidate of eligibleCandidates) {
    if (seenGenomeIds.has(candidate.genomeId)) continue;
    seenGenomeIds.add(candidate.genomeId);
    const genomeRec = genomeMap.get(candidate.genomeId) ?? null;
    const signal = genomeRec?.genome.signal ?? candidate.compatibleContractDto?.rule;
    const meta = getSignalEasyMeta(signal?.kind);
    const metrics = genomeRec?.latestMetrics?.metrics ?? null;
    const returnPct =
      typeof metrics?.totalReturnPct === 'number' && Number.isFinite(metrics.totalReturnPct)
        ? metrics.totalReturnPct
        : null;
    const maxDrawdownPct = normalizeDrawdownPct(metrics?.maxDrawdown, 'ratio');
    const wfoPositiveRatio =
      typeof genomeRec?.wfo?.oosPositiveFoldRatio === 'number' &&
      Number.isFinite(genomeRec.wfo.oosPositiveFoldRatio)
        ? genomeRec.wfo.oosPositiveFoldRatio
        : typeof genomeRec?.latestMetrics?.oosPositiveFoldRatio === 'number'
          ? genomeRec.latestMetrics.oosPositiveFoldRatio
          : null;

    const scoreResult = computeBalancedScore({
      returnPct,
      maxDrawdownPct,
      sharpe: metrics?.sharpe ?? null,
      hardGatesPassed: genomeRec?.latestMetrics?.hardGatesPassed ?? true,
      eligible: true,
      oosPositiveFoldRatio: wfoPositiveRatio,
      sampleDays: metrics?.sampleDays ?? null,
      roundTrips: metrics?.independentRoundTrips ?? null,
      riskHalted: input.riskHalted,
    });
    const style = classifyStrategyStyle(meta.style, maxDrawdownPct);
    const simulation = simulatePrincipalTranslation(
      input.principalManwon,
      returnPct,
      maxDrawdownPct,
    );
    const threeLines = translateRuleOrSignalToThreeLines(signal, {
      overlay: candidate.compatibleContractDto?.overlay,
      guardrails: genomeRec?.genome.risk?.unconstrained ? [] : genomeRec?.genome.risk?.rules,
    });
    const registration = checkCandidateRegistrationEligibility(
      candidate.compatibleContractDto,
      input.environment,
      input.availableDemoCodes,
      input.masterData,
      input.masterStatus,
    );

    cards.push({
      id: candidate.id,
      genomeId: candidate.genomeId,
      displayName: candidate.compatibleContractDto?.strategyPayload.name?.trim() || meta.easyTitle,
      style,
      styleLabel: EASY_STYLE_LABELS[style],
      verifiedLabel: '연구실 검증 통과',
      isFullyEligible: true,
      scoreResult,
      simulation,
      oneLiner: meta.oneLiner,
      threeLines,
      candidate,
      genome: genomeRec,
      registration,
      expertMetrics: {
        totalReturnPct: returnPct,
        maxDrawdownPct,
        sharpe: typeof metrics?.sharpe === 'number' && Number.isFinite(metrics.sharpe) ? metrics.sharpe : null,
        dsr: typeof metrics?.dsrCumulative === 'number' && Number.isFinite(metrics.dsrCumulative) ? metrics.dsrCumulative : null,
        psr: typeof metrics?.psr === 'number' && Number.isFinite(metrics.psr) ? metrics.psr : null,
        wfoPositiveRatio,
        winRate: typeof metrics?.winRate === 'number' && Number.isFinite(metrics.winRate) ? metrics.winRate : null,
        profitFactor: typeof metrics?.profitFactor === 'number' && Number.isFinite(metrics.profitFactor) ? metrics.profitFactor : null,
        roundTrips: typeof metrics?.independentRoundTrips === 'number' ? metrics.independentRoundTrips : null,
        hardGatesPassed: genomeRec?.latestMetrics?.hardGatesPassed ?? true,
        guardrailsCount: genomeRec?.genome.risk?.unconstrained
          ? 0
          : (genomeRec?.genome.risk?.rules?.length ?? 0),
      },
      targetTab: 'arena',
    });
  }

  // 2) 적격 승격 후보 외에 기본 안전 기준(hardGatesPassed)을 통과한 연구실 상위 전략 보조 노출
  for (const genomeRec of input.genomes) {
    if (seenGenomeIds.has(genomeRec.genomeId)) continue;
    if (genomeRec.latestMetrics?.hardGatesPassed !== true) continue;
    seenGenomeIds.add(genomeRec.genomeId);

    const linkedCandidate =
      input.candidates.find(c => c.genomeId === genomeRec.genomeId) ?? null;
    const signal = genomeRec.genome.signal;
    const meta = getSignalEasyMeta(signal.kind);
    const metrics = genomeRec.latestMetrics.metrics;
    const returnPct =
      typeof metrics?.totalReturnPct === 'number' && Number.isFinite(metrics.totalReturnPct)
        ? metrics.totalReturnPct
        : null;
    const maxDrawdownPct = normalizeDrawdownPct(metrics?.maxDrawdown, 'ratio');
    const wfoPositiveRatio =
      typeof genomeRec.wfo?.oosPositiveFoldRatio === 'number' &&
      Number.isFinite(genomeRec.wfo.oosPositiveFoldRatio)
        ? genomeRec.wfo.oosPositiveFoldRatio
        : typeof genomeRec.latestMetrics.oosPositiveFoldRatio === 'number'
          ? genomeRec.latestMetrics.oosPositiveFoldRatio
          : null;

    const scoreResult = computeBalancedScore({
      returnPct,
      maxDrawdownPct,
      sharpe: metrics?.sharpe ?? null,
      hardGatesPassed: true,
      eligible: linkedCandidate?.eligible ?? false,
      oosPositiveFoldRatio: wfoPositiveRatio,
      sampleDays: metrics?.sampleDays ?? null,
      roundTrips: metrics?.independentRoundTrips ?? null,
      riskHalted: input.riskHalted,
    });
    const style = classifyStrategyStyle(meta.style, maxDrawdownPct);
    const simulation = simulatePrincipalTranslation(
      input.principalManwon,
      returnPct,
      maxDrawdownPct,
    );
    const threeLines = translateRuleOrSignalToThreeLines(signal, {
      guardrails: genomeRec.genome.risk?.unconstrained ? [] : genomeRec.genome.risk?.rules,
    });
    const registration = checkCandidateRegistrationEligibility(
      linkedCandidate?.compatibleContractDto ?? null,
      input.environment,
      input.availableDemoCodes,
      input.masterData,
      input.masterStatus,
    );

    cards.push({
      id: linkedCandidate?.id ?? `genome-${genomeRec.genomeId}`,
      genomeId: genomeRec.genomeId,
      displayName: meta.easyTitle,
      style,
      styleLabel: EASY_STYLE_LABELS[style],
      verifiedLabel: '1차 안전 검증 통과',
      isFullyEligible: false,
      scoreResult,
      simulation,
      oneLiner: meta.oneLiner,
      threeLines,
      candidate: linkedCandidate,
      genome: genomeRec,
      registration,
      expertMetrics: {
        totalReturnPct: returnPct,
        maxDrawdownPct,
        sharpe: typeof metrics?.sharpe === 'number' && Number.isFinite(metrics.sharpe) ? metrics.sharpe : null,
        dsr: typeof metrics?.dsrCumulative === 'number' && Number.isFinite(metrics.dsrCumulative) ? metrics.dsrCumulative : null,
        psr: typeof metrics?.psr === 'number' && Number.isFinite(metrics.psr) ? metrics.psr : null,
        wfoPositiveRatio,
        winRate: typeof metrics?.winRate === 'number' && Number.isFinite(metrics.winRate) ? metrics.winRate : null,
        profitFactor: typeof metrics?.profitFactor === 'number' && Number.isFinite(metrics.profitFactor) ? metrics.profitFactor : null,
        roundTrips: typeof metrics?.independentRoundTrips === 'number' ? metrics.independentRoundTrips : null,
        hardGatesPassed: true,
        guardrailsCount: genomeRec.genome.risk?.unconstrained
          ? 0
          : (genomeRec.genome.risk?.rules?.length ?? 0),
      },
      targetTab: 'genomes',
    });
  }

  // 적격 후보 우선 -> 균형형 점수 내림차순 -> ID 오름차순(결정적 정렬)
  return cards.sort((a, b) => {
    if (a.isFullyEligible !== b.isFullyEligible) return a.isFullyEligible ? -1 : 1;
    const scoreA = a.scoreResult.score ?? -1;
    const scoreB = b.scoreResult.score ?? -1;
    if (scoreA !== scoreB) return scoreB - scoreA;
    return a.id.localeCompare(b.id);
  });
}

/** AI 비교 스냅샷에서 초보자용 시장 참고 1줄 요약을 추출한다(없으면 null). */
export function summarizeHeadToHeadEasy(
  view: AiAlphaHeadToHeadView | null | undefined,
  principalManwon: number,
): string | null {
  if (!view?.available || !view.snapshot) return null;
  const snap = view.snapshot;
  const rows = snap.headToHead ?? [];
  const bestAi = rows
    .filter(r => r.category === 'ai' && r.costMultiplier === 1 && typeof r.totalReturnPct === 'number')
    .sort((a, b) => (b.totalReturnPct ?? -Infinity) - (a.totalReturnPct ?? -Infinity))[0];
  const bench =
    typeof snap.benchmark069500TotalReturn1xPct === 'number' &&
    Number.isFinite(snap.benchmark069500TotalReturn1xPct)
      ? snap.benchmark069500TotalReturn1xPct
      : null;

  if (!bestAi || typeof bestAi.totalReturnPct !== 'number') return null;
  const safePrincipalWon = clampPrincipalManwon(principalManwon) * 10_000;
  const aiProfit = Math.round((safePrincipalWon * bestAi.totalReturnPct) / 100);
  const benchPart =
    bench !== null
      ? ` · 코스피200 단순 보유 ${formatKoreanMoney(Math.round((safePrincipalWon * bench) / 100), { signed: true })}`
      : '';
  return `참고(과거 비교 실험): ${formatKoreanMoney(safePrincipalWon)} 기준 상위 AI 모델 ${formatKoreanMoney(aiProfit, { signed: true })}${benchPart}`;
}
