/**
 * 2024-2026 3개년 연 40%+ 알파 리서치용 2계층(Tier A / Tier B) ETF 후보 유니버스 및 과세·자격 규칙 정의.
 *
 * 무결성 원칙:
 * 1. 생존 편향·사후 선택 편향 0%: 모든 후보 종목은 2022-06-01 이전 상장 여부를 실측 검증하며,
 *    활성 유니버스 편입 여부는 오직 표본 외 시작 전인 2023년(2023-01-02 ~ 2023-12-28) 연간 중앙값 일거래대금만으로 결정한다.
 * 2. 2023년 거래대금 상위였으나 2024~2025년 급락한 섹터(2차전지, 차이나전기차, 차이나항셍테크 등)와
 *    전통 경기민감·방어 섹터(철강, 건설, 화학, 소비재, 보험, 게임, 리츠 등)를 모두 후보군에 포함해 사후 승자 체리피킹을 원천 차단한다.
 * 3. 과세 구분:
 *    - `kr_equity_exempt`: 국내 순수 주식형 현물 1x ETF (일반계좌 매매차익 0% 비과세)
 *    - `dividend_income_15_4`: 국내 파생형(레버리지/인버스/선물)·해외주식/파생·통화·원자재·채권 ETF (일반계좌 매도 차익 건별 15.4% 배당소득세 보수적 원천징수)
 */

export type AlphaUniverseTier = 'A' | 'B' | 'STOCK';

export type EtfTaxCategory = 'kr_equity_exempt' | 'dividend_income_15_4';

export type ResearchInstrumentKind = 'etf' | 'stock';

export type AssetDirectionRole =
  | 'equity_long_1x'
  | 'equity_long_2x'
  | 'equity_inverse_1x'
  | 'equity_inverse_2x'
  | 'fx_usd_long_1x'
  | 'fx_usd_long_2x'
  | 'fx_usd_inverse_2x'
  | 'gold_1x'
  | 'bond_1x'
  | 'bond_long_2x'
  | 'bond_inverse_1x'
  | 'commodity_1x'
  | 'commodity_inverse_1x'
  | 'cash_parking_1x'
  | 'kr_stock_1x';

export interface AlphaUniverseCandidateSpec {
  readonly code: string;
  readonly expectedName: string;
  readonly tier: AlphaUniverseTier;
  readonly role: AssetDirectionRole;
  /** 동일 기초지수·배율 중복 상장 ETF 중 T-1 롤링 중앙값 거래대금 최상위 1종목만 대표로 선택하기 위한 클러스터 키. */
  readonly duplicateBenchmarkGroup: string;
  /** 현물계좌 1x/2x 연속 변동성 타기팅 보간용 기초자산 패밀리 키 (`null`이면 단독 1x/인버스 자산). */
  readonly leveragePairFamily: string | null;
  readonly leverageMultiple: 1 | 2 | -1 | -2;
  readonly taxCategory: EtfTaxCategory;
  readonly assetClassLabel: string;
  /** 증권 종류 (`'etf'` 기본값, `'stock'` 국내 상장 보통주). */
  readonly instrumentKind?: ResearchInstrumentKind;
  /** 매도 시 증권거래세·농특세 합산 비용 (bps; ETF = 0, 국내 상장 개별주식 = 보수적 20 bps). */
  readonly sellTransactionTaxBps?: number;
  /**
   * 연금저축펀드 적격 실물 현물 `1x` ETF 여부:
   * - 개별주식(`stock`), 레버리지(`2x`/`-2x`), 인버스(`-1x`), 머니마켓 제외
   * - 선물(`선물`)·합성(`(합성)`/`합성 H`) 등 파생상품 위험평가액 > 40% 제한 우려 파생형 `1x` ETF를 보수적으로 전량 제외한 순수 실물/현물 `1x` ETF(`411060 ACE KRX금현물` 포함).
   */
  readonly pensionSavingsEligible?: boolean;
}

/** 사전 편입 자격 하드 필터 상수 (2024-01-02 이전 데이터만 참조). */
export const UNIVERSE_MAX_FIRST_BAR_YMD = '20220601';
export const UNIVERSE_REQUIRED_LAST_BAR_YMD = '20261209';
export const UNIVERSE_LIQUIDITY_EVAL_FROM_YMD = '20230102';
export const UNIVERSE_LIQUIDITY_EVAL_TO_YMD = '20231228';
/** 기본 유동성 하드 필터: 2023년 연간 중앙값 일거래대금 >= 10억 원 (1억/5억 계좌 체결 시 거래대금 1% 이내 슬리피지 현실성 보장). */
export const DEFAULT_MIN_2023_MEDIAN_TRADING_VALUE_WON = 1_000_000_000;

/**
 * Tier A (순수 거시·양방향 코어 벤치마크 후보 22종) + Tier B (국내외 전 섹터·테마 후보 28종) = 총 50종.
 */
export const ALPHA_2024_2026_CANDIDATE_SPECS: readonly AlphaUniverseCandidateSpec[] = [
  // =========================================================================
  // Tier A: 순수 거시 · 양방향 코어 유니버스 (섹터 선택 편향 0%)
  // =========================================================================
  {
    code: '069500',
    expectedName: 'KODEX 200',
    tier: 'A',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'KOSPI200_1X',
    leveragePairFamily: 'KOSPI200_LONG',
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 대형주 1x',
  },
  {
    code: '122630',
    expectedName: 'KODEX 레버리지',
    tier: 'A',
    role: 'equity_long_2x',
    duplicateBenchmarkGroup: 'KOSPI200_2X',
    leveragePairFamily: 'KOSPI200_LONG',
    leverageMultiple: 2,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '국내 대형주 2x',
  },
  {
    code: '229200',
    expectedName: 'KODEX 코스닥150',
    tier: 'A',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'KOSDAQ150_1X',
    leveragePairFamily: 'KOSDAQ150_LONG',
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 코스닥 1x',
  },
  {
    code: '233740',
    expectedName: 'KODEX 코스닥150레버리지',
    tier: 'A',
    role: 'equity_long_2x',
    duplicateBenchmarkGroup: 'KOSDAQ150_2X',
    leveragePairFamily: 'KOSDAQ150_LONG',
    leverageMultiple: 2,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '국내 코스닥 2x',
  },
  {
    code: '114800',
    expectedName: 'KODEX 인버스',
    tier: 'A',
    role: 'equity_inverse_1x',
    duplicateBenchmarkGroup: 'KOSPI200_INV1X',
    leveragePairFamily: 'KOSPI200_SHORT',
    leverageMultiple: -1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '국내 대형주 인버스 -1x',
  },
  {
    code: '252670',
    expectedName: 'KODEX 200선물인버스2X',
    tier: 'A',
    role: 'equity_inverse_2x',
    duplicateBenchmarkGroup: 'KOSPI200_INV2X',
    leveragePairFamily: 'KOSPI200_SHORT',
    leverageMultiple: -2,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '국내 대형주 인버스 -2x',
  },
  {
    code: '251340',
    expectedName: 'KODEX 코스닥150선물인버스',
    tier: 'A',
    role: 'equity_inverse_1x',
    duplicateBenchmarkGroup: 'KOSDAQ150_INV1X',
    leveragePairFamily: null,
    leverageMultiple: -1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '국내 코스닥 인버스 -1x',
  },
  {
    code: '133690',
    expectedName: 'TIGER 미국나스닥100',
    tier: 'A',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'US_NDX_1X',
    leveragePairFamily: 'US_NDX_LONG',
    leverageMultiple: 1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '미국 나스닥100 1x (환노출)',
  },
  {
    code: '379810',
    expectedName: 'KODEX 미국나스닥100',
    tier: 'A',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'US_NDX_1X',
    leveragePairFamily: 'US_NDX_LONG',
    leverageMultiple: 1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '미국 나스닥100 1x (환노출)',
  },
  {
    code: '360750',
    expectedName: 'TIGER 미국S&P500',
    tier: 'A',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'US_SPX_1X',
    leveragePairFamily: 'US_SPX_LONG',
    leverageMultiple: 1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '미국 S&P500 1x (환노출)',
  },
  {
    code: '379800',
    expectedName: 'KODEX 미국S&P500',
    tier: 'A',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'US_SPX_1X',
    leveragePairFamily: 'US_SPX_LONG',
    leverageMultiple: 1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '미국 S&P500 1x (환노출)',
  },
  {
    code: '409820',
    expectedName: 'KODEX 미국나스닥100레버리지(합성 H)',
    tier: 'A',
    role: 'equity_long_2x',
    duplicateBenchmarkGroup: 'US_NDX_2X',
    leveragePairFamily: 'US_NDX_LONG',
    leverageMultiple: 2,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '미국 나스닥100 2x (환헤지)',
  },
  {
    code: '418660',
    expectedName: 'TIGER 미국나스닥100레버리지(합성)',
    tier: 'A',
    role: 'equity_long_2x',
    duplicateBenchmarkGroup: 'US_NDX_2X_UNHEDGED',
    leveragePairFamily: 'US_NDX_LONG',
    leverageMultiple: 2,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '미국 나스닥100 2x (환노출)',
  },
  {
    code: '225040',
    expectedName: 'TIGER 미국S&P500레버리지(합성 H)',
    tier: 'A',
    role: 'equity_long_2x',
    duplicateBenchmarkGroup: 'US_SPX_2X',
    leveragePairFamily: 'US_SPX_LONG',
    leverageMultiple: 2,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '미국 S&P500 2x (환헤지)',
  },
  {
    code: '409810',
    expectedName: 'KODEX 미국나스닥100선물인버스(H)',
    tier: 'A',
    role: 'equity_inverse_1x',
    duplicateBenchmarkGroup: 'US_NDX_INV1X',
    leveragePairFamily: null,
    leverageMultiple: -1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '미국 나스닥100 인버스 -1x',
  },
  {
    code: '261240',
    expectedName: 'KODEX 미국달러선물',
    tier: 'A',
    role: 'fx_usd_long_1x',
    duplicateBenchmarkGroup: 'USD_FX_1X',
    leveragePairFamily: 'USD_FX_LONG',
    leverageMultiple: 1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '미국달러선물 1x',
  },
  {
    code: '261250',
    expectedName: 'KODEX 미국달러선물레버리지',
    tier: 'A',
    role: 'fx_usd_long_2x',
    duplicateBenchmarkGroup: 'USD_FX_2X',
    leveragePairFamily: 'USD_FX_LONG',
    leverageMultiple: 2,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '미국달러선물 2x',
  },
  {
    code: '261260',
    expectedName: 'KODEX 미국달러선물인버스2X',
    tier: 'A',
    role: 'fx_usd_inverse_2x',
    duplicateBenchmarkGroup: 'USD_FX_INV2X',
    leveragePairFamily: null,
    leverageMultiple: -2,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '미국달러선물 인버스 -2x',
  },
  {
    code: '132030',
    expectedName: 'KODEX 골드선물(H)',
    tier: 'A',
    role: 'gold_1x',
    duplicateBenchmarkGroup: 'GOLD_HEDGED_1X',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '금선물 1x (환헤지)',
  },
  {
    code: '411060',
    expectedName: 'ACE KRX금현물',
    tier: 'A',
    role: 'gold_1x',
    duplicateBenchmarkGroup: 'GOLD_SPOT_UNHEDGED_1X',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: 'KRX 금현물 1x (환노출)',
  },
  {
    code: '148070',
    expectedName: 'KIWOOM 국고채10년',
    tier: 'A',
    role: 'bond_1x',
    duplicateBenchmarkGroup: 'KR_BOND10Y_1X',
    leveragePairFamily: 'KR_BOND10Y_LONG',
    leverageMultiple: 1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '국내 국고채 10년 1x',
  },
  {
    code: '305080',
    expectedName: 'TIGER 미국채10년선물',
    tier: 'A',
    role: 'bond_1x',
    duplicateBenchmarkGroup: 'US_BOND10Y_1X',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '미국채 10년선물 1x (환노출)',
  },

  // =========================================================================
  // Tier B: 2023년 사전 유동성 기준 주요 국내 업종 · 글로벌 섹터 확장 후보군 (28종)
  // =========================================================================
  {
    code: '091160',
    expectedName: 'KODEX 반도체',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_SEMI',
    leveragePairFamily: 'SECTOR_KR_SEMI_LONG',
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 반도체',
  },
  {
    code: '396500',
    expectedName: 'TIGER 반도체TOP10',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_SEMI',
    leveragePairFamily: 'SECTOR_KR_SEMI_LONG',
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 반도체TOP10',
  },
  {
    code: '305720',
    expectedName: 'KODEX 2차전지산업',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_BATTERY',
    leveragePairFamily: 'SECTOR_KR_BATTERY_LONG',
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 2차전지',
  },
  {
    code: '305540',
    expectedName: 'TIGER 2차전지테마',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_BATTERY',
    leveragePairFamily: 'SECTOR_KR_BATTERY_LONG',
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 2차전지테마',
  },
  {
    code: '091180',
    expectedName: 'KODEX 자동차',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_AUTO',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 자동차',
  },
  {
    code: '091170',
    expectedName: 'KODEX 은행',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_BANK',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 은행',
  },
  {
    code: '102970',
    expectedName: 'KODEX 증권',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_SECURITIES',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 증권',
  },
  {
    code: '140700',
    expectedName: 'KODEX 보험',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_INSURANCE',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 보험',
  },
  {
    code: '244580',
    expectedName: 'KODEX 바이오',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_BIO',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 바이오',
  },
  {
    code: '266420',
    expectedName: 'KODEX 헬스케어',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_HEALTHCARE',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 헬스케어',
  },
  {
    code: '139230',
    expectedName: 'TIGER 200 중공업',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_HEAVY_SHIP',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 중공업/조선',
  },
  {
    code: '102960',
    expectedName: 'KODEX 기계장비',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_MACHINERY',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 기계장비',
  },
  {
    code: '117460',
    expectedName: 'KODEX 에너지화학',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_ENERGY_CHEM',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 에너지화학',
  },
  {
    code: '117680',
    expectedName: 'KODEX 철강',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_STEEL',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 철강',
  },
  {
    code: '117700',
    expectedName: 'KODEX 건설',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_CONSTRUCT',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 건설',
  },
  {
    code: '140710',
    expectedName: 'KODEX 운송',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_TRANSPORT',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 운송',
  },
  {
    code: '266360',
    expectedName: 'KODEX K콘텐츠',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_MEDIA',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 미디어/콘텐츠',
  },
  {
    code: '266370',
    expectedName: 'KODEX IT',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_SEMI',
    leveragePairFamily: 'SECTOR_KR_SEMI_LONG',
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 반도체/IT',
  },
  {
    code: '266390',
    expectedName: 'KODEX 경기소비재',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_CONS_DISC',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 경기소비재',
  },
  {
    code: '266410',
    expectedName: 'KODEX 필수소비재',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_CONS_STAPLES',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 필수소비재',
  },
  {
    code: '228790',
    expectedName: 'TIGER 화장품',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_COSMETICS',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 화장품',
  },
  {
    code: '300610',
    expectedName: 'TIGER K게임',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_GAME',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 게임',
  },
  {
    code: '161510',
    expectedName: 'PLUS 고배당주',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_KR_DIVIDEND',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: '국내 섹터 · 고배당주',
  },
  {
    code: '381180',
    expectedName: 'TIGER 미국필라델피아반도체나스닥',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_US_SEMI',
    leveragePairFamily: 'SECTOR_US_SEMI_LONG',
    leverageMultiple: 1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '글로벌 섹터 · 미국반도체',
  },
  {
    code: '381170',
    expectedName: 'TIGER 미국테크TOP10 INDXX',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_US_TECH_TOP10',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '글로벌 섹터 · 미국빅테크TOP10',
  },
  {
    code: '371460',
    expectedName: 'TIGER 차이나전기차SOLACTIVE',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_CN_EV',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '글로벌 섹터 · 차이나전기차',
  },
  {
    code: '371160',
    expectedName: 'TIGER 차이나항셍테크',
    tier: 'B',
    role: 'equity_long_1x',
    duplicateBenchmarkGroup: 'SECTOR_CN_HSTECH',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '글로벌 섹터 · 차이나항셍테크',
  },
  {
    code: '261220',
    expectedName: 'KODEX WTI원유선물(H)',
    tier: 'B',
    role: 'commodity_1x',
    duplicateBenchmarkGroup: 'COMMODITY_WTI_OIL',
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'dividend_income_15_4',
    assetClassLabel: '원자재 · WTI원유선물',
  },
] as const;

const EXISTING_SPEC_BY_CODE = new Map<string, AlphaUniverseCandidateSpec>(
  ALPHA_2024_2026_CANDIDATE_SPECS.map((s) => [s.code, s]),
);

/**
 * 연금저축펀드(소득세법 시행령·자본시장법 연금계좌 편입 기준)에서 파생상품 위험평가액(>40%) 매수 제한에 걸리지 않는
 * 보수적 실물·현물 `1x` 정방향 ETF인지 판정한다.
 * - 제외: 국내 보통주(`stock`), 레버리지(`2x`), 인버스(`-1x`/`-2x`), 머니마켓(`cash_parking_1x`),
 *         및 종목명에 `선물` 또는 `합성`(`(합성`, `합성)`, `합성 H`)이 포함된 모든 파생·스왑형 `1x` ETF
 *         (예: `261240 미국달러선물`, `132030 골드선물(H)`, `305080 미국채10년선물`, `261220 WTI원유선물`, `292560 일본엔선물`, `200250 인도Nifty50(합성)` 등).
 * - 포함: 국내외 현물 주식/섹터/채권 `1x` ETF 및 KRX 금시장 실물 보유형 `411060 ACE KRX금현물`.
 */
export function isPensionSavingsEligibleSpot1xEtf(params: {
  readonly instrumentKind?: ResearchInstrumentKind;
  readonly leverageMultiple: 1 | 2 | -1 | -2;
  readonly role: AssetDirectionRole;
  readonly name: string;
}): boolean {
  if ((params.instrumentKind ?? 'etf') !== 'etf') return false;
  if (params.leverageMultiple !== 1) return false;
  if (params.role.includes('inverse') || params.role === 'cash_parking_1x') return false;
  if (/(선물|\(합성|합성\)|합성\s*H)/i.test(params.name.trim())) return false;
  return true;
}

/**
 * 종목 코드 사전 테이블(`EXISTING_SPEC_BY_CODE`)을 참조하지 않고 오직 종목명·코드 규칙만으로
 * KRX ETF의 과세 구분, 배율, 기초지수 중복 클러스터, 연금저축 적격성을 결정론적으로 분류한다.
 */
export function classifyKrxEtfByNameRule(
  code: string,
  name: string,
): AlphaUniverseCandidateSpec {
  const trimmed = name.trim();
  const isInverse2x = /(인버스\s*2X|선물인버스2X)/i.test(trimmed);
  const isInverse1x = !isInverse2x && /인버스/i.test(trimmed);
  const isLeverage2x =
    !isInverse2x &&
    !isInverse1x &&
    /(레버리지|2X|울트라선물)/i.test(trimmed) &&
    !/국채울트라/i.test(trimmed);
  const leverageMultiple: 1 | 2 | -1 | -2 = isInverse2x
    ? -2
    : isInverse1x
      ? -1
      : isLeverage2x
        ? 2
        : 1;

  const isForeign =
    /(미국|차이나|중국|일본|니케이|Nikkei|TOPIX|인도|Nifty|베트남|VN30|인도네시아|유럽|유로스톡스|독일|글로벌|선진국|신흥국|S&P|나스닥|필라델피아|다우존스|항셍|HSCEI|CSI|심천|ChiNext|과창판|STAR50|라틴|러시아|대만|MSCI\s*(?!Korea))/i.test(
      trimmed,
    );
  const isDerivativeOrSynthetic =
    /(레버리지|인버스|2X|선물|\(합성|합성\)|합성 H|\(H\)|\sH\)|커버드콜|울트라|스트립|TRF|TDF)/i.test(
      trimmed,
    );
  const isCashParking =
    /(CD금리|KOFR|머니마켓|단기통안채|단기채권|단기국공채|단기변동금리|전단채)/i.test(trimmed);
  const isBond =
    !isCashParking &&
    /(채권|국고채|국채|통안채|회사채|금융채|중장기국채)/i.test(trimmed) &&
    !/채권혼합|미국채혼합/i.test(trimmed);
  const isMixedOrReit = /(채권혼합|미국채혼합|TRF|TDF|리츠|인프라)/i.test(trimmed);
  const isGold = /(골드|금현물)/i.test(trimmed) && !/금은선물/i.test(trimmed);
  const isCommodity =
    !isGold && /(은선물|금은선물|구리|원유|WTI|농산물|원자재|탄소|팔라듐)/i.test(trimmed);
  const isUsdFx = /미국달러선물/i.test(trimmed);
  const isOtherFx = !isUsdFx && /(엔선물|유로선물)/i.test(trimmed);

  const taxCategory: EtfTaxCategory =
    !isForeign &&
    !isDerivativeOrSynthetic &&
    !isCashParking &&
    !isBond &&
    !isMixedOrReit &&
    !isGold &&
    !isCommodity &&
    !isUsdFx &&
    !isOtherFx
      ? 'kr_equity_exempt'
      : 'dividend_income_15_4';

  let role: AssetDirectionRole = 'equity_long_1x';
  if (isCashParking) {
    role = 'cash_parking_1x';
  } else if (isUsdFx) {
    role =
      leverageMultiple === 2
        ? 'fx_usd_long_2x'
        : leverageMultiple === -2
          ? 'fx_usd_inverse_2x'
          : leverageMultiple === -1
            ? 'equity_inverse_1x'
            : 'fx_usd_long_1x';
  } else if (isGold) {
    role = 'gold_1x';
  } else if (isCommodity || isOtherFx) {
    role = leverageMultiple < 0 ? 'commodity_inverse_1x' : 'commodity_1x';
  } else if (isBond) {
    role =
      leverageMultiple === 2
        ? 'bond_long_2x'
        : leverageMultiple < 0
          ? 'bond_inverse_1x'
          : 'bond_1x';
  } else if (leverageMultiple === 2) {
    role = 'equity_long_2x';
  } else if (leverageMultiple === -1) {
    role = 'equity_inverse_1x';
  } else if (leverageMultiple === -2) {
    role = 'equity_inverse_2x';
  }

  let tier: AlphaUniverseTier = 'B';
  let duplicateBenchmarkGroup = `MASTER_ETF_${code}`;
  let leveragePairFamily: string | null = null;
  let assetClassLabel = `KRX 마스터 ETF · ${trimmed}`;
  const multSuffix =
    leverageMultiple === 2
      ? '2X'
      : leverageMultiple === -1
        ? 'INV1X'
        : leverageMultiple === -2
          ? 'INV2X'
          : '1X';

  if (isCashParking) {
    tier = 'A';
    duplicateBenchmarkGroup = 'KR_CASH_PARKING_1X';
    assetClassLabel = '단기금리·머니마켓 1x';
  } else if (isUsdFx) {
    tier = 'A';
    duplicateBenchmarkGroup =
      leverageMultiple === -2 ? 'USD_FX_INV2X' : `USD_FX_${multSuffix}`;
    leveragePairFamily = leverageMultiple > 0 ? 'USD_FX_LONG' : null;
    assetClassLabel = `미국달러선물 ${leverageMultiple}x`;
  } else if (isOtherFx) {
    if (/엔선물/i.test(trimmed)) {
      duplicateBenchmarkGroup = `FX_JPY_${multSuffix}`;
      assetClassLabel = `통화 · 일본엔선물 ${leverageMultiple}x`;
    } else {
      duplicateBenchmarkGroup = `FX_EUR_${multSuffix}`;
      assetClassLabel = `통화 · 유로선물 ${leverageMultiple}x`;
    }
  } else if (isGold) {
    tier = 'A';
    duplicateBenchmarkGroup = /\(H\)|선물\(H\)/i.test(trimmed)
      ? 'GOLD_HEDGED_1X'
      : 'GOLD_SPOT_UNHEDGED_1X';
    assetClassLabel = '금 현물/선물 1x';
  } else if (isBond) {
    tier = 'A';
    if (/미국.*30년/i.test(trimmed)) {
      duplicateBenchmarkGroup = `US_BOND30Y_${multSuffix}`;
    } else if (/미국.*10년/i.test(trimmed)) {
      duplicateBenchmarkGroup = `US_BOND10Y_${multSuffix}`;
    } else if (/30년/i.test(trimmed)) {
      duplicateBenchmarkGroup = `KR_BOND30Y_${multSuffix}`;
    } else if (/10년/i.test(trimmed)) {
      duplicateBenchmarkGroup = `KR_BOND10Y_${multSuffix}`;
      if (leverageMultiple > 0) leveragePairFamily = 'KR_BOND10Y_LONG';
    } else {
      duplicateBenchmarkGroup = `KR_BOND_BROAD_${multSuffix}`;
    }
    assetClassLabel = `채권 ${leverageMultiple}x`;
  } else if (
    /(^|\s)(200|200TR|200ESG|코스피|코스피100|코스피50|코스피TR|코스피액티브|MSCI Korea|코리아TOP10|Top5Plus|KRX300)/i.test(
      trimmed,
    ) &&
    !/(IT|중공업|건설|헬스케어|금융|철강|에너지|소비재|미국채혼합)/i.test(trimmed)
  ) {
    tier = 'A';
    duplicateBenchmarkGroup = `KOSPI200_${multSuffix}`;
    leveragePairFamily = leverageMultiple > 0 ? 'KOSPI200_LONG' : 'KOSPI200_SHORT';
    assetClassLabel = `국내 대표지수 ${leverageMultiple}x`;
  } else if (
    /(레버리지|인버스|200선물)/i.test(trimmed) &&
    !isForeign &&
    !/(코스닥|2차전지|반도체|200IT|국채|국고채|원유|달러|금은|은선물)/i.test(trimmed)
  ) {
    tier = 'A';
    duplicateBenchmarkGroup = `KOSPI200_${multSuffix}`;
    leveragePairFamily = leverageMultiple > 0 ? 'KOSPI200_LONG' : 'KOSPI200_SHORT';
    assetClassLabel = `국내 대표지수 파생 ${leverageMultiple}x`;
  } else if (/코스닥150/i.test(trimmed) && !/바이오/i.test(trimmed)) {
    tier = 'A';
    duplicateBenchmarkGroup = `KOSDAQ150_${multSuffix}`;
    leveragePairFamily = leverageMultiple > 0 ? 'KOSDAQ150_LONG' : null;
    assetClassLabel = `국내 코스닥150 ${leverageMultiple}x`;
  } else if (/미국S&P500/i.test(trimmed) && !/(에너지|산업재|바이오|배당|커버드콜)/i.test(trimmed)) {
    tier = 'A';
    duplicateBenchmarkGroup = `US_SPX_${multSuffix}`;
    leveragePairFamily = leverageMultiple > 0 ? 'US_SPX_LONG' : null;
    assetClassLabel = `미국 S&P500 ${leverageMultiple}x`;
  } else if (/미국나스닥100/i.test(trimmed)) {
    tier = 'A';
    const isUnhedged2x = leverageMultiple === 2 && !/\(H\)|\sH\)/i.test(trimmed);
    duplicateBenchmarkGroup = isUnhedged2x ? 'US_NDX_2X_UNHEDGED' : `US_NDX_${multSuffix}`;
    leveragePairFamily = leverageMultiple > 0 ? 'US_NDX_LONG' : null;
    assetClassLabel = `미국 나스닥100 ${leverageMultiple}x`;
  } else if (/(미국필라델피아반도체|미국반도체|글로벌AI반도체)/i.test(trimmed)) {
    duplicateBenchmarkGroup =
      leverageMultiple === 1 ? 'SECTOR_US_SEMI' : `SECTOR_US_SEMI_${multSuffix}`;
    leveragePairFamily = leverageMultiple > 0 ? 'SECTOR_US_SEMI_LONG' : null;
    assetClassLabel = `글로벌 섹터 · 미국반도체 ${leverageMultiple}x`;
  } else if (/(미국테크TOP10|미국빅테크|미국나스닥테크|미국나스닥AI테크)/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_US_TECH_TOP10';
    assetClassLabel = '글로벌 섹터 · 미국빅테크';
  } else if (/(미국배당다우존스|S&P500배당|미국다우존스)/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_US_DIVIDEND_DOW';
    assetClassLabel = '글로벌 섹터 · 미국배당/다우';
  } else if (!isForeign && /(반도체|200\s*IT|200IT|IT플러스|(?:\s|^)IT(?:\s|$))/i.test(trimmed)) {
    duplicateBenchmarkGroup =
      leverageMultiple === 1 ? 'SECTOR_KR_SEMI' : `SECTOR_KR_SEMI_${multSuffix}`;
    leveragePairFamily = leverageMultiple > 0 ? 'SECTOR_KR_SEMI_LONG' : null;
    assetClassLabel = `국내 섹터 · 반도체/IT ${leverageMultiple}x`;
  } else if (!isForeign && /(콘텐츠|컨텐츠|미디어)/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_KR_MEDIA';
    assetClassLabel = '국내 섹터 · 미디어/콘텐츠';
  } else if (!isForeign && /2차전지/i.test(trimmed)) {
    duplicateBenchmarkGroup =
      leverageMultiple === 1 ? 'SECTOR_KR_BATTERY' : `SECTOR_KR_BATTERY_${multSuffix}`;
    leveragePairFamily = leverageMultiple > 0 ? 'SECTOR_KR_BATTERY_LONG' : null;
    assetClassLabel = `국내 섹터 · 2차전지 ${leverageMultiple}x`;
  } else if (/삼성그룹/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_KR_SAMSUNG_GROUP';
    assetClassLabel = '국내 그룹 · 삼성그룹';
  } else if (/(현대차그룹|자동차)/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_KR_AUTO';
    assetClassLabel = '국내 섹터 · 자동차/현대차그룹';
  } else if (!isForeign && /(바이오|헬스케어)/i.test(trimmed)) {
    duplicateBenchmarkGroup = /헬스케어/i.test(trimmed) ? 'SECTOR_KR_HEALTHCARE' : 'SECTOR_KR_BIO';
    assetClassLabel = '국내 섹터 · 바이오/헬스케어';
  } else if (!isForeign && /은행/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_KR_BANK';
    assetClassLabel = '국내 섹터 · 은행';
  } else if (!isForeign && /(증권|200 금융)/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_KR_SECURITIES';
    assetClassLabel = '국내 섹터 · 증권/금융';
  } else if (!isForeign && /(고배당|배당성장)/i.test(trimmed) && !isMixedOrReit) {
    duplicateBenchmarkGroup = 'SECTOR_KR_DIVIDEND';
    assetClassLabel = '국내 스타일 · 고배당';
  } else if (!isForeign && /(중공업|조선)/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_KR_HEAVY_SHIP';
    assetClassLabel = '국내 섹터 · 중공업/조선';
  } else if (!isForeign && /건설/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_KR_CONSTRUCT';
    assetClassLabel = '국내 섹터 · 건설';
  } else if (!isForeign && /보험/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_KR_INSURANCE';
    assetClassLabel = '국내 섹터 · 보험';
  } else if (!isForeign && /기계장비/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_KR_MACHINERY';
    assetClassLabel = '국내 섹터 · 기계장비';
  } else if (!isForeign && /에너지화학/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_KR_ENERGY_CHEM';
    assetClassLabel = '국내 섹터 · 에너지화학';
  } else if (!isForeign && /철강/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_KR_STEEL';
    assetClassLabel = '국내 섹터 · 철강';
  } else if (!isForeign && /운송/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_KR_TRANSPORT';
    assetClassLabel = '국내 섹터 · 운송';
  } else if (!isForeign && /경기소비재/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_KR_CONS_DISC';
    assetClassLabel = '국내 섹터 · 경기소비재';
  } else if (!isForeign && /필수소비재/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_KR_CONS_STAPLES';
    assetClassLabel = '국내 섹터 · 필수소비재';
  } else if (!isForeign && /화장품/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_KR_COSMETICS';
    assetClassLabel = '국내 섹터 · 화장품';
  } else if (!isForeign && /게임/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_KR_GAME';
    assetClassLabel = '국내 섹터 · 게임';
  } else if (/(차이나전기차|글로벌리튬)/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_CN_EV';
    assetClassLabel = '글로벌 섹터 · 차이나전기차/리튬';
  } else if (/(차이나항셍테크|차이나AI테크)/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_CN_HSTECH';
    assetClassLabel = '글로벌 섹터 · 차이나항셍테크';
  } else if (/차이나반도체/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'SECTOR_CN_SEMI';
    assetClassLabel = '글로벌 섹터 · 차이나반도체';
  } else if (/(차이나|중국)/i.test(trimmed)) {
    duplicateBenchmarkGroup = `COUNTRY_CHINA_${multSuffix}`;
    leveragePairFamily = leverageMultiple > 0 ? 'COUNTRY_CHINA_LONG' : null;
    assetClassLabel = `글로벌 국가 · 중국본토/H ${leverageMultiple}x`;
  } else if (/(일본|니케이|Nikkei|TOPIX)/i.test(trimmed)) {
    duplicateBenchmarkGroup = `COUNTRY_JAPAN_${multSuffix}`;
    leveragePairFamily = leverageMultiple > 0 ? 'COUNTRY_JAPAN_LONG' : null;
    assetClassLabel = `글로벌 국가 · 일본 ${leverageMultiple}x`;
  } else if (/(인도|Nifty)/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'COUNTRY_INDIA_1X';
    assetClassLabel = '글로벌 국가 · 인도';
  } else if (/(베트남|VN30)/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'COUNTRY_VIETNAM_1X';
    assetClassLabel = '글로벌 국가 · 베트남';
  } else if (/(원유|WTI)/i.test(trimmed)) {
    duplicateBenchmarkGroup =
      leverageMultiple < 0 ? 'COMMODITY_WTI_INV1X' : 'COMMODITY_WTI_OIL';
    assetClassLabel = `원자재 · WTI원유 ${leverageMultiple}x`;
  } else if (/(은선물|금은선물)/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'COMMODITY_SILVER_1X';
    assetClassLabel = '원자재 · 은선물';
  } else if (/구리/i.test(trimmed)) {
    duplicateBenchmarkGroup = 'COMMODITY_COPPER_1X';
    assetClassLabel = '원자재 · 구리';
  }

  const pensionSavingsEligible = isPensionSavingsEligibleSpot1xEtf({
    instrumentKind: 'etf',
    leverageMultiple,
    role,
    name: trimmed,
  });

  return {
    code,
    expectedName: trimmed,
    tier,
    role,
    duplicateBenchmarkGroup,
    leveragePairFamily,
    leverageMultiple,
    taxCategory,
    assetClassLabel,
    instrumentKind: 'etf',
    sellTransactionTaxBps: 0,
    pensionSavingsEligible,
  };
}

/**
 * KRX 종목 마스터(`group === 'EF'`)의 모든 ETF에 대해 수작업 선별 없이 종목명·코드만으로
 * 과세 구분(`0%` vs `15.4%`), 레버리지/인버스 배율, 기초지수 중복 클러스터(`duplicateBenchmarkGroup`),
 * 현물 `1x/2x` 쌍 패밀리(`leveragePairFamily`), 연금저축 적격성을 결정론적으로 분류한다.
 */
export function classifyKrxEtfFromMaster(
  code: string,
  name: string,
): AlphaUniverseCandidateSpec {
  const existing = EXISTING_SPEC_BY_CODE.get(code);
  if (existing) {
    const effectiveName = name.trim() || existing.expectedName;
    return {
      ...existing,
      instrumentKind: 'etf',
      sellTransactionTaxBps: 0,
      pensionSavingsEligible: isPensionSavingsEligibleSpot1xEtf({
        instrumentKind: 'etf',
        leverageMultiple: existing.leverageMultiple,
        role: existing.role,
        name: effectiveName,
      }),
    };
  }
  return classifyKrxEtfByNameRule(code, name);
}

/**
 * 국내 상장 보통주(`group === 'ST'`)를 리서치 유니버스 스펙으로 변환한다.
 * - 일반 위탁계좌(`1억 ~ 5억 원`, 대주주 요건 미해당)에서 양도소득세·배당소득세·금융소득종합과세 `0%` (`kr_equity_exempt`).
 * - 매도 시 증권거래세·농어촌특별세 합산 보수적 `20 bps`(`0.20%`) 및 KRX 가격대별 주식 호가 단위 라운딩 적용.
 */
export function buildDomesticCommonStockSpec(
  code: string,
  name: string,
  exchangeLabel: 'KOSPI' | 'KOSDAQ' | 'MERGED_EX_2022' = 'KOSPI',
): AlphaUniverseCandidateSpec {
  return {
    code,
    expectedName: name.trim(),
    tier: 'STOCK',
    role: 'kr_stock_1x',
    duplicateBenchmarkGroup: `KR_STOCK_${code}`,
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory: 'kr_equity_exempt',
    assetClassLabel: `국내 대형주(${exchangeLabel})`,
    instrumentKind: 'stock',
    sellTransactionTaxBps: 20,
    pensionSavingsEligible: false,
  };
}

/**
 * 2026년 현재 종목 마스터에서 흡수합병·상장폐지·시장 이전·시총 급락으로 누락될 수 있는
 * 2022년 당시 주요 고유동성 대형주 생존편향 점검 필수 후보 목록.
 * (편입 여부는 사람이 정하지 않고 오직 2022년 실측 거래대금 순위 규칙으로만 기계적으로 결정한다!)
 */
export const HISTORICAL_2022_SURVIVORSHIP_AUDIT_STOCKS: readonly {
  readonly code: string;
  readonly name: string;
  readonly note: string;
}[] = [
  { code: '091990', name: '셀트리온헬스케어', note: '2022 코스닥 시총 1~2위 · 2023.12 셀트리온 흡수합병 상장폐지' },
  { code: '008560', name: '메리츠증권', note: '2022 KOSPI200 · 2023.04 메리츠금융지주 완전자회사 주식교환 상장폐지' },
  { code: '000060', name: '메리츠화재', note: '2022 KOSPI200 · 2023.02 메리츠금융지주 완전자회사 주식교환 상장폐지' },
  { code: '066970', name: '엘앤에프', note: '2022 코스닥 거래대금 최상위 · 2024.01 KOSPI 이전상장으로 마스터 상장일 갱신' },
  { code: '022100', name: '포스코DX', note: '2024.01 KOSPI 이전상장으로 마스터 상장일 갱신' },
  { code: '034230', name: '파라다이스', note: '2024.06 KOSPI 이전상장' },
  { code: '112040', name: '위메이드', note: '2022 코인/게임 테마 거래대금 상위 후 시총 급락' },
  { code: '293490', name: '카카오게임즈', note: '2022 대형 게임주 후 시총 급락' },
  { code: '263750', name: '펄어비스', note: '2022 대형 게임주' },
  { code: '036570', name: '엔씨소프트', note: '2022 KOSPI 대형 게임주 후 급락' },
  { code: '251270', name: '넷마블', note: '2022 KOSPI 대형 게임주' },
  { code: '377300', name: '카카오페이', note: '2022 대형 플랫폼주 후 급락' },
  { code: '323410', name: '카카오뱅크', note: '2022 대형 금융플랫폼주' },
  { code: '302440', name: 'SK바이오사이언스', note: '2022 백신 대형주 후 급락' },
  { code: '361610', name: 'SK아이이테크놀로지', note: '2022 분리막 대형주 후 급락' },
  { code: '051900', name: 'LG생활건강', note: '2022 화장품 황제주 후 급락' },
  { code: '090430', name: '아모레퍼시픽', note: '2022 화장품 대형주' },
  { code: '034220', name: 'LG디스플레이', note: '2022 디스플레이 대형주' },
  { code: '011790', name: 'SKC', note: '2022 동박/소재 대형주' },
  { code: '278280', name: '천보', note: '2022 코스닥 2차전지 전해질 상위 후 급락' },
  { code: '020560', name: '아시아나항공', note: '2022 항공 거래대금 상위' },
  { code: '011170', name: '롯데케미칼', note: '2022 석유화학 대형주 후 급락' },
  { code: '009830', name: '한화솔루션', note: '2022 태양광 거래대금 상위' },
  { code: '028300', name: 'HLB', note: '2022 코스닥 바이오 거래대금 상위' },
  { code: '010950', name: 'S-Oil', note: '2022 고유가 정유 대형주' },
  { code: '011200', name: 'HMM', note: '2022 해운 거래대금 최상위' },
  { code: '003490', name: '대한항공', note: '2022 항공 대형주' },
  { code: '034020', name: '두산에너빌리티', note: '2022 원전 거래대금 최상위' },
  { code: '196170', name: '알테오젠', note: '2022 실측 거래대금 순위 통과 여부 객관 검증용' },
  { code: '003230', name: '삼양식품', note: '2022 실측 거래대금 순위 통과 여부 객관 검증용' },
] as const;
