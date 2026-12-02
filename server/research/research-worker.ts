/**
 * CPU 집약적 연구 연산 격리 워커(`server/research/research-worker.ts`).
 * - 메인 HTTP 이벤트 루프와 분리된 `worker_threads`에서 실행된다.
 * - 호스트 전역(`process` 등)·브로커 자격증명·DB 핸들을 일절 참조하지 않으며,
 *   순수 `shared/quant/*` 단일 진실 원천으로 결정론 변이, Failure-Driven Guardrail Induction,
 *   Expanding Purged WFO, CPCV 진단, 비용 ×1/×2/×3 스트레스, U/H/E Paired Ablation 및 이중 DSR을 수행한다.
 * - 기준선(`iteration = 0`), 변이 후보, 가드레일 유도 내부 시행 후보 **전수**에 대해
 *   시뮬레이션 실행 전 `REGISTER_TRIAL`(`status='registered'`) 완료 응답을 수신한 뒤에만 평가하며,
 *   등록된 `genome_id`와 채점된 `genome_id`의 100% 일치를 보장한다.
 */
import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { createTrainBenchmarkUniverse } from '../../shared/quant/benchmark-data.ts';
import {
  comparePairedReturnSeries,
  createSeededRng,
  runPairedAblation,
} from '../../shared/quant/bootstrap.ts';
import { DEFAULT_FRICTION_CONFIG } from '../../shared/quant/friction.ts';
import {
  canonicalizeGenome,
  computeGenomeId,
  validateStrategyGenome,
} from '../../shared/quant/genome.ts';
import {
  DEFAULT_MANUAL_PRESET_RISK,
  autopsySimulationFailures,
  buildCandidateGuardrailsForCluster,
  computeUniverseDatasetSha,
} from '../../shared/quant/guardrail-induction.ts';
import { computeDrawdownAndCvar, evaluateSimulation } from '../../shared/quant/metrics.ts';
import { genomeWarmup, isPortfolioSignal } from '../../shared/quant/signals.ts';
import { simulateStrategy } from '../../shared/quant/simulator.ts';
import {
  buildExpandingPurgedWalkForward,
  runCpcvDiagnostic,
  runWalkForwardEvaluation,
  sliceUniverseByIndex,
} from '../../shared/quant/splits.ts';
import type {
  AblationReport,
  AdaptiveGuardrailRule,
  CpcvDiagnosticReport,
  DatasetKind,
  EvaluationResult,
  FailureClusterId,
  GuardrailEvidence,
  RiskPolicyGenome,
  SignalSpec,
  SimulationResult,
  SizingSpec,
  StrategyFamily,
  StrategyGenomeV1,
  UniverseSeries,
  WalkForwardReport,
} from '../../shared/quant/types.ts';
import {
  BUDGET_PRESET_ITERATIONS,
  buildResearchWfoConfig,
  type ResearchBudgetPreset,
  type ResearchDatasetId,
  type ResearchRunCheckpoint,
  type ResearchRunMode,
  type ResearchRunSummary,
  type ResearchTrialEvidenceSnapshot,
  type StressMatrixSummary,
} from './types.ts';

const INITIAL_CAPITAL = 100_000_000;
const MIN_RESEARCH_DAYS = 252;
const SYNTHETIC_SEED = 'krx-synth-train-v1';

export interface WorkerInitData {
  runId: string;
  fencingToken: number;
  nodeEnv: string;
  datasetId: ResearchDatasetId;
  datasetKind: DatasetKind;
  observedUniverse: UniverseSeries | null;
  observedTradingDays: number;
  seed: string;
  mode: ResearchRunMode;
  budgetPreset: ResearchBudgetPreset;
  lineageId: string;
  rootParentGenome: StrategyGenomeV1;
  currentChampionGenome: StrategyGenomeV1;
  checkpoint: ResearchRunCheckpoint | null;
  priorRunTrialsCount: number;
  iterationDelayMs?: number;
}

export type WorkerToMainMessage =
  | {
      type: 'REGISTER_TRIAL';
      requestId: number;
      iteration: number;
      genome: StrategyGenomeV1;
      genomeId: string;
      parentGenomeId: string | null;
      family: StrategyFamily;
      unconstrained: boolean;
    }
  | {
      type: 'SCORE_TRIAL';
      requestId: number;
      trialId: string;
      genome: StrategyGenomeV1;
      parentGenomeId: string | null;
      trainScore: number;
      holdoutScore: number | null;
      evaluation: EvaluationResult;
      ablation: AblationReport | null;
      guardrailEvidence: GuardrailEvidence[];
      wfo: WalkForwardReport;
      cpcv: CpcvDiagnosticReport;
      stress: StressMatrixSummary;
      trialEvidence: ResearchTrialEvidenceSnapshot;
      checkpoint?: ResearchRunCheckpoint;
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
      trialEvidence: ResearchTrialEvidenceSnapshot;
      checkpoint: ResearchRunCheckpoint;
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
      type: 'TRIAL_SCORED';
      requestId: number;
      continueRun: boolean;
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

function buildValidatedGenomeWithRisk(
  base: StrategyGenomeV1,
  risk: RiskPolicyGenome,
  notes: string,
  tag: string,
): StrategyGenomeV1 | null {
  const parents = base.parents.includes(base.id)
    ? [...base.parents].slice(-8)
    : [...base.parents, base.id].slice(-8);
  const draft: Omit<StrategyGenomeV1, 'id'> = {
    schemaVersion: 'strategy-genome/1',
    parentId: base.id,
    family: base.family,
    signal: structuredClone(base.signal),
    universe: structuredClone(base.universe),
    execution: structuredClone(base.execution),
    sizing: structuredClone(base.sizing),
    risk: structuredClone(risk),
    parents,
    provenance: {
      origin: base.provenance.origin,
      notes,
      tags: [...(base.provenance.tags ?? []).slice(-4), tag],
    },
  };
  const candidate = { ...draft, id: computeGenomeId(draft) };
  const check = validateStrategyGenome(candidate);
  return check.ok ? check.genome : null;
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
    if (params.mode !== 'guardrail_induction' && rChoice < 0.45) {
      const ruleIdx = Math.floor(rng() * GUARDRAIL_CANDIDATE_POOL.length);
      const picked = GUARDRAIL_CANDIDATE_POOL[ruleIdx]!;
      const existing = parent.risk.unconstrained ? [] : structuredClone(parent.risk.rules);
      const filtered = existing.filter((r) => r.kind !== picked.kind).slice(0, 3);
      const nextRules = [...filtered, structuredClone(picked)];
      const cand = tryFinalize(
        { risk: { unconstrained: false, rules: nextRules } },
        `적응형 가드레일(${picked.kind}) 변이 탐색`,
        `guardrail-${picked.kind}-${params.iteration}-${attempt}`,
      );
      if (cand) return cand;
    }

    if (rChoice < 0.72) {
      const sizing = SIZING_CANDIDATE_POOL[Math.floor(rng() * SIZING_CANDIDATE_POOL.length)]!;
      const cand = tryFinalize(
        { sizing, ...(params.mode === 'guardrail_induction' ? { risk: { unconstrained: true, rules: [] } } : {}) },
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
        ...(params.mode === 'guardrail_induction' ? { risk: { unconstrained: true, rules: [] } } : {}),
      },
      chosen.label,
      `signal-${chosen.signal.kind}-${params.iteration}-${attempt}`,
    );
    if (cand) return cand;
  }

  const fallbackDraft: Omit<StrategyGenomeV1, 'id'> = {
    ...parent,
    parentId: parent.id,
    parents: baseParents,
    ...(params.mode === 'guardrail_induction' ? { risk: { unconstrained: true, rules: [] } } : {}),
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

interface EvaluatedTrialBundle {
  trialId: string;
  genome: StrategyGenomeV1;
  parentGenomeId: string | null;
  devSim1x: SimulationResult;
  detEval: EvaluationResult;
  cumEval: EvaluationResult;
  holdoutEval: EvaluationResult;
  ablation: AblationReport;
  guardrailEvidence: GuardrailEvidence[];
  wfo: WalkForwardReport;
  cpcv: CpcvDiagnosticReport;
  stress: StressMatrixSummary;
  trialEvidence: ResearchTrialEvidenceSnapshot;
  cumulativeTrials: number;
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

  const sendAndWait = (
    payload: WorkerToMainMessage,
    requestId: number,
  ): Promise<MainToWorkerMessage> =>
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
      evaluationsCount: 0,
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
  const bootstrapB = init.budgetPreset === 'deep' ? 80 : init.budgetPreset === 'standard' ? 60 : 45;
  const induceScreenCap = init.budgetPreset === 'deep' ? 3 : 2;
  const deterministicBudgetAnchor = totalIterations + 1;

  const totalBars = universe.dates.length;
  const holdoutBars = Math.max(25, Math.floor(totalBars * 0.2));
  const holdoutStart = totalBars - holdoutBars;
  const devUniverse = sliceUniverseByIndex(universe, 0, holdoutStart);
  const wfConfig = buildResearchWfoConfig(devUniverse.dates.length);
  const wfFoldsInfo = buildExpandingPurgedWalkForward(devUniverse.dates, wfConfig);
  const trainCutEnd =
    wfFoldsInfo.folds.length > 0
      ? wfFoldsInfo.folds[0]!.trainEnd
      : Math.max(60, Math.floor(devUniverse.dates.length * 0.6));
  const pureTrainUniverse = sliceUniverseByIndex(devUniverse, 0, trainCutEnd);
  const hasValidBenchmark =
    typeof universe.benchmarkCode === 'string' &&
    universe.benchmarkCode.trim().length > 0 &&
    universe.assets.some((a) => a.code === universe.benchmarkCode && a.bars.length > 0);

  let runTrialsEvaluated = Math.max(0, init.priorRunTrialsCount);
  let latestNCumulative = Math.max(deterministicBudgetAnchor, runTrialsEvaluated);

  /**
   * 모든 후보 게놈 평가의 단일 관문:
   * 1) `validateStrategyGenome` 및 내용 주소 해시(`id`) 불변 고정
   * 2) 시뮬레이션 실행 전 `REGISTER_TRIAL`(`status='registered'`) 사전 등록 필수 대기
   * 3) 개발 구간 1x/2x/3x + WFO + CPCV + 봉인 홀드아웃 U/H/E Ablation 평가
   * 4) 내부 시행/기준선인 경우 즉시 `SCORE_TRIAL` 전송해 등록된 `genome_id`와 100% 일치 채점 기록
   */
  const evaluateCandidateWithPreRegistration = async (params: {
    iteration: number;
    genome: StrategyGenomeV1;
    parentGenomeId: string | null;
    ablationSeedTag: string;
    persistViaScoreTrial: boolean;
    checkpointOnScore?: ResearchRunCheckpoint;
  }): Promise<EvaluatedTrialBundle | null> => {
    const validated = validateStrategyGenome(params.genome);
    if (!validated.ok) {
      throw new Error(`유효하지 않은 평가 후보 게놈입니다: ${validated.errors.join('; ')}`);
    }
    const immutableGenome = validated.genome;

    const regReqId = nextReqId++;
    const regReply = await sendAndWait(
      {
        type: 'REGISTER_TRIAL',
        requestId: regReqId,
        iteration: params.iteration,
        genome: immutableGenome,
        genomeId: immutableGenome.id,
        parentGenomeId: params.parentGenomeId,
        family: immutableGenome.family,
        unconstrained: immutableGenome.risk.unconstrained,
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
      return null;
    }

    if (init.iterationDelayMs && init.iterationDelayMs > 0 && params.iteration >= 1) {
      await sleepMs(init.iterationDelayMs);
      if (stopRequested) {
        return null;
      }
    }

    runTrialsEvaluated += 1;
    const nBudgetNow = Math.max(deterministicBudgetAnchor, runTrialsEvaluated);
    const cumulativeTrials = Math.max(1, regReply.cumulativeTrials);
    const effectiveNCumulative = Math.max(nBudgetNow, cumulativeTrials);
    latestNCumulative = effectiveNCumulative;

    const devSim1x = simulateStrategy(devUniverse, immutableGenome, {
      initialCapital: INITIAL_CAPITAL,
      friction: DEFAULT_FRICTION_CONFIG,
    });
    const devSim2x = simulateStrategy(devUniverse, immutableGenome, {
      initialCapital: INITIAL_CAPITAL,
      friction: { ...DEFAULT_FRICTION_CONFIG, costMultiplier: 2 },
    });
    const devSim3x = simulateStrategy(devUniverse, immutableGenome, {
      initialCapital: INITIAL_CAPITAL,
      friction: { ...DEFAULT_FRICTION_CONFIG, costMultiplier: 3 },
    });

    const stats1x = computeDrawdownAndCvar(devSim1x.dailyReturns);
    const stats2x = computeDrawdownAndCvar(devSim2x.dailyReturns);
    const stats3x = computeDrawdownAndCvar(devSim3x.dailyReturns);
    const eval2x = evaluateSimulation(devSim2x, { nBudget: 1, nCumulative: 1 });
    const eval3x = evaluateSimulation(devSim3x, { nBudget: 1, nCumulative: 1 });

    const wfo = runWalkForwardEvaluation(devUniverse, immutableGenome, wfConfig, {
      initialCapital: INITIAL_CAPITAL,
      friction: DEFAULT_FRICTION_CONFIG,
    });

    const cpcv = runCpcvDiagnostic(devSim1x.dailyReturns, {
      nGroups: 6,
      kTestGroups: 2,
      purgeBars: 5,
      embargoBars: 5,
    });

    const ruleComplexityCount = immutableGenome.risk.unconstrained
      ? 0
      : immutableGenome.risk.rules.length;

    const detEval = evaluateSimulation(devSim1x, {
      nBudget: deterministicBudgetAnchor,
      nCumulative: deterministicBudgetAnchor,
      stressExpectedReturnPct: stats2x.totalReturnPct,
      oosPositiveFoldRatio: wfo.oosPositiveFoldRatio,
      ruleComplexityCount,
    });

    const cumEval = evaluateSimulation(devSim1x, {
      nBudget: nBudgetNow,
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

    const warmup = Math.max(
      genomeWarmup(immutableGenome),
      genomeWarmup({ ...immutableGenome, risk: DEFAULT_MANUAL_PRESET_RISK }),
    );
    const holdoutPrefix = Math.max(0, holdoutStart - warmup - 1);
    const holdoutSlice = sliceUniverseByIndex(universe, holdoutPrefix, totalBars);
    const localHoldoutEvalStart = holdoutStart - holdoutPrefix;

    const ablation = runPairedAblation({
      universe: holdoutSlice,
      baseGenome: immutableGenome,
      manualPresetRisk: DEFAULT_MANUAL_PRESET_RISK,
      evolvedRisk: immutableGenome.risk,
      initialCapital: INITIAL_CAPITAL,
      friction: DEFAULT_FRICTION_CONFIG,
      seed: `${init.seed}::ablation::${params.ablationSeedTag}`,
      bootstrapB,
      nBudget: nBudgetNow,
      nCumulative: effectiveNCumulative,
      evalStartIndex: localHoldoutEvalStart,
    });

    const holdoutSim = ablation.arms.E.simulation;
    const holdoutEval = evaluateSimulation(holdoutSim, {
      nBudget: nBudgetNow,
      nCumulative: effectiveNCumulative,
      ruleComplexityCount,
    });

    const guardrailEvidence: GuardrailEvidence[] = immutableGenome.risk.rules
      .map((r) => r.provenance.evidence)
      .filter((ev): ev is GuardrailEvidence => ev !== undefined);

    const trialEvidence: ResearchTrialEvidenceSnapshot = {
      datasetSha: datasetSha!,
      datasetKind: universe.datasetKind,
      tradingDays: totalBars,
      trainDays: holdoutStart,
      holdoutDays: holdoutBars,
      nBudget: nBudgetNow,
      nCumulative: effectiveNCumulative,
      evaluation: cumEval,
      wfo,
      stress,
    };

    if (params.persistViaScoreTrial) {
      const scoreReqId = nextReqId++;
      const scoreAck = await sendAndWait(
        {
          type: 'SCORE_TRIAL',
          requestId: scoreReqId,
          trialId: regReply.trialId,
          genome: immutableGenome,
          parentGenomeId: params.parentGenomeId,
          trainScore: cumEval.totalScore,
          holdoutScore: holdoutEval.totalScore,
          evaluation: cumEval,
          ablation,
          guardrailEvidence,
          wfo,
          cpcv,
          stress,
          trialEvidence,
          ...(params.checkpointOnScore ? { checkpoint: params.checkpointOnScore } : {}),
        },
        scoreReqId,
      );
      if (
        stopRequested ||
        scoreAck.type === 'CONTROL_STOP' ||
        (scoreAck.type === 'TRIAL_SCORED' && !scoreAck.continueRun)
      ) {
        return null;
      }
    }

    return {
      trialId: regReply.trialId,
      genome: immutableGenome,
      parentGenomeId: params.parentGenomeId,
      devSim1x,
      detEval,
      cumEval,
      holdoutEval,
      ablation,
      guardrailEvidence,
      wfo,
      cpcv,
      stress,
      trialEvidence,
      cumulativeTrials,
    };
  };

  let championGenome: StrategyGenomeV1;
  let championDetScore: number;
  let championCumScore: number;
  let championHoldoutScore: number | null;
  let unconstrainedWinnerFlag: boolean;
  let triedHypotheses: string[];
  let seenIds: Set<string>;
  let startIter: number;

  // 2. 체크포인트 복원(resume) vs 현재 데이터셋 기준선 직접 재평가(신규/분기 run)
  if (init.checkpoint !== null) {
    championGenome = bindGenomeCodesToUniverse(init.currentChampionGenome, universe);
    championDetScore = init.checkpoint.currentChampionDetScore;
    championCumScore = init.checkpoint.currentChampionCumScore;
    championHoldoutScore = init.checkpoint.currentChampionHoldoutScore;
    unconstrainedWinnerFlag = init.checkpoint.unconstrainedWinnerFlag;
    triedHypotheses = [...init.checkpoint.triedHypotheses];
    seenIds = new Set(init.checkpoint.seenGenomeIds);
    seenIds.add(init.rootParentGenome.id);
    seenIds.add(championGenome.id);
    startIter = init.checkpoint.iteration + 1;
  } else {
    // 전역 research_genomes.latest_metrics_json을 절대 재사용하지 않고 현재 run 데이터셋에서 기준선 직접 재평가
    const boundBaseline = bindGenomeCodesToUniverse(init.rootParentGenome, universe);
    seenIds = new Set<string>([init.rootParentGenome.id, boundBaseline.id]);
    triedHypotheses = ['기준선 게놈 현재 데이터셋 직접 재평가'];

    const baselineBundle = await evaluateCandidateWithPreRegistration({
      iteration: 0,
      genome: boundBaseline,
      parentGenomeId: boundBaseline.parentId,
      ablationSeedTag: 'baseline-0',
      persistViaScoreTrial: false,
    });
    if (!baselineBundle) {
      port.postMessage({ type: 'RUN_STOPPED', reason: 'baseline_stopped' } satisfies WorkerToMainMessage);
      return;
    }

    championGenome = baselineBundle.genome;
    championDetScore = baselineBundle.detEval.deterministicScore;
    championCumScore = baselineBundle.cumEval.totalScore;
    championHoldoutScore = baselineBundle.holdoutEval.totalScore;
    unconstrainedWinnerFlag = championGenome.risk.unconstrained;

    const baselineCheckpoint: ResearchRunCheckpoint = {
      iteration: 0,
      currentGenomeId: championGenome.id,
      currentChampionGenomeId: championGenome.id,
      currentChampionDetScore: championDetScore,
      currentChampionCumScore: championCumScore,
      currentChampionHoldoutScore: championHoldoutScore,
      unconstrainedWinnerFlag,
      triedHypotheses: [...triedHypotheses],
      seenGenomeIds: [...seenIds],
    };

    const scoreReqId = nextReqId++;
    const scoreAck = await sendAndWait(
      {
        type: 'SCORE_TRIAL',
        requestId: scoreReqId,
        trialId: baselineBundle.trialId,
        genome: baselineBundle.genome,
        parentGenomeId: baselineBundle.parentGenomeId,
        trainScore: baselineBundle.cumEval.totalScore,
        holdoutScore: baselineBundle.holdoutEval.totalScore,
        evaluation: baselineBundle.cumEval,
        ablation: baselineBundle.ablation,
        guardrailEvidence: baselineBundle.guardrailEvidence,
        wfo: baselineBundle.wfo,
        cpcv: baselineBundle.cpcv,
        stress: baselineBundle.stress,
        trialEvidence: baselineBundle.trialEvidence,
        checkpoint: baselineCheckpoint,
      },
      scoreReqId,
    );
    if (
      stopRequested ||
      scoreAck.type === 'CONTROL_STOP' ||
      (scoreAck.type === 'TRIAL_SCORED' && !scoreAck.continueRun)
    ) {
      port.postMessage({ type: 'RUN_STOPPED', reason: 'baseline_ack_stopped' } satisfies WorkerToMainMessage);
      return;
    }
    startIter = 1;
  }

  // 3. 반복 탐색 루프 (체크포인트 이어받기 포함)
  for (let iter = startIter; iter <= totalIterations; iter++) {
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

    let chosenBundle: EvaluatedTrialBundle | null = null;
    let chosenHypothesis = proposal.hypothesis;

    if (init.mode === 'guardrail_induction') {
      // (a) 무제한(U팔) 후보 사전 등록 -> 시뮬레이션 -> 채점
      const genomeU =
        proposal.genome.risk.unconstrained && proposal.genome.risk.rules.length === 0
          ? proposal.genome
          : (buildValidatedGenomeWithRisk(
              proposal.genome,
              { unconstrained: true, rules: [] },
              `${proposal.hypothesis} (U팔 부검 기준)`,
              `induce-u-${iter}`,
            ) ?? proposal.genome);
      seenIds.add(genomeU.id);

      const bundleU = await evaluateCandidateWithPreRegistration({
        iteration: iter,
        genome: genomeU,
        parentGenomeId: activeParent.id,
        ablationSeedTag: `induce-u-${iter}`,
        persistViaScoreTrial: true,
      });
      if (!bundleU) {
        port.postMessage({ type: 'RUN_STOPPED', reason: 'induction_u_stopped' } satisfies WorkerToMainMessage);
        return;
      }

      // (b) 순수 학습 구간 실패 부검 및 군집별 가드레일 후보 사전 등록 평가
      const trainSimU = simulateStrategy(pureTrainUniverse, genomeU, {
        initialCapital: INITIAL_CAPITAL,
        friction: DEFAULT_FRICTION_CONFIG,
      });
      const autopsy = autopsySimulationFailures(trainSimU, pureTrainUniverse);
      const targetClusters: FailureClusterId[] =
        autopsy.clusters.length > 0 ? autopsy.clusters.map((c) => c.id) : ['DD_CLUST', 'TAIL'];

      const candidateRules: AdaptiveGuardrailRule[] = [];
      const seenRuleKinds = new Set<string>();
      for (const cid of targetClusters) {
        for (const rule of buildCandidateGuardrailsForCluster(cid)) {
          if (rule.kind === 'regime_block' && !hasValidBenchmark) continue;
          if (seenRuleKinds.has(rule.kind)) continue;
          seenRuleKinds.add(rule.kind);
          candidateRules.push(rule);
          if (candidateRules.length >= induceScreenCap) break;
        }
        if (candidateRules.length >= induceScreenCap) break;
      }

      const adoptedRules: AdaptiveGuardrailRule[] = [];
      let currentRefWfo = bundleU.wfo;

      for (let rIdx = 0; rIdx < candidateRules.length; rIdx++) {
        const rule = candidateRules[rIdx]!;
        const candGenome = buildValidatedGenomeWithRisk(
          genomeU,
          { unconstrained: false, rules: [rule] },
          `${proposal.hypothesis} + 후보 가드레일(${rule.kind})`,
          `induce-cand-${iter}-${rIdx}`,
        );
        if (!candGenome || seenIds.has(candGenome.id)) continue;
        if (genomeWarmup(candGenome) >= pureTrainUniverse.dates.length) continue;
        seenIds.add(candGenome.id);

        // 유도 내부 시행 후보도 시뮬레이션 전 반드시 사전 등록 & 1:1 채점!
        const candBundle = await evaluateCandidateWithPreRegistration({
          iteration: iter,
          genome: candGenome,
          parentGenomeId: genomeU.id,
          ablationSeedTag: `induce-cand-${iter}-${rIdx}`,
          persistViaScoreTrial: true,
        });
        if (!candBundle) {
          port.postMessage({ type: 'RUN_STOPPED', reason: 'induction_cand_stopped' } satisfies WorkerToMainMessage);
          return;
        }

        if (
          candBundle.wfo.combinedOosDates.length > 0 &&
          currentRefWfo.combinedOosDates.length > 0
        ) {
          const paired = comparePairedReturnSeries(
            candBundle.wfo.combinedOosReturns,
            currentRefWfo.combinedOosReturns,
            {
              datesA: candBundle.wfo.combinedOosDates,
              datesB: currentRefWfo.combinedOosDates,
              seed: `${init.seed}::induce_oos::${iter}::${rIdx}`,
              bootstrapB,
              numTrialsForDsr: Math.max(1, candBundle.cumulativeTrials),
            },
          );
          const mddImproved = paired.mddImprovement.ciLow > 0;
          const cvarImproved = paired.cvar95Improvement.ciLow > 0;
          const bestRisk = mddImproved
            ? { metric: 'maxDrawdown' as const, ci: paired.mddImprovement }
            : cvarImproved
              ? { metric: 'cvar95' as const, ci: paired.cvar95Improvement }
              : null;

          if (
            bestRisk !== null &&
            paired.calmar.mean >= 0 &&
            paired.dsr.mean >= -0.05 &&
            bestRisk.ci.mean - 0.003 > 0
          ) {
            const ev: GuardrailEvidence = {
              metric: bestRisk.metric,
              deltaMean: bestRisk.ci.mean,
              ciLow: bestRisk.ci.ciLow,
              ciHigh: bestRisk.ci.ciHigh,
              folds: Math.max(1, candBundle.wfo.folds.length),
              bootstrapB,
              datasetSha: datasetSha!,
              split: 'selection_oos',
            };
            adoptedRules.push({
              ...structuredClone(rule),
              provenance: {
                origin: 'ablated_survivor',
                failureClusterId: rule.provenance.failureClusterId,
                evidence: ev,
              },
            });
            currentRefWfo = candBundle.wfo;
          }
        }
      }

      if (adoptedRules.length > 0) {
        const inducedHypothesis = `${proposal.hypothesis} + 유도 가드레일(${adoptedRules.map((r) => r.kind).join(',')})`;
        const survivorGenome = buildValidatedGenomeWithRisk(
          genomeU,
          { unconstrained: false, rules: adoptedRules },
          inducedHypothesis,
          `induce-survivor-${iter}`,
        );
        if (survivorGenome && !seenIds.has(survivorGenome.id)) {
          seenIds.add(survivorGenome.id);
          const survivorBundle = await evaluateCandidateWithPreRegistration({
            iteration: iter,
            genome: survivorGenome,
            parentGenomeId: activeParent.id,
            ablationSeedTag: `induce-survivor-${iter}`,
            persistViaScoreTrial: false,
          });
          if (!survivorBundle) {
            port.postMessage({ type: 'RUN_STOPPED', reason: 'induction_survivor_stopped' } satisfies WorkerToMainMessage);
            return;
          }
          chosenBundle = survivorBundle;
          chosenHypothesis = inducedHypothesis;
        }
      }

      if (!chosenBundle) {
        chosenBundle = bundleU;
        chosenHypothesis = `${proposal.hypothesis} (무제한 기준선 유지)`;
      }
    } else {
      seenIds.add(proposal.genome.id);
      chosenBundle = await evaluateCandidateWithPreRegistration({
        iteration: iter,
        genome: proposal.genome,
        parentGenomeId: activeParent.id,
        ablationSeedTag: `iter-${iter}`,
        persistViaScoreTrial: false,
      });
      if (!chosenBundle) {
        port.postMessage({ type: 'RUN_STOPPED', reason: 'registration_halted' } satisfies WorkerToMainMessage);
        return;
      }
    }

    triedHypotheses.push(chosenHypothesis);

    const isBetter =
      chosenBundle.detEval.deterministicScore > championDetScore ||
      (chosenBundle.detEval.deterministicScore === championDetScore &&
        chosenBundle.genome.id.localeCompare(championGenome.id) < 0);

    if (isBetter) {
      championGenome = chosenBundle.genome;
      championDetScore = chosenBundle.detEval.deterministicScore;
      championCumScore = chosenBundle.cumEval.totalScore;
      championHoldoutScore = chosenBundle.holdoutEval.totalScore;
      unconstrainedWinnerFlag = chosenBundle.genome.risk.unconstrained;
    }

    const checkpoint: ResearchRunCheckpoint = {
      iteration: iter,
      currentGenomeId: chosenBundle.genome.id,
      currentChampionGenomeId: championGenome.id,
      currentChampionDetScore: championDetScore,
      currentChampionCumScore: championCumScore,
      currentChampionHoldoutScore: championHoldoutScore,
      unconstrainedWinnerFlag,
      triedHypotheses: [...triedHypotheses],
      seenGenomeIds: [...seenIds],
    };

    const championHash = computeChampionHash(championGenome);
    const iterReqId = nextReqId++;
    const ack = await sendAndWait(
      {
        type: 'ITERATION_RESULT',
        requestId: iterReqId,
        trialId: chosenBundle.trialId,
        iteration: iter,
        hypothesis: chosenHypothesis,
        genome: chosenBundle.genome,
        parentGenomeId: chosenBundle.parentGenomeId,
        trainScore: chosenBundle.cumEval.totalScore,
        holdoutScore: chosenBundle.holdoutEval.totalScore,
        deterministicScore: chosenBundle.detEval.deterministicScore,
        evaluation: chosenBundle.cumEval,
        ablation: chosenBundle.ablation,
        guardrailEvidence: chosenBundle.guardrailEvidence,
        wfo: chosenBundle.wfo,
        cpcv: chosenBundle.cpcv,
        stress: chosenBundle.stress,
        trialEvidence: chosenBundle.trialEvidence,
        checkpoint,
        acceptedAsChampion: isBetter,
        championGenomeId: championGenome.id,
        championScore: championCumScore,
        championDeterministicHash: championHash,
      },
      iterReqId,
    );

    if (
      stopRequested ||
      ack.type === 'CONTROL_STOP' ||
      (ack.type === 'ITERATION_ACK' && !ack.continueRun)
    ) {
      port.postMessage({ type: 'RUN_STOPPED', reason: 'iteration_stopped' } satisfies WorkerToMainMessage);
      return;
    }
  }

  const finalNBudget = Math.max(1, runTrialsEvaluated);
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
    nBudget: finalNBudget,
    nCumulative: Math.max(finalNBudget, latestNCumulative),
    evaluationsCount: runTrialsEvaluated,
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
