import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowRight,
  BookOpen,
  Check,
  ChevronRight,
  Clock,
  Copy,
  Download,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Star,
  Undo2,
  X,
} from 'lucide-react';
import { useServerNow, useWorkbench } from '../context';
import { Badge, Change, Empty, Panel } from '../components/ui';
import { MarketHelpPanel } from '../components/MarketHelpPanel';
import { WatchlistHelpPanel } from '../components/WatchlistHelpPanel';
import { WatchlistQuickAdd } from '../components/WatchlistQuickAdd';
import { WatchlistLowerWorkbench } from '../components/WatchlistLowerWorkbench';
import { won, type KisQuote } from '../../shared/model';
import {
  MARKET_PAGE_SIZE,
  MARKET_REFRESH_MS,
  MARKET_STALE_MS,
  masterDataSchema,
  masterSourceLabel,
  marketQuoteSchema,
  type MasterDataSnapshot,
} from '../../shared/market-data';
import {
  MARKET_SORT_OPTIONS,
  MARKET_STATUS_OPTIONS,
  QUOTE_ERROR_KIND_LABELS,
  buildAccountCodeContext,
  buildMarketDiagnosticMarkdown,
  buildMarketDiagnosticPayload,
  buildMarketHudCards,
  computeDailyPriceBand,
  computeMarketRadar,
  computeMasterOverview,
  computePageQuoteQuality,
  countActiveAdvancedControls,
  filterAndSortMarketRows,
  formatIsoKst,
  formatSecurityGroup,
  formatServerFileStamp,
  formatServerNowKst,
  getValidServerNow,
  isNumericSixCode,
  isQuoteSortBy,
  isRemovedRow,
  isRowHalted,
  isRowLiquidation,
  isUnverifiedRow,
  normalizeSignedZero,
  parseIsoMs,
  rowCategory,
  sortPageRowsByQuote,
  type MarketRow,
  type MarketSortBy,
  type MarketStatusFilter,
  type QuoteErrorKind,
  type QuoteState,
} from './market-explorer-helpers';
import {
  EMPTY_WATCHLIST_CONTEXT,
  EMPTY_WATCHLIST_RADAR,
  WATCHLIST_FOCUS_OPTIONS,
  WATCHLIST_SORT_OPTIONS,
  buildWatchlistAccountContext,
  buildWatchlistDiagnosticMarkdown,
  buildWatchlistDiagnosticPayload,
  buildWatchlistHudCards,
  buildWatchlistPulseItems,
  canRestoreRemovedWatchlistRow,
  computeHoldingGap,
  computeWatchlistRadar,
  countActiveWatchlistControls,
  filterAndSortWatchlistRows,
  formatWatchlistCodeList,
  type WatchlistFocusFilter,
  type WatchlistSortBy,
} from './watchlist-helpers';

import './market-explorer.css';
import './watchlist.css';

const markets = ['전체', 'KOSPI', 'KOSDAQ', 'ETF'];
const EMPTY_WATCHLIST_ROWS: MarketRow[] = [];

/** 브라우저 내부에서만 로컬 진단 백업 파일을 내려받는다(서버 쓰기 호출 0건). */
function downloadLocalFile(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** `/watchlist` 상세 전용 종목코드 복사 위젯. */
function CopyStockCode({ code }: { code: string }) {
  const [result, setResult] = useState<'idle' | 'copied' | 'error'>('idle');
  async function copy() {
    setResult('idle');
    try {
      await navigator.clipboard.writeText(code);
      setResult('copied');
    } catch {
      setResult('error');
    }
  }
  return <div>
    <button type="button" className="button secondary" onClick={copy}>종목코드 복사</button>
    {result === 'copied' && <p role="status">종목코드 {code}를 복사했습니다.</p>}
    {result === 'error' && <p role="alert">종목코드 복사에 실패했습니다. {code}를 직접 복사하세요.</p>}
  </div>;
}

/**
 * 시장 탐색(`/market`) 및 나의 관심종목(`/watchlist`, `watchOnly=true`) 공유 탐색기.
 * `/market`에서는 4탭 WAI-ARIA 도움말, 기본 접힘 고급 필터·정렬, 종목 상세 가격 밴드·계좌 맥락,
 * 하단 관제 HUD·주의/섹터 레이더·마스터/시세 진단 허브·로컬 진단 스냅샷 백업을 제공한다.
 */
export function MarketExplorer({ watchOnly = false }: { watchOnly?: boolean }) {
  const { state, act, busy, available, server, status, connection, paperRisk } = useWorkbench();
  const serverNow = useServerNow();
  const serverConfirmed = Boolean(server);
  const watchlist = useMemo(() => (server ? state.watchlist : []), [state.watchlist, server?.instanceId]);
  const [data, setData] = useState<MasterDataSnapshot>({ instruments: [], removed: [], sources: [] });
  const [saveError, setSaveError] = useState('');
  const [masterError, setMasterError] = useState('');
  const [loadingMaster, setLoadingMaster] = useState(true);
  const masterRequest = useRef<AbortController | null>(null);
  const [urlView, setUrlView] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [view, setView] = useState(() => new URLSearchParams(urlView));

  useLayoutEffect(() => {
    function syncLocation() {
      const latest = new URLSearchParams(window.location.search);
      setView(current => (current.toString() === latest.toString() ? current : latest));
    }
    syncLocation();
    // A fast Back can return to the same router snapshot while the detail is still open locally.
    window.addEventListener('popstate', syncLocation);
    return () => window.removeEventListener('popstate', syncLocation);
  }, [urlView]);

  const search = view.get('q') ?? '';
  const selected = view.get('detail');
  const market = markets.find(value => value === view.get('market')) ?? '전체';
  const requestedPage = Number(view.get('page'));
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage - 1 : 0;
  const searchInput = useRef<HTMLInputElement>(null);
  const [quotes, setQuotes] = useState<Record<string, QuoteState>>({});
  const detailSection = useRef<HTMLElement | null>(null);
  const [visible, setVisible] = useState(document.visibilityState === 'visible');
  const [refresh, setRefresh] = useState(0);
  const [reading, setReading] = useState(false);

  // 순수 React 로컬 UI 상태 (URL·서버 쓰기 없음)
  const [helpOpen, setHelpOpen] = useState(false);
  const helpPanelId = useId();
  const helpToggleRef = useRef<HTMLButtonElement>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filterDrawerId = useId();
  const [statusFilter, setStatusFilter] = useState<MarketStatusFilter>('all');
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [sectorFilter, setSectorFilter] = useState<string>('all');
  const [sortBy, setSortBy] = useState<MarketSortBy>('default');
  const backupDetailsRef = useRef<HTMLDetailsElement>(null);
  const [backupFeedback, setBackupFeedback] = useState('');

  // `/watchlist` 전용 순수 React 로컬 UI 상태 (URL·서버 쓰기 없음)
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const quickAddDrawerId = useId();
  const quickAddToggleRef = useRef<HTMLButtonElement>(null);
  const [wlFocusFilter, setWlFocusFilter] = useState<WatchlistFocusFilter>('all');
  const [wlGroupFilter, setWlGroupFilter] = useState<string>('all');
  const [wlSectorFilter, setWlSectorFilter] = useState<string>('all');
  const [wlSortBy, setWlSortBy] = useState<WatchlistSortBy>('default');
  const [lastRemoved, setLastRemoved] = useState<{
    code: string;
    name: string;
    reason: 'active' | 'removed' | 'unverified';
    canRestore: boolean;
    restoreFailed?: boolean;
  } | null>(null);
  const restoreFocusCode = useRef<string | null>(null);
  const undoDismissRef = useRef<HTMLButtonElement>(null);
  const watchlistBackupDetailsRef = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    setHelpOpen(false);
    setFiltersOpen(false);
    setQuickAddOpen(false);
    setLastRemoved(null);
    restoreFocusCode.current = null;
    setBackupFeedback('');
  }, [watchOnly]);

  useEffect(() => {
    if (!lastRemoved) return;
    if (!serverConfirmed || watchlist.includes(lastRemoved.code)) {
      setLastRemoved(null);
    }
  }, [lastRemoved, serverConfirmed, watchlist]);

  useEffect(() => {
    if (lastRemoved?.restoreFailed && document.activeElement === document.body) {
      (undoDismissRef.current ?? searchInput.current)?.focus();
    }
  }, [lastRemoved?.restoreFailed]);

  useEffect(() => {
    if (!backupFeedback) return;
    const timer = window.setTimeout(() => setBackupFeedback(''), 5000);
    return () => window.clearTimeout(timer);
  }, [backupFeedback]);

  // 엄격한 serverNow 단조 시계 가드 (Date.now / 무인자 new Date 호출 0회)
  const validServerNow = getValidServerNow(serverNow);

  const accountContext = useMemo(
    () => buildAccountCodeContext(available, state, connection, watchlist),
    [available, state, connection, watchlist],
  );
  const watchlistContext = useMemo(
    () => (watchOnly
      ? buildWatchlistAccountContext(available, serverConfirmed, state, connection, paperRisk, watchlist)
      : EMPTY_WATCHLIST_CONTEXT),
    [watchOnly, available, serverConfirmed, state, connection, paperRisk, watchlist],
  );

  const query = search.trim().toLocaleUpperCase('ko-KR');
  const waitingForWatchMaster = watchOnly && loadingMaster && !data.sources.length && !data.instruments.length && !data.removed.length;

  const effectiveStatusFilter: MarketStatusFilter = watchOnly ? 'all' : statusFilter;
  const effectiveGroupFilter = watchOnly ? wlGroupFilter : groupFilter;
  const effectiveSectorFilter = watchOnly ? wlSectorFilter : sectorFilter;
  const effectiveSortBy: MarketSortBy = watchOnly ? wlSortBy : sortBy;

  const rawWatchlistRows = useMemo<MarketRow[]>(() => {
    if (!watchOnly || waitingForWatchMaster || !serverConfirmed) return EMPTY_WATCHLIST_ROWS;
    const masterRows: MarketRow[] = [...data.instruments, ...data.removed];
    const saved = new Set(watchlist);
    const knownCodes = new Set(masterRows.map(row => row.code));
    return [
      ...masterRows.filter(row => saved.has(row.code)),
      ...[...saved]
        .filter(code => !knownCodes.has(code))
        .map(code => ({ code, name: state.instruments.find(row => row.code === code)?.name ?? code, unverified: true as const })),
    ];
  }, [watchOnly, waitingForWatchMaster, serverConfirmed, data, watchlist, state.instruments]);

  const filtered = useMemo(() => {
    if (waitingForWatchMaster) return [];
    if (watchOnly) {
      return filterAndSortWatchlistRows(
        rawWatchlistRows,
        {
          market,
          query: search,
          focusFilter: wlFocusFilter,
          groupFilter: wlGroupFilter,
          sectorFilter: wlSectorFilter,
          sortBy: wlSortBy,
          includeExtendedSearch: true,
        },
        watchlistContext,
      );
    }

    const masterRows: MarketRow[] = [...data.instruments, ...data.removed];
    return filterAndSortMarketRows(
      masterRows,
      {
        market,
        query: search,
        statusFilter: effectiveStatusFilter,
        groupFilter: effectiveGroupFilter,
        sectorFilter: effectiveSectorFilter,
        sortBy: effectiveSortBy,
        includeExtendedSearch: true,
      },
      accountContext,
    );
  }, [
    waitingForWatchMaster,
    watchOnly,
    rawWatchlistRows,
    data,
    market,
    search,
    wlFocusFilter,
    wlGroupFilter,
    wlSectorFilter,
    wlSortBy,
    watchlistContext,
    effectiveStatusFilter,
    effectiveGroupFilter,
    effectiveSectorFilter,
    effectiveSortBy,
    accountContext,
  ]);

  const lastPage = Math.max(0, Math.ceil(filtered.length / MARKET_PAGE_SIZE) - 1);
  const selectedIndex = selected ? filtered.findIndex(row => row.code === selected) : -1;
  const currentPage = selectedIndex < 0 ? Math.min(page, lastPage) : Math.floor(selectedIndex / MARKET_PAGE_SIZE);
  const pageRows = useMemo(
    () => filtered.slice(currentPage * MARKET_PAGE_SIZE, (currentPage + 1) * MARKET_PAGE_SIZE),
    [filtered, currentPage],
  );
  const codes = useMemo(
    () => pageRows.filter(row => !isRemovedRow(row) && !isUnverifiedRow(row)).map(row => row.code).join(','),
    [pageRows],
  );
  const displayRows = useMemo(
    () => sortPageRowsByQuote(pageRows, effectiveSortBy, quotes),
    [pageRows, effectiveSortBy, quotes],
  );
  const detail = pageRows.find(row => row.code === selected);
  const exactCode = useMemo(
    () => [...data.instruments, ...data.removed].find(row => row.code === query),
    [data, query],
  );

  const masterOverview = useMemo(() => computeMasterOverview(data, validServerNow), [data, validServerNow]);
  const pageQuality = useMemo(() => computePageQuoteQuality(pageRows, quotes, validServerNow), [pageRows, quotes, validServerNow]);
  const radarSummary = useMemo(() => computeMarketRadar(data, accountContext), [data, accountContext]);
  const hudCards = useMemo(
    () => buildMarketHudCards({
      available,
      loadingMaster,
      masterError: Boolean(masterError),
      validServerNow,
      visible,
      master: masterOverview,
      pageQuality,
      radar: radarSummary,
      context: accountContext,
    }),
    [available, loadingMaster, masterError, validServerNow, visible, masterOverview, pageQuality, radarSummary, accountContext],
  );

  const watchlistRadar = useMemo(
    () => (watchOnly ? computeWatchlistRadar(rawWatchlistRows, quotes, watchlistContext) : EMPTY_WATCHLIST_RADAR),
    [watchOnly, rawWatchlistRows, quotes, watchlistContext],
  );
  const watchlistHudCards = useMemo(
    () => (watchOnly
      ? buildWatchlistHudCards({
        serverConfirmed,
        available,
        loadingMaster,
        masterError: Boolean(masterError),
        validServerNow,
        visible,
        master: masterOverview,
        pageQuality,
        radar: watchlistRadar,
        context: watchlistContext,
      })
      : []),
    [watchOnly, serverConfirmed, available, loadingMaster, masterError, validServerNow, visible, masterOverview, pageQuality, watchlistRadar, watchlistContext],
  );
  const watchlistPulseItems = useMemo(
    () => (watchOnly ? buildWatchlistPulseItems(displayRows, quotes, validServerNow, watchlistContext) : []),
    [watchOnly, displayRows, quotes, validServerNow, watchlistContext],
  );

  const activeAdvancedCount = watchOnly
    ? countActiveWatchlistControls({
      focusFilter: wlFocusFilter,
      groupFilter: wlGroupFilter,
      sectorFilter: wlSectorFilter,
      sortBy: wlSortBy,
    })
    : countActiveAdvancedControls({
      statusFilter,
      groupFilter,
      sectorFilter,
      sortBy,
    });
  const hasAdvancedFilter = watchOnly
    ? (wlFocusFilter !== 'all' || wlGroupFilter !== 'all' || wlSectorFilter !== 'all')
    : (statusFilter !== 'all' || groupFilter !== 'all' || sectorFilter !== 'all');
  const masterComplete = masterOverview.masterComplete;
  const masterOld = masterOverview.masterOld;

  const emptyMessage = loadingMaster ? '마스터 확인 후 검색 결과를 판단할 수 있습니다.'
    : masterError ? '마스터 확인 후 검색 결과를 판단할 수 있습니다. 다시 갱신하세요.'
    : watchOnly && exactCode && isRemovedRow(exactCode) && !watchlist.includes(exactCode.code) ? '현재 마스터에서 제외된 종목은 관심종목으로 추가할 수 없습니다.'
    : watchOnly && exactCode && !watchlist.includes(exactCode.code) ? '관심목록에 없는 종목입니다. 시장 탐색에서 추가하세요.'
    : hasAdvancedFilter ? '고급 필터 조건과 일치하는 종목이 없습니다. 필터를 초기화하거나 조건을 바꿔보세요.'
    : !watchOnly && exactCode && isRemovedRow(exactCode) ? '현재 마스터에서 제외된 종목입니다. 전체 필터에서 이전 종목 상세를 확인하세요.'
    : exactCode ? `다른 시장 필터에 있는 종목입니다. 전체 또는 ${rowCategory(exactCode)}를 선택하세요.`
    : masterComplete && /^\d[0-9A-Z]{5}$/.test(query) ? '현재 마스터에 없는 코드입니다. 미등록·상장폐지 여부를 확인하세요. 상장폐지로 단정할 수 없습니다.'
    : !masterComplete ? '전체 마스터를 확인하지 못했습니다. 마스터 갱신 후 다시 확인하세요.'
    : data.instruments.length ? '검색 조건과 시장 필터를 바꿔보세요.' : '마스터 갱신으로 공식 종목 목록을 수집하세요. 예시 가격으로 대체하지 않습니다.';

  function updateView(changes: Record<string, string | null>, replace = true) {
    const next = new URLSearchParams(view);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    if (next.toString() === view.toString()) return;
    setView(next);
    setUrlView(next, {
      replace,
      preventScrollReset: true,
      state: changes.detail ? { marketDetailFromList: !selected || location.state?.marketDetailFromList === true } : null,
    });
  }

  function closeDetail() {
    const trigger = document.getElementById('market-open-' + selected);
    if (location.state?.marketDetailFromList === true) navigate(-1);
    else updateView({ detail: null, page: currentPage ? String(currentPage + 1) : null });
    (trigger ?? searchInput.current)?.focus();
  }

  function focusDetail() {
    detailSection.current?.focus();
    detailSection.current?.scrollIntoView({ block: 'nearest' });
  }

  function openDetail(code: string) {
    if (selected === code) focusDetail();
    else updateView({ detail: code }, Boolean(selected));
  }

  const detailCode = detail?.code;
  const previousDetail = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (detailCode) focusDetail();
    else if (previousDetail.current && document.activeElement === document.body) {
      (document.getElementById('market-open-' + previousDetail.current) ?? searchInput.current)?.focus();
    }
    previousDetail.current = detailCode;
  }, [detailCode]);

  async function loadMaster(update: boolean) {
    masterRequest.current?.abort();
    const controller = new AbortController();
    masterRequest.current = controller;
    setLoadingMaster(true);
    setMasterError('');
    try {
      const response = await fetch(
        update ? '/api/data/master/refresh' : '/api/data/master',
        {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]),
          ...(update ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' }, body: '{}' } : {}),
        },
      );
      if (!response.ok) throw new Error();
      const next = masterDataSchema.parse(await response.json());
      if (controller.signal.aborted) return;
      setData(next);
      if (next.sources.some(source => source.phase === 'error')) {
        setMasterError('마스터 갱신 실패 · 이전 목록을 표시합니다. 연결을 확인하고 다시 갱신하세요.');
      }
    } catch {
      if (!controller.signal.aborted) {
        setMasterError('종목 마스터를 불러오지 못했습니다. 이전 목록이 있으면 보존합니다. 다시 갱신하세요.');
      }
    } finally {
      if (!controller.signal.aborted) setLoadingMaster(false);
    }
  }

  useEffect(() => {
    void loadMaster(false);
    const visibility = () => { setVisible(document.visibilityState === 'visible'); };
    document.addEventListener('visibilitychange', visibility);
    return () => {
      masterRequest.current?.abort();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);

  useEffect(() => {
    setReading(false);
    if (!visible || !codes) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const requested = codes.split(',');
    setQuotes(previous => Object.fromEntries(requested.filter(code => previous[code]).map(code => [code, previous[code]])));
    async function read() {
      if (controller.signal.aborted) return;
      setReading(true);
      for (const code of requested) {
        if (controller.signal.aborted) break;
        try {
          const response = await fetch('/api/market/quote', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
            body: JSON.stringify({ code }),
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
          });
          const body = await response.json();
          if (!response.ok) {
            throw new Error(response.status < 500 && typeof body?.error === 'string' ? body.error : '현재가 조회에 실패했습니다. 연결을 확인하세요.');
          }
          const quote = marketQuoteSchema.parse(body?.quote);
          if (quote.code !== code) throw new Error('현재가 응답의 종목코드가 일치하지 않습니다.');
          if (!controller.signal.aborted) setQuotes(previous => ({ ...previous, [code]: { quote } }));
        } catch (error) {
          if (!controller.signal.aborted) {
            setQuotes(previous => ({
              ...previous,
              [code]: {
                quote: previous[code]?.quote,
                error: error instanceof Error && error.name === 'Error' ? error.message : '현재가 응답을 확인하지 못했습니다. 다시 조회하세요.',
              },
            }));
          }
        }
      }
      if (!controller.signal.aborted) {
        setReading(false);
        timer = setTimeout(read, MARKET_REFRESH_MS);
      }
    }
    timer = setTimeout(read, 250);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [codes, visible, refresh]);

  function quoteLabel(row: MarketRow) {
    if (isUnverifiedRow(row)) return '미수신 · 마스터 미확인';
    if (isRemovedRow(row)) return '조회 대상 제외';
    const value = quotes[row.code];
    if (!value?.quote) return value?.error ? '미수신 · 조회 실패' : '미수신';
    if (value.error) return '지연 · 갱신 실패';
    const receivedMs = parseIsoMs(value.quote.receivedAt);
    if (validServerNow === null || receivedMs === null) return '수신 · 신선도 미확인';
    return validServerNow - receivedMs >= MARKET_STALE_MS ? '지연 · 이전 수신값' : '수신 완료';
  }

  function quoteDotTone(row: MarketRow): 'ok' | 'warn' | 'danger' | 'neutral' {
    if (isUnverifiedRow(row) || isRemovedRow(row)) return 'neutral';
    const value = quotes[row.code];
    if (!value?.quote) return value?.error ? 'danger' : 'neutral';
    if (value.error) return 'warn';
    const receivedMs = parseIsoMs(value.quote.receivedAt);
    if (validServerNow === null || receivedMs === null) return 'warn';
    return validServerNow - receivedMs >= MARKET_STALE_MS ? 'warn' : 'ok';
  }

  function tradingLabel(row: MarketRow) {
    if (isUnverifiedRow(row)) return '마스터 갱신 후 확인 필요';
    if (isRemovedRow(row)) return '마스터 제외 · 상장폐지 확인 필요';
    const quote = quotes[row.code]?.quote;
    if (quote?.stopped || row.tradingHalted) return '거래정지 · 거래불가';
    if (quote?.liquidation || row.liquidation) return '정리매매 · 주의';
    return '거래 가능 여부 별도 확인';
  }

  async function toggleWatch(code: string) {
    const wasSaved = watchlist.includes(code);
    const targetRow = displayRows.find(row => row.code === code)
      ?? rawWatchlistRows.find(row => row.code === code);
    const rowName = targetRow?.name ?? code;
    const reason: 'active' | 'removed' | 'unverified' = !targetRow
      ? 'unverified'
      : isRemovedRow(targetRow)
        ? 'removed'
        : isUnverifiedRow(targetRow)
          ? 'unverified'
          : 'active';
    const canRestore = canRestoreRemovedWatchlistRow(targetRow, state.instruments);
    if (watchOnly) removalFocus.current = { code, index: displayRows.findIndex(row => row.code === code) };
    setSaveError('');
    try {
      await act('watchlist', { code });
      if (watchOnly && wasSaved) {
        setLastRemoved({ code, name: rowName, reason, canRestore });
      }
    } catch {
      setSaveError('관심목록 저장 실패 · 마지막 확인 목록을 표시합니다. 연결과 저장 상태를 확인한 뒤 다시 시도하세요.');
    }
  }

  async function handleQuickAdd(code: string) {
    if (!serverConfirmed || !available || busy || watchlist.includes(code)) return;
    setSaveError('');
    try {
      await act('watchlist', { code });
      if (lastRemoved?.code === code) setLastRemoved(null);
    } catch {
      setSaveError('관심목록 저장 실패 · 마지막 확인 목록을 표시합니다. 연결과 저장 상태를 확인한 뒤 다시 시도하세요.');
    }
  }

  async function handleUndoRemove() {
    if (!lastRemoved || !lastRemoved.canRestore || lastRemoved.restoreFailed || !serverConfirmed || !available || busy) return;
    const target = lastRemoved;
    restoreFocusCode.current = target.code;
    setSaveError('');
    try {
      await act('watchlist', { code: target.code });
      setLastRemoved(null);
    } catch {
      restoreFocusCode.current = null;
      setLastRemoved(prev => (prev ? { ...prev, canRestore: false, restoreFailed: true } : null));
    }
  }

  function handleDismissUndoBar() {
    setLastRemoved(null);
    searchInput.current?.focus();
  }

  const removalFocus = useRef<{ code: string; index: number } | null>(null);
  useLayoutEffect(() => {
    const pending = removalFocus.current;
    if (!busy && pending) {
      removalFocus.current = null;
      if (selected === pending.code && !watchlist.includes(pending.code)) {
        if (location.state?.marketDetailFromList === true) navigate(-1);
        else updateView({ detail: null, page: currentPage ? String(currentPage + 1) : null });
      }
      if (document.activeElement === document.body) {
        const target = displayRows.find(row => row.code === pending.code) ?? displayRows[Math.min(pending.index, displayRows.length - 1)];
        ((target && document.getElementById('market-open-' + target.code)) ?? searchInput.current)?.focus();
      }
    }
    const restoredCode = restoreFocusCode.current;
    if (!busy && restoredCode && watchlist.includes(restoredCode)) {
      restoreFocusCode.current = null;
      (document.getElementById('market-open-' + restoredCode) ?? searchInput.current)?.focus();
    }
  }, [busy, displayRows, watchlist]);

  function changeFilter(value: string) {
    updateView({ market: value === '전체' ? null : value, page: null, detail: null });
  }

  function resetAllFilters(focusSearch = true) {
    updateView({ q: null, market: null, page: null, detail: null });
    if (watchOnly) {
      setWlFocusFilter('all');
      setWlGroupFilter('all');
      setWlSectorFilter('all');
      setWlSortBy('default');
    } else {
      setStatusFilter('all');
      setGroupFilter('all');
      setSectorFilter('all');
      setSortBy('default');
    }
    if (focusSearch) searchInput.current?.focus();
  }

  function scrollToAnchor(id: string) {
    if (id === 'market-backup' && backupDetailsRef.current) {
      backupDetailsRef.current.open = true;
    }
    if (id === 'watchlist-backup' && watchlistBackupDetailsRef.current) {
      watchlistBackupDetailsRef.current.open = true;
    }
    const target = document.getElementById(id);
    if (target) {
      target.scrollIntoView({ behavior: 'auto', block: 'start' });
      target.focus({ preventScroll: true });
    }
  }

  function handleQuickNavClick(event: MouseEvent<HTMLAnchorElement>, id: string) {
    event.preventDefault();
    scrollToAnchor(id);
  }

  function applyRadarFilter(changes: { status?: MarketStatusFilter; group?: string; sector?: string }) {
    if (changes.status !== undefined) {
      setStatusFilter(prev => (prev === changes.status ? 'all' : changes.status!));
    }
    if (changes.group !== undefined) {
      setGroupFilter(prev => (prev === changes.group ? 'all' : changes.group!));
    }
    if (changes.sector !== undefined) {
      setSectorFilter(prev => (prev === changes.sector ? 'all' : changes.sector!));
    }
    updateView({ page: null, detail: null });
    scrollToAnchor('market-search');
  }

  function applyWatchlistRadarFilter(changes: { focus?: WatchlistFocusFilter; group?: string; sector?: string }) {
    if (changes.focus !== undefined) {
      setWlFocusFilter(prev => (prev === changes.focus ? 'all' : changes.focus!));
    }
    if (changes.group !== undefined) {
      setWlGroupFilter(prev => (prev === changes.group ? 'all' : changes.group!));
    }
    if (changes.sector !== undefined) {
      setWlSectorFilter(prev => (prev === changes.sector ? 'all' : changes.sector!));
    }
    updateView({ page: null, detail: null });
    scrollToAnchor('watchlist-list');
  }

  function closeHelp() {
    setHelpOpen(false);
    helpToggleRef.current?.focus();
  }

  function closeQuickAdd() {
    setQuickAddOpen(false);
    quickAddToggleRef.current?.focus();
  }

  const hasObservedSnapshot = Boolean(
    server
    || status.lastSuccessAt !== null
    || connection.status.lastSuccessAt !== null
    || data.sources.some(src => Boolean(src.lastSuccessAt)),
  );

  function buildCurrentDiagnostic() {
    return buildMarketDiagnosticPayload({
      available,
      hasObservedSnapshot,
      validServerNow,
      status,
      loadingMaster,
      masterError: Boolean(masterError),
      master: masterOverview,
      pageQuality,
      radar: radarSummary,
      context: accountContext,
      marketFilter: market,
      statusFilter: effectiveStatusFilter,
      groupFilter: effectiveGroupFilter,
      sectorFilter: effectiveSectorFilter,
      searchQuery: search,
      sortBy: effectiveSortBy,
      filteredCount: filtered.length,
      currentPage,
      lastPage,
      visible,
      reading,
    });
  }

  function buildCurrentWatchlistDiagnostic() {
    return buildWatchlistDiagnosticPayload({
      serverConfirmed,
      available,
      hasObservedSnapshot,
      validServerNow,
      status,
      loadingMaster,
      masterError: Boolean(masterError),
      watchlist,
      master: masterOverview,
      pageQuality,
      radar: watchlistRadar,
      context: watchlistContext,
      marketFilter: market,
      focusFilter: wlFocusFilter,
      groupFilter: wlGroupFilter,
      sectorFilter: wlSectorFilter,
      searchQuery: search,
      sortBy: wlSortBy,
      filteredCount: filtered.length,
      currentPage,
      lastPage,
      visible,
      reading,
    });
  }

  async function handleCopyMarkdown() {
    const markdown = buildMarketDiagnosticMarkdown(buildCurrentDiagnostic());
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('clipboard unavailable');
      }
      await navigator.clipboard.writeText(markdown);
      setBackupFeedback('진단 요약(Markdown)을 클립보드에 복사했습니다. 비밀값·계좌번호·주문번호·오류 원문 0바이트.');
    } catch {
      setBackupFeedback('클립보드 복사에 실패했습니다. 브라우저 권한을 확인하거나 파일 저장을 이용하세요.');
    }
  }

  function handleExportJson() {
    const stamp = formatServerFileStamp(validServerNow);
    const filename = `gon-stock03-market-diagnostic-${stamp}.json`;
    const payload = buildCurrentDiagnostic();
    downloadLocalFile(filename, `${JSON.stringify(payload, null, 2)}\n`, 'application/json;charset=utf-8');
    setBackupFeedback(`진단 JSON(${filename})을 로컬로 저장했습니다. 비밀값·계좌번호·주문번호·오류 원문 0바이트 · 서버 전송 없음.`);
  }

  function handleExportMarkdown() {
    const stamp = formatServerFileStamp(validServerNow);
    const filename = `gon-stock03-market-diagnostic-${stamp}.md`;
    const markdown = buildMarketDiagnosticMarkdown(buildCurrentDiagnostic());
    downloadLocalFile(filename, `${markdown}\n`, 'text/markdown;charset=utf-8');
    setBackupFeedback(`진단 Markdown(${filename})을 로컬로 저장했습니다. 비밀값·계좌번호·주문번호·오류 원문 0바이트 · 서버 전송 없음.`);
  }

  async function handleCopyWatchlistCodeList() {
    const codeText = formatWatchlistCodeList(watchlist, serverConfirmed);
    if (!codeText) {
      setBackupFeedback('복사할 관심종목 코드가 없습니다.');
      return;
    }
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('clipboard unavailable');
      }
      await navigator.clipboard.writeText(codeText);
      setBackupFeedback(`관심종목 코드 목록(${codeText.split(', ').length}건)을 클립보드에 복사했습니다.`);
    } catch {
      setBackupFeedback('클립보드 복사에 실패했습니다. 브라우저 권한을 확인하거나 파일 저장을 이용하세요.');
    }
  }

  async function handleCopyWatchlistMarkdown() {
    const markdown = buildWatchlistDiagnosticMarkdown(buildCurrentWatchlistDiagnostic());
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('clipboard unavailable');
      }
      await navigator.clipboard.writeText(markdown);
      setBackupFeedback('관심종목 진단 요약(Markdown)을 클립보드에 복사했습니다. 비밀값·계좌번호·주문번호·일지 본문·오류 원문 0바이트.');
    } catch {
      setBackupFeedback('클립보드 복사에 실패했습니다. 브라우저 권한을 확인하거나 파일 저장을 이용하세요.');
    }
  }

  function handleExportWatchlistJson() {
    const stamp = formatServerFileStamp(validServerNow);
    const filename = `gon-stock03-watchlist-diagnostic-${stamp}.json`;
    const payload = buildCurrentWatchlistDiagnostic();
    downloadLocalFile(filename, `${JSON.stringify(payload, null, 2)}\n`, 'application/json;charset=utf-8');
    setBackupFeedback(`관심종목 진단 JSON(${filename})을 로컬로 저장했습니다. 민감정보 0바이트 · 서버 전송 없음.`);
  }

  function handleExportWatchlistMarkdown() {
    const stamp = formatServerFileStamp(validServerNow);
    const filename = `gon-stock03-watchlist-diagnostic-${stamp}.md`;
    const markdown = buildWatchlistDiagnosticMarkdown(buildCurrentWatchlistDiagnostic());
    downloadLocalFile(filename, `${markdown}\n`, 'text/markdown;charset=utf-8');
    setBackupFeedback(`관심종목 진단 Markdown(${filename})을 로컬로 저장했습니다. 민감정보 0바이트 · 서버 전송 없음.`);
  }

  const masterRefresh = (
    <button type="button" className="button secondary" disabled={loadingMaster} onClick={() => void loadMaster(true)}>
      <RefreshCw size={15} />{loadingMaster ? '마스터 확인 중' : '마스터 갱신'}
    </button>
  );
  const rowSource = (row: MarketRow) => masterSourceLabel(
    isRemovedRow(row) || isUnverifiedRow(row) ? undefined : data.sources.find(s => s.exchange === row.exchange),
  );
  const sources = (
    <div className="market-sources">
      {data.sources.map(source => (
        <span key={source.exchange}>
          {source.exchange} · {masterSourceLabel(source)} · {source.phase === 'loading' ? '수집 중 · 이전 목록' : source.phase === 'error' ? '갱신 실패' : '수집 완료'} · {source.lastSuccessAt ? formatIsoKst(source.lastSuccessAt, '성공 기록 없음') : '성공 기록 없음'}
        </span>
      ))}
    </div>
  );
  const quoteRefresh = (
    <button type="button" className="button secondary market-meta-btn" disabled={reading || !codes || !visible} onClick={() => setRefresh(value => value + 1)}>
      <RefreshCw size={14} aria-hidden="true" />{reading ? '표시 종목 조회 중' : '표시 종목 시세 갱신'}
    </button>
  );
  const refreshStatus = (
    <span className="muted tiny">
      {visible ? '현재 페이지 자동 갱신' : '숨겨진 화면 · 갱신 중단'} · 30초 경과 또는 실패 시 지연 표시
    </span>
  );
  const detailValue = detail && !isRemovedRow(detail) && !isUnverifiedRow(detail) ? quotes[detail.code] : undefined;
  const detailQuote: KisQuote | undefined = detailValue?.quote;
  const detailBand = useMemo(() => computeDailyPriceBand(detailQuote), [detailQuote]);
  const missingMaster = !loadingMaster && !masterError && !masterComplete;
  const listStatus = loadingMaster ? '마스터 확인 중'
    : masterError && data.sources.some(source => source.lastSuccessAt) ? `갱신 실패 · 이전 목록 ${filtered.length}개`
    : masterComplete && !masterError ? `검색 결과 ${filtered.length}개`
    : `현재 목록 ${filtered.length}개 · 전체 미확인`;
  const hasFilters = Boolean(search || market !== '전체' || activeAdvancedCount > 0);
  const emptyWatchlist = watchOnly && !watchlist.length;
  const showReset = hasFilters && (watchOnly || (!loadingMaster && !masterError));

  const marketTabs = (
    <div className="tabs" role="group" aria-label="시장 필터">
      {markets.map(m => (
        <button type="button" aria-pressed={market === m} className={market === m ? 'active' : ''} onClick={() => changeFilter(m)} key={m}>
          {m}
        </button>
      ))}
    </div>
  );
  const searchBox = (
    <label className="search-field">
      <Search size={17} aria-hidden="true" />
      <input
        ref={searchInput}
        aria-label="종목명 또는 코드 검색"
        placeholder={watchOnly ? '종목명 또는 코드 검색' : '종목명·코드·ISIN·섹터 검색'}
        value={search}
        onChange={event => updateView({ q: event.target.value, page: null, detail: null })}
      />
    </label>
  );

  const pageErrorKinds = (Object.entries(pageQuality.errorCountsByKind) as [QuoteErrorKind, number][])
    .filter(([, count]) => count > 0);

  return <>
    <div
      id={watchOnly ? 'watchlist-list' : 'market-search'}
      className={watchOnly ? 'watchlist-anchor' : 'market-anchor'}
      tabIndex={-1}
    >
      <Panel
        className={watchOnly ? 'market-explorer watchlist-explorer' : 'market-explorer'}
        title={watchOnly ? '나의 관심종목' : '종목 검색'}
        action={watchOnly
          ? <div className="watchlist-head-actions">
            <Link
              className="button secondary small-button watchlist-head-btn"
              to={exactCode && !isRemovedRow(exactCode) && !watchlist.includes(exactCode.code) ? `/market?q=${exactCode.code}` : '/market'}
            >
              시장 탐색에서 추가
            </Link>
            <button
              ref={helpToggleRef}
              type="button"
              className={`button small-button ${helpOpen ? 'primary' : 'secondary'} market-help-toggle`}
              aria-expanded={helpOpen}
              aria-controls={helpOpen ? helpPanelId : undefined}
              onClick={() => setHelpOpen(open => !open)}
            >
              <BookOpen size={14} aria-hidden="true" />
              사용방법 도움말
            </button>
          </div>
          : <div className="market-head-actions">
            <span className="market-source-tag">KIS 모의 · REST 시세</span>
            <button
              ref={helpToggleRef}
              type="button"
              className={`button small-button ${helpOpen ? 'primary' : 'secondary'} market-help-toggle`}
              aria-expanded={helpOpen}
              aria-controls={helpOpen ? helpPanelId : undefined}
              onClick={() => setHelpOpen(open => !open)}
            >
              <BookOpen size={14} aria-hidden="true" />
              사용방법 도움말
            </button>
          </div>}
      >
        {!watchOnly && helpOpen && <MarketHelpPanel panelId={helpPanelId} onClose={closeHelp} />}
        {watchOnly && helpOpen && <WatchlistHelpPanel panelId={helpPanelId} onClose={closeHelp} />}
        {saveError && <div role="alert" className="notice warning">{saveError}</div>}
        {masterError && <div role="alert" className="notice warning">{masterError}</div>}
        {masterOld && <div className="notice warning">마스터 수집 후 24시간이 지났습니다. 최신 목록과 거래 상태를 확인하세요.</div>}
        {missingMaster && <p className="notice warning">종목 마스터 전체 확인 전 · 두 시장의 수집 상태를 확인하세요.</p>}
        {(masterError || missingMaster) && masterRefresh}
        <div className="toolbar">{searchBox}{marketTabs}</div>
        <div className="market-list-meta">
          <span role="status">
            {watchOnly
              ? server ? `저장된 관심종목 ${watchlist.length}개${waitingForWatchMaster ? ' · 마스터 확인 중' : hasFilters ? ' · 표시 ' + filtered.length + '개' : ''}` : '저장된 관심종목 수 미확인'
              : listStatus}
          </span>
          <div className="market-meta-actions">
            {watchOnly && (
              <button
                ref={quickAddToggleRef}
                type="button"
                className={`button small-button ${quickAddOpen ? 'primary' : 'secondary'} market-meta-btn`}
                aria-expanded={quickAddOpen}
                aria-controls={quickAddOpen ? quickAddDrawerId : undefined}
                onClick={() => setQuickAddOpen(open => !open)}
              >
                <Plus size={13} aria-hidden="true" />
                빠른 추가
              </button>
            )}
            <button
              type="button"
              className={`button small-button ${filtersOpen || activeAdvancedCount > 0 ? 'primary' : 'secondary'} market-meta-btn`}
              aria-expanded={filtersOpen}
              aria-controls={filtersOpen ? filterDrawerId : undefined}
              onClick={() => setFiltersOpen(open => !open)}
            >
              <SlidersHorizontal size={13} aria-hidden="true" />
              고급 필터 · 정렬
              {activeAdvancedCount > 0 && <span className="market-filter-count">{activeAdvancedCount}</span>}
            </button>
            {quoteRefresh}
          </div>
        </div>

        {watchOnly && quickAddOpen && (
          <WatchlistQuickAdd
            drawerId={quickAddDrawerId}
            data={data}
            watchlistSet={watchlistContext.watchlistSet}
            available={available}
            serverConfirmed={serverConfirmed}
            busy={busy}
            loadingMaster={loadingMaster}
            onAdd={code => void handleQuickAdd(code)}
            onClose={closeQuickAdd}
          />
        )}

        {watchOnly && (
          <div className={lastRemoved ? 'watchlist-live-bar-host watchlist-undo-bar' : 'watchlist-live-bar-host'}>
            <span className="watchlist-undo-message" aria-live="polite" aria-atomic="true">
              {lastRemoved ? (
                lastRemoved.restoreFailed ? (
                  <>
                    <strong>{lastRemoved.name}</strong> ({lastRemoved.code}) 해제 되돌리기에 실패했습니다. 연결과 마스터 상태를 확인한 뒤 다시 추가하세요.
                  </>
                ) : lastRemoved.canRestore ? (
                  <>
                    <strong>{lastRemoved.name}</strong> ({lastRemoved.code})을(를) 관심종목에서 해제했습니다.
                  </>
                ) : (
                  <>
                    <strong>{lastRemoved.name}</strong> ({lastRemoved.code})을(를) 관심종목에서 해제했습니다.{' '}
                    {lastRemoved.reason === 'removed'
                      ? '마스터 제외 종목은 해제 후 다시 등록할 수 없습니다.'
                      : '마스터 미확인 종목은 해제 후 다시 등록할 수 없습니다.'}
                  </>
                )
              ) : null}
            </span>
            {lastRemoved && (
              <div className="watchlist-undo-actions">
                {lastRemoved.canRestore && !lastRemoved.restoreFailed && (
                  <button
                    type="button"
                    className="button secondary small-button"
                    disabled={busy || !available || !serverConfirmed}
                    onClick={() => void handleUndoRemove()}
                  >
                    <Undo2 size={13} aria-hidden="true" />
                    해제 되돌리기
                  </button>
                )}
                <button
                  ref={undoDismissRef}
                  type="button"
                  className="button quiet small-button"
                  aria-label="해제 안내 닫기"
                  onClick={handleDismissUndoBar}
                >
                  <X size={13} aria-hidden="true" />
                  닫기
                </button>
              </div>
            )}
          </div>
        )}

        {!watchOnly && !filtersOpen && isQuoteSortBy(effectiveSortBy) && (
          <p className="muted tiny">
            현재 페이지 최대 {MARKET_PAGE_SIZE}종목의 시세 도착 순서에 따라 행이 재정렬되며, 조회 대상 종목 집합은 바뀌지 않습니다.
          </p>
        )}

        {!watchOnly && filtersOpen && (
          <div id={filterDrawerId} className="market-filter-drawer" role="region" aria-label="고급 필터 및 정렬">
            <div className="market-filter-grid">
              <label className="market-filter-field">
                <span>거래 · 연계 상태 (마스터 기준)</span>
                <select
                  aria-label="상태 필터"
                  value={statusFilter}
                  onChange={e => { setStatusFilter(e.target.value as MarketStatusFilter); updateView({ page: null, detail: null }); }}
                >
                  {MARKET_STATUS_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>
                      {opt.value === 'held' && accountContext.kisFreshness.freshness === 'stale-previous' && accountContext.kisStaleHeldCodes.size > 0
                        ? '보유종목 (DEMO·KIS 이전 포함)'
                        : opt.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="market-filter-field">
                <span>증권그룹</span>
                <select
                  aria-label="증권그룹 필터"
                  value={groupFilter}
                  onChange={e => { setGroupFilter(e.target.value); updateView({ page: null, detail: null }); }}
                >
                  <option value="all">모든 그룹 ({won(data.instruments.length)})</option>
                  {radarSummary.groups.map(item => (
                    <option key={item.group} value={item.group}>{item.label} ({won(item.count)})</option>
                  ))}
                </select>
              </label>
              <label className="market-filter-field">
                <span>KRX 마스터 섹터</span>
                <select
                  aria-label="KRX 마스터 섹터 필터"
                  value={sectorFilter}
                  onChange={e => { setSectorFilter(e.target.value); updateView({ page: null, detail: null }); }}
                >
                  <option value="all">모든 섹터 ({radarSummary.sectors.length}종)</option>
                  {radarSummary.sectors.map(item => (
                    <option key={item.sector} value={item.sector}>{item.sector} ({won(item.count)})</option>
                  ))}
                </select>
              </label>
              <label className="market-filter-field">
                <span>정렬 기준</span>
                <select
                  aria-label="정렬 기준"
                  value={sortBy}
                  onChange={e => {
                    const nextSort = e.target.value as MarketSortBy;
                    const fullOrderChanged = !(
                      (sortBy === 'default' || isQuoteSortBy(sortBy))
                      && (nextSort === 'default' || isQuoteSortBy(nextSort))
                    );
                    setSortBy(nextSort);
                    if (fullOrderChanged) updateView({ page: null, detail: null });
                  }}
                >
                  {MARKET_SORT_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </label>
            </div>
            <div className="market-filter-foot">
              <div>
                <span className="muted tiny">
                  고급 필터·정렬은 현재 브라우저 화면 상태이며 서버 상태를 변경하지 않습니다. 거래정지·정리매매 필터와 레이더 건수는 공개 마스터 스냅샷 기준이며, 개별 행 배지·상세는 수신된 KIS 시세를 즉시 반영합니다.
                </span>
                {isQuoteSortBy(effectiveSortBy) && (
                  <p className="muted tiny">
                    현재 페이지 최대 {MARKET_PAGE_SIZE}종목의 시세 도착 순서에 따라 행이 재정렬되며, 조회 대상 종목 집합은 바뀌지 않습니다.
                  </p>
                )}
              </div>
              <button
                type="button"
                className="button secondary small-button"
                disabled={!hasFilters}
                onClick={() => resetAllFilters(false)}
              >
                <RotateCcw size={13} aria-hidden="true" />
                필터 초기화
              </button>
            </div>
          </div>
        )}

        {watchOnly && filtersOpen && (
          <div id={filterDrawerId} className="market-filter-drawer" role="region" aria-label="관심종목 고급 필터 및 정렬">
            <div className="market-filter-grid">
              <label className="market-filter-field">
                <span>관심 · 연계 · 위생</span>
                <select
                  aria-label="관심 상태 필터"
                  value={wlFocusFilter}
                  onChange={e => { setWlFocusFilter(e.target.value as WatchlistFocusFilter); updateView({ page: null, detail: null }); }}
                >
                  {WATCHLIST_FOCUS_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>
                      {opt.value === 'held' && watchlistContext.kisFreshness.freshness === 'stale-previous' && watchlistContext.kisStaleHeldCodes.size > 0
                        ? '보유종목 (DEMO·KIS 이전 포함)'
                        : opt.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="market-filter-field">
                <span>증권그룹</span>
                <select
                  aria-label="증권그룹 필터"
                  value={wlGroupFilter}
                  onChange={e => { setWlGroupFilter(e.target.value); updateView({ page: null, detail: null }); }}
                >
                  <option value="all">모든 그룹 ({won(watchlistRadar.activeCount)})</option>
                  {watchlistRadar.groups.map(item => (
                    <option key={item.group} value={item.group}>{item.label} ({won(item.count)})</option>
                  ))}
                </select>
              </label>
              <label className="market-filter-field">
                <span>KRX 마스터 섹터</span>
                <select
                  aria-label="KRX 마스터 섹터 필터"
                  value={wlSectorFilter}
                  onChange={e => { setWlSectorFilter(e.target.value); updateView({ page: null, detail: null }); }}
                >
                  <option value="all">모든 섹터 ({watchlistRadar.sectors.length}종)</option>
                  {watchlistRadar.sectors.map(item => (
                    <option key={item.sector} value={item.sector}>{item.sector} ({won(item.count)})</option>
                  ))}
                </select>
              </label>
              <label className="market-filter-field">
                <span>정렬 기준</span>
                <select
                  aria-label="정렬 기준"
                  value={wlSortBy}
                  onChange={e => {
                    const nextSort = e.target.value as WatchlistSortBy;
                    const fullOrderChanged = !(
                      (wlSortBy === 'default' || isQuoteSortBy(wlSortBy))
                      && (nextSort === 'default' || isQuoteSortBy(nextSort))
                    );
                    setWlSortBy(nextSort);
                    if (fullOrderChanged) updateView({ page: null, detail: null });
                  }}
                >
                  {WATCHLIST_SORT_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </label>
            </div>
            <div className="market-filter-foot">
              <span className="muted tiny">
                고급 필터·정렬은 현재 브라우저 화면 상태이며 서버 상태를 변경하지 않습니다. 시세 정렬은 현재 페이지만 재정렬합니다.
              </span>
              <button
                type="button"
                className="button secondary small-button"
                disabled={!hasFilters}
                onClick={() => resetAllFilters(false)}
              >
                <RotateCcw size={13} aria-hidden="true" />
                필터 초기화
              </button>
            </div>
          </div>
        )}

        {selected && (!watchOnly || server) && !loadingMaster && !detail && (
          <p role="status">
            이 목록에서 선택한 상세 종목을 확인하지 못했습니다.{' '}
            <button type="button" className="text-link" onClick={closeDetail}>목록으로</button>
          </p>
        )}

        {watchOnly && !server ? (
          <Empty title={status.phase === 'loading' ? '관심목록을 확인하고 있습니다' : '관심목록을 확인하지 못했습니다'}>
            로컬 서버 연결 후 저장된 목록을 표시합니다.
          </Empty>
        ) : displayRows.length ? (
          <div className="table-scroll">
            <table className="market-table">
              <thead>
                <tr>
                  <th scope="col">종목명 / 코드</th>
                  <th scope="col">현재가</th>
                  <th scope="col" className="market-change">등락률</th>
                  <th scope="col" className="market-volume">거래량</th>
                  <th scope="col">관심</th>
                  <th scope="col">수신 상태 / 거래 상태</th>
                  {watchOnly && <th scope="col">주문 화면</th>}
                </tr>
              </thead>
              <tbody>
                {displayRows.map(row => {
                  const value = isRemovedRow(row) || isUnverifiedRow(row) ? undefined : quotes[row.code];
                  const quote = value?.quote;
                  const activeCtx = watchOnly ? watchlistContext : accountContext;
                  const hasDemo = activeCtx.available && activeCtx.demoHeldCodes.has(row.code);
                  const hasKis = activeCtx.available && activeCtx.kisHeldCodes.has(row.code);
                  const hasKisCurrent = hasKis && activeCtx.kisFreshness.isCurrent;
                  const hasKisStale = hasKis && !activeCtx.kisFreshness.isCurrent;
                  const strategyCount = activeCtx.available ? activeCtx.strategyCounts.get(row.code) : undefined;
                  const journalInfo = watchOnly && watchlistContext.available ? watchlistContext.journalSummary.get(row.code) : undefined;
                  const openOrderInfo = watchOnly && watchlistContext.available ? watchlistContext.kisOpenOrderSummary.get(row.code) : undefined;
                  const rowSector = !isUnverifiedRow(row) ? row.sector : undefined;
                  const rowAlpha = !isUnverifiedRow(row) && !isNumericSixCode(row.code);
                  const rowHalted = isRowHalted(row, quote);
                  const rowLiq = isRowLiquidation(row, quote);
                  const rowRem = isRemovedRow(row);
                  const rowUnv = watchOnly && isUnverifiedRow(row);
                  const hasBadges = hasDemo || hasKisCurrent || hasKisStale || Boolean(strategyCount) || Boolean(journalInfo) || Boolean(openOrderInfo) || Boolean(rowSector) || rowAlpha || rowHalted || rowLiq || rowRem || rowUnv;

                  return (
                    <tr key={row.code}>
                      <td className="market-identity">
                        <button
                          type="button"
                          id={'market-open-' + row.code}
                          className="market-name"
                          aria-label={`${row.name} 상세`}
                          aria-describedby={`market-info-${row.code}`}
                          aria-controls={detail?.code === row.code ? 'market-detail' : undefined}
                          aria-expanded={detail?.code === row.code}
                          onClick={() => openDetail(row.code)}
                        >
                          {row.name}
                          <ChevronRight size={14} aria-hidden="true" />
                          <small id={`market-info-${row.code}`}>
                            {row.code} · {row.exchange ?? '마스터 미확인'}{row.kind === 'etf' ? ' · ETF' : ''} · {rowSource(row)}
                          </small>
                        </button>
                        {hasBadges && (
                          <div className="market-row-badges">
                            {hasDemo && <span className="market-badge demo">DEMO 보유</span>}
                            {hasKisCurrent && <span className="market-badge kis">KIS 보유</span>}
                            {hasKisStale && (
                              <span className="market-badge kis-stale" title="이전 전체 성공 KIS 잔고 기준 · 최신 아님">
                                KIS 이전 보유
                              </span>
                            )}
                            {strategyCount && (
                              <span className="market-badge strategy">
                                전략 {strategyCount.total} (활성 {strategyCount.active})
                              </span>
                            )}
                            {journalInfo && (
                              <span className="market-badge watchlist-badge-journal">
                                일지 {journalInfo.count}
                              </span>
                            )}
                            {openOrderInfo && (
                              <span className="market-badge watchlist-badge-open">
                                미체결 {openOrderInfo.count}
                              </span>
                            )}
                            {rowSector && <span className="market-badge sector">{rowSector}</span>}
                            {rowAlpha && <span className="market-badge alpha">영문코드</span>}
                            {rowHalted && <span className="market-badge danger">거래정지</span>}
                            {rowLiq && <span className="market-badge warn">정리매매</span>}
                            {rowRem && <span className="market-badge muted-tag">마스터 제외</span>}
                            {rowUnv && <span className="market-badge muted-tag">마스터 미확인</span>}
                          </div>
                        )}
                      </td>
                      <td className="number market-price"><small aria-hidden="true">현재가 </small>{quote ? won(quote.price) : '—'}</td>
                      <td className="market-change">{quote ? <Change value={normalizeSignedZero(quote.change)} /> : '—'}</td>
                      <td className="number market-volume">{quote?.volume === undefined ? '—' : won(quote.volume)}</td>
                      <td className="market-star">
                        <button
                          type="button"
                          className={`star-button ${watchlist.includes(row.code) ? 'selected' : ''}`}
                          aria-label={`${row.name} 관심 ${watchlist.includes(row.code) ? '해제' : '등록'}`}
                          disabled={busy || !available || ((isRemovedRow(row) || isUnverifiedRow(row)) && !watchlist.includes(row.code))}
                          onClick={() => void toggleWatch(row.code)}
                        >
                          <Star size={17} />
                        </button>
                      </td>
                      <td className="market-row-status">
                        <strong className="market-status-line">
                          <i className={`market-dot tone-${quoteDotTone(row)}`} aria-hidden="true" />
                          {quoteLabel(row)}
                        </strong>
                        <span>{tradingLabel(row)}</span>
                        <small>{quote ? `수신 ${formatIsoKst(quote.receivedAt, '시각 미확인')}` : '수신 시각 없음'}</small>
                        {!watchOnly && value?.error && <small className="down">{value.error}</small>}
                      </td>
                      {watchOnly && (
                        <td className="watchlist-order">
                          {!isRemovedRow(row) && !isUnverifiedRow(row) && (
                            <Link className="table-action" aria-label={`${row.name} KIS 주문 화면`} to={`/paper?code=${encodeURIComponent(row.code)}`}>
                              주문 화면 ↗
                            </Link>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title={emptyWatchlist ? '관심종목이 없습니다' : loadingMaster ? '종목 마스터를 확인하고 있습니다' : (masterError || missingMaster) ? '검색 결과 확인 전' : '표시할 종목이 없습니다'}>
            {emptyWatchlist && !exactCode ? '시장 탐색에서 관심종목을 추가하세요.' : emptyMessage}
            {showReset && (
              <button type="button" className="button secondary market-reset" onClick={() => resetAllFilters(true)}>
                검색 조건 지우기
              </button>
            )}
          </Empty>
        )}

        {(!watchOnly || (server && lastPage > 0)) && (
          <div className="table-foot">
            <span>{currentPage + 1} / {lastPage + 1}페이지</span>
            <div className="button-row market-page-controls">
              <button type="button" className="button quiet" disabled={currentPage === 0} onClick={() => updateView({ page: null, detail: null })}>
                처음
              </button>
              <button
                type="button"
                className="button quiet"
                disabled={currentPage === 0}
                onClick={() => updateView({ page: currentPage === 1 ? null : String(currentPage), detail: null })}
              >
                이전 페이지
              </button>
              <button
                type="button"
                className="button quiet"
                disabled={currentPage === lastPage}
                onClick={() => updateView({ page: String(currentPage + 2), detail: null })}
              >
                다음 페이지
              </button>
              <button
                type="button"
                className="button quiet"
                disabled={currentPage === lastPage}
                onClick={() => updateView({ page: lastPage === 0 ? null : String(lastPage + 1), detail: null })}
              >
                마지막
              </button>
              {(watchOnly ? lastPage > 0 : lastPage > 1) && (
                <select
                  className="market-page-select"
                  aria-label="페이지 이동"
                  value={String(currentPage + 1)}
                  onChange={e => {
                    const nextNum = Number(e.target.value);
                    updateView({ page: nextNum <= 1 ? null : String(nextNum), detail: null });
                  }}
                >
                  {Array.from({ length: lastPage + 1 }, (_, i) => (
                    <option key={i + 1} value={String(i + 1)}>{i + 1}페이지</option>
                  ))}
                </select>
              )}
            </div>
          </div>
        )}

        <details className="market-provenance">
          <summary>마스터 출처와 시세 갱신 기준</summary>
          {sources}
          <p>
            {data.sources.length
              ? ['KOSPI', 'KOSDAQ', 'ETF'].map(m => `${m} ${data.instruments.filter(row => rowCategory(row) === m).length}개`).join(' · ')
              : '수집 기록 없음'}
          </p>
          {!masterError && !missingMaster && masterRefresh}
          <p>표시된 최대 {MARKET_PAGE_SIZE}종목을 순차 조회하고 완료 {MARKET_REFRESH_MS / 1000}초 후 갱신합니다. 수신 시각과 거래소 체결 시각은 다릅니다.</p>
          {refreshStatus}
        </details>
      </Panel>
    </div>

    {detail && (
      <section
        id="market-detail"
        ref={detailSection}
        tabIndex={-1}
        aria-label="종목 상세"
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            closeDetail();
          }
        }}
      >
        <Panel title={`${detail.name} · ${detail.code}`} action={<button type="button" className="button quiet" onClick={closeDetail}>상세 닫기</button>}>
          <div className={watchOnly ? 'market-detail-action watchlist-actions' : 'market-detail-action'}>
            {watchOnly && <CopyStockCode key={detail.code} code={detail.code} />}
            {!isRemovedRow(detail) && !isUnverifiedRow(detail) && isNumericSixCode(detail.code) ? (
              <Link className="button primary" to={`/trade?code=${detail.code}`}>
                트레이딩에서 시세 보기 <ArrowRight size={15} />
              </Link>
            ) : (
              <p>
                {isUnverifiedRow(detail)
                  ? '마스터 확인 후 트레이딩에서 시세를 볼 수 있습니다.'
                  : isRemovedRow(detail)
                    ? '마스터에서 제외된 종목입니다.'
                    : '트레이딩 시세 조회는 숫자 6자리 종목을 지원합니다.'}
              </p>
            )}
          </div>

          <div className="check-row"><span>종목 목록 출처</span><strong>{rowSource(detail)}</strong></div>
          <div className="check-row"><span>시장 / 종류</span><strong>{detail.exchange ?? '마스터 미확인'} / {isUnverifiedRow(detail) ? '확인 필요' : detail.kind === 'etf' ? 'ETF' : '주식'}</strong></div>
          <div className="check-row"><span>업종</span><strong>{isRemovedRow(detail) ? '확인 필요' : detailQuote?.sector || '미수신'}</strong></div>
          <div className="check-row"><span>거래 상태</span><Badge>{tradingLabel(detail)}</Badge></div>
          <div className="check-row"><span>시세 상태</span><strong>{quoteLabel(detail)}</strong></div>
          <div className="check-row"><span>KIS 모의 REST 수신 시각</span><strong>{detailQuote ? formatIsoKst(detailQuote.receivedAt, '시각 미확인') : '수신 시각 없음'}</strong></div>
          <div className="check-row">
            <span>현재가 / 등락률 / 거래량</span>
            <strong>
              {detailQuote ? won(detailQuote.price) + '원' : '—'} / {detailQuote ? <Change value={normalizeSignedZero(detailQuote.change)} /> : '—'} / {detailQuote?.volume === undefined ? '—' : won(detailQuote.volume) + '주'}
            </strong>
          </div>

          <div className="check-row"><span>ISIN</span><strong>{!isUnverifiedRow(detail) && detail.isin ? detail.isin : '미확인'}</strong></div>
          <div className="check-row"><span>증권그룹</span><strong>{!isUnverifiedRow(detail) ? formatSecurityGroup(detail.group) : '미확인'}</strong></div>
          <div className="check-row"><span>마스터 KRX 섹터</span><strong>{!isUnverifiedRow(detail) ? (detail.sector || '미편입') : '미확인'}</strong></div>

          {!isRemovedRow(detail) && !isUnverifiedRow(detail) && (
            <div className="market-band-box" role="group" aria-label="일일 가격 밴드 및 호가 구조">
              <div className="market-band-head">
                <strong>일일 가격 밴드 · 호가 구조</strong>
                <span>{detailBand.positionLabel}</span>
              </div>
              {detailBand.valid && detailBand.positionPct !== null && detailBand.lower !== null && detailBand.upper !== null ? (
                <div className="market-band-visual">
                  <div className="market-band-track">
                    <div className="market-band-fill" style={{ width: `${detailBand.positionPct}%` }} />
                    <span className="market-band-pin" style={{ left: `${detailBand.positionPct}%` }} aria-hidden="true" />
                  </div>
                  <div className="market-band-scale">
                    <span>하한가 {won(detailBand.lower)}원 ({detailBand.distanceToLowerPct.text})</span>
                    <span>상한가 {won(detailBand.upper)}원 ({detailBand.distanceToUpperPct.text})</span>
                  </div>
                </div>
              ) : (
                <p className="muted tiny">상·하한가 정보가 수신되면 일중 가격 밴드 위치를 표시합니다.</p>
              )}
              <dl className="market-band-facts">
                <div>
                  <dt>호가단위</dt>
                  <dd>{detailBand.tickSizeText}</dd>
                </div>
                <div>
                  <dt>추정 거래대금</dt>
                  <dd>{detailBand.estimatedTurnoverText}</dd>
                </div>
              </dl>
              <p className="muted tiny">{detailBand.turnoverDisclaimer}</p>
            </div>
          )}

          {!watchOnly ? (
            <>
              <div className="market-detail-context" role="group" aria-label="내 계좌 및 전략 연결 맥락">
                <h3>내 계좌 · 전략 연결 맥락</h3>
                <dl className="market-context-grid">
                  <div>
                    <dt>DEMO 보유</dt>
                    <dd>
                      {!available ? '미확인' : (() => {
                        const pos = accountContext.demoPositions.get(detail.code);
                        return pos ? `${won(pos.qty)}주 · 평균 ${won(pos.average)}원` : '미보유';
                      })()}
                    </dd>
                  </div>
                  <div>
                    <dt>KIS 모의 보유</dt>
                    <dd>
                      {!available ? '미확인' : (() => {
                        if (!accountContext.kisFreshness.hasBalance) return accountContext.kisFreshness.note;
                        const pos = accountContext.kisPositions.get(detail.code);
                        const base = pos ? `${won(pos.qty)}주 · 평균 ${won(pos.average)}원` : '미보유';
                        if (accountContext.kisFreshness.isCurrent) return `${base} (최신 전체 성공)`;
                        return `${base} · 이전 전체 성공값 · 최신 아님 (최종 전체 성공 ${accountContext.kisFreshness.lastSuccessAtKst})`;
                      })()}
                    </dd>
                  </div>
                  <div>
                    <dt>연결 전략</dt>
                    <dd>
                      {!available ? '미확인' : (() => {
                        const st = accountContext.strategyCounts.get(detail.code);
                        return st ? `총 ${st.total}개 (활성 ${st.active}개)` : '연결된 전략 없음';
                      })()}
                    </dd>
                  </div>
                </dl>
              </div>

              <div className="market-detail-links" role="group" aria-label="종목 다음 행동 허브">
                {!isRemovedRow(detail) && !isUnverifiedRow(detail) && (
                  <Link className="button secondary small-button" to={`/paper?code=${encodeURIComponent(detail.code)}`}>
                    KIS 모의 매매 열기 ↗
                  </Link>
                )}
                <Link className="text-link" to="/strategies">전략 스튜디오 ↗</Link>
                <Link className="text-link" to="/data">데이터 상태 ↗</Link>
                {!isRemovedRow(detail) && !isUnverifiedRow(detail) && !isNumericSixCode(detail.code) && (
                  <span className="market-alpha-note">영문 포함 코드는 KIS 모의 주문에서도 숫자 6자리 종목만 주문 가능합니다.</span>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="market-detail-context watchlist-detail-context" role="group" aria-label="관심종목 보유 괴리 및 연결 맥락">
                <h3>보유 평단 괴리 · 전략 · 일지 · 미체결 맥락</h3>
                <dl className="watchlist-context-grid">
                  <div>
                    <dt>DEMO 보유 · 평단 괴리</dt>
                    <dd>
                      {!watchlistContext.available ? '미확인' : (() => {
                        const pos = watchlistContext.demoPositions.get(detail.code);
                        if (!pos) return '미보유';
                        const gap = computeHoldingGap(detailQuote?.price, pos);
                        return (
                          <>
                            <span>{won(pos.qty)}주 · 평균 {won(pos.average)}원</span>
                            <span className={`watchlist-gap-line ${gap.gapPctFormatted.tone}`}>
                              {gap.valid
                                ? `평단 괴리 ${gap.gapPctFormatted.text} · 추정 손익 ${gap.estimatedPnlText}`
                                : '시세 미수신 · 평단 괴리 계산 대기'}
                            </span>
                          </>
                        );
                      })()}
                    </dd>
                  </div>
                  <div>
                    <dt>KIS 모의 보유 · 평단 괴리</dt>
                    <dd>
                      {!watchlistContext.available ? '미확인' : (() => {
                        if (!watchlistContext.kisFreshness.hasBalance) return watchlistContext.kisFreshness.note;
                        const pos = watchlistContext.kisPositions.get(detail.code);
                        const freshnessSuffix = watchlistContext.kisFreshness.isCurrent
                          ? '(최신 전체 성공)'
                          : `· 이전 전체 성공값 · 최신 아님 (최종 전체 성공 ${watchlistContext.kisFreshness.lastSuccessAtKst})`;
                        if (!pos) return `미보유 ${freshnessSuffix}`;
                        const gap = computeHoldingGap(detailQuote?.price, pos);
                        return (
                          <>
                            <span>{won(pos.qty)}주 · 평균 {won(pos.average)}원 {freshnessSuffix}</span>
                            <span className={`watchlist-gap-line ${gap.gapPctFormatted.tone}`}>
                              {gap.valid
                                ? `평단 괴리 ${gap.gapPctFormatted.text} · 추정 손익 ${gap.estimatedPnlText}`
                                : '시세 미수신 · 평단 괴리 계산 대기'}
                            </span>
                          </>
                        );
                      })()}
                    </dd>
                  </div>
                  <div>
                    <dt>연결 전략</dt>
                    <dd>
                      {!watchlistContext.available ? '미확인' : (() => {
                        const st = watchlistContext.strategyCounts.get(detail.code);
                        return st ? `총 ${st.total}개 (활성 ${st.active}개)` : '연결된 전략 없음';
                      })()}
                    </dd>
                  </div>
                  <div>
                    <dt>매매일지 · KIS 미체결</dt>
                    <dd>
                      {!watchlistContext.available ? '미확인' : (() => {
                        const journalInfo = watchlistContext.journalSummary.get(detail.code);
                        const openOrderInfo = watchlistContext.kisOpenOrderSummary.get(detail.code);
                        const journalText = journalInfo
                          ? `일지 ${journalInfo.count}건${journalInfo.latestDate ? ` (최근 ${journalInfo.latestDate})` : ''}`
                          : '일지 없음';
                        const observedSuffix = watchlistContext.kisOpenOrdersObservedAtKst
                          ? ` · 관측 ${watchlistContext.kisOpenOrdersObservedAtKst}`
                          : '';
                        const openText = !watchlistContext.kisOpenOrdersObserved
                          ? 'KIS 미체결 조회 전'
                          : openOrderInfo
                            ? `KIS 미체결 ${openOrderInfo.count}건 (매수 ${openOrderInfo.buyCount} · 매도 ${openOrderInfo.sellCount} · 잔량 ${won(openOrderInfo.remainingQty)}주${observedSuffix})`
                            : `KIS 미체결 없음${observedSuffix}`;
                        return `${journalText} · ${openText}`;
                      })()}
                    </dd>
                  </div>
                </dl>
                <p className="muted tiny watchlist-gap-disclaimer">
                  보유 평단 괴리율과 추정 평가손익은 수신 현재가 기준 미실현 추정치이며 수수료·세금은 반영되지 않습니다.
                </p>
              </div>

              <div className="market-detail-links" role="group" aria-label="종목 다음 행동 허브">
                {!isRemovedRow(detail) && !isUnverifiedRow(detail) && (
                  <Link className="button secondary small-button" to={`/paper?code=${encodeURIComponent(detail.code)}`}>
                    KIS 모의 매매 열기 ↗
                  </Link>
                )}
                <Link className="text-link" to="/strategies">전략 스튜디오 ↗</Link>
                <Link className="text-link" to="/journal">매매일지 ↗</Link>
                <Link className="text-link" to="/data">데이터 상태 ↗</Link>
                {!isRemovedRow(detail) && !isUnverifiedRow(detail) && !isNumericSixCode(detail.code) && (
                  <span className="market-alpha-note">영문 포함 코드는 KIS 모의 주문에서도 숫자 6자리 종목만 주문 가능합니다.</span>
                )}
              </div>
            </>
          )}

          {detailValue?.error && <p className="notice warning">{detailValue.error}</p>}
          <p className="muted prose">
            {isUnverifiedRow(detail)
              ? '저장된 코드의 마스터 정보를 확인하지 못했습니다. 마스터 갱신 후 다시 확인하세요.'
              : isRemovedRow(detail)
                ? `마스터 제외 확인: ${formatIsoKst(detail.removedAt, '시각 미확인')}. 제외 사유와 상장폐지 여부는 별도 확인이 필요합니다.`
                : '가격·업종·거래량은 KIS REST 응답 기준입니다. 거래정지 해제·주문 가능 여부는 주문 전 별도 검사가 필요합니다.'}
          </p>
          <Link className="subtle-link" to="/settings">KIS 연결 상태 확인 ↗</Link>
        </Panel>
      </section>
    )}

    {!watchOnly && (
      <div className="market-lower">
        <div className="market-tools" role="group" aria-label="시장 탐색 섹션 빠른 이동">
          <nav className="market-quick-nav" aria-label="시장 탐색 빠른 이동">
            {[
              ['market-search', '종목 검색'],
              ['market-hud', '관제 HUD'],
              ['market-radar', '주의·섹터 레이더'],
              ['market-diagnostics', '진단 허브'],
              ['market-backup', '진단 백업'],
            ].map(([id, label]) => (
              <a key={id} href={`#${id}`} onClick={event => handleQuickNavClick(event, id)}>
                {label}
              </a>
            ))}
          </nav>
          <span className="muted tiny market-tools-clock">
            <Clock size={12} aria-hidden="true" /> {formatServerNowKst(validServerNow)}
          </span>
        </div>

        <section id="market-hud" className="market-anchor market-hud" aria-label="시장 탐색 관제 HUD" tabIndex={-1}>
          {hudCards.map(card => (
            <article key={card.id} className={`market-hud-card tone-${card.tone}`} aria-label={`${card.label} 카드`}>
              <div className="market-hud-top">
                <span className="market-hud-label">{card.label}</span>
                <span className="market-hud-tag">{card.sourceLabel}</span>
              </div>
              <strong className="market-hud-value">{card.value}</strong>
              <p className="market-hud-sub">{card.sub}</p>
              {card.id === 'alerts' && (
                <div className="market-hud-actions" role="group" aria-label="위험 종목 바로 필터">
                  <button type="button" className="market-mini-chip" onClick={() => applyRadarFilter({ status: 'halted' })}>
                    거래정지 {radarSummary.caution.halted}
                  </button>
                  <button type="button" className="market-mini-chip" onClick={() => applyRadarFilter({ status: 'liquidation' })}>
                    정리매매 {radarSummary.caution.liquidation}
                  </button>
                  <button type="button" className="market-mini-chip" onClick={() => applyRadarFilter({ status: 'removed' })}>
                    제외 {radarSummary.caution.removed}
                  </button>
                </div>
              )}
            </article>
          ))}
        </section>

        <section id="market-radar" className="market-anchor panel market-radar" aria-label="주의 종목 및 섹터·증권그룹 레이더" tabIndex={-1}>
          <header className="panel-head market-radar-head">
            <div>
              <span className="eyebrow">MARKET INTELLIGENCE RADAR</span>
              <h2>주의 종목 · KRX 섹터 · 증권그룹 레이더</h2>
            </div>
            {hasFilters && (
              <button type="button" className="button secondary small-button" onClick={() => resetAllFilters(false)}>
                <RotateCcw size={13} aria-hidden="true" />
                적용 필터 해제
              </button>
            )}
          </header>

          <div className="market-radar-block">
            <div className="market-radar-subhead">
              <h3>원클릭 주의 · 자산 필터</h3>
              <span className="muted tiny">
                거래정지·정리매매 필터와 레이더 건수는 공개 마스터 스냅샷 기준이며, 개별 행 배지·상세는 수신된 KIS 시세를 즉시 반영합니다.
              </span>
            </div>
            <div className="market-chip-row" role="group" aria-label="주의 및 자산 필터 칩">
              <button
                type="button"
                className={`market-radar-chip sev-danger${statusFilter === 'halted' ? ' active' : ''}`}
                aria-pressed={statusFilter === 'halted'}
                onClick={() => applyRadarFilter({ status: 'halted' })}
              >
                거래정지 ({won(radarSummary.caution.halted)})
              </button>
              <button
                type="button"
                className={`market-radar-chip sev-warn${statusFilter === 'liquidation' ? ' active' : ''}`}
                aria-pressed={statusFilter === 'liquidation'}
                onClick={() => applyRadarFilter({ status: 'liquidation' })}
              >
                정리매매 ({won(radarSummary.caution.liquidation)})
              </button>
              <button
                type="button"
                className={`market-radar-chip${statusFilter === 'removed' ? ' active' : ''}`}
                aria-pressed={statusFilter === 'removed'}
                onClick={() => applyRadarFilter({ status: 'removed' })}
              >
                마스터 제외 ({won(radarSummary.caution.removed)})
              </button>
              <button
                type="button"
                className={`market-radar-chip${statusFilter === 'alphanumeric' ? ' active' : ''}`}
                aria-pressed={statusFilter === 'alphanumeric'}
                onClick={() => applyRadarFilter({ status: 'alphanumeric' })}
              >
                영문 포함 코드 ({won(radarSummary.caution.alphanumeric)})
              </button>
              <button
                type="button"
                className={`market-radar-chip${statusFilter === 'watchlist' ? ' active' : ''}`}
                aria-pressed={statusFilter === 'watchlist'}
                disabled={!available}
                onClick={() => applyRadarFilter({ status: 'watchlist' })}
              >
                관심종목 ({radarSummary.caution.watchlist !== null ? won(radarSummary.caution.watchlist) : '미확인'})
              </button>
              <button
                type="button"
                className={`market-radar-chip${statusFilter === 'held' ? ' active' : ''}`}
                aria-pressed={statusFilter === 'held'}
                disabled={!available}
                onClick={() => applyRadarFilter({ status: 'held' })}
              >
                {radarSummary.caution.held === null
                  ? '보유종목 (미확인)'
                  : accountContext.kisFreshness.freshness === 'stale-previous' && (radarSummary.caution.heldKisStale ?? 0) > 0
                    ? `보유종목 (${won(radarSummary.caution.held)} · KIS 이전 ${won(radarSummary.caution.heldKisStale!)} 포함)`
                    : `보유종목 (${won(radarSummary.caution.held)})`}
              </button>
              <button
                type="button"
                className={`market-radar-chip${statusFilter === 'strategy' ? ' active' : ''}`}
                aria-pressed={statusFilter === 'strategy'}
                disabled={!available}
                onClick={() => applyRadarFilter({ status: 'strategy' })}
              >
                전략 연결 ({radarSummary.caution.strategy !== null ? won(radarSummary.caution.strategy) : '미확인'})
              </button>
            </div>
          </div>

          <div className="market-radar-grid">
            <div className="market-radar-block">
              <div className="market-radar-subhead">
                <h3>KRX 마스터 섹터 분포</h3>
                <span className="muted tiny">
                  편입 {radarSummary.sectors.length}종 · 미편입 {won(radarSummary.unassignedSectorCount)}개
                </span>
              </div>
              {radarSummary.sectors.length > 0 ? (
                <>
                  <div className="market-dist-bar" role="group" aria-label="KRX 마스터 섹터 비율 바">
                    {radarSummary.sectors.map(item => item.sharePct > 0 && (
                      <div
                        key={item.sector}
                        className="market-dist-seg"
                        style={{ width: `${Math.min(100, Math.max(0, item.sharePct))}%`, backgroundColor: item.color }}
                        title={`${item.sector} ${won(item.count)}개 (${item.sharePct.toFixed(1)}%)`}
                      />
                    ))}
                  </div>
                  <div className="market-chip-row" role="group" aria-label="KRX 마스터 섹터 필터 칩">
                    {radarSummary.sectors.slice(0, 12).map(item => (
                      <button
                        key={item.sector}
                        type="button"
                        className={`market-radar-chip${sectorFilter === item.sector ? ' active' : ''}`}
                        aria-pressed={sectorFilter === item.sector}
                        onClick={() => applyRadarFilter({ sector: item.sector })}
                      >
                        <i className="market-swatch" style={{ backgroundColor: item.color }} aria-hidden="true" />
                        {item.sector} ({won(item.count)} · {item.sharePct.toFixed(1)}%)
                      </button>
                    ))}
                  </div>
                </>
              ) : (
                <p className="muted tiny">현재 마스터 목록에 편입된 KRX 섹터 플래그가 없습니다.</p>
              )}
            </div>

            <div className="market-radar-block">
              <div className="market-radar-subhead">
                <h3>증권그룹 분포</h3>
                <span className="muted tiny">상장 {won(data.instruments.length)}종목 기준</span>
              </div>
              {radarSummary.groups.length > 0 ? (
                <div className="market-chip-row" role="group" aria-label="증권그룹 필터 칩">
                  {radarSummary.groups.map(item => (
                    <button
                      key={item.group}
                      type="button"
                      className={`market-radar-chip${groupFilter === item.group ? ' active' : ''}`}
                      aria-pressed={groupFilter === item.group}
                      onClick={() => applyRadarFilter({ group: item.group })}
                    >
                      {item.label} ({won(item.count)} · {item.sharePct.toFixed(1)}%)
                    </button>
                  ))}
                </div>
              ) : (
                <p className="muted tiny">수집된 증권그룹 정보가 없습니다.</p>
              )}
            </div>
          </div>
        </section>

        <section id="market-diagnostics" className="market-anchor market-diagnostics" aria-label="마스터 무결성 및 시세 수신 진단 허브" tabIndex={-1}>
          <article className="market-diag-card" aria-label="마스터 무결성 진단 카드">
            <h3>마스터 무결성 · 출처 검증</h3>
            {masterOverview.sources.length > 0 ? (
              <dl className="market-diag-list">
                {masterOverview.sources.map(src => (
                  <div key={src.exchange}>
                    <dt>{src.exchange} · {src.sourceLabel}</dt>
                    <dd>
                      {src.phaseLabel} · {won(src.count)}종목 · SHA-256 <code>{src.sha256Prefix ?? '미확인'}</code>
                      <small>
                        성공 {src.lastSuccessAtKst} · 관측 {src.observedAtKst} ·{' '}
                        {src.isStale24h === null ? '24시간 경과 미확인' : src.isStale24h ? '24시간 경과' : '24시간 이내'}
                      </small>
                    </dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="muted tiny">마스터 출처 기록이 없습니다. 상단 마스터 갱신으로 공식 목록을 확인하세요.</p>
            )}
          </article>

          <article className="market-diag-card" aria-label="시세 수신 품질 진단 카드">
            <h3>현재 페이지 시세 수신 진단</h3>
            <dl className="market-diag-list">
              <div>
                <dt>조회 대상 · 수신 현황 (페이지 최대 {MARKET_PAGE_SIZE}종목)</dt>
                <dd>
                  대상 {pageQuality.targetCount} · 수신 {pageQuality.receivedCount} (신선 {pageQuality.freshCount} · 지연 {pageQuality.staleCount} · 실패 {pageQuality.failedCount}) · 제외 {pageQuality.excludedCount}
                </dd>
              </div>
              <div>
                <dt>현재 페이지 등락 브레드스</dt>
                <dd>상승 {pageQuality.risingCount} · 보합 {pageQuality.flatCount} · 하락 {pageQuality.fallingCount}</dd>
              </div>
              <div>
                <dt>오류 유형 분류 (원문 제외)</dt>
                <dd>
                  {pageErrorKinds.length > 0
                    ? pageErrorKinds.map(([kind, count]) => `${QUOTE_ERROR_KIND_LABELS[kind]} ${count}건`).join(' · ')
                    : '현재 페이지 조회 오류 없음'}
                </dd>
              </div>
              <div>
                <dt>자동 갱신 · 서버 기준 시각 (KST)</dt>
                <dd>
                  {visible ? `${MARKET_REFRESH_MS / 1000}초 주기 활성` : '숨겨진 탭 · 갱신 중단'} · {formatServerNowKst(validServerNow)}
                </dd>
              </div>
            </dl>
          </article>

          <article className="market-diag-card" aria-label="화면 연동 및 읽기·쓰기 경계 카드">
            <h3>화면 연동 · 읽기·쓰기 경계</h3>
            <dl className="market-diag-list">
              <div>
                <dt>서버 상태 무변경 (Read-Only)</dt>
                <dd>진입·검색·고급 필터·정렬·도움말·빠른 이동·HUD·레이더·로컬 진단 백업</dd>
              </div>
              <div>
                <dt>자동 시세 조회 (조회 전용)</dt>
                <dd>현재 페이지 활성 종목 최대 {MARKET_PAGE_SIZE}종목 순차 <code>POST /api/market/quote</code> (제외/미확인 0건)</dd>
              </div>
              <div>
                <dt>명시 클릭 상태 변경 (2종)</dt>
                <dd>관심종목 별표 토글 <code>POST /api/watchlist</code> · 마스터 갱신 <code>POST /api/data/master/refresh</code></dd>
              </div>
            </dl>
            <div className="market-hub-links">
              <Link className="text-link" to="/watchlist">관심종목</Link>
              <Link className="text-link" to="/trade">트레이딩</Link>
              <Link className="text-link" to="/paper">KIS 모의 매매</Link>
              <Link className="text-link" to="/data">데이터 상태</Link>
              <Link className="text-link" to="/strategies">전략 스튜디오</Link>
              <Link className="text-link" to="/settings">연결·설정</Link>
            </div>
          </article>
        </section>

        <section id="market-backup" className="market-anchor panel market-backup" aria-label="로컬 진단 스냅샷 백업" tabIndex={-1}>
          <details ref={backupDetailsRef} className="market-backup-details">
            <summary>로컬 진단 스냅샷 백업 (비밀값·계좌번호·주문번호·오류 원문 0바이트)</summary>
            <div className="market-backup-body">
              <p className="muted tiny">
                <Clock size={12} aria-hidden="true" /> 기준 시각 (KST):{' '}
                {validServerNow !== null ? formatServerNowKst(validServerNow) : '기준 시각 미확인 (파일명 undated)'}
                {' · '}비밀값·토큰·계좌번호·주문번호(<code>brokerId</code>·<code>requestId</code>)·자유 오류 원문은 0바이트 제외됩니다.
              </p>
              <div className="market-backup-actions" role="group" aria-label="로컬 진단 백업 실행">
                <button type="button" className="button secondary small-button" onClick={() => void handleCopyMarkdown()}>
                  <Copy size={13} aria-hidden="true" />
                  진단 요약 복사 (Markdown)
                </button>
                <button type="button" className="button secondary small-button" onClick={handleExportJson}>
                  <Download size={13} aria-hidden="true" />
                  진단 JSON 저장
                </button>
                <button type="button" className="button secondary small-button" onClick={handleExportMarkdown}>
                  <Download size={13} aria-hidden="true" />
                  진단 Markdown 저장
                </button>
              </div>
              <div role="status" aria-live="polite" className="market-live-region">
                {backupFeedback && (
                  <p className="market-live-note">
                    <Check size={13} aria-hidden="true" />
                    {backupFeedback}
                  </p>
                )}
              </div>
            </div>
          </details>
        </section>
      </div>
    )}

    {watchOnly && (
      <WatchlistLowerWorkbench
        serverConfirmed={serverConfirmed}
        available={available}
        validServerNow={validServerNow}
        visible={visible}
        masterOverview={masterOverview}
        pageQuality={pageQuality}
        hudCards={watchlistHudCards}
        radar={watchlistRadar}
        pulseItems={watchlistPulseItems}
        accountContext={watchlistContext}
        focusFilter={wlFocusFilter}
        groupFilter={wlGroupFilter}
        sectorFilter={wlSectorFilter}
        hasFilters={hasFilters}
        watchlistCount={watchlist.length}
        selectedDetailCode={detail?.code ?? null}
        backupDetailsRef={watchlistBackupDetailsRef}
        backupFeedback={backupFeedback}
        onQuickNavClick={handleQuickNavClick}
        onApplyRadarFilter={applyWatchlistRadarFilter}
        onResetFilters={() => resetAllFilters(false)}
        onSelectDetail={openDetail}
        onCopyCodeList={() => void handleCopyWatchlistCodeList()}
        onCopyMarkdown={() => void handleCopyWatchlistMarkdown()}
        onExportJson={handleExportWatchlistJson}
        onExportMarkdown={handleExportWatchlistMarkdown}
      />
    )}
  </>;
}
