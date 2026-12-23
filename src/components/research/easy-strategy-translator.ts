/**
 * 쉬운 전략(`/strategies-easy`) 전용 일상 한국어 번역기 순수 모듈.
 * - 연구실 20종 신호(`SignalSpec['kind']`)와 운영 전략 16종 규칙(단일 11종 + 다종목 5종)을
 *   빠짐없이 일상 한국어(쉬운 이름 · 1줄 요약 · 3줄 매매 원리)로 번역한다.
 * - 카드 앞면에는 전문 퀀트 용어를 노출하지 않으며, 상세 패널 접힘 영역용 쉬운 용어 사전을 함께 제공한다.
 */
import type { Strategy, StrategyEvaluation } from '../../../shared/model.ts';
import type { PortfolioRule } from '../../../shared/portfolio-rules.ts';
import type { ExitOverlay, StrategyRule } from '../../../shared/strategy-rules.ts';
import type {
  AdaptiveGuardrailRule,
  SignalSpec,
  StrategyFamily,
} from '../../../shared/quant/types.ts';
import type {
  PaperFeedbackResponse,
  PaperFeedbackSessionDto,
} from './research-api.ts';

/** 초보자용 전략 성격 분류(안정형 · 균형형 · 적극형). */
export type EasyStrategyStyle = 'stable' | 'balanced' | 'aggressive';

/** 성격 분류 한국어 라벨. */
export const EASY_STYLE_LABELS: Readonly<Record<EasyStrategyStyle, string>> = {
  stable: '안정형',
  balanced: '균형형',
  aggressive: '적극형',
};

/** 성격 분류 쉬운 1줄 설명. */
export const EASY_STYLE_DESCRIPTIONS: Readonly<Record<EasyStrategyStyle, string>> = {
  stable: '큰 손실을 줄이고 천천히 꾸준히 지키는 흐름을 우선합니다.',
  balanced: '수익 기회와 손실 방어를 고르게 맞추는 무난한 방식입니다.',
  aggressive: '움직임이 빠른 구간을 노려 더 높은 수익을 기대하되 출렁임도 큽니다.',
};

/** 카드 앞면에 노출하면 안 되는 전문 퀀트 원문 용어 목록(테스트 검증용). */
export const FORBIDDEN_CARD_FRONT_JARGON: readonly string[] = [
  'Plane R',
  'DSR',
  'PSR',
  'Purged WFO',
  'Ablation',
  'Pareto',
  'Genome',
  'N_cumulative',
];

/** 운영 전략 16종 규칙 키 목록(단일 규칙 11종 + 다종목 자산배분 5종). */
export const OPERATIONAL_RULE_KINDS: readonly (StrategyRule['kind'] | PortfolioRule['kind'])[] = [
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
  'dual_momentum',
  'faber_gtaa',
  'krx_sector_rs',
  'clenow_momentum',
  'price_regime',
];

/** 연구실 20종 신호 키 목록(운영 16종 + P1 알파 3종 + 앙상블 1종). */
export const ALL_SIGNAL_KINDS: readonly SignalSpec['kind'][] = [
  ...OPERATIONAL_RULE_KINDS,
  'ts_momentum',
  'zscore_reversion',
  'ibs_reversion',
  'ensemble',
];

/** 3줄 매매 원리 번역 결과. */
export interface EasyThreeLineExplanation {
  /** 1줄: 핵심 아이디어 */
  coreIdea: string;
  /** 2줄: 언제 사는지 */
  buyCondition: string;
  /** 3줄: 언제 팔고 어떻게 지키는지 */
  sellAndSafety: string;
  /** 참고 주의 장세 */
  caution: string;
}

/** 신호·규칙별 기본 일상어 번역 메타데이터. */
export interface SignalTranslationMeta {
  readonly kind: SignalSpec['kind'];
  readonly easyTitle: string;
  readonly style: EasyStrategyStyle;
  readonly oneLiner: string;
  readonly threeLines: EasyThreeLineExplanation;
}

/** 20종 연구 신호 및 16종 운영 규칙 전체의 일상 한국어 번역 사전. */
export const SIGNAL_EASY_TRANSLATIONS: Readonly<Record<SignalSpec['kind'], SignalTranslationMeta>> = {
  ma_crossover: {
    kind: 'ma_crossover',
    easyTitle: '평균 주가 흐름 따라가기',
    style: 'balanced',
    oneLiner: '최근 주가 흐름이 길게 본 평균을 위로 넘으면 사고, 꺾이면 팝니다.',
    threeLines: {
      coreIdea: '최근 주가 평균과 긴 기간 평균을 비교해 상승 흐름이 시작될 때만 올라탑니다.',
      buyCondition: '짧은 기간 평균 가격이 긴 기간 평균 가격을 위로 넘어설 때 매수합니다.',
      sellAndSafety: '짧은 평균 가격이 다시 긴 평균 아래로 내려오면 흐름이 꺾였다고 보고 매도합니다.',
      caution: '방향 없이 오르내리기만 하는 장세에서는 매매가 잦아질 수 있습니다.',
    },
  },
  donchian_breakout: {
    kind: 'donchian_breakout',
    easyTitle: '최근 고점 돌파 올라타기',
    style: 'balanced',
    oneLiner: '거래가 활발해지며 최근 가장 높았던 가격을 넘으면 사고, 저점이 깨지면 팝니다.',
    threeLines: {
      coreIdea: '강한 매수세로 최근 가격 천장을 뚫는 종목의 상승세를 따라가는 방식입니다.',
      buyCondition: '거래량이 평소보다 늘어나면서 최근 일정 기간 최고가를 돌파하면 매수합니다.',
      sellAndSafety: '주가가 최근 일정 기간 최저가 아래로 내려오면 추세가 끝났다고 보고 매도합니다.',
      caution: '고점을 뚫자마자 바로 되밀리는 속임수 구간에서는 손실이 날 수 있습니다.',
    },
  },
  volatility_breakout: {
    kind: 'volatility_breakout',
    easyTitle: '하루 상승 돌파 짧게 노리기',
    style: 'aggressive',
    oneLiner: '장중 주가가 어제 움직임의 일정 폭을 힘차게 넘으면 사고, 다음 장 초반에 정리합니다.',
    threeLines: {
      coreIdea: '하루 동안 강한 상승 탄력이 붙는 순간만 짧게 먹고 빠르게 빠져나오는 전략입니다.',
      buyCondition: '상승 흐름 안에서 당일 주가가 출발가보다 어제 변동폭의 일정 비율 이상 오르면 매수합니다.',
      sellAndSafety: '정한 보유 기간이 지나면 다음 거래일 장 시작 가격에 정리해 밤사이 위험을 줄입니다.',
      caution: '장중에 올랐다가 마감 전에 힘없이 밀리는 날이 많으면 성과가 흔들릴 수 있습니다.',
    },
  },
  rsi2_pullback: {
    kind: 'rsi2_pullback',
    easyTitle: '잠깐 크게 빠졌을 때 반등 노리기',
    style: 'aggressive',
    oneLiner: '큰 흐름은 오르는 중인데 며칠 새 과하게 내렸을 때 사서, 반등하면 바로 팝니다.',
    threeLines: {
      coreIdea: '장기 상승 중인 종목이 일시적으로 너무 빨리 떨어졌을 때 되돌림 반등을 노립니다.',
      buyCondition: '큰 추세가 위를 향하는 상태에서 최근 며칠 하락 강도가 크게 높아지면 매수합니다.',
      sellAndSafety: '단기 평균 가격을 회복하거나 정한 최대 보유 기간이 지나면 즉시 매도합니다.',
      caution: '잠깐의 눌림이 아니라 본격적인 하락장 시작이면 반등이 늦어질 수 있습니다.',
    },
  },
  macd_momentum: {
    kind: 'macd_momentum',
    easyTitle: '상승 탄력이 붙을 때 올라타기',
    style: 'balanced',
    oneLiner: '주가의 상승 속도가 다시 빨라지는 전환점에 사고, 힘이 빠지면 팝니다.',
    threeLines: {
      coreIdea: '단기 흐름과 중기 흐름의 벌어짐을 살펴 상승 가속도가 붙는 시점을 포착합니다.',
      buyCondition: '하락세가 멈추고 상승 탄력 지표가 플러스로 돌아서는 순간 매수합니다.',
      sellAndSafety: '상승 탄력이 꺾여 마이너스로 바뀌면 수익을 지키기 위해 매도합니다.',
      caution: '박스권 횡보장에서는 탄력 방향이 자주 바뀌어 작은 손실이 반복될 수 있습니다.',
    },
  },
  adx_dmi_trend: {
    kind: 'adx_dmi_trend',
    easyTitle: '뚜렷한 대세 상승만 골라 타기',
    style: 'balanced',
    oneLiner: '사는 힘이 확실히 강하고 추세가 뚜렷할 때만 들어가고, 파는 힘이 세지면 나옵니다.',
    threeLines: {
      coreIdea: '방향이 모호한 장은 쉬고, 힘 있는 상승 추세가 확인된 구간만 선별해 참여합니다.',
      buyCondition: '매수 힘이 매도 힘보다 우세하고 추세 강도까지 함께 높아질 때 매수합니다.',
      sellAndSafety: '매도 힘이 매수 힘을 앞지르면 추세가 약해졌다고 판단해 매도합니다.',
      caution: '추세가 이미 꽤 진행된 뒤에 신호가 나와 초입 수익을 일부 놓칠 수 있습니다.',
    },
  },
  bollinger_squeeze: {
    kind: 'bollinger_squeeze',
    easyTitle: '조용히 모였다가 위로 터질 때 매수',
    style: 'aggressive',
    oneLiner: '주가가 좁은 폭에 갇혀 힘을 모으다 거래량과 함께 위로 뚫으면 삽니다.',
    threeLines: {
      coreIdea: '변동 폭이 유난히 좁아진 뒤에는 큰 방향 움직임이 나온다는 성질을 활용합니다.',
      buyCondition: '가격 폭이 최근 중 가장 좁게 모인 뒤 거래량이 늘며 상단선을 뚫으면 매수합니다.',
      sellAndSafety: '주가가 가격대의 중심 평균선 아래로 내려오면 흐름 종료로 보고 매도합니다.',
      caution: '위로 뚫는 척하다 다시 가격대 안으로 돌아오면 손실이 생길 수 있습니다.',
    },
  },
  ttm_squeeze: {
    kind: 'ttm_squeeze',
    easyTitle: '에너지 응축 후 상승 출발 포착',
    style: 'aggressive',
    oneLiner: '가격 흔들림이 꾹 눌려 있다가 풀리며 위쪽으로 힘차게 출발할 때 삽니다.',
    threeLines: {
      coreIdea: '두 가지 가격 변동 밴드가 겹쳐 에너지가 응축됐다가 풀리는 돌파 시점을 찾습니다.',
      buyCondition: '응축 상태가 풀리면서 상승 방향 힘이 커지기 시작하면 매수합니다.',
      sellAndSafety: '상승 힘이 두 번 연속 약해지거나 하락으로 돌아서면 빠르게 매도합니다.',
      caution: '돌파 직후 변동성이 커지지 않고 멈추면 기대한 추세가 이어지지 않을 수 있습니다.',
    },
  },
  bollinger_percent_b: {
    kind: 'bollinger_percent_b',
    easyTitle: '가격 바닥권 반등 신호 잡기',
    style: 'stable',
    oneLiner: '평소 가격대 맨 아래까지 내려갔다가 고개를 들기 시작할 때 사서 중간쯤에서 팝니다.',
    threeLines: {
      coreIdea: '과하게 눌린 바닥권에서 반등이 시작되는 순간을 확인하고 무리 없이 중간 구간에서 챙깁니다.',
      buyCondition: '가격대 하단에 닿을 만큼 많이 떨어진 뒤 종가가 반등하고 과매도 조건이 맞으면 매수합니다.',
      sellAndSafety: '주가가 평소 가격대의 목표 회복 위치까지 올라오면 욕심내지 않고 매도합니다.',
      caution: '악재로 계속 떨어지는 하락 추세에서는 바닥이 더 낮아질 수 있습니다.',
    },
  },
  low_volume_pullback: {
    kind: 'low_volume_pullback',
    easyTitle: '거래량 줄어든 숨 고르기 후 재상승',
    style: 'balanced',
    oneLiner: '오르던 종목이 적은 거래량으로 잠깐 쉬었다가 다시 전날 고점을 넘으면 삽니다.',
    threeLines: {
      coreIdea: '큰 매도세 없이 잠깐 쉬어가는 건강한 눌림목이 끝나는 지점을 노리는 전략입니다.',
      buyCondition: '상승 추세 중 거래량이 뚝 줄며 며칠 쉬다가 양봉으로 전날 고가를 넘으면 매수합니다.',
      sellAndSafety: '단기 추세선이나 쉬어가던 구간의 최저가가 깨지면 손실을 막기 위해 매도합니다.',
      caution: '평소 거래가 너무 적은 종목에서는 거래량 감소 신호가 부정확할 수 있습니다.',
    },
  },
  disparity_reversion: {
    kind: 'disparity_reversion',
    easyTitle: '평균보다 너무 빠졌을 때 회복 노리기',
    style: 'stable',
    oneLiner: '평균 가격보다 지나치게 멀어질 만큼 떨어졌다가 반등할 때 사고, 평균 근처에서 팝니다.',
    threeLines: {
      coreIdea: '주가가 평균 가격에서 너무 크게 벗어나면 다시 평균 쪽으로 돌아오려는 성질을 이용합니다.',
      buyCondition: '최근 평균 대비 일정 비율 이하로 과하게 떨어지고 장중 저점에서 반등 마감하면 매수합니다.',
      sellAndSafety: '평균 가격 근처까지 회복하면 익절하고, 정한 손절 비율에 닿으면 손실을 끊습니다.',
      caution: '다음 날 장 시작 가격이 손절 기준보다 낮게 출발하면 예상보다 손실이 커질 수 있습니다.',
    },
  },
  ts_momentum: {
    kind: 'ts_momentum',
    easyTitle: '꾸준히 오르는 추세 이어 타기',
    style: 'balanced',
    oneLiner: '최근 여러 주 동안 상승 흐름이 뚜렷한 종목을 골라 흔들림 크기에 맞춰 투자합니다.',
    threeLines: {
      coreIdea: '일정 기간 꾸준히 오른 자산은 당분간 오름세를 이어갈 가능성이 높다는 원리를 씁니다.',
      buyCondition: '직전 며칠의 흔들림을 제외하고 최근 누적 수익률이 기준 이상 플러스일 때 매수합니다.',
      sellAndSafety: '상승 흐름이 기준 아래로 식으면 매도하고, 변동성이 커질수록 투자 비중을 줄입니다.',
      caution: '추세가 갑자기 반전되는 급락장에서는 대응이 한 박자 늦을 수 있습니다.',
    },
  },
  zscore_reversion: {
    kind: 'zscore_reversion',
    easyTitle: '평소 범위 밖 과도한 하락 반등 노리기',
    style: 'balanced',
    oneLiner: '평소 가격 흔들림 범위를 벗어나 지나치게 떨어졌을 때 사서 제자리로 돌아오면 팝니다.',
    threeLines: {
      coreIdea: '최근 평균과 변동 폭을 기준으로 가격이 비정상적으로 싸진 순간을 통계적으로 찾습니다.',
      buyCondition: '큰 흐름이 유지되는 가운데 주가가 평소 범위 아래로 크게 이탈하면 매수합니다.',
      sellAndSafety: '주가가 평소 평균 수준으로 되돌아오면 매도하고, 더 깊게 이탈하면 손절로 방어합니다.',
      caution: '기업 실적 변화 등으로 가격 기준 자체가 내려가면 평균 복귀가 늦어질 수 있습니다.',
    },
  },
  ibs_reversion: {
    kind: 'ibs_reversion',
    easyTitle: '장중 저점 마감 뒤 단기 반등 노리기',
    style: 'aggressive',
    oneLiner: '상승 흐름 종목이 하루 중 거의 바닥 가격으로 마감했을 때 사서 짧은 반등을 노립니다.',
    threeLines: {
      coreIdea: '하루 변동 폭 안에서 유난히 바닥 근처로 끝난 날 다음 거래일에 반등하는 경향을 활용합니다.',
      buyCondition: '장기 상승 추세 종목이 당일 고가·저가 대비 맨 아래 구간에서 마감하면 매수합니다.',
      sellAndSafety: '하루 중 높은 구간에서 마감하거나 정한 보유 기한이 지나면 빠르게 정리합니다.',
      caution: '단기 매매가 잦아질 수 있어 수수료와 세금 영향을 꼭 함께 봐야 합니다.',
    },
  },
  ensemble: {
    kind: 'ensemble',
    easyTitle: '여러 신호가 함께 찬성할 때만 매매',
    style: 'stable',
    oneLiner: '한 가지 기준만 믿지 않고 여러 매매 신호가 동시에 동의할 때만 움직입니다.',
    threeLines: {
      coreIdea: '서로 다른 성격의 전략 신호 여러 개를 합쳐 점수를 매겨 헛신호를 줄이는 방식입니다.',
      buyCondition: '구성된 여러 신호의 가중 합계 점수가 정한 기준을 넘을 때만 매수합니다.',
      sellAndSafety: '합계 점수가 기준 아래로 내려가거나 시장이 불안해지면 비중을 줄이고 매도합니다.',
      caution: '여러 신호가 동시에 맞기까지 기다리므로 거래 기회가 적을 수 있습니다.',
    },
  },
  dual_momentum: {
    kind: 'dual_momentum',
    easyTitle: '강한 자산 집중 + 약하면 안전자산 대피',
    style: 'stable',
    oneLiner: '여러 자산 중 가장 잘 오른 자산에 투자하고, 모두 약하면 안전자산이나 현금으로 지킵니다.',
    threeLines: {
      coreIdea: '상대적으로 강한 자산만 고르되, 시장 전체가 약하면 안전자산으로 대피해 손실을 줄입니다.',
      buyCondition: '정기 점검일에 최근 수익률이 플러스이면서 가장 높은 자산을 선택해 담습니다.',
      sellAndSafety: '모든 후보 자산이 마이너스 흐름이면 안전자산이나 현금으로 옮겨 방어합니다.',
      caution: '시장이 빠르게 오르내릴 때 점검 주기와 엇갈리면 수익이 덜 나올 수 있습니다.',
    },
  },
  faber_gtaa: {
    kind: 'faber_gtaa',
    easyTitle: '상승장 자산만 분산 보유하기',
    style: 'stable',
    oneLiner: '장기 평균 가격 위에 있는 자산만 나눠 담고, 아래로 내려간 자산은 안전자산으로 바꿉니다.',
    threeLines: {
      coreIdea: '긴 평균 가격선 위에서는 보유하고 아래에서는 쉬는 단순한 규칙으로 큰 폭락을 피합니다.',
      buyCondition: '정기 점검일에 장기 평균선 위에 있는 자산들을 골고루 나눠 매수합니다.',
      sellAndSafety: '장기 평균선 아래로 내려간 자산 비중은 안전자산이나 현금으로 옮겨 지킵니다.',
      caution: '평균선 근처에서 주가가 오래 맴돌면 사고파는 횟수가 늘어날 수 있습니다.',
    },
  },
  krx_sector_rs: {
    kind: 'krx_sector_rs',
    easyTitle: '요즘 가장 강한 국내 업종 골라 담기',
    style: 'balanced',
    oneLiner: '국내 여러 업종 중 최근 수익과 고점 유지력이 좋은 상위 업종만 골라 투자합니다.',
    threeLines: {
      coreIdea: '주도 업종에 자금이 몰리는 특성을 이용해 강한 업종으로 주기적으로 갈아탑니다.',
      buyCondition: '최근 수익률이 플러스이고 고점 근처를 잘 지키는 상위 업종을 한도 내에서 담습니다.',
      sellAndSafety: '조건에 맞는 강한 업종이 없으면 무리하지 않고 안전자산이나 현금으로 대피합니다.',
      caution: '주도 업종이 급하게 바뀔 때는 교체 시점에 일시적 손실이 날 수 있습니다.',
    },
  },
  clenow_momentum: {
    kind: 'clenow_momentum',
    easyTitle: '꾸준한 우상향 자산에 흔들림 맞춰 분산',
    style: 'balanced',
    oneLiner: '들쑥날쑥하지 않고 매끈하게 오르는 자산을 고르되, 변동이 큰 종목은 비중을 줄여 담습니다.',
    threeLines: {
      coreIdea: '단순 수익률뿐 아니라 얼마나 안정적으로 올랐는지까지 따져 상위 자산을 선정합니다.',
      buyCondition: '장기 추세가 상승이고 꾸준한 우상향 점수가 높은 상위 자산을 변동성에 반비례해 담습니다.',
      sellAndSafety: '상승 추세를 만족하는 자산이 없으면 안전자산이나 현금으로 자산을 보호합니다.',
      caution: '갑작스러운 시장 충격이 오면 우상향 자산들도 함께 흔들릴 수 있습니다.',
    },
  },
  price_regime: {
    kind: 'price_regime',
    easyTitle: '시장 분위기에 맞춰 투자 비중 자동 조절',
    style: 'stable',
    oneLiner: '시장이 차분하게 오를 땐 적극 투자하고, 흔들림이 커지거나 꺾이면 자동으로 비중을 줄입니다.',
    threeLines: {
      coreIdea: '시장 추세와 변동성 크기를 날씨처럼 살펴 맑을 때만 크게 투자하는 방어형 배분 전략입니다.',
      buyCondition: '기준 자산이 장기 평균선 위이고 연간 변동성이 안정 범위 안이면 목표 비중대로 투자합니다.',
      sellAndSafety: '변동성이 커지면 투자 비중을 줄이고, 장기 평균선 아래로 내려가면 안전자산·현금으로 대피합니다.',
      caution: '급반등 초반에는 안전 확인을 거치느라 비중 확대가 다소 느릴 수 있습니다.',
    },
  },
};

/** 상세 패널 접힘 영역(`전문가 수치 보기`)용 전문 용어 쉬운 사전. */
export interface EasyGlossaryItem {
  readonly key: string;
  readonly label: string;
  readonly title: string;
  readonly content: string;
}

export const EASY_EXPERT_GLOSSARY: Readonly<Record<string, EasyGlossaryItem>> = {
  totalReturnPct: {
    key: 'totalReturnPct',
    label: '누적 수익률',
    title: '과거 검증 누적 수익률',
    content: '과거 데이터에서 처음 넣은 원금 대비 최종 자산이 몇 % 늘거나 줄었는지 보여줍니다. 미래 수익을 보장하지 않습니다.',
  },
  maxDrawdown: {
    key: 'maxDrawdown',
    label: '최대 낙폭 (MDD)',
    title: '최대 낙폭(가장 크게 빠진 폭)',
    content: '가장 높았던 자산 시점에서 바닥까지 최대 몇 % 떨어졌는지 뜻합니다. 숫자가 작을수록 마음이 덜 흔들리는 전략입니다.',
  },
  sharpe: {
    key: 'sharpe',
    label: '샤프 비율',
    title: '위험 대비 수익 효율(샤프 비율)',
    content: '같은 흔들림(변동성)을 감수했을 때 수익을 얼마나 알차게 냈는지 나타냅니다. 보통 1.0 이상이면 양호한 편으로 봅니다.',
  },
  dsr: {
    key: 'dsr',
    label: 'DSR (우연 배제 점수)',
    title: '여러 번 시험해도 우연이 아닐 확률(DSR)',
    content: '전략을 수백 번 고치다 우연히 좋아 보인 것인지 걸러내는 통계 점수입니다. 1에 가까울수록 우연일 가능성이 낮습니다.',
  },
  psr: {
    key: 'psr',
    label: 'PSR (성과 신뢰도)',
    title: '수익 효율 신뢰 확률(PSR)',
    content: '관측된 성과가 단순 운이 아니라 실제 실력일 확률을 0~100%로 나타냅니다.',
  },
  wfo: {
    key: 'wfo',
    label: '전진 검증 통과율 (WFO)',
    title: '미래 구간 반복 시험 통과율(Purged WFO)',
    content: '과거 구간으로 전략을 고른 뒤 보지 않았던 다음 기간에 적용했을 때 수익이 난 비율입니다. 높을수록 새 장세에서도 버틸 가능성이 큽니다.',
  },
  winRate: {
    key: 'winRate',
    label: '승률',
    title: '이익 거래 비율(승률)',
    content: '사고판 전체 거래 중 수익으로 끝난 거래의 비율입니다. 승률이 조금 낮아도 이길 때 크게 먹으면 좋은 전략일 수 있습니다.',
  },
  profitFactor: {
    key: 'profitFactor',
    label: '손익비 (PF)',
    title: '총 이익 ÷ 총 손실(Profit Factor)',
    content: '잃은 돈 합계 대비 번 돈 합계가 몇 배인지 보여줍니다. 1.0보다 커야 수수료를 빼고 이익이 남습니다.',
  },
  guardrails: {
    key: 'guardrails',
    label: '안전장치 (가드레일)',
    title: '자동 손실 방어 장치',
    content: '손절선·추적 손절·연속 손실 휴식처럼 큰 손실을 막기 위해 전략에 붙어 있는 보호 규칙입니다.',
  },
};

/** 가드레일 종류 15종을 쉬운 한국어 1구절로 바꾼다. */
export function translateGuardrailPlain(guardrail: AdaptiveGuardrailRule): string {
  const p = guardrail.params ?? {};
  switch (guardrail.kind) {
    case 'stop_pct':
      return `매수가 대비 ${p.pct ?? 7}% 하락 시 자동 손절`;
    case 'stop_atr':
      return `최근 가격 흔들림의 ${p.atrMult ?? 2.5}배 하락 시 손절`;
    case 'trailing_chandelier':
      return `고점 대비 변동폭 ${p.atrMult ?? 3}배 내려오면 수익 지키기 매도`;
    case 'time_stop':
      return `최대 ${p.maxBars ?? 20}거래일 보유 후 자동 정리`;
    case 'portfolio_daily_loss':
      return `하루 손실이 ${p.pct ?? 3}%를 넘으면 당일 신규 진입 중지`;
    case 'drawdown_throttle':
      return `누적 손실 폭이 커지면 투자 비중 자동 축소`;
    case 'max_concurrent':
      return `동시 보유 종목 수 최대 ${p.maxPositions ?? 4}개 제한`;
    case 'max_weight':
      return `한 종목 최대 비중 ${p.maxWeightPct ?? 40}% 제한`;
    case 'vol_target':
      return `목표 연 변동성(${p.targetAnnualVolPct ?? 15}%)에 맞춰 투자 비중 자동 조절`;
    case 'regime_block':
      return '시장이 하락 국면일 때 신규 매수 보류';
    case 'liquidity_cap':
      return '거래대금이 충분한 범위 안에서만 매매';
    case 'gap_block':
      return `장 시작 급등락 시 무리한 진입 건너뛰기`;
    case 'limit_proximity_block':
      return '상·하한가 근처 과열 구간 신규 진입 차단';
    case 'loss_streak_cooldown':
      return `${p.maxStreak ?? 3}번 연속 손실 시 ${p.cooldownBars ?? 5}거래일 휴식`;
    case 'max_trades_per_day':
      return `하루 최대 매매 횟수 ${p.maxTrades ?? 3}회 제한`;
  }
}

/**
 * 전략 규칙(`StrategyRule | PortfolioRule`) 또는 연구 신호(`SignalSpec`)의 실제 파라미터를 녹여
 * 일상 한국어 3줄 원리(핵심 아이디어 · 매수 조건 · 매도/안전장치)를 생성한다.
 */
export function translateRuleOrSignalToThreeLines(
  input: StrategyRule | PortfolioRule | SignalSpec | undefined,
  options?: {
    fallbackFast?: number;
    fallbackSlow?: number;
    overlay?: ExitOverlay;
    guardrails?: readonly AdaptiveGuardrailRule[];
  },
): EasyThreeLineExplanation {
  const kind: SignalSpec['kind'] = input?.kind ?? 'ma_crossover';
  const base = SIGNAL_EASY_TRANSLATIONS[kind].threeLines;
  let buyCondition = base.buyCondition;
  let sellAndSafety = base.sellAndSafety;

  if (!input) {
    const fast = options?.fallbackFast ?? 5;
    const slow = options?.fallbackSlow ?? 20;
    buyCondition = `최근 ${fast}봉 평균 가격이 ${slow}봉 평균 가격을 위로 넘어설 때 매수합니다.`;
    sellAndSafety = `최근 ${fast}봉 평균 가격이 ${slow}봉 평균 가격 아래로 내려오면 매도합니다.`;
  } else {
    switch (input.kind) {
      case 'ma_crossover':
        buyCondition = `최근 ${input.fast}봉 평균 가격이 ${input.slow}봉 평균 가격을 위로 넘어설 때 매수합니다.${input.regimePeriod ? ` (단, ${input.regimePeriod}봉 장기 상승 흐름일 때만)` : ''}`;
        sellAndSafety = `최근 ${input.fast}봉 평균 가격이 ${input.slow}봉 평균 가격 아래로 내려오면 매도합니다.`;
        break;
      case 'donchian_breakout':
        buyCondition = `거래량이 평소보다 늘며 최근 ${input.entryLookback}봉 최고가를 넘으면 매수합니다.`;
        sellAndSafety = `주가가 최근 ${input.exitLookback}봉 최저가 아래로 내려오면 매도합니다.`;
        break;
      case 'volatility_breakout':
        buyCondition = `${input.trendMaPeriod}일 상승 흐름에서 당일 가격이 어제 변동폭의 일부(${input.useAdaptiveNoise ? '자동 조절 비율' : `${Math.round(input.k * 100)}%`}) 이상 오르면 매수합니다.`;
        sellAndSafety = `${input.holdDays}거래일 보유 뒤 다음 장 시작 가격에 자동 정리합니다.`;
        break;
      case 'rsi2_pullback':
        buyCondition = `${input.longTrendMa}일 장기 상승 흐름 중 최근 ${input.rsiPeriod}일 하락이 과도해지면 매수합니다.`;
        sellAndSafety = `최근 ${input.exitShortMa}일 평균 가격을 회복하거나 최대 ${input.maxHoldingDays}거래일이 지나면 매도합니다.`;
        break;
      case 'macd_momentum':
        buyCondition = `${input.fastPeriod}일·${input.slowPeriod}일 흐름 차이를 바탕으로 상승 탄력이 플러스로 전환할 때 매수합니다.${input.requireZeroLineAbove ? ' (상승 추세 구간 한정)' : ''}`;
        sellAndSafety = '상승 탄력이 꺾여 마이너스로 돌아서면 수익 보호를 위해 매도합니다.';
        break;
      case 'adx_dmi_trend':
        buyCondition = `최근 ${input.diPeriod}봉 기준 사는 힘이 강하고 추세 강도가 ${input.adxThreshold} 이상 올라갈 때 매수합니다.`;
        sellAndSafety = '파는 힘이 사는 힘을 앞지르면 추세 종료로 보고 매도합니다.';
        break;
      case 'bollinger_squeeze':
        buyCondition = `최근 ${input.squeezeLookback}봉 중 가격 폭이 가장 좁게 모인 뒤 거래량 증가와 함께 ${input.period}봉 상단을 뚫으면 매수합니다.`;
        sellAndSafety = `주가가 ${input.period}봉 중심 평균선 아래로 내려오면 매도합니다.`;
        break;
      case 'ttm_squeeze':
        buyCondition = `${input.period}봉 가격대 응축이 풀리며 상승 방향 힘이 커지기 시작하면 매수합니다.`;
        sellAndSafety = '상승 힘이 2봉 연속 약해지거나 하락으로 돌아서면 매도합니다.';
        break;
      case 'bollinger_percent_b':
        buyCondition = `${input.bbPeriod}봉 가격대 하단까지 내려간 뒤 반등이 시작되고 과매도 신호가 확인되면 매수합니다.`;
        sellAndSafety = `가격대 안에서 목표 회복 위치(${Math.round(input.exitPercentB * 100)}%) 이상 돌아오면 매도합니다.`;
        break;
      case 'low_volume_pullback':
        buyCondition = `${input.trendFastMa}·${input.trendSlowMa}일 상승 추세 중 거래량이 줄어든 ${input.pullbackDays}일 숨 고르기 뒤 전날 고가를 넘으면 매수합니다.`;
        sellAndSafety = `${input.trendFastMa}일 단기 흐름이나 쉬어가던 구간의 최저가가 깨지면 매도합니다.`;
        break;
      case 'disparity_reversion':
        buyCondition = `${input.maPeriod}일 평균 대비 ${input.buyDisparity}% 이하로 과하게 떨어졌다가 반등 마감하면 매수합니다.`;
        sellAndSafety = `평균 대비 ${input.sellDisparity}%까지 회복하면 익절하고, 매수가 대비 ${input.stopLossPct}% 하락 시 손절합니다.`;
        break;
      case 'ts_momentum':
        buyCondition = `최근 ${input.lookbackDays}거래일(직전 ${input.skipDays}일 제외) 상승 흐름이 플러스일 때 변동성에 맞춰 매수합니다.`;
        sellAndSafety = `상승 흐름이 약해지면 매도하며, 목표 연 변동성 ${input.targetAnnualVolPct}% 안팎으로 비중을 조절합니다.`;
        break;
      case 'zscore_reversion':
        buyCondition = `${input.trendMaPeriod}일 흐름을 보며 최근 ${input.lookback}봉 평소 범위 아래로 크게 이탈하면 매수합니다.`;
        sellAndSafety = `평소 평균 가격대 근처로 돌아오면 매도하고${input.stopZ ? ', 더 크게 밀리면 손절로 방어합니다.' : ' 손실 확대를 살핍니다.'}`;
        break;
      case 'ibs_reversion':
        buyCondition = `${input.trendMaPeriod}일 상승 추세 종목이 하루 가격 폭의 아래 ${Math.round(input.entryIbs * 100)}% 구간에서 마감하면 매수합니다.`;
        sellAndSafety = `하루 가격 폭의 위 ${Math.round(input.exitIbs * 100)}% 이상으로 회복하거나 최대 ${input.maxHoldDays}거래일 뒤 매도합니다.`;
        break;
      case 'ensemble':
        buyCondition = `${input.members.length}개 신호의 의견을 종합해 찬성 점수가 기준을 넘을 때만 매수합니다.`;
        sellAndSafety = '종합 점수가 기준 아래로 내려가면 매도하고, 시장 흔들림에 따라 비중을 조절합니다.';
        break;
      case 'dual_momentum':
        buyCondition = `${input.rebalanceDays}거래일마다 후보 ${input.assets.length}종 중 최근 ${input.lookbackDays}일 수익률이 가장 좋은 플러스 자산에 투자합니다.`;
        sellAndSafety = `모두 마이너스면 ${input.safeAsset ? `안전자산(${input.safeAsset})` : '현금'}으로 대피해 손실을 줄입니다.`;
        break;
      case 'faber_gtaa':
        buyCondition = `${input.rebalanceDays}거래일마다 후보 ${input.assets.length}종 중 ${input.smaPeriod}일 평균선 위에 있는 자산만 나눠 담습니다.`;
        sellAndSafety = `평균선 아래로 내려간 자산 비중은 ${input.safeAsset ? `안전자산(${input.safeAsset})` : '현금'}으로 옮겨 보관합니다.`;
        break;
      case 'krx_sector_rs':
        buyCondition = `${input.rebalanceDays}거래일마다 최근 ${input.rsLookbackDays}일 기준 가장 강한 상위 ${input.topK}개 업종을 종목당 최대 ${input.maxWeightPct}% 이내로 담습니다.`;
        sellAndSafety = `강한 업종이 없으면 ${input.safeAsset ? `안전자산(${input.safeAsset})` : '현금'}으로 안전하게 대기합니다.`;
        break;
      case 'clenow_momentum':
        buyCondition = `${input.rebalanceDays}거래일마다 ${input.regimeSmaPeriod}일 상승 추세이면서 최근 ${input.regressionDays}일간 꾸준히 오른 상위 ${input.topK}종에 분산 투자합니다.`;
        sellAndSafety = `흔들림이 큰 종목은 비중을 줄이고, 조건에 맞는 자산이 없으면 ${input.safeAsset ? `안전자산(${input.safeAsset})` : '현금'}으로 대피합니다.`;
        break;
      case 'price_regime':
        buyCondition = `${input.rebalanceDays}거래일마다 ${input.trendSmaPeriod}일 추세와 최근 ${input.volLookback}일 변동성(한도 ${input.maxAnnualVolPct}%)이 안정적일 때 투자합니다.`;
        sellAndSafety = `흔들림이 커지면 투자 비중을 ${input.cautionExposurePct}%로 줄이고, 추세가 꺾이면 ${input.safeAsset ? `안전자산(${input.safeAsset})` : '현금'}으로 대피합니다.`;
        break;
    }
  }

  // 추가 안전장치(오버레이·가드레일) 안내 병합
  const safetyNotes: string[] = [];
  if (options?.overlay?.chandelier) {
    safetyNotes.push(
      `고점 대비 변동폭 ${options.overlay.chandelier.atrMultiplier}배 내려오면 자동 추적 손절`,
    );
  }
  if (options?.overlay?.volatilityParity) {
    safetyNotes.push(
      `목표 연 변동성 ${options.overlay.volatilityParity.targetAnnualVolPct}% 기준 수량 조절`,
    );
  }
  if (options?.guardrails?.length) {
    for (const g of options.guardrails.slice(0, 2)) {
      safetyNotes.push(translateGuardrailPlain(g));
    }
    if (options.guardrails.length > 2) {
      safetyNotes.push(`외 보호 규칙 ${options.guardrails.length - 2}건 추가 적용`);
    }
  }
  if (safetyNotes.length > 0) {
    sellAndSafety = `${sellAndSafety} 안전장치: ${safetyNotes.join(', ')}.`;
  }

  return {
    coreIdea: base.coreIdea,
    buyCondition,
    sellAndSafety,
    caution: base.caution,
  };
}

/** 신호 종류에 맞는 쉬운 이름과 1줄 요약을 반환한다. */
export function getSignalEasyMeta(kind: SignalSpec['kind'] | undefined): SignalTranslationMeta {
  return SIGNAL_EASY_TRANSLATIONS[kind ?? 'ma_crossover'];
}

/** 전략 패밀리를 쉬운 한국어 분류명으로 번역한다. */
export function translateFamilyEasy(family: StrategyFamily): string {
  switch (family) {
    case 'single_rule':
      return '한 종목 집중 규칙';
    case 'portfolio_allocation':
      return '여러 종목 분산 배분';
    case 'p1_alpha':
      return '데이터 패턴 포착형';
    case 'ensemble':
      return '여러 신호 종합형';
  }
}

/** 슬라이드 패널에 표시할 시간순 매수·매도/평가 타임라인 항목. */
export interface EasyTimelineEntry {
  readonly id: string;
  readonly timestamp: string;
  readonly badgeLabel: string;
  readonly badgeTone: 'good' | 'caution' | 'danger' | 'neutral';
  readonly headline: string;
  readonly detail: string;
}

/** 내 전략의 최근 평가(`StrategyEvaluation[]`)를 쉬운 한국어 타임라인으로 변환한다. */
export function buildStrategyEvaluationTimeline(
  evaluations: readonly StrategyEvaluation[] | undefined,
): EasyTimelineEntry[] {
  if (!evaluations?.length) return [];
  return evaluations.slice(0, 15).map((ev, idx) => {
    const signalKo =
      ev.signal === 'buy' ? '매수 신호' : ev.signal === 'sell' ? '매도 신호' : '지켜보기(대기)';
    let badgeLabel = '확인';
    let badgeTone: EasyTimelineEntry['badgeTone'] = 'neutral';
    switch (ev.status) {
      case 'accepted':
        badgeLabel = ev.signal === 'buy' ? '모의 매수 접수' : ev.signal === 'sell' ? '모의 매도 접수' : '주문 접수';
        badgeTone = 'good';
        break;
      case 'hold':
        badgeLabel = '조건 대기';
        badgeTone = 'neutral';
        break;
      case 'blocked':
        badgeLabel = '안전장치 차단';
        badgeTone = 'caution';
        break;
      case 'rejected':
        badgeLabel = '주문 거부';
        badgeTone = 'danger';
        break;
      case 'unknown':
        badgeLabel = '결과 확인 필요';
        badgeTone = 'danger';
        break;
      case 'sending':
        badgeLabel = '전송 중';
        badgeTone = 'caution';
        break;
    }
    const cleanReason = ev.reason?.trim()
      ? ev.reason.trim()
      : ev.signal === 'hold'
        ? '아직 매수·매도 조건이 맞지 않아 기다렸습니다.'
        : `${signalKo}를 확인했습니다.`;
    return {
      id: ev.event || `eval-${idx}`,
      timestamp: ev.at,
      badgeLabel,
      badgeTone,
      headline: `${signalKo} · ${badgeLabel}`,
      detail: cleanReason,
    };
  });
}

/** `/api/research/paper-feedback` 마감 세션 기록을 쉬운 타임라인 항목으로 변환한다. */
export function buildPaperFeedbackTimeline(
  feedback: PaperFeedbackResponse | null | undefined,
): EasyTimelineEntry[] {
  if (!feedback || feedback.state !== 'ok' || !feedback.recentSessions?.length) {
    return [];
  }
  return feedback.recentSessions.slice(0, 10).map((session: PaperFeedbackSessionDto, idx) => {
    const pnlText =
      typeof session.pnlAmount === 'number' && Number.isFinite(session.pnlAmount)
        ? `${session.pnlAmount >= 0 ? '+' : '-'}${Math.abs(Math.round(session.pnlAmount)).toLocaleString('ko-KR')}원`
        : '손익 집계 대기';
    const pctText =
      typeof session.pnlPct === 'number' && Number.isFinite(session.pnlPct)
        ? ` (${session.pnlPct >= 0 ? '+' : ''}${session.pnlPct.toFixed(2)}%)`
        : '';
    const tone: EasyTimelineEntry['badgeTone'] =
      session.completeness !== 'complete'
        ? 'caution'
        : typeof session.pnlAmount === 'number' && session.pnlAmount < 0
          ? 'caution'
          : 'good';
    return {
      id: `paper-session-${session.day}-${idx}`,
      timestamp: session.day,
      badgeLabel: session.completeness === 'complete' ? '모의 장 마감 기록' : '부분 기록',
      badgeTone: tone,
      headline: `${session.day} 모의매매 · 매수 ${session.filledBuyCount}건 · 매도 ${session.filledSellCount}건`,
      detail: `당일 모의 손익 ${pnlText}${pctText} (총 주문 ${session.ordersCount}건)`,
    };
  });
}

/** 전략 객체에서 규칙/신호 메타와 3줄 원리를 한 번에 추출한다. */
export function describeOperationalStrategyEasy(strategy: Strategy): {
  meta: SignalTranslationMeta;
  threeLines: EasyThreeLineExplanation;
} {
  const kind: SignalSpec['kind'] = strategy.rule?.kind ?? 'ma_crossover';
  const meta = getSignalEasyMeta(kind);
  const threeLines = translateRuleOrSignalToThreeLines(strategy.rule, {
    fallbackFast: strategy.fast,
    fallbackSlow: strategy.slow,
    overlay: strategy.overlay,
  });
  return { meta, threeLines };
}
