import {
  won,
  type ConnectionState,
  type DataStatus,
  type Instrument,
  type KisQuote,
  type Market,
  type PaperRiskSnapshot,
  type State,
} from '../../shared/model.ts';
import {
  MARKET_STALE_MS,
  type MasterDataSnapshot,
  type MasterInstrument,
  type RemovedInstrument,
} from '../../shared/market-data.ts';
import {
  DATA_PHASE_LABELS,
  MARKET_SECTOR_COLORS,
  QUOTE_ERROR_KIND_LABELS,
  buildAccountCodeContext,
  formatIsoKst,
  formatSecurityGroup,
  formatServerNowKst,
  formatSignedPct,
  isNumericSixCode,
  isQuoteSortBy,
  isRemovedRow,
  isRowHalted,
  isRowLiquidation,
  isUnverifiedRow,
  normalizeSignedZero,
  parseIsoMs,
  rowCategory,
  sanitizeGroupFilter,
  type GroupDistributionItem,
  type MarketAccountContext,
  type MarketHudTone,
  type MarketRow,
  type MarketSortBy,
  type MasterOverview,
  type PageQuoteQuality,
  type QuoteErrorKind,
  type QuoteState,
  type SectorDistributionItem,
} from './market-explorer-helpers.ts';

/** 관심종목 로컬 진단 백업에서 설계상 제외되는 민감·자유 텍스트 분류 목록. */
export const WATCHLIST_DIAGNOSTIC_EXCLUDED_CATEGORIES = [
  'secrets',
  'tokens',
  'accountNumbers',
  'brokerId',
  'requestId',
  'freeTextErrors',
  'journalText',
  'rawSearchQueries',
] as const;

/** 관심종목 고급 상태·연계 필터 옵션. */
export type WatchlistFocusFilter =
  | 'all'
  | 'held'
  | 'unheld'
  | 'strategy'
  | 'journal'
  | 'open-order'
  | 'caution'
  | 'halted'
  | 'liquidation'
  | 'removed'
  | 'unverified'
  | 'alphanumeric'
  | 'numeric';

/** 관심종목 정렬 기준 옵션(`MarketSortBy` 호환). */
export type WatchlistSortBy = MarketSortBy;

/** 관심종목 고급 필터 선택지(단독 `'전체'` 버튼명 충돌 방지). */
export const WATCHLIST_FOCUS_OPTIONS: readonly { value: WatchlistFocusFilter; label: string }[] = [
  { value: 'all', label: '모든 관심종목' },
  { value: 'held', label: '보유종목 (DEMO·KIS)' },
  { value: 'unheld', label: '미보유 후보' },
  { value: 'strategy', label: '전략 연결 종목' },
  { value: 'journal', label: '매매일지 기록 종목' },
  { value: 'open-order', label: 'KIS 미체결 종목' },
  { value: 'caution', label: '주의·위생 점검 (마스터 정지·정리·제외·미확인·영문)' },
  { value: 'halted', label: '거래정지 (마스터 기준)' },
  { value: 'liquidation', label: '정리매매 (마스터 기준)' },
  { value: 'removed', label: '마스터 제외' },
  { value: 'unverified', label: '마스터 미확인' },
  { value: 'numeric', label: '숫자 6자리 (주문 지원)' },
  { value: 'alphanumeric', label: '영문 포함 코드' },
];

/** 관심종목 정렬 선택지(시세 기반 3종은 현재 페이지 표시 순서에만 적용). */
export const WATCHLIST_SORT_OPTIONS: readonly { value: WatchlistSortBy; label: string }[] = [
  { value: 'default', label: '저장 순서 (기본)' },
  { value: 'name-asc', label: '종목명 순' },
  { value: 'code-asc', label: '종목코드 순' },
  { value: 'change-desc', label: '등락률 높은 순 (현재 페이지)' },
  { value: 'change-asc', label: '등락률 낮은 순 (현재 페이지)' },
  { value: 'volume-desc', label: '거래량 많은 순 (현재 페이지)' },
  { value: 'context-first', label: '보유·미체결·전략·일지 우선' },
];

/** 종목별 매매일지 메타데이터 요약(자유 텍스트 본문 제외). */
export interface JournalCodeSummary {
  count: number;
  latestDate: string | null;
}

/** 종목별 KIS 미체결 주문 집계 요약(주문번호 제외). */
export interface OpenOrderCodeSummary {
  count: number;
  buyCount: number;
  sellCount: number;
  remainingQty: number;
}

/** 관심종목 행·상세·HUD·레이더에서 참조하는 읽기 전용 계좌·전략·일지·미체결 맥락. */
export interface WatchlistAccountContext extends MarketAccountContext {
  serverConfirmed: boolean;
  journalSummary: ReadonlyMap<string, JournalCodeSummary>;
  journalLinkedCodes: ReadonlySet<string>;
  kisOpenOrderSummary: ReadonlyMap<string, OpenOrderCodeSummary>;
  kisOpenOrderCodes: ReadonlySet<string>;
  kisOpenOrdersObserved: boolean;
  kisOpenOrdersObservedAtKst: string | null;
}

/** `/market` 등 비관심종목 경로에서 불필요한 연산을 우회하기 위한 불변 빈 관심종목 맥락 상수. */
export const EMPTY_WATCHLIST_CONTEXT: WatchlistAccountContext = {
  available: false,
  serverConfirmed: false,
  watchlistSet: new Set(),
  demoPositions: new Map(),
  kisPositions: new Map(),
  kisFreshness: {
    available: false,
    isCurrent: false,
    hasBalance: false,
    freshness: 'unknown',
    phase: 'unknown',
    phaseLabel: '미확인',
    lastSuccessAtKst: '미확인',
    note: '미확인',
  },
  strategyCounts: new Map(),
  demoHeldCodes: new Set(),
  kisHeldCodes: new Set(),
  kisCurrentHeldCodes: new Set(),
  kisStaleHeldCodes: new Set(),
  currentHeldCodes: new Set(),
  anyHeldCodes: new Set(),
  strategyLinkedCodes: new Set(),
  journalSummary: new Map(),
  journalLinkedCodes: new Set(),
  kisOpenOrderSummary: new Map(),
  kisOpenOrderCodes: new Set(),
  kisOpenOrdersObserved: false,
  kisOpenOrdersObservedAtKst: null,
};

/**
 * 관심 해제 직전 행 정보와 로컬 `state.instruments` 목록을 기준으로
 * 해제 후 `POST /api/watchlist`로 재등록(`해제 되돌리기`)이 가능한지 판정한다.
 * - 마스터 제외(`removed`) 종목은 재등록 불가(`false`).
 * - 마스터 미확인(`unverified`) 종목은 `state.instruments`에 존재하는 경우에만 서버 재등록 허용.
 * - 활성 마스터 종목은 재등록 가능(`true`).
 */
export function canRestoreRemovedWatchlistRow(
  row: MarketRow | undefined,
  stateInstruments: readonly Pick<Instrument, 'code'>[],
): boolean {
  if (!row) return false;
  if (isRemovedRow(row)) return false;
  if (isUnverifiedRow(row)) {
    return stateInstruments.some(inst => inst.code === row.code);
  }
  return true;
}

/**
 * 워크스페이스 상태와 `paperRisk`로부터 관심종목 전용 계좌·보유·전략·매매일지·KIS 미체결 맥락을 구성한다.
 * 오프라인(`!available`) 또는 최초 서버 연결 전(`!serverConfirmed`)에는 모든 연계 정보를 비워 미확인으로 분리한다.
 */
export function buildWatchlistAccountContext(
  available: boolean,
  serverConfirmed: boolean,
  state: State,
  connection: ConnectionState,
  paperRisk: PaperRiskSnapshot | undefined,
  watchlist: readonly string[],
): WatchlistAccountContext {
  const effectiveAvailable = available && serverConfirmed;
  const effectiveWatchlist = serverConfirmed ? watchlist : [];
  const base = buildAccountCodeContext(effectiveAvailable, state, connection, effectiveWatchlist);

  if (!effectiveAvailable) {
    return {
      ...base,
      serverConfirmed,
      journalSummary: new Map(),
      journalLinkedCodes: new Set(),
      kisOpenOrderSummary: new Map(),
      kisOpenOrderCodes: new Set(),
      kisOpenOrdersObserved: false,
      kisOpenOrdersObservedAtKst: null,
    };
  }

  const journalSummary = new Map<string, JournalCodeSummary>();
  for (const entry of state.journal) {
    if (!entry.code) continue;
    const prev = journalSummary.get(entry.code);
    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(entry.date) ? entry.date : null;
    if (!prev) {
      journalSummary.set(entry.code, { count: 1, latestDate: safeDate });
    } else {
      const nextLatest = safeDate && (!prev.latestDate || safeDate > prev.latestDate)
        ? safeDate
        : prev.latestDate;
      journalSummary.set(entry.code, { count: prev.count + 1, latestDate: nextLatest });
    }
  }

  const kisOpenOrderSummary = new Map<string, OpenOrderCodeSummary>();
  const ordersSnapshot = paperRisk?.orders ?? null;
  if (ordersSnapshot) {
    for (const order of ordersSnapshot.rows) {
      if (order.cancelled || !Number.isFinite(order.remaining) || order.remaining <= 0) continue;
      const prev = kisOpenOrderSummary.get(order.code) ?? { count: 0, buyCount: 0, sellCount: 0, remainingQty: 0 };
      prev.count += 1;
      if (order.side === 'buy') prev.buyCount += 1;
      else prev.sellCount += 1;
      prev.remainingQty += order.remaining;
      kisOpenOrderSummary.set(order.code, prev);
    }
  }

  return {
    ...base,
    serverConfirmed,
    journalSummary,
    journalLinkedCodes: new Set(journalSummary.keys()),
    kisOpenOrderSummary,
    kisOpenOrderCodes: new Set(kisOpenOrderSummary.keys()),
    kisOpenOrdersObserved: Boolean(ordersSnapshot),
    kisOpenOrdersObservedAtKst: ordersSnapshot ? formatIsoKst(ordersSnapshot.observedAt, '시각 미확인') : null,
  };
}

/** 관심종목 고급 필터·정렬 입력 옵션. */
export interface WatchlistFilterOptions {
  market: string;
  query: string;
  focusFilter: WatchlistFocusFilter;
  groupFilter: string;
  sectorFilter: string;
  sortBy: WatchlistSortBy;
  includeExtendedSearch?: boolean;
}

/** 활성화된 관심종목 고급 필터·정렬 항목 수를 계산한다. */
export function countActiveWatchlistControls(
  options: Pick<WatchlistFilterOptions, 'focusFilter' | 'groupFilter' | 'sectorFilter' | 'sortBy'>,
): number {
  let count = 0;
  if (options.focusFilter !== 'all') count += 1;
  if (options.groupFilter !== 'all') count += 1;
  if (options.sectorFilter !== 'all') count += 1;
  if (options.sortBy !== 'default') count += 1;
  return count;
}

/** 관심종목 행이 마스터 기준 위생·주의 점검 대상인지 판정한다. */
export function isWatchlistHygieneRow(row: MarketRow): boolean {
  return (
    isRemovedRow(row)
    || isUnverifiedRow(row)
    || isRowHalted(row)
    || isRowLiquidation(row)
    || !isNumericSixCode(row.code)
  );
}

/**
 * 관심종목 다차원 필터와 비-시세 정렬을 원본 배열 무변이로 적용한다.
 * `quotes`에 절대 의존하지 않으므로 시세 정렬 선택 시에도 페이지 구성과 조회 대상(`codes`)이 흔들리지 않는다.
 */
export function filterAndSortWatchlistRows(
  rows: readonly MarketRow[],
  options: WatchlistFilterOptions,
  context: WatchlistAccountContext,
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

    if (options.focusFilter !== 'all') {
      let ok = false;
      if (options.focusFilter === 'held') {
        ok = context.available && context.anyHeldCodes.has(row.code);
      } else if (options.focusFilter === 'unheld') {
        ok = context.available && !context.anyHeldCodes.has(row.code) && !isRemovedRow(row) && !isUnverifiedRow(row);
      } else if (options.focusFilter === 'strategy') {
        ok = context.available && context.strategyLinkedCodes.has(row.code);
      } else if (options.focusFilter === 'journal') {
        ok = context.available && context.journalLinkedCodes.has(row.code);
      } else if (options.focusFilter === 'open-order') {
        ok = context.available && context.kisOpenOrderCodes.has(row.code);
      } else if (options.focusFilter === 'caution') {
        ok = isWatchlistHygieneRow(row);
      } else if (options.focusFilter === 'halted') {
        ok = isRowHalted(row);
      } else if (options.focusFilter === 'liquidation') {
        ok = isRowLiquidation(row);
      } else if (options.focusFilter === 'removed') {
        ok = isRemovedRow(row);
      } else if (options.focusFilter === 'unverified') {
        ok = isUnverifiedRow(row);
      } else if (options.focusFilter === 'numeric') {
        ok = !isUnverifiedRow(row) && isNumericSixCode(row.code);
      } else if (options.focusFilter === 'alphanumeric') {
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
    if (!context.available) return 0;
    let score = 0;
    if (context.currentHeldCodes.has(code)) score += 8;
    else if (context.kisStaleHeldCodes.has(code)) score += 6;
    if (context.kisOpenOrderCodes.has(code)) score += 4;
    if (context.strategyLinkedCodes.has(code)) score += 2;
    if (context.journalLinkedCodes.has(code)) score += 1;
    return score;
  };

  indexed.sort((a, b) => {
    if (options.sortBy === 'name-asc') {
      return a.row.name.localeCompare(b.row.name, 'ko-KR') || a.row.code.localeCompare(b.row.code);
    }
    if (options.sortBy === 'code-asc') {
      return a.row.code.localeCompare(b.row.code);
    }
    const diff = contextScore(b.row.code) - contextScore(a.row.code);
    return diff !== 0 ? diff : a.index - b.index;
  });

  return indexed.map(item => item.row);
}

/** 보유 평단 대비 수신 현재가 괴리율·추정 미실현 손익 계산 결과. */
export interface HoldingGapSummary {
  valid: boolean;
  qty: number;
  average: number;
  quotePrice: number | null;
  gapPct: number | null;
  gapPctFormatted: { text: string; tone: '' | 'up' | 'down' };
  gapPerShare: number | null;
  estimatedPnl: number | null;
  estimatedPnlText: string;
  disclaimer: string;
}

/**
 * 수신 현재가(`quotePrice`)와 보유 평단(`average`)·수량(`qty`)으로
 * 보유 평단 괴리율(%)과 추정 미실현 손익을 계산한다(`-0.00%`·`-0원` 정규화 포함).
 */
export function computeHoldingGap(
  quotePrice: number | null | undefined,
  position: { qty: number; average: number } | undefined,
): HoldingGapSummary {
  const disclaimer = '수신 현재가 기준 미실현 추정치 · 수수료·세금 미반영';

  if (!position || !Number.isFinite(position.qty) || position.qty <= 0 || !Number.isFinite(position.average) || position.average <= 0) {
    return {
      valid: false,
      qty: 0,
      average: 0,
      quotePrice: null,
      gapPct: null,
      gapPctFormatted: { text: '계산 불가', tone: '' },
      gapPerShare: null,
      estimatedPnl: null,
      estimatedPnlText: '계산 불가',
      disclaimer,
    };
  }

  if (quotePrice === null || quotePrice === undefined || !Number.isFinite(quotePrice) || quotePrice <= 0) {
    return {
      valid: false,
      qty: position.qty,
      average: position.average,
      quotePrice: null,
      gapPct: null,
      gapPctFormatted: { text: '시세 미수신', tone: '' },
      gapPerShare: null,
      estimatedPnl: null,
      estimatedPnlText: '시세 미수신',
      disclaimer,
    };
  }

  const rawGapPct = ((quotePrice - position.average) / position.average) * 100;
  const gapPct = normalizeSignedZero(rawGapPct);
  const gapPctFormatted = formatSignedPct(gapPct, '계산 불가');
  const gapPerShare = quotePrice - position.average;
  const rawPnl = gapPerShare * position.qty;
  const roundedPnl = Math.round(rawPnl);
  const normalizedPnl = roundedPnl === 0 ? 0 : roundedPnl;
  const estimatedPnlText = normalizedPnl > 0
    ? `+${won(normalizedPnl)}원`
    : normalizedPnl < 0
      ? `-${won(Math.abs(normalizedPnl))}원`
      : '0원';

  return {
    valid: true,
    qty: position.qty,
    average: position.average,
    quotePrice,
    gapPct,
    gapPctFormatted,
    gapPerShare,
    estimatedPnl: normalizedPnl,
    estimatedPnlText,
    disclaimer,
  };
}

/** 빠른 종목 추가 메모리 검색 후보 항목. */
export interface QuickAddCandidate {
  row: MasterInstrument | RemovedInstrument;
  removed: boolean;
  alreadySaved: boolean;
  alphanumeric: boolean;
  category: Market | '미확인';
}

/**
 * 이미 로드된 마스터(`data.instruments`, `data.removed`) 메모리에서만 최대 `limit`(기본 8)건을 검색한다.
 * 추가 API 호출 0건을 보장하며, 활성 종목의 코드/종목명 정확·접두 일치를 우선 정렬한다.
 */
export function searchQuickAddCandidates(
  data: MasterDataSnapshot,
  query: string,
  watchlistSet: ReadonlySet<string>,
  limit = 8,
): QuickAddCandidate[] {
  const q = query.trim().toLocaleUpperCase('ko-KR');
  if (!q || limit <= 0) return [];

  const scored: { candidate: QuickAddCandidate; rank: number; index: number }[] = [];
  const allRows: (MasterInstrument | RemovedInstrument)[] = [...data.instruments, ...data.removed];

  for (let index = 0; index < allRows.length; index += 1) {
    const row = allRows[index];
    const codeUpper = row.code.toLocaleUpperCase('ko-KR');
    const nameUpper = row.name.toLocaleUpperCase('ko-KR');
    const isinUpper = row.isin?.toLocaleUpperCase('ko-KR') ?? '';
    const sectorUpper = row.sector?.toLocaleUpperCase('ko-KR') ?? '';

    let matchScore = 0;
    if (codeUpper === q) matchScore = 100;
    else if (codeUpper.startsWith(q)) matchScore = 80;
    else if (nameUpper === q) matchScore = 75;
    else if (nameUpper.startsWith(q)) matchScore = 60;
    else if (nameUpper.includes(q)) matchScore = 40;
    else if (codeUpper.includes(q)) matchScore = 35;
    else if (isinUpper.includes(q)) matchScore = 25;
    else if (sectorUpper.includes(q)) matchScore = 15;
    else continue;

    const removed = isRemovedRow(row);
    const alreadySaved = watchlistSet.has(row.code);
    const rank = matchScore + (removed ? -50 : 20) + (alreadySaved ? -5 : 0);

    scored.push({
      candidate: {
        row,
        removed,
        alreadySaved,
        alphanumeric: !isNumericSixCode(row.code),
        category: rowCategory(row),
      },
      rank,
      index,
    });
  }

  scored.sort((a, b) => (b.rank - a.rank) || (a.index - b.index));
  return scored.slice(0, limit).map(item => item.candidate);
}

/** 관심종목 섹터 편중 경보 요약. */
export interface WatchlistSectorConcentration {
  level: 'none' | 'balanced' | 'elevated' | 'concentrated';
  topSector: string | null;
  topSectorCount: number;
  topSectorSharePct: number;
  assignedCount: number;
  activeCount: number;
  summary: string;
}

/** 관심종목 집합 기준 섹터 편중·계좌/전략/일지·위생 레이더 집계 결과. */
export interface WatchlistRadarSummary {
  serverConfirmed: boolean;
  totalSaved: number | null;
  activeCount: number;
  kospiCount: number;
  kosdaqCount: number;
  etfCount: number;
  caution: {
    /** 공개 마스터 기준 거래정지 건수(수신 시세 기준과 분리). */
    masterHalted: number;
    /** 공개 마스터 기준 정리매매 건수(수신 시세 기준과 분리). */
    masterLiquidation: number;
    /** 현재 페이지 수신 시세 기준 정지 건수. */
    quoteHalted: number;
    /** 현재 페이지 수신 시세 기준 정리매매 건수. */
    quoteLiquidation: number;
    removed: number;
    unverified: number;
    alphanumeric: number;
    hygieneTotal: number;
    held: number | null;
    heldCurrent: number | null;
    heldKisStale: number | null;
    unheld: number | null;
    strategy: number | null;
    journal: number | null;
    openOrder: number | null;
  };
  sectors: SectorDistributionItem[];
  unassignedSectorCount: number;
  concentration: WatchlistSectorConcentration;
  groups: GroupDistributionItem[];
}

/** `/market` 등 비관심종목 경로에서 불필요한 연산을 우회하기 위한 불변 빈 레이더 집계 상수. */
export const EMPTY_WATCHLIST_RADAR: WatchlistRadarSummary = {
  serverConfirmed: false,
  totalSaved: null,
  activeCount: 0,
  kospiCount: 0,
  kosdaqCount: 0,
  etfCount: 0,
  caution: {
    masterHalted: 0,
    masterLiquidation: 0,
    quoteHalted: 0,
    quoteLiquidation: 0,
    removed: 0,
    unverified: 0,
    alphanumeric: 0,
    hygieneTotal: 0,
    held: null,
    heldCurrent: null,
    heldKisStale: null,
    unheld: null,
    strategy: null,
    journal: null,
    openOrder: null,
  },
  sectors: [],
  unassignedSectorCount: 0,
  concentration: {
    level: 'none',
    topSector: null,
    topSectorCount: 0,
    topSectorSharePct: 0,
    assignedCount: 0,
    activeCount: 0,
    summary: '서버 연결 후 관심종목 기준 섹터 편중도를 점검합니다.',
  },
  groups: [],
};

/**
 * 사용자의 관심종목 집합을 기준으로 마스터 주의 건수, 수신 시세 정지/정리매매 건수,
 * 제외·미확인·영문코드 위생 건수, KRX 섹터 편중도, 증권그룹 분포 및 계좌·전략·일지·미체결 연계를 집계한다.
 * 최초 서버 연결 전(`!context.serverConfirmed`)에는 프리뷰 목록을 집계하지 않는다.
 */
export function computeWatchlistRadar(
  watchlistRows: readonly MarketRow[],
  quotes: Record<string, QuoteState>,
  context: WatchlistAccountContext,
): WatchlistRadarSummary {
  if (!context.serverConfirmed) {
    return {
      serverConfirmed: false,
      totalSaved: null,
      activeCount: 0,
      kospiCount: 0,
      kosdaqCount: 0,
      etfCount: 0,
      caution: {
        masterHalted: 0,
        masterLiquidation: 0,
        quoteHalted: 0,
        quoteLiquidation: 0,
        removed: 0,
        unverified: 0,
        alphanumeric: 0,
        hygieneTotal: 0,
        held: null,
        heldCurrent: null,
        heldKisStale: null,
        unheld: null,
        strategy: null,
        journal: null,
        openOrder: null,
      },
      sectors: [],
      unassignedSectorCount: 0,
      concentration: {
        level: 'none',
        topSector: null,
        topSectorCount: 0,
        topSectorSharePct: 0,
        assignedCount: 0,
        activeCount: 0,
        summary: '서버 연결 후 관심종목 기준 섹터 편중도를 점검합니다.',
      },
      groups: [],
    };
  }

  let activeCount = 0;
  let kospiCount = 0;
  let kosdaqCount = 0;
  let etfCount = 0;
  let masterHalted = 0;
  let masterLiquidation = 0;
  let quoteHalted = 0;
  let quoteLiquidation = 0;
  let removed = 0;
  let unverified = 0;
  let alphanumeric = 0;
  let hygieneTotal = 0;
  let held = 0;
  let heldCurrent = 0;
  let heldKisStale = 0;
  let unheld = 0;
  let strategy = 0;
  let journal = 0;
  let openOrder = 0;
  let unassignedSectorCount = 0;

  const sectorMap = new Map<string, number>();
  const groupMap = new Map<string, number>();

  for (const row of watchlistRows) {
    const isRem = isRemovedRow(row);
    const isUnv = isUnverifiedRow(row);

    if (isWatchlistHygieneRow(row)) hygieneTotal += 1;

    if (isRem) {
      removed += 1;
    } else if (isUnv) {
      unverified += 1;
    } else {
      activeCount += 1;
      const cat = rowCategory(row);
      if (cat === 'KOSPI') kospiCount += 1;
      else if (cat === 'KOSDAQ') kosdaqCount += 1;
      else if (cat === 'ETF') etfCount += 1;

      if (row.tradingHalted) masterHalted += 1;
      if (row.liquidation) masterLiquidation += 1;

      const quote = quotes[row.code]?.quote;
      if (quote?.stopped) quoteHalted += 1;
      if (quote?.liquidation) quoteLiquidation += 1;

      if (row.sector && row.sector.trim()) {
        sectorMap.set(row.sector, (sectorMap.get(row.sector) ?? 0) + 1);
      } else {
        unassignedSectorCount += 1;
      }

      if (row.group) {
        groupMap.set(row.group, (groupMap.get(row.group) ?? 0) + 1);
      }
    }

    if (!isUnv && !isNumericSixCode(row.code)) alphanumeric += 1;

    if (context.available) {
      const isAnyHeld = context.anyHeldCodes.has(row.code);
      if (isAnyHeld) held += 1;
      else if (!isRem && !isUnv) unheld += 1;
      if (context.currentHeldCodes.has(row.code)) heldCurrent += 1;
      if (context.kisStaleHeldCodes.has(row.code)) heldKisStale += 1;
      if (context.strategyLinkedCodes.has(row.code)) strategy += 1;
      if (context.journalLinkedCodes.has(row.code)) journal += 1;
      if (context.kisOpenOrderCodes.has(row.code)) openOrder += 1;
    }
  }

  const sectors: SectorDistributionItem[] = [...sectorMap.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ko-KR'))
    .map(([sector, count], index) => ({
      sector,
      count,
      sharePct: activeCount > 0 ? Math.round((count / activeCount) * 1000) / 10 : 0,
      color: MARKET_SECTOR_COLORS[index % MARKET_SECTOR_COLORS.length],
    }));

  const groups: GroupDistributionItem[] = [...groupMap.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([group, count]) => ({
      group,
      label: formatSecurityGroup(group),
      count,
      sharePct: activeCount > 0 ? Math.round((count / activeCount) * 1000) / 10 : 0,
    }));

  const assignedCount = activeCount - unassignedSectorCount;
  const top = sectors[0] ?? null;
  const concentration: WatchlistSectorConcentration = (() => {
    if (!top || activeCount === 0) {
      return {
        level: 'none',
        topSector: null,
        topSectorCount: 0,
        topSectorSharePct: 0,
        assignedCount,
        activeCount,
        summary: activeCount === 0
          ? '저장된 활성 종목이 없어 섹터 편중을 계산하지 않습니다.'
          : 'KRX 마스터 섹터가 편입된 관심종목이 없습니다(ETF·미편입 포함).',
      };
    }
    if (top.count >= 2 && top.sharePct >= 50) {
      return {
        level: 'concentrated',
        topSector: top.sector,
        topSectorCount: top.count,
        topSectorSharePct: top.sharePct,
        assignedCount,
        activeCount,
        summary: `편중 주의 · ${top.sector} 섹터가 활성 관심종목의 ${top.sharePct.toFixed(1)}% (${top.count}/${activeCount})를 차지합니다.`,
      };
    }
    if (top.count >= 2 && top.sharePct >= 35) {
      return {
        level: 'elevated',
        topSector: top.sector,
        topSectorCount: top.count,
        topSectorSharePct: top.sharePct,
        assignedCount,
        activeCount,
        summary: `상위 집중 · ${top.sector} 섹터 비중 ${top.sharePct.toFixed(1)}% (${top.count}/${activeCount}).`,
      };
    }
    return {
      level: 'balanced',
      topSector: top.sector,
      topSectorCount: top.count,
      topSectorSharePct: top.sharePct,
      assignedCount,
      activeCount,
      summary: `분산 양호 · 최대 섹터 ${top.sector} ${top.sharePct.toFixed(1)}% (${top.count}/${activeCount}).`,
    };
  })();

  return {
    serverConfirmed: true,
    totalSaved: watchlistRows.length,
    activeCount,
    kospiCount,
    kosdaqCount,
    etfCount,
    caution: {
      masterHalted,
      masterLiquidation,
      quoteHalted,
      quoteLiquidation,
      removed,
      unverified,
      alphanumeric,
      hygieneTotal,
      held: context.available ? held : null,
      heldCurrent: context.available ? heldCurrent : null,
      heldKisStale: context.available ? heldKisStale : null,
      unheld: context.available ? unheld : null,
      strategy: context.available ? strategy : null,
      journal: context.available ? journal : null,
      openOrder: context.available ? openOrder : null,
    },
    sectors,
    unassignedSectorCount,
    concentration,
    groups,
  };
}

/** 관심종목 관제 HUD 카드 항목. */
export interface WatchlistHudCard {
  id: 'saved' | 'quotes' | 'hygiene' | 'account';
  label: string;
  sourceLabel: string;
  tone: MarketHudTone;
  value: string;
  sub: string;
}

/** 관심종목 전용 4카드 관제 HUD를 생성한다. */
export function buildWatchlistHudCards(input: {
  serverConfirmed: boolean;
  available: boolean;
  loadingMaster: boolean;
  masterError: boolean;
  validServerNow: number | null;
  visible: boolean;
  master: MasterOverview;
  pageQuality: PageQuoteQuality;
  radar: WatchlistRadarSummary;
  context: WatchlistAccountContext;
}): WatchlistHudCard[] {
  const {
    serverConfirmed,
    available,
    loadingMaster,
    masterError,
    validServerNow,
    visible,
    master,
    pageQuality,
    radar,
    context,
  } = input;

  // 1) 저장 현황 · 마스터 정합성
  const savedCard: WatchlistHudCard = (() => {
    if (!serverConfirmed) {
      return {
        id: 'saved',
        label: '관심종목 저장 · 정합성',
        sourceLabel: '최초 연결 전',
        tone: 'neutral',
        value: '저장 목록 미확인',
        sub: '로컬 서버 첫 응답 전 · 프리뷰 목록을 저장값으로 표시하지 않습니다',
      };
    }
    if (loadingMaster && master.totalInstruments === 0) {
      return {
        id: 'saved',
        label: '관심종목 저장 · 정합성',
        sourceLabel: '마스터 확인 중',
        tone: 'neutral',
        value: `저장 ${context.watchlistSet.size}종목 · 마스터 확인 중`,
        sub: 'KOSPI · KOSDAQ 공개 종목 마스터와 대조 중입니다',
      };
    }
    const masterTag = masterError
      ? '마스터 오류'
      : validServerNow === null
        ? '신선도 미확인'
        : master.masterOld
          ? '마스터 24h 경과'
          : master.masterComplete
            ? '마스터 정상'
            : '마스터 부분수집';
    const tone: MarketHudTone = masterError || radar.caution.removed > 0 || radar.caution.unverified > 0
      ? 'warn'
      : master.masterComplete && !master.masterOld
        ? 'ok'
        : 'neutral';
    return {
      id: 'saved',
      label: '관심종목 저장 · 정합성',
      sourceLabel: masterTag,
      tone,
      value: `저장 ${radar.totalSaved ?? 0}종목 (활성 ${radar.activeCount} · 제외 ${radar.caution.removed} · 미확인 ${radar.caution.unverified})`,
      sub: `KOSPI ${radar.kospiCount} · KOSDAQ ${radar.kosdaqCount} · ETF ${radar.etfCount}`,
    };
  })();

  // 2) 현재 페이지 시세 수신 품질 · 브레드스
  const quotesCard: WatchlistHudCard = (() => {
    const autoLabel = !serverConfirmed ? '조회 대기' : visible ? '15초 자동 갱신' : '숨김 중단';
    if (!serverConfirmed) {
      return {
        id: 'quotes',
        label: '현재 페이지 시세 품질',
        sourceLabel: autoLabel,
        tone: 'neutral',
        value: '시세 조회 전',
        sub: '서버 연결 확인 후 현재 페이지 활성 최대 8종목만 순차 조회합니다',
      };
    }
    if (pageQuality.targetCount === 0) {
      return {
        id: 'quotes',
        label: '현재 페이지 시세 품질',
        sourceLabel: autoLabel,
        tone: 'neutral',
        value: pageQuality.excludedCount > 0 ? `조회 대상 없음 (제외·미확인 ${pageQuality.excludedCount})` : '표시 종목 없음',
        sub: '제외·미확인 관심종목은 시세 조회 0건으로 자동 차단됩니다',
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

  // 3) 위생 · 섹터 편중 경보 (마스터 기준 vs 수신 시세 기준 구분 명시)
  const hygieneCard: WatchlistHudCard = (() => {
    if (!serverConfirmed) {
      return {
        id: 'hygiene',
        label: '위생 · 섹터 편중 점검',
        sourceLabel: '마스터 기준',
        tone: 'neutral',
        value: '점검 대기',
        sub: '서버 연결 후 마스터 기준 주의·제외·미확인·영문코드와 섹터 편중을 점검합니다',
      };
    }
    const masterCaution = radar.caution.masterHalted + radar.caution.masterLiquidation;
    const quoteCaution = radar.caution.quoteHalted + radar.caution.quoteLiquidation;
    const tone: MarketHudTone = masterCaution > 0 || quoteCaution > 0
      ? 'danger'
      : radar.caution.removed > 0 || radar.caution.unverified > 0 || radar.concentration.level === 'concentrated'
        ? 'warn'
        : 'ok';
    const concText = radar.concentration.topSector
      ? `최대 섹터 ${radar.concentration.topSector} ${radar.concentration.topSectorSharePct.toFixed(1)}%`
      : '섹터 편중 없음';
    return {
      id: 'hygiene',
      label: '위생 · 섹터 편중 점검',
      sourceLabel: '마스터·시세 분리',
      tone,
      value: `위생 점검 ${radar.caution.hygieneTotal}건 · ${concText}`,
      sub: `마스터 주의 ${masterCaution} (정지 ${radar.caution.masterHalted} · 정리 ${radar.caution.masterLiquidation}) · 시세 정지/정리 ${quoteCaution} · 영문 ${radar.caution.alphanumeric}`,
    };
  })();

  // 4) 보유 · 전략 · 일지 · 미체결 연계
  const accountCard: WatchlistHudCard = (() => {
    if (!serverConfirmed || !available) {
      return {
        id: 'account',
        label: '보유 · 전략 · 일지 · 미체결',
        sourceLabel: !serverConfirmed ? '최초 연결 전' : '로컬 오프라인',
        tone: 'neutral',
        value: '미확인',
        sub: !serverConfirmed
          ? '최초 서버 연결 전 · 보유·전략·매매일지·KIS 미체결 연계 미확인'
          : '로컬 서버 오프라인 · 보유·전략·매매일지·KIS 미체결 연계 미확인',
      };
    }
    const isStaleKis = context.kisFreshness.freshness === 'stale-previous';
    const heldCurrent = radar.caution.heldCurrent ?? 0;
    const heldKisStale = radar.caution.heldKisStale ?? 0;
    const strategyCount = radar.caution.strategy ?? 0;
    const journalCount = radar.caution.journal ?? 0;
    const openOrderCount = radar.caution.openOrder ?? 0;

    const heldText = isStaleKis && heldKisStale > 0
      ? `최신 보유 ${heldCurrent} (KIS 이전 ${heldKisStale})`
      : `보유 ${heldCurrent}`;
    const tone: MarketHudTone = isStaleKis
      ? 'warn'
      : context.kisFreshness.isCurrent || heldCurrent > 0
        ? 'ok'
        : 'neutral';
    const openOrderText = context.kisOpenOrdersObserved
      ? `${openOrderCount}종목 (관측 ${context.kisOpenOrdersObservedAtKst ?? '시각 미확인'})`
      : '조회 전';
    return {
      id: 'account',
      label: '보유 · 전략 · 일지 · 미체결',
      sourceLabel: context.kisFreshness.isCurrent ? '로컬 · KIS 최신' : isStaleKis ? 'KIS 이전 잔고' : '로컬 정상',
      tone,
      value: `${heldText} · 후보 ${radar.caution.unheld ?? 0} · 전략 ${strategyCount}`,
      sub: `매매일지 ${journalCount}종목 · KIS 미체결 ${openOrderText} · ${isStaleKis ? 'KIS 이전 잔고(최신 아님)' : `KIS ${context.kisFreshness.phaseLabel}`}`,
    };
  })();

  return [savedCard, quotesCard, hygieneCard, accountCard];
}

/** 현재 페이지 시세 펄스 비교 항목. */
export interface WatchlistPulseItem {
  code: string;
  name: string;
  category: Market | '미확인';
  status: 'fresh' | 'stale' | 'unverified-freshness' | 'failed' | 'pending' | 'excluded';
  statusLabel: string;
  priceText: string;
  change: number | null;
  changeFormatted: { text: string; tone: '' | 'up' | 'down' };
  barWidthPct: number;
  volumeText: string;
  isHeldCurrent: boolean;
  isKisStaleHeld: boolean;
  masterCaution: boolean;
  quoteCaution: boolean;
  excluded: boolean;
}

/**
 * 현재 페이지(최대 8종목) 관심종목의 시세 펄스 비교 스트립 데이터를 계산한다.
 * 최초 연결 전(`!serverConfirmed`)에는 빈 배열을 반환한다.
 */
export function buildWatchlistPulseItems(
  pageRows: readonly MarketRow[],
  quotes: Record<string, QuoteState>,
  validServerNow: number | null,
  context: WatchlistAccountContext,
): WatchlistPulseItem[] {
  if (!context.serverConfirmed || pageRows.length === 0) return [];

  let maxAbsChange = 0;
  for (const row of pageRows) {
    if (isRemovedRow(row) || isUnverifiedRow(row)) continue;
    const q = quotes[row.code]?.quote;
    if (q && Number.isFinite(q.change)) {
      const abs = Math.abs(normalizeSignedZero(q.change));
      if (abs > maxAbsChange) maxAbsChange = abs;
    }
  }
  const scaleBase = Math.max(maxAbsChange, 1);

  return pageRows.map(row => {
    const excluded = isRemovedRow(row) || isUnverifiedRow(row);
    const state = excluded ? undefined : quotes[row.code];
    const quote = state?.quote;

    let status: WatchlistPulseItem['status'] = 'pending';
    let statusLabel = '미수신';
    if (isUnverifiedRow(row)) {
      status = 'excluded';
      statusLabel = '마스터 미확인';
    } else if (isRemovedRow(row)) {
      status = 'excluded';
      statusLabel = '마스터 제외';
    } else if (!quote) {
      status = state?.error ? 'failed' : 'pending';
      statusLabel = state?.error ? '조회 실패' : '미수신';
    } else if (state?.error) {
      status = 'stale';
      statusLabel = '지연 · 갱신 실패';
    } else {
      const receivedMs = parseIsoMs(quote.receivedAt);
      if (validServerNow === null || receivedMs === null) {
        status = 'unverified-freshness';
        statusLabel = '신선도 미확인';
      } else if (validServerNow - receivedMs >= MARKET_STALE_MS) {
        status = 'stale';
        statusLabel = '지연';
      } else {
        status = 'fresh';
        statusLabel = '수신 완료';
      }
    }

    const normalizedChange = quote && Number.isFinite(quote.change) ? normalizeSignedZero(quote.change) : null;
    const changeFormatted = normalizedChange !== null
      ? formatSignedPct(normalizedChange, '0.00%')
      : { text: '—', tone: '' as const };
    const barWidthPct = normalizedChange === null || normalizedChange === 0
      ? 0
      : Math.min(100, Math.max(8, Math.round((Math.abs(normalizedChange) / scaleBase) * 100)));

    return {
      code: row.code,
      name: row.name,
      category: rowCategory(row),
      status,
      statusLabel,
      priceText: quote ? `${won(quote.price)}원` : '—',
      change: normalizedChange,
      changeFormatted,
      barWidthPct,
      volumeText: quote?.volume !== undefined ? `${won(quote.volume)}주` : '—',
      isHeldCurrent: context.available && context.currentHeldCodes.has(row.code),
      isKisStaleHeld: context.available && context.kisStaleHeldCodes.has(row.code) && !context.currentHeldCodes.has(row.code),
      masterCaution: !excluded && Boolean(row.tradingHalted || row.liquidation),
      quoteCaution: !excluded && Boolean(quote?.stopped || quote?.liquidation),
      excluded,
    };
  });
}

/**
 * 저장된 관심종목 코드만 화이트리스트 정규식(`/^[0-9A-Z]{6}$/`)으로 정제해 단방향 복사 문자열을 생성한다.
 * 최초 서버 연결 전(`!serverConfirmed`)에는 프리뷰 코드를 노출하지 않고 빈 문자열을 반환한다.
 */
export function formatWatchlistCodeList(
  watchlist: readonly string[],
  serverConfirmed: boolean,
): string {
  if (!serverConfirmed) return '';
  const uniqueSafe: string[] = [];
  const seen = new Set<string>();
  for (const code of watchlist) {
    if (typeof code !== 'string') continue;
    const normalized = code.trim().toUpperCase();
    if (!/^[0-9A-Z]{6}$/.test(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    uniqueSafe.push(normalized);
  }
  return uniqueSafe.join(', ');
}

/**
 * 관심종목 로컬 진단 스냅샷 화이트리스트 JSON 계약(단방향 내보내기 전용).
 * 비밀값·토큰·계좌번호·주문번호(`brokerId`·`requestId`)·자유 오류 원문·매매일지 본문(`journal.text`)·검색 원문을 0바이트 제외한다.
 */
export interface WatchlistDiagnosticPayload {
  schema: 'gon-stock03.watchlist-diagnostic.v1';
  snapshotState: 'live' | 'stale-offline' | 'unobserved';
  exportedAtKst: string;
  clockValid: boolean;
  available: boolean;
  serverConfirmed: boolean;
  watchlist: {
    savedCount: number | null;
    codes: string[];
    activeCount: number | null;
    kospiCount: number | null;
    kosdaqCount: number | null;
    etfCount: number | null;
    removedCount: number | null;
    unverifiedCount: number | null;
    masterHaltedCount: number | null;
    masterLiquidationCount: number | null;
    quoteHaltedCount: number | null;
    quoteLiquidationCount: number | null;
    alphanumericCount: number | null;
    hygieneTotal: number | null;
    sectorConcentrationLevel: WatchlistSectorConcentration['level'] | 'unknown';
    topSectorSharePct: number | null;
    sectorCount: number | null;
  };
  master: {
    loading: boolean;
    hasMasterError: boolean;
    complete: boolean;
    stale24h: boolean | null;
    totalInstruments: number;
    removedCount: number;
    sources: MasterOverview['sources'];
  };
  currentView: {
    marketFilter: '전체' | 'KOSPI' | 'KOSDAQ' | 'ETF';
    focusFilter: WatchlistFocusFilter;
    groupFilter: string;
    sectorFilterActive: boolean;
    searchQueryActive: boolean;
    sortBy: WatchlistSortBy;
    filteredCount: number;
    page: number;
    totalPages: number;
    visible: boolean;
    reading: boolean;
  };
  pageQuotes: PageQuoteQuality;
  accounts: {
    localStatusPhase: DataStatus['phase'] | 'unknown';
    heldInWatchlistCount: number | null;
    heldCurrentInWatchlistCount: number | null;
    unheldInWatchlistCount: number | null;
    strategyLinkedInWatchlistCount: number | null;
    journalLinkedInWatchlistCount: number | null;
    kisOpenOrdersInWatchlistCount: number | null;
    kis: {
      isCurrent: boolean;
      freshness: 'current' | 'stale-previous';
      phase: DataStatus['phase'];
      lastSuccessAtKst: string;
      holdingsInWatchlistCount: number;
    } | null;
  };
  securityBoundary: {
    whitelistOnly: true;
    oneWayExportOnly: true;
    excludedCategories: readonly (typeof WATCHLIST_DIAGNOSTIC_EXCLUDED_CATEGORIES)[number][];
  };
}

const VALID_MARKET_FILTERS = new Set(['전체', 'KOSPI', 'KOSDAQ', 'ETF']);

/** 관심종목 로컬 진단 스냅샷 입력. */
export interface WatchlistDiagnosticInput {
  serverConfirmed: boolean;
  available: boolean;
  hasObservedSnapshot: boolean;
  validServerNow: number | null;
  status: DataStatus;
  loadingMaster: boolean;
  masterError: boolean;
  watchlist: readonly string[];
  master: MasterOverview;
  pageQuality: PageQuoteQuality;
  radar: WatchlistRadarSummary;
  context: WatchlistAccountContext;
  marketFilter: string;
  focusFilter: WatchlistFocusFilter;
  groupFilter: string;
  sectorFilter: string;
  searchQuery: string;
  sortBy: WatchlistSortBy;
  filteredCount: number;
  currentPage: number;
  lastPage: number;
  visible: boolean;
  reading: boolean;
}

/**
 * 화이트리스트 필드만으로 관심종목 로컬 진단 JSON 페이로드를 생성한다.
 * 최초 연결 전(`!serverConfirmed`)에는 저장 목록을 `null`/`[]`로 분리하고,
 * 오프라인(`!available`)에는 계좌·전략·일지·미체결 집계를 `null`/`"unknown"`으로 분리한다.
 */
export function buildWatchlistDiagnosticPayload(
  input: WatchlistDiagnosticInput,
): WatchlistDiagnosticPayload {
  const live = input.available && input.serverConfirmed;
  const snapshotState: WatchlistDiagnosticPayload['snapshotState'] = live
    ? 'live'
    : input.hasObservedSnapshot
      ? 'stale-offline'
      : 'unobserved';

  const marketFilter = (VALID_MARKET_FILTERS.has(input.marketFilter)
    ? input.marketFilter
    : '전체') as WatchlistDiagnosticPayload['currentView']['marketFilter'];

  const safeCodes = input.serverConfirmed
    ? formatWatchlistCodeList(input.watchlist, true).split(', ').filter(Boolean)
    : [];

  const kisHoldingsInWatchlist = input.serverConfirmed
    ? safeCodes.filter(code => input.context.kisHeldCodes.has(code)).length
    : 0;

  const kisSummary = live && input.context.kisFreshness.hasBalance && input.context.kisFreshness.phase !== 'unknown'
    ? {
      isCurrent: input.context.kisFreshness.isCurrent,
      freshness: (input.context.kisFreshness.isCurrent ? 'current' : 'stale-previous') as 'current' | 'stale-previous',
      phase: input.context.kisFreshness.phase,
      lastSuccessAtKst: input.context.kisFreshness.lastSuccessAtKst,
      holdingsInWatchlistCount: kisHoldingsInWatchlist,
    }
    : null;

  return {
    schema: 'gon-stock03.watchlist-diagnostic.v1',
    snapshotState,
    exportedAtKst: formatServerNowKst(input.validServerNow),
    clockValid: input.validServerNow !== null,
    available: live,
    serverConfirmed: input.serverConfirmed,
    watchlist: input.serverConfirmed
      ? {
        savedCount: input.radar.totalSaved ?? safeCodes.length,
        codes: safeCodes,
        activeCount: input.radar.activeCount,
        kospiCount: input.radar.kospiCount,
        kosdaqCount: input.radar.kosdaqCount,
        etfCount: input.radar.etfCount,
        removedCount: input.radar.caution.removed,
        unverifiedCount: input.radar.caution.unverified,
        masterHaltedCount: input.radar.caution.masterHalted,
        masterLiquidationCount: input.radar.caution.masterLiquidation,
        quoteHaltedCount: input.radar.caution.quoteHalted,
        quoteLiquidationCount: input.radar.caution.quoteLiquidation,
        alphanumericCount: input.radar.caution.alphanumeric,
        hygieneTotal: input.radar.caution.hygieneTotal,
        sectorConcentrationLevel: input.radar.concentration.level,
        topSectorSharePct: input.radar.concentration.topSector ? input.radar.concentration.topSectorSharePct : null,
        sectorCount: input.radar.sectors.length,
      }
      : {
        savedCount: null,
        codes: [],
        activeCount: null,
        kospiCount: null,
        kosdaqCount: null,
        etfCount: null,
        removedCount: null,
        unverifiedCount: null,
        masterHaltedCount: null,
        masterLiquidationCount: null,
        quoteHaltedCount: null,
        quoteLiquidationCount: null,
        alphanumericCount: null,
        hygieneTotal: null,
        sectorConcentrationLevel: 'unknown',
        topSectorSharePct: null,
        sectorCount: null,
      },
    master: {
      loading: input.loadingMaster,
      hasMasterError: input.masterError,
      complete: input.master.masterComplete,
      stale24h: input.master.stale24h,
      totalInstruments: input.master.totalInstruments,
      removedCount: input.master.removedCount,
      sources: input.master.sources.map(src => ({ ...src })),
    },
    currentView: {
      marketFilter,
      focusFilter: input.focusFilter,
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
      heldInWatchlistCount: live ? input.radar.caution.held : null,
      heldCurrentInWatchlistCount: live ? input.radar.caution.heldCurrent : null,
      unheldInWatchlistCount: live ? input.radar.caution.unheld : null,
      strategyLinkedInWatchlistCount: live ? input.radar.caution.strategy : null,
      journalLinkedInWatchlistCount: live ? input.radar.caution.journal : null,
      kisOpenOrdersInWatchlistCount: live && input.context.kisOpenOrdersObserved ? input.radar.caution.openOrder : null,
      kis: kisSummary,
    },
    securityBoundary: {
      whitelistOnly: true,
      oneWayExportOnly: true,
      excludedCategories: [...WATCHLIST_DIAGNOSTIC_EXCLUDED_CATEGORIES],
    },
  };
}

/** 화이트리스트 관심종목 진단 페이로드로부터 민감정보·일지 본문·오류 원문 0바이트 Markdown 요약을 생성한다. */
export function buildWatchlistDiagnosticMarkdown(payload: WatchlistDiagnosticPayload): string {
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

  const savedLine = !payload.serverConfirmed
    ? '- 관심종목 저장 현황: 미확인 (최초 서버 연결 전 · 프리뷰 목록 미집계)'
    : `- 관심종목 저장 현황: 총 ${payload.watchlist.savedCount}종목 (활성 ${payload.watchlist.activeCount} · KOSPI ${payload.watchlist.kospiCount} · KOSDAQ ${payload.watchlist.kosdaqCount} · ETF ${payload.watchlist.etfCount} · 제외 ${payload.watchlist.removedCount} · 미확인 ${payload.watchlist.unverifiedCount})`;

  const codeLine = !payload.serverConfirmed
    ? '- 관심종목 코드: 미확인'
    : payload.watchlist.codes.length > 0
      ? `- 관심종목 코드: ${payload.watchlist.codes.join(', ')}`
      : '- 관심종목 코드: 없음';

  const hygieneLine = !payload.serverConfirmed
    ? '- 위생·편중 점검: 미확인'
    : `- 위생·편중 점검: 마스터 기준 거래정지 ${payload.watchlist.masterHaltedCount}건·정리매매 ${payload.watchlist.masterLiquidationCount}건 / 수신 시세 기준 정지 ${payload.watchlist.quoteHaltedCount}건·정리매매 ${payload.watchlist.quoteLiquidationCount}건 / 제외 ${payload.watchlist.removedCount}건·미확인 ${payload.watchlist.unverifiedCount}건·영문코드 ${payload.watchlist.alphanumericCount}건 · 섹터 ${payload.watchlist.sectorCount}종 (최대 비중 ${payload.watchlist.topSectorSharePct !== null ? `${payload.watchlist.topSectorSharePct.toFixed(1)}%` : '없음'})`;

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
    ? '- 보유·전략·일지·미체결 연계: 미확인 (로컬 서버 오프라인 또는 미연결)'
    : `- 보유·전략·일지·미체결 연계: 보유 ${payload.accounts.heldInWatchlistCount}종목(최신 ${payload.accounts.heldCurrentInWatchlistCount}) · 미보유 후보 ${payload.accounts.unheldInWatchlistCount}종목 · 전략 ${payload.accounts.strategyLinkedInWatchlistCount}종목 · 매매일지 ${payload.accounts.journalLinkedInWatchlistCount}종목(본문 제외) · KIS 미체결 ${payload.accounts.kisOpenOrdersInWatchlistCount !== null ? `${payload.accounts.kisOpenOrdersInWatchlistCount}종목` : '조회 전'}`;

  const kisLine = !payload.available
    ? '- KIS 모의 계좌: 미확인'
    : payload.accounts.kis
      ? payload.accounts.kis.isCurrent
        ? `- KIS 모의 계좌: 관심종목 내 보유 ${payload.accounts.kis.holdingsInWatchlistCount}종목 (최신 전체 성공, 기준 ${payload.accounts.kis.lastSuccessAtKst})`
        : `- KIS 모의 계좌 [이전 전체 성공값 · 최신 아님, 기준 ${payload.accounts.kis.lastSuccessAtKst}]: 관심종목 내 보유 ${payload.accounts.kis.holdingsInWatchlistCount}종목 (단계 ${DATA_PHASE_LABELS[payload.accounts.kis.phase]})`
      : '- KIS 모의 계좌: 잔고 조회 전';

  return [
    '# GON Stock 관심종목 진단 요약',
    `- 스냅샷 상태: ${snapshotLabel}`,
    `- 생성 기준 시각 (KST): ${payload.exportedAtKst}`,
    savedLine,
    codeLine,
    hygieneLine,
    `- 종목 마스터: 총 ${won(payload.master.totalInstruments)}종목 · 완전성 ${payload.master.complete ? '완료' : '미완료'} · 신선도 ${staleText}`,
    ...sourceLines,
    `- 현재 페이지 시세: 대상 ${payload.pageQuotes.targetCount}종목 중 수신 ${payload.pageQuotes.receivedCount} (신선 ${payload.pageQuotes.freshCount} · 신선도 미확인 ${payload.pageQuotes.unverifiedFreshnessCount} · 지연 ${payload.pageQuotes.staleCount} · 실패 ${payload.pageQuotes.failedCount} · 제외 ${payload.pageQuotes.excludedCount}) · 상승 ${payload.pageQuotes.risingCount}/보합 ${payload.pageQuotes.flatCount}/하락 ${payload.pageQuotes.fallingCount}${quoteErrorSummary}`,
    `- 관심종목 화면 상태: 시장 ${payload.currentView.marketFilter} · 페이지 ${payload.currentView.page}/${payload.currentView.totalPages} · 표시 ${won(payload.currentView.filteredCount)}개 · 자동 갱신 ${payload.currentView.visible ? '활성' : '숨김 중단'}`,
    accountLine,
    kisLine,
    '- 읽기·쓰기 경계: 진입·검색·고급 필터·정렬·도움말·빠른 추가 메모리 검색·관제 워크벤치·로컬 백업은 서버 상태 무변경 · 자동 조회는 현재 페이지 활성 최대 8종목 POST /api/market/quote 조회 전용 · 상태 변경은 명시 클릭의 POST /api/watchlist, POST /api/data/master/refresh 2종',
    '- 보안 경계: 단방향 내보내기 전용 · 화이트리스트 필드만 직렬화 (비밀값·토큰·계좌번호·주문번호(brokerId·requestId)·자유 오류 원문·매매일지 본문·검색 원문 제외)',
  ].join('\n');
}
