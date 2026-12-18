/**
 * Alpha AB v1 사전 등록형 모의 전진 검증(Slice 1) — 동결 설정·해시 체인·보조 기업행위(C2)·게이트 판정 타입 및 정규화 해시 모듈.
 *
 * 안전·경계 불변식:
 * 1. 주문·정정·취소·잔고 API 및 네트워크 호출 0건 (`process` / `fetch` / 기기 시계 `Date.now`·`new Date` 호출 0건).
 * 2. 기존 `shared/quant/corporate-actions.ts`의 공유 enum을 침범하지 않고(`C2`), 표준 verified 이벤트를 읽기 전용 수용하며
 *    전진 검증 전용 보조 이벤트(`ForwardPaperAuxEvent`: `etf_distribution`, `delisting`, `merger_terms`, `share_listing_or_pay_schedule`)를 분리 정의한다.
 * 3. 모든 동결 설정은 UTF-16 코드유닛 키 정렬 직렬화(`canonicalJsonSha256`)로 `configFreezeSha256`에 봉인된다.
 */
import { createHash } from 'node:crypto';
import {
  compareAsciiLex,
  type CorporateActionEventRecord,
  type CorporateActionSourceKind,
} from '../quant/corporate-actions.ts';
import type { ResearchDailyBar } from './alpha-2024-2026-types.ts';
import type { EtfTaxCategory, ResearchInstrumentKind } from './alpha-2024-2026-universe.ts';

/** 해시 체인 최초 레코드(`seq === 1`)의 직전 해시 상수. */
export const FORWARD_CHAIN_GENESIS_PREV_SHA256 = '0'.repeat(64);

/** 사전 등록 설정 스키마 및 규칙 버전. */
export const ALPHA_FORWARD_PAPER_VERSION_ID = 'alpha-ab-v1-r2';

/** 듀얼 마찰 슬리피지 티어(기본 5bp / 악천후 주 판정 10bp). */
export const FORWARD_SLIPPAGE_TIERS = [5, 10] as const;
export type ForwardSlippageBps = (typeof FORWARD_SLIPPAGE_TIERS)[number];

/** 실제 가상 계좌로 체결·현금을 보유하는 단위 원장 식별자 (8종). */
export const FORWARD_ACTUAL_PORTFOLIO_IDS = [
  'sleeve_a_b5a_top4_fixed2022',
  'sleeve_b_a1b_pension_spot98',
  'shadow_b_a1b_full110',
  'shadow_single_general_38_5',
  'shadow_irp_70pct',
  'shadow_a_top3_exploratory',
  'bm1_kodex200_bh',
  'bm2_tiger_spx_bh',
] as const;
export type ForwardActualPortfolioId = (typeof FORWARD_ACTUAL_PORTFOLIO_IDS)[number];

/** 무이체 2계좌 합산 뷰를 포함한 전체 보고 원장 식별자 (10종). */
export const FORWARD_PORTFOLIO_IDS = [
  'sleeve_a_b5a_top4_fixed2022',
  'sleeve_b_a1b_pension_spot98',
  'combined_ab_50_50_pension',
  'shadow_b_a1b_full110',
  'shadow_single_general_38_5',
  'shadow_irp_70pct',
  'shadow_a_top3_exploratory',
  'bm1_kodex200_bh',
  'bm2_tiger_spx_bh',
  'bm3_two_account_no_transfer',
] as const;
export type ForwardPortfolioId = (typeof FORWARD_PORTFOLIO_IDS)[number];

/** AI Alpha 무주문 전진검증(Shadow/Paper-Forward) 3트랙 식별자 (`krx_stock_s`, `krx_etf_e`, `dual_ab`). */
export const FORWARD_AI_ALPHA_TRACK_IDS = ['krx_stock_s', 'krx_etf_e', 'dual_ab'] as const;
export type ForwardAiAlphaTrackId = (typeof FORWARD_AI_ALPHA_TRACK_IDS)[number];

/**
 * 18:15 무주문 전진검증 기본 활성 AI Alpha 트랙 (`item:783`: 트랙 E `krx_etf_e` 공식 보류에 따라 트랙 S 단독 `krx_stock_s` 고정).
 */
export const DEFAULT_FORWARD_AI_ALPHA_ACTIVE_TRACK_IDS: readonly ForwardAiAlphaTrackId[] =
  Object.freeze(['krx_stock_s']);

/** AI Alpha 전진검증 트랙별 고정 포트폴리오 식별자(기존 8/10종과 별도 네임스페이스 유지). */
export const FORWARD_AI_ALPHA_PORTFOLIO_IDS: Readonly<Record<ForwardAiAlphaTrackId, string>> =
  Object.freeze({
    krx_stock_s: 'ai_alpha_krx_stock_s',
    krx_etf_e: 'ai_alpha_krx_etf_e',
    dual_ab: 'ai_alpha_dual_ab',
  });

/** AI Alpha 트랙 승격 상태(무주문 전진검증은 `research_only`에서도 허용되며 `paper_probation` 승격 가드는 완화하지 않음). */
export type ForwardAiAlphaTrackStatus = 'research_only' | 'candidate' | 'paper_probation';

/** 사전 등록(동결)되는 AI Alpha 전진검증 트랙 메타데이터. */
export interface ForwardAiAlphaTrackRegistration {
  readonly trackId: ForwardAiAlphaTrackId;
  readonly portfolioId?: string;
  readonly artifactId: string;
  readonly datasetDigest: string;
  readonly horizonDays: number;
  readonly gate1Passed: boolean;
  readonly status: ForwardAiAlphaTrackStatus;
  /** 절대 불변: AI Alpha 전진검증은 무주문(shadowOnly: true)만 허용. */
  readonly shadowOnly: true;
  /** 초기 가상 자본금(원, 미지정 시 stock=sleeveA, etf=sleeveB, dual_ab=sleeveA+sleeveB). */
  readonly initialCapitalWon?: number;
  /** `dual_ab` 결합 시 주식(`krx_stock_s`) / ETF(`krx_etf_e`) 비중(기본 0.5 / 0.5). */
  readonly weightShareA?: number;
  readonly weightShareB?: number;
}

/** 정규화·동결 완료된 AI Alpha 전진검증 트랙 설정. */
export interface FrozenForwardAiAlphaTrackRegistration {
  readonly trackId: ForwardAiAlphaTrackId;
  readonly portfolioId: string;
  readonly artifactId: string;
  readonly datasetDigest: string;
  readonly horizonDays: number;
  readonly gate1Passed: boolean;
  readonly status: ForwardAiAlphaTrackStatus;
  readonly shadowOnly: true;
  readonly initialCapitalWon: number;
  readonly weightShareA?: number;
  readonly weightShareB?: number;
}

/** `INTENT_SEALED`에 해시체인 봉인되는 AI Alpha 트랙별 당일 종가 기준 목표 비중. */
export interface ForwardAiAlphaTrackIntent {
  readonly trackId: ForwardAiAlphaTrackId;
  readonly portfolioId: string;
  readonly artifactId: string;
  readonly datasetDigest: string;
  readonly status: ForwardAiAlphaTrackStatus;
  readonly gate1Passed: boolean;
  readonly shadowOnly: true;
  /** PR #510 MJ-1 / PR #512 R2-2: 스냅샷 기준일(`YYYY-MM-DD`). 봉인 `signalDate`와 정확히 일치해야 한다. */
  readonly asOfDate?: string;
  /** PR #512 MN-1b: 봉인 원천 `latest-scores.json` 전체 내용(`ledgerRef` 제외 정본)의 Canonical JSON SHA-256(64hex). */
  readonly snapshotSha256?: string;
  /** PR #512 §1-1: 상류 AI 스냅샷 격리/누락으로 당일 보유 유지(`targetWeights: null`) 봉인된 사유. */
  readonly skipReason?: string;
  /** `null`이면 비리밸런싱 보유 유지, `{}`이면 전량 현금, 그 외 종목별 목표 비중(`0..1`, 합 `<= 1`). */
  readonly targetWeights: Readonly<Record<string, number>> | null;
  readonly regimeProbs?: readonly number[];
  readonly regimeLabels?: readonly string[];
}

/** AI Alpha 무주문 전진검증 개별 보유 포지션(익일 실제 `raw` 시가 정산 전용). */
export interface ForwardAiAlphaTrackPositionState {
  readonly code: string;
  readonly qty: number;
  readonly avgCostWon: number;
  readonly lastRawCloseWon: number;
  readonly marketValueWon: number;
}

/** AI Alpha 무주문 전진검증 단위 슬리피지 티어 원장 스냅샷. */
export interface ForwardAiAlphaTrackLedgerState {
  readonly trackId: ForwardAiAlphaTrackId;
  readonly portfolioId: string;
  readonly slippageBps: ForwardSlippageBps;
  readonly initialCapitalWon: number;
  readonly cashWon: number;
  readonly marketValueWon: number;
  readonly equityWon: number;
  readonly peakEquityWon: number;
  readonly totalReturnPct: number;
  readonly drawdownPct: number;
  readonly maxDrawdownPct: number;
  readonly cumFeeWon: number;
  readonly cumSellTxTaxWon: number;
  readonly cumSlippageWon: number;
  readonly positions: Readonly<Record<string, ForwardAiAlphaTrackPositionState>>;
  readonly tradeCount: number;
}

/** AI Alpha 무주문 전진검증 익일 `raw` 시가 체결 기록(실주문 0건, KIS 무접촉). */
export interface ForwardAiAlphaTrackTradeRecord {
  readonly trackId: ForwardAiAlphaTrackId;
  readonly portfolioId: string;
  readonly execDate: string;
  readonly slippageBps: ForwardSlippageBps;
  readonly code: string;
  readonly side: 'buy' | 'sell';
  readonly qty: number;
  readonly rawOpenPrice: number;
  readonly execPrice: number;
  readonly grossWon: number;
  readonly feeWon: number;
  readonly taxWon: number;
  readonly slippageWon: number;
}

/** `SETTLEMENT_SEALED`에 해시체인 봉인되는 AI Alpha 트랙별 정산 결과. */
export interface ForwardAiAlphaTrackSettlement {
  readonly trackId: ForwardAiAlphaTrackId;
  readonly portfolioId: string;
  readonly artifactId: string;
  readonly datasetDigest: string;
  readonly status: ForwardAiAlphaTrackStatus;
  readonly gate1Passed: boolean;
  readonly shadowOnly: true;
  readonly state5bp?: ForwardAiAlphaTrackLedgerState;
  readonly state10bp?: ForwardAiAlphaTrackLedgerState;
  readonly trades: readonly ForwardAiAlphaTrackTradeRecord[];
}

/** 동결된 종목 코드·명칭 엔트리. */
export interface FrozenSymbolIdentity {
  readonly code: string;
  readonly name: string;
}

/** Stage 3-8 실측 동결: 2022년 연간 중앙값 거래대금 상위 40개 국내 보통주 영구 고정 목록 (`#1 삼성전자` ~ `#40 S-Oil`). */
export const FROZEN_2022_TOP40_STOCK_SPECS: readonly FrozenSymbolIdentity[] = Object.freeze([
  { code: '005930', name: '삼성전자' },
  { code: '000660', name: 'SK하이닉스' },
  { code: '373220', name: 'LG에너지솔루션' },
  { code: '035420', name: 'NAVER' },
  { code: '006400', name: '삼성SDI' },
  { code: '051910', name: 'LG화학' },
  { code: '035720', name: '카카오' },
  { code: '005380', name: '현대차' },
  { code: '066970', name: '엘앤에프' },
  { code: '247540', name: '에코프로비엠' },
  { code: '000270', name: '기아' },
  { code: '011070', name: 'LG이노텍' },
  { code: '034020', name: '두산에너빌리티' },
  { code: '005490', name: 'POSCO홀딩스' },
  { code: '066570', name: 'LG전자' },
  { code: '096770', name: 'SK이노베이션' },
  { code: '009150', name: '삼성전기' },
  { code: '068270', name: '셀트리온' },
  { code: '105560', name: 'KB금융' },
  { code: '323410', name: '카카오뱅크' },
  { code: '011200', name: 'HMM' },
  { code: '003670', name: '포스코퓨처엠' },
  { code: '086520', name: '에코프로' },
  { code: '112040', name: '위메이드' },
  { code: '047810', name: '한국항공우주' },
  { code: '009830', name: '한화솔루션' },
  { code: '086790', name: '하나금융지주' },
  { code: '055550', name: '신한지주' },
  { code: '352820', name: '하이브' },
  { code: '302440', name: 'SK바이오사이언스' },
  { code: '051900', name: 'LG생활건강' },
  { code: '012330', name: '현대모비스' },
  { code: '036570', name: 'NC' },
  { code: '259960', name: '크래프톤' },
  { code: '207940', name: '삼성바이오로직스' },
  { code: '012450', name: '한화에어로스페이스' },
  { code: '010060', name: 'OCI홀딩스' },
  { code: '000990', name: 'DB하이텍' },
  { code: '003490', name: '대한항공' },
  { code: '010950', name: 'S-Oil' },
]);

export const FROZEN_2022_TOP40_STOCK_CODES: readonly string[] = Object.freeze(
  FROZEN_2022_TOP40_STOCK_SPECS.map((s) => s.code),
);

/** Stage 8 실측 동결: 연금저축펀드 적격 비파생 실물 현물 `1x` ETF 98종 (`411060 ACE KRX금현물` 포함, `선물`·`합성` 0종). */
export const FROZEN_PENSION_SPOT_1X_98_ETF_SPECS: readonly FrozenSymbolIdentity[] = Object.freeze([
  { code: '069500', name: 'KODEX 200' },
  { code: '229200', name: 'KODEX 코스닥150' },
  { code: '133690', name: 'TIGER 미국나스닥100' },
  { code: '379810', name: 'KODEX 미국나스닥100' },
  { code: '360750', name: 'TIGER 미국S&P500' },
  { code: '379800', name: 'KODEX 미국S&P500' },
  { code: '411060', name: 'ACE KRX금현물' },
  { code: '148070', name: 'KIWOOM 국고채10년' },
  { code: '091160', name: 'KODEX 반도체' },
  { code: '396500', name: 'TIGER 반도체TOP10' },
  { code: '305720', name: 'KODEX 2차전지산업' },
  { code: '305540', name: 'TIGER 2차전지테마' },
  { code: '091180', name: 'KODEX 자동차' },
  { code: '091170', name: 'KODEX 은행' },
  { code: '102970', name: 'KODEX 증권' },
  { code: '140700', name: 'KODEX 보험' },
  { code: '244580', name: 'KODEX 바이오' },
  { code: '266420', name: 'KODEX 헬스케어' },
  { code: '139230', name: 'TIGER 200 중공업' },
  { code: '102960', name: 'KODEX 기계장비' },
  { code: '117460', name: 'KODEX 에너지화학' },
  { code: '117680', name: 'KODEX 철강' },
  { code: '117700', name: 'KODEX 건설' },
  { code: '140710', name: 'KODEX 운송' },
  { code: '266360', name: 'KODEX K콘텐츠' },
  { code: '266370', name: 'KODEX IT' },
  { code: '266390', name: 'KODEX 경기소비재' },
  { code: '266410', name: 'KODEX 필수소비재' },
  { code: '228790', name: 'TIGER 화장품' },
  { code: '300610', name: 'TIGER K게임' },
  { code: '161510', name: 'PLUS 고배당주' },
  { code: '381180', name: 'TIGER 미국필라델피아반도체나스닥' },
  { code: '381170', name: 'TIGER 미국테크TOP10 INDXX' },
  { code: '371460', name: 'TIGER 차이나전기차SOLACTIVE' },
  { code: '371160', name: 'TIGER 차이나항셍테크' },
  { code: '102110', name: 'TIGER 200' },
  { code: '148020', name: 'RISE 200' },
  { code: '364980', name: 'TIGER 2차전지TOP10' },
  { code: '388420', name: 'RISE 비메모리반도체액티브' },
  { code: '091230', name: 'TIGER 반도체' },
  { code: '385560', name: 'RISE KIS국고채30년Enhanced' },
  { code: '152100', name: 'PLUS 200' },
  { code: '314250', name: 'KODEX 미국빅테크10(H)' },
  { code: '422420', name: 'RISE 2차전지액티브' },
  { code: '360200', name: 'ACE 미국S&P500' },
  { code: '294400', name: 'KIWOOM 200TR' },
  { code: '293180', name: 'HANARO 200' },
  { code: '143860', name: 'TIGER 헬스케어' },
  { code: '402970', name: 'ACE 미국배당다우존스' },
  { code: '232080', name: 'TIGER 코스닥150' },
  { code: '367380', name: 'ACE 미국나스닥100' },
  { code: '139260', name: 'TIGER 200 IT' },
  { code: '395270', name: 'HANARO Fn K-반도체' },
  { code: '372330', name: 'KODEX 차이나항셍테크' },
  { code: '278530', name: 'KODEX 200TR' },
  { code: '390390', name: 'KODEX 미국반도체' },
  { code: '226490', name: 'KODEX 코스피' },
  { code: '329200', name: 'TIGER 리츠부동산인프라' },
  { code: '102780', name: 'KODEX 삼성그룹' },
  { code: '270810', name: 'RISE 코스닥150' },
  { code: '368590', name: 'RISE 미국나스닥100' },
  { code: '364970', name: 'TIGER 바이오TOP10' },
  { code: '192090', name: 'TIGER 차이나CSI300' },
  { code: '292150', name: 'TIGER 코리아TOP10' },
  { code: '228800', name: 'TIGER 여행레저' },
  { code: '400970', name: 'TIGER Fn메타버스' },
  { code: '273130', name: 'KODEX 종합채권(AA-이상)액티브' },
  { code: '157490', name: 'TIGER 소프트웨어' },
  { code: '251350', name: 'KODEX MSCI선진국' },
  { code: '379780', name: 'RISE 미국S&P500' },
  { code: '105190', name: 'ACE 200' },
  { code: '401470', name: 'KODEX 메타버스액티브' },
  { code: '228810', name: 'TIGER 미디어컨텐츠' },
  { code: '241180', name: 'TIGER 일본니케이225' },
  { code: '365780', name: 'ACE 국고채10년' },
  { code: '385510', name: 'KODEX 신재생에너지액티브' },
  { code: '283580', name: 'KODEX 차이나CSI300' },
  { code: '367760', name: 'RISE 네트워크인프라' },
  { code: '138540', name: 'TIGER 현대차그룹플러스' },
  { code: '395160', name: 'KODEX AI반도체TOP2플러스' },
  { code: '361580', name: 'RISE 200TR' },
  { code: '069660', name: 'KIWOOM 200' },
  { code: '284430', name: 'KODEX 200미국채혼합50' },
  { code: '266160', name: 'RISE 고배당' },
  { code: '114260', name: 'KODEX 국고채3년' },
  { code: '277630', name: 'TIGER 코스피' },
  { code: '426030', name: 'TIME 미국나스닥100액티브' },
  { code: '279530', name: 'KODEX 고배당주' },
  { code: '315930', name: 'KODEX Top5PlusTR' },
  { code: '251600', name: 'PLUS 고배당주채권혼합' },
  { code: '237350', name: 'KODEX 코스피100' },
  { code: '295040', name: 'SOL 200TR' },
  { code: '315960', name: 'RISE 대형고배당10TR' },
  { code: '396520', name: 'TIGER 차이나반도체FACTSET' },
  { code: '157500', name: 'TIGER 증권' },
  { code: '426020', name: 'TIME 미국S&P500액티브' },
  { code: '385720', name: 'TIME 코스피액티브' },
  { code: '307520', name: 'TIGER 지주회사' },
]);

export const FROZEN_PENSION_SPOT_1X_98_ETF_CODES: readonly string[] = Object.freeze(
  FROZEN_PENSION_SPOT_1X_98_ETF_SPECS.map((s) => s.code),
);

/** 연금저축에서 배제하고 참고 대조 슬리브(`shadow_b_a1b_full110`)에만 포함하는 선물·합성 `1x` ETF 12종. */
export const FROZEN_DERIVATIVE_1X_12_ETF_SPECS: readonly FrozenSymbolIdentity[] = Object.freeze([
  { code: '261240', name: 'KODEX 미국달러선물' },
  { code: '132030', name: 'KODEX 골드선물(H)' },
  { code: '305080', name: 'TIGER 미국채10년선물' },
  { code: '261220', name: 'KODEX WTI원유선물(H)' },
  { code: '143850', name: 'TIGER 미국S&P500선물(H)' },
  { code: '304660', name: 'KODEX 미국30년국채울트라선물(H)' },
  { code: '292560', name: 'TIGER 일본엔선물' },
  { code: '200250', name: 'KIWOOM 인도Nifty50(합성)' },
  { code: '245710', name: 'ACE 베트남VN30(합성)' },
  { code: '400570', name: 'KODEX 유럽탄소배출권선물ICE(H)' },
  { code: '144600', name: 'KODEX 은선물(H)' },
  { code: '414780', name: 'TIGER 차이나과창판STAR50(합성)' },
]);

export const FROZEN_DERIVATIVE_1X_12_ETF_CODES: readonly string[] = Object.freeze(
  FROZEN_DERIVATIVE_1X_12_ETF_SPECS.map((s) => s.code),
);

/** 전체 비-머니마켓 `1x` 정방향 ETF 110종 (`98종 + 12종`). */
export const FROZEN_FULL_1X_110_ETF_SPECS: readonly FrozenSymbolIdentity[] = Object.freeze([
  ...FROZEN_PENSION_SPOT_1X_98_ETF_SPECS,
  ...FROZEN_DERIVATIVE_1X_12_ETF_SPECS,
]);

export const FROZEN_FULL_1X_110_ETF_CODES: readonly string[] = Object.freeze(
  FROZEN_FULL_1X_110_ETF_SPECS.map((s) => s.code),
);

// ============================================================================
// 오류 코드 및 구조화 예외
// ============================================================================

export type ForwardPaperErrorCode =
  | 'CONFIG_FREEZE_MISMATCH'
  | 'HASH_TAMPER_DETECTED'
  | 'TRUNCATED_TAIL_DETECTED'
  | 'LEDGER_FILE_OVERSIZED_OR_INVALID'
  | 'ORPHAN_PAYLOAD_MISMATCH'
  | 'OUT_OF_ORDER_EVAL_DATE'
  | 'CORP_ACTION_PENDING'
  | 'ENGINE_INVARIANT_BUG_OR_TAMPER'
  | 'UNSAFE_LEDGER_PATH'
  | 'INVALID_CALENDAR_DAY'
  | 'UNCONFIRMED_KRX_SESSION_NOTICE'
  | 'CHAIN_ALREADY_HALTED'
  | 'SQLITE_PROJECTION_FAILED';

/** 모의 전진 검증 코어 구조화 오류 클래스. */
export class ForwardPaperError extends Error {
  readonly code: ForwardPaperErrorCode;
  readonly details?: unknown;

  constructor(code: ForwardPaperErrorCode, message: string, details?: unknown) {
    super(`${code}: ${message}`);
    this.name = 'ForwardPaperError';
    this.code = code;
    this.details = details;
  }
}

// ============================================================================
// 사전 등록 설정(Pre-Registration Freeze) 스키마
// ============================================================================

export interface ForwardKillSwitchThresholds {
  /** 10bp 주 판정 원장 기준 슬리브 A MDD 상한 (%, 기본 52.0). */
  readonly sleeveAMaxMdd10bpPct: number;
  /** 10bp 주 판정 원장 기준 주력 슬리브 B-Pension MDD 상한 (%, 기본 51.0). */
  readonly sleeveBPensionMaxMdd10bpPct: number;
  /** 10bp 참고 슬리브 B-Full MDD 경보 상한 (%, 기본 57.0). */
  readonly shadowBFullMaxMdd10bpPct: number;
  /** 10bp 무이체 합산 AB-50:50-Pension MDD 상한 (%, 기본 46.0). */
  readonly combinedAbMaxMdd10bpPct: number;
  /** 거래 가능일(정지·하한가·미상장 잠금 제외) 기준 전량 청산 연속 지연 상한 (기본 5거래일). */
  readonly maxConsecutiveExitStallDays: number;
  /** 누적 MISSED_SEAL_HOLD 허용 상한 (기본 5회; > 5회 시 운영 점검 보류). */
  readonly maxMissedSealCount: number;
  /** n3: 외부 증인 영수증 연속 누락 보류 임계치 (기본 3회; >= 3회 연속 누락 시 보류). */
  readonly maxConsecutiveWitnessMissing: number;
}

export interface ForwardEvaluationGates {
  /** 6개월 중간 심사 거래일 수 (기본 122). */
  readonly interimTradingDays: number;
  /** 12개월 최종 판정 거래일 수 (기본 244). */
  readonly finalTradingDays: number;
  /** 122거래일 P10 초과수익률 하한 (%p, 기본 -20.17). */
  readonly interimP10ExcessPctPt: number;
  /** 122거래일 BM-3 대비 MDD 악화 폭 임계치 (%p, 기본 10.0). */
  readonly interimMaxWorseMddVsBm3PctPt: number;
  /** 244거래일 ΔR_244 P10 하단 기각 임계치 (%p, 기본 -26.05). */
  readonly finalP10ExcessPctPt: number;
  /** 244거래일 ΔR_244 백테스트 경험적 중앙값 (%p, 기본 +2.04). */
  readonly finalMedianExcessPctPt: number;
  /** 244거래일 ΔR_244 P90 과열 편중 주의 상단 (%p, 기본 +33.80). */
  readonly finalP90ExcessPctPt: number;
  /** 슬리브 A 연간 매도 증권거래세 상한 예산 (원, 기본 285만 × 1.3 = 3,705,000원). */
  readonly maxAnnualSleeveASellTxTaxWon: number;
}

/** `n5` 예측 밴드 한계 및 배당 비대칭 사전 등록 해석 주석. */
export const FORWARD_PREDICTION_BAND_CAVEAT_NOTE =
  '경험적 예측 밴드([P10 -26.05%p, P90 +33.80%p])는 배당이 제외된 가격수익 백테스트(2023년 사후 게이트 확인 구간 및 중첩 롤링 3,585경로 포함) 기준이며, 현금배당·ETF 분배금을 대칭 반영하는 전진 원장에서는 상시 투자형 BM-3(069500+360750, 연 1~2% 분배금) 쪽이 현금 대피 구간이 있는 전략 대비 ΔR_244를 소폭 음(-)으로 편향시킴.';

/** 동결 전 사용자/테스트가 주입할 수 있는 설정 옵션. */
export interface AlphaForwardPaperConfigInput {
  readonly versionId?: string;
  readonly rebalanceEveryTradingDays?: number;
  readonly phaseOffset?: number;
  readonly baseLookbackDays?: number;
  readonly trendSmaDays?: number;
  readonly sleeveATopN?: number;
  readonly sleeveBTopN?: number;
  readonly exploratoryTopN?: number;
  readonly rebalanceBandAbs?: number;
  readonly sleeveAInitialCapitalWon?: number;
  readonly sleeveBInitialCapitalWon?: number;
  readonly feeBps?: number;
  readonly stockSellTransactionTaxBps?: number;
  readonly etfSellTransactionTaxBps?: number;
  readonly slippageTiersBps?: readonly ForwardSlippageBps[];
  readonly minEntry60dMedianAdvWon?: number;
  readonly maxDailyOrderPctOf20dMedianAdv?: number;
  readonly generalDividendWithholdingRate?: number;
  readonly comprehensiveTaxThresholdWon?: number;
  readonly comprehensiveMarginalTaxRate?: number;
  readonly irpRiskyAssetCapRatio?: number;
  readonly stock2022Top40Codes?: readonly string[];
  readonly etfFull1x110Codes?: readonly string[];
  readonly pensionEligibleSpot98Codes?: readonly string[];
  /**
   * `n1`: 부트스트랩(`T_0`) 전 실제 증권사 연금저축 매수 가능 종목 목록과 대조해 주입하는 화이트리스트 오버라이드 훅.
   * 지정 시 정렬된 문자열 배열로 정규화되어 `configFreezeSha256`에 영구 동결된다.
   */
  readonly pensionEligibleWhitelist?: ReadonlySet<string> | readonly string[] | null;
  readonly bm1Code?: string;
  readonly bm2Code?: string;
  readonly killSwitchThresholds?: Partial<ForwardKillSwitchThresholds>;
  readonly evaluationGates?: Partial<ForwardEvaluationGates>;
  /**
   * AI Alpha 무주문 전진검증(3트랙: `krx_stock_s`, `krx_etf_e`, `dual_ab`) 사전 등록 목록.
   * 미지정/빈 배열이면 동결 설정에 키를 추가하지 않아 기존 `configFreezeSha256`과 1비트도 달라지지 않는다.
   */
  readonly aiAlphaTracks?: readonly ForwardAiAlphaTrackRegistration[];
}

/** 정규화 완료된 불변 사전 등록 설정 객체 (`configFreezeSha256` 해싱 원천). */
export interface FrozenAlphaForwardPaperConfig {
  readonly versionId: string;
  readonly rebalanceEveryTradingDays: number;
  readonly phaseOffset: number;
  readonly baseLookbackDays: number;
  readonly trendSmaDays: number;
  readonly sleeveATopN: number;
  readonly sleeveBTopN: number;
  readonly exploratoryTopN: number;
  readonly rebalanceBandAbs: number;
  readonly sleeveAInitialCapitalWon: number;
  readonly sleeveBInitialCapitalWon: number;
  readonly feeBps: number;
  readonly stockSellTransactionTaxBps: number;
  readonly etfSellTransactionTaxBps: number;
  readonly slippageTiersBps: readonly ForwardSlippageBps[];
  readonly minEntry60dMedianAdvWon: number;
  readonly maxDailyOrderPctOf20dMedianAdv: number;
  readonly generalDividendWithholdingRate: number;
  readonly comprehensiveTaxThresholdWon: number;
  readonly comprehensiveMarginalTaxRate: number;
  readonly irpRiskyAssetCapRatio: number;
  readonly stock2022Top40Codes: readonly string[];
  readonly etfFull1x110Codes: readonly string[];
  readonly pensionEligibleSpot98Codes: readonly string[];
  readonly pensionEligibleWhitelist: readonly string[] | null;
  readonly bm1Code: string;
  readonly bm2Code: string;
  readonly killSwitchThresholds: ForwardKillSwitchThresholds;
  readonly evaluationGates: ForwardEvaluationGates;
  readonly predictionBandCaveatNote: string;
  /** 사전 등록된 AI Alpha 무주문 전진검증 트랙 목록(미등록 시 생략되어 기존 해시와 완전 호환). */
  readonly aiAlphaTracks?: readonly FrozenForwardAiAlphaTrackRegistration[];
}

// ============================================================================
// C2: 무침습 전진 검증 보조 기업행위 이벤트 스키마 (기존 corporate-actions.ts 무수정)
// ============================================================================

/** ETF 현금 분배금 이벤트 (`cash_dividend`와 동일한 세후 미수배당·지급일 입금 파이프라인으로 매핑). */
export interface ForwardEtfDistributionAuxEvent {
  readonly eventId: string;
  readonly code: string;
  readonly eventType: 'etf_distribution';
  readonly announceDate: string; // 'YYYY-MM-DD'
  readonly exDate: string; // 'YYYY-MM-DD'
  readonly payDate?: string | null; // 'YYYY-MM-DD' (생략 시 exDate 당일 입금)
  readonly cashAmount: number; // 좌당 분배금(원)
  readonly exBasePrice?: number | null;
  readonly verified: boolean;
  readonly sourceKind: CorporateActionSourceKind;
  readonly sourceUrl: string;
  readonly sourceDocSha256: string;
  readonly ruleVersion: string;
  readonly supersedesEventId?: string | null;
}

/** 공식 상장폐지 이벤트 (`cleanup_start` 정리매매 개시 / `cleanup_final` 정리매매 최종일 / `immediate_zero` 즉시 0원 상폐). */
export interface ForwardDelistingAuxEvent {
  readonly eventId: string;
  readonly code: string;
  readonly eventType: 'delisting';
  readonly announceDate: string;
  readonly exDate: string;
  readonly delistingStage: 'cleanup_start' | 'cleanup_final' | 'immediate_zero';
  readonly finalSettlementPriceWon?: number | null;
  readonly verified: boolean;
  readonly sourceKind: CorporateActionSourceKind;
  readonly sourceUrl: string;
  readonly sourceDocSha256: string;
  readonly ruleVersion: string;
  readonly supersedesEventId?: string | null;
}

/** 흡수합병 존속법인 좌수·원가 승계 보조 이벤트. */
export interface ForwardMergerTermsAuxEvent {
  readonly eventId: string;
  readonly code: string; // 소멸법인 종목코드
  readonly eventType: 'merger_terms';
  readonly announceDate: string;
  readonly exDate: string;
  readonly survivingCode: string; // 존속법인 종목코드
  /** 구주 1주당 배정되는 존속법인 신주 비율 분자 (`newQty = floor(oldQty * num / den)`). */
  readonly survivingSharesPerOldNum: number;
  /** 구주 1주당 배정되는 존속법인 신주 비율 분모. */
  readonly survivingSharesPerOldDen: number;
  readonly survivingBasePriceWon?: number | null;
  readonly cashPayoutPerOldShareWon?: number | null;
  readonly listingDate?: string | null;
  readonly verified: boolean;
  readonly sourceKind: CorporateActionSourceKind;
  readonly sourceUrl: string;
  readonly sourceDocSha256: string;
  readonly ruleVersion: string;
  readonly supersedesEventId?: string | null;
}

/**
 * 표준 `CorporateActionEventRecord`에 무침습으로 부가 일정을 연결하는 보조 메타 이벤트:
 * - `n4` 무상증자(`bonus_issue`)·주식배당(`stock_dividend`)의 신주 상장일(`listingDate`)
 * - 보통주 현금배당(`cash_dividend`)의 배당금 실제 지급일(`payDate`)
 */
export interface ForwardShareScheduleAuxEvent {
  readonly eventId: string;
  readonly code: string;
  readonly eventType: 'share_listing_or_pay_schedule';
  readonly relatedEventId?: string | null;
  readonly announceDate: string;
  readonly exDate: string;
  readonly listingDate?: string | null;
  readonly payDate?: string | null;
  readonly verified: boolean;
  readonly sourceKind: CorporateActionSourceKind;
  readonly sourceUrl: string;
  readonly sourceDocSha256: string;
  readonly ruleVersion: string;
  readonly supersedesEventId?: string | null;
}

export type ForwardHoldClearanceEventType =
  | 'no_corporate_action_verified'
  | 'data_anomaly_cleared';

/**
 * r1: 실제 기업행위가 없는 원시 시세 오탐·일시 데이터 이상으로 동결된 종목을
 * 감사 추적 기록(대상 `detectedDate`, 사유 `reason`, 승인자 `approvedBy` 필수)과 함께 해제하는 verified 보조 이벤트.
 */
export interface ForwardHoldClearanceAuxEvent {
  readonly eventId: string;
  readonly code: string;
  readonly eventType: ForwardHoldClearanceEventType;
  readonly announceDate: string; // 'YYYY-MM-DD'
  readonly exDate: string; // 'YYYY-MM-DD'
  /** 해제할 보류 상태의 최초 감지일 ('YYYY-MM-DD', 필수). */
  readonly detectedDate: string;
  /** 실제 기업행위가 없음을 확인한 감사 사유 (비어 있지 않은 문자열 필수). */
  readonly reason: string;
  /** 보류 해제를 확인·승인한 담당자 식별자 (비어 있지 않은 문자열 필수). */
  readonly approvedBy: string;
  readonly verified: boolean;
  readonly sourceKind: CorporateActionSourceKind;
  readonly sourceUrl: string;
  readonly sourceDocSha256: string;
  readonly ruleVersion: string;
  readonly supersedesEventId?: string | null;
}

export type ForwardPaperAuxEvent =
  | ForwardEtfDistributionAuxEvent
  | ForwardDelistingAuxEvent
  | ForwardMergerTermsAuxEvent
  | ForwardShareScheduleAuxEvent
  | ForwardHoldClearanceAuxEvent;

/** C1 미검증 기업행위 보류 사유 상세. */
export interface UnverifiedCorporateActionSuspect {
  readonly code: string;
  readonly evalDate: string; // 'YYYY-MM-DD'
  readonly trigger:
    | 'OPEN_OUTSIDE_KRX_PRICE_LIMIT'
    | 'RAW_ADJ_FACTOR_DRIFT_WITHOUT_VERIFIED_EVENT'
    | 'EX_DATE_BASE_PRICE_UNRESOLVED'
    | 'VERIFIED_EVENT_FACTOR_MISMATCH';
  readonly prevRawClose: number;
  readonly todayRawOpen: number;
  readonly todayRawClose: number;
  readonly effectiveBasePrice: number | null;
  readonly lowerLimit: number | null;
  readonly upperLimit: number | null;
  readonly prevAdjOverRaw: number | null;
  readonly currAdjOverRaw: number | null;
  readonly detail: string;
}

/** B-2: 마감 초과 후 사후 verified 기업행위 큐레이션 완료 전까지 원장에 영속 봉인되는 종목별 매매 차단·종가 동결 상태. */
export interface PendingCorporateActionHold {
  readonly code: string;
  readonly detectedDate: string; // 'YYYY-MM-DD'
  readonly frozenRawClose: number;
  readonly trigger: UnverifiedCorporateActionSuspect['trigger'];
  readonly reason: string;
}

// ============================================================================
// 일봉 입력 스냅샷 · 보유 포지션 · 체결 · 정산 · 봉인 주문서 · 판정 게이트 타입
// ============================================================================

export interface ForwardSymbolBarBundle {
  readonly code: string;
  readonly name: string;
  readonly instrumentKind: ResearchInstrumentKind;
  /** `evalDate` 이하의 원시(`observed_daily_raw`) 일봉 배열 (날짜 오름차순 `YYYYMMDD`). */
  readonly rawBars: readonly ResearchDailyBar[];
  /** `evalDate` 이하의 수정(`observed_daily_adjusted`) 일봉 윈도 배열 (날짜 오름차순 `YYYYMMDD`). */
  readonly adjustedBars: readonly ResearchDailyBar[];
}

export interface ForwardBarSnapshotRecord {
  readonly seq: number;
  readonly runId: string;
  readonly asOfDate: string; // 'YYYY-MM-DD'
  readonly recordedAtIso: string;
  readonly symbolDigests: Readonly<Record<string, string>>;
  readonly verifiedCorporateActionsSha256: string;
  readonly verifiedAuxEventsSha256: string;
  readonly inputBarsSnapshotSha256: string;
}

/** `n4` 무상증자·주식배당 미상장 신주 잠금 로트 (`listingDate` 도래 전 매도 제외). */
export interface UnlistedLockedShareLot {
  readonly eventId: string;
  readonly qty: number;
  readonly exDate: string; // 'YYYY-MM-DD'
  readonly listingDate: string; // 'YYYY-MM-DD'
}

export interface ForwardPositionState {
  readonly code: string;
  readonly instrumentKind: ResearchInstrumentKind;
  readonly taxCategory: EtfTaxCategory;
  /** 미상장 신주(`unlistedLockedQty`)를 포함한 총 보유 좌수(평가액 산정 기준). */
  readonly qty: number;
  /** `n4`: `listingDate` 이전이라 매도 가능 수량에서 제외되는 미상장 잠금 좌수. */
  readonly unlistedLockedQty: number;
  readonly unlistedLockedLots: readonly UnlistedLockedShareLot[];
  readonly totalCostBasisWon: number;
  readonly entryDate: string; // 'YYYY-MM-DD'
  readonly lastTradableRawClose: number;
  readonly isHaltedToday: boolean;
  readonly subSleeve?: 'A' | 'B';
}

export interface ReceivableDividendItem {
  readonly eventId: string;
  readonly code: string;
  readonly exDate: string;
  readonly payDate: string;
  readonly qtyAtExDate: number;
  readonly dpsWon: number;
  readonly grossDividendWon: number;
  readonly withheldTaxWon: number;
  readonly netReceivableWon: number;
  readonly subSleeve?: 'A' | 'B';
}

export type ForwardTradeDeferReason =
  | 'HALTED_DEFERRED'
  | 'LIMIT_LOCKED_BUY_SKIPPED'
  | 'LIMIT_LOCKED_SELL_DEFERRED'
  | 'ADV_CAP_PARTIAL_OR_DEFERRED'
  | 'ENTRY_60D_ADV_GATE_BLOCKED'
  | 'UNLISTED_NEW_SHARES_LOCKED';

export interface ForwardTradeRecord {
  readonly execDate: string; // 'YYYY-MM-DD'
  readonly portfolioId: ForwardActualPortfolioId;
  readonly slippageBps: ForwardSlippageBps;
  readonly code: string;
  readonly side: 'buy' | 'sell' | 'corp_action_cash';
  readonly refOpenRaw: number;
  readonly execPriceRaw: number;
  readonly qty: number;
  readonly grossWon: number;
  readonly feeWon: number;
  readonly sellTxTaxWon: number;
  readonly withheldTaxWon: number;
  readonly realizedPreTaxPnlWon: number;
  readonly exAnte20dAdvWon: number;
  readonly exAnte20dAdvPct: number;
  readonly deferReason: ForwardTradeDeferReason | null;
  readonly subSleeve?: 'A' | 'B';
}

export interface ForwardPortfolioLedgerState {
  readonly portfolioId: ForwardActualPortfolioId;
  readonly slippageBps: ForwardSlippageBps;
  readonly accountTaxKind: 'general_15_4' | 'general_comp_38_5' | 'pension_deferred';
  readonly initialCapitalWon: number;
  readonly cashWon: number;
  /** `shadow_single_general_38_5`에서 슬리브 A/B 무이체 예산 격리 추적용 보조 현금 버킷. */
  readonly subCashAWon?: number;
  readonly subCashBWon?: number;
  readonly receivableDivWon: number;
  readonly receivableDividends: readonly ReceivableDividendItem[];
  readonly marketValueWon: number;
  readonly equityWon: number;
  readonly peakEquityWon: number;
  readonly drawdownPct: number;
  readonly maxDrawdownPct: number;
  readonly cumFeeWon: number;
  readonly cumSellTxTaxWon: number;
  readonly cumIncomeTaxWon: number;
  readonly cumSlippageWon: number;
  readonly positions: Readonly<Record<string, ForwardPositionState>>;
  readonly pendingFullExitCodes: readonly string[];
  /** 거래 가능하고 하한가·미상장 잠금이 아닌 날에도 ADV 캡 때문에 미소진된 연속 지연 일수. */
  readonly exitStallDaysByCode: Readonly<Record<string, number>>;
  /** `n2` 하한가 잠금으로 익일 시가로 이월된 부분 리밸런싱 매도 수량. */
  readonly deferredSellQtyByCode: Readonly<Record<string, number>>;
  readonly annualFinancialIncomeWon: Readonly<Record<string, number>>;
  readonly compTaxSettledYears: readonly string[];
  readonly benchmarkEntered?: boolean;
}

/** 합산 뷰(`combined_ab_50_50_pension`, `bm3_two_account_no_transfer`)를 포함한 일별 정산 요약 행. */
export interface ForwardPortfolioSettlementSummary {
  readonly portfolioId: ForwardPortfolioId;
  readonly slippageBps: ForwardSlippageBps;
  readonly cashWon: number;
  readonly receivableDivWon: number;
  readonly marketValueWon: number;
  readonly equityWon: number;
  readonly peakEquityWon: number;
  readonly totalReturnPct: number;
  readonly drawdownPct: number;
  readonly maxDrawdownPct: number;
  readonly cumFeeWon: number;
  readonly cumSellTxTaxWon: number;
  readonly cumIncomeTaxWon: number;
  readonly maxDailyAdvPct: number;
  readonly haltedCodes: readonly string[];
}

export type ForwardRunLifecycleStatus =
  | 'active'
  | 'paused_ops_inspection'
  | 'paused_witness_outage'
  | 'halted_kill_switch'
  | 'completed_244d';

export type ForwardKillSwitchReason =
  | 'MDD_BREACH'
  | 'LIQUIDITY_EXIT_STALL'
  | 'ENGINE_INVARIANT_BUG_OR_TAMPER'
  | 'HASH_TAMPER_DETECTED';

export type ForwardFinalVerdictCode =
  | 'IN_PROGRESS'
  | 'EARLY_REVIEW_REQUIRED_122D'
  | 'MODEL_FALSIFIED'
  | 'MODEL_CONSISTENT_HOLD'
  | 'ELIGIBLE_FOR_SATELLITE_REVIEW';

export interface ForwardGateEvaluationSummary {
  readonly settledTradingDays: number;
  readonly latestStepIndex: number;
  readonly missedSealCount: number;
  readonly consecutiveWitnessMissing: number;
  readonly totalWitnessMissing: number;
  readonly killSwitchTriggered: boolean;
  readonly killSwitchReason: ForwardKillSwitchReason | null;
  readonly killSwitchDetail: string | null;
  readonly mdd10bpByPortfolioPct: {
    readonly sleeveA: number;
    readonly sleeveBPension: number;
    readonly shadowBFull: number;
    readonly combinedAbPension: number;
    readonly bm3NoTransfer: number;
  };
  readonly maxConsecutiveExitStallDays: number;
  readonly maxDailyVoluntaryAdvPct: number;
  readonly excessReturn10bpVsBm3PctPt: number;
  readonly absReturn10bpCombinedPct: number;
  readonly taxAlpha10bpSavedWon: number;
  readonly irp70CapDrag10bpWon: number;
  readonly interim122dTriggered: boolean;
  readonly overheatedThemeP90Warning: boolean;
  readonly sleeveASellTxTaxWithinBudget: boolean;
  readonly verdict: ForwardFinalVerdictCode;
  readonly predictionBandCaveatNote: string;
}

// ============================================================================
// 정본 JSONL 해시 체인 레코드 페이로드 정의
// ============================================================================

export type ForwardChainRecordType =
  | 'RUN_BOOTSTRAPPED'
  | 'CORP_ACTION_APPLIED'
  | 'DIVIDEND_ACCRUED'
  | 'DIVIDEND_PAID'
  | 'SETTLEMENT_SEALED'
  | 'MISSED_SEAL_HOLD'
  | 'INTENT_SEALED'
  | 'WITNESS_ANCHORED'
  | 'WITNESS_MISSING'
  | 'PAUSED_OPS_INSPECTION'
  | 'HALTED_KILL_SWITCH'
  | 'COMPLETED_244D';

export interface RunBootstrappedPayload {
  readonly startedDate: string; // T_0 ('YYYY-MM-DD')
  readonly frozenConfig: FrozenAlphaForwardPaperConfig;
  readonly initialPortfolios5bp: Readonly<Record<ForwardActualPortfolioId, ForwardPortfolioLedgerState>>;
  readonly initialPortfolios10bp: Readonly<Record<ForwardActualPortfolioId, ForwardPortfolioLedgerState>>;
}

export interface CorpActionAppliedPayload {
  readonly execDate: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly code: string;
  readonly survivingCode?: string;
  readonly ratioNum: number;
  readonly ratioDen: number;
  readonly effectiveBasePriceWon: number | null;
  readonly listingDate: string | null;
  /** r1: 오탐 보류 감사 해제(`no_corporate_action_verified` / `data_anomaly_cleared`) 시 봉인되는 승인·사유 메타데이터. */
  readonly clearanceAudit?: {
    readonly detectedDate: string;
    readonly approvedBy: string;
    readonly reason: string;
  };
  readonly affectedLedgers: readonly {
    readonly portfolioId: ForwardActualPortfolioId;
    readonly slippageBps: ForwardSlippageBps;
    readonly oldQty: number;
    readonly newQty: number;
    readonly addedUnlistedLockedQty: number;
    readonly fractionalCashWon: number;
    readonly preservedCostBasisWon: number;
  }[];
}

export interface DividendAccruedPayload {
  readonly exDate: string;
  readonly payDate: string;
  readonly eventId: string;
  readonly eventType: 'cash_dividend' | 'etf_distribution';
  readonly code: string;
  readonly dpsWon: number;
  readonly entries: readonly {
    readonly portfolioId: ForwardActualPortfolioId;
    readonly slippageBps: ForwardSlippageBps;
    readonly qtyAtExDate: number;
    readonly grossDividendWon: number;
    readonly withheldTaxWon: number;
    readonly netReceivableWon: number;
  }[];
}

export interface DividendPaidPayload {
  readonly payExecDate: string;
  readonly eventId: string;
  readonly code: string;
  readonly entries: readonly {
    readonly portfolioId: ForwardActualPortfolioId;
    readonly slippageBps: ForwardSlippageBps;
    readonly paidCashWon: number;
  }[];
}

export interface IntentPortfolioTargets {
  /** `null`이면 비리밸런싱 보유 유지일, `{}`이면 전량 현금 목표, 그 외에는 종목별 목표 비중(`0..1`). */
  readonly sleeveA: Readonly<Record<string, number>> | null;
  readonly sleeveBPension: Readonly<Record<string, number>> | null;
  readonly shadowBFull: Readonly<Record<string, number>> | null;
  readonly shadowIrp70: Readonly<Record<string, number>> | null;
  readonly shadowATop3: Readonly<Record<string, number>> | null;
}

export interface IntentSealedPayload {
  readonly stepIndex: number;
  readonly signalDate: string; // 'YYYY-MM-DD'
  readonly targetExecDate: string; // 'YYYY-MM-DD'
  readonly isRebalanceDay: boolean;
  readonly kospiBullGate: boolean;
  readonly inputBarsSnapshotSha256: string;
  readonly rebalanceBandAbs: number;
  readonly targets: IntentPortfolioTargets;
  readonly pendingExits5bp: Readonly<Record<ForwardActualPortfolioId, readonly string[]>>;
  readonly pendingExits10bp: Readonly<Record<ForwardActualPortfolioId, readonly string[]>>;
  /** m8: 당일 비보유·비매수 후보 중 미검증 이상치로 익일 매수 후보에서 자동 격리 제외된 종목 목록. */
  readonly quarantinedUniverseCodes?: readonly string[];
  /** AI Alpha 3트랙 무주문 전진검증 당일 목표 비중(미등록 시 생략). */
  readonly aiAlphaIntents?: Readonly<Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackIntent>>>;
  /** PR #512 MN-1b: 봉인 원천 `latest-scores.json` 전체 내용(`ledgerRef` 제외 정본)의 Canonical JSON SHA-256(64hex). */
  readonly aiAlphaSnapshotSha256?: string;
  /** PR #512 §1-1: 상류 AI 스냅샷 격리/누락 시 기준 8/10종 봉인과 분리 기록된 AI 격리 사유. */
  readonly aiAlphaQuarantineReason?: string;
}

export interface SettlementSealedPayload {
  readonly stepIndex: number;
  readonly execDate: string; // 'YYYY-MM-DD'
  readonly settlementMode: 'normal' | 'missed_seal_hold';
  readonly intentSealSha256: string | null;
  readonly inputBarsSnapshotSha256: string;
  readonly missedSealCount: number;
  readonly portfolios5bp: Readonly<Record<ForwardActualPortfolioId, ForwardPortfolioLedgerState>>;
  readonly portfolios10bp: Readonly<Record<ForwardActualPortfolioId, ForwardPortfolioLedgerState>>;
  readonly summaries5bp: readonly ForwardPortfolioSettlementSummary[];
  readonly summaries10bp: readonly ForwardPortfolioSettlementSummary[];
  readonly trades: readonly ForwardTradeRecord[];
  readonly gateSummary: ForwardGateEvaluationSummary;
  /** B-2: 마감 초과 강제 보류로 원장에 영속 봉인된 미검증 기업행위 동결 종목 목록. */
  readonly pendingCorporateActionHolds: readonly PendingCorporateActionHold[];
  /** B-1: 누락 구간 및 사후 큐레이션 대조용 누적 적용 완료 기업행위/배당 eventId 정렬 목록. */
  readonly appliedCorporateActionEventIds: readonly string[];
  /** m8: 비보유·비매수 후보 유니버스에서 당일 격리된 미검증 시세 이상치 감사 경고 목록. */
  readonly quarantinedUniverseSuspects: readonly UnverifiedCorporateActionSuspect[];
  /** AI Alpha 3트랙 무주문 전진검증 익일 `raw` 시가 정산 결과(미등록 시 생략). */
  readonly aiAlphaSettlements?: Readonly<
    Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackSettlement>>
  >;
}

export interface MissedSealHoldPayload {
  readonly stepIndex: number;
  readonly missedTargetExecDate: string;
  readonly missedSealCount: number;
  readonly reason: string;
}

export type ForwardWitnessChannelKind = 'external' | 'local_only';

export interface WitnessAnchoredPayload {
  readonly intentSeq: number;
  readonly intentSealSha256: string;
  readonly signalDate: string;
  readonly targetExecDate: string;
  readonly witnessReceiptId: string;
  readonly anchoredAtIso: string;
  /** S3-m4: 증인 기록 채널 구분 ('external' = 외부 타임스탬프 증인, 'local_only' = 로컬 전용 기록/외부 증인 미연결). */
  readonly witnessKind?: ForwardWitnessChannelKind;
  /** S3-m4: 마감(targetExecDate 08:30 KST) 이후 --retry-witness로 지연 재고정되었는지 여부. */
  readonly lateReanchored?: boolean;
}

export interface WitnessMissingPayload {
  readonly intentSeq: number;
  readonly intentSealSha256: string;
  readonly signalDate: string;
  readonly targetExecDate: string;
  readonly consecutiveWitnessMissing: number;
  readonly totalWitnessMissing: number;
  readonly failureReason: string;
}

export interface PausedOpsInspectionPayload {
  readonly asOfDate: string;
  readonly pauseKind: 'MISSED_SEAL_LIMIT_EXCEEDED' | 'CONSECUTIVE_WITNESS_OUTAGE';
  readonly missedSealCount: number;
  readonly consecutiveWitnessMissing: number;
  readonly detail: string;
}

export interface HaltedKillSwitchPayload {
  readonly asOfDate: string;
  readonly reason: ForwardKillSwitchReason;
  readonly detail: string;
  readonly gateSummary: ForwardGateEvaluationSummary;
}

export interface Completed244dPayload {
  readonly completedDate: string;
  readonly gateSummary: ForwardGateEvaluationSummary;
}

export type ForwardChainPayloadByType = {
  RUN_BOOTSTRAPPED: RunBootstrappedPayload;
  CORP_ACTION_APPLIED: CorpActionAppliedPayload;
  DIVIDEND_ACCRUED: DividendAccruedPayload;
  DIVIDEND_PAID: DividendPaidPayload;
  SETTLEMENT_SEALED: SettlementSealedPayload;
  MISSED_SEAL_HOLD: MissedSealHoldPayload;
  INTENT_SEALED: IntentSealedPayload;
  WITNESS_ANCHORED: WitnessAnchoredPayload;
  WITNESS_MISSING: WitnessMissingPayload;
  PAUSED_OPS_INSPECTION: PausedOpsInspectionPayload;
  HALTED_KILL_SWITCH: HaltedKillSwitchPayload;
  COMPLETED_244D: Completed244dPayload;
};

export interface ForwardChainRecord<T extends ForwardChainRecordType = ForwardChainRecordType> {
  readonly seq: number;
  readonly runId: string;
  readonly recordType: T;
  readonly recordedAtIso: string;
  readonly configFreezeSha256: string;
  readonly prevRecordSha256: string;
  readonly payload: ForwardChainPayloadByType[T];
  readonly recordSha256: string;
}

// ============================================================================
// 결정론적 Canonical JSON 직렬화 및 사전 등록 설정 동결기
// ============================================================================

function normalizeForCanonicalJson(value: unknown): unknown {
  if (value === null) return null;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return value;
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw new ForwardPaperError(
        'ENGINE_INVARIANT_BUG_OR_TAMPER',
        `비유한 수치(${String(value)})는 정본 해시 직렬화에 허용되지 않습니다.`,
      );
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForCanonicalJson(item));
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const sortedKeys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort(compareAsciiLex);
    const out: Record<string, unknown> = {};
    for (const k of sortedKeys) {
      out[k] = normalizeForCanonicalJson(obj[k]);
    }
    return out;
  }
  throw new ForwardPaperError(
    'ENGINE_INVARIANT_BUG_OR_TAMPER',
    `지원되지 않는 직렬화 타입(${t})입니다.`,
  );
}

/**
 * 로캘 무관 UTF-16 코드유닛 키 정렬(`compareAsciiLex`)로 결정론적 JSON 문자열을 생성한다.
 */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(normalizeForCanonicalJson(value));
}

/**
 * 결정론적 Canonical JSON의 64자리 소문자 SHA-256 해시를 반환한다.
 */
export function canonicalJsonSha256(value: unknown): string {
  return createHash('sha256').update(canonicalJsonStringify(value), 'utf8').digest('hex');
}

function dedupeAndSortCodes(codes: readonly string[]): readonly string[] {
  const unique = Array.from(new Set(codes.map((c) => c.trim()).filter((c) => c.length > 0)));
  unique.sort(compareAsciiLex);
  return Object.freeze(unique);
}

/**
 * 사전 등록 설정 입력을 정규화하여 불변 `FrozenAlphaForwardPaperConfig`와 `configFreezeSha256` 해시를 생성한다.
 */
export function freezeAlphaForwardPaperConfig(
  input: AlphaForwardPaperConfigInput = {},
): {
  readonly config: FrozenAlphaForwardPaperConfig;
  readonly configFreezeSha256: string;
} {
  const rebDays = Math.max(1, Math.round(input.rebalanceEveryTradingDays ?? 5));
  const rawPhase = Math.round(input.phaseOffset ?? 0);
  const phaseOffset = ((rawPhase % rebDays) + rebDays) % rebDays;

  let normalizedWhitelist: readonly string[] | null = null;
  if (input.pensionEligibleWhitelist !== undefined && input.pensionEligibleWhitelist !== null) {
    const rawIterable =
      input.pensionEligibleWhitelist instanceof Set
        ? Array.from(input.pensionEligibleWhitelist)
        : Array.from(input.pensionEligibleWhitelist);
    normalizedWhitelist = dedupeAndSortCodes(rawIterable);
  }

  const killSwitchThresholds: ForwardKillSwitchThresholds = Object.freeze({
    sleeveAMaxMdd10bpPct: input.killSwitchThresholds?.sleeveAMaxMdd10bpPct ?? 52.0,
    sleeveBPensionMaxMdd10bpPct: input.killSwitchThresholds?.sleeveBPensionMaxMdd10bpPct ?? 51.0,
    shadowBFullMaxMdd10bpPct: input.killSwitchThresholds?.shadowBFullMaxMdd10bpPct ?? 57.0,
    combinedAbMaxMdd10bpPct: input.killSwitchThresholds?.combinedAbMaxMdd10bpPct ?? 46.0,
    maxConsecutiveExitStallDays: Math.max(
      1,
      Math.round(input.killSwitchThresholds?.maxConsecutiveExitStallDays ?? 5),
    ),
    maxMissedSealCount: Math.max(
      0,
      Math.round(input.killSwitchThresholds?.maxMissedSealCount ?? 5),
    ),
    maxConsecutiveWitnessMissing: Math.max(
      1,
      Math.round(input.killSwitchThresholds?.maxConsecutiveWitnessMissing ?? 3),
    ),
  });

  const evaluationGates: ForwardEvaluationGates = Object.freeze({
    interimTradingDays: Math.max(1, Math.round(input.evaluationGates?.interimTradingDays ?? 122)),
    finalTradingDays: Math.max(1, Math.round(input.evaluationGates?.finalTradingDays ?? 244)),
    interimP10ExcessPctPt: input.evaluationGates?.interimP10ExcessPctPt ?? -20.17,
    interimMaxWorseMddVsBm3PctPt: input.evaluationGates?.interimMaxWorseMddVsBm3PctPt ?? 10.0,
    finalP10ExcessPctPt: input.evaluationGates?.finalP10ExcessPctPt ?? -26.05,
    finalMedianExcessPctPt: input.evaluationGates?.finalMedianExcessPctPt ?? 2.04,
    finalP90ExcessPctPt: input.evaluationGates?.finalP90ExcessPctPt ?? 33.8,
    maxAnnualSleeveASellTxTaxWon: Math.round(
      input.evaluationGates?.maxAnnualSleeveASellTxTaxWon ?? 2_850_000 * 1.3,
    ),
  });

  const rawTiers = input.slippageTiersBps ?? FORWARD_SLIPPAGE_TIERS;
  if (!Array.isArray(rawTiers) || rawTiers.length === 0) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      'slippageTiersBps는 최소 1개 이상의 유효 슬리피지 티어(5 또는 10)를 포함해야 합니다.',
    );
  }
  const normalizedTiers: ForwardSlippageBps[] = [];
  for (const tier of rawTiers) {
    if (tier !== 5 && tier !== 10) {
      throw new ForwardPaperError(
        'ENGINE_INVARIANT_BUG_OR_TAMPER',
        `지원되지 않는 슬리피지 티어(${String(tier)})입니다(5 또는 10만 허용).`,
      );
    }
    if (!normalizedTiers.includes(tier)) {
      normalizedTiers.push(tier);
    }
  }
  normalizedTiers.sort((a, b) => a - b);

  const sleeveACap = Math.round(input.sleeveAInitialCapitalWon ?? 50_000_000);
  const sleeveBCap = Math.round(input.sleeveBInitialCapitalWon ?? 50_000_000);

  let frozenAiAlphaTracks: readonly FrozenForwardAiAlphaTrackRegistration[] | undefined;
  if (input.aiAlphaTracks !== undefined && input.aiAlphaTracks.length > 0) {
    const validTrackSet = new Set<string>(FORWARD_AI_ALPHA_TRACK_IDS);
    const validStatusSet = new Set<string>(['research_only', 'candidate', 'paper_probation']);
    const seenTracks = new Set<string>();
    const normalizedTracks: FrozenForwardAiAlphaTrackRegistration[] = [];
    for (const rawTrack of input.aiAlphaTracks) {
      if (!validTrackSet.has(rawTrack.trackId)) {
        throw new ForwardPaperError(
          'ENGINE_INVARIANT_BUG_OR_TAMPER',
          `지원되지 않는 AI Alpha 트랙 식별자입니다: ${String(rawTrack.trackId)}`,
        );
      }
      if (seenTracks.has(rawTrack.trackId)) {
        throw new ForwardPaperError(
          'ENGINE_INVARIANT_BUG_OR_TAMPER',
          `중복된 AI Alpha 트랙 등록입니다: ${rawTrack.trackId}`,
        );
      }
      seenTracks.add(rawTrack.trackId);
      if (rawTrack.shadowOnly !== true) {
        throw new ForwardPaperError(
          'ENGINE_INVARIANT_BUG_OR_TAMPER',
          `AI Alpha 트랙(${rawTrack.trackId})은 반드시 shadowOnly=true(무주문 전진검증 전용)여야 합니다.`,
        );
      }
      if (!validStatusSet.has(rawTrack.status)) {
        throw new ForwardPaperError(
          'ENGINE_INVARIANT_BUG_OR_TAMPER',
          `지원되지 않는 AI Alpha 트랙 상태입니다: ${String(rawTrack.status)}`,
        );
      }
      const artifactId = typeof rawTrack.artifactId === 'string' ? rawTrack.artifactId.trim() : '';
      const datasetDigest =
        typeof rawTrack.datasetDigest === 'string' ? rawTrack.datasetDigest.trim() : '';
      if (artifactId.length === 0 || datasetDigest.length === 0) {
        throw new ForwardPaperError(
          'ENGINE_INVARIANT_BUG_OR_TAMPER',
          `AI Alpha 트랙(${rawTrack.trackId})의 artifactId/datasetDigest가 비어 있습니다.`,
        );
      }
      if (!Number.isInteger(rawTrack.horizonDays) || rawTrack.horizonDays < 1) {
        throw new ForwardPaperError(
          'ENGINE_INVARIANT_BUG_OR_TAMPER',
          `AI Alpha 트랙(${rawTrack.trackId})의 horizonDays는 1 이상의 정수여야 합니다.`,
        );
      }
      if (typeof rawTrack.gate1Passed !== 'boolean') {
        throw new ForwardPaperError(
          'ENGINE_INVARIANT_BUG_OR_TAMPER',
          `AI Alpha 트랙(${rawTrack.trackId})의 gate1Passed는 boolean이어야 합니다.`,
        );
      }
      // PR #510 MN-5: gate1Passed !== true일 때 모순된 승격 상태(candidate/paper_probation) 동결 차단
      if (rawTrack.gate1Passed !== true && rawTrack.status !== 'research_only') {
        throw new ForwardPaperError(
          'ENGINE_INVARIANT_BUG_OR_TAMPER',
          `AI Alpha 트랙(${rawTrack.trackId})은 gate1Passed !== true일 때 status='research_only'만 허용됩니다(현재: ${rawTrack.status}).`,
        );
      }
      const defaultCap =
        rawTrack.trackId === 'krx_stock_s'
          ? sleeveACap
          : rawTrack.trackId === 'krx_etf_e'
            ? sleeveBCap
            : sleeveACap + sleeveBCap;
      const cap =
        rawTrack.initialCapitalWon !== undefined
          ? Math.round(rawTrack.initialCapitalWon)
          : defaultCap;
      if (!Number.isFinite(cap) || cap <= 0) {
        throw new ForwardPaperError(
          'ENGINE_INVARIANT_BUG_OR_TAMPER',
          `AI Alpha 트랙(${rawTrack.trackId})의 initialCapitalWon은 양수여야 합니다.`,
        );
      }
      let shareFields: { readonly weightShareA?: number; readonly weightShareB?: number } = {};
      if (rawTrack.trackId === 'dual_ab') {
        const shareA = rawTrack.weightShareA ?? 0.5;
        const shareB = rawTrack.weightShareB ?? 0.5;
        if (
          !Number.isFinite(shareA) ||
          !Number.isFinite(shareB) ||
          shareA < 0 ||
          shareB < 0 ||
          Math.abs(shareA + shareB - 1) > 1e-6
        ) {
          throw new ForwardPaperError(
            'ENGINE_INVARIANT_BUG_OR_TAMPER',
            `dual_ab의 weightShareA(${shareA})+weightShareB(${shareB})는 합이 1.0인 음이 아닌 유한수여야 합니다.`,
          );
        }
        shareFields = { weightShareA: shareA, weightShareB: shareB };
      }
      const portfolioId =
        rawTrack.portfolioId && rawTrack.portfolioId.trim().length > 0
          ? rawTrack.portfolioId.trim()
          : FORWARD_AI_ALPHA_PORTFOLIO_IDS[rawTrack.trackId];
      normalizedTracks.push(
        Object.freeze({
          trackId: rawTrack.trackId,
          portfolioId,
          artifactId,
          datasetDigest,
          horizonDays: rawTrack.horizonDays,
          gate1Passed: rawTrack.gate1Passed,
          status: rawTrack.status,
          shadowOnly: true as const,
          initialCapitalWon: cap,
          ...shareFields,
        }),
      );
    }
    normalizedTracks.sort((a, b) => compareAsciiLex(a.trackId, b.trackId));
    frozenAiAlphaTracks = Object.freeze(normalizedTracks);
  }

  const config: FrozenAlphaForwardPaperConfig = Object.freeze({
    versionId: (input.versionId ?? ALPHA_FORWARD_PAPER_VERSION_ID).trim(),
    rebalanceEveryTradingDays: rebDays,
    phaseOffset,
    baseLookbackDays: Math.max(5, Math.round(input.baseLookbackDays ?? 20)),
    trendSmaDays: Math.max(15, Math.round(input.trendSmaDays ?? 60)),
    sleeveATopN: Math.max(1, Math.round(input.sleeveATopN ?? 4)),
    sleeveBTopN: Math.max(1, Math.round(input.sleeveBTopN ?? 2)),
    exploratoryTopN: Math.max(1, Math.round(input.exploratoryTopN ?? 3)),
    rebalanceBandAbs: input.rebalanceBandAbs ?? 0.05,
    sleeveAInitialCapitalWon: sleeveACap,
    sleeveBInitialCapitalWon: sleeveBCap,
    feeBps: input.feeBps ?? 2,
    stockSellTransactionTaxBps: input.stockSellTransactionTaxBps ?? 20,
    etfSellTransactionTaxBps: input.etfSellTransactionTaxBps ?? 0,
    slippageTiersBps: Object.freeze(normalizedTiers),
    minEntry60dMedianAdvWon: Math.round(input.minEntry60dMedianAdvWon ?? 2_000_000_000),
    maxDailyOrderPctOf20dMedianAdv: input.maxDailyOrderPctOf20dMedianAdv ?? 1.0,
    generalDividendWithholdingRate: input.generalDividendWithholdingRate ?? 0.154,
    comprehensiveTaxThresholdWon: Math.round(input.comprehensiveTaxThresholdWon ?? 20_000_000),
    comprehensiveMarginalTaxRate: input.comprehensiveMarginalTaxRate ?? 0.385,
    irpRiskyAssetCapRatio: input.irpRiskyAssetCapRatio ?? 0.7,
    stock2022Top40Codes: Object.freeze([
      ...(input.stock2022Top40Codes ?? FROZEN_2022_TOP40_STOCK_CODES),
    ]),
    etfFull1x110Codes: Object.freeze([
      ...(input.etfFull1x110Codes ?? FROZEN_FULL_1X_110_ETF_CODES),
    ]),
    pensionEligibleSpot98Codes: Object.freeze([
      ...(input.pensionEligibleSpot98Codes ?? FROZEN_PENSION_SPOT_1X_98_ETF_CODES),
    ]),
    pensionEligibleWhitelist: normalizedWhitelist,
    bm1Code: (input.bm1Code ?? '069500').trim(),
    bm2Code: (input.bm2Code ?? '360750').trim(),
    killSwitchThresholds,
    evaluationGates,
    predictionBandCaveatNote: FORWARD_PREDICTION_BAND_CAVEAT_NOTE,
    ...(frozenAiAlphaTracks ? { aiAlphaTracks: frozenAiAlphaTracks } : {}),
  });

  const configFreezeSha256 = canonicalJsonSha256(config);
  return { config, configFreezeSha256 };
}

/**
 * AI Alpha 트랙 목표 비중 맵을 Fail-Closed 검증 및 결정론적 키 정렬한다.
 * `NaN`/`Infinity`, 음수, 1.0 초과 비중, 합계 `> 1.0 + 1e-6`은 즉시 `ForwardPaperError`를 던진다.
 */
export function normalizeAiAlphaTargetWeights(
  weights: Readonly<Record<string, number>> | null,
  label: string,
): Readonly<Record<string, number>> | null {
  if (weights === null) return null;
  if (typeof weights !== 'object' || Array.isArray(weights)) {
    throw new ForwardPaperError('ENGINE_INVARIANT_BUG_OR_TAMPER', `${label}는 객체여야 합니다.`);
  }
  const keys = Object.keys(weights).sort(compareAsciiLex);
  const out: Record<string, number> = {};
  const seenTrimmed = new Set<string>();
  let sum = 0;
  for (const code of keys) {
    const trimmed = code.trim();
    if (trimmed.length === 0) {
      throw new ForwardPaperError(
        'ENGINE_INVARIANT_BUG_OR_TAMPER',
        `${label}에 빈 종목 코드가 포함되어 있습니다.`,
      );
    }
    if (trimmed === '__proto__' || trimmed === 'constructor' || trimmed === 'prototype') {
      throw new ForwardPaperError(
        'ENGINE_INVARIANT_BUG_OR_TAMPER',
        `${label}에 허용되지 않은 속성 키('${trimmed}')가 포함되어 있습니다.`,
      );
    }
    // PR #510 MN-7: trim() 후 중복 종목코드 덮어쓰기 차단
    if (seenTrimmed.has(trimmed)) {
      throw new ForwardPaperError(
        'ENGINE_INVARIANT_BUG_OR_TAMPER',
        `${label}에 공백 제거 후 중복된 종목 코드('${trimmed}')가 포함되어 있습니다.`,
      );
    }
    seenTrimmed.add(trimmed);
    const w = weights[code]!;
    if (typeof w !== 'number' || !Number.isFinite(w) || w < 0 || w > 1) {
      throw new ForwardPaperError(
        'ENGINE_INVARIANT_BUG_OR_TAMPER',
        `${label}.${trimmed} 비중(${String(w)})은 [0, 1] 범위의 유한수여야 합니다.`,
      );
    }
    if (w > 0) {
      out[trimmed] = w;
      sum += w;
    }
  }
  if (!Number.isFinite(sum) || sum > 1 + 1e-6) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      `${label} 비중 합계(${sum})가 1.0을 초과했습니다.`,
    );
  }
  return Object.freeze(out);
}

/** `buildDualAbTargetWeights` 편측 `null`(보유 유지) 시 직전 확정 슬리브 목표 비중 보존 옵션 (`MN-3`). */
export interface DualAbHeldSleeveFallback {
  readonly stockWeights?: Readonly<Record<string, number>> | null;
  readonly etfWeights?: Readonly<Record<string, number>> | null;
}

/**
 * 주식(`krx_stock_s`)과 ETF(`krx_etf_e`) 목표 비중을 결정론적으로 결합해 `dual_ab` 목표 비중을 산출한다.
 * - 둘 다 `null`이면 `null`(양 슬리브 모두 보유 유지)을 반환한다.
 * - PR #512 MN-3: 한쪽 슬리브만 `null`(보유 유지)일 때 이를 현금(`{}`)으로 묵시 해석해 청산하는 의미 불일치를 차단한다.
 *   편측 `null` 슬리브(결합 비중 > 0)는 `prevSleeveWeights`에 직전 확정 목표 비중이 제공된 경우 그 비중을 유지하고,
 *   직전 비중이 없으면 Fail-Closed `ForwardPaperError`를 던진다(전량 현금 의도는 반드시 `{}`로 명시).
 */
export function buildDualAbTargetWeights(
  stockWeights: Readonly<Record<string, number>> | null,
  etfWeights: Readonly<Record<string, number>> | null,
  shareA = 0.5,
  shareB = 0.5,
  prevSleeveWeights?: DualAbHeldSleeveFallback,
): Readonly<Record<string, number>> | null {
  if (
    !Number.isFinite(shareA) ||
    !Number.isFinite(shareB) ||
    shareA < 0 ||
    shareB < 0 ||
    Math.abs(shareA + shareB - 1) > 1e-6
  ) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      `dual_ab 결합 비중(${shareA}, ${shareB})의 합은 1.0이어야 합니다.`,
    );
  }
  if (stockWeights === null && etfWeights === null) return null;

  let resolvedStock: Readonly<Record<string, number>>;
  if (stockWeights !== null) {
    resolvedStock = stockWeights;
  } else if (shareA === 0) {
    resolvedStock = {};
  } else if (
    prevSleeveWeights?.stockWeights !== undefined &&
    prevSleeveWeights.stockWeights !== null
  ) {
    resolvedStock = prevSleeveWeights.stockWeights;
  } else {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      'AI_ALPHA_DUAL_AB_ASYMMETRIC_HOLD: krx_stock_s가 보유 유지(null)이고 krx_etf_e가 리밸런싱일 때 직전 주식 슬리브 목표 비중 없이는 현금({})으로 묵시 청산할 수 없습니다(현금 목표는 {}로 명시하세요).',
    );
  }

  let resolvedEtf: Readonly<Record<string, number>>;
  if (etfWeights !== null) {
    resolvedEtf = etfWeights;
  } else if (shareB === 0) {
    resolvedEtf = {};
  } else if (
    prevSleeveWeights?.etfWeights !== undefined &&
    prevSleeveWeights.etfWeights !== null
  ) {
    resolvedEtf = prevSleeveWeights.etfWeights;
  } else {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      'AI_ALPHA_DUAL_AB_ASYMMETRIC_HOLD: krx_etf_e가 보유 유지(null)이고 krx_stock_s가 리밸런싱일 때 직전 ETF 슬리브 목표 비중 없이는 현금({})으로 묵시 청산할 수 없습니다(현금 목표는 {}로 명시하세요).',
    );
  }

  const normA = normalizeAiAlphaTargetWeights(resolvedStock, 'krx_stock_s')!;
  const normB = normalizeAiAlphaTargetWeights(resolvedEtf, 'krx_etf_e')!;
  const combined: Record<string, number> = {};
  for (const [code, w] of Object.entries(normA)) {
    combined[code] = (combined[code] ?? 0) + w * shareA;
  }
  for (const [code, w] of Object.entries(normB)) {
    combined[code] = (combined[code] ?? 0) + w * shareB;
  }
  return normalizeAiAlphaTargetWeights(combined, 'dual_ab');
}

/**
 * 런타임 동결 설정 해시와 원장에 기록된 `expectedSha256`을 대조하여 불일치 시 즉시 `CONFIG_FREEZE_MISMATCH`를 던진다.
 */
export function assertFrozenConfigMatches(
  expectedSha256: string,
  actualConfigOrSha256: FrozenAlphaForwardPaperConfig | string,
): void {
  const actualSha =
    typeof actualConfigOrSha256 === 'string'
      ? actualConfigOrSha256
      : canonicalJsonSha256(actualConfigOrSha256);
  if (actualSha !== expectedSha256) {
    throw new ForwardPaperError(
      'CONFIG_FREEZE_MISMATCH',
      `사전 등록 설정 동결 해시가 불일치합니다(expected=${expectedSha256.slice(0, 12)}, actual=${actualSha.slice(0, 12)}).`,
      { expectedSha256, actualSha256: actualSha },
    );
  }
}

/** 표준 `CorporateActionEventRecord`와 `ForwardPaperAuxEvent` 묶음 입력. */
export interface ForwardCorporateActionBundle {
  /** 기존 `corporate_action_events` 원장의 `status === 'verified'` 이벤트 목록 (읽기 전용). */
  readonly verifiedEvents?: readonly CorporateActionEventRecord[];
  /** 전진 검증 전용 보조 verified 이벤트 목록 (`C2`: `etf_distribution`, `delisting`, `merger_terms`, `share_listing_or_pay_schedule`). */
  readonly auxEvents?: readonly ForwardPaperAuxEvent[];
}
