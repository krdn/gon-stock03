/**
 * DEMO Shadow Arena 엔진(`server/research/arena-engine.ts`).
 * - 최대 6개 게놈을 전략별 독립 shadow book + 동일 시장 이벤트 테이프에서 동시 토너먼트 실행한다.
 * - `speedMode`('realtime' | 'accelerated' | 'batch')는 테이프 진행 보폭만 다르고,
 *   전체 테이프 완주 시 전 전략 원장·체결·자산곡선·최종 순위의 정규화 SHA-256(`finalLedgerHash`)이
 *   3가지 모드에서 100% 동일하게 산출된다.
 * - `getRiskHalted()`는 Fail-Closed(`=== false` 외 모든 반환값·예외를 차단)로 동작하며,
 *   진행 중 감지 시 `{ seq, type: 'HALT_STOP', barIndex }` 이벤트와 `halted_at_seq`를 영속 기록한다.
 */
import { randomUUID } from 'node:crypto';
import { DEFAULT_FRICTION_CONFIG } from '../../shared/quant/friction.ts';
import { computeGenomeId, validateStrategyGenome } from '../../shared/quant/genome.ts';
import { computeDrawdownAndCvar, evaluateSimulation } from '../../shared/quant/metrics.ts';
import { isPortfolioSignal } from '../../shared/quant/signals.ts';
import {
  replaySpotLedgerFromTrades,
  simulateStrategy,
} from '../../shared/quant/simulator.ts';
import type {
  SimulationResult,
  StrategyGenomeV1,
  UniverseSeries,
} from '../../shared/quant/types.ts';
import {
  loadResearchDatasetById,
  parseResearchDatasetId,
} from './datasets.ts';
import { ResearchStore } from './research-store.ts';
import {
  ARENA_SPEED_MODES,
  ResearchHttpError,
  assertSafeIdentifier,
  canonicalJsonSha256,
  isRiskHaltedFailClosed,
  type ArenaEventEntry,
  type ArenaSpeedMode,
  type ArenaStandingEntry,
  type ResearchArenaSessionRecord,
} from './types.ts';

const ARENA_INITIAL_CAPITAL = 100_000_000;
const MAX_ARENA_GENOMES = 6;

const DEFAULT_STEP_BARS: Readonly<Record<ArenaSpeedMode, number>> = {
  realtime: 25,
  accelerated: 200,
  batch: Number.MAX_SAFE_INTEGER,
};

interface CachedStrategySimulation {
  requestedGenomeId: string;
  originalGenome: StrategyGenomeV1;
  boundGenome: StrategyGenomeV1;
  simulation: SimulationResult;
}

interface CachedArenaBundle {
  universe: UniverseSeries;
  strategies: CachedStrategySimulation[];
}

function bindArenaGenomeToUniverse(
  genome: StrategyGenomeV1,
  universe: UniverseSeries,
): StrategyGenomeV1 {
  const avail = new Set(universe.assets.map((a) => a.code));
  const sig = genome.signal;
  const rawCodes = isPortfolioSignal(sig) ? sig.assets : genome.universe.codes;
  const allValid =
    rawCodes.every((c: string) => avail.has(c)) &&
    genome.universe.codes.every((c: string) => avail.has(c)) &&
    (!isPortfolioSignal(sig) || !sig.safeAsset || avail.has(sig.safeAsset)) &&
    (!genome.universe.safeAsset || avail.has(genome.universe.safeAsset));

  if (allValid) {
    return genome;
  }

  const orderedCodes = universe.assets.map((a) => a.code);
  const etfCodes = universe.assets.filter((a) => a.isEtf).map((a) => a.code);

  if (isPortfolioSignal(sig)) {
    const safeAsset = etfCodes[etfCodes.length - 1] ?? null;
    const riskPool = orderedCodes.filter((c) => c !== safeAsset);
    const nextAssets = riskPool.slice(0, Math.min(Math.max(2, rawCodes.length), 6));
    if (nextAssets.length >= 2) {
      const draft: Omit<StrategyGenomeV1, 'id'> = {
        ...genome,
        signal: { ...sig, assets: nextAssets, safeAsset },
        universe: { codes: nextAssets, safeAsset },
      };
      const built = { ...draft, id: computeGenomeId(draft) };
      const check = validateStrategyGenome(built);
      if (check.ok) return check.genome;
    }
  }

  const mappedCodes = orderedCodes.slice(0, Math.max(1, Math.min(rawCodes.length, orderedCodes.length)));
  const draft: Omit<StrategyGenomeV1, 'id'> = {
    ...genome,
    universe: { codes: mappedCodes },
  };
  const built = { ...draft, id: computeGenomeId(draft) };
  const check = validateStrategyGenome(built);
  return check.ok ? check.genome : genome;
}

function normalizePositionsRecord(raw: Record<string, number> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw) return out;
  for (const key of Object.keys(raw).sort()) {
    const qty = raw[key];
    if (typeof qty === 'number' && Number.isFinite(qty) && qty > 0) {
      out[key] = qty;
    }
  }
  return out;
}

export interface ArenaEngineOptions {
  store: ResearchStore;
  getRiskHalted: () => unknown;
  getWorkspaceDbPath: () => string;
}

export class ArenaEngine {
  private readonly store: ResearchStore;
  private readonly getRiskHalted: () => unknown;
  private readonly getWorkspaceDbPath: () => string;
  private readonly bundleCache = new Map<string, CachedArenaBundle>();

  constructor(options: ArenaEngineOptions) {
    this.store = options.store;
    this.getRiskHalted = options.getRiskHalted;
    this.getWorkspaceDbPath = options.getWorkspaceDbPath;
  }

  private assertNotHaltedForStart(): void {
    if (isRiskHaltedFailClosed(this.getRiskHalted)) {
      throw new ResearchHttpError(
        409,
        'RISK_HALTED_BLOCKED',
        '위험 정지(Fail-Closed) 상태에서는 Shadow Arena를 시작할 수 없습니다.',
        { reason: 'RISK_HALTED_BLOCKED' },
      );
    }
  }

  private getOrComputeBundle(session: {
    id: string;
    datasetId: ResearchArenaSessionRecord['datasetId'];
    genomeIds: readonly string[];
  }): CachedArenaBundle {
    const cached = this.bundleCache.get(session.id);
    if (cached) return cached;

    const loaded = loadResearchDatasetById(session.datasetId, this.getWorkspaceDbPath());
    if (!loaded.universe || loaded.universe.dates.length < 60 || loaded.universe.assets.length === 0) {
      throw new ResearchHttpError(
        409,
        'INSUFFICIENT_DATA',
        `Arena 실행을 위한 데이터셋 표본이 부족합니다(tradingDays=${loaded.summary.tradingDays}).`,
      );
    }
    const universe = loaded.universe;

    const strategies: CachedStrategySimulation[] = session.genomeIds.map((gid) => {
      const rec = this.store.getGenomeOrThrow(gid);
      const boundGenome = bindArenaGenomeToUniverse(rec.genome, universe);
      const simulation = simulateStrategy(universe, boundGenome, {
        initialCapital: ARENA_INITIAL_CAPITAL,
        friction: DEFAULT_FRICTION_CONFIG,
      });
      return {
        requestedGenomeId: gid,
        originalGenome: rec.genome,
        boundGenome,
        simulation,
      };
    });

    const bundle: CachedArenaBundle = { universe, strategies };
    this.bundleCache.set(session.id, bundle);
    return bundle;
  }

  /**
   * 주어진 테이프 커서(`0 <= cursor <= totalBars`) 시점의 전 전략 shadow book 순위표와
   * 완주 시 정규화 원장 해시(`finalLedgerHash`)를 결정론적으로 산출한다.
   */
  private projectAtCursor(
    bundle: CachedArenaBundle,
    datasetId: ResearchArenaSessionRecord['datasetId'],
    cursor: number,
  ): {
    standings: ArenaStandingEntry[];
    finalLedgerHash: string | null;
    telemetry: Record<string, unknown>;
  } {
    const totalBars = bundle.universe.dates.length;
    const clampedCursor = Math.max(0, Math.min(totalBars, cursor));
    const nStrategies = Math.max(1, bundle.strategies.length);

    const markPricesAtCursor = new Map<string, number>();
    if (clampedCursor > 0) {
      const barIdx = clampedCursor - 1;
      for (const asset of bundle.universe.assets) {
        const bar = asset.bars[barIdx];
        if (bar) {
          markPricesAtCursor.set(asset.code, bar.close);
        }
      }
    }

    const rawEntries: Array<{
      entry: ArenaStandingEntry;
      ledgerSnapshot: Record<string, unknown>;
    }> = [];

    for (const strat of bundle.strategies) {
      const sim = strat.simulation;
      if (clampedCursor === 0) {
        const zeroEntry: ArenaStandingEntry = {
          rank: 0,
          genomeId: strat.requestedGenomeId,
          family: strat.originalGenome.family,
          unconstrained: strat.originalGenome.risk.unconstrained,
          initialCapital: ARENA_INITIAL_CAPITAL,
          currentEquity: ARENA_INITIAL_CAPITAL,
          cash: ARENA_INITIAL_CAPITAL,
          positions: {},
          totalReturnPct: 0,
          maxDrawdown: 0,
          cvar95: 0,
          sharpe: 0,
          tradeCount: 0,
          totalCost: 0,
          hardGatesPassed: false,
          totalScore: 0,
        };
        rawEntries.push({
          entry: zeroEntry,
          ledgerSnapshot: {
            genomeId: strat.requestedGenomeId,
            initialCapital: ARENA_INITIAL_CAPITAL,
            finalEquity: ARENA_INITIAL_CAPITAL,
            finalCash: ARENA_INITIAL_CAPITAL,
            finalPositions: {},
            trades: [],
            equityCurve: [],
          },
        });
        continue;
      }

      if (clampedCursor === totalBars) {
        const fullEval = evaluateSimulation(sim, {
          nBudget: nStrategies,
          nCumulative: Math.max(nStrategies, this.store.countCumulativeTrials()),
          ruleComplexityCount: strat.boundGenome.risk.unconstrained
            ? 0
            : strat.boundGenome.risk.rules.length,
        });
        // 모드 간 100% 동일 순위·해시 보장을 위해 순위·원장 점수는 세션 고정 nBudget 기준 결정론 점수 사용
        const arenaDetEval = evaluateSimulation(sim, {
          nBudget: nStrategies,
          nCumulative: nStrategies,
          ruleComplexityCount: strat.boundGenome.risk.unconstrained
            ? 0
            : strat.boundGenome.risk.rules.length,
        });
        void fullEval;

        const positions = normalizePositionsRecord(sim.finalPositions);
        const cash = sim.finalCash ?? ARENA_INITIAL_CAPITAL;
        const entry: ArenaStandingEntry = {
          rank: 0,
          genomeId: strat.requestedGenomeId,
          family: strat.originalGenome.family,
          unconstrained: strat.originalGenome.risk.unconstrained,
          initialCapital: sim.initialCapital,
          currentEquity: sim.finalEquity,
          cash,
          positions,
          totalReturnPct: arenaDetEval.metrics.totalReturnPct,
          maxDrawdown: arenaDetEval.metrics.maxDrawdown,
          cvar95: arenaDetEval.metrics.cvar95,
          sharpe: arenaDetEval.metrics.sharpe,
          tradeCount: sim.trades.length,
          totalCost: sim.totalCost,
          hardGatesPassed: arenaDetEval.hardGatesPassed,
          totalScore: arenaDetEval.deterministicScore,
        };

        rawEntries.push({
          entry,
          ledgerSnapshot: {
            genomeId: strat.requestedGenomeId,
            evaluatedGenomeId: strat.boundGenome.id,
            initialCapital: sim.initialCapital,
            finalEquity: sim.finalEquity,
            finalCash: cash,
            finalPositions: positions,
            totalCommission: sim.totalCommission,
            totalTax: sim.totalTax,
            totalSlippage: sim.totalSlippage,
            totalCost: sim.totalCost,
            equityCurve: sim.equityCurve,
            trades: sim.trades.map((t) => ({
              bar: t.bar,
              date: t.date,
              signalDate: t.signalDate,
              code: t.code,
              side: t.side,
              qty: t.qty,
              referencePrice: t.referencePrice,
              fillPrice: t.fillPrice,
              notional: t.notional,
              positionAfter: t.positionAfter,
              realizedPnl: t.realizedPnl ?? null,
              cost: {
                commission: t.cost.commission,
                tax: t.cost.tax,
                slippage: t.cost.slippage,
                totalCost: t.cost.totalCost,
                frictionVersion: t.cost.frictionVersion,
              },
            })),
          },
        });
        continue;
      }

      // 부분 진행 커서(0 < clampedCursor < totalBars): 체결 원장 prefix를 독립 재검산하여 정확한 현금·보유수량·자본 산출
      const prefixTrades = sim.trades.filter((t) => t.bar < clampedCursor);
      const replay = replaySpotLedgerFromTrades({
        initialCash: sim.initialCapital,
        trades: prefixTrades,
        finalMarkPrices: markPricesAtCursor,
      });
      const currentEquity = sim.equityCurve[clampedCursor - 1] ?? replay.replayedEquity ?? sim.initialCapital;
      const cash = replay.replayedCash ?? sim.initialCapital;
      const positions = normalizePositionsRecord(replay.replayedPositions);

      const prefixCurves = sim.equityCurve.slice(0, clampedCursor);
      const prefixReturns: number[] = [];
      for (let i = 1; i < prefixCurves.length; i++) {
        const prev = prefixCurves[i - 1]!;
        const curr = prefixCurves[i]!;
        prefixReturns.push(prev > 0 ? curr / prev - 1 : 0);
      }
      const stats = computeDrawdownAndCvar(prefixReturns);
      const totalCost = prefixTrades.reduce((acc, t) => acc + t.cost.totalCost, 0);

      rawEntries.push({
        entry: {
          rank: 0,
          genomeId: strat.requestedGenomeId,
          family: strat.originalGenome.family,
          unconstrained: strat.originalGenome.risk.unconstrained,
          initialCapital: sim.initialCapital,
          currentEquity,
          cash,
          positions,
          totalReturnPct: ((currentEquity - sim.initialCapital) / sim.initialCapital) * 100,
          maxDrawdown: stats.maxDrawdown,
          cvar95: stats.cvar95,
          sharpe: 0,
          tradeCount: prefixTrades.length,
          totalCost,
          hardGatesPassed: false,
          totalScore: 0,
        },
        ledgerSnapshot: {},
      });
    }

    rawEntries.sort((a, b) => {
      if (clampedCursor === totalBars && b.entry.totalScore !== a.entry.totalScore) {
        return b.entry.totalScore - a.entry.totalScore;
      }
      if (b.entry.currentEquity !== a.entry.currentEquity) {
        return b.entry.currentEquity - a.entry.currentEquity;
      }
      return a.entry.genomeId.localeCompare(b.entry.genomeId);
    });

    const standings: ArenaStandingEntry[] = rawEntries.map((item, idx) => ({
      ...item.entry,
      rank: idx + 1,
    }));

    let finalLedgerHash: string | null = null;
    if (clampedCursor === totalBars) {
      const sortedSnapshots = [...rawEntries]
        .map((r) => r.ledgerSnapshot)
        .sort((a, b) => String(a.genomeId).localeCompare(String(b.genomeId)));
      finalLedgerHash = canonicalJsonSha256({
        schemaVersion: 'arena-final-ledger/1',
        datasetId,
        datasetKind: bundle.universe.datasetKind,
        datasetSha: bundle.universe.datasetSha ?? '',
        totalBars,
        strategies: sortedSnapshots,
        standings,
      }).sha256;
    }

    const currentDate =
      clampedCursor > 0
        ? (bundle.universe.dates[clampedCursor - 1] ?? null)
        : null;

    return {
      standings,
      finalLedgerHash,
      telemetry: {
        currentBarIndex: clampedCursor,
        totalBars,
        progressPct: Number(((clampedCursor / totalBars) * 100).toFixed(2)),
        currentDate,
        leaderGenomeId: standings[0]?.genomeId ?? null,
      },
    };
  }

  /**
   * 신규 Shadow Arena 세션을 생성한다.
   */
  startArena(input: {
    genomeIds?: unknown;
    datasetId?: unknown;
    speedMode?: unknown;
  }): ResearchArenaSessionRecord {
    this.assertNotHaltedForStart();

    if (!Array.isArray(input.genomeIds)) {
      throw new ResearchHttpError(
        400,
        'INVALID_ARENA_GENOMES',
        'genomeIds는 1~6개 전략 ID 배열이어야 합니다.',
      );
    }
    if (input.genomeIds.length < 1 || input.genomeIds.length > MAX_ARENA_GENOMES) {
      throw new ResearchHttpError(
        400,
        'INVALID_ARENA_GENOMES',
        `Arena 참가 게놈 수는 1~${MAX_ARENA_GENOMES}개여야 합니다(요청=${input.genomeIds.length}개).`,
      );
    }

    const seen = new Set<string>();
    const genomeIds: string[] = [];
    for (let i = 0; i < input.genomeIds.length; i++) {
      const gid = assertSafeIdentifier(input.genomeIds[i], `genomeIds[${i}]`, 80);
      if (seen.has(gid)) {
        throw new ResearchHttpError(
          400,
          'DUPLICATE_ARENA_GENOME',
          `중복된 게놈 ID가 포함되어 있습니다(${gid}).`,
        );
      }
      seen.add(gid);
      genomeIds.push(gid);
    }

    for (const gid of genomeIds) {
      this.store.getGenomeOrThrow(gid);
    }

    const datasetId =
      input.datasetId === undefined
        ? 'synthetic-regime-benchmark'
        : parseResearchDatasetId(input.datasetId);

    const rawSpeed = input.speedMode ?? 'batch';
    if (
      typeof rawSpeed !== 'string' ||
      !(ARENA_SPEED_MODES as readonly string[]).includes(rawSpeed)
    ) {
      throw new ResearchHttpError(
        400,
        'INVALID_SPEED_MODE',
        `지원하지 않는 speedMode입니다. 허용 목록: ${ARENA_SPEED_MODES.join(', ')}`,
      );
    }
    const speedMode = rawSpeed as ArenaSpeedMode;

    const loaded = loadResearchDatasetById(datasetId, this.getWorkspaceDbPath());
    if (!loaded.universe || loaded.universe.dates.length < 60 || loaded.universe.assets.length === 0) {
      throw new ResearchHttpError(
        409,
        'INSUFFICIENT_DATA',
        `Arena 실행에 필요한 최소 거래일 표본이 부족합니다(tradingDays=${loaded.summary.tradingDays}).`,
      );
    }

    const id = `arena-${randomUUID()}`;
    const now = new Date().toISOString();
    const bundle = this.getOrComputeBundle({ id, datasetId, genomeIds });
    const initialProj = this.projectAtCursor(bundle, datasetId, 0);

    const initialEvents: ArenaEventEntry[] = [
      {
        seq: 1,
        type: 'ARENA_STARTED',
        barIndex: 0,
        date: bundle.universe.dates[0] ?? null,
        detail: { speedMode, genomeCount: genomeIds.length },
        at: now,
      },
    ];

    const session: ResearchArenaSessionRecord = {
      id,
      datasetId,
      datasetKind: bundle.universe.datasetKind,
      datasetSha: bundle.universe.datasetSha ?? loaded.summary.datasetSha ?? '',
      speedMode,
      state: 'ready',
      revision: 1,
      tapeCursor: 0,
      totalBars: bundle.universe.dates.length,
      haltedAtSeq: null,
      finalLedgerHash: null,
      genomeIds,
      standings: initialProj.standings,
      telemetry: initialProj.telemetry,
      events: initialEvents,
      createdAt: now,
      updatedAt: now,
    };

    return this.store.createArenaSession(session);
  }

  /**
   * Arena 테이프를 한 스텝 전진시킨다.
   * 진행 전·진행 중 `getRiskHalted()`가 엄격 `=== false`가 아니면 즉시 `HALT_STOP` 이벤트를 남기고
   * `state = 'halted'`로 영속 정지시킨 뒤 `409 RISK_HALTED_BLOCKED`를 반환한다.
   */
  stepArena(
    arenaId: string,
    input: { bars?: unknown; expectedRevision?: unknown } = {},
  ): ResearchArenaSessionRecord {
    const session = this.store.getArenaSessionOrThrow(arenaId);

    if (input.expectedRevision !== undefined) {
      if (
        typeof input.expectedRevision !== 'number' ||
        !Number.isSafeInteger(input.expectedRevision) ||
        input.expectedRevision < 1
      ) {
        throw new ResearchHttpError(
          400,
          'INVALID_INPUT',
          'expectedRevision은 1 이상의 정수여야 합니다.',
        );
      }
      if (input.expectedRevision !== session.revision) {
        throw new ResearchHttpError(
          409,
          'REVISION_CONFLICT',
          `expectedRevision(${input.expectedRevision})이 현재 revision(${session.revision})과 일치하지 않습니다.`,
          { expectedRevision: input.expectedRevision, currentRevision: session.revision },
        );
      }
    }

    let stepBars = DEFAULT_STEP_BARS[session.speedMode];
    if (input.bars !== undefined) {
      if (
        typeof input.bars !== 'number' ||
        !Number.isSafeInteger(input.bars) ||
        input.bars < 1 ||
        input.bars > 10_000
      ) {
        throw new ResearchHttpError(
          400,
          'INVALID_INPUT',
          'bars는 1~10000 범위의 정수여야 합니다.',
        );
      }
      stepBars = input.bars;
    }

    if (session.state === 'halted') {
      throw new ResearchHttpError(
        409,
        'RISK_HALTED_BLOCKED',
        '이미 위험 정지(halted)로 중단된 Arena 세션입니다.',
        { arena: session, haltedAtSeq: session.haltedAtSeq },
      );
    }

    if (session.state === 'cancelled') {
      throw new ResearchHttpError(
        409,
        'INVALID_ARENA_STATE_TRANSITION',
        '취소된 Arena 세션은 진행할 수 없습니다.',
      );
    }

    const haltAtBar = (barIndex: number, bundle: CachedArenaBundle | null): never => {
      const now = new Date().toISOString();
      const nextSeq = (session.events[session.events.length - 1]?.seq ?? 0) + 1;
      const haltEvent: ArenaEventEntry = {
        seq: nextSeq,
        type: 'HALT_STOP',
        barIndex,
        date: bundle ? (bundle.universe.dates[Math.min(barIndex, bundle.universe.dates.length - 1)] ?? null) : null,
        detail: { reason: 'RISK_HALTED_BLOCKED' },
        at: now,
      };
      const proj = bundle
        ? this.projectAtCursor(bundle, session.datasetId, barIndex)
        : { standings: session.standings, telemetry: session.telemetry };

      const haltedSession = this.store.updateArenaSession({
        ...session,
        state: 'halted',
        revision: session.revision + 1,
        tapeCursor: barIndex,
        haltedAtSeq: nextSeq,
        finalLedgerHash: null,
        standings: proj.standings,
        telemetry: proj.telemetry,
        events: [...session.events, haltEvent],
        updatedAt: now,
      });

      throw new ResearchHttpError(
        409,
        'RISK_HALTED_BLOCKED',
        '위험 정지(Fail-Closed)가 감지되어 Arena 세션을 즉시 정지했습니다.',
        { arena: haltedSession, haltedAtSeq: nextSeq },
      );
    };

    if (isRiskHaltedFailClosed(this.getRiskHalted)) {
      if (session.state === 'completed') {
        throw new ResearchHttpError(
          409,
          'RISK_HALTED_BLOCKED',
          '위험 정지(Fail-Closed) 상태에서는 Arena 스텝 요청이 차단됩니다.',
        );
      }
      const bundleForHalt = this.bundleCache.get(session.id) ?? null;
      return haltAtBar(session.tapeCursor, bundleForHalt);
    }

    if (session.state === 'completed') {
      return session;
    }

    const bundle = this.getOrComputeBundle(session);
    const totalBars = bundle.universe.dates.length;
    const targetCursor = Math.min(totalBars, session.tapeCursor + stepBars);

    let cursor = session.tapeCursor;
    while (cursor < targetCursor) {
      if (isRiskHaltedFailClosed(this.getRiskHalted)) {
        return haltAtBar(cursor, bundle);
      }
      cursor += 1;
    }

    const now = new Date().toISOString();
    const proj = this.projectAtCursor(bundle, session.datasetId, cursor);
    const completed = cursor >= totalBars;

    const events = [...session.events];
    let nextSeq = (events[events.length - 1]?.seq ?? 0) + 1;
    events.push({
      seq: nextSeq,
      type: 'STEP_COMPLETED',
      barIndex: cursor,
      date: bundle.universe.dates[Math.max(0, cursor - 1)] ?? null,
      detail: { advancedBars: cursor - session.tapeCursor },
      at: now,
    });

    if (completed) {
      nextSeq += 1;
      events.push({
        seq: nextSeq,
        type: 'ARENA_COMPLETED',
        barIndex: cursor,
        date: bundle.universe.dates[totalBars - 1] ?? null,
        detail: { finalLedgerHash: proj.finalLedgerHash },
        at: now,
      });
    }

    return this.store.updateArenaSession({
      ...session,
      state: completed ? 'completed' : 'running',
      revision: session.revision + 1,
      tapeCursor: cursor,
      finalLedgerHash: proj.finalLedgerHash,
      standings: proj.standings,
      telemetry: proj.telemetry,
      events,
      updatedAt: now,
    });
  }

  /**
   * Arena 세션을 취소한다(이미 `cancelled`인 경우 멱등 반환).
   */
  cancelArena(
    arenaId: string,
    expectedRevision?: number,
  ): { arena: ResearchArenaSessionRecord; replayed: boolean } {
    const session = this.store.getArenaSessionOrThrow(arenaId);

    if (session.state === 'cancelled') {
      if (
        expectedRevision !== undefined &&
        expectedRevision !== session.revision &&
        expectedRevision !== session.revision - 1
      ) {
        throw new ResearchHttpError(
          409,
          'REVISION_CONFLICT',
          `expectedRevision(${expectedRevision})이 취소된 Arena revision(${session.revision})과 일치하지 않습니다.`,
        );
      }
      return { arena: session, replayed: true };
    }

    if (expectedRevision !== undefined && expectedRevision !== session.revision) {
      throw new ResearchHttpError(
        409,
        'REVISION_CONFLICT',
        `expectedRevision(${expectedRevision})이 현재 revision(${session.revision})과 일치하지 않습니다.`,
      );
    }

    if (session.state === 'completed') {
      throw new ResearchHttpError(
        409,
        'INVALID_ARENA_STATE_TRANSITION',
        '이미 완료된 Arena 세션은 취소할 수 없습니다.',
      );
    }

    const now = new Date().toISOString();
    const nextSeq = (session.events[session.events.length - 1]?.seq ?? 0) + 1;
    const cancelEvent: ArenaEventEntry = {
      seq: nextSeq,
      type: 'ARENA_CANCELLED',
      barIndex: session.tapeCursor,
      at: now,
    };

    this.bundleCache.delete(session.id);

    const updated = this.store.updateArenaSession({
      ...session,
      state: 'cancelled',
      revision: session.revision + 1,
      events: [...session.events, cancelEvent],
      updatedAt: now,
    });
    return { arena: updated, replayed: false };
  }
}
