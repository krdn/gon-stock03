/**
 * DEMO Shadow Arena 엔진(`server/research/arena-engine.ts`).
 * - 최대 6개 게놈을 전략별 독립 shadow book + 동일 시장 이벤트 테이프에서 동시 토너먼트 실행한다.
 * - `speedMode`('realtime' | 'accelerated' | 'batch')는 테이프 진행 보폭만 다르고,
 *   전체 완주 시 `finalLedgerHash` 및 동일 `barIndex` HALT 발동 시 `tapeCursor`·`haltedAtSeq`·
 *   `HALT_STOP` 제어 이벤트·부분 원장 해시(`partialLedgerHash`)가 3모드에서 100% 일치한다.
 * - `bundleCache`는 활성 미완료 세션에 한해 LRU 상한(최대 8개)만 유지하며,
 *   `completed` / `halted` / `cancelled` 종료 전이 및 `dispose()` 시 즉시 정리된다.
 */
import { randomUUID } from 'node:crypto';
import { computeGenomeId, validateStrategyGenome } from '../../shared/quant/genome.ts';
import { computeDrawdownAndCvar, evaluateSimulation } from '../../shared/quant/metrics.ts';
import { isPortfolioSignal } from '../../shared/quant/signals.ts';
import { replaySpotLedgerFromTrades } from '../../shared/quant/simulator.ts';
import type {
  SimulationResult,
  StrategyGenomeV1,
  UniverseSeries,
} from '../../shared/quant/types.ts';
import {
  ResearchComputePool,
  type ComputePoolPermit,
} from './compute-pool.ts';
import {
  loadResearchDatasetById,
  parseResearchDatasetId,
} from './datasets.ts';
import type { ResearchStore } from './research-store.ts';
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
export const MAX_ARENA_BUNDLE_CACHE_SIZE = 8;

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

function parseOptionalHaltAtBarIndex(raw: unknown, totalBars?: number): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw new ResearchHttpError(
      400,
      'INVALID_INPUT',
      'haltAtBarIndex는 0 이상의 정수여야 합니다.',
    );
  }
  if (totalBars !== undefined && raw > totalBars) {
    throw new ResearchHttpError(
      400,
      'INVALID_INPUT',
      `haltAtBarIndex(${raw})가 전체 봉 수(${totalBars})를 초과할 수 없습니다.`,
    );
  }
  return raw;
}

export interface ArenaEngineOptions {
  store: ResearchStore;
  getRiskHalted: (barIndex?: number) => unknown;
  getWorkspaceDbPath: () => string;
  computePool?: ResearchComputePool;
  /** 테스트·관측용: 데이터셋 로드/시뮬레이션 준비 직전 콜백(admission 전 미호출 검증용). */
  onPrepareDataset?: () => void;
}

export class ArenaEngine {
  private readonly store: ResearchStore;
  private readonly getRiskHalted: (barIndex?: number) => unknown;
  private readonly getWorkspaceDbPath: () => string;
  private readonly computePool: ResearchComputePool;
  private readonly ownsComputePool: boolean;
  private readonly onPrepareDataset?: () => void;
  private readonly bundleCache = new Map<string, CachedArenaBundle>();
  private readonly inFlightBundles = new Map<string, Promise<CachedArenaBundle>>();
  private disposed = false;

  constructor(options: ArenaEngineOptions) {
    this.store = options.store;
    this.getRiskHalted = options.getRiskHalted;
    this.getWorkspaceDbPath = options.getWorkspaceDbPath;
    this.onPrepareDataset = options.onPrepareDataset;
    if (options.computePool) {
      this.computePool = options.computePool;
      this.ownsComputePool = false;
    } else {
      this.computePool = new ResearchComputePool();
      this.ownsComputePool = true;
    }
  }

  /**
   * 현재 메모리에 보유 중인 활성 Arena 번들 캐시 크기를 반환한다.
   */
  getBundleCacheSize(): number {
    return this.bundleCache.size;
  }

  /**
   * 엔진 종료 시 모든 캐시된 Arena 시뮬레이션 번들을 즉시 해제하고 자체 워커 풀을 정리한다.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.bundleCache.clear();
    this.inFlightBundles.clear();
    if (this.ownsComputePool) {
      await this.computePool.dispose();
    }
  }

  private assertNotHaltedForStart(): void {
    if (isRiskHaltedFailClosed(this.getRiskHalted, 0)) {
      throw new ResearchHttpError(
        409,
        'RISK_HALTED_BLOCKED',
        '위험 정지(Fail-Closed) 상태에서는 Shadow Arena를 시작할 수 없습니다.',
        { reason: 'RISK_HALTED_BLOCKED' },
      );
    }
  }

  private async getOrComputeBundle(
    session: {
      id: string;
      datasetId: ResearchArenaSessionRecord['datasetId'];
      datasetSha?: string;
      genomeIds: readonly string[];
    },
    options: {
      retainInCache?: boolean;
      expectedRevision?: number;
      preAcquiredPermit?: ComputePoolPermit;
      preloadedUniverse?: UniverseSeries;
    } = {},
  ): Promise<CachedArenaBundle> {
    const retainInCache = options.retainInCache ?? true;
    const cached = this.bundleCache.get(session.id);
    if (cached) {
      options.preAcquiredPermit?.release();
      if (retainInCache) {
        this.bundleCache.delete(session.id);
        this.bundleCache.set(session.id, cached);
      }
      return cached;
    }

    // 동일 세션의 미완료 번들 계산 Promise 공유(inFlight)로 중복 워커 기동 방지
    let computePromise = this.inFlightBundles.get(session.id);
    if (!computePromise) {
      // 선행 풀 용량 예약(permit)을 데이터셋 로드 및 게놈 바인딩보다 먼저 수행
      let permit = options.preAcquiredPermit;
      if (!permit) {
        const acquired = this.computePool.tryAcquirePermit();
        if (!acquired.acquired) {
          throw acquired.error;
        }
        permit = acquired.permit;
      }

      try {
        let universe: UniverseSeries;
        if (options.preloadedUniverse) {
          universe = options.preloadedUniverse;
        } else {
          this.onPrepareDataset?.();
          const loaded = loadResearchDatasetById(session.datasetId, this.getWorkspaceDbPath());
          if (
            !loaded.universe ||
            loaded.universe.dates.length < 60 ||
            loaded.universe.assets.length === 0
          ) {
            throw new ResearchHttpError(
              409,
              'INSUFFICIENT_DATA',
              `Arena 실행을 위한 데이터셋 표본이 부족합니다(tradingDays=${loaded.summary.tradingDays}).`,
            );
          }
          universe = loaded.universe;
          if (
            typeof session.datasetSha === 'string' &&
            session.datasetSha.length > 0 &&
            (universe.datasetSha ?? loaded.summary.datasetSha ?? '') !== session.datasetSha
          ) {
            throw new ResearchHttpError(
              409,
              'DATASET_SHA_MISMATCH',
              'Arena 세션의 datasetSha와 현재 데이터셋 해시가 일치하지 않습니다.',
            );
          }
        }

        const entries = session.genomeIds.map((gid) => {
          const rec = this.store.getGenomeOrThrow(gid);
          const boundGenome = bindArenaGenomeToUniverse(rec.genome, universe);
          return {
            requestedGenomeId: gid,
            originalGenome: rec.genome,
            boundGenome,
          };
        });

        const createdPromise: Promise<CachedArenaBundle> = this.computePool
          .submitArenaSimulateWithPermit(permit, {
            universe,
            initialCapital: ARENA_INITIAL_CAPITAL,
            entries,
          })
          .promise.then((computed) => ({
            universe,
            strategies: computed.strategies,
          }))
          .finally(() => {
            if (this.inFlightBundles.get(session.id) === createdPromise) {
              this.inFlightBundles.delete(session.id);
            }
          });

        this.inFlightBundles.set(session.id, createdPromise);
        computePromise = createdPromise;
      } catch (prepErr) {
        permit.release();
        throw prepErr;
      }
    } else {
      options.preAcquiredPermit?.release();
    }

    const bundle = await computePromise;

    if (this.disposed) {
      this.bundleCache.delete(session.id);
      return bundle;
    }

    // 캐시 게시 직전 DB의 최신 세션 revision 및 종료 상태 재확인 (취소/완료/정지 세션 캐시 복원 원천 차단)
    if (options.expectedRevision !== undefined) {
      const latest = this.store.getArenaSession(session.id);
      const isTerminal =
        !latest ||
        latest.state === 'cancelled' ||
        latest.state === 'completed' ||
        latest.state === 'halted';
      if (isTerminal || latest.revision !== options.expectedRevision) {
        this.bundleCache.delete(session.id);
        return bundle;
      }
    }

    if (retainInCache) {
      while (this.bundleCache.size >= MAX_ARENA_BUNDLE_CACHE_SIZE) {
        const oldestKey = this.bundleCache.keys().next().value;
        if (oldestKey === undefined) break;
        this.bundleCache.delete(oldestKey);
      }
      this.bundleCache.set(session.id, bundle);
    }
    return bundle;
  }

  /**
   * 주어진 테이프 커서(`0 <= cursor <= totalBars`) 시점의 전 전략 shadow book 순위표와
   * 정규화 원장 해시(`ledgerHash` / 완주 시 `finalLedgerHash`)를 결정론적으로 산출한다.
   */
  private projectAtCursor(
    bundle: CachedArenaBundle,
    datasetId: ResearchArenaSessionRecord['datasetId'],
    cursor: number,
    configuredHaltAtBar: number | null = null,
  ): {
    standings: ArenaStandingEntry[];
    ledgerHash: string;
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

    const serializeTrade = (t: SimulationResult['trades'][number]) => ({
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
    });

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
            evaluatedGenomeId: strat.boundGenome.id,
            initialCapital: ARENA_INITIAL_CAPITAL,
            finalEquity: ARENA_INITIAL_CAPITAL,
            finalCash: ARENA_INITIAL_CAPITAL,
            finalPositions: {},
            totalCommission: 0,
            totalTax: 0,
            totalSlippage: 0,
            totalCost: 0,
            equityCurve: [],
            trades: [],
          },
        });
        continue;
      }

      if (clampedCursor === totalBars) {
        // 모드 및 외부 누적 시행 수와 무관하게 100% 동일한 결정론 순위·해시 산출
        const arenaDetEval = evaluateSimulation(sim, {
          nBudget: nStrategies,
          nCumulative: nStrategies,
          ruleComplexityCount: strat.boundGenome.risk.unconstrained
            ? 0
            : strat.boundGenome.risk.rules.length,
        });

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
            trades: sim.trades.map(serializeTrade),
          },
        });
        continue;
      }

      // 부분 진행 커서(0 < clampedCursor < totalBars): 체결 원장 prefix 재검산 및 부분 원장 스냅샷 구성
      const prefixTrades = sim.trades.filter((t) => t.bar < clampedCursor);
      const replay = replaySpotLedgerFromTrades({
        initialCash: sim.initialCapital,
        trades: prefixTrades,
        finalMarkPrices: markPricesAtCursor,
      });
      const currentEquity =
        sim.equityCurve[clampedCursor - 1] ?? replay.replayedEquity ?? sim.initialCapital;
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
      let totalCommission = 0;
      let totalTax = 0;
      let totalSlippage = 0;
      let totalCost = 0;
      for (const t of prefixTrades) {
        totalCommission += t.cost.commission;
        totalTax += t.cost.tax;
        totalSlippage += t.cost.slippage;
        totalCost += t.cost.totalCost;
      }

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
        ledgerSnapshot: {
          genomeId: strat.requestedGenomeId,
          evaluatedGenomeId: strat.boundGenome.id,
          initialCapital: sim.initialCapital,
          finalEquity: currentEquity,
          finalCash: cash,
          finalPositions: positions,
          totalCommission,
          totalTax,
          totalSlippage,
          totalCost,
          equityCurve: prefixCurves,
          trades: prefixTrades.map(serializeTrade),
        },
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

    const sortedSnapshots = [...rawEntries]
      .map((r) => r.ledgerSnapshot)
      .sort((a, b) => String(a.genomeId).localeCompare(String(b.genomeId)));

    const ledgerHash = canonicalJsonSha256({
      schemaVersion: 'arena-final-ledger/1',
      datasetId,
      datasetKind: bundle.universe.datasetKind,
      datasetSha: bundle.universe.datasetSha ?? '',
      barIndex: clampedCursor,
      totalBars,
      strategies: sortedSnapshots,
      standings,
    }).sha256;

    const finalLedgerHash = clampedCursor === totalBars ? ledgerHash : null;

    const currentDate =
      clampedCursor > 0
        ? (bundle.universe.dates[clampedCursor - 1] ?? null)
        : null;

    return {
      standings,
      ledgerHash,
      finalLedgerHash,
      telemetry: {
        currentBarIndex: clampedCursor,
        totalBars,
        progressPct: Number(((clampedCursor / totalBars) * 100).toFixed(2)),
        currentDate,
        leaderGenomeId: standings[0]?.genomeId ?? null,
        ledgerHash,
        ...(clampedCursor < totalBars ? { partialLedgerHash: ledgerHash } : {}),
        ...(configuredHaltAtBar !== null ? { haltAtBarIndex: configuredHaltAtBar } : {}),
      },
    };
  }

  /**
   * 신규 Shadow Arena 세션을 생성한다.
   */
  async startArena(input: {
    genomeIds?: unknown;
    datasetId?: unknown;
    speedMode?: unknown;
    haltAtBarIndex?: unknown;
  }): Promise<ResearchArenaSessionRecord> {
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

    // 풀 포화 시 데이터셋 로드 전에 즉시 503 QUEUE_FULL 거절
    const acquired = this.computePool.tryAcquirePermit();
    if (!acquired.acquired) {
      throw acquired.error;
    }
    const permit = acquired.permit;

    let id: string;
    let now: string;
    let datasetSha: string;
    let haltAtBarIndex: number | null;
    let bundle: CachedArenaBundle;
    try {
      this.onPrepareDataset?.();
      const loaded = loadResearchDatasetById(datasetId, this.getWorkspaceDbPath());
      if (!loaded.universe || loaded.universe.dates.length < 60 || loaded.universe.assets.length === 0) {
        throw new ResearchHttpError(
          409,
          'INSUFFICIENT_DATA',
          `Arena 실행에 필요한 최소 거래일 표본이 부족합니다(tradingDays=${loaded.summary.tradingDays}).`,
        );
      }

      haltAtBarIndex = parseOptionalHaltAtBarIndex(
        input.haltAtBarIndex,
        loaded.universe.dates.length,
      );

      id = `arena-${randomUUID()}`;
      now = new Date().toISOString();
      datasetSha = loaded.universe.datasetSha ?? loaded.summary.datasetSha ?? '';
      bundle = await this.getOrComputeBundle(
        { id, datasetId, datasetSha, genomeIds },
        { retainInCache: true, preAcquiredPermit: permit, preloadedUniverse: loaded.universe },
      );
    } catch (err) {
      permit.release();
      throw err;
    }
    try {
      this.assertNotHaltedForStart();
    } catch (err) {
      this.bundleCache.delete(id);
      throw err;
    }
    const initialProj = this.projectAtCursor(bundle, datasetId, 0, haltAtBarIndex);

    const initialEvents: ArenaEventEntry[] = [
      {
        seq: 1,
        type: 'ARENA_STARTED',
        barIndex: 0,
        date: bundle.universe.dates[0] ?? null,
        detail: {
          speedMode,
          genomeCount: genomeIds.length,
          ...(haltAtBarIndex !== null ? { haltAtBarIndex } : {}),
        },
        at: now,
      },
    ];

    const session: ResearchArenaSessionRecord = {
      id,
      datasetId,
      datasetKind: bundle.universe.datasetKind,
      datasetSha,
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
   * Arena 테이프를 전진시킨다.
   * - 각 봉 경계(`barIndex`)마다 `getRiskHalted(barIndex)`(Fail-Closed `!== false`) 및 `haltAtBarIndex` 제어 조건을 검사한다.
   * - 동일 `barIndex`에서 HALT가 발동하면 배속 모드(`realtime`/`accelerated`/`batch`)와 무관하게
   *   정확히 동일한 `tapeCursor`, 테이프 결정론 `haltedAtSeq`(`barIndex + 2`), `{ seq, type: 'HALT_STOP', barIndex }`,
   *   순위표 및 부분 원장 해시(`partialLedgerHash`)로 정지하며 `bundleCache`에서 즉시 제거한다.
   */
  async stepArena(
    arenaId: string,
    input: { bars?: unknown; expectedRevision?: unknown; haltAtBarIndex?: unknown } = {},
  ): Promise<ResearchArenaSessionRecord> {
    const session = this.store.getArenaSessionOrThrow(arenaId);

    let casRevision = session.revision;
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
      casRevision = input.expectedRevision;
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

    const storedHaltAtBar =
      typeof session.telemetry.haltAtBarIndex === 'number' &&
      Number.isSafeInteger(session.telemetry.haltAtBarIndex)
        ? session.telemetry.haltAtBarIndex
        : null;
    const stepHaltAtBar = parseOptionalHaltAtBarIndex(input.haltAtBarIndex, session.totalBars);
    const effectiveHaltAtBar =
      storedHaltAtBar !== null && stepHaltAtBar !== null
        ? Math.min(storedHaltAtBar, stepHaltAtBar)
        : storedHaltAtBar ?? stepHaltAtBar;

    if (session.state === 'halted') {
      this.bundleCache.delete(session.id);
      throw new ResearchHttpError(
        409,
        'RISK_HALTED_BLOCKED',
        '이미 위험 정지(halted)로 중단된 Arena 세션입니다.',
        { arena: session, haltedAtSeq: session.haltedAtSeq },
      );
    }

    if (session.state === 'cancelled') {
      this.bundleCache.delete(session.id);
      throw new ResearchHttpError(
        409,
        'INVALID_ARENA_STATE_TRANSITION',
        '취소된 Arena 세션은 진행할 수 없습니다.',
      );
    }

    if (session.state === 'completed') {
      this.bundleCache.delete(session.id);
      if (isRiskHaltedFailClosed(this.getRiskHalted, session.tapeCursor)) {
        throw new ResearchHttpError(
          409,
          'RISK_HALTED_BLOCKED',
          '위험 정지(Fail-Closed) 상태에서는 Arena 스텝 요청이 차단됩니다.',
        );
      }
      return session;
    }

    const bundle = await this.getOrComputeBundle(session, {
      retainInCache: true,
      expectedRevision: casRevision,
    });
    // 번들 계산 완료 후 DB 최신 revision/종료 상태 재확인(캐시 미스 중 cancel/완료 경합 시 즉시 충돌 반환 및 캐시 제거)
    const postBundleSession = this.store.getArenaSession(session.id);
    if (!postBundleSession || postBundleSession.revision !== casRevision) {
      this.bundleCache.delete(session.id);
      throw new ResearchHttpError(
        409,
        'REVISION_CONFLICT',
        `Arena 세션(${session.id})이 진행 중 변경되었습니다(expectedRevision=${casRevision}, currentRevision=${String(postBundleSession?.revision ?? 'missing')}).`,
        {
          expectedRevision: casRevision,
          currentRevision: postBundleSession?.revision ?? null,
        },
      );
    }
    if (
      postBundleSession.state === 'cancelled' ||
      postBundleSession.state === 'halted' ||
      postBundleSession.state === 'completed'
    ) {
      this.bundleCache.delete(session.id);
      throw new ResearchHttpError(
        409,
        postBundleSession.state === 'halted'
          ? 'RISK_HALTED_BLOCKED'
          : 'INVALID_ARENA_STATE_TRANSITION',
        `종료된 Arena 세션(${postBundleSession.state})은 진행할 수 없습니다.`,
      );
    }
    const totalBars = bundle.universe.dates.length;

    const haltAtBar = (barIndex: number): never => {
      const now = new Date().toISOString();
      const haltSeq = barIndex + 2;
      const proj = this.projectAtCursor(bundle, session.datasetId, barIndex, effectiveHaltAtBar);
      const haltDate =
        barIndex > 0
          ? (bundle.universe.dates[Math.min(barIndex - 1, totalBars - 1)] ?? null)
          : (bundle.universe.dates[0] ?? null);
      const haltEvent: ArenaEventEntry = {
        seq: haltSeq,
        type: 'HALT_STOP',
        barIndex,
        date: haltDate,
        detail: {
          reason: 'RISK_HALTED_BLOCKED',
          partialLedgerHash: proj.ledgerHash,
        },
        at: now,
      };

      this.bundleCache.delete(session.id);

      const haltedSession = this.store.updateArenaSession(
        {
          id: session.id,
          datasetId: session.datasetId,
          datasetKind: session.datasetKind,
          datasetSha: session.datasetSha,
          speedMode: session.speedMode,
          state: 'halted',
          tapeCursor: barIndex,
          totalBars: session.totalBars,
          haltedAtSeq: haltSeq,
          finalLedgerHash: null,
          genomeIds: session.genomeIds,
          standings: proj.standings,
          telemetry: {
            ...proj.telemetry,
            partialLedgerHash: proj.ledgerHash,
          },
          events: [...session.events, haltEvent],
          createdAt: session.createdAt,
          updatedAt: now,
        },
        casRevision,
      );

      throw new ResearchHttpError(
        409,
        'RISK_HALTED_BLOCKED',
        '위험 정지(Fail-Closed)가 감지되어 Arena 세션을 즉시 정지했습니다.',
        {
          arena: haltedSession,
          haltedAtSeq: haltSeq,
          partialLedgerHash: proj.ledgerHash,
        },
      );
    };

    const shouldHaltAt = (barIndex: number): boolean =>
      isRiskHaltedFailClosed(this.getRiskHalted, barIndex) ||
      (effectiveHaltAtBar !== null && barIndex >= effectiveHaltAtBar);

    if (shouldHaltAt(session.tapeCursor)) {
      return haltAtBar(session.tapeCursor);
    }

    const targetCursor = Math.min(totalBars, session.tapeCursor + stepBars);
    let cursor = session.tapeCursor;
    while (cursor < targetCursor) {
      if (shouldHaltAt(cursor)) {
        return haltAtBar(cursor);
      }
      cursor += 1;
    }

    // 목표 봉 경계 도달 시점에도 제어 조건 발동 여부 확인 (예: barIndex === 25/200 경계 일치 시)
    if (cursor < totalBars && shouldHaltAt(cursor)) {
      return haltAtBar(cursor);
    }

    const now = new Date().toISOString();
    const proj = this.projectAtCursor(bundle, session.datasetId, cursor, effectiveHaltAtBar);
    const completed = cursor >= totalBars;

    if (completed) {
      this.bundleCache.delete(session.id);
    }

    const events = [...session.events];
    const stepSeq = cursor + 1;
    events.push({
      seq: stepSeq,
      type: 'STEP_COMPLETED',
      barIndex: cursor,
      date: bundle.universe.dates[Math.max(0, cursor - 1)] ?? null,
      detail: { advancedBars: cursor - session.tapeCursor },
      at: now,
    });

    if (completed) {
      events.push({
        seq: totalBars + 2,
        type: 'ARENA_COMPLETED',
        barIndex: cursor,
        date: bundle.universe.dates[totalBars - 1] ?? null,
        detail: { finalLedgerHash: proj.finalLedgerHash },
        at: now,
      });
    }

    return this.store.updateArenaSession(
      {
        id: session.id,
        datasetId: session.datasetId,
        datasetKind: session.datasetKind,
        datasetSha: session.datasetSha,
        speedMode: session.speedMode,
        state: completed ? 'completed' : 'running',
        tapeCursor: cursor,
        totalBars: session.totalBars,
        haltedAtSeq: session.haltedAtSeq,
        finalLedgerHash: proj.finalLedgerHash,
        genomeIds: session.genomeIds,
        standings: proj.standings,
        telemetry: proj.telemetry,
        events,
        createdAt: session.createdAt,
        updatedAt: now,
      },
      casRevision,
    );
  }

  /**
   * Arena 세션을 취소한다(이미 `cancelled`인 경우 멱등 반환).
   */
  cancelArena(
    arenaId: string,
    expectedRevision?: number,
  ): { arena: ResearchArenaSessionRecord; replayed: boolean } {
    const session = this.store.getArenaSessionOrThrow(arenaId);
    this.bundleCache.delete(session.id);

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

    const casRevision = expectedRevision ?? session.revision;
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
    const cancelSeq = Math.max(
      session.tapeCursor + 2,
      (session.events[session.events.length - 1]?.seq ?? 0) + 1,
    );
    const cancelEvent: ArenaEventEntry = {
      seq: cancelSeq,
      type: 'ARENA_CANCELLED',
      barIndex: session.tapeCursor,
      at: now,
    };

    const updated = this.store.updateArenaSession(
      {
        id: session.id,
        datasetId: session.datasetId,
        datasetKind: session.datasetKind,
        datasetSha: session.datasetSha,
        speedMode: session.speedMode,
        state: 'cancelled',
        tapeCursor: session.tapeCursor,
        totalBars: session.totalBars,
        haltedAtSeq: session.haltedAtSeq,
        finalLedgerHash: session.finalLedgerHash,
        genomeIds: session.genomeIds,
        standings: session.standings,
        telemetry: session.telemetry,
        events: [...session.events, cancelEvent],
        createdAt: session.createdAt,
        updatedAt: now,
      },
      casRevision,
    );
    return { arena: updated, replayed: false };
  }
}
