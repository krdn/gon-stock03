import { calcKrStockTax } from '../shared/contracts.ts';
import { initialState } from '../shared/fixtures.ts';
import { isKrxTradingDay } from '../shared/krx-calendar.ts';
import {
  equity,
  type ConnectionState,
  type KisPerformanceSummary,
  type PaperRiskSnapshot,
} from '../shared/model.ts';
import type { PaperAutopilotSnapshot } from '../shared/paper-autopilot.ts';
import {
  computeDailyPerformanceSeries,
  computeTradeRoundTrips,
  inferPerformanceAssetKind,
  normalizeIsoDay,
  performanceSnapshotSchema,
  summarizePerformance,
  toKstIsoDay,
  type DailyCloseInput,
  type IntradayEquityPointInput,
  type PerformanceAssetKind,
  type PerformanceMode,
  type PerformanceRange,
  type PerformanceSeedLot,
  type PerformanceSnapshot,
  type PerformanceTradeEvent,
} from '../shared/performance.ts';
import type { Store } from './store.ts';

/** `buildPerformanceSnapshot` 및 `buildKisPerformanceSummary` 의존성 계약 (100% 로컬 읽기 전용). */
export interface PerformanceDeps {
  readonly store: Store;
  readonly getAccountFingerprint: () => string;
  readonly getConnection: () => ConnectionState;
  readonly getAutopilotSnapshot: () => PaperAutopilotSnapshot;
  readonly getPaperRiskSnapshot?: () => PaperRiskSnapshot | undefined;
  readonly now?: () => Date;
}

/** 성과 조회 파라미터. */
export interface PerformanceQuery {
  readonly mode: PerformanceMode;
  readonly range: PerformanceRange;
}

interface SymbolMeta {
  name: string;
  assetKind: PerformanceAssetKind;
}

/** 로컬 저장소 마스터·데모 종목·잔고에서 종목명 및 ETF 분류 맵을 읽기 전용으로 구성한다. */
function buildSymbolMetaMap(store: Store, connection: ConnectionState): Map<string, SymbolMeta> {
  const map = new Map<string, SymbolMeta>();

  const register = (code: unknown, name: unknown, market?: unknown) => {
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return;
    const cleanName = typeof name === 'string' && name.trim().length > 0 ? name.trim() : code;
    const inferred = inferPerformanceAssetKind(cleanName, typeof market === 'string' ? market : null);
    const existing = map.get(code);
    if (!existing) {
      map.set(code, { name: cleanName, assetKind: inferred });
      return;
    }
    const nextName = existing.name === code && cleanName !== code ? cleanName : existing.name;
    const nextKind = existing.assetKind === 'unknown' && inferred !== 'unknown' ? inferred : existing.assetKind;
    map.set(code, { name: nextName, assetKind: nextKind });
  };

  try {
    const master = store.masterData() as { instruments?: unknown; removed?: unknown } | null | undefined;
    if (master && typeof master === 'object') {
      for (const list of [master.instruments, master.removed]) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (!item || typeof item !== 'object') continue;
          const row = item as { code?: unknown; name?: unknown; market?: unknown; kind?: unknown };
          register(row.code, row.name, row.market ?? (row.kind === 'etf' ? 'ETF' : undefined));
        }
      }
    }
  } catch {
    // 마스터 미존재 시 데모·잔고 종목명으로 폴백
  }

  try {
    const state = store.read();
    for (const inst of state.instruments) {
      register(inst.code, inst.name, inst.market);
    }
  } catch {
    // 상태 읽기 실패 시 잔고 정보로 폴백
  }

  for (const pos of connection.balance?.positions ?? []) {
    register(pos.code, pos.name);
  }

  return map;
}

/** KIS 증권사 기관·주문번호의 선행 `0`을 제거해 `broker_executions` 정규화 규칙(`normId`)과 일치시킨다. */
export function normalizeBrokerOrderId(value?: string | null): string {
  if (!value) return '';
  return value.trim().replace(/^0+(?=\d)/, '');
}

/** 거래일(`YYYY-MM-DD`)·정규화 기관코드·정규화 주문번호로 브로커 주문 중복 제거 키를 생성한다. */
export function makeNormalizedBrokerKey(
  tradeDate: string,
  organization?: string | null,
  brokerId?: string | null,
): string {
  return `${normalizeIsoDay(tradeDate)}|${normalizeBrokerOrderId(organization)}|${normalizeBrokerOrderId(brokerId)}`;
}

/** KIS 계좌 지문이 미설정(`unconfigured` 또는 빈 문자열)인지 판별한다. */
function isUnconfiguredAccount(account: string): boolean {
  const normalized = account.trim().toLowerCase();
  return !normalized || normalized === 'unconfigured';
}

/** KIS 로컬 원장(`broker_executions` 1차 + 레거시 `paper_orders`/`paper_orders_archive` 중복 제거 보강)에서 체결 이벤트를 수집한다. */
function collectKisTradeEvents(
  store: Store,
  account: string,
  symbolMeta: ReadonlyMap<string, SymbolMeta>,
): PerformanceTradeEvent[] {
  if (isUnconfiguredAccount(account)) {
    return [];
  }
  const normalizedAccount = account.trim();

  const events: PerformanceTradeEvent[] = [];
  const seenRequestIds = new Set<string>();
  const seenBrokerKeys = new Set<string>();
  const foreignRequestIds = new Set<string>();
  const foreignBrokerKeys = new Set<string>();

  // 전체 계좌의 최신 누적 체결을 읽어 대상 계좌 체결은 수집하고, 타 계좌 귀속 키는 레거시 보강 제외 목록으로 격리한다.
  const allExecutions = store.listBrokerExecutions();
  for (const exec of allExecutions) {
    if (exec.cumFilledQty <= 0 || exec.cumFilledAmtWon <= 0) continue;
    const brokerKey = makeNormalizedBrokerKey(exec.tradeDate, exec.organization, exec.brokerId);

    if (exec.accountFingerprint !== normalizedAccount) {
      if (exec.requestId) foreignRequestIds.add(exec.requestId);
      foreignBrokerKeys.add(brokerKey);
      continue;
    }

    if (exec.requestId) seenRequestIds.add(exec.requestId);
    seenBrokerKeys.add(brokerKey);

    const meta = symbolMeta.get(exec.code);
    const name = meta?.name ?? exec.code;
    const assetKind: PerformanceAssetKind =
      exec.assetKind !== 'unknown'
        ? exec.assetKind
        : meta?.assetKind ?? inferPerformanceAssetKind(name);

    events.push({
      id: `exec:${brokerKey}`,
      requestId: exec.requestId,
      code: exec.code,
      name,
      side: exec.side,
      qty: exec.cumFilledQty,
      amountWon: exec.cumFilledAmtWon,
      executedAt: exec.firstObservedAt ?? exec.observedAt,
      tradeDay: normalizeIsoDay(exec.tradeDate),
      assetKind,
      feeWon: exec.cumEstimatedFeeWon,
      taxWon: exec.cumEstimatedTaxWon,
      costSource: exec.costSource === 'actual' ? 'actual' : 'estimated',
    });
  }

  // 레거시 `paper_orders` + `paper_orders_archive`에서 `broker_executions`에 없는 체결 건만 중복·타계좌 제외 후 보강
  // 1) 감사/체결 근거가 결합된 `displayPaperOrders` 우선, 2) 원문 `fillAmount`만 남은 레거시 행 보강
  const legacySources = [store.displayPaperOrders(), store.paperOrdersAll()];
  for (const legacyOrders of legacySources) {
    for (const order of legacyOrders) {
      if (order.filled <= 0 || typeof order.fillAmount !== 'number' || order.fillAmount <= 0) continue;
      if (seenRequestIds.has(order.requestId) || foreignRequestIds.has(order.requestId)) continue;
      let brokerKey: string | null = null;
      if (order.brokerId) {
        brokerKey = makeNormalizedBrokerKey(order.tradeDate, order.organization, order.brokerId);
        if (seenBrokerKeys.has(brokerKey) || foreignBrokerKeys.has(brokerKey)) continue;
      }
      seenRequestIds.add(order.requestId);
      if (brokerKey) seenBrokerKeys.add(brokerKey);

      const meta = symbolMeta.get(order.code);
      const rawInstName = 'instrumentName' in order && typeof order.instrumentName === 'string' ? order.instrumentName : undefined;
      const name: string = rawInstName ?? meta?.name ?? order.code;
      const assetKind = meta?.assetKind ?? inferPerformanceAssetKind(name);
      const rawExecObs = 'executionObservedAt' in order && typeof order.executionObservedAt === 'string' ? order.executionObservedAt : undefined;
      const rawLastMatched = 'lastMatchedAt' in order && typeof order.lastMatchedAt === 'string' ? order.lastMatchedAt : undefined;
      const executedAt: string = rawExecObs ?? rawLastMatched ?? order.createdAt;

      events.push({
        id: `paper:${order.requestId}`,
        requestId: order.requestId,
        code: order.code,
        name,
        side: order.side,
        qty: order.filled,
        amountWon: order.fillAmount,
        executedAt,
        tradeDay: normalizeIsoDay(order.tradeDate),
        assetKind,
        costSource: 'estimated',
      });
    }
  }

  return events;
}

/** KIS 보유 잔고에서 현재 평가손익·수익률을 계산한다(현재가 누락 시 `null` Fail-Closed). */
function computeKisUnrealized(connection: ConnectionState): {
  unrealizedPnlWon: number | null;
  unrealizedReturnPct: number | null;
  notice: string | null;
} {
  const balance = connection.balance;
  if (!balance) {
    return { unrealizedPnlWon: null, unrealizedReturnPct: null, notice: null };
  }
  const activePositions = balance.positions.filter((p) => p.qty > 0);
  if (activePositions.length === 0) {
    return { unrealizedPnlWon: 0, unrealizedReturnPct: 0, notice: null };
  }
  let unpriced = 0;
  let totalCost = 0;
  let totalValue = 0;
  for (const p of activePositions) {
    if (p.price === null || !Number.isFinite(p.price) || p.price <= 0) {
      unpriced += 1;
      continue;
    }
    totalCost += p.average * p.qty;
    totalValue += p.price * p.qty;
  }
  if (unpriced > 0) {
    return {
      unrealizedPnlWon: null,
      unrealizedReturnPct: null,
      notice: `현재가가 누락된 보유 종목 ${unpriced}건이 있어 평가손익 및 합산 손익은 평가 불가로 표시합니다.`,
    };
  }
  const pnl = Math.round(totalValue - totalCost);
  const pct = totalCost > 0 ? Math.round(((pnl / totalCost) * 100) * 10_000) / 10_000 : null;
  return { unrealizedPnlWon: pnl, unrealizedReturnPct: pct, notice: null };
}

/** KIS 당일 장중 미마감 포인트를 구성한다(KRX 영업일·마지막 마감일 이후·당일 관측 유효 자산이 있을 때만 반환). */
function buildKisIntradayPoint(
  deps: PerformanceDeps,
  dailyCloses: readonly DailyCloseInput[],
  events: readonly PerformanceTradeEvent[],
  nowDate: Date,
): IntradayEquityPointInput | null {
  const autopilotSnap = deps.getAutopilotSnapshot();
  const connection = deps.getConnection();
  const paperRisk = deps.getPaperRiskSnapshot?.();

  const todayDay = normalizeIsoDay(autopilotSnap.lossLatch.day || autopilotSnap.day, toKstIsoDay(nowDate));
  if (!isKrxTradingDay(todayDay)) {
    return null;
  }
  const lastClose = dailyCloses.length > 0 ? dailyCloses[dailyCloses.length - 1] : null;
  if (lastClose && todayDay <= lastClose.day) {
    return null;
  }

  // 전일 이전 캐시 잔고가 당일 장중 포인트로 오합성되지 않도록 `lastSuccessAt` 날짜를 확인한다.
  const balanceObservedDay = connection.status.lastSuccessAt
    ? toKstIsoDay(connection.status.lastSuccessAt)
    : null;
  const balanceIsFromPriorDay = balanceObservedDay !== null && balanceObservedDay < todayDay;
  const balanceEquity =
    !balanceIsFromPriorDay &&
    connection.balance?.totalEquity !== undefined &&
    Number.isFinite(connection.balance.totalEquity) &&
    connection.balance.totalEquity > 0
      ? connection.balance.totalEquity
      : null;

  const latchEquity =
    normalizeIsoDay(autopilotSnap.lossLatch.day, '') === todayDay &&
    autopilotSnap.lossLatch.currentEquity !== null &&
    Number.isFinite(autopilotSnap.lossLatch.currentEquity) &&
    autopilotSnap.lossLatch.currentEquity > 0
      ? autopilotSnap.lossLatch.currentEquity
      : null;

  const currentEquity = balanceEquity ?? latchEquity;
  if (currentEquity === null) {
    return null;
  }

  const baselineEquity =
    autopilotSnap.lossLatch.baselineEquity !== null &&
    Number.isFinite(autopilotSnap.lossLatch.baselineEquity) &&
    autopilotSnap.lossLatch.baselineEquity > 0
      ? autopilotSnap.lossLatch.baselineEquity
      : paperRisk?.baselineEquity !== null &&
          paperRisk?.baselineEquity !== undefined &&
          Number.isFinite(paperRisk.baselineEquity) &&
          paperRisk.baselineEquity > 0
        ? paperRisk.baselineEquity
        : lastClose?.closingEquity ?? currentEquity;

  let filledBuyCount = 0;
  let filledSellCount = 0;
  for (const ev of events) {
    if (ev.tradeDay !== todayDay) continue;
    if (ev.side === 'buy') filledBuyCount += 1;
    else filledSellCount += 1;
  }

  return {
    day: todayDay,
    baselineEquity,
    closingEquity: currentEquity,
    ordersCount: filledBuyCount + filledSellCount,
    filledBuyCount,
    filledSellCount,
  };
}

/** DEMO 모드 성과 스냅샷을 로컬 상태(`store.read()`)에서 읽기 전용으로 생성한다. */
function buildDemoPerformanceSnapshot(
  deps: PerformanceDeps,
  range: PerformanceRange,
  nowDate: Date,
): PerformanceSnapshot {
  const state = deps.store.read();
  const todayDay = toKstIsoDay(nowDate);
  const instrumentMap = new Map(state.instruments.map((inst) => [inst.code, inst]));
  const fixtureInitialPositions = new Map(initialState().positions.map((pos) => [pos.code, pos]));

  const filledOrders = state.orders.filter(
    (o) => o.status === 'filled' && o.qty > 0 && (o.filledPrice ?? o.price) > 0,
  );

  // 종목별 현재 보유수량과 체결 수량으로 초기 시드 수량을 역산(`initialQty = held + sell - buy`)
  const buyQtyByCode = new Map<string, number>();
  const sellQtyByCode = new Map<string, number>();
  const events: PerformanceTradeEvent[] = [];

  for (const order of filledOrders) {
    const unitPrice = order.filledPrice ?? order.price;
    const amountWon = Math.round(order.qty * unitPrice);
    if (amountWon <= 0) continue;
    const inst = instrumentMap.get(order.code);
    const name = inst?.name ?? order.code;
    const assetKind = inferPerformanceAssetKind(name, inst?.market);
    const executedAt = order.filledAt ?? order.createdAt;
    const tradeDay = toKstIsoDay(executedAt);

    if (order.side === 'buy') {
      buyQtyByCode.set(order.code, (buyQtyByCode.get(order.code) ?? 0) + order.qty);
    } else {
      sellQtyByCode.set(order.code, (sellQtyByCode.get(order.code) ?? 0) + order.qty);
    }

    events.push({
      id: `demo:${order.id}`,
      requestId: order.requestId,
      code: order.code,
      name,
      side: order.side,
      qty: order.qty,
      amountWon,
      executedAt,
      tradeDay,
      assetKind,
      feeWon: order.fee,
      taxWon:
        order.side === 'sell'
          ? (order.tax ?? calcKrStockTax(amountWon, inst?.market))
          : 0,
      costSource: 'actual',
    });
  }

  const allCodes = new Set<string>([
    ...state.positions.map((p) => p.code),
    ...buyQtyByCode.keys(),
    ...sellQtyByCode.keys(),
  ]);

  const earliestEventMs = events.reduce((minMs, ev) => {
    const ms = Date.parse(ev.executedAt);
    return Number.isFinite(ms) && ms < minMs ? ms : minMs;
  }, nowDate.getTime());
  const seedAtIso = new Date(earliestEventMs - 1000).toISOString();
  const seedDay = toKstIsoDay(seedAtIso);

  const seedLots: PerformanceSeedLot[] = [];
  for (const code of allCodes) {
    const currentPos = state.positions.find((p) => p.code === code);
    const currentQty = currentPos?.qty ?? 0;
    const bought = buyQtyByCode.get(code) ?? 0;
    const sold = sellQtyByCode.get(code) ?? 0;
    const initialQty = currentQty + sold - bought;
    if (initialQty <= 0) continue;

    const fixturePos = fixtureInitialPositions.get(code);
    const avgPrice =
      fixturePos && fixturePos.qty === initialQty
        ? fixturePos.average
        : currentPos && currentPos.average > 0
          ? currentPos.average
          : fixturePos?.average ?? 0;
    if (avgPrice <= 0) continue;

    const inst = instrumentMap.get(code);
    const name = inst?.name ?? code;
    seedLots.push({
      code,
      name,
      qty: initialQty,
      avgPrice,
      assetKind: inferPerformanceAssetKind(name, inst?.market),
      seededAt: seedAtIso,
      seededDay: seedDay,
      costSource: 'actual',
    });
  }

  const { roundTrips } = computeTradeRoundTrips(events, { seedLots });

  // 체결일별 시계열 구성: 과거 체결일은 누적 실현 순손익 반영, 당일은 현재 `equity(state)` 장중 포인트로 연결
  const currentDemoEquity = Math.round(equity(state));
  const byDay = new Map<string, { buys: number; sells: number; realizedNet: number }>();
  for (const ev of events) {
    const entry = byDay.get(ev.tradeDay) ?? { buys: 0, sells: 0, realizedNet: 0 };
    if (ev.side === 'buy') entry.buys += 1;
    else entry.sells += 1;
    byDay.set(ev.tradeDay, entry);
  }
  for (const rt of roundTrips) {
    if (rt.matchStatus === 'unmatched_carryover' || rt.netPnlWon === null) continue;
    const entry = byDay.get(rt.sellDay) ?? { buys: 0, sells: 0, realizedNet: 0 };
    entry.realizedNet += rt.netPnlWon;
    byDay.set(rt.sellDay, entry);
  }

  const pastDays = [...byDay.keys()].filter((d) => d < todayDay).sort();
  const dailyCloses: DailyCloseInput[] = [];
  let runningEquity = state.startingEquity;
  for (const day of pastDays) {
    const entry = byDay.get(day)!;
    const baseline = runningEquity;
    const closing = Math.max(0, Math.round(baseline + entry.realizedNet));
    const pnl = closing - baseline;
    const pnlPct = baseline > 0 ? Math.round(((pnl / baseline) * 100) * 10_000) / 10_000 : null;
    dailyCloses.push({
      day,
      completeness: 'complete',
      baselineEquity: baseline,
      closingEquity: closing,
      pnlAmount: pnl,
      pnlPct,
      ordersCount: entry.buys + entry.sells,
      filledBuyCount: entry.buys,
      filledSellCount: entry.sells,
    });
    runningEquity = closing;
  }

  const todayEntry = byDay.get(todayDay);
  const intradayPoint: IntradayEquityPointInput = {
    day: todayDay,
    baselineEquity: runningEquity,
    closingEquity: currentDemoEquity,
    ordersCount: (todayEntry?.buys ?? 0) + (todayEntry?.sells ?? 0),
    filledBuyCount: todayEntry?.buys ?? 0,
    filledSellCount: todayEntry?.sells ?? 0,
  };

  const series = computeDailyPerformanceSeries(dailyCloses, intradayPoint, range);

  // DEMO 보유 평가손익
  const activePositions = state.positions.filter((p) => p.qty > 0);
  let totalCost = 0;
  let totalValue = 0;
  let unpriced = 0;
  for (const p of activePositions) {
    const price = instrumentMap.get(p.code)?.price;
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
      unpriced += 1;
      continue;
    }
    totalCost += p.average * p.qty;
    totalValue += price * p.qty;
  }
  const unrealizedPnlWon = unpriced > 0 ? null : Math.round(totalValue - totalCost);
  const unrealizedReturnPct =
    unrealizedPnlWon !== null && totalCost > 0
      ? Math.round(((unrealizedPnlWon / totalCost) * 100) * 10_000) / 10_000
      : unrealizedPnlWon !== null && activePositions.length === 0
        ? 0
        : null;

  const extraNotices: string[] = [];
  if (seedLots.length > 0) {
    extraNotices.push(
      `DEMO 초기 보유 포지션 ${seedLots.length}종목(평균 매입가 기준)을 기초 매수 로트로 시드했습니다. 초기 시세와 평균가 간 초기 평가차액은 시작 자산 기준에 포함되어 있습니다.`,
    );
  }

  const summary = summarizePerformance({
    mode: 'demo',
    series,
    roundTrips,
    baselineOrigin: 'demo_starting_equity',
    unrealizedPnlWon,
    unrealizedReturnPct,
    extraNotices,
  });

  return performanceSnapshotSchema.parse({
    mode: 'demo',
    range,
    observedAt: nowDate.toISOString(),
    summary,
    series: series.points,
    roundTrips,
  });
}

/**
 * `GET /api/performance` 응답 스냅샷을 100% 로컬 DB 및 메모리 스냅샷에서 읽기 전용으로 생성한다.
 * - 외부 KIS REST API 호출 0건, DB 쓰기 0건.
 */
export function buildPerformanceSnapshot(
  deps: PerformanceDeps,
  query: PerformanceQuery,
): PerformanceSnapshot {
  const nowDate = deps.now ? deps.now() : new Date();
  if (query.mode === 'demo') {
    return buildDemoPerformanceSnapshot(deps, query.range, nowDate);
  }

  const account = deps.getAccountFingerprint();
  if (isUnconfiguredAccount(account)) {
    const emptySeries = computeDailyPerformanceSeries([], null, query.range);
    const summary = summarizePerformance({
      mode: 'kis',
      series: emptySeries,
      roundTrips: [],
      unrealizedPnlWon: null,
      unrealizedReturnPct: null,
      extraNotices: [],
    });
    return performanceSnapshotSchema.parse({
      mode: 'kis',
      range: query.range,
      observedAt: nowDate.toISOString(),
      summary,
      series: [],
      roundTrips: [],
    });
  }

  const connection = deps.getConnection();
  const symbolMeta = buildSymbolMetaMap(deps.store, connection);

  const dailyCloses = deps.store.listAutopilotDailyCloses(account);
  const events = collectKisTradeEvents(deps.store, account, symbolMeta);
  const { roundTrips } = computeTradeRoundTrips(events);

  const intradayPoint = buildKisIntradayPoint(deps, dailyCloses, events, nowDate);
  const series = computeDailyPerformanceSeries(dailyCloses, intradayPoint, query.range);
  const unrealized = computeKisUnrealized(connection);

  const extraNotices: string[] = [];
  if (unrealized.notice) extraNotices.push(unrealized.notice);

  const summary = summarizePerformance({
    mode: 'kis',
    series,
    roundTrips,
    unrealizedPnlWon: unrealized.unrealizedPnlWon,
    unrealizedReturnPct: unrealized.unrealizedReturnPct,
    extraNotices,
  });

  return performanceSnapshotSchema.parse({
    mode: 'kis',
    range: query.range,
    observedAt: nowDate.toISOString(),
    summary,
    series: series.points,
    roundTrips,
  });
}

/**
 * `/api/state`에 첨부할 경량 KIS 누적 성과 요약(`KisPerformanceSummary`)을 계산한다.
 * 대시보드가 추가 HTTP 요청 없이 관측 누적 수익률·당일 손익을 표시할 수 있게 하며,
 * 계좌가 미설정(`unconfigured`·빈 문자열)이면 DB 조회·장중 포인트 합성 없이 `null`을 조기 반환한다.
 */
export function buildKisPerformanceSummary(deps: PerformanceDeps): KisPerformanceSummary | null {
  const account = deps.getAccountFingerprint();
  if (isUnconfiguredAccount(account)) {
    return null;
  }
  const nowDate = deps.now ? deps.now() : new Date();
  const dailyCloses = deps.store.listAutopilotDailyCloses(account);
  const intradayPoint = buildKisIntradayPoint(deps, dailyCloses, [], nowDate);
  const series = computeDailyPerformanceSeries(dailyCloses, intradayPoint, 'all');

  return {
    baselineEquity: series.baselineEquity,
    baselineDay: series.baselineDay,
    currentEquity: series.currentEquity,
    totalPnlWon: series.totalPnlWon,
    totalReturnPct: series.totalReturnPct,
    twrReturnPct: series.twrReturnPct,
    dailyPnlWon: series.dailyPnlWon,
    dailyReturnPct: series.dailyReturnPct,
    observedDays: series.observedDays,
    isCashFlowAdjusted: false,
  };
}
