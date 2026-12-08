/**
 * 래리 윌리엄스 변동성 돌파(Larry Williams Volatility Breakout) 전용 결정론적 리서치 연산 엔진.
 *
 * - 백엔드 및 `shared/strategy-rules.ts` 수정 없이 프론트엔드/CLI 리서치에서 독립 실행 가능한 순수 함수 모듈이다.
 * - 브라우저 기기 시계 API를 일절 호출하지 않으며, 모든 날짜 연산은 순수 정수 달력 산술로 수행한다.
 * - 워밍업(`date < evalFrom`)과 평가 구간(`evalFrom <= date <= evalTo`), 기간 말 후속 시가 청산(`date > evalTo`),
 *   KRX ETF(5원)/주식 호가단위 올림, 수수료·슬리피지·거래세 차감, 현금 비음수(`cash >= 0`) 불변식,
 *   4자 전략 동시 비교 및 `6 × 5 = 30` 민감도 히트맵을 단일 파이프라인으로 산출한다.
 */

import { addDays } from '../../shared/market-data';
import { afterCloseBuffer } from '../../shared/trading-policy';

/** 입력 원시 일봉 레코드 (`date`는 `'YYYYMMDD'` 또는 `'YYYY-MM-DD'`). */
export interface WilliamsBarInput {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** 전처리 검증을 통과한 정규화 일봉 (`date`는 항상 8자리 `'YYYYMMDD'`). */
export interface WilliamsBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** 일봉 전처리(정렬·중복 제거·비정상 봉 제외) 결과. */
export interface PreprocessedBarsResult {
  bars: WilliamsBar[];
  excludedInvalidCount: number;
  duplicateRemovedCount: number;
}

/** KRX 목표가 호가단위 올림 보정 방식. */
export type WilliamsTickMode = 'etf' | 'none' | 'krx_stock';

/** 4자 비교 대상 전략 식별자. */
export type WilliamsStrategyId =
  | 'buy_and_hold'
  | 'williams_raw'
  | 'williams_filtered'
  | 'williams_fullstack';

/** 마찰비용 원클릭 프리셋 식별자. */
export type WilliamsCostPresetId =
  | 'zero_cost'
  | 'etf_realistic'
  | 'adverse_stress'
  | 'krx_stock_tax';

/** 마찰비용 프리셋 정의. */
export interface WilliamsCostPreset {
  id: WilliamsCostPresetId;
  label: string;
  shortLabel: string;
  description: string;
  feeBps: number;
  slippageBps: number;
  taxBps: number;
  tickMode: WilliamsTickMode;
}

/** 윌리엄스 리서치 전체 실행 설정. */
export interface WilliamsResearchConfig {
  /** 평가 구간 시작일 (`'YYYYMMDD'` 또는 `'YYYY-MM-DD'`, 기본 `'20260101'`). */
  evalFrom: string;
  /** 평가 구간 종료일 (`'YYYYMMDD'` 또는 `'YYYY-MM-DD'`, 기본 `'20261130'`). */
  evalTo: string;
  /** 초기 자본금 (원, 기본 `10_000_000`). */
  capital: number;
  /** 편도 매매 수수료 (bps, 기본 `2` = 0.02%). */
  feeBps: number;
  /** 편도 체결 슬리피지 (bps, 기본 `5` = 0.05%). */
  slippageBps: number;
  /** 매도 시 증권거래세 (bps, 기본 `0` = 국내 ETF 면세). */
  taxBps: number;
  /** 돌파 목표가 호가단위 올림 보정 방식 (기본 `'etf'`). */
  tickMode: WilliamsTickMode;
  /** 개량형/풀스택 전략의 적응형 노이즈 K 사용 여부 (기본 `true`). */
  useAdaptiveNoise: boolean;
  /** 개량형/풀스택에서 적응형 노이즈 해제 시 사용할 고정 K (기본 `0.5`). */
  fixedK: number;
  /** 적응형 노이즈 비율 평균 룩백 거래일 수 (기본 `20`). */
  noiseLookback: number;
  /** 개량형/풀스택 추세 이동평균(SMA) 기간 (`null`이면 필터 없음, 기본 `20`). */
  trendMaPeriod: number | null;
  /** 매수 후 보유 거래일 수 (기본 `1` = 익일 시가 청산). */
  holdDays: number;
  /** 변동성 패리티 실현 변동성 룩백 거래일 수 (기본 `20`). */
  volLookback: number;
  /** 변동성 패리티 목표 연간 변동성 (%, 기본 `20`). */
  targetAnnualVolPct: number;
  /** 변동성 패리티 최대 자본 배정 비중 (%, 기본 `100`). */
  maxAllocationPct: number;
  /** 시가 청산 당일 즉시 재진입 허용 여부 (기본 `false`, 기존 `gon-stock03` 엔진 동일). */
  allowSameDayReentry?: boolean;
}

/** 개별 왕복(또는 기말 미청산) 매매 체결 상세 기록. */
export interface WilliamsTrade {
  /** 매수 진입일 (`'YYYYMMDD'`). */
  entryDate: string;
  /** 매도 청산일 (`'YYYYMMDD'`, 기말 미청산 시 마지막 평가 봉 날짜). */
  exitDate: string;
  /** 입력 데이터 마지막 봉까지 만기 미도래로 미청산 평가되었는지 여부. */
  isOpen: boolean;
  /** 직전 거래일 변동폭 (`prev.high - prev.low`, 단순 보유는 `0`). */
  prevRange: number;
  /** 적용된 실효 돌파 계수 `effK` (단순 보유는 `0`). */
  effectiveK: number;
  /** 호가 보정 전 원시 돌파 목표가. */
  rawTargetPrice: number;
  /** 호가단위 올림 보정 후 실제 돌파 기준가 (`triggerPrice`). */
  triggerPrice: number;
  /** 매수 슬리피지 반영 실행 단가. */
  buyExecPrice: number;
  /** 청산 기준가 (청산일 `open`, 단순 보유 또는 미청산 시 `close`). */
  exitRefPrice: number;
  /** 매도 슬리피지 반영 실행 단가 (미청산 시 마지막 `close`). */
  sellExecPrice: number;
  /** 체결 정수 수량. */
  qty: number;
  /** 진입 시 목표 배정 비중 (%). */
  allocationWeightPct: number;
  /** 보유 거래일 수. */
  holdingDays: number;
  /** 매수 수수료 (원). */
  buyFeeWon: number;
  /** 매도 수수료 (원). */
  sellFeeWon: number;
  /** 매도 증권거래세 (원). */
  sellTaxWon: number;
  /** 매수 슬리피지 환산 비용 (원). */
  buySlippageWon: number;
  /** 매도 슬리피지 환산 비용 (원). */
  sellSlippageWon: number;
  /** 왕복 총 마찰비용 합계 (수수료 + 슬리피지 + 세금, 원). */
  roundTripCostWon: number;
  /** 비용 차감 후 순손익 (원). */
  netProfitWon: number;
  /** 투입 원금(매수금액+매수수수료) 대비 순수익률 (%). */
  returnPct: number;
}

/** 일별 자산·낙폭 곡선 포인트. */
export interface WilliamsEquityPoint {
  /** 거래일 (`'YYYYMMDD'`). */
  date: string;
  /** 당일 종가(또는 청산 완료 후 현금) 기준 총자산 (원). */
  equity: number;
  /** 직전 최고 자산 대비 낙폭 (%, `0` 이상 양수 표기). */
  drawdownPct: number;
}

/** 월별 성과 분해 행. */
export interface WilliamsMonthlyReturn {
  /** 연-월 (`'YYYY-MM'`). */
  month: string;
  /** 해당 월 수익률 (%). */
  returnPct: number;
  /** 해당 월 신규 진입 매매 횟수. */
  tradeCount: number;
  /** 해당 월 순손익 증감 (원). */
  profitWon: number;
}

/** 단일 전략 시뮬레이션 산출 결과. */
export interface WilliamsStrategyResult {
  id: WilliamsStrategyId;
  label: string;
  shortLabel: string;
  description: string;
  finalEquity: number;
  netProfitWon: number;
  returnPct: number;
  maxDrawdownPct: number;
  sharpeRatio: number;
  tradeCount: number;
  winCount: number;
  lossCount: number;
  winRatePct: number;
  avgWinPct: number;
  avgLossPct: number;
  /** 평균 수익률 / |평균 손실률| (`lossCount === 0 && winCount > 0`이면 `null`, 거래 0건이면 `0`). */
  payoffRatio: number | null;
  /** 총이익금 / 총손실금 (`lossCount === 0 && winCount > 0`이면 `null`, 이익 0이면 `0`). */
  profitFactor: number | null;
  exposureDaysPct: number;
  totalFeeWon: number;
  totalSlippageWon: number;
  totalTaxWon: number;
  totalFrictionWon: number;
  openPositionAtEnd: boolean;
  equityCurve: WilliamsEquityPoint[];
  monthlyReturns: WilliamsMonthlyReturn[];
  trades: WilliamsTrade[];
}

/** 민감도 히트맵 단일 셀 (`K × 추세 이평`). */
export interface WilliamsSensitivityCell {
  rowId: string;
  rowLabel: string;
  colId: string;
  colLabel: string;
  k: number;
  useAdaptiveNoise: boolean;
  trendMaPeriod: number | null;
  returnPct: number;
  netProfitWon: number;
  maxDrawdownPct: number;
  tradeCount: number;
  winRatePct: number;
  sharpeRatio: number;
  beatsZero: boolean;
  beatsBuyHold: boolean;
}

/** 30개 조합 민감도 히트맵 전체 요약. */
export interface WilliamsSensitivitySummary {
  rowHeaders: { id: string; label: string; useAdaptiveNoise: boolean; k: number }[];
  colHeaders: { id: string; label: string; trendMaPeriod: number | null }[];
  cells: WilliamsSensitivityCell[];
  grid: WilliamsSensitivityCell[][];
  totalCombinations: number;
  positiveCount: number;
  positiveRatioPct: number;
  beatsBuyHoldCount: number;
  beatsBuyHoldRatioPct: number;
  medianReturnPct: number;
  bestCell: WilliamsSensitivityCell;
  worstCell: WilliamsSensitivityCell;
}

/** 수익성 및 과최적화 종합 판정 요약. */
export interface WilliamsVerdict {
  tone: 'robust_edge' | 'defensive_edge' | 'fragile_overfit' | 'unprofitable';
  badgeLabel: string;
  headline: string;
  overfitLabel: string;
  overfitDetail: string;
  summaryPoints: string[];
}

/** 윌리엄스 리서치 전체 실행 결과. */
export interface WilliamsResearchReport {
  config: WilliamsResearchConfig;
  dataSummary: {
    totalValidBars: number;
    excludedInvalidCount: number;
    duplicateRemovedCount: number;
    warmupBarCount: number;
    requiredWarmupBars: number;
    warmupSufficient: boolean;
    evalBarCount: number;
    postEvalBarCount: number;
    firstWarmupDate: string | null;
    firstEvalDate: string;
    lastEvalDate: string;
    lastAvailableDate: string;
  };
  strategies: {
    buyAndHold: WilliamsStrategyResult;
    williamsRaw: WilliamsStrategyResult;
    williamsFiltered: WilliamsStrategyResult;
    williamsFullstack: WilliamsStrategyResult;
  };
  strategyList: [
    WilliamsStrategyResult,
    WilliamsStrategyResult,
    WilliamsStrategyResult,
    WilliamsStrategyResult,
  ];
  chartDates: string[];
  months: string[];
  sensitivity: WilliamsSensitivitySummary;
  verdict: WilliamsVerdict;
}

/** 저장된 일봉 수집 런 선택용 최소 인터페이스 (`DailyRun` 호환). */
export interface DailyRunCandidate {
  id: string;
  code: string;
  from: string;
  to: string;
  adjustment: 'adjusted' | 'raw';
  coverageComplete: boolean;
  startedAt?: string;
  captureDate?: string;
  status?: { error?: string | null; phase?: string };
}

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const MS_PER_DAY = 86_400_000;
const FLOAT_CLEAN_SCALE = 1e8;

/** 기본 리서치 설정 상수 (`KODEX 200` · `2026-01-01 ~ 2026-11-30` · 국내 ETF 실전 마찰비용). */
export const DEFAULT_WILLIAMS_CONFIG: Readonly<WilliamsResearchConfig> = {
  evalFrom: '20260101',
  evalTo: '20261130',
  capital: 10_000_000,
  feeBps: 2,
  slippageBps: 5,
  taxBps: 0,
  tickMode: 'etf',
  useAdaptiveNoise: true,
  fixedK: 0.5,
  noiseLookback: 20,
  trendMaPeriod: 20,
  holdDays: 1,
  volLookback: 20,
  targetAnnualVolPct: 20,
  maxAllocationPct: 100,
  allowSameDayReentry: false,
};

/** 화면 및 CLI 리서치에서 공통으로 사용하는 마찰비용 프리셋 4종. */
export const WILLIAMS_COST_PRESETS: readonly WilliamsCostPreset[] = [
  {
    id: 'zero_cost',
    label: '무비용 이론치 (0 bps)',
    shortLabel: '무비용 0 bps',
    description: '수수료 0 · 슬리피지 0 · 세금 0 · 호가 올림 없음 (순수 가격 신호 이론치)',
    feeBps: 0,
    slippageBps: 0,
    taxBps: 0,
    tickMode: 'none',
  },
  {
    id: 'etf_realistic',
    label: '국내 ETF 실전 기본 (수수료 2 + 슬리피지 5 bps · 5원 호가)',
    shortLabel: '국내 ETF 실전 기본',
    description: '편도 수수료 2 bps + 슬리피지 5 bps · 거래세 면제(0 bps) · 2,000원 이상 5원 호가 올림',
    feeBps: 2,
    slippageBps: 5,
    taxBps: 0,
    tickMode: 'etf',
  },
  {
    id: 'adverse_stress',
    label: '악천후 스트레스 (수수료 2 + 슬리피지 15 bps)',
    shortLabel: '악천후 스트레스 (15 bps)',
    description: '돌파 순간 호가 공백·추격 체결을 가정한 편도 슬리피지 15 bps + 5원 호가 올림',
    feeBps: 2,
    slippageBps: 15,
    taxBps: 0,
    tickMode: 'etf',
  },
  {
    id: 'krx_stock_tax',
    label: '개별주 세금 포함 (거래세 15 bps + 주식 호가)',
    shortLabel: '개별주 세금 포함',
    description: '편도 수수료 2 bps + 슬리피지 5 bps + 매도 증권거래세 15 bps + KRX 주식 가격대별 호가 올림',
    feeBps: 2,
    slippageBps: 5,
    taxBps: 15,
    tickMode: 'krx_stock',
  },
] as const;

/** 윤년 여부를 판별한다. */
function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** 해당 연·월의 최대 일수를 반환한다. */
function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 1:
    case 3:
    case 5:
    case 7:
    case 8:
    case 10:
    case 12:
      return 31;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    case 2:
      return isLeapYear(year) ? 29 : 28;
    default:
      return 0;
  }
}

/**
 * Howard Hinnant 알고리즘: 양력 (year, month, day) → 1970-01-01 기준 일수(epoch days) 변환.
 * 브라우저 기기 시계를 전혀 호출하지 않는다.
 */
export function ymdToEpochDays(ymd: string): number {
  const year = Number(ymd.slice(0, 4));
  const month = Number(ymd.slice(4, 6));
  const day = Number(ymd.slice(6, 8));
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/**
 * Howard Hinnant 알고리즘: 1970-01-01 기준 일수(epoch days) → 8자리 `'YYYYMMDD'` 변환.
 * 브라우저 기기 시계를 전혀 호출하지 않는다.
 */
export function epochDaysToYmd(days: number): string {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  const year = y + (m <= 2 ? 1 : 0);
  return (
    String(year).padStart(4, '0') +
    String(m).padStart(2, '0') +
    String(d).padStart(2, '0')
  );
}

/**
 * `'YYYYMMDD'` 또는 `'YYYY-MM-DD'` 문자열을 검증해 유효한 `'YYYYMMDD'`로 정규화한다.
 * 달력상 존재하지 않는 날짜(예: `20260229`, `20261301`)는 `null`을 반환한다.
 */
export function normalizeYmd(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  let compact: string;
  if (/^\d{8}$/.test(trimmed)) {
    compact = trimmed;
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    compact = trimmed.replaceAll('-', '');
  } else {
    return null;
  }
  const year = Number(compact.slice(0, 4));
  const month = Number(compact.slice(4, 6));
  const day = Number(compact.slice(6, 8));
  if (year < 1900 || year > 9999 || month < 1 || month > 12) return null;
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) return null;
  return compact;
}

/** `'YYYYMMDD'` 날짜를 `'YYYY-MM-DD'` 표시 문자열로 변환한다. */
export function formatYmdIso(ymd: string): string {
  const norm = normalizeYmd(ymd);
  if (!norm) return ymd;
  return `${norm.slice(0, 4)}-${norm.slice(4, 6)}-${norm.slice(6, 8)}`;
}

/** `'YYYYMMDD'` 날짜에 정수 일수를 더하거나 뺀 `'YYYYMMDD'`를 반환한다(기기 시계 무사용). */
export function shiftYmdDays(ymd: string, deltaDays: number): string {
  const norm = normalizeYmd(ymd);
  if (!norm || !Number.isInteger(deltaDays)) {
    throw new Error(`유효하지 않은 날짜 이동 입력입니다: ${ymd} (${deltaDays})`);
  }
  return epochDaysToYmd(ymdToEpochDays(norm) + deltaDays);
}

/**
 * 서버 기준 Epoch 밀리초(`useServerNow()` 등)를 서울(`Asia/Seoul`, UTC+9) 기준 `'YYYYMMDD'`로 변환한다.
 * 유효하지 않은 시각이면 `null`을 반환한다.
 */
export function kstYmdFromEpochMs(epochMs: number | null | undefined): string | null {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs) || epochMs <= 0) return null;
  const kstDays = Math.floor((epochMs + KST_OFFSET_MS) / MS_PER_DAY);
  const ymd = epochDaysToYmd(kstDays);
  return normalizeYmd(ymd);
}

/**
 * 서버 관측 시각(`serverEpochMs`)과 기존 수집 런 목록의 최신 `captureDate`를 바탕으로
 * `POST /api/data/daily`가 거부하지 않는 안전한 최대 수집 가능 일자(`'YYYYMMDD'`)를 산출한다.
 * 서울 기준 오늘 장 마감 버퍼(`afterCloseBuffer`) 이전이거나 휴장일이면 전일(`today - 1`)로 제한한다.
 */
export function resolveMaxCollectableYmd(
  serverEpochMs: number | null | undefined,
  runs: readonly Pick<DailyRunCandidate, 'captureDate'>[] = [],
): string | null {
  const serverToday = kstYmdFromEpochMs(serverEpochMs);
  if (serverToday && typeof serverEpochMs === 'number' && Number.isFinite(serverEpochMs)) {
    return afterCloseBuffer(serverToday, serverEpochMs)
      ? serverToday
      : shiftYmdDays(serverToday, -1);
  }
  const latestCapture = runs
    .map(r => (r.captureDate ? normalizeYmd(r.captureDate) : null))
    .filter((d): d is string => d !== null)
    .sort()
    .at(-1);
  return latestCapture ? shiftYmdDays(latestCapture, -1) : null;
}

/**
 * 평가 구간(`evalFrom` ~ `evalTo`) 분석에 필요한 워밍업 포함 수집 요청 구간(`from` ~ `to`)을 계산한다.
 * - 워밍업 시작일: `addDays(evalFrom, -125)` (기본 `'20260101'`일 때 `'20250829'`).
 * - 종료일: `addDays(evalTo, 5)` (기본 `'20261130'`일 때 `'20261205'`, 기간 말 진입 포지션의 익일 시가 청산 완결용),
 *   단 `maxCollectableYmd`(서버 스냅샷 기준 마감 완료 허용일)가 주어지면 미래 날짜 요청 오류를 막기 위해 클램프한다.
 */
export function buildCollectionWindow(
  evalFromInput: string,
  evalToInput: string,
  maxCollectableYmd?: string | null,
  warmupCalendarDays = 125,
  postEvalCalendarDays = 5,
): { from: string; to: string } {
  const evalFrom = normalizeYmd(evalFromInput);
  const evalTo = normalizeYmd(evalToInput);
  if (!evalFrom || !evalTo || evalFrom > evalTo) {
    throw new Error('평가 시작일과 종료일 형식을 확인하세요 (시작일 <= 종료일).');
  }
  const from = addDays(evalFrom, -Math.max(30, Math.trunc(warmupCalendarDays)));
  let to = addDays(evalTo, Math.max(0, Math.trunc(postEvalCalendarDays)));
  const normCap = maxCollectableYmd ? normalizeYmd(maxCollectableYmd) : null;
  if (normCap && to > normCap) {
    to = normCap;
  }
  if (to < from) {
    throw new Error('수집 가능한 종료일이 수집 시작일보다 앞섭니다. 평가 기간과 서버 기준 날짜를 확인하세요.');
  }
  return { from, to };
}

/**
 * 저장된 일봉 수집 목록(`runs`) 중 선택 종목(`code`)과 평가 구간(`evalFrom` ~ `evalTo`)을
 * 가장 넓고 완전하게 포괄하는 수정주가(`adjusted`) 런을 자동 선택한다.
 */
export function selectBestStoredRun<T extends DailyRunCandidate>(
  runs: readonly T[],
  code: string,
  evalFromInput: string,
  evalToInput: string,
): {
  autoSelectedRun: T | null;
  candidateRuns: T[];
  isFullWarmupMatch: boolean;
} {
  const normCode = code.trim().toUpperCase();
  const evalFrom = normalizeYmd(evalFromInput) ?? '20260101';
  const evalTo = normalizeYmd(evalToInput) ?? '20261130';
  // 평가 시작일 약 108일 전(예: 2026-01-01일 때 2025-09-15) 이전에 시작하면 충분한 워밍업 포괄로 인정
  const warmupThreshold = shiftYmdDays(evalFrom, -108);

  const sameCodeRuns = runs.filter(r => r.code.toUpperCase() === normCode);
  const spanDays = (r: T) => {
    const f = normalizeYmd(r.from);
    const t = normalizeYmd(r.to);
    return f && t ? ymdToEpochDays(t) - ymdToEpochDays(f) : -1;
  };

  const sortedCandidates = [...sameCodeRuns].sort((a, b) => {
    const aAdj = a.adjustment === 'adjusted' ? 1 : 0;
    const bAdj = b.adjustment === 'adjusted' ? 1 : 0;
    if (aAdj !== bAdj) return bAdj - aAdj;
    const aComp = a.coverageComplete && !a.status?.error ? 1 : 0;
    const bComp = b.coverageComplete && !b.status?.error ? 1 : 0;
    if (aComp !== bComp) return bComp - aComp;
    const aCoversEval = a.from <= evalFrom && a.to >= evalTo ? 1 : 0;
    const bCoversEval = b.from <= evalFrom && b.to >= evalTo ? 1 : 0;
    if (aCoversEval !== bCoversEval) return bCoversEval - aCoversEval;
    const spanDiff = spanDays(b) - spanDays(a);
    if (spanDiff !== 0) return spanDiff;
    return (b.startedAt ?? '').localeCompare(a.startedAt ?? '');
  });

  const completeAdjusted = sortedCandidates.filter(
    r => r.adjustment === 'adjusted' && r.coverageComplete && !r.status?.error,
  );

  const fullWarmupMatches = completeAdjusted.filter(
    r => r.from <= warmupThreshold && r.to >= evalTo,
  );

  if (fullWarmupMatches.length > 0) {
    return {
      autoSelectedRun: fullWarmupMatches[0],
      candidateRuns: sortedCandidates,
      isFullWarmupMatch: true,
    };
  }

  return {
    autoSelectedRun: null,
    candidateRuns: sortedCandidates,
    isFullWarmupMatch: false,
  };
}

/**
 * KRX 호가단위 올림 보정 함수.
 * - `'none'`: 무보정 원시 가격 반환.
 * - `'etf'`: 국내 ETF 규정 — `2,000원` 이상 `5원` 단위 올림, `2,000원` 미만 `1원` 단위 올림.
 * - `'krx_stock'`: 유가증권/코스닥 개별주 표준 가격대별 호가단위 올림
 *   (`<2,000: 1`, `<5,000: 5`, `<20,000: 10`, `<50,000: 50`, `<200,000: 100`, `<500,000: 500`, `>=500,000: 1,000`).
 */
export function applyTickCeil(rawPrice: number, tickMode: WilliamsTickMode): number {
  if (!Number.isFinite(rawPrice) || rawPrice <= 0) {
    throw new Error(`유효하지 않은 목표가입니다: ${String(rawPrice)}`);
  }
  if (tickMode === 'none') return rawPrice;

  // IEEE-754 부동소수점 미세 오차(예: 30005.000000000004)로 인한 1틱 과대 올림 방지
  const cleaned = Math.round(rawPrice * FLOAT_CLEAN_SCALE) / FLOAT_CLEAN_SCALE;

  if (tickMode === 'etf') {
    const step = cleaned >= 2000 ? 5 : 1;
    return Math.ceil(cleaned / step) * step;
  }

  let step = 1000;
  if (cleaned < 2000) step = 1;
  else if (cleaned < 5000) step = 5;
  else if (cleaned < 20_000) step = 10;
  else if (cleaned < 50_000) step = 50;
  else if (cleaned < 200_000) step = 100;
  else if (cleaned < 500_000) step = 500;

  return Math.ceil(cleaned / step) * step;
}

/**
 * 입력 일봉 배열을 검증·정규화한다.
 * - 비정상 봉(`open <= 0 || close <= 0 || low <= 0 || high < max(open, close) || low > min(open, close)`
 *   또는 비유한 수치/음수 거래량/잘못된 날짜)을 제외하고 `excludedInvalidCount`에 집계한다.
 * - 중복 `date`는 입력 순서상 마지막 유효 항목을 우선 보존하고 `duplicateRemovedCount`에 집계한다.
 * - 최종 결과를 `date` 오름차순으로 정렬해 반환한다.
 */
export function preprocessWilliamsBars(rawBars: readonly WilliamsBarInput[]): PreprocessedBarsResult {
  let excludedInvalidCount = 0;
  let duplicateRemovedCount = 0;
  const byDate = new Map<string, WilliamsBar>();

  for (const row of rawBars) {
    if (!row || typeof row !== 'object') {
      excludedInvalidCount += 1;
      continue;
    }
    const normDate = normalizeYmd(row.date);
    const { open, high, low, close, volume } = row;
    const allFinite =
      Number.isFinite(open) &&
      Number.isFinite(high) &&
      Number.isFinite(low) &&
      Number.isFinite(close) &&
      Number.isFinite(volume);

    if (
      !normDate ||
      !allFinite ||
      volume < 0 ||
      open <= 0 ||
      close <= 0 ||
      high <= 0 ||
      low <= 0 ||
      high < Math.max(open, close) ||
      low > Math.min(open, close)
    ) {
      excludedInvalidCount += 1;
      continue;
    }

    if (byDate.has(normDate)) {
      duplicateRemovedCount += 1;
    }
    byDate.set(normDate, {
      date: normDate,
      open,
      high,
      low,
      close,
      volume,
    });
  }

  const bars = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  return {
    bars,
    excludedInvalidCount,
    duplicateRemovedCount,
  };
}

/** 단일 일봉의 노이즈 비율(`1 - |open - close| / (high - low)`, 변동폭 `0`이면 `0.5`)을 계산한다. */
export function computeDailyNoiseRatio(bar: Pick<WilliamsBar, 'open' | 'high' | 'low' | 'close'>): number {
  const width = bar.high - bar.low;
  if (width <= 0) return 0.5;
  const ratio = 1 - Math.abs(bar.open - bar.close) / width;
  return Math.min(1, Math.max(0, ratio));
}

/** 배열 마지막 `period`개 원소의 단순 산술평균(SMA)을 계산한다. */
export function computeTrailingSma(values: readonly number[], period: number): number {
  if (period <= 0 || values.length < period) {
    throw new Error(`SMA 계산에 최소 ${period}개 표본이 필요합니다 (현재 ${values.length}개).`);
  }
  let sum = 0;
  for (let i = values.length - period; i < values.length; i++) {
    sum += values[i];
  }
  return sum / period;
}

/**
 * 직전 확정 일봉(`priorBars`)에서 마지막 `volLookback`개 단순 종가 수익률($r_t = C_t / C_{t-1} - 1$)의
 * 모집단 표준편차 기반 연환산 실현 변동성($\sigma_{\text{pop}} \times \sqrt{252} \times 100$, %)을 계산한다.
 */
export function computeRealizedAnnualVolPct(
  priorBars: readonly WilliamsBar[],
  volLookback: number,
): number {
  if (volLookback <= 0 || priorBars.length < volLookback + 1) {
    return 0;
  }
  const start = priorBars.length - (volLookback + 1);
  const returns: number[] = [];
  let sum = 0;
  for (let i = start + 1; i < priorBars.length; i++) {
    const r = priorBars[i].close / priorBars[i - 1].close - 1;
    returns.push(r);
    sum += r;
  }
  const mean = sum / returns.length;
  let sqSum = 0;
  for (const r of returns) {
    const diff = r - mean;
    sqSum += diff * diff;
  }
  const popVariance = sqSum / returns.length;
  return Math.sqrt(Math.max(0, popVariance)) * Math.sqrt(252) * 100;
}

/**
 * 수수료 반올림(`Math.round(notional * feeBps / 10000)`)까지 포함하여
 * `qty * buyExecPrice + buyFee <= Math.min(cash, budget)` 및 잔여 현금 비음수(`cash >= 0`) 불변식을
 * 엄격히 만족하는 최대 정수 매수 수량과 수수료를 반환한다.
 */
export function computeSafeBuyOrder(
  cash: number,
  budget: number,
  buyExecPrice: number,
  feeBps: number,
): { qty: number; buyFeeWon: number } {
  const cap = Math.min(cash, budget);
  if (!Number.isFinite(cap) || cap <= 0 || !Number.isFinite(buyExecPrice) || buyExecPrice <= 0) {
    return { qty: 0, buyFeeWon: 0 };
  }
  const safeFeeBps = Math.max(0, feeBps);
  let qty = Math.floor(cap / (buyExecPrice * (1 + safeFeeBps / 10_000)));
  while (qty > 0) {
    const notional = qty * buyExecPrice;
    const fee = Math.round((notional * safeFeeBps) / 10_000);
    if (notional + fee <= cap && notional + fee <= cash) {
      return { qty, buyFeeWon: fee };
    }
    qty -= 1;
  }
  return { qty: 0, buyFeeWon: 0 };
}

/**
 * 평가 구간 일별 자산 곡선에서 연환산 샤프지수(`(mean / sampleStd) * sqrt(252)`)를 계산한다.
 * 표본이 2일 미만이거나 표준편차가 0이면 `0`을 반환한다.
 */
export function computeAnnualizedSharpeFromEquity(
  capital: number,
  equityCurve: readonly WilliamsEquityPoint[],
): number {
  if (equityCurve.length < 2 || capital <= 0) return 0;
  const dailyReturns: number[] = [];
  let prev = capital;
  for (const point of equityCurve) {
    if (prev <= 0) return 0;
    dailyReturns.push(point.equity / prev - 1);
    prev = point.equity;
  }
  const n = dailyReturns.length;
  if (n < 2) return 0;
  let sum = 0;
  for (const r of dailyReturns) sum += r;
  const mean = sum / n;
  let sqSum = 0;
  for (const r of dailyReturns) {
    const d = r - mean;
    sqSum += d * d;
  }
  const sampleStd = Math.sqrt(Math.max(0, sqSum / (n - 1)));
  if (sampleStd <= 1e-12) return 0;
  return (mean / sampleStd) * Math.sqrt(252);
}

/** 평가 구간 월(`'YYYY-MM'`) 목록과 전략 자산 곡선·거래 목록으로 월별 수익률을 분해한다. */
function buildMonthlyReturns(
  capital: number,
  evalBars: readonly WilliamsBar[],
  finalEquity: number,
  equityCurve: readonly WilliamsEquityPoint[],
  trades: readonly WilliamsTrade[],
): WilliamsMonthlyReturn[] {
  const evalMonths: string[] = [];
  for (const bar of evalBars) {
    const ym = `${bar.date.slice(0, 4)}-${bar.date.slice(4, 6)}`;
    if (evalMonths.at(-1) !== ym) {
      evalMonths.push(ym);
    }
  }
  if (evalMonths.length === 0) return [];

  // 각 평가 월의 마지막 자산 기록을 찾는다 (마지막 평가 월은 후속 시가 청산 완결분까지 반영한 finalEquity 사용)
  const lastEquityByMonth = new Map<string, number>();
  for (const point of equityCurve) {
    const ym = `${point.date.slice(0, 4)}-${point.date.slice(4, 6)}`;
    if (evalMonths.includes(ym)) {
      lastEquityByMonth.set(ym, point.equity);
    }
  }
  const lastEvalMonth = evalMonths[evalMonths.length - 1];
  lastEquityByMonth.set(lastEvalMonth, finalEquity);

  const tradeCountByMonth = new Map<string, number>();
  for (const trade of trades) {
    const ym = `${trade.entryDate.slice(0, 4)}-${trade.entryDate.slice(4, 6)}`;
    tradeCountByMonth.set(ym, (tradeCountByMonth.get(ym) ?? 0) + 1);
  }

  const rows: WilliamsMonthlyReturn[] = [];
  let monthStartEquity = capital;
  for (const month of evalMonths) {
    const monthEndEquity = lastEquityByMonth.get(month) ?? monthStartEquity;
    const profitWon = monthEndEquity - monthStartEquity;
    const returnPct = monthStartEquity > 0 ? (monthEndEquity / monthStartEquity - 1) * 100 : 0;
    rows.push({
      month,
      returnPct,
      tradeCount: tradeCountByMonth.get(month) ?? 0,
      profitWon,
    });
    monthStartEquity = monthEndEquity;
  }
  return rows;
}

/** 거래 목록과 자산 곡선으로부터 공통 성과 요약 지표를 집계한다. */
function finalizeStrategyMetrics(params: {
  id: WilliamsStrategyId;
  label: string;
  shortLabel: string;
  description: string;
  capital: number;
  evalBars: readonly WilliamsBar[];
  exposedEvalDays: number;
  finalEquity: number;
  maxDrawdownPct: number;
  totalFeeWon: number;
  totalSlippageWon: number;
  totalTaxWon: number;
  openPositionAtEnd: boolean;
  equityCurve: WilliamsEquityPoint[];
  trades: WilliamsTrade[];
}): WilliamsStrategyResult {
  const {
    id,
    label,
    shortLabel,
    description,
    capital,
    evalBars,
    exposedEvalDays,
    finalEquity,
    maxDrawdownPct,
    totalFeeWon,
    totalSlippageWon,
    totalTaxWon,
    openPositionAtEnd,
    equityCurve,
    trades,
  } = params;

  const netProfitWon = finalEquity - capital;
  const returnPct = (finalEquity / capital - 1) * 100;
  const sharpeRatio = computeAnnualizedSharpeFromEquity(capital, equityCurve);

  const tradeCount = trades.length;
  const wins = trades.filter(t => t.netProfitWon > 0);
  const losses = trades.filter(t => t.netProfitWon < 0);
  const winCount = wins.length;
  const lossCount = losses.length;
  const winRatePct = tradeCount > 0 ? (winCount / tradeCount) * 100 : 0;
  const avgWinPct = winCount > 0 ? wins.reduce((s, t) => s + t.returnPct, 0) / winCount : 0;
  const avgLossPct = lossCount > 0 ? losses.reduce((s, t) => s + t.returnPct, 0) / lossCount : 0;

  const payoffRatio =
    lossCount > 0 && Math.abs(avgLossPct) > 1e-12
      ? avgWinPct / Math.abs(avgLossPct)
      : winCount > 0
        ? null
        : 0;

  const grossProfitWon = wins.reduce((s, t) => s + t.netProfitWon, 0);
  const grossLossWon = Math.abs(losses.reduce((s, t) => s + t.netProfitWon, 0));
  const profitFactor =
    grossLossWon > 1e-9
      ? grossProfitWon / grossLossWon
      : grossProfitWon > 0
        ? null
        : 0;

  const exposureDaysPct = evalBars.length > 0 ? (exposedEvalDays / evalBars.length) * 100 : 0;
  const monthlyReturns = buildMonthlyReturns(capital, evalBars, finalEquity, equityCurve, trades);

  return {
    id,
    label,
    shortLabel,
    description,
    finalEquity,
    netProfitWon,
    returnPct,
    maxDrawdownPct,
    sharpeRatio,
    tradeCount,
    winCount,
    lossCount,
    winRatePct,
    avgWinPct,
    avgLossPct,
    payoffRatio,
    profitFactor,
    exposureDaysPct,
    totalFeeWon,
    totalSlippageWon,
    totalTaxWon,
    totalFrictionWon: totalFeeWon + totalSlippageWon + totalTaxWon,
    openPositionAtEnd,
    equityCurve,
    monthlyReturns,
    trades,
  };
}

/** 전략 1: 평가 구간 첫 거래일 시가 매수 ~ 마지막 거래일 종가 순청산 단순 보유(Buy & Hold) 시뮬레이션. */
function simulateBuyAndHold(
  evalBars: readonly WilliamsBar[],
  config: WilliamsResearchConfig,
): WilliamsStrategyResult {
  const { capital, feeBps, slippageBps, taxBps } = config;
  const firstBar = evalBars[0];
  const lastBar = evalBars[evalBars.length - 1];

  const buyRef = firstBar.open;
  const buyExecPrice = buyRef * (1 + slippageBps / 10_000);
  const { qty, buyFeeWon } = computeSafeBuyOrder(capital, capital, buyExecPrice, feeBps);
  const buySlippageWon = Math.abs(buyExecPrice - buyRef) * qty;
  let cash = capital - (qty * buyExecPrice + buyFeeWon);
  if (cash < 0) cash = 0;

  let peak = capital;
  let maxDrawdownPct = 0;
  let totalFeeWon = buyFeeWon;
  let totalSlippageWon = buySlippageWon;
  let totalTaxWon = 0;
  const equityCurve: WilliamsEquityPoint[] = [];
  const trades: WilliamsTrade[] = [];

  for (let idx = 0; idx < evalBars.length; idx++) {
    const bar = evalBars[idx];
    const isLast = idx === evalBars.length - 1;
    let equity: number;

    if (isLast && qty > 0) {
      const sellRef = lastBar.close;
      const sellExecPrice = sellRef * (1 - slippageBps / 10_000);
      const sellFeeWon = Math.round((qty * sellExecPrice * feeBps) / 10_000);
      const sellTaxWon = Math.round((qty * sellExecPrice * taxBps) / 10_000);
      const sellSlippageWon = Math.abs(sellRef - sellExecPrice) * qty;
      cash = cash + (qty * sellExecPrice - sellFeeWon - sellTaxWon);
      if (cash < 0) cash = 0;
      totalFeeWon += sellFeeWon;
      totalSlippageWon += sellSlippageWon;
      totalTaxWon += sellTaxWon;
      equity = cash;

      const invested = qty * buyExecPrice + buyFeeWon;
      const proceeds = qty * sellExecPrice - sellFeeWon - sellTaxWon;
      const netProfitWon = proceeds - invested;
      trades.push({
        entryDate: firstBar.date,
        exitDate: lastBar.date,
        isOpen: false,
        prevRange: 0,
        effectiveK: 0,
        rawTargetPrice: buyRef,
        triggerPrice: buyRef,
        buyExecPrice,
        exitRefPrice: sellRef,
        sellExecPrice,
        qty,
        allocationWeightPct: 100,
        holdingDays: Math.max(1, evalBars.length - 1),
        buyFeeWon,
        sellFeeWon,
        sellTaxWon,
        buySlippageWon,
        sellSlippageWon,
        roundTripCostWon: buyFeeWon + sellFeeWon + sellTaxWon + buySlippageWon + sellSlippageWon,
        netProfitWon,
        returnPct: invested > 0 ? (netProfitWon / invested) * 100 : 0,
      });
    } else {
      equity = cash + qty * bar.close;
    }

    peak = Math.max(peak, equity);
    const drawdownPct = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    maxDrawdownPct = Math.max(maxDrawdownPct, drawdownPct);
    equityCurve.push({ date: bar.date, equity, drawdownPct });
  }

  const finalEquity = equityCurve.at(-1)?.equity ?? capital;
  return finalizeStrategyMetrics({
    id: 'buy_and_hold',
    label: '단순 보유 (Buy & Hold)',
    shortLabel: '단순 보유 (B&H)',
    description: '평가 첫 거래일 시가 매수 → 마지막 거래일 종가 순청산(동일 수수료·슬리피지·세금 차감)',
    capital,
    evalBars,
    exposedEvalDays: qty > 0 ? evalBars.length : 0,
    finalEquity,
    maxDrawdownPct,
    totalFeeWon,
    totalSlippageWon,
    totalTaxWon,
    openPositionAtEnd: false,
    equityCurve,
    trades,
  });
}

/** 윌리엄스 돌파 변형(원형·개량형·풀스택·민감도 단일 셀) 시뮬레이션 파라미터. */
interface BreakoutVariantSpec {
  id: WilliamsStrategyId;
  label: string;
  shortLabel: string;
  description: string;
  k: number;
  useAdaptiveNoise: boolean;
  noiseLookback: number;
  trendMaPeriod: number | null;
  holdDays: number;
  volatilityParity: {
    volLookback: number;
    targetAnnualVolPct: number;
    maxAllocationPct: number;
  } | null;
}

/** 단일 윌리엄스 돌파 변형 전략을 전처리 완료된 전체 일봉(`bars`) 위에서 결정론적으로 시뮬레이션한다. */
function simulateWilliamsVariant(
  bars: readonly WilliamsBar[],
  evalStartIndex: number,
  evalEndIndex: number,
  evalBars: readonly WilliamsBar[],
  config: WilliamsResearchConfig,
  variant: BreakoutVariantSpec,
): WilliamsStrategyResult {
  const { capital, feeBps, slippageBps, taxBps, tickMode } = config;
  const allowSameDayReentry = config.allowSameDayReentry === true;

  // 사전 계산: 종가 배열 및 일별 노이즈 비율 배열
  const closes = bars.map(b => b.close);
  const dailyNoises = bars.map(computeDailyNoiseRatio);

  const minPriorBars = Math.max(
    1,
    variant.trendMaPeriod ?? 0,
    variant.useAdaptiveNoise ? variant.noiseLookback : 0,
    variant.volatilityParity ? variant.volatilityParity.volLookback + 1 : 0,
  );

  let cash = capital;
  let peak = capital;
  let maxDrawdownPct = 0;
  let totalFeeWon = 0;
  let totalSlippageWon = 0;
  let totalTaxWon = 0;
  let exposedEvalDays = 0;
  let openPositionAtEnd = false;

  interface OpenPosition {
    entryIndex: number;
    entryDate: string;
    prevRange: number;
    effectiveK: number;
    rawTargetPrice: number;
    triggerPrice: number;
    buyExecPrice: number;
    qty: number;
    buyFeeWon: number;
    buySlippageWon: number;
    allocationWeightPct: number;
  }

  let openPos: OpenPosition | null = null;
  const equityCurve: WilliamsEquityPoint[] = [];
  const trades: WilliamsTrade[] = [];

  for (let i = evalStartIndex; i < bars.length; i++) {
    const today = bars[i];
    const inEvalWindow = i <= evalEndIndex;

    // 평가 구간 종료 이후 보유 포지션이 없으면 즉시 종료
    if (!inEvalWindow && openPos === null) {
      break;
    }

    let exitedToday = false;

    // 1) 만기 도래 보유 포지션 시가 청산
    if (openPos !== null && i - openPos.entryIndex >= variant.holdDays) {
      const sellRef = today.open;
      const sellExecPrice = sellRef * (1 - slippageBps / 10_000);
      const sellFeeWon = Math.round((openPos.qty * sellExecPrice * feeBps) / 10_000);
      const sellTaxWon = Math.round((openPos.qty * sellExecPrice * taxBps) / 10_000);
      const sellSlippageWon = Math.abs(sellRef - sellExecPrice) * openPos.qty;
      const netProceeds = openPos.qty * sellExecPrice - sellFeeWon - sellTaxWon;
      cash = cash + netProceeds;
      if (cash < 0) cash = 0;

      totalFeeWon += sellFeeWon;
      totalSlippageWon += sellSlippageWon;
      totalTaxWon += sellTaxWon;

      const invested = openPos.qty * openPos.buyExecPrice + openPos.buyFeeWon;
      const netProfitWon = netProceeds - invested;
      trades.push({
        entryDate: openPos.entryDate,
        exitDate: today.date,
        isOpen: false,
        prevRange: openPos.prevRange,
        effectiveK: openPos.effectiveK,
        rawTargetPrice: openPos.rawTargetPrice,
        triggerPrice: openPos.triggerPrice,
        buyExecPrice: openPos.buyExecPrice,
        exitRefPrice: sellRef,
        sellExecPrice,
        qty: openPos.qty,
        allocationWeightPct: openPos.allocationWeightPct,
        holdingDays: i - openPos.entryIndex,
        buyFeeWon: openPos.buyFeeWon,
        sellFeeWon,
        sellTaxWon,
        buySlippageWon: openPos.buySlippageWon,
        sellSlippageWon,
        roundTripCostWon:
          openPos.buyFeeWon + sellFeeWon + sellTaxWon + openPos.buySlippageWon + sellSlippageWon,
        netProfitWon,
        returnPct: invested > 0 ? (netProfitWon / invested) * 100 : 0,
      });

      openPos = null;
      exitedToday = true;
    }

    // 2) 평가 구간 내 신규 돌파 매수 진입 판정 (청산 당일 즉시 재진입은 allowSameDayReentry 옵션에 따름)
    if (
      inEvalWindow &&
      openPos === null &&
      (!exitedToday || allowSameDayReentry) &&
      i >= minPriorBars
    ) {
      const prev = bars[i - 1];
      const prevRange = prev.high - prev.low;
      if (prevRange > 0) {
        let trendOk = true;
        if (variant.trendMaPeriod !== null) {
          const smaVal = computeTrailingSma(closes.slice(0, i), variant.trendMaPeriod);
          trendOk = prev.close > smaVal;
        }
        if (trendOk) {
          const effK = variant.useAdaptiveNoise
            ? computeTrailingSma(dailyNoises.slice(0, i), variant.noiseLookback)
            : variant.k;
          const rawTargetPrice = today.open + effK * prevRange;
          const triggerPrice = applyTickCeil(Math.max(today.open, rawTargetPrice), tickMode);

          if (today.high >= triggerPrice) {
            const buyExecPrice = triggerPrice * (1 + slippageBps / 10_000);
            let allocationWeight = 1;
            if (variant.volatilityParity !== null) {
              const priorSlice = bars.slice(0, i);
              const annualVolPct = computeRealizedAnnualVolPct(
                priorSlice,
                variant.volatilityParity.volLookback,
              );
              const maxCap = variant.volatilityParity.maxAllocationPct / 100;
              allocationWeight =
                annualVolPct > 0
                  ? Math.min(maxCap, variant.volatilityParity.targetAnnualVolPct / annualVolPct)
                  : maxCap;
            }
            const budget = cash * allocationWeight;
            const { qty, buyFeeWon } = computeSafeBuyOrder(cash, budget, buyExecPrice, feeBps);

            if (qty > 0) {
              const buySlippageWon = Math.abs(buyExecPrice - triggerPrice) * qty;
              cash = cash - (qty * buyExecPrice + buyFeeWon);
              if (cash < 0) cash = 0;
              totalFeeWon += buyFeeWon;
              totalSlippageWon += buySlippageWon;

              openPos = {
                entryIndex: i,
                entryDate: today.date,
                prevRange,
                effectiveK: effK,
                rawTargetPrice,
                triggerPrice,
                buyExecPrice,
                qty,
                buyFeeWon,
                buySlippageWon,
                allocationWeightPct: allocationWeight * 100,
              };
            }
          }
        }
      }
    }

    // 3) 일별 종가 평가 및 기간 말 후속 청산 기록
    if (inEvalWindow && openPos !== null) {
      exposedEvalDays += 1;
    }

    const equity = openPos !== null ? cash + openPos.qty * today.close : cash;
    peak = Math.max(peak, equity);
    const drawdownPct = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    maxDrawdownPct = Math.max(maxDrawdownPct, drawdownPct);
    equityCurve.push({ date: today.date, equity, drawdownPct });

    // 평가 구간 바깥에서 시가 청산이 완료된 당일이면 즉시 루프를 마친다
    if (!inEvalWindow && openPos === null) {
      break;
    }
  }

  // 입력 데이터의 맨 마지막 봉에서도 미청산 상태라면 마지막 봉 종가로 정직하게 계상하고 openPositionAtEnd 표기
  if (openPos !== null) {
    openPositionAtEnd = true;
    const lastBar = bars[bars.length - 1];
    const invested = openPos.qty * openPos.buyExecPrice + openPos.buyFeeWon;
    const markValue = openPos.qty * lastBar.close;
    const netProfitWon = markValue - invested;
    trades.push({
      entryDate: openPos.entryDate,
      exitDate: lastBar.date,
      isOpen: true,
      prevRange: openPos.prevRange,
      effectiveK: openPos.effectiveK,
      rawTargetPrice: openPos.rawTargetPrice,
      triggerPrice: openPos.triggerPrice,
      buyExecPrice: openPos.buyExecPrice,
      exitRefPrice: lastBar.close,
      sellExecPrice: lastBar.close,
      qty: openPos.qty,
      allocationWeightPct: openPos.allocationWeightPct,
      holdingDays: bars.length - 1 - openPos.entryIndex,
      buyFeeWon: openPos.buyFeeWon,
      sellFeeWon: 0,
      sellTaxWon: 0,
      buySlippageWon: openPos.buySlippageWon,
      sellSlippageWon: 0,
      roundTripCostWon: openPos.buyFeeWon + openPos.buySlippageWon,
      netProfitWon,
      returnPct: invested > 0 ? (netProfitWon / invested) * 100 : 0,
    });
  }

  const finalEquity = equityCurve.at(-1)?.equity ?? capital;
  return finalizeStrategyMetrics({
    id: variant.id,
    label: variant.label,
    shortLabel: variant.shortLabel,
    description: variant.description,
    capital,
    evalBars,
    exposedEvalDays,
    finalEquity,
    maxDrawdownPct,
    totalFeeWon,
    totalSlippageWon,
    totalTaxWon,
    openPositionAtEnd,
    equityCurve,
    trades,
  });
}

/** 6행(K 5종 + 적응형 Noise) × 5열(추세 필터 5종) = 30개 조합 민감도 히트맵을 계산한다. */
function computeSensitivityGrid(
  bars: readonly WilliamsBar[],
  evalStartIndex: number,
  evalEndIndex: number,
  evalBars: readonly WilliamsBar[],
  config: WilliamsResearchConfig,
  buyHoldReturnPct: number,
): WilliamsSensitivitySummary {
  const rowHeaders = [
    { id: 'k_0.3', label: 'K = 0.3', useAdaptiveNoise: false, k: 0.3 },
    { id: 'k_0.4', label: 'K = 0.4', useAdaptiveNoise: false, k: 0.4 },
    { id: 'k_0.5', label: 'K = 0.5', useAdaptiveNoise: false, k: 0.5 },
    { id: 'k_0.6', label: 'K = 0.6', useAdaptiveNoise: false, k: 0.6 },
    { id: 'k_0.7', label: 'K = 0.7', useAdaptiveNoise: false, k: 0.7 },
    {
      id: 'adaptive_noise',
      label: `적응형 Noise(${config.noiseLookback}일)`,
      useAdaptiveNoise: true,
      k: config.fixedK,
    },
  ];

  const colHeaders: { id: string; label: string; trendMaPeriod: number | null }[] = [
    { id: 'none', label: '필터 없음', trendMaPeriod: null },
    { id: 'sma_10', label: 'SMA 10', trendMaPeriod: 10 },
    { id: 'sma_20', label: 'SMA 20', trendMaPeriod: 20 },
    { id: 'sma_60', label: 'SMA 60', trendMaPeriod: 60 },
    { id: 'sma_120', label: 'SMA 120', trendMaPeriod: 120 },
  ];

  const cells: WilliamsSensitivityCell[] = [];
  const grid: WilliamsSensitivityCell[][] = [];

  for (const row of rowHeaders) {
    const rowCells: WilliamsSensitivityCell[] = [];
    for (const col of colHeaders) {
      const sim = simulateWilliamsVariant(bars, evalStartIndex, evalEndIndex, evalBars, config, {
        id: 'williams_filtered',
        label: `${row.label} · ${col.label}`,
        shortLabel: `${row.label}/${col.label}`,
        description: '',
        k: row.k,
        useAdaptiveNoise: row.useAdaptiveNoise,
        noiseLookback: config.noiseLookback,
        trendMaPeriod: col.trendMaPeriod,
        holdDays: config.holdDays,
        volatilityParity: null,
      });

      const cell: WilliamsSensitivityCell = {
        rowId: row.id,
        rowLabel: row.label,
        colId: col.id,
        colLabel: col.label,
        k: row.k,
        useAdaptiveNoise: row.useAdaptiveNoise,
        trendMaPeriod: col.trendMaPeriod,
        returnPct: sim.returnPct,
        netProfitWon: sim.netProfitWon,
        maxDrawdownPct: sim.maxDrawdownPct,
        tradeCount: sim.tradeCount,
        winRatePct: sim.winRatePct,
        sharpeRatio: sim.sharpeRatio,
        beatsZero: sim.returnPct > 0,
        beatsBuyHold: sim.returnPct > buyHoldReturnPct,
      };
      rowCells.push(cell);
      cells.push(cell);
    }
    grid.push(rowCells);
  }

  const totalCombinations = cells.length;
  const positiveCount = cells.filter(c => c.beatsZero).length;
  const beatsBuyHoldCount = cells.filter(c => c.beatsBuyHold).length;
  const sortedReturns = cells.map(c => c.returnPct).sort((a, b) => a - b);
  const mid = Math.floor(sortedReturns.length / 2);
  const medianReturnPct =
    sortedReturns.length % 2 === 0
      ? (sortedReturns[mid - 1] + sortedReturns[mid]) / 2
      : sortedReturns[mid];

  const sortedByPerf = [...cells].sort(
    (a, b) => b.returnPct - a.returnPct || b.sharpeRatio - a.sharpeRatio,
  );
  const bestCell = sortedByPerf[0];
  const worstCell = sortedByPerf[sortedByPerf.length - 1];

  return {
    rowHeaders,
    colHeaders,
    cells,
    grid,
    totalCombinations,
    positiveCount,
    positiveRatioPct: (positiveCount / totalCombinations) * 100,
    beatsBuyHoldCount,
    beatsBuyHoldRatioPct: (beatsBuyHoldCount / totalCombinations) * 100,
    medianReturnPct,
    bestCell,
    worstCell,
  };
}

/** 부호 포함 수익률 포맷터 (`+12.34%` / `-3.21%`). */
function fmtSignedPct(value: number): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
}

/** 4자 성과와 30조합 민감도 집계를 바탕으로 수익성·과최적화 종합 판정(`verdict`)을 생성한다. */
function buildVerdict(
  buyAndHold: WilliamsStrategyResult,
  williamsRaw: WilliamsStrategyResult,
  williamsFiltered: WilliamsStrategyResult,
  williamsFullstack: WilliamsStrategyResult,
  sensitivity: WilliamsSensitivitySummary,
): WilliamsVerdict {
  const bestBreakout = [williamsRaw, williamsFiltered, williamsFullstack].sort(
    (a, b) => b.returnPct - a.returnPct || b.sharpeRatio - a.sharpeRatio,
  )[0];

  const anyPositive =
    williamsRaw.returnPct > 0 ||
    williamsFiltered.returnPct > 0 ||
    williamsFullstack.returnPct > 0;
  const beatsBhReturn = bestBreakout.returnPct > buyAndHold.returnPct;
  const beatsBhSharpeOrMdd =
    bestBreakout.returnPct > 0 &&
    (bestBreakout.sharpeRatio > buyAndHold.sharpeRatio ||
      bestBreakout.maxDrawdownPct < buyAndHold.maxDrawdownPct);

  let overfitLabel: string;
  let overfitDetail: string;
  if (sensitivity.positiveCount >= 21 && sensitivity.medianReturnPct > 0) {
    overfitLabel = '과최적화 위험 낮음 (파라미터 견고성 확인)';
    overfitDetail = `30개 조합 중 ${sensitivity.positiveCount}개(${sensitivity.positiveRatioPct.toFixed(1)}%)가 비용 차감 후 흑자이며 중앙값 수익률도 ${fmtSignedPct(sensitivity.medianReturnPct)}로 특정 단일 파라미터에 의존하지 않습니다.`;
  } else if (sensitivity.positiveCount >= 15) {
    overfitLabel = '조건부 유효 (추세 필터·K 선택 민감)';
    overfitDetail = `30개 조합 중 ${sensitivity.positiveCount}개(${sensitivity.positiveRatioPct.toFixed(1)}%)가 흑자(중앙값 ${fmtSignedPct(sensitivity.medianReturnPct)})로 절반 이상 양수이나 추세 필터 유무에 따라 성과 편차가 존재합니다.`;
  } else if (sensitivity.positiveCount > 0) {
    overfitLabel = '과최적화 주의 (소수 조합만 흑자)';
    overfitDetail = `30개 조합 중 ${sensitivity.positiveCount}개(${sensitivity.positiveRatioPct.toFixed(1)}%)만 흑자이고 중앙값 수익률이 ${fmtSignedPct(sensitivity.medianReturnPct)}에 그쳐, 사후 최적 조합 선택 시 과최적화 위험이 높습니다.`;
  } else {
    overfitLabel = '전 조합 손실 (돌파 알파 부재)';
    overfitDetail = `30개 조합 전원에서 마찰비용 차감 후 흑자 달성 조합이 0개(중앙값 ${fmtSignedPct(sensitivity.medianReturnPct)})로 해당 구간의 일봉 돌파 우위가 확인되지 않습니다.`;
  }

  let tone: WilliamsVerdict['tone'];
  let badgeLabel: string;
  let headline: string;

  if (anyPositive && beatsBhReturn && sensitivity.positiveCount >= 18) {
    tone = 'robust_edge';
    badgeLabel = '절대·위험조정 우위 실증';
    headline = `마찰비용 차감 후 ${bestBreakout.shortLabel}(${fmtSignedPct(bestBreakout.returnPct)}, MDD ${bestBreakout.maxDrawdownPct.toFixed(2)}%, 샤프 ${bestBreakout.sharpeRatio.toFixed(2)})이 단순 보유(${fmtSignedPct(buyAndHold.returnPct)})를 상회하며, 30조합 중 ${sensitivity.positiveCount}개 흑자로 견고성이 확인됩니다.`;
  } else if (anyPositive && beatsBhSharpeOrMdd && sensitivity.positiveCount >= 15) {
    tone = 'defensive_edge';
    badgeLabel = '순수익 달성 · 방어형(MDD/샤프) 우위';
    headline = `비용 차감 후 ${bestBreakout.shortLabel}이 순수익(${fmtSignedPct(bestBreakout.returnPct)})을 기록했습니다. 절대수익률은 단순 보유(${fmtSignedPct(buyAndHold.returnPct)}) 대비 ${beatsBhReturn ? '우위' : '낮으나'}, MDD(${bestBreakout.maxDrawdownPct.toFixed(2)}% vs ${buyAndHold.maxDrawdownPct.toFixed(2)}%)·노출 비중(${bestBreakout.exposureDaysPct.toFixed(1)}%) 측면의 방어적 특성이 관찰됩니다.`;
  } else if (anyPositive) {
    tone = 'fragile_overfit';
    badgeLabel = '제한적 흑자 · 과최적화 또는 단순보유 열위';
    headline = `일부 돌파 전략(${bestBreakout.shortLabel} ${fmtSignedPct(bestBreakout.returnPct)})이 흑자이나 단순 보유(${fmtSignedPct(buyAndHold.returnPct)}) 대비 우위가 제한적이거나 30조합 흑자 비중(${sensitivity.positiveCount}/30, 중앙값 ${fmtSignedPct(sensitivity.medianReturnPct)})이 낮아 실전 투입 시 주의가 필요합니다.`;
  } else {
    tone = 'unprofitable';
    badgeLabel = '비용 차감 후 순손실 (실전 비수익)';
    headline = `현실 마찰비용 차감 후 윌리엄스 3종 모두 순손실(최선 ${bestBreakout.shortLabel} ${fmtSignedPct(bestBreakout.returnPct)})을 기록해, 동일 구간 단순 보유(${fmtSignedPct(buyAndHold.returnPct)}) 대비 실전 돌파 매매 실익이 없습니다.`;
  }

  const summaryPoints = [
    `4자 수익률 대조: 단순 보유 ${fmtSignedPct(buyAndHold.returnPct)} · 순수 원형 ${fmtSignedPct(williamsRaw.returnPct)} · 노이즈·추세 개량형 ${fmtSignedPct(williamsFiltered.returnPct)} · 변동성 패리티 ${fmtSignedPct(williamsFullstack.returnPct)}`,
    `위험·노출 비교: 단순 보유 MDD ${buyAndHold.maxDrawdownPct.toFixed(2)}%(샤프 ${buyAndHold.sharpeRatio.toFixed(2)}) vs 개량형 MDD ${williamsFiltered.maxDrawdownPct.toFixed(2)}%(샤프 ${williamsFiltered.sharpeRatio.toFixed(2)}, 노출 ${williamsFiltered.exposureDaysPct.toFixed(1)}%) · 풀스택 MDD ${williamsFullstack.maxDrawdownPct.toFixed(2)}%(샤프 ${williamsFullstack.sharpeRatio.toFixed(2)})`,
    `마찰비용 영향: 순수 원형(${williamsRaw.tradeCount}회) 총비용 ${Math.round(williamsRaw.totalFrictionWon).toLocaleString('ko-KR')}원 · 개량형(${williamsFiltered.tradeCount}회) 총비용 ${Math.round(williamsFiltered.totalFrictionWon).toLocaleString('ko-KR')}원`,
    `30조합 민감도: 흑자 ${sensitivity.positiveCount}/30개(${sensitivity.positiveRatioPct.toFixed(1)}%) · 단순 보유 상회 ${sensitivity.beatsBuyHoldCount}/30개 · 중앙값 ${fmtSignedPct(sensitivity.medianReturnPct)} (최고 ${sensitivity.bestCell.rowLabel}×${sensitivity.bestCell.colLabel} ${fmtSignedPct(sensitivity.bestCell.returnPct)})`,
  ];

  return {
    tone,
    badgeLabel,
    headline,
    overfitLabel,
    overfitDetail,
    summaryPoints,
  };
}

/**
 * 윌리엄스 변동성 돌파 4자 전략 동시 비교 및 30개 조합 민감도 리서치를 실행한다.
 * 동일 입력에 대해 항상 100% 동일한 결과를 반환하는 결정론적 순수 함수다.
 */
export function runWilliamsResearch(
  rawBars: readonly WilliamsBarInput[],
  partialConfig: Partial<WilliamsResearchConfig> = {},
): WilliamsResearchReport {
  const config: WilliamsResearchConfig = {
    ...DEFAULT_WILLIAMS_CONFIG,
    ...partialConfig,
  };

  const evalFrom = normalizeYmd(config.evalFrom);
  const evalTo = normalizeYmd(config.evalTo);
  if (!evalFrom || !evalTo || evalFrom > evalTo) {
    throw new Error('평가 시작일과 종료일을 올바르게 입력하세요 (YYYY-MM-DD, 시작일 <= 종료일).');
  }
  if (!Number.isFinite(config.capital) || config.capital < 100_000) {
    throw new Error('초기 자본금은 최소 100,000원 이상이어야 합니다.');
  }
  if (!Number.isFinite(config.feeBps) || config.feeBps < 0 || config.feeBps > 500) {
    throw new Error('편도 수수료는 0 ~ 500 bps 범위여야 합니다.');
  }
  if (!Number.isFinite(config.slippageBps) || config.slippageBps < 0 || config.slippageBps > 1000) {
    throw new Error('편도 슬리피지는 0 ~ 1,000 bps 범위여야 합니다.');
  }
  if (!Number.isFinite(config.taxBps) || config.taxBps < 0 || config.taxBps > 500) {
    throw new Error('매도 거래세는 0 ~ 500 bps 범위여야 합니다.');
  }
  if (!Number.isFinite(config.fixedK) || config.fixedK < 0.05 || config.fixedK > 1.5) {
    throw new Error('고정 돌파 계수 K는 0.05 ~ 1.5 범위여야 합니다.');
  }
  const noiseLookback = Math.trunc(config.noiseLookback);
  if (!Number.isFinite(noiseLookback) || noiseLookback < 2 || noiseLookback > 120) {
    throw new Error('노이즈 룩백 기간은 2 ~ 120 거래일 범위여야 합니다.');
  }
  const trendMaPeriod =
    config.trendMaPeriod === null || config.trendMaPeriod === 0
      ? null
      : Math.trunc(config.trendMaPeriod);
  if (trendMaPeriod !== null && (!Number.isFinite(trendMaPeriod) || trendMaPeriod < 2 || trendMaPeriod > 240)) {
    throw new Error('추세 SMA 기간은 필터 없음 또는 2 ~ 240 거래일 범위여야 합니다.');
  }
  const holdDays = Math.trunc(config.holdDays);
  if (!Number.isFinite(holdDays) || holdDays < 1 || holdDays > 20) {
    throw new Error('보유 거래일은 1 ~ 20일 범위여야 합니다.');
  }
  const volLookback = Math.trunc(config.volLookback);
  if (!Number.isFinite(volLookback) || volLookback < 5 || volLookback > 120) {
    throw new Error('변동성 룩백 기간은 5 ~ 120 거래일 범위여야 합니다.');
  }
  if (
    !Number.isFinite(config.targetAnnualVolPct) ||
    config.targetAnnualVolPct < 2 ||
    config.targetAnnualVolPct > 100
  ) {
    throw new Error('목표 연간 변동성은 2% ~ 100% 범위여야 합니다.');
  }
  if (
    !Number.isFinite(config.maxAllocationPct) ||
    config.maxAllocationPct < 10 ||
    config.maxAllocationPct > 100
  ) {
    throw new Error('최대 자본 배정 비중은 10% ~ 100% 범위여야 합니다.');
  }

  const normalizedConfig: WilliamsResearchConfig = {
    ...config,
    evalFrom,
    evalTo,
    noiseLookback,
    trendMaPeriod,
    holdDays,
    volLookback,
    allowSameDayReentry: config.allowSameDayReentry === true,
  };

  const { bars, excludedInvalidCount, duplicateRemovedCount } = preprocessWilliamsBars(rawBars);
  if (bars.length === 0) {
    throw new Error('유효한 일봉 데이터가 없습니다.');
  }

  let evalStartIndex = -1;
  let evalEndIndex = -1;
  for (let i = 0; i < bars.length; i++) {
    if (bars[i].date >= evalFrom && bars[i].date <= evalTo) {
      if (evalStartIndex === -1) evalStartIndex = i;
      evalEndIndex = i;
    }
  }

  if (evalStartIndex === -1 || evalEndIndex === -1) {
    throw new Error(
      `선택한 평가 구간(${formatYmdIso(evalFrom)} ~ ${formatYmdIso(evalTo)})에 해당하는 거래일 일봉이 없습니다.`,
    );
  }

  const evalBars = bars.slice(evalStartIndex, evalEndIndex + 1);
  const warmupBarCount = evalStartIndex;
  const postEvalBarCount = bars.length - 1 - evalEndIndex;
  const requiredWarmupBars = Math.max(
    1,
    trendMaPeriod ?? 0,
    normalizedConfig.useAdaptiveNoise ? noiseLookback : 0,
    volLookback + 1,
  );

  const buyAndHold = simulateBuyAndHold(evalBars, normalizedConfig);

  const williamsRaw = simulateWilliamsVariant(
    bars,
    evalStartIndex,
    evalEndIndex,
    evalBars,
    normalizedConfig,
    {
      id: 'williams_raw',
      label: `순수 윌리엄스 원형 (K=0.5 · 무필터 · ${holdDays}일 보유)`,
      shortLabel: '순수 윌리엄스 원형',
      description: `고정 K = 0.5 · 추세 필터 없음 · ${holdDays}거래일 보유 후 시가 청산 · 현금 100% 배정`,
      k: 0.5,
      useAdaptiveNoise: false,
      noiseLookback,
      trendMaPeriod: null,
      holdDays,
      volatilityParity: null,
    },
  );

  const filteredKDesc = normalizedConfig.useAdaptiveNoise
    ? `적응형 Noise(${noiseLookback}일)`
    : `고정 K=${normalizedConfig.fixedK}`;
  const filteredTrendDesc = trendMaPeriod !== null ? `SMA ${trendMaPeriod} 상방 필터` : '추세 필터 없음';

  const williamsFiltered = simulateWilliamsVariant(
    bars,
    evalStartIndex,
    evalEndIndex,
    evalBars,
    normalizedConfig,
    {
      id: 'williams_filtered',
      label: `노이즈·추세 개량형 (${filteredKDesc} · ${filteredTrendDesc})`,
      shortLabel: '노이즈·추세 개량형',
      description: `${filteredKDesc} · ${filteredTrendDesc} · ${holdDays}거래일 보유 후 시가 청산`,
      k: normalizedConfig.fixedK,
      useAdaptiveNoise: normalizedConfig.useAdaptiveNoise,
      noiseLookback,
      trendMaPeriod,
      holdDays,
      volatilityParity: null,
    },
  );

  const williamsFullstack = simulateWilliamsVariant(
    bars,
    evalStartIndex,
    evalEndIndex,
    evalBars,
    normalizedConfig,
    {
      id: 'williams_fullstack',
      label: `변동성 패리티 풀스택 (목표 변동성 ${normalizedConfig.targetAnnualVolPct}%)`,
      shortLabel: '변동성 패리티 풀스택',
      description: `${filteredKDesc} · ${filteredTrendDesc} + ${volLookback}일 실현변동성 역비례 비중(목표 ${normalizedConfig.targetAnnualVolPct}%, 상한 ${normalizedConfig.maxAllocationPct}%)`,
      k: normalizedConfig.fixedK,
      useAdaptiveNoise: normalizedConfig.useAdaptiveNoise,
      noiseLookback,
      trendMaPeriod,
      holdDays,
      volatilityParity: {
        volLookback,
        targetAnnualVolPct: normalizedConfig.targetAnnualVolPct,
        maxAllocationPct: normalizedConfig.maxAllocationPct,
      },
    },
  );

  const sensitivity = computeSensitivityGrid(
    bars,
    evalStartIndex,
    evalEndIndex,
    evalBars,
    normalizedConfig,
    buyAndHold.returnPct,
  );

  const verdict = buildVerdict(
    buyAndHold,
    williamsRaw,
    williamsFiltered,
    williamsFullstack,
    sensitivity,
  );

  const strategyList: WilliamsResearchReport['strategyList'] = [
    buyAndHold,
    williamsRaw,
    williamsFiltered,
    williamsFullstack,
  ];

  const dateSet = new Set<string>();
  for (const strat of strategyList) {
    for (const pt of strat.equityCurve) dateSet.add(pt.date);
  }
  const chartDates = [...dateSet].sort();
  const months = buyAndHold.monthlyReturns.map(m => m.month);

  return {
    config: normalizedConfig,
    dataSummary: {
      totalValidBars: bars.length,
      excludedInvalidCount,
      duplicateRemovedCount,
      warmupBarCount,
      requiredWarmupBars,
      warmupSufficient: warmupBarCount >= requiredWarmupBars,
      evalBarCount: evalBars.length,
      postEvalBarCount,
      firstWarmupDate: warmupBarCount > 0 ? bars[0].date : null,
      firstEvalDate: evalBars[0].date,
      lastEvalDate: evalBars[evalBars.length - 1].date,
      lastAvailableDate: bars[bars.length - 1].date,
    },
    strategies: {
      buyAndHold,
      williamsRaw,
      williamsFiltered,
      williamsFullstack,
    },
    strategyList,
    chartDates,
    months,
    sensitivity,
    verdict,
  };
}
