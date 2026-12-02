/**
 * CPU 집약적 연구 연산 격리 워커(`server/research/research-worker.ts`).
 * - 메인 HTTP 이벤트 루프와 분리된 `worker_threads`에서 실행된다.
 * - 호스트 비밀·브로커 자격증명·DB 핸들을 일절 받지 않으며, 순수 `shared/quant/*` 단일 진실 원천으로
 *   시드 기반 결정론 변이, Failure-Driven Guardrail Induction, Expanding Purged WFO, CPCV 진단,
 *   비용 ×1/×2/×3 스트레스 매트릭스, U/H/E Paired Ablation 및 이중 DSR을 수행한다.
 * - 각 iteration 평가 실행 전에 반드시 메인 스레드 Runner로 `REGISTER_TRIAL` 체크포인트 메시지를 보내
 *   `status='registered'` 사전 등록 완료 응답(`TRIAL_REGISTERED`)을 수신한 뒤에만 시뮬레이션을 실행한다.
 */
import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { createTrainBenchmarkUniverse } from '../../shared/quant/benchmark-data.ts';
import { createSeededRng, runPairedAblation } from '../../shared/quant/bootstrap.ts';
import { DEFAULT_FRICTION_CONFIG } from '../../shared/quant/friction.ts';
import {
  canonicalizeGenome,
  computeGenomeId,
  validateStrategyGenome,
} from '../../shared/quant/genome.ts';
import {
  DEFAULT_MANUAL_PRESET_RISK,
  computeUniverseDatasetSha,
  induceGuardrails,
} from '../../shared/quant/guardrail-induction.ts';
import { computeDrawdownAndCvar, evaluateSimulation } from '../../shared/quant/metrics.ts';
import { genomeWarmup, isPortfolioSignal } from '../../shared/quant/signals.ts';
import { simulateStrategy } from '../../shared/quant/simulator.ts';
import {
  runCpcvDiagnostic,
  runWalkForwardEvaluation,
  sliceUniverseByIndex,
  type WalkForwardConfig,
} from '../../shared/quant/splits.ts';
import type {
  AblationReport,
  AdaptiveGuardrailRule,
  CpcvDiagnosticReport,
  DatasetKind,
  EvaluationResult,
  GuardrailEvidence,
  RiskPolicyGenome,
  SignalSpec,
  SizingSpec,
  StrategyFamily,
  StrategyGenomeV1,
  UniverseSeries,
  WalkForwardReport,
} from '../../shared/quant/types.ts';
import {
  BUDGET_PRESET_ITERATIONS,
  type ResearchBudgetPreset,
  type ResearchDatasetId,
  type ResearchRunMode,
  type ResearchRunSummary,
  type StressMatrixSummary,
} from './types.ts';

const INITIAL_CAPITAL = 100_000_000;
const MIN_RESEARCH_DAYS = 252;
const SYNTHETIC_SEED = 'krx-synth-train-v1';

export interface WorkerInitData {
  runId: string;
  fencingToken: number;
  datasetId: ResearchDatasetId;
  datasetKind: DatasetKind;
  observedUniverse: UniverseSeries | null;
  observedTradingDays: number;
  seed: string;
  mode: ResearchRunMode;
  budgetPreset: ResearchBudgetPreset;
  lineageId: string;
  rootParentGenome: StrategyGenomeV1;
  resumeFromIteration: number;
  currentChampionGenome: StrategyGenomeV1;
  currentChampionDetScore: number | null;
  iterationDelayMs?: number;
}

export type WorkerToMainMessage =
  | {
      type: 'REGISTER_TRIAL';
      requestId: number;
      iteration: number;
      genomeId: string;
      parentGenomeId: string | null;
      family: StrategyFamily;
      unconstrained: boolean;
    }
  | {
      type: 'ITERATION_RESULT';
      requestId: number;
      trialId: string;
      iteration: number;
      hypothesis: string;
      genome: StrategyGenomeV1;
      parentGenomeId: string | null;
      trainScore: number;
      holdoutScore: number | null;
      deterministicScore: number;
      evaluation: EvaluationResult;
      ablation: AblationReport | null;
      guardrailEvidence: GuardrailEvidence[];
      wfo: WalkForwardReport;
      cpcv: CpcvDiagnosticReport;
      stress: StressMatrixSummary;
      acceptedAsChampion: boolean;
      championGenomeId: string;
      championScore: number;
      championDeterministicHash: string;
    }
  | {
      type: 'RUN_INSUFFICIENT_DATA';
      summary: ResearchRunSummary;
      datasetSha: string | null;
      diagnosticPayload: Record<string, unknown>;
    }
  | {
      type: 'RUN_FINISHED';
      summary: ResearchRunSummary;
      datasetSha: string;
    }
  | {
      type: 'RUN_STOPPED';
      reason: string;
    }
  | {
      type: 'WORKER_ERROR';
      errorCode: string;
      message: string;
    };

export type MainToWorkerMessage =
  | {
      type: 'TRIAL_REGISTERED';
      requestId: number;
      allowed: boolean;
      trialId: string | null;
      cumulativeTrials: number;
    }
  | {
      type: 'ITERATION_ACK';
      requestId: number;
      continueRun: boolean;
    }
  | {
      type: 'CONTROL_STOP';
      reason: 'pause' | 'cancel';
    };

function computeChampionHash(genome: StrategyGenomeV1): string {
  return createHash('sha256').update(canonicalizeGenome(genome)).digest('hex');
}

/**
 * 대상 유니버스의 종목 목록에 게놈의 종목 코드를 결정론적으로 바인딩한다.
 */
function bindGenomeCodesToUniverse(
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
    const targetCount = Math.min(Math.max(2, rawCodes.length), Math.min(6, riskPool.length));
    const nextAssets = riskPool.slice(0, targetCount);
    if (nextAssets.length < 2) {
      // 단일 종목 유니버스인 경우 단일 규칙으로 안전 폴백
      const singleDraft: Omit<StrategyGenomeV1, 'id'> = {
        ...genome,
        family: 'single_rule',
        signal: {
          kind: 'ma_crossover',
          maType: 'ema',
          fast: 10,
          slow: 40,
          regimePeriod: null,
          minRelativeVolume: 0,
        },
        universe: { codes: [orderedCodes[0]!] },
        execution: { timing: 'next_open' },
      };
      const built = { ...singleDraft, id: computeGenomeId(singleDraft) };
      const v = validateStrategyGenome(built);
      return v.ok ? v.genome : genome;
    }

    const nextSignal = {
      ...sig,
      assets: nextAssets,
      safeAsset,
    };
    const draft: Omit<StrategyGenomeV1, 'id'> = {
      ...genome,
      signal: nextSignal,
      universe: {
        codes: nextAssets,
        safeAsset,
      },
    };
    const rebound = { ...draft, id: computeGenomeId(draft) };
    const check = validateStrategyGenome(rebound);
    return check.ok ? check.genome : genome;
  }

  const desiredLen = Math.min(rawCodes.length, orderedCodes.length);
  const mappedCodes = orderedCodes.slice(0, Math.max(1, desiredLen));
  const draft: Omit<StrategyGenomeV1, 'id'> = {
    ...genome,
    universe: {
      codes: mappedCodes,
    },
  };
  const rebound = { ...draft, id: computeGenomeId(draft) };
  const check = validateStrategyGenome(rebound);
  return check.ok ? check.genome : genome;
}

function buildWfoConfig(totalDevBars: number): WalkForwardConfig {
  if (totalDevBars >= 600) {
    return {
      minTrainBars: 260,
      testBars: 100,
      stepBars: 100,
      purgeBars: 5,
      embargoBars: 5,
      holdoutBars: 0,
    };
  }
  if (totalDevBars >= 320) {
    return {
      minTrainBars: 160,
      testBars: 55,
      stepBars: 55,
      purgeBars: 5,
      embargoBars: 5,
      holdoutBars: 0,
    };
  }
  const minTrainBars = Math.max(60, Math.floor(totalDevBars * 0.5));
  const testBars = Math.max(25, Math.floor(totalDevBars * 0.2));
  return {
    minTrainBars,
    testBars,
    stepBars: testBars,
    purgeBars: 5,
    embargoBars: 5,
    holdoutBars: 0,
  };
}

interface CandidateProposal {
  genome: StrategyGenomeV1;
  hypothesis: string;
}

const GUARDRAIL_CANDIDATE_POOL: readonly AdaptiveGuardrailRule[] = [
  {
    kind: 'vol_target',
    params: { volLookback: 20, targetAnnualVolPct: 16, maxScale: 1 },
    provenance: { origin: 'induced', failureClusterId: 'TAIL' },
  },
  {
    kind: 'trailing_chandelier',
    params: { atrPeriod: 14, atrMultiplier: 2.8 },
    provenance: { origin: 'induced', failureClusterId: 'DD_CLUST' },
  },
  {
    kind: 'drawdown_throttle',
    params: { ddThresholdPct: 10, scaleFactor: 0.5 },
    provenance: { origin: 'induced', failureClusterId: 'DD_CLUST' },
  },
  {
    kind: 'stop_atr',
    params: { atrPeriod: 14, atrMult: 2.5 },
    provenance: { origin: 'induced', failureClusterId: 'TAIL' },
  },
  {
    kind: 'loss_streak_cooldown',
    params: { maxConsecutiveLosses: 2, cooldownBars: 5 },
    provenance: { origin: 'induced', failureClusterId: 'OVERTRADE' },
  },
  {
    kind: 'liquidity_cap',
    params: { advLookback: 20, maxParticipationPct: 2 },
    provenance: { origin: 'induced', failureClusterId: 'FRICTION' },
  },
  {
    kind: 'gap_block',
    params: { maxGapPct: 3.5 },
    provenance: { origin: 'induced', failureClusterId: 'GAP' },
  },
  {
    kind: 'max_weight',
    params: { maxWeightPct: 60 },
    provenance: { origin: 'induced', failureClusterId: 'RUIN' },
  },
];

const SIZING_CANDIDATE_POOL: readonly SizingSpec[] = [
  { kind: 'vol_target', volLookback: 20, targetAnnualVolPct: 18, maxAllocationPct: 85 },
  { kind: 'atr_risk', atrPeriod: 14, riskPerTradeBps: 120, atrStopMultiple: 2.5, maxAllocationPct: 85 },
  { kind: 'fixed_fraction', fraction: 0.75 },
  { kind: 'fixed_fraction', fraction: 0.6 },
  { kind: 'vol_target', volLookback: 30, targetAnnualVolPct: 15, maxAllocationPct: 80 },
];

function buildSignalVariants(codes: readonly string[], rng: () => number): Array<{
  family: StrategyFamily;
  signal: SignalSpec;
  label: string;
}> {
  const fastOptions = [6, 8, 10, 12, 15];
  const slowOptions = [30, 35, 40, 50, 60];
  const fast = fastOptions[Math.floor(rng() * fastOptions.length)]!;
  const slow = Math.max(fast + 15, slowOptions[Math.floor(rng() * slowOptions.length)]!);
  const entryLb = [15, 20, 25, 30][Math.floor(rng() * 4)]!;
  const exitLb = Math.max(5, Math.floor(entryLb / 2));
  const lookbackTs = [40, 50, 60, 80][Math.floor(rng() * 4)]!;

  void codes;
  return [
    {
      family: 'single_rule',
      signal: {
        kind: 'ma_crossover',
        maType: rng() < 0.5 ? 'ema' : 'sma',
        fast,
        slow,
        regimePeriod: null,
        minRelativeVolume: 0,
      },
      label: `이동평균 교차(${fast}/${slow}) 변이`,
    },
    {
      family: 'single_rule',
      signal: {
        kind: 'donchian_breakout',
        entryLookback: entryLb,
        exitLookback: exitLb,
        volumeMultiplier: 1,
      },
      label: `돈치안 채널 돌파(${entryLb}/${exitLb}) 변이`,
    },
    {
      family: 'p1_alpha',
      signal: {
        kind: 'ts_momentum',
        lookbackDays: lookbackTs,
        skipDays: 5,
        volLookback: 20,
        targetAnnualVolPct: 18,
        threshold: 0,
      },
      label: `시계열 모멘텀(${lookbackTs}일) 변이`,
    },
    {
      family: 'p1_alpha',
      signal: {
        kind: 'zscore_reversion',
        lookback: 20,
        entryZ: 1.4,
        exitZ: 0.2,
        trendMaPeriod: 80,
        stopZ: 3.5,
      },
      label: 'Z-Score 평균회귀(20일) 변이',
    },
    {
      family: 'p1_alpha',
      signal: {
        kind: 'ibs_reversion',
        entryIbs: 0.22,
        exitIbs: 0.78,
        trendMaPeriod: 80,
        maxHoldDays: 8,
      },
      label: 'IBS 단기 평균회귀 변이',
    },
    {
      family: 'single_rule',
      signal: {
        kind: 'rsi2_pullback',
        rsiPeriod: 2,
        oversoldThreshold: 15,
        longTrendMa: 100,
        exitShortMa: 5,
        maxHoldingDays: 10,
      },
      label: 'RSI(2) 눌림목 평균회귀 변이',
    },
  ];
}

/**
 * 시드·모드·반복 순번으로부터 결정론 후보 게놈 1건을 생성한다(평가 실행 전 단계).
 */
function proposeDeterministicCandidate(params: {
  parent: StrategyGenomeV1;
  universe: UniverseSeries;
  seed: string;
  mode: ResearchRunMode;
  budgetPreset: ResearchBudgetPreset;
  rootGenomeId: string;
  iteration: number;
  seenIds: ReadonlySet<string>;
}): CandidateProposal {
  const rng = createSeededRng(
    `${params.seed}::${params.mode}::${params.budgetPreset}::${params.rootGenomeId}::iter-${params.iteration}`,
  );
  const parent = params.parent;
  const baseParents = parent.parents.includes(parent.id)
    ? [...parent.parents].slice(-8)
    : [...parent.parents, parent.id].slice(-8);

  const tryFinalize = (
    patch: {
      family?: StrategyFamily;
      signal?: SignalSpec;
      sizing?: SizingSpec;
      risk?: RiskPolicyGenome;
    },
    hypothesis: string,
    attemptTag: string,
  ): CandidateProposal | null => {
    const draft: Omit<StrategyGenomeV1, 'id'> = {
      schemaVersion: 'strategy-genome/1',
      parentId: parent.id,
      family: patch.family ?? parent.family,
      signal: structuredClone(patch.signal ?? parent.signal),
      universe: structuredClone(parent.universe),
      execution:
        (patch.signal ?? parent.signal).kind === 'volatility_breakout'
          ? { timing: 'intraday_breakout' }
          : { timing: 'next_open' },
      sizing: structuredClone(patch.sizing ?? parent.sizing),
      risk: structuredClone(patch.risk ?? parent.risk),
      parents: baseParents,
      provenance: {
        origin: `l1_${params.mode}`,
        notes: hypothesis,
        tags: [attemptTag, `iter-${params.iteration}`],
      },
    };
    const rebound = bindGenomeCodesToUniverse(
      { ...draft, id: computeGenomeId(draft) },
      params.universe,
    );
    const check = validateStrategyGenome(rebound);
    if (!check.ok) return null;
    if (params.seenIds.has(check.genome.id)) return null;
    return { genome: check.genome, hypothesis };
  };

  for (let attempt = 0; attempt < 16; attempt++) {
    if (params.mode === 'ablation') {
      if (params.iteration === 1) {
        const u = tryFinalize(
          { risk: { unconstrained: true, rules: [] } },
          'Ablation U팔: 무제한 기준선 검증',
          `ablation-u-${attempt}`,
        );
        if (u) return u;
      }
      if (params.iteration === 2) {
        const h = tryFinalize(
          { risk: structuredClone(DEFAULT_MANUAL_PRESET_RISK) },
          'Ablation H팔: 수동 프리셋 리스크 정책 검증',
          `ablation-h-${attempt}`,
        );
        if (h) return h;
      }
    }

    const rChoice = rng();
    if (params.mode === 'guardrail_induction' || rChoice < 0.45) {
      const ruleIdx = Math.floor(rng() * GUARDRAIL_CANDIDATE_POOL.length);
      const picked = GUARDRAIL_CANDIDATE_POOL[ruleIdx]!;
      const existing = parent.risk.unconstrained ? [] : structuredClone(parent.risk.rules);
      const filtered = existing.filter((r) => r.kind !== picked.kind).slice(0, 3);
      const nextRules = [...filtered, structuredClone(picked)];
      const cand = tryFinalize(
        { risk: { unconstrained: false, rules: nextRules } },
        `적응형 가드레일(${picked.kind}) 유도 탐색`,
        `guardrail-${picked.kind}-${params.iteration}-${attempt}`,
      );
      if (cand) return cand;
    }

    if (rChoice < 0.72) {
      const sizing = SIZING_CANDIDATE_POOL[Math.floor(rng() * SIZING_CANDIDATE_POOL.length)]!;
      const cand = tryFinalize(
        { sizing },
        `포지션 사이징(${sizing.kind}) 탐색`,
        `sizing-${sizing.kind}-${params.iteration}-${attempt}`,
      );
      if (cand) return cand;
    }

    const variants = buildSignalVariants(parent.universe.codes, rng);
    const chosen = variants[Math.floor(rng() * variants.length)]!;
    const cand = tryFinalize(
      {
        family: chosen.family,
        signal: chosen.signal,
      },
      chosen.label,
      `signal-${chosen.signal.kind}-${params.iteration}-${attempt}`,
    );
    if (cand) return cand;
  }

  // 모든 조합이 충돌한 극단 상황에서도 고유 태그로 유효한 자식 노드 보장
  const fallbackDraft: Omit<StrategyGenomeV1, 'id'> = {
    ...parent,
    parentId: parent.id,
    parents: baseParents,
    provenance: {
      origin: `l1_${params.mode}`,
      notes: `결정론 재탐색 반복 #${params.iteration}`,
      tags: [`fallback-iter-${params.iteration}-${params.seed}`],
    },
  };
  const fallbackGenome = { ...fallbackDraft, id: computeGenomeId(fallbackDraft) };
  return {
    genome: fallbackGenome,
    hypothesis: `결정론 재탐색 반복 #${params.iteration}`,
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWorkerMain(init: WorkerInitData): Promise<void> {
  const port = parentPort;
  if (!port) {
    throw new Error('worker_threads parentPort가 초기화되지 않았습니다.');
  }

  let stopRequested = false;
  let nextReqId = 1;
  const pendingResolvers = new Map<number, (msg: MainToWorkerMessage) => void>();

  port.on('message', (msg: MainToWorkerMessage) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'CONTROL_STOP') {
      stopRequested = true;
      for (const [, resolver] of pendingResolvers) {
        resolver(msg);
      }
      pendingResolvers.clear();
      return;
    }
    if ('requestId' in msg) {
      const resolver = pendingResolvers.get(msg.requestId);
      if (resolver) {
        pendingResolvers.delete(msg.requestId);
        resolver(msg);
      }
    }
  });

  const sendAndWait = (payload: WorkerToMainMessage, requestId: number): Promise<MainToWorkerMessage> =>
    new Promise((resolve) => {
      pendingResolvers.set(requestId, resolve);
      port.postMessage(payload);
    });

  // 1. 데이터셋 구성 및 충분성 검사
  const universe: UniverseSeries | null =
    init.datasetId === 'synthetic-regime-benchmark'
      ? createTrainBenchmarkUniverse(SYNTHETIC_SEED)
      : init.observedUniverse;

  const tradingDays = universe ? universe.dates.length : init.observedTradingDays;
  const datasetSha = universe ? (universe.datasetSha ?? computeUniverseDatasetSha(universe)) : null;

  if (!universe || universe.assets.length === 0 || tradingDays < MIN_RESEARCH_DAYS) {
    const boundRoot = universe
      ? bindGenomeCodesToUniverse(init.rootParentGenome, universe)
      : init.rootParentGenome;
    const summary: ResearchRunSummary = {
      status: 'INSUFFICIENT_DATA',
      reasonCode: 'INSUFFICIENT_DATA',
      datasetId: init.datasetId,
      datasetKind: universe?.datasetKind ?? init.datasetKind,
      datasetSha,
      tradingDays,
      trainDays: 0,
      holdoutDays: 0,
      completedIterations: 0,
      totalIterations: BUDGET_PRESET_ITERATIONS[init.budgetPreset],
      championGenomeId: init.rootParentGenome.id,
      championHash: computeChampionHash(boundRoot),
      championScore: null,
      championHoldoutScore: null,
      nBudget: 1,
      nCumulative: 1,
    };
    port.postMessage({
      type: 'RUN_INSUFFICIENT_DATA',
      summary,
      datasetSha,
      diagnosticPayload: {
        code: 'INSUFFICIENT_DATA',
        tradingDays,
        minimumRequiredDays: MIN_RESEARCH_DAYS,
        deficitDays: Math.max(0, MIN_RESEARCH_DAYS - tradingDays),
        datasetKind: summary.datasetKind,
      },
    } satisfies WorkerToMainMessage);
    return;
  }

  const totalIterations = BUDGET_PRESET_ITERATIONS[init.budgetPreset];
  const bootstrapB = init.budgetPreset === 'deep' ? 100 : init.budgetPreset === 'standard' ? 70 : 50;
  const induceMaxTrials = init.budgetPreset === 'deep' ? 12 : init.budgetPreset === 'standard' ? 8 : 6;

  const totalBars = universe.dates.length;
  const holdoutBars = Math.max(25, Math.floor(totalBars * 0.2));
  const holdoutStart = totalBars - holdoutBars;
  const devUniverse = sliceUniverseByIndex(universe, 0, holdoutStart);
  const wfConfig = buildWfoConfig(devUniverse.dates.length);

  let championGenome = bindGenomeCodesToUniverse(init.currentChampionGenome, universe);
  let championDetScore = init.currentChampionDetScore ?? -1;
  let championCumScore = init.currentChampionDetScore ?? 0;
  let championHoldoutScore: number | null = null;
  let latestNCumulative = totalIterations;
  let unconstrainedWinnerFlag = championGenome.risk.unconstrained;

  // 부모 기준선이 아직 평가되지 않았다면 내부 기준 점수를 산출
  if (championDetScore < 0) {
    const baseSim = simulateStrategy(devUniverse, championGenome, {
      initialCapital: INITIAL_CAPITAL,
      friction: DEFAULT_FRICTION_CONFIG,
    });
    const baseStress2x = simulateStrategy(devUniverse, championGenome, {
      initialCapital: INITIAL_CAPITAL,
      friction: { ...DEFAULT_FRICTION_CONFIG, costMultiplier: 2 },
    });
    const baseStressStats = computeDrawdownAndCvar(baseStress2x.dailyReturns);
    const baseWfo = runWalkForwardEvaluation(devUniverse, championGenome, wfConfig, {
      initialCapital: INITIAL_CAPITAL,
      friction: DEFAULT_FRICTION_CONFIG,
    });
    const baseEval = evaluateSimulation(baseSim, {
      nBudget: totalIterations,
      nCumulative: totalIterations,
      stressExpectedReturnPct: baseStressStats.totalReturnPct,
      oosPositiveFoldRatio: baseWfo.oosPositiveFoldRatio,
      ruleComplexityCount: championGenome.risk.unconstrained ? 0 : championGenome.risk.rules.length,
    });
    championDetScore = baseEval.deterministicScore;
    championCumScore = baseEval.totalScore;
  }

  const seenIds = new Set<string>([init.rootParentGenome.id, championGenome.id]);

  for (let iter = init.resumeFromIteration + 1; iter <= totalIterations; iter++) {
    if (stopRequested) {
      port.postMessage({ type: 'RUN_STOPPED', reason: 'control_stop' } satisfies WorkerToMainMessage);
      return;
    }

    const activeParent = championGenome;
    const proposal = proposeDeterministicCandidate({
      parent: activeParent,
      universe,
      seed: init.seed,
      mode: init.mode,
      budgetPreset: init.budgetPreset,
      rootGenomeId: init.rootParentGenome.id,
      iteration: iter,
      seenIds,
    });

    let evaluatedGenome = proposal.genome;
    let hypothesis = proposal.hypothesis;

    // 2. 결과 열람/시뮬레이션 실행 전 반드시 trial 사전 등록(status='registered')
    const regReqId = nextReqId++;
    const regReply = await sendAndWait(
      {
        type: 'REGISTER_TRIAL',
        requestId: regReqId,
        iteration: iter,
        genomeId: evaluatedGenome.id,
        parentGenomeId: activeParent.id,
        family: evaluatedGenome.family,
        unconstrained: evaluatedGenome.risk.unconstrained,
      },
      regReqId,
    );

    if (
      stopRequested ||
      regReply.type === 'CONTROL_STOP' ||
      regReply.type !== 'TRIAL_REGISTERED' ||
      !regReply.allowed ||
      !regReply.trialId
    ) {
      port.postMessage({ type: 'RUN_STOPPED', reason: 'registration_halted' } satisfies WorkerToMainMessage);
      return;
    }

    if (init.iterationDelayMs && init.iterationDelayMs > 0) {
      await sleepMs(init.iterationDelayMs);
      if (stopRequested) {
        port.postMessage({ type: 'RUN_STOPPED', reason: 'control_stop' } satisfies WorkerToMainMessage);
        return;
      }
    }

    const cumulativeTrials = Math.max(1, regReply.cumulativeTrials);
    const effectiveNCumulative = Math.max(totalIterations, cumulativeTrials);
    latestNCumulative = cumulativeTrials;

    // 3. Failure-Driven Guardrail Induction 실행(guardrail_induction 모드 또는 첫 반복)
    let inductionOut = null;
    if (init.mode === 'guardrail_induction' || iter === 1) {
      inductionOut = induceGuardrails(universe, evaluatedGenome, {
        initialCapital: INITIAL_CAPITAL,
        friction: DEFAULT_FRICTION_CONFIG,
        seed: `${init.seed}::induce::${iter}`,
        bootstrapB,
        maxTrials: induceMaxTrials,
        holdoutBars,
        priorCumulativeTrials: cumulativeTrials,
      });

      if (inductionOut.status === 'ok' && !inductionOut.unconstrainedWinner) {
        const inducedDraft: Omit<StrategyGenomeV1, 'id'> = {
          ...evaluatedGenome,
          parentId: activeParent.id,
          risk: structuredClone(inductionOut.adoptedPolicy),
        };
        const inducedCandidate = { ...inducedDraft, id: computeGenomeId(inducedDraft) };
        const checkInduced = validateStrategyGenome(inducedCandidate);
        if (checkInduced.ok && !seenIds.has(checkInduced.genome.id)) {
          evaluatedGenome = checkInduced.genome;
          hypothesis = `${hypothesis} + 유도 가드레일(${inductionOut.adoptedPolicy.rules.map((r) => r.kind).join(',')})`;
        }
      }
    }

    seenIds.add(evaluatedGenome.id);

    // 4. 개발 구간 시뮬레이션 + 비용 ×2/×3 스트레스 + Expanding Purged WFO + CPCV 진단
    const devSim1x = simulateStrategy(devUniverse, evaluatedGenome, {
      initialCapital: INITIAL_CAPITAL,
      friction: DEFAULT_FRICTION_CONFIG,
    });
    const devSim2x = simulateStrategy(devUniverse, evaluatedGenome, {
      initialCapital: INITIAL_CAPITAL,
      friction: { ...DEFAULT_FRICTION_CONFIG, costMultiplier: 2 },
    });
    const devSim3x = simulateStrategy(devUniverse, evaluatedGenome, {
      initialCapital: INITIAL_CAPITAL,
      friction: { ...DEFAULT_FRICTION_CONFIG, costMultiplier: 3 },
    });

    const stats1x = computeDrawdownAndCvar(devSim1x.dailyReturns);
    const stats2x = computeDrawdownAndCvar(devSim2x.dailyReturns);
    const stats3x = computeDrawdownAndCvar(devSim3x.dailyReturns);
    const eval2x = evaluateSimulation(devSim2x, { nBudget: 1, nCumulative: 1 });
    const eval3x = evaluateSimulation(devSim3x, { nBudget: 1, nCumulative: 1 });

    const wfo = runWalkForwardEvaluation(devUniverse, evaluatedGenome, wfConfig, {
      initialCapital: INITIAL_CAPITAL,
      friction: DEFAULT_FRICTION_CONFIG,
    });

    const cpcv = runCpcvDiagnostic(devSim1x.dailyReturns, {
      nGroups: 6,
      kTestGroups: 2,
      purgeBars: 5,
      embargoBars: 5,
    });

    const ruleComplexityCount = evaluatedGenome.risk.unconstrained
      ? 0
      : evaluatedGenome.risk.rules.length;

    // 결정론 챔피언 비교용 예산 고정 점수 (이전 DB 누적 시행 수와 무관하게 100% 재현)
    const detEval = evaluateSimulation(devSim1x, {
      nBudget: totalIterations,
      nCumulative: totalIterations,
      stressExpectedReturnPct: stats2x.totalReturnPct,
      oosPositiveFoldRatio: wfo.oosPositiveFoldRatio,
      ruleComplexityCount,
    });

    // 실측 누적 시행 수(N_cumulative) 기반 공식 평가 지표
    const cumEval = evaluateSimulation(devSim1x, {
      nBudget: totalIterations,
      nCumulative: effectiveNCumulative,
      stressExpectedReturnPct: stats2x.totalReturnPct,
      oosPositiveFoldRatio: wfo.oosPositiveFoldRatio,
      ruleComplexityCount,
    });

    const stress: StressMatrixSummary = {
      cost1xReturnPct: stats1x.totalReturnPct,
      cost2xReturnPct: stats2x.totalReturnPct,
      cost3xReturnPct: stats3x.totalReturnPct,
      cost1xMaxDrawdown: stats1x.maxDrawdown,
      cost2xMaxDrawdown: stats2x.maxDrawdown,
      cost3xMaxDrawdown: stats3x.maxDrawdown,
      cost1xSharpe: cumEval.metrics.sharpe,
      cost2xSharpe: eval2x.metrics.sharpe,
      cost3xSharpe: eval3x.metrics.sharpe,
      survived2x: stats2x.totalReturnPct > -15 && !devSim2x.ruinBreached,
      survived3x: stats3x.totalReturnPct > -25 && !devSim3x.ruinBreached,
    };

    // 5. 봉인 홀드아웃 [holdoutStart, totalBars) 평가 및 U/H/E Paired Ablation 산출
    const warmup = Math.max(
      genomeWarmup(evaluatedGenome),
      genomeWarmup({ ...evaluatedGenome, risk: DEFAULT_MANUAL_PRESET_RISK }),
    );
    const holdoutPrefix = Math.max(0, holdoutStart - warmup - 1);
    const holdoutSlice = sliceUniverseByIndex(universe, holdoutPrefix, totalBars);
    const localHoldoutEvalStart = holdoutStart - holdoutPrefix;

    const ablation: AblationReport =
      inductionOut && inductionOut.status === 'ok'
        ? inductionOut.ablationReport
        : runPairedAblation({
            universe: holdoutSlice,
            baseGenome: evaluatedGenome,
            manualPresetRisk: DEFAULT_MANUAL_PRESET_RISK,
            evolvedRisk: evaluatedGenome.risk,
            initialCapital: INITIAL_CAPITAL,
            friction: DEFAULT_FRICTION_CONFIG,
            seed: `${init.seed}::ablation::${iter}`,
            bootstrapB,
            nBudget: totalIterations,
            nCumulative: effectiveNCumulative,
            evalStartIndex: localHoldoutEvalStart,
          });

    const holdoutSim = ablation.arms.E.simulation;
    const holdoutEval = evaluateSimulation(holdoutSim, {
      nBudget: totalIterations,
      nCumulative: effectiveNCumulative,
      ruleComplexityCount,
    });

    const guardrailEvidence: GuardrailEvidence[] = evaluatedGenome.risk.rules
      .map((r) => r.provenance.evidence)
      .filter((ev): ev is GuardrailEvidence => ev !== undefined);

    const isBetter =
      detEval.deterministicScore > championDetScore ||
      (detEval.deterministicScore === championDetScore &&
        evaluatedGenome.id.localeCompare(championGenome.id) < 0);

    if (isBetter) {
      championGenome = evaluatedGenome;
      championDetScore = detEval.deterministicScore;
      championCumScore = cumEval.totalScore;
      championHoldoutScore = holdoutEval.totalScore;
      unconstrainedWinnerFlag = evaluatedGenome.risk.unconstrained;
    }

    const championHash = computeChampionHash(championGenome);
    const iterReqId = nextReqId++;
    const ack = await sendAndWait(
      {
        type: 'ITERATION_RESULT',
        requestId: iterReqId,
        trialId: regReply.trialId,
        iteration: iter,
        hypothesis,
        genome: evaluatedGenome,
        parentGenomeId: activeParent.id,
        trainScore: cumEval.totalScore,
        holdoutScore: holdoutEval.totalScore,
        deterministicScore: detEval.deterministicScore,
        evaluation: cumEval,
        ablation,
        guardrailEvidence,
        wfo,
        cpcv,
        stress,
        acceptedAsChampion: isBetter,
        championGenomeId: championGenome.id,
        championScore: championCumScore,
        championDeterministicHash: championHash,
      },
      iterReqId,
    );

    if (stopRequested || ack.type === 'CONTROL_STOP' || (ack.type === 'ITERATION_ACK' && !ack.continueRun)) {
      port.postMessage({ type: 'RUN_STOPPED', reason: 'iteration_stopped' } satisfies WorkerToMainMessage);
      return;
    }
  }

  const finalSummary: ResearchRunSummary = {
    status: 'ok',
    datasetId: init.datasetId,
    datasetKind: universe.datasetKind,
    datasetSha: datasetSha!,
    tradingDays: totalBars,
    trainDays: holdoutStart,
    holdoutDays: holdoutBars,
    completedIterations: totalIterations,
    totalIterations,
    championGenomeId: championGenome.id,
    championHash: computeChampionHash(championGenome),
    championScore: championCumScore,
    championHoldoutScore,
    nBudget: totalIterations,
    nCumulative: Math.max(totalIterations, latestNCumulative),
    unconstrainedWinner: unconstrainedWinnerFlag,
  };

  port.postMessage({
    type: 'RUN_FINISHED',
    summary: finalSummary,
    datasetSha: datasetSha!,
  } satisfies WorkerToMainMessage);
}

if (parentPort && workerData) {
  runWorkerMain(workerData as WorkerInitData)
    .catch((err: unknown) => {
      parentPort?.postMessage({
        type: 'WORKER_ERROR',
        errorCode: 'WORKER_EXECUTION_ERROR',
        message: err instanceof Error ? err.message : String(err),
      } satisfies WorkerToMainMessage);
    })
    .finally(() => {
      parentPort?.removeAllListeners();
      parentPort?.close();
    });
}
