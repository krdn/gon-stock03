import { randomUUID } from 'node:crypto';
import { instrumentSeeds } from '../shared/fixtures.ts';
import { calendarSource, isoDay, krxTradingDates, verifyCalendar } from '../shared/krx-calendar.ts';
import {
  addDays,
  DEFAULT_SYNC_SYMBOL_LIMIT,
  DEFAULT_SYNC_UNIVERSE_CODES,
  MAX_SYNC_SYMBOL_LIMIT,
  scopeNotice,
  syncInput,
  type DailyInput,
  type DailyPrice,
  type DailyRun,
  type SyncRun,
} from '../shared/market-data.ts';
import { isPortfolioRule, portfolioCodes } from '../shared/portfolio-rules.ts';
import type { SyncInventory } from '../shared/data-inventory.ts';
import {
  afterCloseBuffer,
  classifyDailyCaptureWindow,
  isAfterRegularPostCloseWindow,
  resolveEffectiveDailyRunCaptureWindow,
  type ExchangeNotice,
} from '../shared/trading-policy.ts';
import { isQualifiedRawDailyRun } from './confirmed-bars.ts';
import { koreaDate, type KisClient } from './kis.ts';
import type { Store } from './store.ts';
import { MarketDataClosedError, type MarketData } from './market-data.ts';

/** 일봉 동기화 완료 후 비치명적 후속 훅(`onPostSync`)의 최대 벽시계 대기 시간 상한 (`30,000ms`). */
export const DEFAULT_POST_SYNC_HOOK_TIMEOUT_MS = 30_000;
/** `-135일` 다중 페이지 일봉 동기화 수집 시작 오프셋(약 90~93거래일 → 10개 전략 규칙 45~80봉 warmup 100% 활성). */
export const SYNC_DAILY_LOOKBACK_DAYS = 135;
/** 종목당 다중 페이지 일봉 수집 하드 페이지 캡(`<= 3`). */
export const MAX_SYNC_DAILY_PAGES = 3;

/**
 * 다중 페이지 일봉 배열에서 동일 거래일 중복 봉을 제거하고 거래일 오름차순 정렬 불변을 보장한다.
 * 동일 거래일에 상이한 OHLCV가 감지되면 즉시 예외를 던져 Fail-Closed 처리한다.
 */
export function deduplicateDailyBars<T extends DailyPrice>(bars: readonly T[]): T[] {
  const byDate = new Map<string, T>();
  for (const bar of bars) {
    const prev = byDate.get(bar.date);
    if (prev) {
      if (
        prev.open !== bar.open ||
        prev.high !== bar.high ||
        prev.low !== bar.low ||
        prev.close !== bar.close ||
        prev.volume !== bar.volume
      ) {
        throw new Error(`동일 거래일(${bar.date}) 상이 OHLCV 일봉 충돌이 감지되었습니다.`);
      }
      continue;
    }
    byDate.set(bar.date, bar);
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export class MarketDataSync {
  private active: SyncRun | null = null;
  private activeHasExplicitNarrowLimit = false;
  private pendingMasterRefresh = false;
  private acceptingMasterPromotion = false;
  private detachedMasterRefreshJob: Promise<void> | null = null;
  private activeJob: Promise<void> | null = null;
  private activeDailyBarsJob: Promise<void> | null = null;
  private resolveDailyBarsDone: (() => void) | null = null;
  private readonly detachedPostSyncJobs = new Set<Promise<void>>();
  private readonly deferredPostSyncTriggeredDates = new Set<string>();
  private persistedFinalRunId: string | null = null;
  private closed = false;
  get running() {
    return !this.closed && this.active !== null;
  }
  /** 일봉 저장 루프가 현재 실행 중인지 반환한다(`onPostSync` ETF PDF 후속 훅과 분리). */
  get dailyBarsRunning(): boolean {
    return !this.closed && this.activeDailyBarsJob !== null;
  }
  /** 현재 실행 중인 동기화 작업의 대상 거래일(`YYYYMMDD`)을 반환한다. */
  get activeTargetDate(): string | null {
    return !this.closed && this.active ? this.active.targetDate : null;
  }
  /**
   * 현재 실행 중인 동기화 작업이 지정 직전 거래일(`targetDate`)의 전체 장전 확정 일봉 보정 범위를
   * 이미 커버하고 있는지 판정한다(협소 `limit`, 다른 날짜, 임시 야간 수집본 제외).
   */
  isCoveringPreOpenBackfill(targetDate: string): boolean {
    if (this.closed || !this.active) return false;
    if (this.active.targetDate < targetDate) return false;
    if (this.activeHasExplicitNarrowLimit || this.active.scopeLimit < DEFAULT_SYNC_SYMBOL_LIMIT) {
      return false;
    }
    if (this.active.targetDate === targetDate) {
      const startedMs = Date.parse(this.active.startedAt);
      const effectiveMs = Number.isFinite(startedMs) ? startedMs : Date.now();
      const captureDate = new Date(effectiveMs + 9 * 60 * 60 * 1_000)
        .toISOString()
        .slice(0, 10)
        .replaceAll('-', '');
      const captureWindow = classifyDailyCaptureWindow({
        targetDate: this.active.targetDate,
        captureDate,
        completedAtMs: effectiveMs,
        notice: this.market.noticeFor(this.active.targetDate),
      });
      if (captureWindow === 'after_market_provisional') {
        return false;
      }
    }
    return true;
  }
  /**
   * 서버 종료 시 장후 시세 동기화 진입과 후속 `Store` 쓰기를 즉시 중단한다(멱등).
   * 진행 중인 비동기 작업이 늦게 완료·실패하더라도 닫힌 `Store`에 쓰기를 시도하지 않도록 가드한다.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.active = null;
    this.activeHasExplicitNarrowLimit = false;
    this.pendingMasterRefresh = false;
    this.acceptingMasterPromotion = false;
    this.signalDailyBarsDone();
    try {
      this.market.close();
    } catch {
      // 종료 경계에서 하위 마스터 수집 중단 예외를 격리한다.
    }
  }
  private signalDailyBarsDone(): void {
    const resolve = this.resolveDailyBarsDone;
    this.resolveDailyBarsDone = null;
    this.activeDailyBarsJob = null;
    resolve?.();
  }
  /**
   * 일봉 수집·저장 완료 시점까지만 대기한다(`onPostSync` ETF PDF 후속 훅 완료는 기다리지 않음).
   */
  async waitForDailyBarsIdle(): Promise<void> {
    if (this.activeDailyBarsJob) {
      await this.activeDailyBarsJob.catch(() => {});
    }
  }
  async waitForIdle(): Promise<void> {
    if (this.activeJob) {
      await this.activeJob.catch(() => {});
    }
    while (this.detachedPostSyncJobs.size > 0) {
      await Promise.all([...this.detachedPostSyncJobs].map((job) => job.catch(() => {})));
    }
  }
  constructor(
    private store: Store,
    private kis: KisClient,
    private market: MarketData,
    private scanning: () => boolean,
    private onPostSync?: (ctx: {
      runId: string;
      targetDate: string;
      trigger: 'manual' | 'post_close';
    }) => Promise<void> | void,
    private postSyncTimeoutMs = DEFAULT_POST_SYNC_HOOK_TIMEOUT_MS,
  ) {}
  setPostSyncHook(
    hook: (ctx: {
      runId: string;
      targetDate: string;
      trigger: 'manual' | 'post_close';
    }) => Promise<void> | void,
    timeoutMs?: number,
  ): void {
    this.onPostSync = hook;
    if (timeoutMs !== undefined) {
      this.postSyncTimeoutMs = timeoutMs;
    }
  }
  private canWriteStore(): boolean {
    return !this.closed && this.store.isOpen;
  }
  private persistFinished() {
    if (!this.canWriteStore()) {
      this.active = null;
      return;
    }
    if (this.active?.finishedAt && this.activeJob === null) {
      if (this.persistedFinalRunId !== this.active.runId) {
        try {
          this.store.saveSync(this.active);
          this.persistedFinalRunId = this.active.runId;
        } catch {
          // 종료 경계에서 저장소가 이미 닫힌 경우 쓰기 예외를 격리한다.
        }
      }
      this.active = null;
    }
  }
  inventory(limit: number): SyncInventory {
    this.persistFinished();
    return {
      morningScan: this.store.latestMorningScan(),
      active: this.active,
      latest: this.store.syncRuns(1, true)[0] ?? null,
      runs: this.store.syncRuns(limit),
      scopeNotice,
      serverNow: new Date().toISOString(),
    };
  }
  /**
   * 지정 거래일(`targetDate`)에 대해 애프터마켓 오염본(`after_market_provisional`)이 아닌
   * 검증 통과 원시(`raw`) 확정 일봉이 이미 저장되어 있는지 판정한다.
   */
  private hasConfirmedDailyRunForDate(targetDate: string, notice?: ExchangeNotice): boolean {
    for (const r of this.store.dailyRuns()) {
      if (!isQualifiedRawDailyRun(r)) continue;
      if (r.to > targetDate) return true;
      if (r.to === targetDate && resolveEffectiveDailyRunCaptureWindow(r, notice) !== 'after_market_provisional') {
        return true;
      }
    }
    return false;
  }
  /**
   * 일봉 동기화가 야간 애프터마켓 창(`AFTER_MARKET_WINDOW_DEFERRED`)으로 연기되더라도
   * 주식 애프터마켓과 무관한 `onPostSync`(`etfPdfSync.sync`)를 당일 1회 비차단 분리 실행한다.
   */
  private triggerDetachedPostSync(run: SyncRun): void {
    if (!this.onPostSync || !this.canWriteStore()) return;
    if (this.deferredPostSyncTriggeredDates.has(run.targetDate)) return;
    this.deferredPostSyncTriggeredDates.add(run.targetDate);
    const hook = this.onPostSync;
    const job = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const boundedTimeoutMs = Math.max(1, Math.trunc(this.postSyncTimeoutMs));
        await Promise.race([
          Promise.resolve(
            hook({
              runId: run.runId,
              targetDate: run.targetDate,
              trigger: run.trigger,
            }),
          ),
          new Promise<void>((resolveTimeout) => {
            timer = setTimeout(resolveTimeout, boundedTimeoutMs);
            timer.unref?.();
          }),
        ]);
      } catch {
        // 비치명적 후속 연계: ETF PDF 수집 예외·시간 초과가 일봉 연기 응답을 실패시키지 않는다.
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    })();
    this.detachedPostSyncJobs.add(job);
    void job.finally(() => {
      this.detachedPostSyncJobs.delete(job);
    });
  }
  start(input: unknown) {
    if (!this.canWriteStore()) {
      return {
        code: 503,
        body: {
          reasonCode: 'SERVER_SHUTTING_DOWN',
          error: '서버가 종료 중이라 동기화를 시작할 수 없습니다.',
          scopeNotice,
        },
      };
    }
    const { trigger, targetDate = koreaDate(), limit, includeMaster } = syncInput.parse(input);
    const hasExplicitNarrowLimit = Boolean(
      input &&
        typeof input === 'object' &&
        !Array.isArray(input) &&
        typeof (input as { limit?: unknown }).limit === 'number' &&
        limit < DEFAULT_SYNC_SYMBOL_LIMIT,
    );
    const today = koreaDate();
    if (targetDate > today) throw Error('미래일을 수집할 수 없습니다.');
    this.persistFinished();
    if (this.active) {
      if (includeMaster && !this.active.masterRefreshed) {
        if (this.acceptingMasterPromotion) {
          this.pendingMasterRefresh = true;
        } else {
          this.triggerDetachedMasterRefresh();
        }
      }
      return { code: 202, body: { ...this.active, scopeNotice, deduplicated: true } };
    }
    const nowMs = Date.now();
    const todayNotice = this.market.noticeFor(today);
    const afterRegularWindow =
      targetDate === today && isAfterRegularPostCloseWindow(today, nowMs, todayNotice);
    const reasonCode =
      targetDate === today && !afterCloseBuffer(today, nowMs, todayNotice)
        ? 'BEFORE_CLOSE_BUFFER'
        : this.kis.connection().configured === false
          ? 'KIS_UNCONFIGURED'
          : trigger === 'post_close' && afterRegularWindow
            ? 'AFTER_MARKET_WINDOW_DEFERRED'
            : null;
    if (!reasonCode && (this.scanning() || this.market.busy))
      return { code: 409, body: { reasonCode: 'COLLECTION_ACTIVE', error:'다른 시세 수집이 진행 중입니다.', scopeNotice } };
    if (!reasonCode && trigger === 'manual' && afterRegularWindow) {
      if (this.hasConfirmedDailyRunForDate(targetDate, todayNotice)) {
        return {
          code: 409,
          body: {
            reasonCode: 'AFTER_MARKET_WINDOW_GUARD',
            error:
              '당일 정규장 확정 일봉이 이미 존재하여 애프터마켓 이후 덮어쓰기를 차단했습니다.',
            scopeNotice,
          },
        };
      }
    }
    const manualProvisionalWarning =
      !reasonCode && trigger === 'manual' && afterRegularWindow
        ? '정규장 확정창(폐장+25분) 이후 수동 수집으로 after_market_provisional 격리 저장되며 morning_daily_bars 투영이 차단됩니다.'
        : undefined;
    const startedAt = new Date(nowMs).toISOString();
    const run: SyncRun = {
      runId: randomUUID(),
      trigger,
      targetDate,
      sourceLabel: trigger === 'manual' ? '수동 실행' : '장후 동기화',
      status: reasonCode ? 'skipped' : 'running',
      reasonCode,
      calendarSource,
      calendarVerified: false,
      scopeLimit: limit,
      totalSymbols: 0,
      succeededSymbols: 0,
      failedSymbols: 0,
      masterRefreshed: false,
      startedAt,
      finishedAt: reasonCode ? startedAt : null,
      summary: {
        scopeNotice,
        tier1: 0,
        tier2: 0,
        tier1Truncated: false,
        omitted: [],
        halted: [],
        mismatch: [],
        failures: [],
        ...(manualProvisionalWarning ? { message: manualProvisionalWarning } : {}),
      },
    };
    this.store.saveSync(run);
    if (reasonCode) {
      if (reasonCode === 'AFTER_MARKET_WINDOW_DEFERRED') {
        this.triggerDetachedPostSync(run);
      }
      return { code: 200, body: { ...run, scopeNotice } };
    }
    this.active = run;
    this.activeHasExplicitNarrowLimit = hasExplicitNarrowLimit;
    this.pendingMasterRefresh = false;
    this.acceptingMasterPromotion = true;
    this.activeDailyBarsJob = new Promise<void>((resolve) => {
      this.resolveDailyBarsDone = resolve;
    });
    let abortedByClose = false;
    let masterRefreshAttempted = false;
    const job = Promise.resolve()
      .then(() =>
        this.collect(run, includeMaster, hasExplicitNarrowLimit, () => {
          masterRefreshAttempted = true;
        }),
      )
      .catch((error) => {
        if (error instanceof MarketDataClosedError) {
          abortedByClose = true;
        }
        if (!this.canWriteStore()) return;
        run.status = run.succeededSymbols ? 'partial' : 'failed';
        run.reasonCode ??= error instanceof MarketDataClosedError ? error.code : 'COLLECTION_FAILED';
      })
      .finally(() => {
        this.acceptingMasterPromotion = false;
        const carryPendingMaster =
          !abortedByClose &&
          !masterRefreshAttempted &&
          (includeMaster || this.pendingMasterRefresh) &&
          !run.masterRefreshed &&
          this.canWriteStore();
        this.pendingMasterRefresh = false;
        this.signalDailyBarsDone();
        if (this.activeJob === job) {
          this.activeJob = null;
        }
        if (!this.canWriteStore()) {
          this.active = null;
          this.activeHasExplicitNarrowLimit = false;
          return;
        }
        if (run.status === 'running') {
          run.status = run.succeededSymbols ? 'partial' : 'failed';
          run.reasonCode ??= 'COLLECTION_INCOMPLETE';
        }
        run.finishedAt ??= new Date().toISOString();
        this.persistFinished();
        if (this.active === null) {
          this.activeHasExplicitNarrowLimit = false;
        }
        if (carryPendingMaster) {
          this.triggerDetachedMasterRefresh();
        }
      })
      .catch(() => {
        if (this.canWriteStore()) {
          console.error('동기화 종료 상태를 저장하지 못했습니다.');
        }
      });
    this.activeJob = job;
    return {
      code: 202,
      body: {
        ...run,
        scopeNotice,
        deduplicated: false,
        ...(manualProvisionalWarning ? { provisional: true, warning: manualProvisionalWarning } : {}),
      },
    };
  }
  private symbols(run: SyncRun, hasExplicitNarrowLimit = false) {
    const day = isoDay(run.targetDate),
      account = this.kis.accountFingerprint();
    const dates = krxTradingDates(addDays(run.targetDate, -30), run.targetDate).slice(-5).reverse();
    const candidates = this.store.syncCandidateCodes(account, dates.map(isoDay));
    const held =
      this.kis
        .connection()
        .balance?.positions.filter((p) => p.qty > 0)
        .map((p) => p.code) ?? [];
    const carry = this.store.carryPreviewCodes(account, day, 'next:' + day);
    const state = this.store.read();
    const instruments = new Map(this.store.masterData().instruments.map((i) => [i.code, i]));
    const protectedCodes = new Set([...held, ...carry]);
    const eligible = (code: string) => {
      const row = instruments.get(code);
      return (
        row &&
        ['ST', 'EF'].includes(row.group) &&
        row.liquidation === false &&
        (row.tradingHalted === false || (row.tradingHalted === true && protectedCodes.has(code)))
      );
    };
    run.summary.halted = [...new Set([...held, ...carry])].filter(
      (code) => instruments.get(code)?.tradingHalted,
    );
    const tier1 = [...new Set(['069500', '229200', ...held, ...carry, ...candidates])].filter(eligible);
    const strategies = state.strategies.toSorted(
      (a, b) => Number(b.environment === 'kis-paper') - Number(a.environment === 'kis-paper'),
    );
    const strategyCodes = strategies.flatMap((s) =>
      isPortfolioRule(s.rule) ? portfolioCodes(s.rule) : [s.code],
    );
    const coreProtected = [...new Set([...tier1, ...DEFAULT_SYNC_UNIVERSE_CODES])].filter(eligible);
    if (!hasExplicitNarrowLimit && run.scopeLimit < coreProtected.length) {
      run.scopeLimit = Math.min(MAX_SYNC_SYMBOL_LIMIT, coreProtected.length);
    }
    const symbols = [
      ...new Set([
        ...tier1,
        ...DEFAULT_SYNC_UNIVERSE_CODES,
        ...state.watchlist,
        ...strategyCodes,
        ...instrumentSeeds.map((i) => i.code),
      ]),
    ]
      .filter(eligible)
      .slice(0, run.scopeLimit);
    run.summary.tier1 = Math.min(tier1.length, run.scopeLimit);
    run.summary.tier2 = symbols.length - run.summary.tier1;
    run.summary.omitted = tier1.slice(run.scopeLimit);
    run.summary.tier1Truncated = run.summary.omitted.length > 0;
    return symbols;
  }
  private async collect(
    run: SyncRun,
    includeMaster: boolean,
    hasExplicitNarrowLimit = false,
    onMasterRefreshAttempted?: () => void,
  ) {
    if (!this.canWriteStore()) return;
    let masterRefreshError: unknown = null;
    const tryRefreshMastersOnce = async (): Promise<void> => {
      onMasterRefreshAttempted?.();
      this.pendingMasterRefresh = false;
      if (this.detachedMasterRefreshJob) {
        await this.detachedMasterRefreshJob.catch(() => {});
        if (!this.canWriteStore()) return;
      }
      try {
        await this.market.syncMastersAtomic(run.runId);
        if (!this.canWriteStore()) return;
        run.masterRefreshed = true;
        masterRefreshError = null;
        this.store.saveSync(run);
      } catch (error) {
        if (error instanceof MarketDataClosedError || !this.canWriteStore()) {
          throw error;
        }
        masterRefreshError = error;
      } finally {
        // 진행 중 합류한 중복 승격 요청은 이번 1회 마스터 갱신 시도로 함께 소비해 중복 분리 재시도를 방지한다.
        this.pendingMasterRefresh = false;
      }
    };
    // 초기 빈 저장소 부트스트랩(기존 마스터 0건)만 선행 수집하고,
    // 기존 마스터가 존재하면 공개 ZIP 장애(503/타임아웃)가 일봉 수집을 차단(SPOF)하지 않도록 일봉 루프 뒤에서 갱신한다.
    const needsBootstrapMaster =
      (includeMaster || this.pendingMasterRefresh) && this.store.masterData().instruments.length === 0;
    if (needsBootstrapMaster) {
      await tryRefreshMastersOnce();
    }
    if (!this.canWriteStore()) return;
    let symbols = this.symbols(run, hasExplicitNarrowLimit);
    // 기존 마스터 스냅샷이 있더라도 기준 종목(069500)이 누락·비적격인 상태에서 includeMaster 또는 승격(pendingMasterRefresh)이 요청된 경우,
    // REFERENCE_UNAVAILABLE로 바로 실패시키기 전에 마스터를 1회 복구 갱신한 뒤 심볼 목록을 재산출한다.
    if (
      symbols[0] !== '069500' &&
      (includeMaster || this.pendingMasterRefresh) &&
      !run.masterRefreshed &&
      masterRefreshError === null
    ) {
      await tryRefreshMastersOnce();
      if (!this.canWriteStore()) return;
      symbols = this.symbols(run, hasExplicitNarrowLimit);
    }
    run.totalSymbols = symbols.length;
    this.store.saveSync(run);
    if (symbols[0] !== '069500') {
      run.reasonCode = 'REFERENCE_UNAVAILABLE';
      throw Error();
    }
    const to = run.targetDate,
      from = addDays(to, -SYNC_DAILY_LOOKBACK_DAYS);
    let calendar: DailyInput['calendar'];
    for (const code of symbols) {
      if (!this.canWriteStore()) return;
      const source = run.trigger === 'manual' ? 'manual_sync' : 'post_close_sync';
      let result: DailyRun = this.market.start(
        { id: randomUUID(), code, from, to, adjustment: 'raw' },
        { triggerSource: source, syncRunId: run.runId },
      );
      let pagesFetched = 0;
      let guardFailureReason: string | null = null;
      while (result.nextDate !== null) {
        if (!this.canWriteStore()) return;
        const currentCursor = result.nextDate;
        // 가드 2(사전): 수집 구간 하한(nextDate < from) 또는 상한(nextDate > to) 이탈 시 즉시 중단
        if (currentCursor < from || currentCursor > to) {
          guardFailureReason = currentCursor < from ? 'CURSOR_BELOW_FROM' : 'CURSOR_ABOVE_TO';
          break;
        }
        // 가드 3(사전): maxPages <= 3 하드 페이지 캡
        if (pagesFetched >= MAX_SYNC_DAILY_PAGES) {
          guardFailureReason = 'MAX_PAGES_EXCEEDED';
          break;
        }
        result = await this.market.step(result.id, {
          syncId: run.runId,
          source,
          calendar: (allBars, coverageComplete) => {
            if (!coverageComplete) return undefined;
            if (code === '069500') {
              const deduped = deduplicateDailyBars(allBars);
              const check = verifyCalendar(from, to, deduped, (day) => this.market.noticeFor(day));
              run.summary.mismatch = check.mismatch;
              run.calendarVerified = check.verified;
              if (check.verified) calendar = { source: calendarSource, dates: check.dates };
            }
            return calendar;
          },
        });
        pagesFetched += 1;
        if (!this.canWriteStore()) return;
        if (result.status.error) {
          break;
        }
        if (result.nextDate !== null) {
          // 가드 2: 하한 도달/이탈(nextDate < from) 또는 상한 이탈(nextDate > to) 즉시 중단
          if (result.nextDate < from || result.nextDate > to) {
            guardFailureReason = result.nextDate < from ? 'CURSOR_BELOW_FROM' : 'CURSOR_ABOVE_TO';
            break;
          }
          // 가드 1: 잔여 수집 구간([nextDate, to]) 단조 감소 위반(커서 정체·역행 nextDate <= currentCursor) 즉시 중단(무한 루프 차단)
          if (result.nextDate <= currentCursor) {
            guardFailureReason = 'CURSOR_NON_MONOTONIC';
            break;
          }
          // 가드 3: maxPages <= 3 하드 페이지 캡 도달 시 미완료 상태로 즉시 중단
          if (pagesFetched >= MAX_SYNC_DAILY_PAGES) {
            guardFailureReason = 'MAX_PAGES_EXCEEDED';
            break;
          }
        }
      }
      if (!this.canWriteStore()) return;
      // 부분 실패·종료 가드 중단 Fail-Closed: 미완성 DailyRun이 최신 완료 run으로 잘못 승격되지 않도록 complete=false 고정
      if (guardFailureReason !== null || !result.coverageComplete || result.nextDate !== null) {
        const persisted = this.store.dailyRun(result.id);
        if (persisted && (persisted.status.complete || persisted.quality.state === 'passed')) {
          const downgraded: DailyRun = {
            ...persisted,
            coverageComplete: false,
            quality: {
              ...persisted.quality,
              state: persisted.quality.state === 'passed' ? 'failed' : persisted.quality.state,
            },
            status: {
              ...persisted.status,
              phase: 'partial',
              complete: false,
              error: persisted.status.error ?? guardFailureReason ?? 'COLLECTION_INCOMPLETE',
            },
          };
          this.store.saveDaily(downgraded);
          result = downgraded;
        }
      }
      const symbolSucceeded =
        guardFailureReason === null &&
        !result.status.error &&
        result.coverageComplete &&
        result.nextDate === null &&
        result.status.complete &&
        result.quality.state === 'passed';
      if (symbolSucceeded) run.succeededSymbols++;
      else {
        run.failedSymbols++;
        run.summary.failures.push({
          code,
          reason:
            guardFailureReason ?? (result.status.error ? 'DAILY_FAILED' : result.quality.state),
        });
      }
      this.store.saveSync(run);
      if (
        code === '069500' &&
        (guardFailureReason !== null ||
          !result.coverageComplete ||
          result.nextDate !== null ||
          Boolean(result.status.error) ||
          result.quality.state === 'failed')
      ) {
        run.reasonCode = 'REFERENCE_UNAVAILABLE';
        throw Error();
      }
    }
    if (!this.canWriteStore()) return;
    // Step 2: 심볼 일봉 수집 완료 후 마스터 갱신(최초 includeMaster 또는 중복 합류 승격)을 드레인하고
    // 승격 접수 경계를 동기적으로 닫아 최종 상태 확정 전후 마이크로태스크 유실 및 사후 상태 변조를 구조적으로 차단한다.
    let shouldRefreshMaster = includeMaster;
    while ((shouldRefreshMaster || this.pendingMasterRefresh) && !run.masterRefreshed && this.canWriteStore()) {
      shouldRefreshMaster = false;
      this.pendingMasterRefresh = false;
      await tryRefreshMastersOnce();
      if (masterRefreshError !== null) {
        break;
      }
    }
    if (!this.canWriteStore()) return;
    // 여기서부터는 동기 구간(await 없음): 승격 접수 마감 + 최종 상태 1회 확정
    this.acceptingMasterPromotion = false;
    const masterFailed = masterRefreshError !== null && !run.masterRefreshed;
    if (masterFailed) {
      const detail =
        masterRefreshError instanceof Error && masterRefreshError.message
          ? masterRefreshError.message
          : '마스터 다운로드 오류';
      const masterNote = `마스터 갱신 실패: ${detail}`;
      run.summary.message = run.summary.message
        ? `${run.summary.message} / ${masterNote}`
        : masterNote;
    }
    run.status =
      run.failedSymbols || masterFailed
        ? run.succeededSymbols
          ? 'partial'
          : 'failed'
        : 'succeeded';
    if (!run.calendarVerified) run.reasonCode = 'CALENDAR_UNVERIFIED';
    if (masterFailed) run.reasonCode ??= 'MASTER_REFRESH_FAILED';
    run.finishedAt = new Date().toISOString();
    this.store.saveSync(run);
    this.persistedFinalRunId = run.runId;
    // 일봉·마스터 최종 상태 저장 완료 즉시 신호를 해제해 후속 ETF PDF 훅 지연이 장전 SignalBook 재구축을 막지 않도록 분리한다.
    this.signalDailyBarsDone();
    if (this.onPostSync && this.canWriteStore()) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const boundedTimeoutMs = Math.max(1, Math.trunc(this.postSyncTimeoutMs));
        await Promise.race([
          Promise.resolve(
            this.onPostSync({
              runId: run.runId,
              targetDate: run.targetDate,
              trigger: run.trigger,
            }),
          ),
          new Promise<void>((resolveTimeout) => {
            timer = setTimeout(resolveTimeout, boundedTimeoutMs);
            timer.unref?.();
          }),
        ]);
      } catch {
        // 비치명적 후속 연계: ETF PDF 수집 예외·시간 초과가 이미 저장된 일봉 동기화(SyncRun) 완료 상태를 실패시키지 않는다.
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
  }
  /**
   * 이미 최종 상태가 확정된 구간(`onPostSync` 또는 종료 직전 마이크로태스크)에 도착한 `includeMaster: true` 요청을
   * 확정된 `SyncRun` 상태 변조 없이 단일-비행(single-flight) 후속 마스터 갱신으로 분리 실행한다.
   */
  private triggerDetachedMasterRefresh(): void {
    if (!this.canWriteStore()) return;
    if (this.detachedMasterRefreshJob) return;
    const job = (async () => {
      try {
        await this.market.syncMastersAtomic();
      } catch (error) {
        // 사후 분리 마스터 갱신 실패가 이미 확정된 market_sync_runs · autopilot_daily_close 원장을 변조하지 않도록 격리하되,
        // 장애 추적을 위해 구조화된 경고 로그를 남긴다.
        if (this.canWriteStore() && !(error instanceof MarketDataClosedError)) {
          const reason = error instanceof Error ? error.message : String(error);
          console.warn(
            JSON.stringify({
              event: 'detached_master_refresh_failed',
              timestamp: new Date().toISOString(),
              reason,
            }),
          );
        }
      }
    })();
    this.detachedMasterRefreshJob = job;
    this.detachedPostSyncJobs.add(job);
    void job.finally(() => {
      if (this.detachedMasterRefreshJob === job) {
        this.detachedMasterRefreshJob = null;
      }
      this.detachedPostSyncJobs.delete(job);
    });
  }
}
