import { z } from 'zod';
import { addDays, marketDate } from './market-data.ts';

/**
 * FRED 읽기 전용 브리지가 허용하는 글로벌 거시·변동성·금리 화이트리스트 시리즈 ID.
 * 임의 URL이나 화이트리스트 외 시리즈 ID 주입은 원천 거부한다.
 */
export const ALLOWED_MACRO_SERIES = ['SP500', 'NASDAQCOM', 'VIXCLS', 'DGS10'] as const;

export type MacroSeriesId = (typeof ALLOWED_MACRO_SERIES)[number];

export const macroSeriesIdSchema = z.enum(ALLOWED_MACRO_SERIES);

/** 시리즈별 표시 명칭 및 장전 시차(Point-in-Time) 공표 특성 메타데이터. */
export const MACRO_SERIES_META: Readonly<
  Record<
    MacroSeriesId,
    {
      id: MacroSeriesId;
      name: string;
      unit: string;
      /** 연준 H.15 등 1영업일 사후 공표 래그 보정 필요 여부 (`DGS10` = `1`, 거래소 마감 확정 지수 = `0`). */
      extraPublicationLagBusinessDays: 0 | 1;
    }
  >
> = {
  SP500: {
    id: 'SP500',
    name: '미국 S&P 500 지수',
    unit: 'pt',
    extraPublicationLagBusinessDays: 0,
  },
  NASDAQCOM: {
    id: 'NASDAQCOM',
    name: '미국 나스닥 종합지수',
    unit: 'pt',
    extraPublicationLagBusinessDays: 0,
  },
  VIXCLS: {
    id: 'VIXCLS',
    name: 'CBOE VIX 변동성 지수',
    unit: 'pt',
    extraPublicationLagBusinessDays: 0,
  },
  DGS10: {
    id: 'DGS10',
    name: '미국 10년 국채 금리 (연준 H.15)',
    unit: '%',
    extraPublicationLagBusinessDays: 1,
  },
};

/** 허용 가능한 매크로 시리즈 조회 최소 기준일 (`1900-01-01`). */
export const MIN_MACRO_SERIES_FROM_YMD = '19000101';
/** 단일 조회 허용 최대 포괄 달력 일수 (`to - from <= 3,659`일 = 양 끝 포함 최대 `3,660`일). */
export const MAX_MACRO_SERIES_SPAN_DAYS = 3660;
const MAX_SPAN_DIFF_MS = (MAX_MACRO_SERIES_SPAN_DAYS - 1) * 86_400_000;

const toIsoDate = (ymd: string): string =>
  `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;

/** 단일 날짜-수치 관측 레코드 (`date`는 8자리 `'YYYYMMDD'`). */
export const macroObservationSchema = z
  .object({
    date: marketDate,
    value: z.number().finite(),
  })
  .strict();

export type MacroObservation = z.infer<typeof macroObservationSchema>;

/** 개별 시리즈 수집·캐시 조회 결과 (개별 장애 시 전체 500 대신 그레이스풀 반환). */
export const macroSeriesItemResultSchema = z
  .object({
    id: macroSeriesIdSchema,
    name: z.string().min(1),
    ok: z.boolean(),
    observations: z.array(macroObservationSchema),
    error: z.string().min(1).optional(),
    fetchedAt: z.iso.datetime(),
    cached: z.boolean().optional(),
  })
  .strict();

export type MacroSeriesItemResult = z.infer<typeof macroSeriesItemResultSchema>;

/** `GET /api/data/macro-series` 응답 전체 계약. */
export const macroSeriesResponseSchema = z
  .object({
    from: marketDate,
    to: marketDate,
    requestedAt: z.iso.datetime(),
    series: z.partialRecord(macroSeriesIdSchema, macroSeriesItemResultSchema),
  })
  .strict();

export type MacroSeriesResponse = z.infer<typeof macroSeriesResponseSchema>;

/** 정규화된 매크로 시리즈 조회 입력. */
export interface MacroSeriesQueryInput {
  from: string;
  to: string;
  series: MacroSeriesId[];
}

/** 쿼리 검증 위반 시 HTTP 400 응답으로 매핑하기 위한 전용 입력 검증 오류. */
export class MacroQueryValidationError extends Error {
  readonly status = 400 as const;
  readonly code = 'INVALID_MACRO_QUERY' as const;
  constructor(message: string) {
    super(message);
    this.name = 'MacroQueryValidationError';
  }
}

const parsedMacroQuerySchema = z
  .object({
    from: marketDate,
    to: marketDate,
    series: z.array(macroSeriesIdSchema).min(1).max(ALLOWED_MACRO_SERIES.length),
  })
  .strict()
  .refine(v => v.from <= v.to, '조회 시작일(from)은 종료일(to) 이전이거나 같아야 합니다.')
  .refine(
    v => Date.parse(toIsoDate(v.to)) - Date.parse(toIsoDate(v.from)) <= MAX_SPAN_DIFF_MS,
    `조회 기간은 최대 ${MAX_MACRO_SERIES_SPAN_DAYS}일입니다.`,
  );

/**
 * `URLSearchParams`로부터 `GET /api/data/macro-series` 쿼리를 엄격히 파싱·검증한다.
 * - 허용 키(`from`, `to`, 선택 `series`) 외의 임의 파라미터(`url`, `id`, `cosd` 등)는 즉시 거부한다.
 * - `from`, `to`는 실재 달력일(`YYYYMMDD`, 예: `20260230` 거부), `19000101 <= from <= to`, 최대 `3,660일`,
 *   `to <= 서버 서울 오늘 + 1일`을 모두 만족해야 한다.
 */
export function parseMacroSeriesSearchParams(
  searchParams: URLSearchParams,
  serverTodayYmd: string,
): MacroSeriesQueryInput {
  const allowedKeys = new Set(['from', 'to', 'series']);
  for (const key of searchParams.keys()) {
    if (!allowedKeys.has(key)) {
      throw new MacroQueryValidationError('허용되지 않은 조회 파라미터가 포함되어 있습니다.');
    }
  }

  const fromValues = searchParams.getAll('from');
  const toValues = searchParams.getAll('to');
  if (fromValues.length !== 1 || toValues.length !== 1) {
    throw new MacroQueryValidationError(
      '조회 시작일(from)과 종료일(to)을 YYYYMMDD 형식으로 정확히 1회씩 지정하세요.',
    );
  }

  const rawSeriesParams = searchParams.getAll('series');
  let requestedSeries: MacroSeriesId[];
  if (rawSeriesParams.length === 0) {
    requestedSeries = [...ALLOWED_MACRO_SERIES];
  } else {
    const tokens = rawSeriesParams.flatMap(raw => raw.split(',')).map(s => s.trim());
    if (tokens.length === 0 || tokens.some(t => t.length === 0)) {
      throw new MacroQueryValidationError('시리즈 ID 목록 형식이 올바르지 않습니다.');
    }
    const parsedIds: MacroSeriesId[] = [];
    const seen = new Set<MacroSeriesId>();
    for (const token of tokens) {
      const check = macroSeriesIdSchema.safeParse(token);
      if (!check.success) {
        throw new MacroQueryValidationError('화이트리스트에 없는 매크로 시리즈 ID입니다.');
      }
      if (!seen.has(check.data)) {
        seen.add(check.data);
        parsedIds.push(check.data);
      }
    }
    requestedSeries = parsedIds;
  }

  const checked = parsedMacroQuerySchema.safeParse({
    from: fromValues[0]?.trim() ?? '',
    to: toValues[0]?.trim() ?? '',
    series: requestedSeries,
  });
  if (!checked.success) {
    throw new MacroQueryValidationError(
      '조회 날짜 형식(YYYYMMDD), 실재 달력일 여부 또는 최대 허용 기간(3,660일)을 확인하세요.',
    );
  }
  if (
    checked.data.from < MIN_MACRO_SERIES_FROM_YMD ||
    checked.data.to < MIN_MACRO_SERIES_FROM_YMD
  ) {
    throw new MacroQueryValidationError(
      `조회 시작일(from)과 종료일(to)은 ${MIN_MACRO_SERIES_FROM_YMD} 이후여야 합니다.`,
    );
  }

  const todayCheck = marketDate.safeParse(serverTodayYmd);
  if (!todayCheck.success) {
    throw new MacroQueryValidationError('서버 기준 일자를 확인할 수 없습니다.');
  }
  const maxAllowedTo = addDays(todayCheck.data, 1);
  if (checked.data.to > maxAllowedTo) {
    throw new MacroQueryValidationError(
      '조회 종료일(to)은 서버 기준 오늘 + 1일을 초과할 수 없습니다.',
    );
  }

  return checked.data;
}
