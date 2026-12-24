import { z } from 'zod';
import type { DataStatus, KisQuote } from './model.ts';

export const masterCodeSchema = z.string().regex(/^[0-9A-Z]{6}$/);
export const MARKET_PAGE_SIZE = 8;
export const MARKET_REFRESH_MS = 15_000;
export const MARKET_STALE_MS = 30_000;
export const ORDERBOOK_REFRESH_MS = 3_000;
export const INTRADAY_REFRESH_MS = 15_000;
/** 공개 종목 마스터 노후 주의 경계(4일). 4일 초과 시 `/data`에서 주의 경고를 표시한다. */
export const MASTER_STALE_WARN_MS = 4 * 86_400_000;
/** 공개 종목 마스터 신선도 만료 경계(7일). `buildMorning()` 장전 후보 편입 차단선과 동일한 SSOT다. */
export const MASTER_FRESHNESS_TTL_MS = 7 * 86_400_000;

export type MasterFreshnessPhase = 'fresh' | 'warn' | 'expired' | 'unknown';

export interface MasterFreshnessEvaluation {
  phase: MasterFreshnessPhase;
  ageMs: number | null;
  ageDays: number | null;
}

/**
 * 공개 종목 마스터의 `lastSuccessAt` 기준 신선도 단계를 판정한다.
 * - `validNowMs`가 무효하거나 `lastSuccessAt`이 비어 있거나 파싱 불가·미래 역전(`ageMs < 0`)이면 `'unknown'`을 반환한다.
 * - `ageMs > MASTER_FRESHNESS_TTL_MS`(7일 초과): `'expired'` (`buildMorning()` 차단선과 일치).
 * - `ageMs > MASTER_STALE_WARN_MS`(4일 초과 ~ 7일 이하): `'warn'`.
 * - 그 외(`0 <= ageMs <= MASTER_STALE_WARN_MS`): `'fresh'`.
 */
export function evaluateMasterFreshness(
  lastSuccessAt: string | null | undefined,
  validNowMs: number | null | undefined,
): MasterFreshnessEvaluation {
  if (
    !lastSuccessAt
    || typeof validNowMs !== 'number'
    || !Number.isFinite(validNowMs)
    || validNowMs <= 0
  ) {
    return { phase: 'unknown', ageMs: null, ageDays: null };
  }
  const successMs = Date.parse(lastSuccessAt);
  if (!Number.isFinite(successMs)) {
    return { phase: 'unknown', ageMs: null, ageDays: null };
  }
  const ageMs = validNowMs - successMs;
  if (!Number.isFinite(ageMs) || ageMs < 0) {
    return { phase: 'unknown', ageMs: null, ageDays: null };
  }
  const ageDays = Math.floor(ageMs / 86_400_000);
  if (ageMs > MASTER_FRESHNESS_TTL_MS) {
    return { phase: 'expired', ageMs, ageDays };
  }
  if (ageMs > MASTER_STALE_WARN_MS) {
    return { phase: 'warn', ageMs, ageDays };
  }
  return { phase: 'fresh', ageMs, ageDays };
}

const isoDate = (value: string) => `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`;
export const marketDate = z.string().regex(/^\d{8}$/).refine(value => {
  const iso = isoDate(value);
  const time = Date.parse(iso);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === iso;
});
export function addDays(date: string, days: number) {
  const value = new Date(`${isoDate(date)}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10).replaceAll('-', '');
}
export const dailyInput = z.object({
  id: z.uuid(), code: z.string().regex(/^[0-9A-Z]{6}$/), from: marketDate, to: marketDate,
  adjustment: z.enum(['adjusted', 'raw']),
  calendar: z.object({ source: z.url().max(500).regex(/^https:\/\//), dates: z.array(marketDate).max(3660) }).strict().optional(),
}).strict().refine(v => v.from <= v.to && Date.parse(isoDate(v.to)) - Date.parse(isoDate(v.from)) <= 3659 * 86400000, '기간은 최대 3660일입니다.')
  .refine(v => !v.calendar || (new Set(v.calendar.dates).size === v.calendar.dates.length && v.calendar.dates.every(d => d >= v.from && d <= v.to)), '달력 거래일의 중복과 범위를 확인하세요.');
export type DailyInput = z.infer<typeof dailyInput>;
export interface DailyPrice { date: string; open: number; high: number; low: number; close: number; volume: number }
export interface StoredBar extends DailyPrice { code: string; adjustment: DailyInput['adjustment']; source: 'kis-rest'; collectedAt: string }
export const dailyCaptureWindowSchema = z.enum([
  'regular_post_close',
  'next_day_confirmed',
  'after_market_provisional',
]);
export type DailyCaptureWindow = z.infer<typeof dailyCaptureWindowSchema>;
export interface DailyRun extends DailyInput {
  triggerSource?: 'manual' | 'post_close_sync' | 'manual_sync';
  syncRunId?: string;
  captureWindow?: DailyCaptureWindow;
  source: 'kis-rest'; exchange: 'KRX'; endpoint: string; startedAt: string; captureDate: string;
  nextDate: string | null; coverageComplete: boolean; status: DataStatus;
  quality: { state: 'pending' | 'unverified' | 'passed' | 'failed'; missingDates: string[]; unexpectedDates: string[]; candidateMissingDates: string[]; duplicates: number; emptyWindows: { from: string; to: string }[] };
}
export type Exchange = 'KOSPI' | 'KOSDAQ';
export const masterUrl = (exchange: Exchange) => `https://new.real.download.dws.co.kr/common/master/${exchange.toLowerCase()}_code.mst.zip`;

/**
 * KIS 공개 업종코드 마스터(`idxcode.mst.zip`, 시장구분 `'0'`) 기준 KOSPI 공식 표준 업종코드 매핑 테이블.
 * 시장·규모·배당·변동성 지수 코드(`0001`~`0004`, `0163`~`0503`)는 제외하고 표준 업종코드 24종만 수록한다.
 */
export const KOSPI_STANDARD_SECTOR_BY_CODE: ReadonlyMap<string, string> = new Map<string, string>([
  ['0005', '음식료·담배'],
  ['0006', '섬유·의류'],
  ['0007', '종이·목재'],
  ['0008', '화학'],
  ['0009', '제약'],
  ['0010', '비금속'],
  ['0011', '금속'],
  ['0012', '기계·장비'],
  ['0013', '전기·전자'],
  ['0014', '의료·정밀기기'],
  ['0015', '운송장비·부품'],
  ['0016', '유통'],
  ['0017', '전기·가스'],
  ['0018', '건설'],
  ['0019', '운송·창고'],
  ['0020', '통신'],
  ['0021', '금융'],
  ['0024', '증권'],
  ['0025', '보험'],
  ['0026', '일반서비스'],
  ['0027', '제조'],
  ['0028', '부동산'],
  ['0029', 'IT 서비스'],
  ['0030', '오락·문화'],
]);

/**
 * KIS 공개 업종코드 마스터(`idxcode.mst.zip`, 시장구분 `'1'`) 기준 KOSDAQ 공식 표준 업종코드 매핑 테이블.
 * 시장·규모·소속부·거버넌스 지수 코드(`1001`~`1004`, `1042`~`1331`)는 제외하고 표준 업종코드 22종만 수록한다.
 */
export const KOSDAQ_STANDARD_SECTOR_BY_CODE: ReadonlyMap<string, string> = new Map<string, string>([
  ['1006', '일반서비스'],
  ['1009', '제조'],
  ['1010', '건설'],
  ['1011', '유통'],
  ['1013', '운송·창고'],
  ['1014', '금융'],
  ['1015', '오락·문화'],
  ['1019', '음식료·담배'],
  ['1020', '섬유·의류'],
  ['1021', '종이·목재'],
  ['1022', '출판·매체복제'],
  ['1023', '화학'],
  ['1024', '제약'],
  ['1025', '비금속'],
  ['1026', '금속'],
  ['1027', '기계·장비'],
  ['1028', '전기·전자'],
  ['1029', '의료·정밀기기'],
  ['1030', '운송장비·부품'],
  ['1031', '기타제조'],
  ['1032', '통신'],
  ['1033', 'IT 서비스'],
]);

/**
 * 종목 마스터 꼬리 레코드의 4자리 표준 업종코드(`bstp_medm_div_code` · `bstp_larg_div_code`)를
 * 공식 업종명으로 변환한다. `'0000'`(미분류) 또는 미등록 코드는 `undefined`를 반환한다.
 */
export function resolveMasterStandardSector(exchange: Exchange, rawCode: string): string | undefined {
  if (!/^\d{4}$/.test(rawCode) || rawCode === '0000') return undefined;
  return exchange === 'KOSPI'
    ? KOSPI_STANDARD_SECTOR_BY_CODE.get(rawCode)
    : KOSDAQ_STANDARD_SECTOR_BY_CODE.get(rawCode);
}

export function masterSourceLabel(state?: MasterState) {
  if (!state?.lastSuccessAt) return '목록 출처 미확인';
  if (state.source === masterUrl(state.exchange) && /^[a-f0-9]{64}$/.test(state.sha256 ?? '')) return 'KIS 공개 종목 마스터';
  if (['synthetic', 'fixture', 'https://example.test/master', 'https://example.test/fixture'].includes(state.source)) return '합성 예시 목록';
  return '목록 출처 미확인';
}

export interface MasterInstrument { code: string; isin: string; name: string; exchange: Exchange; kind: 'stock' | 'etf'; group: string; sector?: string; tradingHalted?: boolean; liquidation?: boolean }
export interface RemovedInstrument extends MasterInstrument { removedAt: string }
export interface MasterSnapshot { exchange: Exchange; source: string; sha256: string; collectedAt: string; rows: MasterInstrument[] }
export interface MasterState { exchange: Exchange; source: string; phase: 'loading' | 'ready' | 'error'; observedAt: string; lastSuccessAt: string | null; error: string | null; sha256: string | null; count: number }
const masterInstrumentSchema = z.object({ code: masterCodeSchema, isin: z.string(), name: z.string().min(1), exchange: z.enum(['KOSPI', 'KOSDAQ']), kind: z.enum(['stock', 'etf']), group: z.string(), sector:z.string().optional(), tradingHalted: z.boolean().optional(), liquidation: z.boolean().optional() });
export const masterDataSchema = z.object({
  instruments: z.array(masterInstrumentSchema), removed: z.array(masterInstrumentSchema.extend({ removedAt: z.iso.datetime() })).default([]),
  sources: z.array(z.object({ exchange: z.enum(['KOSPI', 'KOSDAQ']), source: z.string(), phase: z.enum(['loading', 'ready', 'error']), observedAt: z.iso.datetime(), lastSuccessAt: z.iso.datetime().nullable(), error: z.string().nullable(), sha256: z.string().nullable(), count: z.number().int().nonnegative() })),
});
export type MasterDataSnapshot = z.infer<typeof masterDataSchema>;
export const marketQuoteInput = z.object({ code: masterCodeSchema }).strict();
export const marketQuoteSchema = z.object({ code: masterCodeSchema, price: z.number().positive(), change: z.number(), upper: z.number().nonnegative(), lower: z.number().nonnegative(), tickSize: z.number().nonnegative(), stopped: z.boolean(), receivedAt: z.iso.datetime(), volume: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(), sector: z.string().optional(), liquidation: z.boolean().optional() }) satisfies z.ZodType<KisQuote>;

/**
 * 일봉 자동 동기화 코어 28종목 유니버스(12업종 22대형주 + KODEX/TIGER 패시브 ETF 6종, 중복 없음).
 * `shared/fixtures.ts`를 변경하지 않고 감시·신호북 기본 풀을 확장한다.
 */
export const DEFAULT_SYNC_UNIVERSE_CODES = Object.freeze([
  // 패시브 ETF 6종
  '069500',
  '229200',
  '102110',
  '091160',
  '091170',
  '143860',
  // 전기·전자 3종
  '005930',
  '000660',
  '373220',
  // 운송장비·부품 4종
  '005380',
  '000270',
  '012450',
  '329180',
  // 금융·증권·보험 4종
  '105560',
  '055550',
  '006800',
  '000810',
  // 제약 2종
  '207940',
  '068270',
  // IT 서비스·통신 3종
  '035420',
  '035720',
  '017670',
  // 기계·장비 1종
  '034020',
  // 화학·금속 2종
  '051910',
  '005490',
  // 유통·음식료·전기·가스 3종
  '028260',
  '003230',
  '015760',
] as const);

/**
 * 코어 28종목(`DEFAULT_SYNC_UNIVERSE_CODES`)의 표준 한글 종목명 폴백 매핑.
 * KRX 마스터 미수집 초기·격리 환경에서도 `/strategies` 드롭다운과 전략 카드에서 종목명을 즉시 표시한다.
 */
export const DEFAULT_SYNC_UNIVERSE_NAMES: Readonly<
  Record<(typeof DEFAULT_SYNC_UNIVERSE_CODES)[number], string>
> = Object.freeze({
  '069500': 'KODEX 200',
  '229200': 'KODEX 코스닥150',
  '102110': 'TIGER 200',
  '091160': 'KODEX 반도체',
  '091170': 'KODEX 은행',
  '143860': 'TIGER 헬스케어',
  '005930': '삼성전자',
  '000660': 'SK하이닉스',
  '373220': 'LG에너지솔루션',
  '005380': '현대차',
  '000270': '기아',
  '012450': '한화에어로스페이스',
  '329180': 'HD현대중공업',
  '105560': 'KB금융',
  '055550': '신한지주',
  '006800': '미래에셋증권',
  '000810': '삼성화재',
  '207940': '삼성바이오로직스',
  '068270': '셀트리온',
  '035420': 'NAVER',
  '035720': '카카오',
  '017670': 'SK텔레콤',
  '034020': '두산에너빌리티',
  '051910': 'LG화학',
  '005490': 'POSCO홀딩스',
  '028260': '삼성물산',
  '003230': '삼양식품',
  '015760': '한국전력',
});

export const DEFAULT_SYNC_SYMBOL_LIMIT = 35;
export const MAX_SYNC_SYMBOL_LIMIT = 50;
export const scopeNotice = '우선 범위 수집 기준(범위 밖 미검증)';
export const syncInput = z.object({
  trigger:z.enum(['post_close','manual']).default('post_close'), targetDate:marketDate.optional(),
  limit:z.int().min(1).max(MAX_SYNC_SYMBOL_LIMIT).default(DEFAULT_SYNC_SYMBOL_LIMIT), includeMaster:z.boolean().default(true),
}).strict();
export type SyncRun = {
  runId:string; trigger:'manual'|'post_close'; targetDate:string; sourceLabel:string;
  status:'running'|'succeeded'|'partial'|'skipped'|'failed'|'interrupted'; reasonCode:string|null;
  calendarSource:string; calendarVerified:boolean; scopeLimit:number; totalSymbols:number; succeededSymbols:number;
  failedSymbols:number; masterRefreshed:boolean; startedAt:string; finishedAt:string|null;
  summary:{scopeNotice:string; tier1:number; tier2:number; tier1Truncated:boolean; omitted:string[]; halted:string[]; mismatch:string[]; failures:{code:string;reason:string}[]; message?:string};
};
