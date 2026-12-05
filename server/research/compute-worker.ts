/**
 * 연구 API CPU 집약 연산 전용 격리 워커(`server/research/compute-worker.ts`).
 * - SQLite(`node:sqlite`) 및 운영 모듈을 일절 import·접근하지 않는 순수 직렬화 계산 워커다.
 * - `ablation` (`runPairedAblation`), `promotion_eval` (`simulateStrategy` ×1/×2 + `runWalkForwardEvaluation`),
 *   `arena_simulate` (최대 6개 게놈 `simulateStrategy`) 연산을 메인 이벤트 루프 밖에서 수행한다.
 * - 모든 입출력은 structuredClone 가능한 순수 스냅샷으로만 전달되며 DB 쓰기는 메인 스레드 전담이다.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { runPairedAblation } from '../../shared/quant/bootstrap.ts';
import { DEFAULT_FRICTION_CONFIG } from '../../shared/quant/friction.ts';
import { DEFAULT_MANUAL_PRESET_RISK } from '../../shared/quant/guardrail-induction.ts';
import { computeDrawdownAndCvar, evaluateSimulation } from '../../shared/quant/metrics.ts';
import { simulateStrategy } from '../../shared/quant/simulator.ts';
import { runWalkForwardEvaluation } from '../../shared/quant/splits.ts';
import type {
  AblationReport,
  EvaluationResult,
  ExecutionTradeRef,
  SimulationResult,
  StrategyGenomeV1,
  UniverseSeries,
  WalkForwardReport,
} from '../../shared/quant/types.ts';
import { buildResearchWfoConfig } from './types.ts';

export type ComputeTaskKind = 'ablation' | 'promotion_eval' | 'arena_simulate';

export interface ComputeAblationTask {
  kind: 'ablation';
  genomeId: string;
  genome: StrategyGenomeV1;
  universe: UniverseSeries;
  initialCapital: number;
  seed: string;
  bootstrapB: number;
  nBudget: number;
  nCumulative: number;
  evalStartIndex: number;
}

export interface ComputePromotionEvalTask {
  kind: 'promotion_eval';
  devUniverse: UniverseSeries;
  genome: StrategyGenomeV1;
  initialCapital: number;
  nBudget: number;
  nCumulative: number;
}

export interface ArenaSimulationRequestItem {
  requestedGenomeId: string;
  originalGenome: StrategyGenomeV1;
  boundGenome: StrategyGenomeV1;
}

export interface ComputeArenaSimulateTask {
  kind: 'arena_simulate';
  universe: UniverseSeries;
  initialCapital: number;
  entries: ArenaSimulationRequestItem[];
}

export type ComputeWorkerTask =
  | ComputeAblationTask
  | ComputePromotionEvalTask
  | ComputeArenaSimulateTask;

export interface ComputeAblationResult {
  kind: 'ablation';
  ablation: AblationReport;
}

export interface ComputePromotionEvalResult {
  kind: 'promotion_eval';
  devSim1x: SimulationResult;
  evalMetrics: EvaluationResult;
  evalTrades: ExecutionTradeRef[];
  wfoReport: WalkForwardReport;
  stress2xTotalReturnPct: number;
}

export interface ArenaSimulationResultItem {
  requestedGenomeId: string;
  originalGenome: StrategyGenomeV1;
  boundGenome: StrategyGenomeV1;
  simulation: SimulationResult;
}

export interface ComputeArenaSimulateResult {
  kind: 'arena_simulate';
  strategies: ArenaSimulationResultItem[];
}

export type ComputeWorkerResult =
  | ComputeAblationResult
  | ComputePromotionEvalResult
  | ComputeArenaSimulateResult;

export type ComputeWorkerResponse =
  | {
      ok: true;
      result: ComputeWorkerResult;
    }
  | {
      ok: false;
      errorCode: string;
      message: string;
    };

/**
 * 직렬화 가능한 순수 계산 태스크를 실행한다(워커 실행 및 테스트 패리티 비교 공용).
 */
export function executeComputeTask(task: ComputeWorkerTask): ComputeWorkerResult {
  if (task.kind === 'ablation') {
    const ablation = runPairedAblation({
      universe: task.universe,
      baseGenome: task.genome,
      manualPresetRisk: DEFAULT_MANUAL_PRESET_RISK,
      evolvedRisk: task.genome.risk,
      initialCapital: task.initialCapital,
      friction: DEFAULT_FRICTION_CONFIG,
      seed: task.seed,
      bootstrapB: task.bootstrapB,
      nBudget: task.nBudget,
      nCumulative: task.nCumulative,
      evalStartIndex: task.evalStartIndex,
    });
    return { kind: 'ablation', ablation };
  }

  if (task.kind === 'promotion_eval') {
    const devSim1x = simulateStrategy(task.devUniverse, task.genome, {
      initialCapital: task.initialCapital,
      friction: DEFAULT_FRICTION_CONFIG,
    });
    const devSim2x = simulateStrategy(task.devUniverse, task.genome, {
      initialCapital: task.initialCapital,
      friction: { ...DEFAULT_FRICTION_CONFIG, costMultiplier: 2 },
    });
    const stats2x = computeDrawdownAndCvar(devSim2x.dailyReturns);
    const wfoReport = runWalkForwardEvaluation(
      task.devUniverse,
      task.genome,
      buildResearchWfoConfig(task.devUniverse.dates.length),
      {
        initialCapital: task.initialCapital,
        friction: DEFAULT_FRICTION_CONFIG,
      },
    );
    const ruleComplexityCount = task.genome.risk.unconstrained
      ? 0
      : task.genome.risk.rules.length;
    const evalMetrics = evaluateSimulation(devSim1x, {
      nBudget: task.nBudget,
      nCumulative: task.nCumulative,
      stressExpectedReturnPct: stats2x.totalReturnPct,
      oosPositiveFoldRatio: wfoReport.oosPositiveFoldRatio,
      ruleComplexityCount,
    });
    const evalTrades: ExecutionTradeRef[] = devSim1x.trades
      .filter((tr) => tr.bar >= devSim1x.evalStartIndex)
      .map((tr) => ({
        date: tr.date,
        code: tr.code,
        side: tr.side,
        qty: tr.qty,
        bar: tr.bar,
      }));
    return {
      kind: 'promotion_eval',
      devSim1x,
      evalMetrics,
      evalTrades,
      wfoReport,
      stress2xTotalReturnPct: stats2x.totalReturnPct,
    };
  }

  const strategies: ArenaSimulationResultItem[] = task.entries.map((entry) => {
    const simulation = simulateStrategy(task.universe, entry.boundGenome, {
      initialCapital: task.initialCapital,
      friction: DEFAULT_FRICTION_CONFIG,
    });
    return {
      requestedGenomeId: entry.requestedGenomeId,
      originalGenome: entry.originalGenome,
      boundGenome: entry.boundGenome,
      simulation,
    };
  });
  return { kind: 'arena_simulate', strategies };
}

// worker_threads 컨텍스트로 직접 실행된 경우에만 workerData 태스크를 수행한다.
if (parentPort !== null && workerData && typeof workerData === 'object' && 'kind' in workerData) {
  const port = parentPort;
  try {
    const result = executeComputeTask(workerData as ComputeWorkerTask);
    port.postMessage({ ok: true, result } satisfies ComputeWorkerResponse);
  } catch (err) {
    port.postMessage({
      ok: false,
      errorCode: 'COMPUTE_WORKER_EXECUTION_ERROR',
      message: err instanceof Error ? err.message : String(err),
    } satisfies ComputeWorkerResponse);
  } finally {
    port.close();
  }
}
