import { randomUUID } from 'node:crypto';
import { checkCalendarFreshness, isKrxTradingDay } from '../../shared/krx-calendar.ts';
import type { ConnectionState, KisQuote } from '../../shared/model.ts';
import {
  AUTOPILOT_LEDGER_BUY_CAP,
  AUTOPILOT_LEDGER_HARD_CAP,
  paperAutopilotArmInputSchema,
  paperAutopilotDisarmInputSchema,
  paperAutopilotPolicyUpdateInputSchema,
  paperAutopilotSnapshotSchema,
  type PaperAutopilotDailyClose,
  type PaperAutopilotEvent,
  type PaperAutopilotEventKind,
  type PaperAutopilotHaltReason,
  type PaperAutopilotOrderIntent,
  type PaperAutopilotPhase,
  type PaperAutopilotPolicy,
  type PaperAutopilotPositionState,
  type PaperAutopilotSignalBook,
  type PaperAutopilotSnapshot,
  type PaperAutopilotWsMode,
} from '../../shared/paper-autopilot.ts';
import { afterCloseBuffer, krxHours, type ExchangeNotice } from '../../shared/trading-policy.ts';
import { APPROVAL_COOLDOWN_MS, type KisClient } from '../kis.ts';
import type { MarketDataSync } from '../market-sync.ts';
import { seoulDay } from '../morning.ts';
import { AUTOPILOT_SUBMIT_CAPABILITY, type AutopilotSubmitContext, type PaperBroker } from '../paper.ts';
import type { AutopilotRealtimeTick, Realtime } from '../realtime.ts';
import type { Store } from '../store.ts';
import {
  computeAutopilotSignalKey,
  planAutopilotBuyOrder,
  planAutopilotSellOrder,
} from './execution-planner.ts';
import {
  buildAutopilotSignalBook,
  loadConfirmedPriorBars,
  type PromotedStudioCandidateInput,
} from './signal-book.ts';

export class AutopilotHttpError extends Error {
  constructor(
    readonly status: number,
    readonly reasonCode: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AutopilotHttpError';
  }
}

type QueuePriority = 1 | 2 | 3;

interface QueuedTask<T> {
  priority: QueuePriority;
  seq: number;
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

/**
 * 3단 직렬 우선순위 큐 (`1: 보호매도·필수 대조` > `2: 신규 매수·일반 청산` > `3: 방어 시세 폴링·장후 마감`).
 */
class PrioritySerialQueue {
  private pending: QueuedTask<unknown>[] = [];
  private activePriority: QueuePriority | null = null;
  private seq = 0;
  private idleWaiters: Array<() => void> = [];

  enqueue<T>(priority: QueuePriority, run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.pending.push({
        priority,
        seq: ++this.seq,
        run: run as () => Promise<unknown>,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.pending.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
      this.pump();
    });
  }

  hasHighPriorityPendingOrActive(): boolean {
    if (this.activePriority !== null && this.activePriority <= 2) return true;
    return this.pending.some((item) => item.priority <= 2);
  }

  isBusy(): boolean {
    return this.activePriority !== null || this.pending.length > 0;
  }

  async drain(): Promise<void> {
    if (!this.isBusy()) return;
    await new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  clearPendingLowerThan(minKeepPriority: QueuePriority = 1) {
    const kept: QueuedTask<unknown>[] = [];
    for (const item of this.pending) {
      if (item.priority <= minKeepPriority) {
        kept.push(item);
      } else {
        item.reject(new Error('자율 운용 상태 전환으로 대기 작업을 취소했습니다.'));
      }
    }
    this.pending = kept;
  }

  private pump(): void {
    if (this.activePriority !== null) return;
    const next = this.pending.shift();
    if (!next) {
      const waiters = this.idleWaiters.splice(0);
      for (const notify of waiters) notify();
      return;
    }
    this.activePriority = next.priority;
    void Promise.resolve()
      .then(next.run)
      .then(
        (val) => next.resolve(val),
        (err) => next.reject(err),
      )
      .finally(() => {
        this.activePriority = null;
        this.pump();
      });
  }
}

export interface PaperAutopilotOptions {
  store: Store;
  kis: KisClient;
  paper: PaperBroker;
  realtime: Realtime;
  sync: MarketDataSync;
  dedicatedRun: boolean;
  now?: () => number;
  notice?: ExchangeNotice;
  readPromotedStudioCandidates?: () => readonly PromotedStudioCandidateInput[];
}

export class PaperAutopilot {
  private readonly store: Store;
  private readonly kis: KisClient;
  private readonly paper: PaperBroker;
  private readonly realtime: Realtime;
  private readonly sync: MarketDataSync;
  private readonly dedicatedRun: boolean;
  private readonly now: () => number;
  private readonly notice?: ExchangeNotice;
  private readonly readPromotedStudioCandidates?: () => readonly PromotedStudioCandidateInput[];
  private readonly queue = new PrioritySerialQueue();

  private armed = false;
  private armedAt: string | null = null;
  private phase: PaperAutopilotPhase;
  private wsMode: PaperAutopilotWsMode = 'idle';
  private haltReason: PaperAutopilotHaltReason = null;
  private lastDefensePollAt: string | null = null;
  private lastDefensePollMs = -Infinity;
  private nextWsReconnectAtMs = -Infinity;
  private wsReconnectAttempts = 0;
  private supervisorTimer?: ReturnType<typeof setInterval>;
  private supervisorRunning = false;
  private inFlightSignalKeys = new Set<string>();
  private shadowRecordedKeys = new Set<string>();

  constructor(options: PaperAutopilotOptions) {
    this.store = options.store;
    this.kis = options.kis;
    this.paper = options.paper;
    this.realtime = options.realtime;
    this.sync = options.sync;
    this.dedicatedRun = options.dedicatedRun;
    this.now = options.now ?? Date.now;
    this.notice = options.notice;
    this.readPromotedStudioCandidates = options.readPromotedStudioCandidates;

    this.phase = this.dedicatedRun ? 'restricted_disabled' : 'disarmed';

    // 네트워크/타이머 자동 시작 없음(100% Inert 초기화)
    this.paper.setAutopilotBalanceObserver((connection) => this.handleBalanceObserved(connection));
    this.realtime.setAutopilotHooks({
      onTick: (tick) => {
        void this.handleWsTick(tick);
      },
      onReady: () => {
        if (!this.armed) return;
        this.wsMode = 'live_ws';
        this.phase = 'live_ws';
        this.wsReconnectAttempts = 0;
        this.recordEvent('info', 'ws_mode', '실시간 구독 및 REST 대조 완료', '신선한 WS 시세 기반 자율 감시를 활성화했습니다.');
      },
      onNotice: () => {
        if (!this.armed) return;
        void this.queue
          .enqueue(1, async () => {
            const refreshed = await this.paper.refresh(true);
            this.syncPositionsFromConnection(refreshed.connection, seoulDay(this.now()));
          })
          .catch(() => {
            /* 대조 실패는 onReconcileFailed/수퍼바이저에서 방어 모드로 전환 */
          });
      },
      onDisconnected: (reason) => {
        if (!this.armed) return;
        this.enterDefenseOnly(reason);
      },
      onReconcileFailed: () => {
        if (!this.armed) return;
        this.enterDefenseOnly('실시간 대조 미완료 · REST 방어 모드로 보호 감시 전환');
      },
    });
  }

  isArmed(): boolean {
    return this.armed;
  }

  private accountKey(): string {
    return this.kis.configured() ? this.kis.accountFingerprint() : 'unconfigured';
  }

  private sanitizeText(raw: string, extraSecrets: readonly (string | undefined | null)[] = []): string {
    const htsId = this.realtime.configuredHtsId();
    const approvalKey = this.realtime.configuredApprovalKey();
    return this.kis.redactSensitive(raw, [htsId, approvalKey, ...extraSecrets]);
  }

  private recordEvent(
    level: PaperAutopilotEvent['level'],
    kind: PaperAutopilotEventKind,
    title: string,
    detail: string,
    code?: string,
  ) {
    const nowMs = this.now();
    const day = seoulDay(nowMs);
    const event: PaperAutopilotEvent = {
      id: randomUUID(),
      at: new Date(nowMs).toISOString(),
      day,
      level,
      kind,
      ...(code && /^\d{6}$/.test(code) ? { code } : {}),
      title: this.sanitizeText(title).slice(0, 160),
      detail: this.sanitizeText(detail).slice(0, 600),
    };
    try {
      this.store.appendAutopilotEvent(this.accountKey(), event);
    } catch {
      // 이벤트 기록 실패로 보호 동작이 중단되지 않도록 격리
    }
  }

  private isWithinRegularSession(dayIso: string, atMs: number): boolean {
    if (!isKrxTradingDay(dayIso)) return false;
    const hours = krxHours(dayIso, this.notice);
    const startMs = Date.parse(`${dayIso}T${hours.open}:00+09:00`);
    const endMs = Date.parse(`${dayIso}T${hours.close}:00+09:00`);
    return Number.isFinite(startMs) && Number.isFinite(endMs) && atMs >= startMs && atMs < endMs;
  }

  private checkRuntimeSafetyGuards(dayIso: string): void {
    if (this.dedicatedRun) {
      this.armed = false;
      this.phase = 'restricted_disabled';
      return;
    }
    if (this.store.read().risk.halted) {
      if (this.armed || this.haltReason !== 'risk_halted') {
        this.haltInternal('risk_halted', '전역 긴급정지(risk.halted)가 활성화되어 자율 모의매매를 즉시 정지했습니다.');
      }
      return;
    }
    const cal = checkCalendarFreshness(dayIso);
    if (!cal.fresh && this.armed) {
      this.haltInternal(
        'calendar_stale',
        cal.warning ?? 'KRX 거래일 달력 스냅샷 미검증 연도에 진입하여 자율 운용을 즉시 정지했습니다.',
      );
      return;
    }
    if (
      this.armed &&
      this.store.paperOrders().some((o) => o.status === 'unknown')
    ) {
      this.haltInternal('unknown_order', '응답 불명(unknown) 주문이 감지되어 수동 복구 전까지 자율 운용을 정지했습니다.');
    }
  }

  private haltInternal(reason: Exclude<PaperAutopilotHaltReason, null>, detail: string): void {
    const wasArmed = this.armed;
    const prevReason = this.haltReason;
    this.armed = false;
    this.armedAt = null;
    this.phase = 'halted';
    this.wsMode = 'idle';
    this.haltReason = reason;
    this.stopSupervisorTimer();
    this.realtime.stopAutopilot();
    if (reason === 'risk_halted') {
      this.queue.clearPendingLowerThan(1);
    }
    try {
      this.store.setAutopilotArmedState(false, null);
    } catch {
      // ignore storage error during emergency halt
    }
    if (wasArmed || prevReason !== reason) {
      this.recordEvent('error', 'halted', `자율 운용 강제 정지 (${reason})`, detail);
    }
  }

  onRiskHalt(): void {
    this.haltInternal('risk_halted', '전역 긴급정지 요청으로 자율 운용과 실시간 세션을 즉시 해제했습니다.');
  }

  private stopSupervisorTimer(): void {
    if (this.supervisorTimer) {
      clearInterval(this.supervisorTimer);
      this.supervisorTimer = undefined;
    }
  }

  private startSupervisorTimer(): void {
    this.stopSupervisorTimer();
    this.supervisorTimer = setInterval(() => {
      void this.runSupervisorTick();
    }, 2_000);
    this.supervisorTimer.unref();
  }

  close(): void {
    this.stopSupervisorTimer();
    this.armed = false;
    this.wsMode = 'idle';
    this.realtime.stopAutopilot();
  }

  private handleBalanceObserved(connection: ConnectionState): void {
    const account = this.paper.morningAccount();
    if (!account || !connection.balance || !connection.status.complete || connection.status.phase !== 'ready') {
      return;
    }
    const nowMs = this.now();
    const day = seoulDay(nowMs);
    const cfg = this.store.autopilotConfig();
    const effectiveDailyLoss = Math.min(cfg.policy.dailyLossLimit, this.store.read().risk.dailyLoss);
    const latch = this.store.observeAutopilotLossLatch(
      account,
      day,
      connection.balance.totalEquity,
      effectiveDailyLoss,
      new Date(nowMs).toISOString(),
      this.armed,
    );
    if (latch?.newlyLocked) {
      this.recordEvent(
        'warning',
        'loss_latched',
        '일일 손실 한도 영속 래치 잠금',
        `당일 누적 평가손실이 한도(${effectiveDailyLoss.toLocaleString('ko-KR')}원) 이상에 도달하여 신규 매수를 차단하고 보유 포지션 보호매도만 유지합니다.`,
      );
    }
  }

  private resolveInstrumentKind(code: string): 'stock' | 'etf' {
    const masterRow = this.store.masterData().instruments.find((i) => i.code === code);
    if (masterRow) return masterRow.kind;
    const seedRow = this.store.read().instruments.find((i) => i.code === code);
    if (seedRow?.market === 'ETF') return 'etf';
    return 'stock';
  }

  private computePositionState(params: {
    code: string;
    name: string;
    kind: 'stock' | 'etf';
    qty: number;
    sellableQty: number;
    averagePrice: number;
    currentPrice: number | null;
    prior?: PaperAutopilotPositionState;
    atrValue: number | null;
    policy: PaperAutopilotPolicy;
    day: string;
    nowIso: string;
  }): PaperAutopilotPositionState {
    const {
      code,
      name,
      kind,
      qty,
      sellableQty,
      averagePrice,
      currentPrice,
      prior,
      atrValue,
      policy,
      day,
      nowIso,
    } = params;
    const safeAvg = averagePrice > 0 ? averagePrice : (currentPrice ?? prior?.averagePrice ?? 1);
    const observedHigh = Math.max(
      safeAvg,
      currentPrice ?? 0,
      prior?.highestPrice ?? 0,
    );
    const stopLossPrice = Math.max(0, Math.floor(safeAvg * (1 - policy.stopLossPct / 100)));
    const effectiveAtr = atrValue ?? prior?.atrValue ?? null;
    let chandelierStopPrice: number | null = null;
    if (policy.useChandelierTrail && effectiveAtr !== null && effectiveAtr > 0) {
      const rawTrail = Math.max(0, Math.floor(observedHigh - policy.atrMultiplier * effectiveAtr));
      chandelierStopPrice = Math.max(prior?.chandelierStopPrice ?? 0, rawTrail);
    }
    const effectiveStopPrice =
      policy.useChandelierTrail && chandelierStopPrice !== null
        ? Math.max(stopLossPrice, chandelierStopPrice)
        : stopLossPrice;
    const takeProfitPrice = Math.max(1, Math.ceil(safeAvg * (1 + policy.takeProfitPct / 100)));
    const refPrice = currentPrice ?? safeAvg;
    const distanceToStopPct =
      effectiveStopPrice > 0 ? ((refPrice - effectiveStopPrice) / effectiveStopPrice) * 100 : null;

    return {
      code,
      name,
      kind,
      qty,
      sellableQty,
      averagePrice: safeAvg,
      currentPrice,
      highestPrice: observedHigh,
      atrValue: effectiveAtr,
      stopLossPrice,
      chandelierStopPrice,
      effectiveStopPrice,
      takeProfitPrice,
      distanceToStopPct,
      entryDay: prior?.entryDay ?? day,
      carriedOver: prior ? (prior.carriedOver || prior.entryDay < day) : false,
      updatedAt: nowIso,
    };
  }

  private syncPositionsFromConnection(connection: ConnectionState, day: string): PaperAutopilotPositionState[] {
    const account = this.accountKey();
    if (account === 'unconfigured' || !connection.balance) {
      return this.store.autopilotPositions(account);
    }
    const cfg = this.store.autopilotConfig();
    const existingByCode = new Map(this.store.autopilotPositions(account).map((p) => [p.code, p]));
    const book = this.store.autopilotSignalBook(account, day)?.book ?? null;
    const candByCode = new Map((book?.candidates ?? []).map((c) => [c.code, c]));
    const barsByCode = loadConfirmedPriorBars(this.store, day.replaceAll('-', ''));
    const nowIso = new Date(this.now()).toISOString();

    const nextPositions: PaperAutopilotPositionState[] = [];
    for (const row of connection.balance.positions) {
      if (row.qty <= 0 || !/^\d{6}$/.test(row.code)) continue;
      const prior = existingByCode.get(row.code);
      const cand = candByCode.get(row.code);
      let atrValue = cand?.atrValue ?? prior?.atrValue ?? null;
      if (atrValue === null) {
        const bars = barsByCode.get(row.code);
        if (bars && bars.length >= cfg.policy.atrPeriod) {
          // SignalBook 외 보유 종목도 저장 일봉이 있으면 ATR 산출
          let trSum = 0;
          const slice = bars.slice(-cfg.policy.atrPeriod);
          for (let i = 0; i < slice.length; i++) {
            const b = slice[i];
            const prevClose = i === 0 ? b.close : slice[i - 1].close;
            trSum += Math.max(b.high, prevClose) - Math.min(b.low, prevClose);
          }
          atrValue = trSum / slice.length;
        }
      }
      nextPositions.push(
        this.computePositionState({
          code: row.code,
          name: row.name || prior?.name || row.code,
          kind: this.resolveInstrumentKind(row.code),
          qty: Math.floor(row.qty),
          sellableQty: row.sellable !== undefined ? row.sellable : Math.floor(row.qty),
          averagePrice: row.average,
          currentPrice: row.price ?? prior?.currentPrice ?? null,
          prior,
          atrValue,
          policy: cfg.policy,
          day,
          nowIso,
        }),
      );
    }
    this.store.replaceAutopilotPositions(account, nextPositions);
    return nextPositions;
  }

  /**
   * 읽기 전용 스냅샷(`GET /api/autopilot` · `GET /api/state` 선택 필드).
   * 외부 KIS 네트워크 호출을 절대 수행하지 않는다.
   */
  snapshot(): PaperAutopilotSnapshot {
    const nowMs = this.now();
    const day = seoulDay(nowMs);
    this.checkRuntimeSafetyGuards(day);

    const cal = checkCalendarFreshness(day);
    const cfg = this.store.autopilotConfig();
    const state = this.store.read();
    const account = this.accountKey();
    const orders = this.store.paperOrders();
    const ledgerOrderCount = orders.length;
    const effectiveMaxOrder = Math.min(cfg.policy.maxOrderAmount, state.risk.maxOrder);
    const effectiveMaxPosition = Math.min(cfg.policy.maxPositionAmount, state.risk.maxPosition);
    const effectiveDailyLoss = Math.min(cfg.policy.dailyLossLimit, state.risk.dailyLoss);

    const latchRow = account !== 'unconfigured' ? this.store.autopilotLossLatch(account, day) : null;
    const currentEquity = this.kis.connection().balance?.totalEquity ?? null;
    const baselineEquity = latchRow?.baselineEquity ?? null;
    const drawdown =
      baselineEquity !== null && currentEquity !== null ? baselineEquity - currentEquity : null;

    const signalBook = account !== 'unconfigured' ? (this.store.autopilotSignalBook(account, day)?.book ?? null) : null;
    const positions = account !== 'unconfigured' ? this.store.autopilotPositions(account) : [];
    const dailyClose = account !== 'unconfigured' ? this.store.autopilotDailyClose(account, day) : null;
    const events = account !== 'unconfigured' ? this.store.autopilotEvents(account) : [];
    const rtStatus = this.realtime.status();

    let phase: PaperAutopilotPhase = this.phase;
    if (this.dedicatedRun) {
      phase = 'restricted_disabled';
    } else if (!this.armed && phase !== 'halted' && phase !== 'post_close_done') {
      phase = 'disarmed';
    }

    const message = this.buildStatusMessage(phase, latchRow?.locked === true, cal.warning);

    return paperAutopilotSnapshotSchema.parse({
      revision: cfg.revision,
      armed: this.armed,
      armedAt: this.armed ? this.armedAt : null,
      phase,
      wsMode: this.armed ? this.wsMode : 'idle',
      haltReason: this.haltReason,
      day,
      calendarFresh: cal.fresh,
      calendarWarning: cal.warning,
      policy: cfg.policy,
      effectiveLimits: {
        maxOrderAmount: effectiveMaxOrder,
        maxPositionAmount: effectiveMaxPosition,
        dailyLossLimit: effectiveDailyLoss,
        minCashReservePct: cfg.policy.minCashReservePct,
        maxPositions: cfg.policy.maxPositions,
        ledgerOrderCount,
        ledgerBuyAllowed: ledgerOrderCount < AUTOPILOT_LEDGER_BUY_CAP && !(latchRow?.locked ?? false) && !state.risk.halted,
        ledgerProtectiveExitSlotsRemaining: Math.max(0, AUTOPILOT_LEDGER_HARD_CAP - ledgerOrderCount),
      },
      lossLatch: {
        day,
        baselineEquity,
        currentEquity,
        drawdown,
        dailyLossLimit: effectiveDailyLoss,
        locked: latchRow?.locked ?? false,
      },
      session: {
        hasKisCredentials: this.kis.configured(),
        hasHtsId: this.realtime.configuredHtsId().length > 0,
        wsOwned: this.realtime.socketOwner() === 'autopilot',
        socketOwner: this.realtime.socketOwner(),
        subscribedCodes: this.realtime.autopilotSubscribedCodes(),
        reconciledAt: rtStatus.reconciledAt,
        lastDefensePollAt: this.lastDefensePollAt,
      },
      signalBook,
      positions,
      dailyClose,
      events,
      message: this.sanitizeText(message),
    });
  }

  private buildStatusMessage(
    phase: PaperAutopilotPhase,
    lossLocked: boolean,
    calendarWarning: string | null,
  ): string {
    switch (phase) {
      case 'restricted_disabled':
        return '전용 실행 모드(1회 승인·단일 전략 계약)에서는 자율 모의매매가 비활성화됩니다.';
      case 'halted':
        return `안전 정지 상태(${this.haltReason ?? 'halted'}) · 원장과 위험 설정을 확인한 뒤 수동 복구하세요.`;
      case 'pre_open_ready':
        return '당일 SignalBook 확정 완료 · 정규장 개장 시각 대기 중입니다.';
      case 'live_ws':
        return lossLocked
          ? '실시간 감시 중 · 일일 손실 래치 잠금으로 신규 매수는 닫히고 보유 포지션 보호매도만 수행합니다.'
          : calendarWarning
            ? `실시간 자율 감시 중 · ${calendarWarning}`
            : '실시간 WebSocket 시세 기반 자율 모의매매 감시 중입니다.';
      case 'defense_only_rest':
        return 'DEFENSE_ONLY 방어 모드 · 신규 매수를 중단하고 보유 포지션 손절·추적손절 REST 감시만 수행합니다.';
      case 'post_close_done':
        return '당일 장후 마감·이월·일지 기록을 완료했습니다.';
      case 'arming':
        return '계좌 대조 및 실시간 구독 연결을 준비 중입니다.';
      default:
        return '비활성(Disarmed) 대기 상태 · 명시적 가동 전에는 주문을 전송하지 않습니다.';
    }
  }

  /**
   * `POST /api/autopilot/policy`: `expectedRevision` CAS 검증 후 정책을 갱신한다.
   */
  updatePolicy(rawInput: unknown): PaperAutopilotSnapshot {
    if (this.dedicatedRun) {
      throw new AutopilotHttpError(
        409,
        'RESTRICTED_MODE',
        '전용 실행 모드에서는 자율 모의매매 정책을 변경할 수 없습니다.',
      );
    }
    const parsed = paperAutopilotPolicyUpdateInputSchema.parse(rawInput);
    try {
      const updated = this.store.updateAutopilotPolicy(parsed.expectedRevision, parsed.policy);
      if (this.kis.configured()) {
        const day = seoulDay(this.now());
        const existingPositions = this.store.autopilotPositions(this.accountKey());
        if (existingPositions.length > 0) {
          const nowIso = new Date(this.now()).toISOString();
          const refreshedPositions = existingPositions.map((pos) =>
            this.computePositionState({
              code: pos.code,
              name: pos.name,
              kind: pos.kind,
              qty: pos.qty,
              sellableQty: pos.sellableQty,
              averagePrice: pos.averagePrice,
              currentPrice: pos.currentPrice,
              prior: pos,
              atrValue: pos.atrValue,
              policy: updated.policy,
              day,
              nowIso,
            }),
          );
          this.store.replaceAutopilotPositions(this.accountKey(), refreshedPositions);
        }
      }
      this.recordEvent(
        'info',
        'policy_updated',
        '자율 모의매매 정책 갱신',
        `리비전 #${updated.revision} · 모드 ${updated.policy.executionMode} · 매수방식 ${updated.policy.buyOrderMode}`,
      );
      return this.snapshot();
    } catch (err) {
      if (err && typeof err === 'object' && 'status' in err && (err as { status?: unknown }).status === 409) {
        throw new AutopilotHttpError(
          409,
          String((err as { reasonCode?: unknown }).reasonCode ?? 'REVISION_CONFLICT'),
          err instanceof Error ? err.message : '정책 리비전 충돌이 발생했습니다.',
          { currentRevision: (err as { currentRevision?: unknown }).currentRevision },
        );
      }
      throw err;
    }
  }

  /**
   * `POST /api/autopilot/arm`: 사전 안전 검증 → 초기 `paper.refresh(true)` → 기준자산 확정 → `SignalBook` 생성 → 세션 가동.
   */
  async arm(rawInput: unknown = {}): Promise<PaperAutopilotSnapshot> {
    if (this.dedicatedRun) {
      throw new AutopilotHttpError(
        409,
        'RESTRICTED_MODE',
        '전용 실행 모드에서는 자율 모의매매를 가동할 수 없습니다.',
      );
    }
    const parsed = paperAutopilotArmInputSchema.parse(rawInput ?? {});
    const cfg = this.store.autopilotConfig();
    if (parsed.expectedRevision !== undefined && parsed.expectedRevision !== cfg.revision) {
      throw new AutopilotHttpError(
        409,
        'REVISION_CONFLICT',
        '자율 운용 정책 리비전이 변경되었습니다. 최신 상태를 확인한 뒤 다시 가동하세요.',
        { currentRevision: cfg.revision },
      );
    }

    const nowMs = this.now();
    const day = seoulDay(nowMs);
    const dayCompact = day.replaceAll('-', '');

    if (this.store.read().risk.halted) {
      this.haltInternal('risk_halted', '전역 긴급정지 상태에서 가동 요청이 차단되었습니다.');
      throw new AutopilotHttpError(409, 'RISK_HALTED', '긴급정지 상태에서는 자율 모의매매를 가동할 수 없습니다.');
    }

    const cal = checkCalendarFreshness(day);
    if (!cal.fresh) {
      this.haltInternal(
        'calendar_stale',
        cal.warning ?? 'KRX 거래일 달력 스냅샷 미검증 연도입니다.',
      );
      throw new AutopilotHttpError(
        409,
        'CALENDAR_STALE',
        cal.warning ?? 'KRX 거래일 달력 스냅샷이 만료되어 자율 운용을 가동할 수 없습니다.',
      );
    }

    if (!this.kis.configured()) {
      throw new AutopilotHttpError(400, 'KIS_UNCONFIGURED', 'KIS 모의 계좌 설정이 필요합니다.');
    }

    const account = this.accountKey();
    const activeKisStrategy = this.store.read().strategies.some((s) => s.environment === 'kis-paper' && s.active);
    const morningReport = this.store.morning(account, day);
    const morningActiveToday =
      this.realtime.morningRun().armed ||
      (morningReport?.approvedAt !== null &&
        morningReport?.approvedAt !== undefined &&
        !afterCloseBuffer(dayCompact, nowMs, this.notice));
    const foreignSocketOwner =
      this.realtime.socketOwner() !== null && this.realtime.socketOwner() !== 'autopilot';

    if (activeKisStrategy || morningActiveToday || foreignSocketOwner) {
      throw new AutopilotHttpError(
        409,
        'MODE_CONFLICT',
        '장전 승인 포트폴리오·활성 KIS 전략 또는 수동 실시간 구독이 실행 중입니다. 먼저 정지한 뒤 자율 운용을 가동하세요.',
      );
    }

    if (this.store.paperOrders().some((o) => o.status === 'unknown' || o.status === 'sending')) {
      this.haltInternal('unknown_order', '미해결(unknown/sending) 주문이 존재하여 자율 운용 가동을 차단했습니다.');
      throw new AutopilotHttpError(
        409,
        'UNKNOWN_ORDER',
        '응답 불명 또는 전송 중 주문을 먼저 대조·복구하세요.',
      );
    }

    if (this.armed) {
      return this.snapshot();
    }

    this.phase = 'arming';
    let refreshed: Awaited<ReturnType<PaperBroker['refresh']>>;
    try {
      refreshed = await this.queue.enqueue(1, () => this.paper.refresh(true));
    } catch (err) {
      this.phase = 'halted';
      this.haltReason = 'reconcile_failed';
      this.recordEvent(
        'error',
        'halted',
        '초기 계좌·주문 대조 실패',
        err instanceof Error ? err.message : 'KIS 잔고·주문 대조에 실패했습니다.',
      );
      throw new AutopilotHttpError(
        503,
        'RECONCILE_FAILED',
        '초기 KIS 모의 계좌·주문 대조를 완료하지 못했습니다.',
      );
    }

    if (this.store.read().risk.halted) {
      this.haltInternal('risk_halted', '초기 대조 중 전역 긴급정지가 감지되었습니다.');
      throw new AutopilotHttpError(409, 'RISK_HALTED', '긴급정지 상태에서는 자율 모의매매를 가동할 수 없습니다.');
    }
    if (refreshed.orders.some((o) => o.status === 'unknown' || o.status === 'sending')) {
      this.haltInternal('unknown_order', '초기 대조에서 응답 불명 주문이 확인되었습니다.');
      throw new AutopilotHttpError(409, 'UNKNOWN_ORDER', '응답 불명 주문을 먼저 복구하세요.');
    }

    const latestCfg = this.store.autopilotConfig();
    const effectiveDailyLoss = Math.min(latestCfg.policy.dailyLossLimit, this.store.read().risk.dailyLoss);
    const totalEquity = refreshed.connection.balance?.totalEquity ?? 0;
    const armIso = new Date(this.now()).toISOString();

    const latch = this.store.observeAutopilotLossLatch(
      account,
      day,
      totalEquity,
      effectiveDailyLoss,
      armIso,
      true,
    );

    const hours = krxHours(day, this.notice);
    const promoted = latestCfg.policy.useStudioCandidates
      ? (this.readPromotedStudioCandidates?.() ?? [])
      : [];

    const existingBook = this.store.autopilotSignalBook(account, day);
    const freshBook = await buildAutopilotSignalBook({
      store: this.store,
      kis: this.kis,
      account,
      day,
      nowMs: this.now(),
      openTime: hours.open,
      policy: latestCfg.policy,
      connection: refreshed.connection,
      promotedStudioCandidates: promoted,
    });
    const bookToUse =
      existingBook && existingBook.inputsHash === freshBook.inputsHash
        ? existingBook.book
        : freshBook;
    if (!existingBook || existingBook.inputsHash !== freshBook.inputsHash) {
      this.store.saveAutopilotSignalBook(account, day, freshBook.inputsHash, freshBook, armIso);
    }

    this.syncPositionsFromConnection(refreshed.connection, day);

    this.armed = true;
    this.armedAt = armIso;
    this.haltReason = null;
    this.store.setAutopilotArmedState(true, armIso);
    this.recordEvent(
      'info',
      'armed',
      '자율 모의매매 가동',
      `모드 ${latestCfg.policy.executionMode} · 구독후보 ${bookToUse.subscribedCodes.length}종목${latch?.locked ? ' · 손실래치 잠금(보호매도 전용)' : ''}`,
    );
    this.recordEvent(
      'info',
      'signal_book',
      '당일 SignalBook 확정',
      `입력해시 ${bookToUse.inputsHash.slice(0, 12)} · 후보 ${bookToUse.candidates.length}종목 · 스튜디오반영 ${bookToUse.studioCandidatesUsed}건`,
    );

    const currentNow = this.now();
    if (afterCloseBuffer(dayCompact, currentNow, this.notice)) {
      if (latestCfg.policy.autoPostClose) {
        await this.runPostCloseIfDue(day);
      }
      this.phase = 'post_close_done';
      this.wsMode = 'idle';
    } else if (!isKrxTradingDay(day) || currentNow < Date.parse(`${day}T${hours.open}:00+09:00`)) {
      this.phase = 'pre_open_ready';
      this.wsMode = 'idle';
    } else if (this.isWithinRegularSession(day, currentNow)) {
      await this.tryEstablishWsOrFallback(day, bookToUse.subscribedCodes);
    } else {
      // 15:30 직후 ~ 폐장+10분 버퍼 대기 구간
      this.phase = 'defense_only_rest';
      this.wsMode = 'defense_only_rest';
    }

    this.startSupervisorTimer();
    return this.snapshot();
  }

  /**
   * `POST /api/autopilot/disarm`: 즉시 무장 해제 및 Autopilot 소유 실시간 소켓·타이머 정리.
   */
  disarm(rawInput: unknown = {}): PaperAutopilotSnapshot {
    const parsed =
      typeof rawInput === 'string'
        ? { reason: rawInput }
        : paperAutopilotDisarmInputSchema.parse(rawInput ?? {});
    const wasArmed = this.armed;
    this.armed = false;
    this.armedAt = null;
    this.wsMode = 'idle';
    if (!this.dedicatedRun && this.phase !== 'halted') {
      this.phase = 'disarmed';
    }
    this.stopSupervisorTimer();
    this.realtime.stopAutopilot();
    this.queue.clearPendingLowerThan(1);
    this.store.setAutopilotArmedState(false, null);
    if (wasArmed) {
      this.recordEvent(
        'info',
        'disarmed',
        '자율 모의매매 해제',
        parsed.reason ?? '사용자 요청으로 자율 운용과 실시간 구독을 해제했습니다.',
      );
    }
    return this.snapshot();
  }

  private enterDefenseOnly(reason: string): void {
    const changed = this.wsMode !== 'defense_only_rest' || this.phase !== 'defense_only_rest';
    this.wsMode = 'defense_only_rest';
    if (this.armed) {
      this.phase = 'defense_only_rest';
    }
    const backoffMs = Math.max(
      APPROVAL_COOLDOWN_MS,
      Math.min(300_000, APPROVAL_COOLDOWN_MS * 2 ** Math.min(4, this.wsReconnectAttempts)),
    );
    this.wsReconnectAttempts += 1;
    this.nextWsReconnectAtMs = this.now() + backoffMs;
    if (changed) {
      this.recordEvent(
        'warning',
        'ws_mode',
        'DEFENSE_ONLY 방어 모드 전환',
        `${reason} · 신규 매수를 0건으로 차단하고 보유 종목 보호매도 감시만 유지합니다.`,
      );
    }
  }

  private async tryEstablishWsOrFallback(day: string, codes: string[]): Promise<void> {
    const htsId = this.realtime.configuredHtsId();
    if (!htsId || codes.length === 0) {
      this.enterDefenseOnly(
        !htsId
          ? 'KIS_HTS_ID 미주입으로 WebSocket 연결 생략'
          : '실시간 구독 대상 종목 없음',
      );
      return;
    }

    try {
      let approvalKey = this.realtime.configuredApprovalKey();
      const rtSessionDate = this.realtime.morningRun().session;
      if (!approvalKey || rtSessionDate !== day || this.wsReconnectAttempts > 0) {
        approvalKey = await this.kis.issueApprovalKey({ now: this.now });
      }
      const hours = krxHours(day, this.notice);
      this.realtime.setSession({
        approvalKey,
        htsId,
        session: {
          date: day,
          open: hours.open,
          close: hours.close,
          verified: true,
        },
      });
      this.wsMode = 'connecting';
      this.realtime.startAutopilot(codes);
      // 동기 모의 소켓이 즉시 open + ACK를 완료한 경우 autoReconcile 종료까지 짧게 합류
      await Promise.resolve();
      if (this.realtime.status().phase === 'ready' && this.realtime.socketOwner() === 'autopilot') {
        this.wsMode = 'live_ws';
        this.phase = 'live_ws';
      } else if (this.wsMode === 'connecting') {
        // 아직 구독/대조 진행 중이면 live_ws 전환 전까지 매수는 닫혀 있음
        this.phase = 'arming';
      }
    } catch (err) {
      this.enterDefenseOnly(
        err instanceof Error ? err.message : 'WebSocket 접속키 발급 또는 연결 실패',
      );
    }
  }

  /**
   * 수퍼바이저 주기 점검(캘린더 만료 감시 · 개장 전환 · `DEFENSE_ONLY` 폴링 · WS 재연결 · 장후 마감).
   */
  async runSupervisorTick(): Promise<void> {
    if (this.supervisorRunning || !this.armed) return;
    this.supervisorRunning = true;
    try {
      const nowMs = this.now();
      const day = seoulDay(nowMs);
      const dayCompact = day.replaceAll('-', '');

      this.checkRuntimeSafetyGuards(day);
      if (!this.armed) return;

      const cfg = this.store.autopilotConfig();

      if (afterCloseBuffer(dayCompact, nowMs, this.notice)) {
        if (this.realtime.socketOwner() === 'autopilot') {
          this.realtime.stopAutopilot();
        }
        if (cfg.policy.autoPostClose) {
          await this.runPostCloseIfDue(day);
        }
        this.wsMode = 'idle';
        this.phase = 'post_close_done';
        return;
      }

      if (!this.isWithinRegularSession(day, nowMs)) {
        return;
      }

      const account = this.accountKey();
      const book = this.store.autopilotSignalBook(account, day)?.book ?? null;
      const codes = book?.subscribedCodes ?? [];

      if (this.phase === 'pre_open_ready') {
        await this.tryEstablishWsOrFallback(day, codes);
        return;
      }

      if (this.wsMode === 'defense_only_rest') {
        const htsId = this.realtime.configuredHtsId();
        if (htsId && codes.length > 0 && nowMs >= this.nextWsReconnectAtMs && !this.queue.hasHighPriorityPendingOrActive()) {
          await this.tryEstablishWsOrFallback(day, codes);
          if ((this.wsMode as PaperAutopilotWsMode) === 'live_ws') return;
        }
        const heldCount = this.store.autopilotPositions(account).length;
        const minIntervalMs = Math.max(heldCount * 2_500, 6_000);
        if (nowMs - this.lastDefensePollMs >= minIntervalMs) {
          await this.runDefensePollOnce();
        }
      }
    } finally {
      this.supervisorRunning = false;
    }
  }

  /**
   * `DEFENSE_ONLY` REST 방어 감시 1회 실행:
   * - 주문/대조 작업이 진행 중이면 즉시 양보한다.
   * - 주기적 `paper.refresh(true)`로 체결·잔고를 대조하고, 보유 종목을 손절 근접 순으로 직렬 조회해 보호매도를 수행한다.
   */
  async runDefensePollOnce(): Promise<void> {
    if (!this.armed) return;
    const nowMs = this.now();
    const day = seoulDay(nowMs);
    this.checkRuntimeSafetyGuards(day);
    if (!this.armed) return;
    if (this.queue.hasHighPriorityPendingOrActive()) return;

    await this.queue.enqueue(3, async () => {
      if (!this.armed || this.queue.hasHighPriorityPendingOrActive()) return;
      this.lastDefensePollMs = this.now();
      this.lastDefensePollAt = new Date(this.lastDefensePollMs).toISOString();

      const refreshed = await this.paper.refresh(true);
      this.checkRuntimeSafetyGuards(day);
      if (!this.armed) return;

      const positions = this.syncPositionsFromConnection(refreshed.connection, day);
      if (positions.length === 0) return;

      // 손절 근접 순(distanceToStopPct 오름차순) 정렬
      const sorted = [...positions].sort(
        (a, b) => (a.distanceToStopPct ?? Infinity) - (b.distanceToStopPct ?? Infinity) || a.code.localeCompare(b.code),
      );

      const cfg = this.store.autopilotConfig();
      const account = this.accountKey();

      for (const pos of sorted) {
        if (!this.armed || this.store.read().risk.halted || this.queue.hasHighPriorityPendingOrActive()) {
          break;
        }
        let quote: KisQuote;
        try {
          quote = await this.kis.quote(pos.code, 'identified');
        } catch {
          continue;
        }
        if (quote.stopped) continue;
        const updated = this.computePositionState({
          code: pos.code,
          name: pos.name,
          kind: pos.kind,
          qty: pos.qty,
          sellableQty: pos.sellableQty,
          averagePrice: pos.averagePrice,
          currentPrice: quote.price,
          prior: pos,
          atrValue: pos.atrValue,
          policy: cfg.policy,
          day,
          nowIso: new Date(this.now()).toISOString(),
        });
        this.store.saveAutopilotPosition(account, updated);

        if (quote.price <= updated.effectiveStopPrice && updated.sellableQty > 0) {
          void this.enqueueExitOrder(updated, 'protective_exit', quote);
          break;
        }
      }
    });
  }

  private async handleWsTick(tick: AutopilotRealtimeTick): Promise<void> {
    if (!this.armed) return;
    const nowMs = this.now();
    const day = seoulDay(nowMs);
    this.checkRuntimeSafetyGuards(day);
    if (!this.armed) return;

    const account = this.accountKey();
    if (account === 'unconfigured') return;
    const cfg = this.store.autopilotConfig();

    const freshWs =
      this.wsMode === 'live_ws' &&
      this.realtime.socketOwner() === 'autopilot' &&
      tick.reconciledRevision === tick.revision &&
      !tick.stopped &&
      nowMs - tick.time >= 0 &&
      nowMs - tick.time <= 5_000 &&
      this.isWithinRegularSession(day, nowMs);

    // 1) 보유 포지션 최고가 갱신 및 손절·추적손절·익절 판정
    const positions = this.store.autopilotPositions(account);
    const heldPos = positions.find((p) => p.code === tick.code);
    if (heldPos && !tick.stopped && tick.price > 0) {
      const updatedPos = this.computePositionState({
        code: heldPos.code,
        name: heldPos.name,
        kind: heldPos.kind,
        qty: heldPos.qty,
        sellableQty: heldPos.sellableQty,
        averagePrice: heldPos.averagePrice,
        currentPrice: tick.price,
        prior: heldPos,
        atrValue: heldPos.atrValue,
        policy: cfg.policy,
        day,
        nowIso: new Date(nowMs).toISOString(),
      });
      if (
        updatedPos.highestPrice !== heldPos.highestPrice ||
        updatedPos.effectiveStopPrice !== heldPos.effectiveStopPrice ||
        updatedPos.currentPrice !== heldPos.currentPrice
      ) {
        this.store.saveAutopilotPosition(account, updatedPos);
      }

      if (tick.price <= updatedPos.effectiveStopPrice && updatedPos.sellableQty > 0 && this.isWithinRegularSession(day, nowMs)) {
        await this.enqueueExitOrder(updatedPos, 'protective_exit');
        return;
      }

      if (freshWs && updatedPos.sellableQty > 0) {
        const book = this.store.autopilotSignalBook(account, day)?.book ?? null;
        const cand = book?.candidates.find((c) => c.code === tick.code);
        if (tick.price >= updatedPos.takeProfitPrice) {
          await this.enqueueExitOrder(updatedPos, 'take_profit_exit');
          return;
        }
        if (cand && cand.votes.totalScore <= -2) {
          await this.enqueueExitOrder(updatedPos, 'rule_exit');
          return;
        }
      }
    }

    // 2) 신규 매수는 오직 신선한 WS 시세(freshWs === true)에서만 허용!
    if (!freshWs) return;

    const book = this.store.autopilotSignalBook(account, day)?.book ?? null;
    const cand = book?.candidates.find((c) => c.code === tick.code);
    if (!cand || cand.vetoed || cand.votes.totalScore < 1 || cand.allocatedBudget <= 0) return;

    const priceTriggered = cand.breakoutOnly
      ? tick.price > cand.entryTriggerPrice || (cand.lastClose >= cand.entryTriggerPrice && tick.price >= cand.entryTriggerPrice)
      : tick.price >= cand.entryTriggerPrice && tick.price > cand.stopPrice;
    if (!priceTriggered) return;

    const latch = this.store.autopilotLossLatch(account, day);
    if (latch?.locked) return;
    const localOrders = this.store.paperOrders();
    if (localOrders.length >= AUTOPILOT_LEDGER_BUY_CAP) return;
    if (localOrders.some((o) => o.code === tick.code && ['sending', 'accepted', 'partial', 'unknown'].includes(o.status))) {
      return;
    }

    const signalKey = computeAutopilotSignalKey({
      account,
      day,
      code: tick.code,
      intent: 'entry',
      signalBucket: `entry:${cand.asOfDate}`,
    });
    if (this.inFlightSignalKeys.has(signalKey) || this.store.hasAutopilotClaim(signalKey)) {
      return;
    }

    this.inFlightSignalKeys.add(signalKey);
    void this.queue
      .enqueue(2, async () => {
        try {
          await this.executeEntrySignal(day, account, cand.code, signalKey);
        } finally {
          this.inFlightSignalKeys.delete(signalKey);
        }
      })
      .catch(() => {
        this.inFlightSignalKeys.delete(signalKey);
      });
  }

  private async executeEntrySignal(
    day: string,
    account: string,
    code: string,
    signalKey: string,
  ): Promise<void> {
    if (!this.armed || this.store.read().risk.halted || this.wsMode !== 'live_ws') return;
    if (this.store.hasAutopilotClaim(signalKey)) return;

    const liveTick = this.realtime.autopilotTick(code);
    if (!liveTick || !this.isWithinRegularSession(day, this.now())) return;

    const cfg = this.store.autopilotConfig();
    const latch = this.store.autopilotLossLatch(account, day);
    if (latch?.locked) return;

    const book = this.store.autopilotSignalBook(account, day)?.book ?? null;
    const cand = book?.candidates.find((c) => c.code === code);
    if (!cand || cand.vetoed || cand.allocatedBudget <= 0) return;

    if (cfg.policy.executionMode === 'shadow') {
      if (!this.shadowRecordedKeys.has(signalKey)) {
        this.shadowRecordedKeys.add(signalKey);
        this.recordEvent(
          'info',
          'shadow_signal',
          `Shadow 매수 신호 기록 (${code})`,
          `주문 미전송(shadow) · 현재가 ${liveTick.price.toLocaleString('ko-KR')}원 · 점수 ${cand.votes.totalScore}`,
          code,
        );
      }
      return;
    }

    const localOrders = this.store.paperOrders();
    if (localOrders.length >= AUTOPILOT_LEDGER_BUY_CAP) {
      this.recordEvent('warning', 'order_blocked', `원장 용량 보호로 매수 차단 (${code})`, '원장 950건 도달로 신규 매수를 차단했습니다.', code);
      return;
    }
    if (localOrders.some((o) => o.code === code && ['sending', 'accepted', 'partial', 'unknown'].includes(o.status))) {
      return;
    }

    let quote: KisQuote;
    let orderbook: Awaited<ReturnType<KisClient['orderbook']>>;
    try {
      quote = await this.kis.quote(code, 'identified');
      orderbook = await this.kis.orderbook(code, true);
    } catch (err) {
      this.recordEvent(
        'warning',
        'order_blocked',
        `호가·시세 조회 실패로 매수 보류 (${code})`,
        err instanceof Error ? err.message : '실시간 호가 조회 실패',
        code,
      );
      return;
    }

    const conn = this.kis.connection();
    const balance = conn.balance;
    if (!balance) return;

    const activePositionCodes = new Set([
      ...balance.positions.filter((p) => p.qty > 0).map((p) => p.code),
      ...localOrders.filter((o) => o.side === 'buy' && ['accepted', 'partial', 'sending'].includes(o.status)).map((o) => o.code),
    ]);
    const heldQty = balance.positions.find((p) => p.code === code)?.qty ?? 0;
    const baselineEquity = latch?.baselineEquity ?? balance.totalEquity;

    const openLocalBrokerOrders = localOrders
      .filter((o) => ['accepted', 'partial', 'sending'].includes(o.status) && o.remaining > 0)
      .map((o) => ({
        brokerId: o.brokerId ?? '1',
        date: o.tradeDate,
        code: o.code,
        name: o.code,
        side: o.side,
        qty: o.qty,
        price: o.price,
        filled: o.filled,
        remaining: o.remaining,
        cancelled: false,
        organization: o.organization ?? '1',
        ...(o.orderType ? { orderType: o.orderType } : {}),
      }));

    const plan = await planAutopilotBuyOrder({
      code,
      kind: cand.kind,
      policy: cfg.policy,
      risk: this.store.read().risk,
      quote,
      orderbook,
      nowMs: this.now(),
      baselineEquity,
      balanceCash: balance.cash,
      heldQty,
      activePositionCodes,
      brokerOrders: openLocalBrokerOrders,
      candidateBudget: cand.allocatedBudget,
      exposureRoom: cand.exposureRoom,
      fetchBuyingPower: (c, p) => this.kis.buyingPower(c, p),
    });

    if (!plan.ok) {
      this.recordEvent('warning', 'order_blocked', `매수 보류 (${code})`, plan.reason, code);
      return;
    }

    const context: AutopilotSubmitContext = {
      capability: AUTOPILOT_SUBMIT_CAPABILITY,
      account,
      day,
      signalKey,
      intent: 'entry',
      assetKind: cand.kind,
      policy: cfg.policy,
      bestAsk1: plan.bestAsk1,
      exposureRoom: cand.exposureRoom,
      onRiskHalted: () => this.onRiskHalt(),
      onUnknownOrder: () => this.haltInternal('unknown_order', '신규 매수 처리 중 응답 불명 주문이 발생했습니다.'),
      onLossLatched: () =>
        this.recordEvent('warning', 'loss_latched', '일일 손실 한도 영속 래치 잠금', '신규 매수를 차단하고 보호매도만 유지합니다.'),
    };

    try {
      const submitted = await this.paper.submit(
        plan.order,
        (waitMs = 0) => {
          if (!this.armed || this.store.read().risk.halted || this.wsMode !== 'live_ws') {
            throw new Error('실시간 자율 운용 상태가 해제되었거나 방어 모드로 전환되었습니다.');
          }
          const latestTick = this.realtime.autopilotTick(code);
          if (!latestTick || this.now() - latestTick.time + waitMs > 5_000) {
            throw new Error('실시간 WS 시세가 만료되어 신규 매수를 보류합니다.');
          }
        },
        undefined,
        undefined,
        context,
      );
      if (submitted.status === 'accepted') {
        this.recordEvent('info', 'order_submitted', `신규 매수 접수 (${code})`, plan.reason, code);
      } else {
        this.recordEvent('warning', 'order_blocked', `신규 매수 미접수 (${code})`, submitted.message, code);
      }
    } catch (err) {
      this.recordEvent(
        'warning',
        'order_blocked',
        `신규 매수 차단 (${code})`,
        err instanceof Error ? err.message : '주문 검증 실패',
        code,
      );
    }
  }

  private enqueueExitOrder(
    pos: PaperAutopilotPositionState,
    intent: Exclude<PaperAutopilotOrderIntent, 'entry'>,
    prefetchedQuote?: KisQuote,
  ): Promise<void> {
    const account = this.accountKey();
    const day = seoulDay(this.now());
    const signalBucket = `${intent}:rem:${pos.sellableQty}`;
    const signalKey = computeAutopilotSignalKey({
      account,
      day,
      code: pos.code,
      intent,
      signalBucket,
    });
    if (this.inFlightSignalKeys.has(signalKey) || this.store.hasAutopilotClaim(signalKey)) {
      return Promise.resolve();
    }
    const localOrders = this.store.paperOrders();
    if (localOrders.some((o) => o.code === pos.code && ['sending', 'accepted', 'partial', 'unknown'].includes(o.status))) {
      return Promise.resolve();
    }

    const priority: QueuePriority = intent === 'protective_exit' ? 1 : 2;
    this.inFlightSignalKeys.add(signalKey);
    return this.queue
      .enqueue(priority, async () => {
        try {
          await this.executeExitSignal(day, account, pos.code, intent, signalKey, prefetchedQuote);
        } finally {
          this.inFlightSignalKeys.delete(signalKey);
        }
      })
      .catch(() => {
        this.inFlightSignalKeys.delete(signalKey);
      });
  }

  private async executeExitSignal(
    day: string,
    account: string,
    code: string,
    intent: Exclude<PaperAutopilotOrderIntent, 'entry'>,
    signalKey: string,
    prefetchedQuote?: KisQuote,
  ): Promise<void> {
    if (!this.armed || this.store.read().risk.halted) return;
    if (this.store.hasAutopilotClaim(signalKey)) return;

    const currentPos = this.store.autopilotPositions(account).find((p) => p.code === code);
    if (!currentPos || currentPos.sellableQty <= 0) return;

    const localOrders = this.store.paperOrders();
    if (localOrders.some((o) => o.code === code && ['sending', 'accepted', 'partial', 'unknown'].includes(o.status))) {
      return;
    }

    const cfg = this.store.autopilotConfig();
    if (cfg.policy.executionMode === 'shadow') {
      if (!this.shadowRecordedKeys.has(signalKey)) {
        this.shadowRecordedKeys.add(signalKey);
        this.recordEvent(
          'info',
          'shadow_signal',
          `Shadow 청산 신호 기록 (${code})`,
          `주문 미전송(shadow) · 의도 ${intent} · 보유 ${currentPos.sellableQty}주`,
          code,
        );
      }
      return;
    }

    try {
      const quote = prefetchedQuote ?? (await this.kis.quote(code, 'identified'));
      const orderbook =
        intent === 'protective_exit' ? undefined : await this.kis.orderbook(code, true);
      const plan = planAutopilotSellOrder({
        code,
        kind: currentPos.kind,
        intent,
        policy: cfg.policy,
        risk: this.store.read().risk,
        quote,
        orderbook,
        nowMs: this.now(),
        sellableQty: currentPos.sellableQty,
      });

      if (!plan.ok) {
        this.recordEvent('warning', 'order_blocked', `매도 보류 (${code})`, plan.reason, code);
        return;
      }

      const context: AutopilotSubmitContext = {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account,
        day,
        signalKey,
        intent,
        assetKind: currentPos.kind,
        policy: cfg.policy,
        onRiskHalted: () => this.onRiskHalt(),
        onUnknownOrder: () => this.haltInternal('unknown_order', '매도 처리 중 응답 불명 주문이 발생했습니다.'),
        onLossLatched: () =>
          this.recordEvent('warning', 'loss_latched', '일일 손실 한도 영속 래치 잠금', '신규 매수는 닫고 보호매도는 계속 허용합니다.'),
      };

      const submitted = await this.paper.submit(
        plan.order,
        () => {
          if (!this.armed || this.store.read().risk.halted) {
            throw new Error('자율 운용 해제 또는 긴급정지로 매도 전송을 중단했습니다.');
          }
          if (intent !== 'protective_exit' && this.wsMode !== 'live_ws') {
            throw new Error('방어 모드 전환으로 일반 지정가 청산을 중단했습니다.');
          }
        },
        undefined,
        undefined,
        context,
      );

      if (submitted.status === 'accepted') {
        this.recordEvent('info', 'order_submitted', `자율 매도 접수 (${code})`, plan.reason, code);
      } else {
        this.recordEvent('warning', 'order_blocked', `자율 매도 미접수 (${code})`, submitted.message, code);
      }
    } catch (err) {
      this.recordEvent(
        'warning',
        'order_blocked',
        `자율 매도 차단 (${code})`,
        err instanceof Error ? err.message : '매도 검증 실패',
        code,
      );
    }
  }

  /**
   * 장후 자동 마감·포지션 이월·시세 동기화·매매일지 기록(`>= 폐장 + 10분 afterCloseBuffer`, 당일 1회 멱등).
   */
  async runPostCloseIfDue(dayOverride?: string): Promise<PaperAutopilotDailyClose | null> {
    const nowMs = this.now();
    const day = dayOverride ?? seoulDay(nowMs);
    const dayCompact = day.replaceAll('-', '');
    const account = this.accountKey();
    if (account === 'unconfigured') return null;

    const existing = this.store.autopilotDailyClose(account, day);
    if (existing) return existing;

    if (!afterCloseBuffer(dayCompact, nowMs, this.notice)) {
      return null;
    }

    return this.queue.enqueue(3, async () => {
      const doubleCheck = this.store.autopilotDailyClose(account, day);
      if (doubleCheck) return doubleCheck;

      const refreshed = await this.paper.refresh(true);
      const balance = refreshed.connection.balance;
      const positions = this.syncPositionsFromConnection(refreshed.connection, day);

      // 익일 이월(carriedOver: true) 상태로 최고가·손절선 영속 보존
      const carriedList: PaperAutopilotDailyClose['carriedPositions'] = [];
      for (const pos of positions) {
        const carriedPos: PaperAutopilotPositionState = {
          ...pos,
          carriedOver: true,
          updatedAt: new Date(this.now()).toISOString(),
        };
        this.store.saveAutopilotPosition(account, carriedPos);
        carriedList.push({
          code: carriedPos.code,
          qty: carriedPos.qty,
          highestPrice: carriedPos.highestPrice,
          effectiveStopPrice: carriedPos.effectiveStopPrice,
        });
      }

      const hours = krxHours(day, this.notice);
      const sessionOpenMs = Date.parse(`${day}T${hours.open}:00+09:00`);
      const latch = this.store.autopilotLossLatch(account, day);
      const preOpenVerified =
        this.armedAt !== null &&
        Date.parse(this.armedAt) <= sessionOpenMs &&
        latch !== null &&
        balance !== undefined;

      const baselineEquity = latch?.baselineEquity ?? null;
      const closingEquity = balance?.totalEquity ?? null;
      const closingCash = balance?.cash ?? null;
      const pnlAmount =
        baselineEquity !== null && closingEquity !== null ? closingEquity - baselineEquity : null;
      const pnlPct =
        pnlAmount !== null && baselineEquity !== null && baselineEquity > 0
          ? (pnlAmount / baselineEquity) * 100
          : null;

      const completeness: 'complete' | 'partial' = preOpenVerified ? 'complete' : 'partial';
      const completenessNote =
        completeness === 'partial'
          ? '장 시작 이후 중도 가동되었거나 개장 전 기준잔고가 없어 가동 시점 이후 부분 기준(partial)으로 집계했습니다.'
          : null;

      const claimedIds = new Set(this.store.autopilotDayClaimedRequestIds(account, day));
      const todayAutopilotOrders = refreshed.orders.filter(
        (o) => o.tradeDate === dayCompact && claimedIds.has(o.requestId),
      );
      const filledBuyCount = todayAutopilotOrders.filter((o) => o.side === 'buy' && o.filled > 0).length;
      const filledSellCount = todayAutopilotOrders.filter((o) => o.side === 'sell' && o.filled > 0).length;

      let syncTriggered = false;
      let syncStatus: string | null = null;
      if (!this.dedicatedRun && this.kis.configured()) {
        try {
          const syncRes = this.sync.start({
            trigger: 'post_close',
            targetDate: dayCompact,
            includeMaster: false,
          });
          syncTriggered = syncRes.code === 202;
          syncStatus = String((syncRes.body as { status?: unknown }).status ?? syncRes.code);
        } catch {
          syncStatus = 'skipped';
        }
      }

      const completedIso = new Date(this.now()).toISOString();
      const journalCode =
        carriedList[0]?.code ??
        todayAutopilotOrders[0]?.code ??
        this.store.autopilotSignalBook(account, day)?.book.candidates[0]?.code ??
        '069500';
      const rawBrokerIds = refreshed.orders.map((o) => o.brokerId);

      const pnlText =
        pnlAmount !== null
          ? `${pnlAmount >= 0 ? '+' : ''}${Math.round(pnlAmount).toLocaleString('ko-KR')}원`
          : '미확정';
      const rawSummaryText = `[자율 모의매매 장후 마감 · ${day} · ${completeness === 'complete' ? '전체' : '부분(partial)'}] 당일 주문 ${todayAutopilotOrders.length}건(매수체결 ${filledBuyCount}건 · 매도체결 ${filledSellCount}건), 평가손익 ${pnlText}, 익일 이월 포지션 ${carriedList.length}종목.`;
      const safeJournalText = this.sanitizeText(rawSummaryText, rawBrokerIds);

      let journalId: string | null = null;
      this.store.update((state) => {
        if (state.journal.length < 2_000) {
          const jId = randomUUID();
          state.journal.unshift({
            id: jId,
            date: completedIso,
            code: journalCode,
            text: safeJournalText,
          });
          journalId = jId;
        }
      });

      const closeRecord: PaperAutopilotDailyClose = {
        day,
        completedAt: completedIso,
        completeness,
        completenessNote,
        baselineEquity,
        closingEquity,
        closingCash,
        pnlAmount,
        pnlPct,
        ordersCount: todayAutopilotOrders.length,
        filledBuyCount,
        filledSellCount,
        carriedPositions: carriedList,
        syncTriggered,
        syncStatus,
        journalId,
      };

      const inserted = this.store.saveAutopilotDailyClose(account, day, closeRecord, completedIso);
      if (!inserted) {
        // 경합 시 먼저 기록된 당일 마감 레코드를 반환(완전 멱등)
        return this.store.autopilotDailyClose(account, day);
      }

      this.recordEvent('info', 'daily_close', '장후 자동 마감 및 이월 완료', safeJournalText);
      return closeRecord;
    });
  }

  /**
   * 테스트 및 종료 시 직렬 우선순위 큐와 장후 동기화 진행 중 작업 완료를 대기한다.
   */
  async flushQueue(): Promise<void> {
    await this.queue.drain();
    await this.sync.waitForIdle();
  }
}
