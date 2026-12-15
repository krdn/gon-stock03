import { z } from 'zod';
import { checkCalendarFreshness, krxTradingDates } from './krx-calendar.ts';
import { addDays } from './market-data.ts';

/** ETF 바스켓 허용 비중 합계 하한 (`99.5%`). */
export const ETF_WEIGHT_SUM_MIN = 0.995;
/** ETF 바스켓 허용 비중 합계 상한 (`100.5%`). */
export const ETF_WEIGHT_SUM_MAX = 1.005;
/** 원천 공시 백분율(`reported_ratio`, `%`) 합계 허용 하한 (`99.5`). */
export const ETF_REPORTED_RATIO_SUM_MIN = 99.5;
/** 원천 공시 백분율(`reported_ratio`, `%`) 합계 허용 상한 (`100.5`). */
export const ETF_REPORTED_RATIO_SUM_MAX = 100.5;
/** 현금(`cash_weight`) 최대 허용 비중 (`20%`). */
export const ETF_MAX_CASH_WEIGHT = 0.2;
/** 비주식·비현금(`non_equity_weight`) 최대 허용 비중 (`0.5%`, `50bps`). */
export const ETF_MAX_NON_EQUITY_WEIGHT = 0.005;
/** 구성종목 비중 합과 `equity_weight` 간 부동소수점 허용 오차. */
export const ETF_WEIGHT_SUM_TOLERANCE = 1e-6;
/** `evalA` 산출 비중과 `reported_ratio / 100` 간 행별 최대 허용 괴리 (`1%p`). */
export const ETF_RATIO_EVAL_MAX_DIVERGENCE = 0.01;

/** 스냅샷 신선도 최대 경과 KRX 거래일 수 (`<= 2` 거래일). */
export const ETF_SNAPSHOT_MAX_TRADING_DAYS = 2;
/** 스냅샷 신선도 최대 벽시계 경과 시간 (`7일`, 밀리초). */
export const ETF_SNAPSHOT_MAX_WALL_CLOCK_MS = 7 * 86_400_000;
/** `fetched_at` 미세 시계 오차 허용 범위 (`5분`, 밀리초). */
export const ETF_SNAPSHOT_CLOCK_SKEW_TOLERANCE_MS = 5 * 60_000;

/** 단일 동기화 요청당 최대 ETF 종목 수 (`50`). */
export const ETF_PDF_MAX_SYNC_CODES = 50;
/** 외부 HTTP 응답 압축 해제 후 스트리밍 누적 최대 바이트 상한 (`1 MiB`). */
export const ETF_PDF_MAX_STREAM_BYTES = 1024 * 1024;
/** 외부 HTTP 요청 타임아웃 (`10,000ms`). */
export const ETF_PDF_REQUEST_TIMEOUT_MS = 10_000;
/** 외부 호스트당 응답 완료 후 최소 대기 간격 (`1,500ms`). */
export const ETF_PDF_HOST_PACING_MS = 1_500;
/** 외부 호스트 페이싱 지터 최대폭 (`500ms`, 응답 완료 후 `1,500ms + [0, 500]ms`). */
export const ETF_PDF_HOST_PACING_JITTER_MS = 500;

/** 외부 ETF PDF 수집에 허용된 고정 HTTPS 호스트 목록 (포트 443 전용). */
export const ETF_PDF_ALLOWED_HOSTS = [
  'www.samsungfund.com',
  'investments.miraeasset.com',
] as const;

/** KODEX `product.do`에서 조회한 `fId` 화이트리스트 정규식. */
export const KODEX_FID_REGEX = /^[A-Z0-9]{4,12}$/;
/** TIGER 조회용 국내 상장 증권 표준 ISIN 정규식 (`KR7` + 9자리 영숫자). */
export const TIGER_KR7_ISIN_REGEX = /^KR7[0-9A-Z]{9}$/;
/** ETF/구성종목 6자리 단축코드 정규식. */
export const ETF_SYMBOL_CODE_REGEX = /^[0-9A-Z]{6}$/;
/** 국내 상장 증권 6자리 단축코드 기본 형식 정규식 (첫 자리 숫자 `0-9` + 5자리 영숫자). */
export const DOMESTIC_EQUITY_CODE_REGEX = /^\d[0-9A-Z]{5}$/;
/**
 * KRX 단축코드 체계상 일반·우선주(`0`~`4`) 및 외국주권(`9`)이 아닌 비주식 대역(`5`~`8`: ELW·ETN·신주인수권·채권, 해외 중국 A주 `600519` 등 충돌 대역).
 * `knownStockCodes`에 명시 등록된 예외가 아닌 한 `equity` 분류에서 원천 배제한다.
 */
export const KRX_NON_EQUITY_BAND_CODE_REGEX = /^[5678][0-9A-Z]{5}$/;

/** 예탁결제원 표준 원화예금·설정현금 코드. */
export const KSD_KRW_CASH_CODE = 'KRD010010001';

/**
 * NFKC·trim 정규화 후 현금(`cash_weight`)으로 인정하는 완전 일치 명칭 집합.
 * - 부분 문자열 매칭은 금지한다(`외화예금`, `선물증거금` 등 오분류 원천 차단).
 * - STEP 0 실측 4번 결과 KODEX·TIGER 모두 `KRD010010001`(`원화예금`/`설정현금`)을 사용하며
 *   단독 `예금` 명칭은 나타나지 않으므로 최소 허용 원칙에 따라 단독 `예금`은 포함하지 않는다.
 */
export const ALLOWED_EXACT_KRW_CASH_NAMES: ReadonlySet<string> = new Set([
  '원화예금',
  '원화현금',
  '현금',
  'KRW',
]);

/** `KRD010010001` 표준 원화현금 코드에 결합 가능한 허용 명칭 집합(`ALLOWED_EXACT_KRW_CASH_NAMES` + `설정현금` + 빈 문자열). */
export const ALLOWED_KSD_KRW_CASH_CODE_NAMES: ReadonlySet<string> = new Set([
  ...ALLOWED_EXACT_KRW_CASH_NAMES,
  '설정현금',
  '',
]);

/**
 * 파생상품·상장지수채권(선물·옵션·스왑·워런트·ELW·ETN·레버리지·인버스 등) 행 즉시 거부 정규식.
 * - KRX 전체 비-ETF 상장주 2,772종 전수 대조 검증 결과 `007610`(`선도전기`) 오탐 방지를 위해
 *   단독 `선도` 대신 `선도환|FX선도|통화선도|금리선도`를 사용한다.
 */
const DERIVATIVE_NAME_PATTERN =
  /선물|옵션|스왑|스왐|워런트|ELW|\bETN\b|상장지수채권|인버스|레버리지|TRS|선도환|FX선도|통화선도|금리선도|\bFUTURES?\b|\bOPTIONS?\b|\bSWAP\b|\bFORWARD\b/i;

/**
 * 현금(`cash_weight`) 및 국내 주식(`equity`)에서 명시적으로 배제해 `non_equity`로 분류할 비현금·회계 항목 명칭 정규식.
 * - `선물증거금`은 위 `DERIVATIVE_NAME_PATTERN`(`선물`)에서 먼저 포착되어 즉시 `rejected`된다.
 */
const EXPLICIT_NON_CASH_NON_EQUITY_NAME_PATTERN =
  /^(?:외화예금|외화현금|예금|REPO|RP|MMF|미수금|미수배당금|미수이자|미지급금|차입금|설정현금외|국고채|통안채|회사채|채권|USD|JPY|EUR|CNY|HKD)(?:$|[\s(/_-])/i;

export const etfPdfSourceKindSchema = z.enum(['kodex_api', 'tiger_ajax', 'kis_api']);
export type EtfPdfSourceKind = z.infer<typeof etfPdfSourceKindSchema>;

export const etfPdfAdapterSourceKindSchema = z.enum(['kodex_api', 'tiger_ajax']);
export type EtfPdfAdapterSourceKind = z.infer<typeof etfPdfAdapterSourceKindSchema>;

export const etfPdfSnapshotStatusSchema = z.enum(['verified', 'rejected']);
export type EtfPdfSnapshotStatus = z.infer<typeof etfPdfSnapshotStatusSchema>;

export const etfSymbolCodeSchema = z.string().regex(ETF_SYMBOL_CODE_REGEX);

/** `POST /api/data/etf-pdf/sync` 요청 스키마 (중복 제거 후 `> 50`개는 무음 절삭 없이 거부). */
export const etfPdfSyncInputSchema = z
  .strictObject({
    codes: z.array(z.string()).optional(),
    targetDate: z.string().trim().min(8).max(10).optional(),
    trigger: z.enum(['manual', 'pre_open', 'post_close']).optional().default('manual'),
  })
  .default({ trigger: 'manual' });
export type EtfPdfSyncInput = z.infer<typeof etfPdfSyncInputSchema>;

/** 원천 어댑터가 파싱한 단일 구성 행 원시 DTO. */
export interface RawEtfPdfRow {
  readonly rawCode: string;
  readonly name: string;
  readonly shares: number | null;
  readonly evalAmount: number | null;
  readonly reportedRatio: number | null;
}

/** 검증 완료되어 `etf_constituents`에 저장되는 주식 구성종목 행. */
export interface VerifiedEtfConstituent {
  readonly code: string;
  readonly name: string;
  readonly weight: number;
  readonly shares: number | null;
  readonly evalAmount: number | null;
  readonly reportedRatio: number | null;
}

/** 단일 공유 바스켓 불변식 검증 입력 (`equity`·`cash`·`non_equity` 동시 입력). */
export interface EtfBasketInvariantInput {
  readonly constituents:
    | ReadonlyMap<string, number>
    | Readonly<Record<string, number>>
    | ReadonlyArray<{ readonly code: string; readonly weight: number }>;
  readonly equityWeight?: number;
  readonly cashWeight?: number;
  readonly nonEquityWeight?: number;
}

export type EtfBasketInvariantFailureCode =
  | 'EMPTY_CONSTITUENTS'
  | 'DUPLICATE_CONSTITUENT_CODE'
  | 'INVALID_CONSTITUENT_CODE'
  | 'INVALID_CONSTITUENT_WEIGHT'
  | 'NON_POSITIVE_EQUITY_WEIGHT'
  | 'EQUITY_SUM_MISMATCH'
  | 'CASH_WEIGHT_OUT_OF_RANGE'
  | 'NON_EQUITY_WEIGHT_OUT_OF_RANGE'
  | 'EQUITY_PLUS_CASH_OUT_OF_RANGE'
  | 'TOTAL_WEIGHT_OUT_OF_RANGE';

export type EtfBasketInvariantResult =
  | {
      readonly ok: true;
      readonly constituentCount: number;
      readonly equityWeight: number;
      readonly cashWeight: number;
      readonly nonEquityWeight: number;
      readonly equityPlusCashWeight: number;
      readonly totalWeight: number;
    }
  | {
      readonly ok: false;
      readonly reasonCode: EtfBasketInvariantFailureCode;
      readonly detail: string;
    };

/** 문자열을 NFKC 정규화 및 앞뒤 공백 제거(`trim`)한다. */
export function normalizePdfText(raw: string): string {
  if (typeof raw !== 'string') return '';
  return raw.normalize('NFKC').trim();
}

/**
 * 기준일 문자열(`YYYYMMDD`, `YYYY-MM-DD`, `YYYY.MM.DD`)을 실존 달력 날짜의
 * KST 정규 8자리(`YYYYMMDD`)로 변환한다. 비정상·허구 날짜는 `null`을 반환한다.
 */
export function normalizeEtfAsOfDate(raw: string): string | null {
  const cleaned = normalizePdfText(raw);
  let iso: string;
  let compact: string;
  if (/^\d{8}$/.test(cleaned)) {
    compact = cleaned;
    iso = `${cleaned.slice(0, 4)}-${cleaned.slice(4, 6)}-${cleaned.slice(6, 8)}`;
  } else if (/^\d{4}[-.]\d{2}[-.]\d{2}$/.test(cleaned)) {
    compact = cleaned.replaceAll('-', '').replaceAll('.', '');
    iso = `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;
  } else {
    return null;
  }
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso) {
    return null;
  }
  return compact;
}

/**
 * 스냅샷 수락 검증과 `hasTrustedEtfBasket`이 100% 공유하는 단일 ETF 바스켓 불변식 검증 함수.
 *
 * 동시 강제 불변식:
 * - `constituent_count >= 1`, 중복 없는 `/^[0-9A-Z]{6}$/` 코드, 모든 구성종목 `weight ∈ (0, 1]`
 * - `equity_weight > 0` 및 `abs(sum(constituents.weight) - equity_weight) <= 1e-6`
 * - `0 <= cash_weight <= 0.20`
 * - `0 <= non_equity_weight <= 0.005`
 * - `equity_weight + cash_weight ∈ [0.995, 1.005]`
 * - `equity_weight + cash_weight + non_equity_weight ∈ [0.995, 1.005]`
 */
export function verifyEtfBasketInvariants(input: EtfBasketInvariantInput): EtfBasketInvariantResult {
  if (!input || !input.constituents || typeof input.constituents !== 'object') {
    return {
      ok: false,
      reasonCode: 'EMPTY_CONSTITUENTS',
      detail: '구성종목 컬렉션이 비어 있거나 올바르지 않습니다.',
    };
  }

  const entries: Array<[string, number]> = [];
  if (input.constituents instanceof Map) {
    for (const [k, v] of input.constituents.entries()) {
      entries.push([k, v]);
    }
  } else if (Array.isArray(input.constituents)) {
    for (const item of input.constituents) {
      if (!item || typeof item !== 'object') {
        return {
          ok: false,
          reasonCode: 'INVALID_CONSTITUENT_CODE',
          detail: '구성종목 항목 형식이 올바르지 않습니다.',
        };
      }
      entries.push([item.code, item.weight]);
    }
  } else {
    const rec = input.constituents as Readonly<Record<string, number>>;
    for (const key of Object.keys(rec)) {
      entries.push([key, rec[key]]);
    }
  }

  if (entries.length < 1) {
    return {
      ok: false,
      reasonCode: 'EMPTY_CONSTITUENTS',
      detail: '유효 주식 구성종목이 1개 이상이어야 합니다.',
    };
  }

  const seenCodes = new Set<string>();
  let sumWeights = 0;
  for (const [code, weight] of entries) {
    if (typeof code !== 'string' || !ETF_SYMBOL_CODE_REGEX.test(code)) {
      return {
        ok: false,
        reasonCode: 'INVALID_CONSTITUENT_CODE',
        detail: '구성종목 코드가 6자리 영숫자 규격을 위반했습니다.',
      };
    }
    if (seenCodes.has(code)) {
      return {
        ok: false,
        reasonCode: 'DUPLICATE_CONSTITUENT_CODE',
        detail: `중복 구성종목 코드(${code})가 감지되었습니다.`,
      };
    }
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0 || weight > 1) {
      return {
        ok: false,
        reasonCode: 'INVALID_CONSTITUENT_WEIGHT',
        detail: `구성종목(${code}) 비중이 (0, 1] 유한 실수 범위를 벗어났습니다.`,
      };
    }
    seenCodes.add(code);
    sumWeights += weight;
  }

  const equityWeight = input.equityWeight === undefined ? sumWeights : input.equityWeight;
  if (typeof equityWeight !== 'number' || !Number.isFinite(equityWeight) || equityWeight <= 0) {
    return {
      ok: false,
      reasonCode: 'NON_POSITIVE_EQUITY_WEIGHT',
      detail: '주식 비중 합계(equity_weight)는 양의 유한 실수여야 합니다.',
    };
  }
  if (Math.abs(sumWeights - equityWeight) > ETF_WEIGHT_SUM_TOLERANCE) {
    return {
      ok: false,
      reasonCode: 'EQUITY_SUM_MISMATCH',
      detail: '개별 구성종목 비중 합과 equity_weight가 일치하지 않습니다.',
    };
  }

  const cashWeight = input.cashWeight === undefined ? 0 : input.cashWeight;
  if (
    typeof cashWeight !== 'number' ||
    !Number.isFinite(cashWeight) ||
    cashWeight < 0 ||
    cashWeight > ETF_MAX_CASH_WEIGHT
  ) {
    return {
      ok: false,
      reasonCode: 'CASH_WEIGHT_OUT_OF_RANGE',
      detail: `현금 비중(${String(cashWeight)})이 허용 범위 [0, 0.20]을 벗어났습니다.`,
    };
  }

  const nonEquityWeight = input.nonEquityWeight === undefined ? 0 : input.nonEquityWeight;
  if (
    typeof nonEquityWeight !== 'number' ||
    !Number.isFinite(nonEquityWeight) ||
    nonEquityWeight < 0 ||
    nonEquityWeight > ETF_MAX_NON_EQUITY_WEIGHT
  ) {
    return {
      ok: false,
      reasonCode: 'NON_EQUITY_WEIGHT_OUT_OF_RANGE',
      detail: `비주식 비중(${String(nonEquityWeight)})이 허용 상한(0.005)을 초과했습니다.`,
    };
  }

  const equityPlusCashWeight = equityWeight + cashWeight;
  if (
    !Number.isFinite(equityPlusCashWeight) ||
    equityPlusCashWeight < ETF_WEIGHT_SUM_MIN ||
    equityPlusCashWeight > ETF_WEIGHT_SUM_MAX
  ) {
    return {
      ok: false,
      reasonCode: 'EQUITY_PLUS_CASH_OUT_OF_RANGE',
      detail: `주식+현금 비중 합(${(equityPlusCashWeight * 100).toFixed(2)}%)이 허용 범위 [99.5%, 100.5%]를 이탈했습니다.`,
    };
  }

  const totalWeight = equityPlusCashWeight + nonEquityWeight;
  if (
    !Number.isFinite(totalWeight) ||
    totalWeight < ETF_WEIGHT_SUM_MIN ||
    totalWeight > ETF_WEIGHT_SUM_MAX
  ) {
    return {
      ok: false,
      reasonCode: 'TOTAL_WEIGHT_OUT_OF_RANGE',
      detail: `전체 비중 합(${(totalWeight * 100).toFixed(2)}%)이 허용 범위 [99.5%, 100.5%]를 이탈했습니다.`,
    };
  }

  return {
    ok: true,
    constituentCount: entries.length,
    equityWeight,
    cashWeight,
    nonEquityWeight,
    equityPlusCashWeight,
    totalWeight,
  };
}

export type ClassifiedEtfPdfRow =
  | { readonly kind: 'equity'; readonly code: string; readonly name: string }
  | { readonly kind: 'cash'; readonly code: string; readonly name: string }
  | {
      readonly kind: 'non_equity';
      readonly code: string;
      readonly name: string;
      readonly isFundOfFunds: boolean;
      readonly isCashCodeNameConflict?: boolean;
      readonly reason: string;
    }
  | {
      readonly kind: 'derivative';
      readonly code: string;
      readonly name: string;
      readonly reason: string;
    };

export interface ClassifyEtfPdfRowContext {
  /** `market_instruments` 상 `kind === 'etf'`(`group === 'EF'`)로 등록된 ETF 종목코드 집합(재간접 ETF 탐지용). */
  readonly knownEtfCodes?: ReadonlySet<string>;
  /** `market_instruments` 상 `kind === 'stock'`으로 등록된 주식 종목코드 집합. */
  readonly knownStockCodes?: ReadonlySet<string>;
}

/**
 * 단일 ETF PDF 행을 `derivative` · `cash` · `equity` · `non_equity` 중 하나로 분류한다.
 * - 부분 문자열 현금 매칭을 원천 금지하고, `KRD010010001` 또는 NFKC·trim 완전 일치 원화 현금 명칭만 `cash`로 허용한다.
 * - `KR4*` 접두 또는 선물·옵션·스왑·인버스·레버리지·선물증거금 등 파생 키워드는 즉시 `derivative`로 분류한다.
 * - `외화예금`·`REPO`·`MMF`·`미수금`·`미지급금`·단독 `예금` 및 타 ETF(`knownEtfCodes`)는 `non_equity`로 분류한다.
 */
export function classifyEtfPdfRow(
  row: Pick<RawEtfPdfRow, 'rawCode' | 'name'>,
  context?: ClassifyEtfPdfRowContext,
): ClassifiedEtfPdfRow {
  const code = normalizePdfText(row.rawCode);
  const name = normalizePdfText(row.name);

  if (/^KR4/i.test(code)) {
    return {
      kind: 'derivative',
      code,
      name,
      reason: 'KR4 파생상품 ISIN 접두 감지',
    };
  }

  if (DERIVATIVE_NAME_PATTERN.test(name)) {
    return {
      kind: 'derivative',
      code,
      name,
      reason: '파생상품 키워드 감지',
    };
  }

  if (code === KSD_KRW_CASH_CODE) {
    if (ALLOWED_KSD_KRW_CASH_CODE_NAMES.has(name)) {
      return {
        kind: 'cash',
        code: KSD_KRW_CASH_CODE,
        name: name || '원화예금',
      };
    }
    return {
      kind: 'non_equity',
      code,
      name,
      isFundOfFunds: false,
      isCashCodeNameConflict: true,
      reason: 'KRD010010001 현금 코드와 비현금 명칭 모순',
    };
  }

  if (EXPLICIT_NON_CASH_NON_EQUITY_NAME_PATTERN.test(name)) {
    return {
      kind: 'non_equity',
      code,
      name,
      isFundOfFunds: false,
      reason: '비원화현금·머니마켓·미수미지급 항목',
    };
  }

  if (ALLOWED_EXACT_KRW_CASH_NAMES.has(name) || name === '설정현금') {
    const collidesWithListedSecurity =
      Boolean(context?.knownEtfCodes?.has(code)) ||
      Boolean(context?.knownStockCodes?.has(code)) ||
      (DOMESTIC_EQUITY_CODE_REGEX.test(code) && code !== '000000');
    if (!collidesWithListedSecurity && ALLOWED_EXACT_KRW_CASH_NAMES.has(name)) {
      return {
        kind: 'cash',
        code: KSD_KRW_CASH_CODE,
        name,
      };
    }
    if (collidesWithListedSecurity) {
      return {
        kind: 'non_equity',
        code,
        name,
        isFundOfFunds: Boolean(code && context?.knownEtfCodes?.has(code)),
        isCashCodeNameConflict: true,
        reason: '현금 명칭과 상장 증권 코드 모순',
      };
    }
  }

  if (code && context?.knownEtfCodes?.has(code)) {
    return {
      kind: 'non_equity',
      code,
      name,
      isFundOfFunds: true,
      reason: '타 ETF 편입(재간접 ETF)',
    };
  }

  if (code === '000000') {
    return {
      kind: 'non_equity',
      code,
      name,
      isFundOfFunds: false,
      reason: '더미 코드(000000) 주식 배제',
    };
  }

  // m2 점검(#424): 마스터(`knownStockCodes`) 적재 시 등록 국내 주식(`kind === 'stock'`)만 `equity`로 승인하여
  // 해외 6자리 코드·미등록 비주식 코드와의 충돌을 원천 차단하며, 미적재 폴백에서도 KRX 비주식 대역(5~8)을 배제한다.
  const isExplicitKnownStock = Boolean(context?.knownStockCodes?.has(code));
  if (KRX_NON_EQUITY_BAND_CODE_REGEX.test(code) && !isExplicitKnownStock) {
    return {
      kind: 'non_equity',
      code,
      name,
      isFundOfFunds: false,
      reason: 'KRX 비주식 대역(5~8 · ELW/ETN/채권/해외 6자리 코드) 배제',
    };
  }

  if (context?.knownStockCodes && context.knownStockCodes.size > 0) {
    if (DOMESTIC_EQUITY_CODE_REGEX.test(code) && isExplicitKnownStock) {
      return {
        kind: 'equity',
        code,
        name: name || code,
      };
    }
    return {
      kind: 'non_equity',
      code,
      name,
      isFundOfFunds: false,
      reason: '종목 마스터 미등록 6자리 비주식 코드',
    };
  }

  if (DOMESTIC_EQUITY_CODE_REGEX.test(code)) {
    return {
      kind: 'equity',
      code,
      name: name || code,
    };
  }

  return {
    kind: 'non_equity',
    code,
    name,
    isFundOfFunds: false,
    reason: '비주식·미식별 코드',
  };
}

export type EtfPdfRejectReasonCode =
  | EtfBasketInvariantFailureCode
  | 'INVALID_AS_OF_DATE'
  | 'FUTURE_AS_OF_DATE'
  | 'NON_FINITE_NUMERIC_FIELD'
  | 'NEGATIVE_EVAL_AMOUNT'
  | 'NEGATIVE_SHARES'
  | 'NEGATIVE_REPORTED_RATIO'
  | 'UNVALUED_SHARES_ROW'
  | 'MIXED_WEIGHT_BASIS'
  | 'MISSING_WEIGHT_BASIS'
  | 'PARTIAL_REPORTED_RATIO'
  | 'DERIVATIVE_ROW_DETECTED'
  | 'CASH_CODE_NAME_CONFLICT'
  | 'FUND_OF_FUNDS_CONSTITUENT'
  | 'NON_EQUITY_NONZERO_SHARES'
  | 'NON_POSITIVE_TOTAL_EVAL_AMOUNT'
  | 'REPORTED_RATIO_SUM_OUT_OF_RANGE'
  | 'RATIO_EVAL_DIVERGENCE'
  | 'ZERO_WEIGHT_POSITIVE_SHARES'
  | 'ZERO_WEIGHT_UNKNOWN_SHARES';

export interface ValidateEtfPdfRowsInput {
  readonly asOfDate: string;
  readonly refDay?: string;
  readonly rows: readonly RawEtfPdfRow[];
  readonly knownEtfCodes?: ReadonlySet<string>;
  readonly knownStockCodes?: ReadonlySet<string>;
}

export type ValidatedEtfPdfSnapshot =
  | {
      readonly status: 'verified';
      readonly asOfDate: string;
      readonly basis: 'eval_amount' | 'reported_ratio';
      readonly constituents: readonly VerifiedEtfConstituent[];
      readonly constituentCount: number;
      readonly excludedZeroRowCount: number;
      readonly equityWeight: number;
      readonly cashWeight: number;
      readonly nonEquityWeight: number;
      readonly totalEvalAmount: number | null;
      readonly reportedRatioSum: number | null;
    }
  | {
      readonly status: 'rejected';
      readonly asOfDate: string | null;
      readonly rejectReasonCode: EtfPdfRejectReasonCode;
      readonly rejectDetail: string;
      readonly excludedZeroRowCount: number;
      readonly equityWeight: number;
      readonly cashWeight: number;
      readonly nonEquityWeight: number;
      readonly totalEvalAmount: number | null;
      readonly reportedRatioSum: number | null;
    };

/**
 * 파싱된 원시 ETF 구성 행 배열을 정규화하고 9대 가드 불변식(파생·재간접·현금·`evalA`·합계 범위)을 검증한다.
 * - `equity` 비중은 합계 `1`로 재정규화하지 않고 원값 그대로 보존한다.
 * - `status: 'verified'` 반환 직전 반드시 `verifyEtfBasketInvariants`를 통과해야 한다.
 */
export function validateAndNormalizeEtfPdfRows(
  input: ValidateEtfPdfRowsInput,
): ValidatedEtfPdfSnapshot {
  const normalizedAsOf = normalizeEtfAsOfDate(input.asOfDate);
  const reject = (
    rejectReasonCode: EtfPdfRejectReasonCode,
    rejectDetail: string,
    partial?: {
      excludedZeroRowCount?: number;
      equityWeight?: number;
      cashWeight?: number;
      nonEquityWeight?: number;
      totalEvalAmount?: number | null;
      reportedRatioSum?: number | null;
    },
  ): ValidatedEtfPdfSnapshot => ({
    status: 'rejected',
    asOfDate: normalizedAsOf,
    rejectReasonCode,
    rejectDetail,
    excludedZeroRowCount: partial?.excludedZeroRowCount ?? 0,
    equityWeight: partial?.equityWeight ?? 0,
    cashWeight: partial?.cashWeight ?? 0,
    nonEquityWeight: partial?.nonEquityWeight ?? 0,
    totalEvalAmount: partial?.totalEvalAmount ?? null,
    reportedRatioSum: partial?.reportedRatioSum ?? null,
  });

  if (!normalizedAsOf) {
    return reject('INVALID_AS_OF_DATE', '기준일(as_of_date) 형식이 올바르지 않습니다.');
  }

  if (input.refDay !== undefined) {
    const normalizedRefDay = normalizeEtfAsOfDate(input.refDay);
    if (!normalizedRefDay || normalizedAsOf > normalizedRefDay) {
      return reject(
        'FUTURE_AS_OF_DATE',
        `공시 기준일(${normalizedAsOf})이 조회 기준일(${input.refDay})보다 미래입니다.`,
      );
    }
  }

  if (!Array.isArray(input.rows) || input.rows.length === 0) {
    return reject('EMPTY_CONSTITUENTS', '구성종목 행이 비어 있습니다.');
  }

  let hasAnyEval = false;
  let hasAllEval = true;
  let hasAnyRatio = false;
  let hasAllRatio = true;

  for (const row of input.rows) {
    if (
      (row.evalAmount !== null &&
        (typeof row.evalAmount !== 'number' || !Number.isFinite(row.evalAmount))) ||
      (row.shares !== null && (typeof row.shares !== 'number' || !Number.isFinite(row.shares))) ||
      (row.reportedRatio !== null &&
        (typeof row.reportedRatio !== 'number' || !Number.isFinite(row.reportedRatio)))
    ) {
      return reject('NON_FINITE_NUMERIC_FIELD', 'NaN 또는 Infinity 수치 필드가 감지되었습니다.');
    }
    if (row.evalAmount !== null && row.evalAmount < 0) {
      return reject('NEGATIVE_EVAL_AMOUNT', '음수 평가금액(evalA < 0) 행이 감지되었습니다.');
    }
    if (row.shares !== null && row.shares < 0) {
      return reject('NEGATIVE_SHARES', '음수 수량(shares < 0) 행이 감지되었습니다.');
    }
    if (row.reportedRatio !== null && row.reportedRatio < 0) {
      return reject('NEGATIVE_REPORTED_RATIO', '음수 공시비중(reported_ratio < 0) 행이 감지되었습니다.');
    }

    if (row.evalAmount !== null) hasAnyEval = true;
    else hasAllEval = false;

    if (row.reportedRatio !== null) hasAnyRatio = true;
    else hasAllRatio = false;
  }

  // 먼저 모든 행을 분류해 파생·재간접·비주식 수량 보유·중복 코드를 비중과 무관하게 즉시 차단한다.
  const classifiedRows: Array<{
    raw: RawEtfPdfRow;
    classified: ClassifiedEtfPdfRow;
  }> = [];
  const seenEquityCodes = new Set<string>();

  for (const raw of input.rows) {
    const classified = classifyEtfPdfRow(raw, {
      knownEtfCodes: input.knownEtfCodes,
      knownStockCodes: input.knownStockCodes,
    });
    if (classified.kind === 'derivative') {
      return reject('DERIVATIVE_ROW_DETECTED', `파생상품 행 감지(${classified.reason})`);
    }
    if (classified.kind === 'non_equity' && classified.isCashCodeNameConflict) {
      return reject('CASH_CODE_NAME_CONFLICT', `현금 코드·명칭 모순 감지(${classified.reason})`);
    }
    if (classified.kind === 'non_equity' && classified.isFundOfFunds) {
      return reject(
        'FUND_OF_FUNDS_CONSTITUENT',
        `재간접 ETF 구성종목(${classified.code})이 감지되었습니다.`,
      );
    }
    if (classified.kind === 'non_equity' && raw.shares !== null && raw.shares !== 0) {
      return reject(
        'NON_EQUITY_NONZERO_SHARES',
        '현금·유효 국내주식 외 행에서 0이 아닌 수량(shares !== 0)이 감지되었습니다.',
      );
    }
    if (classified.kind === 'equity') {
      if (seenEquityCodes.has(classified.code)) {
        return reject(
          'DUPLICATE_CONSTITUENT_CODE',
          `중복 국내주식 구성종목 코드(${classified.code})가 감지되었습니다.`,
        );
      }
      seenEquityCodes.add(classified.code);
    }
    classifiedRows.push({ raw, classified });
  }

  if (hasAnyEval && !hasAllEval) {
    const hasUnvaluedPositiveShares = input.rows.some(
      (r) => r.evalAmount === null && r.shares !== null && r.shares > 0,
    );
    if (hasUnvaluedPositiveShares) {
      return reject('UNVALUED_SHARES_ROW', '평가금액(evalA) 없는 양수 수량(shares > 0) 행이 감지되었습니다.');
    }
    return reject('MIXED_WEIGHT_BASIS', '일부 행에만 평가금액(evalA)이 존재하여 기준 혼용을 거부합니다.');
  }

  // #463 M-3 명세 정합: evalA 전무(!hasAllEval) + 일부 행만 reportedRatio 존재 시 UNVALUED_SHARES_ROW/MISSING_WEIGHT_BASIS보다
  // PARTIAL_REPORTED_RATIO를 우선 반환한다(세 사유 모두 CONTENT_REJECTION_REASONS 내용 위반 등급으로 직전 스냅샷 무효화 동작 동일).
  if (!hasAllEval && hasAnyRatio && !hasAllRatio) {
    return reject('PARTIAL_REPORTED_RATIO', '일부 행에만 공시비중(reported_ratio)이 존재합니다.');
  }

  if (!hasAllEval && !hasAllRatio) {
    const hasUnvaluedPositiveShares = input.rows.some(
      (r) => r.evalAmount === null && r.shares !== null && r.shares > 0,
    );
    if (hasUnvaluedPositiveShares) {
      return reject('UNVALUED_SHARES_ROW', '평가금액(evalA) 및 비중 없는 양수 수량 행이 감지되었습니다.');
    }
    return reject('MISSING_WEIGHT_BASIS', '평가금액(evalA)과 공시비중(reported_ratio)이 모두 누락되었습니다.');
  }

  const basis: 'eval_amount' | 'reported_ratio' = hasAllEval ? 'eval_amount' : 'reported_ratio';
  const totalEvalAmount = hasAllEval
    ? input.rows.reduce((sum, r) => sum + (r.evalAmount ?? 0), 0)
    : null;

  if (basis === 'eval_amount' && (totalEvalAmount === null || !Number.isFinite(totalEvalAmount) || totalEvalAmount <= 0)) {
    const rawReportedRatioSum = hasAllRatio
      ? input.rows.reduce((sum, r) => sum + (r.reportedRatio ?? 0), 0)
      : null;
    return reject(
      'NON_POSITIVE_TOTAL_EVAL_AMOUNT',
      '평가금액 총합(sum(evalA))이 0 이하이거나 유한하지 않습니다.',
      { totalEvalAmount, reportedRatioSum: rawReportedRatioSum },
    );
  }

  // `basis === 'eval_amount'`이고 모든 행에 `evalA`가 존재하는 경우에 한해,
  // 일부 행의 `reportedRatio` 누락을 `evalA` 비중(`evalA / totalEvalAmount * 100`)으로 보완해 합계 검증에 반영한다.
  const reportedRatioSum = hasAllRatio
    ? input.rows.reduce((sum, r) => sum + (r.reportedRatio ?? 0), 0)
    : basis === 'eval_amount' && hasAllEval && hasAnyRatio
      ? input.rows.reduce(
          (sum, r) => sum + (r.reportedRatio ?? ((r.evalAmount ?? 0) / totalEvalAmount!) * 100),
          0,
        )
      : null;

  if (
    reportedRatioSum !== null &&
    (!Number.isFinite(reportedRatioSum) ||
      reportedRatioSum < ETF_REPORTED_RATIO_SUM_MIN ||
      reportedRatioSum > ETF_REPORTED_RATIO_SUM_MAX)
  ) {
    return reject(
      'REPORTED_RATIO_SUM_OUT_OF_RANGE',
      `공시비중 합계(${reportedRatioSum.toFixed(2)}%)가 허용 범위 [99.5, 100.5]를 이탈했습니다.`,
      { totalEvalAmount, reportedRatioSum },
    );
  }

  const constituents: VerifiedEtfConstituent[] = [];
  let excludedZeroRowCount = 0;
  let equityWeight = 0;
  let cashWeight = 0;
  let nonEquityWeight = 0;

  for (const { raw, classified } of classifiedRows) {
    const weight =
      basis === 'eval_amount'
        ? (raw.evalAmount ?? 0) / totalEvalAmount!
        : (raw.reportedRatio ?? 0) / 100;

    if (!Number.isFinite(weight) || weight < 0) {
      return reject('INVALID_CONSTITUENT_WEIGHT', '산출 비중이 음수이거나 유한하지 않습니다.', {
        excludedZeroRowCount,
        totalEvalAmount,
        reportedRatioSum,
      });
    }

    if (basis === 'eval_amount' && raw.reportedRatio !== null) {
      const ratioWeight = raw.reportedRatio / 100;
      if (Math.abs(weight - ratioWeight) > ETF_RATIO_EVAL_MAX_DIVERGENCE) {
        return reject(
          'RATIO_EVAL_DIVERGENCE',
          `평가금액 산출 비중(${(weight * 100).toFixed(2)}%)과 공시비중(${raw.reportedRatio.toFixed(2)}%) 괴리가 1%p를 초과했습니다.`,
          { excludedZeroRowCount, totalEvalAmount, reportedRatioSum },
        );
      }
    }

    if (classified.kind === 'equity') {
      if (weight === 0) {
        if (raw.shares === null) {
          return reject(
            'ZERO_WEIGHT_UNKNOWN_SHARES',
            `비중 0인 주식 행(${classified.code})의 수량(shares)이 미제공(null)되어 무음 제외 없이 거부합니다.`,
            { excludedZeroRowCount, totalEvalAmount, reportedRatioSum },
          );
        }
        if (raw.shares > 0) {
          return reject(
            'ZERO_WEIGHT_POSITIVE_SHARES',
            `비중 0이나 양수 수량(shares=${String(raw.shares)})을 가진 주식 행(${classified.code})이 감지되었습니다.`,
            { excludedZeroRowCount, totalEvalAmount, reportedRatioSum },
          );
        }
        excludedZeroRowCount += 1;
        continue;
      }
      if (weight > 1) {
        return reject(
          'INVALID_CONSTITUENT_WEIGHT',
          `개별 주식(${classified.code}) 비중이 1을 초과했습니다.`,
          { excludedZeroRowCount, totalEvalAmount, reportedRatioSum },
        );
      }
      constituents.push({
        code: classified.code,
        name: classified.name,
        weight,
        shares: raw.shares,
        evalAmount: raw.evalAmount,
        reportedRatio: raw.reportedRatio,
      });
      equityWeight += weight;
    } else if (classified.kind === 'cash') {
      cashWeight += weight;
    } else {
      // #424 라이브 4종 실측(2026-12-10)에서 비주식 0비중 shares=null 오탐 0건 확인 — 무음 누락 방지를 위해 Fail-Closed 유지.
      if (weight === 0 && raw.shares === null) {
        return reject(
          'ZERO_WEIGHT_UNKNOWN_SHARES',
          `비중 0인 비주식 행(${classified.code || classified.name})의 수량(shares)이 미제공(null)되어 무음 제외 없이 거부합니다.`,
          { excludedZeroRowCount, totalEvalAmount, reportedRatioSum },
        );
      }
      nonEquityWeight += weight;
    }
  }

  constituents.sort((a, b) => a.code.localeCompare(b.code));

  const invariantCheck = verifyEtfBasketInvariants({
    constituents,
    equityWeight,
    cashWeight,
    nonEquityWeight,
  });
  if (!invariantCheck.ok) {
    return reject(invariantCheck.reasonCode, invariantCheck.detail, {
      excludedZeroRowCount,
      equityWeight,
      cashWeight,
      nonEquityWeight,
      totalEvalAmount,
      reportedRatioSum,
    });
  }

  return {
    status: 'verified',
    asOfDate: normalizedAsOf,
    basis,
    constituents,
    constituentCount: constituents.length,
    excludedZeroRowCount,
    equityWeight: invariantCheck.equityWeight,
    cashWeight: invariantCheck.cashWeight,
    nonEquityWeight: invariantCheck.nonEquityWeight,
    totalEvalAmount,
    reportedRatioSum,
  };
}

export type EtfFreshnessFailureReason =
  | 'invalid_ref_day'
  | 'invalid_as_of_date'
  | 'invalid_fetched_at'
  | 'invalid_now'
  | 'calendar_stale'
  | 'future_as_of_date'
  | 'future_fetched_at'
  | 'trading_days_exceeded'
  | 'wall_clock_expired';

export interface EtfSnapshotFreshnessEvaluation {
  readonly fresh: boolean;
  readonly reason: EtfFreshnessFailureReason | null;
  readonly elapsedTradingDays: number | null;
  readonly ageMs: number | null;
}

/**
 * 저장된 ETF 구성종목 스냅샷의 신선도 TTL을 판정한다(`shared/krx-calendar.ts` 연계).
 * - `checkCalendarFreshness(refDay).fresh === false`(또는 `asOfDate` 연도 미검증) 시 즉시 만료(Fail-Closed).
 * - `asOfDate > refDay` 미래 기준일 즉시 만료(STEP 0 실측 3번 검증 반영).
 * - 경과 KRX 거래일 `<= 2` AND 벽시계 `nowMs - Date.parse(fetchedAt) <= 7d`.
 */
export function evaluateEtfSnapshotFreshness(
  snapshot: { readonly asOfDate: string; readonly fetchedAt: string },
  context: { readonly refDay: string; readonly nowMs: number },
): EtfSnapshotFreshnessEvaluation {
  if (typeof context.nowMs !== 'number' || !Number.isFinite(context.nowMs)) {
    return { fresh: false, reason: 'invalid_now', elapsedTradingDays: null, ageMs: null };
  }

  const refDayCompact = normalizeEtfAsOfDate(context.refDay);
  if (!refDayCompact) {
    return { fresh: false, reason: 'invalid_ref_day', elapsedTradingDays: null, ageMs: null };
  }

  const asOfCompact = normalizeEtfAsOfDate(snapshot.asOfDate);
  if (!asOfCompact) {
    return { fresh: false, reason: 'invalid_as_of_date', elapsedTradingDays: null, ageMs: null };
  }

  const fetchedAtMs = typeof snapshot.fetchedAt === 'string' ? Date.parse(snapshot.fetchedAt) : NaN;
  if (!Number.isFinite(fetchedAtMs)) {
    return { fresh: false, reason: 'invalid_fetched_at', elapsedTradingDays: null, ageMs: null };
  }

  if (
    !checkCalendarFreshness(refDayCompact).fresh ||
    !checkCalendarFreshness(asOfCompact).fresh
  ) {
    return {
      fresh: false,
      reason: 'calendar_stale',
      elapsedTradingDays: null,
      ageMs: context.nowMs - fetchedAtMs,
    };
  }

  const ageMs = context.nowMs - fetchedAtMs;
  if (asOfCompact > refDayCompact) {
    return {
      fresh: false,
      reason: 'future_as_of_date',
      elapsedTradingDays: null,
      ageMs,
    };
  }

  if (ageMs < -ETF_SNAPSHOT_CLOCK_SKEW_TOLERANCE_MS) {
    return {
      fresh: false,
      reason: 'future_fetched_at',
      elapsedTradingDays: null,
      ageMs,
    };
  }

  const elapsedTradingDays =
    asOfCompact === refDayCompact
      ? 0
      : krxTradingDates(addDays(asOfCompact, 1), refDayCompact).length;

  if (elapsedTradingDays > ETF_SNAPSHOT_MAX_TRADING_DAYS) {
    return {
      fresh: false,
      reason: 'trading_days_exceeded',
      elapsedTradingDays,
      ageMs,
    };
  }

  if (ageMs > ETF_SNAPSHOT_MAX_WALL_CLOCK_MS) {
    return {
      fresh: false,
      reason: 'wall_clock_expired',
      elapsedTradingDays,
      ageMs,
    };
  }

  return {
    fresh: true,
    reason: null,
    elapsedTradingDays,
    ageMs,
  };
}
