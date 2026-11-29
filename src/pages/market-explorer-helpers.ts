import {
  won,
  type ConnectionState,
  type DataStatus,
  type KisQuote,
  type Market,
  type State,
  type Strategy,
} from '../../shared/model.ts';
import {
  MARKET_STALE_MS,
  masterSourceLabel,
  type Exchange,
  type MasterDataSnapshot,
  type MasterInstrument,
  type MasterState,
  type RemovedInstrument,
} from '../../shared/market-data.ts';
import { isPortfolioRule, portfolioCodes } from '../../shared/portfolio-rules.ts';

/** 한국 표준시(UTC+9) 밀리초 오프셋. */
export const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** 마스터 24시간 경과 기준 밀리초. */
export const MASTER_STALE_MS = 86_400_000;

/** 4자리 연도(`9999-12-31 23:59:59.999 KST`) 상한을 보장하는 `serverNow` 최대 epoch ms. */
export const MAX_VALID_SERVER_NOW_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999) - KST_OFFSET_MS;

/** KST 날짜·시각 표준 포맷터 (`YYYY-MM-DD HH:mm:ss`). */
const KST_DATETIME_FMT = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Seoul',
  dateStyle: 'short',
  timeStyle: 'medium',
  hourCycle: 'h23',
});

/** 데이터 조회 단계 한국어 라벨. */
export const DATA_PHASE_LABELS: Record<DataStatus['phase'], string> = {
  disconnected: '미연결',
  loading: '로딩',
  ready: '정상',
  stale: '오래됨',
  partial: '부분실패',
  error: '오류',
};

/** 마스터 수집 단계 한국어 라벨. */
export const MASTER_PHASE_LABELS: Record<MasterState['phase'], string> = {
  loading: '수집 중 · 이전 목록',
  ready: '수집 완료',
  error: '갱신 실패',
};

/** 증권그룹 코드 한국어 라벨. */
export const SECURITY_GROUP_LABELS: Record<string, string> = {
  ST: '주권',
  EF: 'ETF',
  RT: '리츠',
  FS: '외국주권',
  DR: '예탁증권',
  IF: '투융자',
  MF: '투자회사',
};

/** 섹터 분포 바 색상 팔레트. */
export const MARKET_SECTOR_COLORS = [
  '#087d72',
  '#2f62ad',
  '#b6802e',
  '#765aa6',
  '#397b91',
  '#b23b44',
  '#56836b',
  '#6c7e8c',
] as const;

/** 로컬 진단 백업에서 설계상 제외되는 민감·자유 텍스트 분류 목록. */
export const DIAGNOSTIC_EXCLUDED_CATEGORIES = [
  'secrets',
  'tokens',
  'accountNumbers',
  'brokerId',
  'requestId',
  'freeTextErrors',
  'rawSearchQueries',
] as const;

/** 시장 탐색 테이블 행 타입. */
export type MarketRow =
  | MasterInstrument
  | RemovedInstrument
  | (Partial<MasterInstrument> & { code: string; name: string; unverified: true });

/** 종목별 KIS REST 시세 조회 상태. */
export type QuoteState = { quote?: KisQuote; error?: string };

/**
 * `useWorkbench().serverNow`에 대해 유한 양수 범위 및 4자리 KST 연도 상한 가드를 적용한다.
 * (`serverNow`의 단조 증가는 `App.tsx`가 보장하며, 본 함수는 무효값·음수·NaN·Infinity·상한 초과를 차단한다.)
 */
export function getValidServerNow(serverNow: unknown): number | null {
  return (
    typeof serverNow === 'number'
    && Number.isFinite(serverNow)
    && serverNow > 0
    && serverNow <= MAX_VALID_SERVER_NOW_MS
  )
    ? serverNow
    : null;
}

/** ISO 시각 문자열을 안전하게 파싱해 ECMA+KST 범위 내 epoch ms 또는 null을 반환한다. */
export function parseIsoMs(value: string | null | undefined): number | null {
  if (!value || typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && Math.abs(ms + KST_OFFSET_MS) <= 8.64e15 ? ms : null;
}

/** 유효한 `serverNow`를 `YYYY-MM-DD HH:mm:ss KST`로, 무효 시 `'기준 시각 미확인'`으로 변환한다. */
export function formatServerNowKst(serverNow: unknown): string {
  const safeNow = getValidServerNow(serverNow);
  if (safeNow === null) return '기준 시각 미확인';
  return `${KST_DATETIME_FMT.format(new Date(safeNow))} KST`;
}

/** 유효한 `serverNow`를 백업 파일명용 KST `YYYYMMDD-HHmmss`로, 무효 시 `'undated'`로 변환한다. */
export function formatServerFileStamp(serverNow: unknown): string {
  const safeNow = getValidServerNow(serverNow);
  if (safeNow === null) return 'undated';
  const iso = new Date(safeNow + KST_OFFSET_MS).toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

/** ISO 시각 문자열을 `YYYY-MM-DD HH:mm:ss KST`로 변환한다. */
export function formatIsoKst(value: string | null | undefined, fallback = '미확인'): string {
  const ms = parseIsoMs(value);
  if (ms === null) return fallback;
  return `${KST_DATETIME_FMT.format(new Date(ms))} KST`;
}

/** 밀리초 경과 시간을 한국어 시·분·초로 포맷한다. 음수·비유한·null은 `'신선도 미확인'` 반환. */
export function formatDurationKorean(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '신선도 미확인';
  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return hours > 0 ? `${days}일 ${hours}시간` : `${days}일`;
  if (hours > 0) return minutes > 0 ? `${hours}시간 ${minutes}분` : `${hours}시간`;
  if (minutes > 0) return seconds > 0 ? `${minutes}분 ${seconds}초` : `${minutes}분`;
  return `${seconds}초`;
}

/**
 * 극소 음수(`-0.001`, `-0.004`, `-0`)가 `toFixed(2)` 표시 시 `-0.00%`로 렌더링되지 않도록
 * 양수 `0`으로 정규화한다. 비유한 입력은 `0`을 반환한다.
 */
export function normalizeSignedZero(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Number(value.toFixed(2)) === 0 ? 0 : value;
}

/** 백분율을 `-0.00%` 없이 부호·톤과 함께 포맷한다. */
export function formatSignedPct(
  value: number | null | undefined,
  fallback = '계산 불가',
): { text: string; tone: '' | 'up' | 'down' } {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return { text: fallback, tone: '' };
  }
  const normalized = normalizeSignedZero(value);
  if (normalized > 0) return { text: `+${normalized.toFixed(2)}%`, tone: 'up' };
  if (normalized < 0) return { text: `${normalized.toFixed(2)}%`, tone: 'down' };
  return { text: '0.00%', tone: '' };
}

/** 행의 시장 분류(`KOSPI` / `KOSDAQ` / `ETF` / `'미확인'`)를 반환한다. */
export function rowCategory(row: MarketRow): Market | '미확인' {
  return row.kind === 'etf' ? 'ETF' : row.exchange ?? '미확인';
}

/** 마스터 미확인(저장 코드 폴백) 행 여부. */
export function isUnverifiedRow(row: MarketRow): boolean {
  return 'unverified' in row;
}

/** 마스터 제외(이전 종목) 행 여부. */
export function isRemovedRow(row: MarketRow): row is RemovedInstrument {
  return 'removedAt' in row;
}

/** 숫자 6자리 종목코드(주문·트레이딩 지원 대상) 여부. */
export function isNumericSixCode(code: string): boolean {
  return /^\d{6}$/.test(code);
}

/** 증권그룹 코드를 한글 라벨과 함께 포맷한다(예: `ST · 주권`). */
export function formatSecurityGroup(group: string | undefined): string {
  if (!group) return '미확인';
  const label = SECURITY_GROUP_LABELS[group];
  return label ? `${group} · ${label}` : group;
}

/** 마스터 또는 KIS REST 시세 기준 거래정지 여부. */
export function isRowHalted(row: MarketRow, quote?: KisQuote): boolean {
  if (isRemovedRow(row) || isUnverifiedRow(row)) return false;
  return Boolean(quote?.stopped || row.tradingHalted);
}

/** 마스터 또는 KIS REST 시세 기준 정리매매 여부. */
export function isRowLiquidation(row: MarketRow, quote?: KisQuote): boolean {
  if (isRemovedRow(row) || isUnverifiedRow(row)) return false;
  return Boolean(quote?.liquidation || row.liquidation);
}

/** KIS 잔고 신선도 5단계 + 미연결·오프라인 판정 결과. */
export interface KisBalanceFreshness {
  available: boolean;
  isCurrent: boolean;
  hasBalance: boolean;
  freshness: 'current' | 'stale-previous' | 'none' | 'unknown';
  phase: DataStatus['phase'] | 'unknown';
  phaseLabel: string;
  lastSuccessAtKst: string;
  note: string;
}

/**
 * 로컬 가용성(`available`)과 KIS 연결 상태(`connection`)로부터
 * KIS 잔고 신선도(`ready`·`stale`·`loading`·`error`·`partial`·`disconnected` + 오프라인 `unknown`)를 판정한다.
 */
export function evaluateKisBalanceFreshness(
  available: boolean,
  connection: ConnectionState,
): KisBalanceFreshness {
  if (!available) {
    return {
      available: false,
      isCurrent: false,
      hasBalance: false,
      freshness: 'unknown',
      phase: 'unknown',
      phaseLabel: '미확인',
      lastSuccessAtKst: '미확인',
      note: '로컬 서버 오프라인 · 미확인',
    };
  }

  const phase = connection.status.phase;
  const phaseLabel = DATA_PHASE_LABELS[phase] ?? '미확인';
  const lastSuccessAtKst = formatIsoKst(connection.status.lastSuccessAt, '없음');
  const hasBalance = Boolean(connection.balance);
  const isCurrent = Boolean(
    connection.connected
    && phase === 'ready'
    && connection.status.complete
    && hasBalance,
  );

  if (isCurrent) {
    return {
      available: true,
      isCurrent: true,
      hasBalance: true,
      freshness: 'current',
      phase,
      phaseLabel,
      lastSuccessAtKst,
      note: '최신 전체 성공',
    };
  }

  if (hasBalance) {
    return {
      available: true,
      isCurrent: false,
      hasBalance: true,
      freshness: 'stale-previous',
      phase,
      phaseLabel,
      lastSuccessAtKst,
      note: `이전 전체 성공값 · 최신 아님 (${phaseLabel})`,
    };
  }

  return {
    available: true,
    isCurrent: false,
    hasBalance: false,
    freshness: 'none',
    phase,
    phaseLabel,
    lastSuccessAtKst,
    note: phase === 'disconnected' ? '잔고 조회 전' : `잔고 미확인 (${phaseLabel})`,
  };
}

/** 단일 종목 전략(`strategy.code`)과 다종목 자산배분 전략(`portfolioCodes`)의 종목별 연결 건수를 집계한다. */
export function collectStrategyCodeCounts(
  strategies: readonly Strategy[],
): Map<string, { total: number; active: number }> {
  const map = new Map<string, { total: number; active: number }>();

  for (const strategy of strategies) {
    const rawCodes = isPortfolioRule(strategy.rule)
      ? portfolioCodes(strategy.rule)
      : strategy.code
        ? [strategy.code]
        : [];
    const uniqueCodes = new Set(rawCodes);

    for (const code of uniqueCodes) {
      const current = map.get(code) ?? { total: 0, active: 0 };
      current.total += 1;
      if (strategy.active) current.active += 1;
      map.set(code, current);
    }
  }

  return map;
}

/** 시장 탐색 행·상세·HUD에서 참조하는 내 계좌·관심·전략 읽기 전용 맥락. */
export interface MarketAccountContext {
  available: boolean;
  watchlistSet: ReadonlySet<string>;
  demoPositions: ReadonlyMap<string, { qty: number; average: number }>;
  kisPositions: ReadonlyMap<string, { qty: number; average: number; price: number | null; sellable?: number }>;
  kisFreshness: KisBalanceFreshness;
  strategyCounts: ReadonlyMap<string, { total: number; active: number }>;
  demoHeldCodes: ReadonlySet<string>;
  kisHeldCodes: ReadonlySet<string>;
  kisCurrentHeldCodes: ReadonlySet<string>;
  kisStaleHeldCodes: ReadonlySet<string>;
  currentHeldCodes: ReadonlySet<string>;
  anyHeldCodes: ReadonlySet<string>;
  strategyLinkedCodes: ReadonlySet<string>;
}

/** 워크스페이스 상태에서 종목별 관심·보유(DEMO/KIS 최신·이전 분리)·전략 연결 맥락을 구성한다. */
export function buildAccountCodeContext(
  available: boolean,
  state: State,
  connection: ConnectionState,
  watchlist: readonly string[],
): MarketAccountContext {
  const kisFreshness = evaluateKisBalanceFreshness(available, connection);
  const watchlistSet = new Set(watchlist);

  if (!available) {
    return {
      available: false,
      watchlistSet,
      demoPositions: new Map(),
      kisPositions: new Map(),
      kisFreshness,
      strategyCounts: new Map(),
      demoHeldCodes: new Set(),
      kisHeldCodes: new Set(),
      kisCurrentHeldCodes: new Set(),
      kisStaleHeldCodes: new Set(),
      currentHeldCodes: new Set(),
      anyHeldCodes: new Set(),
      strategyLinkedCodes: new Set(),
    };
  }

  const demoPositions = new Map<string, { qty: number; average: number }>();
  const demoHeldCodes = new Set<string>();
  for (const pos of state.positions) {
    if (pos.qty > 0) {
      demoPositions.set(pos.code, { qty: pos.qty, average: pos.average });
      demoHeldCodes.add(pos.code);
    }
  }

  const kisPositions = new Map<string, { qty: number; average: number; price: number | null; sellable?: number }>();
  const kisHeldCodes = new Set<string>();
  for (const pos of connection.balance?.positions ?? []) {
    if (pos.qty > 0) {
      kisPositions.set(pos.code, {
        qty: pos.qty,
        average: pos.average,
        price: pos.price,
        sellable: pos.sellable,
      });
      kisHeldCodes.add(pos.code);
    }
  }

  const kisCurrentHeldCodes = kisFreshness.isCurrent ? new Set<string>(kisHeldCodes) : new Set<string>();
  const kisStaleHeldCodes = kisFreshness.freshness === 'stale-previous' ? new Set<string>(kisHeldCodes) : new Set<string>();
  const currentHeldCodes = new Set<string>([...demoHeldCodes, ...kisCurrentHeldCodes]);
  const anyHeldCodes = new Set<string>([...demoHeldCodes, ...kisHeldCodes]);
  const strategyCounts = collectStrategyCodeCounts(state.strategies);
  const strategyLinkedCodes = new Set<string>(strategyCounts.keys());

  return {
    available: true,
    watchlistSet,
    demoPositions,
    kisPositions,
    kisFreshness,
    strategyCounts,
    demoHeldCodes,
    kisHeldCodes,
    kisCurrentHeldCodes,
    kisStaleHeldCodes,
    currentHeldCodes,
    anyHeldCodes,
    strategyLinkedCodes,
  };
}

/** 고급 상태 필터 옵션. */
export type MarketStatusFilter =
  | 'all'
  | 'active'
  | 'halted'
  | 'liquidation'
  | 'removed'
  | 'watchlist'
  | 'held'
  | 'strategy'
  | 'numeric'
  | 'alphanumeric';

/** 정렬 기준 옵션. */
export type MarketSortBy =
  | 'default'
  | 'name-asc'
  | 'code-asc'
  | 'change-desc'
  | 'change-asc'
  | 'volume-desc'
  | 'context-first';

/** 고급 상태 필터 선택지. */
export const MARKET_STATUS_OPTIONS: readonly { value: MarketStatusFilter; label: string }[] = [
  { value: 'all', label: '모든 상태' },
  { value: 'active', label: '정상(활성)' },
  { value: 'halted', label: '거래정지' },
  { value: 'liquidation', label: '정리매매' },
  { value: 'removed', label: '마스터 제외' },
  { value: 'watchlist', label: '관심종목만' },
  { value: 'held', label: '보유종목(DEMO·KIS)' },
  { value: 'strategy', label: '전략 연결 종목' },
  { value: 'numeric', label: '숫자 6자리(주문 지원)' },
  { value: 'alphanumeric', label: '영문 포함 코드' },
];

/** 정렬 기준 선택지(시세 기준 3종은 현재 페이지 표시 순서에만 적용됨을 명시). */
export const MARKET_SORT_OPTIONS: readonly { value: MarketSortBy; label: string }[] = [
  { value: 'default', label: '기본 순서' },
  { value: 'name-asc', label: '종목명 순' },
  { value: 'code-asc', label: '종목코드 순' },
  { value: 'change-desc', label: '등락률 높은 순 (현재 페이지)' },
  { value: 'change-asc', label: '등락률 낮은 순 (현재 페이지)' },
  { value: 'volume-desc', label: '거래량 많은 순 (현재 페이지)' },
  { value: 'context-first', label: '관심·보유 우선' },
];

/** 시세 수신값 기반 현재 페이지 정렬 여부. */
export function isQuoteSortBy(sortBy: MarketSortBy): boolean {
  return sortBy === 'change-desc' || sortBy === 'change-asc' || sortBy === 'volume-desc';
}

/** 다차원 필터·정렬 입력 옵션. */
export interface MarketFilterOptions {
  market: string;
  query: string;
  statusFilter: MarketStatusFilter;
  groupFilter: string;
  sectorFilter: string;
  sortBy: MarketSortBy;
  includeExtendedSearch?: boolean;
}

/** 활성화된 고급 필터·정렬 항목 수를 계산한다. */
export function countActiveAdvancedControls(
  options: Pick<MarketFilterOptions, 'statusFilter' | 'groupFilter' | 'sectorFilter' | 'sortBy'>,
): number {
  let count = 0;
  if (options.statusFilter !== 'all') count += 1;
  if (options.groupFilter !== 'all') count += 1;
  if (options.sectorFilter !== 'all') count += 1;
  if (options.sortBy !== 'default') count += 1;
  return count;
}

/**
 * 다차원 필터(시장·검색·ISIN·KRX 섹터·상태·증권그룹)와 비-시세 기준 정렬을 원본 배열 무변이로 적용한다.
 * `quotes`에 의존하지 않으므로 시세 수신 도중 페이지 구성과 조회 대상(`codes`)이 흔들리지 않는다.
 * 시세 기반 정렬(`change-desc`/`change-asc`/`volume-desc`) 선택 시 전체 목록은 안정적인 기본 마스터 순서를 유지한다.
 */
export function filterAndSortMarketRows(
  rows: readonly MarketRow[],
  options: MarketFilterOptions,
  context: MarketAccountContext,
): MarketRow[] {
  const q = options.query.trim().toLocaleUpperCase('ko-KR');
  const includeExtended = options.includeExtendedSearch ?? true;

  const indexed: { row: MarketRow; index: number }[] = [];

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (options.market !== '전체' && rowCategory(row) !== options.market) continue;

    if (q) {
      const codeMatch = row.code.toLocaleUpperCase('ko-KR').includes(q);
      const nameMatch = row.name.toLocaleUpperCase('ko-KR').includes(q);
      const isinMatch = includeExtended && Boolean(row.isin?.toLocaleUpperCase('ko-KR').includes(q));
      const sectorMatch = includeExtended && Boolean(row.sector?.toLocaleUpperCase('ko-KR').includes(q));
      if (!codeMatch && !nameMatch && !isinMatch && !sectorMatch) continue;
    }

    if (options.statusFilter !== 'all') {
      let ok = false;
      if (options.statusFilter === 'active') {
        ok = !isRemovedRow(row) && !isUnverifiedRow(row) && !isRowHalted(row) && !isRowLiquidation(row);
      } else if (options.statusFilter === 'halted') {
        ok = isRowHalted(row);
      } else if (options.statusFilter === 'liquidation') {
        ok = isRowLiquidation(row);
      } else if (options.statusFilter === 'removed') {
        ok = isRemovedRow(row);
      } else if (options.statusFilter === 'watchlist') {
        ok = context.watchlistSet.has(row.code);
      } else if (options.statusFilter === 'held') {
        ok = context.available && context.anyHeldCodes.has(row.code);
      } else if (options.statusFilter === 'strategy') {
        ok = context.available && context.strategyLinkedCodes.has(row.code);
      } else if (options.statusFilter === 'numeric') {
        ok = !isUnverifiedRow(row) && isNumericSixCode(row.code);
      } else if (options.statusFilter === 'alphanumeric') {
        ok = !isUnverifiedRow(row) && !isNumericSixCode(row.code);
      }
      if (!ok) continue;
    }

    if (options.groupFilter !== 'all') {
      if (isUnverifiedRow(row) || row.group !== options.groupFilter) continue;
    }

    if (options.sectorFilter !== 'all') {
      if (isUnverifiedRow(row) || row.sector !== options.sectorFilter) continue;
    }

    indexed.push({ row, index });
  }

  if (options.sortBy === 'default' || isQuoteSortBy(options.sortBy)) {
    return indexed.map(item => item.row);
  }

  const contextScore = (code: string): number => {
    let score = 0;
    if (context.available && context.currentHeldCodes.has(code)) score += 4;
    else if (context.available && context.kisStaleHeldCodes.has(code)) score += 3;
    if (context.watchlistSet.has(code)) score += 2;
    if (context.available && context.strategyLinkedCodes.has(code)) score += 1;
    return score;
  };

  indexed.sort((a, b) => {
    if (options.sortBy === 'name-asc') {
      return a.row.name.localeCompare(b.row.name, 'ko-KR') || a.row.code.localeCompare(b.row.code);
    }
    if (options.sortBy === 'code-asc') {
      return a.row.code.localeCompare(b.row.code);
    }
    // context-first
    const diff = contextScore(b.row.code) - contextScore(a.row.code);
    return diff !== 0 ? diff : a.index - b.index;
  });

  return indexed.map(item => item.row);
}

/**
 * 현재 페이지 표시 행(`pageRows`, 최대 8종목)에만 시세 기반 정렬(`change-desc`/`change-asc`/`volume-desc`)을
 * 원본 배열 무변이로 적용한다. 수신된 유효 시세 행을 우선 배치하며 비-시세 정렬 시 원래 순서를 그대로 반환한다.
 */
export function sortPageRowsByQuote(
  pageRows: readonly MarketRow[],
  sortBy: MarketSortBy,
  quotes: Record<string, QuoteState>,
): MarketRow[] {
  if (!isQuoteSortBy(sortBy)) {
    return [...pageRows];
  }

  const indexed = pageRows.map((row, index) => ({ row, index }));
  indexed.sort((a, b) => {
    const qa = isRemovedRow(a.row) || isUnverifiedRow(a.row) ? undefined : quotes[a.row.code]?.quote;
    const qb = isRemovedRow(b.row) || isUnverifiedRow(b.row) ? undefined : quotes[b.row.code]?.quote;

    if (sortBy === 'volume-desc') {
      const va = qa?.volume !== undefined && Number.isFinite(qa.volume) ? qa.volume : null;
      const vb = qb?.volume !== undefined && Number.isFinite(qb.volume) ? qb.volume : null;
      if (va === null && vb === null) return a.index - b.index;
      if (va === null) return 1;
      if (vb === null) return -1;
      const diff = vb - va;
      return diff !== 0 ? diff : a.index - b.index;
    }

    const va = qa && Number.isFinite(qa.change) ? qa.change : null;
    const vb = qb && Number.isFinite(qb.change) ? qb.change : null;
    if (va === null && vb === null) return a.index - b.index;
    if (va === null) return 1;
    if (vb === null) return -1;
    const diff = sortBy === 'change-desc' ? vb - va : va - vb;
    return diff !== 0 ? diff : a.index - b.index;
  });

  return indexed.map(item => item.row);
}

/** 일일 가격 밴드(하한가~현재가~상한가) · 호가단위 · 추정 거래대금 계산 결과. */
export interface DailyPriceBand {
  valid: boolean;
  lower: number | null;
  upper: number | null;
  price: number | null;
  positionPct: number | null;
  positionLabel: string;
  distanceToUpperPct: { text: string; tone: '' | 'up' | 'down' };
  distanceToLowerPct: { text: string; tone: '' | 'up' | 'down' };
  tickSizeText: string;
  estimatedTurnover: number | null;
  estimatedTurnoverText: string;
  turnoverDisclaimer: string;
}

/** 추정 거래대금(원)을 가독성 있는 원·억원 표기로 변환한다. */
function formatEstimatedTurnover(amount: number): string {
  if (amount >= 100_000_000) {
    return `${won(amount)}원 (약 ${(amount / 100_000_000).toFixed(1)}억원)`;
  }
  return `${won(amount)}원`;
}

/**
 * 수신된 KIS REST 시세로부터 일일 상·하한가 가격 밴드 위치, 호가단위,
 * 현재가 기준 추정 거래대금(`price * volume`)을 NaN·`-0.00%` 없이 계산한다.
 */
export function computeDailyPriceBand(quote: KisQuote | undefined): DailyPriceBand {
  const turnoverDisclaimer = '현재가 × 누적거래량 추정치 · 실제 체결대금과 다름';

  if (!quote) {
    return {
      valid: false,
      lower: null,
      upper: null,
      price: null,
      positionPct: null,
      positionLabel: '시세 미수신 · 가격 밴드 미제공',
      distanceToUpperPct: { text: '미제공', tone: '' },
      distanceToLowerPct: { text: '미제공', tone: '' },
      tickSizeText: '미제공',
      estimatedTurnover: null,
      estimatedTurnoverText: '미제공',
      turnoverDisclaimer,
    };
  }

  const priceValid = Number.isFinite(quote.price) && quote.price > 0;
  const bandValid = (
    priceValid
    && Number.isFinite(quote.upper)
    && Number.isFinite(quote.lower)
    && quote.upper > 0
    && quote.lower > 0
    && quote.upper > quote.lower
  );

  let positionPct: number | null = null;
  let positionLabel = '가격 밴드 미제공';
  if (bandValid) {
    const rawPct = ((quote.price - quote.lower) / (quote.upper - quote.lower)) * 100;
    const clamped = Math.min(100, Math.max(0, rawPct));
    positionPct = Math.round(clamped * 10) / 10;
    if (quote.price >= quote.upper) {
      positionLabel = '상한가 도달 (100.0%)';
    } else if (quote.price <= quote.lower) {
      positionLabel = '하한가 도달 (0.0%)';
    } else {
      positionLabel = `일일 가격 밴드 ${positionPct.toFixed(1)}% 위치`;
    }
  }

  const distanceToUpperPct = bandValid
    ? formatSignedPct(((quote.upper - quote.price) / quote.price) * 100, '계산 불가')
    : { text: '미제공', tone: '' as const };
  const distanceToLowerPct = bandValid
    ? formatSignedPct(((quote.lower - quote.price) / quote.price) * 100, '계산 불가')
    : { text: '미제공', tone: '' as const };

  const tickSizeText = Number.isFinite(quote.tickSize) && quote.tickSize > 0
    ? `${won(quote.tickSize)}원`
    : '미제공';

  let estimatedTurnover: number | null = null;
  let estimatedTurnoverText = '미제공';
  if (quote.volume !== undefined) {
    if (priceValid && Number.isFinite(quote.volume) && quote.volume >= 0) {
      const product = quote.price * quote.volume;
      if (Number.isFinite(product)) {
        estimatedTurnover = product;
        estimatedTurnoverText = formatEstimatedTurnover(product);
      } else {
        estimatedTurnoverText = '계산 불가';
      }
    } else {
      estimatedTurnoverText = '계산 불가';
    }
  }

  return {
    valid: bandValid,
    lower: bandValid ? quote.lower : null,
    upper: bandValid ? quote.upper : null,
    price: priceValid ? quote.price : null,
    positionPct,
    positionLabel,
    distanceToUpperPct,
    distanceToLowerPct,
    tickSizeText,
    estimatedTurnover,
    estimatedTurnoverText,
    turnoverDisclaimer,
  };
}

/** 시세 조회 오류 고정 분류 코드(원문 오류 문자열 대신 백업·진단에 사용). */
export type QuoteErrorKind = 'rate-limit' | 'mismatch' | 'connection' | 'timeout' | 'other';

/** 시세 조회 오류 고정 분류 한국어 라벨. */
export const QUOTE_ERROR_KIND_LABELS: Record<QuoteErrorKind, string> = {
  'rate-limit': '호출 한도 초과',
  mismatch: '종목코드 불일치',
  connection: '연결·조회 오류',
  timeout: '응답 지연',
  other: '기타 조회 실패',
};

/**
 * 시세 오류 메시지를 구체 패턴 기반 고정 분류 코드로 매핑한다(자유 원문 문자열 0바이트 보존).
 * 광범위 키워드(`/시간/`, `/실패/`, `/초과/`)로 인한 오분류를 피한다.
 */
export function classifyQuoteError(message: string): QuoteErrorKind {
  if (/종목코드.*일치하지|code\s*mismatch/i.test(message)) return 'mismatch';
  if (/호출\s*한도|한도\s*초과|초당\s*거래건수|rate\s*limit|too\s*many\s*requests|\b429\b/i.test(message)) return 'rate-limit';
  if (/시간\s*초과|응답\s*지연|timeout|timed\s*out|aborted/i.test(message)) return 'timeout';
  if (/연결|네트워크|미연결|인증|network|fetch|econnrefused/i.test(message)) return 'connection';
  return 'other';
}

/** SHA-256 64자리 16진 해시만 앞 12자리로 안전하게 축약한다(임의 문자열·비밀값 차단). */
export function sanitizeSha256Prefix(sha256: string | null | undefined): string | null {
  if (!sha256 || typeof sha256 !== 'string') return null;
  return /^[a-f0-9]{64}$/i.test(sha256) ? sha256.slice(0, 12).toLowerCase() : null;
}

/** 증권그룹 필터를 화이트리스트(`all` 또는 2~6자리 대문자 영숫자 코드)로 정제한다. */
export function sanitizeGroupFilter(group: string): string {
  if (group === 'all') return 'all';
  return /^[A-Z0-9]{2,6}$/.test(group) ? group : 'custom';
}

/** 마스터 출처별 진단 요약. */
export interface MasterSourceDiagnostic {
  exchange: Exchange;
  sourceLabel: string;
  phase: MasterState['phase'];
  phaseLabel: string;
  count: number;
  sha256Prefix: string | null;
  lastSuccessAtKst: string;
  observedAtKst: string;
  isStale24h: boolean | null;
  hasError: boolean;
}

/** 마스터 전체 커버리지 및 신선도 집계 결과. */
export interface MasterOverview {
  totalInstruments: number;
  kospiCount: number;
  kosdaqCount: number;
  etfCount: number;
  removedCount: number;
  haltedCount: number;
  liquidationCount: number;
  numericCount: number;
  alphanumericCount: number;
  masterComplete: boolean;
  masterOld: boolean;
  stale24h: boolean | null;
  verifiedSourcesCount: number;
  sources: MasterSourceDiagnostic[];
}

/** 마스터 스냅샷과 `validServerNow` 기준으로 커버리지·위험종목·출처 무결성을 집계한다. */
export function computeMasterOverview(
  data: MasterDataSnapshot,
  validServerNow: number | null,
): MasterOverview {
  let kospiCount = 0;
  let kosdaqCount = 0;
  let etfCount = 0;
  let haltedCount = 0;
  let liquidationCount = 0;
  let numericCount = 0;
  let alphanumericCount = 0;

  for (const inst of data.instruments) {
    const cat = rowCategory(inst);
    if (cat === 'KOSPI') kospiCount += 1;
    else if (cat === 'KOSDAQ') kosdaqCount += 1;
    else if (cat === 'ETF') etfCount += 1;

    if (inst.tradingHalted) haltedCount += 1;
    if (inst.liquidation) liquidationCount += 1;
    if (isNumericSixCode(inst.code)) numericCount += 1;
    else alphanumericCount += 1;
  }

  const sources: MasterSourceDiagnostic[] = data.sources.map(source => {
    const successMs = parseIsoMs(source.lastSuccessAt);
    const isStale24h = validServerNow !== null && successMs !== null
      ? validServerNow - successMs >= MASTER_STALE_MS
      : null;
    return {
      exchange: source.exchange,
      sourceLabel: masterSourceLabel(source),
      phase: source.phase,
      phaseLabel: MASTER_PHASE_LABELS[source.phase],
      count: source.count,
      sha256Prefix: sanitizeSha256Prefix(source.sha256),
      lastSuccessAtKst: formatIsoKst(source.lastSuccessAt, '성공 기록 없음'),
      observedAtKst: formatIsoKst(source.observedAt, '관측 기록 없음'),
      isStale24h,
      hasError: Boolean(source.error) || source.phase === 'error',
    };
  });

  const masterComplete = data.sources.length === 2
    && data.sources.every(source => source.phase === 'ready' && Boolean(source.lastSuccessAt));
  const masterOld = sources.some(s => s.isStale24h === true);
  const stale24h = validServerNow === null
    ? null
    : sources.some(s => s.isStale24h !== null)
      ? masterOld
      : null;
  const verifiedSourcesCount = sources.filter(s => s.sourceLabel === 'KIS 공개 종목 마스터').length;

  return {
    totalInstruments: data.instruments.length,
    kospiCount,
    kosdaqCount,
    etfCount,
    removedCount: data.removed.length,
    haltedCount,
    liquidationCount,
    numericCount,
    alphanumericCount,
    masterComplete,
    masterOld,
    stale24h,
    verifiedSourcesCount,
    sources,
  };
}

/** 현재 페이지(최대 8종목) 시세 수신 품질 및 브레드스 집계. */
export interface PageQuoteQuality {
  targetCount: number;
  excludedCount: number;
  receivedCount: number;
  freshCount: number;
  unverifiedFreshnessCount: number;
  staleCount: number;
  failedCount: number;
  pendingCount: number;
  risingCount: number;
  flatCount: number;
  fallingCount: number;
  errorCountsByKind: Record<QuoteErrorKind, number>;
}

/** 현재 페이지 표시 종목들의 시세 수신·신선도·오류 유형·등락 브레드스를 집계한다. */
export function computePageQuoteQuality(
  pageRows: readonly MarketRow[],
  quotes: Record<string, QuoteState>,
  validServerNow: number | null,
): PageQuoteQuality {
  let targetCount = 0;
  let excludedCount = 0;
  let receivedCount = 0;
  let freshCount = 0;
  let unverifiedFreshnessCount = 0;
  let staleCount = 0;
  let failedCount = 0;
  let pendingCount = 0;
  let risingCount = 0;
  let flatCount = 0;
  let fallingCount = 0;
  const errorCountsByKind: Record<QuoteErrorKind, number> = {
    'rate-limit': 0,
    mismatch: 0,
    connection: 0,
    timeout: 0,
    other: 0,
  };

  for (const row of pageRows) {
    if (isRemovedRow(row) || isUnverifiedRow(row)) {
      excludedCount += 1;
      continue;
    }
    targetCount += 1;
    const state = quotes[row.code];
    if (state?.error) {
      errorCountsByKind[classifyQuoteError(state.error)] += 1;
    }

    if (!state?.quote) {
      if (state?.error) failedCount += 1;
      else pendingCount += 1;
      continue;
    }

    receivedCount += 1;
    const normalizedChange = normalizeSignedZero(state.quote.change);
    if (normalizedChange > 0) risingCount += 1;
    else if (normalizedChange < 0) fallingCount += 1;
    else flatCount += 1;

    if (state.error) {
      staleCount += 1;
      continue;
    }

    const receivedMs = parseIsoMs(state.quote.receivedAt);
    if (validServerNow === null || receivedMs === null) {
      unverifiedFreshnessCount += 1;
    } else if (validServerNow - receivedMs >= MARKET_STALE_MS) {
      staleCount += 1;
    } else {
      freshCount += 1;
    }
  }

  return {
    targetCount,
    excludedCount,
    receivedCount,
    freshCount,
    unverifiedFreshnessCount,
    staleCount,
    failedCount,
    pendingCount,
    risingCount,
    flatCount,
    fallingCount,
    errorCountsByKind,
  };
}

/** KRX 마스터 섹터 분포 항목. */
export interface SectorDistributionItem {
  sector: string;
  count: number;
  sharePct: number;
  color: string;
}

/** 증권그룹 분포 항목. */
export interface GroupDistributionItem {
  group: string;
  label: string;
  count: number;
  sharePct: number;
}

/** 주의 종목 및 섹터·증권그룹 레이더 집계 결과. */
export interface MarketRadarSummary {
  caution: {
    halted: number;
    liquidation: number;
    removed: number;
    alphanumeric: number;
    watchlist: number | null;
    held: number | null;
    heldCurrent: number | null;
    heldKisStale: number | null;
    strategy: number | null;
  };
  sectors: SectorDistributionItem[];
  unassignedSectorCount: number;
  groups: GroupDistributionItem[];
}

/**
 * 마스터·계좌 맥락 기반으로 주의 종목 건수와 KRX 섹터·증권그룹 분포를 집계한다.
 * 보유 건수는 최신 확인 보유(`heldCurrent`)와 KIS 이전 보유(`heldKisStale`)를 분리 집계한다.
 */
export function computeMarketRadar(
  data: MasterDataSnapshot,
  context: MarketAccountContext,
): MarketRadarSummary {
  let halted = 0;
  let liquidation = 0;
  let alphanumeric = 0;
  let watchlist = 0;
  let held = 0;
  let heldCurrent = 0;
  let heldKisStale = 0;
  let strategy = 0;
  let unassignedSectorCount = 0;

  const sectorMap = new Map<string, number>();
  const groupMap = new Map<string, number>();

  for (const inst of data.instruments) {
    if (isRowHalted(inst)) halted += 1;
    if (isRowLiquidation(inst)) liquidation += 1;
    if (!isNumericSixCode(inst.code)) alphanumeric += 1;

    if (context.watchlistSet.has(inst.code)) watchlist += 1;
    if (context.available) {
      if (context.anyHeldCodes.has(inst.code)) held += 1;
      if (context.currentHeldCodes.has(inst.code)) heldCurrent += 1;
      if (context.kisStaleHeldCodes.has(inst.code)) heldKisStale += 1;
      if (context.strategyLinkedCodes.has(inst.code)) strategy += 1;
    }

    if (inst.sector && inst.sector.trim()) {
      sectorMap.set(inst.sector, (sectorMap.get(inst.sector) ?? 0) + 1);
    } else {
      unassignedSectorCount += 1;
    }

    if (inst.group) {
      groupMap.set(inst.group, (groupMap.get(inst.group) ?? 0) + 1);
    }
  }

  for (const rem of data.removed) {
    if (context.watchlistSet.has(rem.code)) watchlist += 1;
    if (context.available) {
      if (context.anyHeldCodes.has(rem.code)) held += 1;
      if (context.currentHeldCodes.has(rem.code)) heldCurrent += 1;
      if (context.kisStaleHeldCodes.has(rem.code)) heldKisStale += 1;
      if (context.strategyLinkedCodes.has(rem.code)) strategy += 1;
    }
  }

  const total = data.instruments.length;
  const sectors: SectorDistributionItem[] = [...sectorMap.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ko-KR'))
    .map(([sector, count], index) => ({
      sector,
      count,
      sharePct: total > 0 ? Math.round((count / total) * 1000) / 10 : 0,
      color: MARKET_SECTOR_COLORS[index % MARKET_SECTOR_COLORS.length],
    }));

  const groups: GroupDistributionItem[] = [...groupMap.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([group, count]) => ({
      group,
      label: formatSecurityGroup(group),
      count,
      sharePct: total > 0 ? Math.round((count / total) * 1000) / 10 : 0,
    }));

  return {
    caution: {
      halted,
      liquidation,
      removed: data.removed.length,
      alphanumeric,
      watchlist: context.available ? watchlist : null,
      held: context.available ? held : null,
      heldCurrent: context.available ? heldCurrent : null,
      heldKisStale: context.available ? heldKisStale : null,
      strategy: context.available ? strategy : null,
    },
    sectors,
    unassignedSectorCount,
    groups,
  };
}

/** HUD 카드 톤. */
export type MarketHudTone = 'ok' | 'warn' | 'danger' | 'neutral';

/** 시장 탐색 관제 HUD 카드 항목. */
export interface MarketHudCard {
  id: 'master' | 'quotes' | 'alerts' | 'account';
  label: string;
  sourceLabel: string;
  tone: MarketHudTone;
  value: string;
  sub: string;
}

/** 시장 탐색 관제 HUD 4카드를 생성한다. */
export function buildMarketHudCards(input: {
  available: boolean;
  loadingMaster: boolean;
  masterError: boolean;
  validServerNow: number | null;
  visible: boolean;
  master: MasterOverview;
  pageQuality: PageQuoteQuality;
  radar: MarketRadarSummary;
  context: MarketAccountContext;
}): MarketHudCard[] {
  const { available, loadingMaster, masterError, validServerNow, visible, master, pageQuality, radar, context } = input;

  // 1) 마스터 커버리지 & 신선도
  const masterCard: MarketHudCard = (() => {
    if (loadingMaster && master.totalInstruments === 0) {
      return {
        id: 'master',
        label: '마스터 커버리지 · 신선도',
        sourceLabel: '공개 마스터',
        tone: 'neutral',
        value: '마스터 확인 중',
        sub: 'KOSPI · KOSDAQ 종목 목록 수집 상태 확인 중',
      };
    }
    if (masterError) {
      return {
        id: 'master',
        label: '마스터 커버리지 · 신선도',
        sourceLabel: '공개 마스터',
        tone: 'danger',
        value: master.totalInstruments > 0 ? `갱신 실패 · 이전 ${won(master.totalInstruments)}종목` : '마스터 조회 실패',
        sub: `KOSPI ${won(master.kospiCount)} · KOSDAQ ${won(master.kosdaqCount)} · ETF ${won(master.etfCount)} · 제외 ${won(master.removedCount)}`,
      };
    }
    const freshnessText = validServerNow === null
      ? '신선도 미확인'
      : master.masterOld
        ? '24시간 경과'
        : master.masterComplete
          ? '24시간 이내'
          : '부분 수집';
    const verifiedText = master.verifiedSourcesCount === 2
      ? '공식 SHA-256 검증'
      : master.sources.length > 0
        ? `출처 ${master.sources.map(s => s.sourceLabel).filter((v, i, arr) => arr.indexOf(v) === i).join(' / ')}`
        : '출처 미확인';
    const tone: MarketHudTone = !master.masterComplete || master.masterOld || validServerNow === null
      ? 'warn'
      : 'ok';
    return {
      id: 'master',
      label: '마스터 커버리지 · 신선도',
      sourceLabel: freshnessText,
      tone,
      value: `상장 ${won(master.totalInstruments)}종목 · 제외 ${won(master.removedCount)}`,
      sub: `KOSPI ${won(master.kospiCount)} · KOSDAQ ${won(master.kosdaqCount)} · ETF ${won(master.etfCount)} · ${verifiedText}`,
    };
  })();

  // 2) 현재 페이지 시세 수신 품질 & 브레드스
  const quotesCard: MarketHudCard = (() => {
    const autoLabel = visible ? '15초 자동 갱신' : '숨김 중단';
    if (pageQuality.targetCount === 0) {
      return {
        id: 'quotes',
        label: '현재 페이지 시세 품질',
        sourceLabel: autoLabel,
        tone: 'neutral',
        value: pageQuality.excludedCount > 0 ? `조회 대상 없음 (제외 ${pageQuality.excludedCount})` : '표시 종목 없음',
        sub: '현재 페이지 최대 8종목 순차 조회 · 제외/미확인 종목 조회 0건',
      };
    }
    const tone: MarketHudTone = pageQuality.failedCount > 0
      ? 'danger'
      : pageQuality.staleCount > 0 || pageQuality.unverifiedFreshnessCount > 0
        ? 'warn'
        : pageQuality.freshCount === pageQuality.targetCount
          ? 'ok'
          : 'neutral';
    const qualityDetail = validServerNow === null
      ? `신선도 미확인 ${pageQuality.unverifiedFreshnessCount} · 지연 ${pageQuality.staleCount} · 실패 ${pageQuality.failedCount}`
      : `신선 ${pageQuality.freshCount} · 지연 ${pageQuality.staleCount} · 실패 ${pageQuality.failedCount}`;
    return {
      id: 'quotes',
      label: '현재 페이지 시세 품질',
      sourceLabel: autoLabel,
      tone,
      value: `수신 ${pageQuality.receivedCount} / ${pageQuality.targetCount}종목`,
      sub: `${qualityDetail} · 상승 ${pageQuality.risingCount} / 보합 ${pageQuality.flatCount} / 하락 ${pageQuality.fallingCount}`,
    };
  })();

  // 3) 시장 위험 · 거래 제한 경보
  const alertsCard: MarketHudCard = (() => {
    const riskTotal = radar.caution.halted + radar.caution.liquidation + radar.caution.removed;
    const tone: MarketHudTone = radar.caution.halted > 0 || radar.caution.liquidation > 0
      ? 'danger'
      : radar.caution.removed > 0 || radar.caution.alphanumeric > 0
        ? 'warn'
        : 'ok';
    return {
      id: 'alerts',
      label: '시장 위험 · 거래 제한',
      sourceLabel: '클릭 필터',
      tone,
      value: riskTotal > 0 ? `주의 종목 ${won(riskTotal)}건 · 영문코드 ${won(radar.caution.alphanumeric)}` : `주의 0건 · 영문코드 ${won(radar.caution.alphanumeric)}`,
      sub: `거래정지 ${won(radar.caution.halted)} · 정리매매 ${won(radar.caution.liquidation)} · 마스터 제외 ${won(radar.caution.removed)}`,
    };
  })();

  // 4) 계좌 · 관심 · 전략 연계 (KIS 최신 보유 vs KIS 이전 보유 분리)
  const accountCard: MarketHudCard = (() => {
    if (!available) {
      return {
        id: 'account',
        label: '계좌 · 관심 · 전략 연계',
        sourceLabel: '로컬 원장',
        tone: 'neutral',
        value: '미확인',
        sub: '로컬 서버 오프라인 · 관심·DEMO/KIS 보유·전략 연계 미확인',
      };
    }

    const isStaleKis = context.kisFreshness.freshness === 'stale-previous';
    const hasStaleKisHoldings = isStaleKis && context.kisStaleHeldCodes.size > 0;
    const value = hasStaleKisHoldings
      ? `관심 ${context.watchlistSet.size} · 최신 보유 ${context.currentHeldCodes.size} (KIS 이전 ${context.kisStaleHeldCodes.size}) · 전략 ${context.strategyLinkedCodes.size}`
      : `관심 ${context.watchlistSet.size} · 보유 ${context.currentHeldCodes.size} · 전략 ${context.strategyLinkedCodes.size}`;

    const kisLabel = context.kisFreshness.isCurrent
      ? `KIS 보유 ${context.kisCurrentHeldCodes.size}`
      : isStaleKis
        ? `KIS 이전 보유 ${context.kisStaleHeldCodes.size} (최신 아님)`
        : `KIS ${context.kisFreshness.phaseLabel}`;

    const tone: MarketHudTone = isStaleKis
      ? 'warn'
      : context.kisFreshness.isCurrent
        ? 'ok'
        : 'neutral';

    return {
      id: 'account',
      label: '계좌 · 관심 · 전략 연계',
      sourceLabel: context.kisFreshness.isCurrent ? '로컬 · KIS 최신' : isStaleKis ? 'KIS 이전 잔고' : '로컬 정상',
      tone,
      value,
      sub: `DEMO 보유 ${context.demoHeldCodes.size} · ${kisLabel} · 연결 종목 ${context.strategyLinkedCodes.size}개`,
    };
  })();

  return [masterCard, quotesCard, alertsCard, accountCard];
}

/**
 * 시장 탐색 로컬 진단 스냅샷 화이트리스트 JSON 계약.
 * 비밀값·토큰·계좌번호·주문번호(`brokerId`·`requestId`)·자유 오류 원문·검색 원문을 설계상 제외한다.
 */
export interface MarketDiagnosticPayload {
  schema: 'gon-stock03.market-diagnostic.v1';
  snapshotState: 'live' | 'stale-offline' | 'unobserved';
  exportedAtKst: string;
  clockValid: boolean;
  available: boolean;
  master: {
    loading: boolean;
    hasMasterError: boolean;
    complete: boolean;
    stale24h: boolean | null;
    totalInstruments: number;
    kospiCount: number;
    kosdaqCount: number;
    etfCount: number;
    removedCount: number;
    haltedCount: number;
    liquidationCount: number;
    alphanumericCount: number;
    sources: MasterSourceDiagnostic[];
  };
  currentView: {
    marketFilter: '전체' | 'KOSPI' | 'KOSDAQ' | 'ETF';
    statusFilter: MarketStatusFilter;
    groupFilter: string;
    sectorFilterActive: boolean;
    searchQueryActive: boolean;
    sortBy: MarketSortBy;
    filteredCount: number;
    page: number;
    totalPages: number;
    visible: boolean;
    reading: boolean;
  };
  pageQuotes: PageQuoteQuality;
  accounts: {
    localStatusPhase: DataStatus['phase'] | 'unknown';
    watchlistCount: number | null;
    demoHoldingsCount: number | null;
    strategyLinkedCount: number | null;
    kis: {
      isCurrent: boolean;
      freshness: 'current' | 'stale-previous';
      phase: DataStatus['phase'];
      lastSuccessAtKst: string;
      holdingsCount: number;
    } | null;
  };
  securityBoundary: {
    whitelistOnly: true;
    excludedCategories: readonly (typeof DIAGNOSTIC_EXCLUDED_CATEGORIES)[number][];
  };
}

const VALID_MARKET_FILTERS = new Set(['전체', 'KOSPI', 'KOSDAQ', 'ETF']);

/** 로컬 진단 스냅샷 입력. */
export interface MarketDiagnosticInput {
  available: boolean;
  hasObservedSnapshot: boolean;
  validServerNow: number | null;
  status: DataStatus;
  loadingMaster: boolean;
  masterError: boolean;
  master: MasterOverview;
  pageQuality: PageQuoteQuality;
  radar: MarketRadarSummary;
  context: MarketAccountContext;
  marketFilter: string;
  statusFilter: MarketStatusFilter;
  groupFilter: string;
  sectorFilter: string;
  searchQuery: string;
  sortBy: MarketSortBy;
  filteredCount: number;
  currentPage: number;
  lastPage: number;
  visible: boolean;
  reading: boolean;
}

/**
 * 화이트리스트 필드만으로 시장 탐색 로컬 진단 JSON 페이로드를 생성한다.
 * 오프라인 시 계좌·상태 필드를 `null`/`"unknown"`으로 분리하고 비밀값·계좌번호·주문번호·자유 오류 원문을 0바이트 제외한다.
 */
export function buildMarketDiagnosticPayload(input: MarketDiagnosticInput): MarketDiagnosticPayload {
  const live = input.available;
  const snapshotState: MarketDiagnosticPayload['snapshotState'] = live
    ? 'live'
    : input.hasObservedSnapshot
      ? 'stale-offline'
      : 'unobserved';

  const marketFilter = (VALID_MARKET_FILTERS.has(input.marketFilter)
    ? input.marketFilter
    : '전체') as MarketDiagnosticPayload['currentView']['marketFilter'];

  const kisSummary = live && input.context.kisFreshness.hasBalance && input.context.kisFreshness.phase !== 'unknown'
    ? {
      isCurrent: input.context.kisFreshness.isCurrent,
      freshness: (input.context.kisFreshness.isCurrent ? 'current' : 'stale-previous') as 'current' | 'stale-previous',
      phase: input.context.kisFreshness.phase,
      lastSuccessAtKst: input.context.kisFreshness.lastSuccessAtKst,
      holdingsCount: input.context.kisHeldCodes.size,
    }
    : null;

  return {
    schema: 'gon-stock03.market-diagnostic.v1',
    snapshotState,
    exportedAtKst: formatServerNowKst(input.validServerNow),
    clockValid: input.validServerNow !== null,
    available: live,
    master: {
      loading: input.loadingMaster,
      hasMasterError: input.masterError,
      complete: input.master.masterComplete,
      stale24h: input.master.stale24h,
      totalInstruments: input.master.totalInstruments,
      kospiCount: input.master.kospiCount,
      kosdaqCount: input.master.kosdaqCount,
      etfCount: input.master.etfCount,
      removedCount: input.master.removedCount,
      haltedCount: input.radar.caution.halted,
      liquidationCount: input.radar.caution.liquidation,
      alphanumericCount: input.master.alphanumericCount,
      sources: input.master.sources.map(src => ({ ...src })),
    },
    currentView: {
      marketFilter,
      statusFilter: input.statusFilter,
      groupFilter: sanitizeGroupFilter(input.groupFilter),
      sectorFilterActive: input.sectorFilter !== 'all',
      searchQueryActive: input.searchQuery.trim().length > 0,
      sortBy: input.sortBy,
      filteredCount: input.filteredCount,
      page: input.currentPage + 1,
      totalPages: input.lastPage + 1,
      visible: input.visible,
      reading: input.reading,
    },
    pageQuotes: {
      ...input.pageQuality,
      errorCountsByKind: { ...input.pageQuality.errorCountsByKind },
    },
    accounts: {
      localStatusPhase: live ? input.status.phase : 'unknown',
      watchlistCount: live ? input.context.watchlistSet.size : null,
      demoHoldingsCount: live ? input.context.demoHeldCodes.size : null,
      strategyLinkedCount: live ? input.context.strategyLinkedCodes.size : null,
      kis: kisSummary,
    },
    securityBoundary: {
      whitelistOnly: true,
      excludedCategories: [...DIAGNOSTIC_EXCLUDED_CATEGORIES],
    },
  };
}

/** 화이트리스트 시장 탐색 진단 페이로드로부터 0바이트 비밀·오류 원문 차단 Markdown 요약을 생성한다. */
export function buildMarketDiagnosticMarkdown(payload: MarketDiagnosticPayload): string {
  const snapshotLabel = payload.snapshotState === 'live'
    ? '정상 수신 (최신)'
    : payload.snapshotState === 'stale-offline'
      ? '이전 관측값 (최신 미확인)'
      : '최초 서버 응답 미수신';

  const staleText = payload.master.stale24h === null
    ? '기준 시각 미확인'
    : payload.master.stale24h
      ? '24시간 경과'
      : '24시간 이내';

  const sourceLines = payload.master.sources.length > 0
    ? payload.master.sources.map(src => (
      `  - ${src.exchange}: ${src.sourceLabel} · ${src.phaseLabel} · ${won(src.count)}종목 · SHA-256 ${src.sha256Prefix ?? '미확인'} · 성공 ${src.lastSuccessAtKst}${src.hasError ? ' · 오류 감지(원문 제외)' : ''}`
    ))
    : ['  - 마스터 출처 기록 없음'];

  const errorEntries = (Object.entries(payload.pageQuotes.errorCountsByKind) as [QuoteErrorKind, number][])
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `${QUOTE_ERROR_KIND_LABELS[kind]} ${count}건`);

  const quoteErrorSummary = errorEntries.length > 0 ? ` · 오류 분류(${errorEntries.join(', ')})` : '';

  const accountLine = !payload.available
    ? '- 계좌·관심·전략 연계: 미확인 (로컬 서버 오프라인)'
    : `- 계좌·관심·전략 연계: 관심종목 ${payload.accounts.watchlistCount}종목 · DEMO 보유 ${payload.accounts.demoHoldingsCount}종목 · 전략 연결 ${payload.accounts.strategyLinkedCount}종목`;

  const kisLine = !payload.available
    ? '- KIS 모의 계좌: 미확인'
    : payload.accounts.kis
      ? payload.accounts.kis.isCurrent
        ? `- KIS 모의 계좌: 보유 ${payload.accounts.kis.holdingsCount}종목 (최신 전체 성공, 기준 ${payload.accounts.kis.lastSuccessAtKst})`
        : `- KIS 모의 계좌 [이전 전체 성공값 · 최신 아님, 기준 ${payload.accounts.kis.lastSuccessAtKst}]: 보유 ${payload.accounts.kis.holdingsCount}종목 (단계 ${DATA_PHASE_LABELS[payload.accounts.kis.phase]})`
      : '- KIS 모의 계좌: 잔고 조회 전';

  return [
    '# GON Stock 시장 탐색 진단 요약',
    `- 스냅샷 상태: ${snapshotLabel}`,
    `- 생성 기준 시각 (KST): ${payload.exportedAtKst}`,
    `- 종목 마스터: 총 ${won(payload.master.totalInstruments)}종목 (KOSPI ${won(payload.master.kospiCount)} · KOSDAQ ${won(payload.master.kosdaqCount)} · ETF ${won(payload.master.etfCount)} · 제외 ${won(payload.master.removedCount)}) · 완전성 ${payload.master.complete ? '완료' : '미완료'} · 신선도 ${staleText}`,
    ...sourceLines,
    `- 거래 제한·코드: 거래정지 ${won(payload.master.haltedCount)}건 · 정리매매 ${won(payload.master.liquidationCount)}건 · 마스터 제외 ${won(payload.master.removedCount)}건 · 영문 포함 코드 ${won(payload.master.alphanumericCount)}건`,
    `- 현재 페이지 시세: 대상 ${payload.pageQuotes.targetCount}종목 중 수신 ${payload.pageQuotes.receivedCount} (신선 ${payload.pageQuotes.freshCount} · 신선도 미확인 ${payload.pageQuotes.unverifiedFreshnessCount} · 지연 ${payload.pageQuotes.staleCount} · 실패 ${payload.pageQuotes.failedCount} · 제외 ${payload.pageQuotes.excludedCount}) · 상승 ${payload.pageQuotes.risingCount}/보합 ${payload.pageQuotes.flatCount}/하락 ${payload.pageQuotes.fallingCount}${quoteErrorSummary}`,
    `- 탐색 화면 상태: 시장 ${payload.currentView.marketFilter} · 페이지 ${payload.currentView.page}/${payload.currentView.totalPages} · 결과 ${won(payload.currentView.filteredCount)}개 · 자동 갱신 ${payload.currentView.visible ? '활성' : '숨김 중단'}`,
    accountLine,
    kisLine,
    '- 읽기·쓰기 경계: 탐색·필터·정렬·도움말·진단 백업은 서버 상태 무변경 · 자동 조회는 현재 페이지 최대 8종목 POST /api/market/quote 조회 전용 · 상태 변경은 명시 클릭의 POST /api/watchlist, POST /api/data/master/refresh 2종',
    '- 보안 경계: 화이트리스트 필드만 직렬화 (비밀값·토큰·계좌번호·주문번호(brokerId·requestId)·자유 오류 원문·검색 원문 제외)',
  ].join('\n');
}
