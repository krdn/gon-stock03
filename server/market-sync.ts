import { randomUUID } from 'node:crypto';
import { instrumentSeeds } from '../shared/fixtures.ts';
import { calendarSource, isoDay, krxTradingDates, verifyCalendar } from '../shared/krx-calendar.ts';
import { addDays, scopeNotice, syncInput, type DailyInput, type SyncRun } from '../shared/market-data.ts';
import type { SyncInventory } from '../shared/data-inventory.ts';
import { afterCloseBuffer } from '../shared/trading-policy.ts';
import { koreaDate, type KisClient } from './kis.ts';
import type { Store } from './store.ts';
import { MarketDataClosedError, type MarketData } from './market-data.ts';

/** 일봉 동기화 완료 후 비치명적 후속 훅(`onPostSync`)의 최대 벽시계 대기 시간 상한 (`30,000ms`). */
export const DEFAULT_POST_SYNC_HOOK_TIMEOUT_MS = 30_000;

export class MarketDataSync {
  private active: SyncRun | null = null;
  private activeJob: Promise<void> | null = null;
  private persistedFinalRunId: string | null = null;
  private closed = false;
  get running() {
    return !this.closed && this.active !== null;
  }
  /**
   * 서버 종료 시 장후 시세 동기화 진입과 후속 `Store` 쓰기를 즉시 중단한다(멱등).
   * 진행 중인 비동기 작업이 늦게 완료·실패하더라도 닫힌 `Store`에 쓰기를 시도하지 않도록 가드한다.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.active = null;
    try {
      this.market.close();
    } catch {
      // 종료 경계에서 하위 마스터 수집 중단 예외를 격리한다.
    }
  }
  async waitForIdle(): Promise<void> {
    if (this.activeJob) {
      await this.activeJob.catch(() => {});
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
    const today = koreaDate();
    if (targetDate > today) throw Error('미래일을 수집할 수 없습니다.');
    this.persistFinished();
    if (this.active) return { code: 202, body: { ...this.active, scopeNotice, deduplicated: true } };
    const reasonCode =
      targetDate === today && !afterCloseBuffer(today, Date.now(), this.market.noticeFor(today))
        ? 'BEFORE_CLOSE_BUFFER'
        : this.kis.connection().configured === false
          ? 'KIS_UNCONFIGURED'
          : null;
    if (!reasonCode && (this.scanning() || this.market.busy))
      return { code: 409, body: { reasonCode: 'COLLECTION_ACTIVE', error:'다른 시세 수집이 진행 중입니다.', scopeNotice } };
    const startedAt = new Date().toISOString();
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
      },
    };
    this.store.saveSync(run);
    if (reasonCode) return { code: 200, body: { ...run, scopeNotice } };
    this.active = run;
    const job = Promise.resolve()
      .then(() => this.collect(run, includeMaster))
      .catch((error) => {
        if (!this.canWriteStore()) return;
        run.status = run.succeededSymbols ? 'partial' : 'failed';
        run.reasonCode ??= error instanceof MarketDataClosedError ? error.code : 'COLLECTION_FAILED';
      })
      .finally(() => {
        if (this.activeJob === job) this.activeJob = null;
        if (!this.canWriteStore()) {
          this.active = null;
          return;
        }
        if (run.status === 'running') {
          run.status = run.succeededSymbols ? 'partial' : 'failed';
          run.reasonCode ??= 'COLLECTION_INCOMPLETE';
        }
        run.finishedAt ??= new Date().toISOString();
        this.persistFinished();
      })
      .catch(() => {
        if (this.canWriteStore()) {
          console.error('동기화 종료 상태를 저장하지 못했습니다.');
        }
      });
    this.activeJob = job;
    return { code: 202, body: { ...run, scopeNotice, deduplicated: false } };
  }
  private symbols(run: SyncRun) {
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
    const symbols = [
      ...new Set([
        ...tier1,
        ...state.watchlist,
        ...strategies.map((s) => s.code),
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
  private async collect(run: SyncRun, includeMaster: boolean) {
    if (!this.canWriteStore()) return;
    if (includeMaster) {
      await this.market.syncMastersAtomic(run.runId);
      if (!this.canWriteStore()) return;
      run.masterRefreshed = true;
      this.store.saveSync(run);
    }
    if (!this.canWriteStore()) return;
    const symbols = this.symbols(run);
    run.totalSymbols = symbols.length;
    this.store.saveSync(run);
    if (symbols[0] !== '069500') {
      run.reasonCode = 'REFERENCE_UNAVAILABLE';
      throw Error();
    }
    const to = run.targetDate,
      from = addDays(to, -60);
    let calendar: DailyInput['calendar'];
    for (const code of symbols) {
      if (!this.canWriteStore()) return;
      const source = run.trigger === 'manual' ? 'manual_sync' : 'post_close_sync';
      const daily = this.market.start({ id: randomUUID(), code, from, to, adjustment: 'raw' },
        { triggerSource: source, syncRunId: run.runId });
      const result = await this.market.step(daily.id, {
        syncId: run.runId,
        source,
        calendar: (page) => {
          if (code === '069500') {
            const check = verifyCalendar(from, to, page, (day) => this.market.noticeFor(day));
            run.summary.mismatch = check.mismatch;
            run.calendarVerified = check.verified;
            if (check.verified) calendar = { source: calendarSource, dates: check.dates };
          }
          return calendar;
        },
      });
      if (!this.canWriteStore()) return;
      if (result.quality.state === 'passed') run.succeededSymbols++;
      else {
        run.failedSymbols++;
        run.summary.failures.push({
          code,
          reason: result.status.error ? 'DAILY_FAILED' : result.quality.state,
        });
      }
      this.store.saveSync(run);
      if (code === '069500' && (!result.coverageComplete || result.quality.state === 'failed')) {
        run.reasonCode = 'REFERENCE_UNAVAILABLE';
        throw Error();
      }
    }
    if (!this.canWriteStore()) return;
    run.status = run.failedSymbols ? (run.succeededSymbols ? 'partial' : 'failed') : 'succeeded';
    if (!run.calendarVerified) run.reasonCode = 'CALENDAR_UNVERIFIED';
    run.finishedAt = new Date().toISOString();
    this.store.saveSync(run);
    this.persistedFinalRunId = run.runId;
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
}
