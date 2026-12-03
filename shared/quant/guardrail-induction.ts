/**
 * Failure-Driven Guardrail Induction 및 Leave-One-Out Ablation 가지치기 모듈.
 *
 * - 3분할 시간축 분리([0, trainEnd) 학습 / [selectionOosStart, selectionOosEnd) 선택 OOS / [holdoutStart, end) 미접촉 홀드아웃):
 *   1. trainEnd를 절대 OOS로 확장하지 않으며, 학습 길이가 warmup + 최소 학습 봉에 미달하면 즉시 INSUFFICIENT_DATA를 반환한다.
 *   2. 후보 탐색·채택·LOO 가지치기는 오직 [Train → Selection-OOS] 내부에서만 수행한다.
 *   3. LOO 가지치기용 시행 예산을 사전 예약하여 예산 소진으로 LOO가 생략되지 않도록 보장하고,
 *      최종 생존 규칙의 provenance.evidence에 최종 세트 대비 LOO 제거 CI와 split: 'selection_oos'를 기록한다.
 *   4. 최종 U/H/E runPairedAblation은 선택·가지치기에 전혀 쓰지 않은 [holdoutStart, end) 평가 구간에서만 실행한다.
 *   5. candidateRulesTested에는 실제 학습 평가가 실행된 횟수만 기록한다.
 */
import { createHash } from 'node:crypto';
import { comparePairedReturnSeries, runPairedAblation } from './bootstrap.ts';
import { computeGenomeId, validateStrategyGenome } from './genome.ts';
import { computeDrawdownAndCvar, evaluateSimulation } from './metrics.ts';
import { genomeWarmup, validateUniverseDateAlignment } from './signals.ts';
import { simulateStrategy } from './simulator.ts';
import {
  buildExpandingPurgedWalkForward,
  runWalkForwardEvaluation,
  sliceUniverseByIndex,
} from './splits.ts';
import type {
  AdaptiveGuardrailRule,
  FailureAutopsy,
  FailureClusterId,
  FailureClusterReport,
  GuardrailEvidence,
  GuardrailInductionConfig,
  GuardrailInductionResult,
  GuardrailSplitBoundaries,
  RiskPolicyGenome,
  SimulationResult,
  StrategyGenomeV1,
  UniverseSeries,
} from './types.ts';

/** 워밍업 이후 최소 학습 평가 봉 수. */
const MIN_TRAIN_POST_WARMUP_BARS = 20;
/** 최종 미접촉 홀드아웃 최소 봉 수. */
const MIN_HOLDOUT_BARS = 20;
/** LOO 가지치기 포함 가드레일 유도 최소 시행 예산(U 부검 1 + 학습 후보 1 + OOS 검증 1 + LOO 여유 1). */
export const MIN_GUARDRAIL_TRIAL_BUDGET = 4;

/** m개 채택 규칙에 대해 LOO 가지치기가 최악의 경우 소비할 수 있는 미캐시 평가 횟수 상계. */
function looWorstCaseTrials(ruleCount: number): number {
  if (ruleCount <= 1) return 0;
  return Math.floor((ruleCount * ruleCount + ruleCount - 4) / 2);
}

/** 기본 수동 프리셋 리스크 정책(H팔 비교 기준선). */
export const DEFAULT_MANUAL_PRESET_RISK: RiskPolicyGenome = {
  unconstrained: false,
  rules: [
    {
      kind: 'stop_pct',
      params: { pct: 7 },
      provenance: { origin: 'manual_preset' },
    },
    {
      kind: 'drawdown_throttle',
      params: { ddThresholdPct: 12, scaleFactor: 0.5 },
      provenance: { origin: 'manual_preset' },
    },
  ],
};

/**
 * 무제한(U팔) 시뮬레이션 결과에서 6대 실패 군집(TAIL, DD_CLUST, RUIN, OVERTRADE, FRICTION, GAP)을
 * 결정론적으로 부검한다.
 */
export function autopsySimulationFailures(
  sim: SimulationResult,
  universe: UniverseSeries,
): FailureAutopsy {
  const returns = sim.dailyReturns;
  const stats = computeDrawdownAndCvar(returns);
  const evalRes = evaluateSimulation(sim, { nBudget: 1, nCumulative: 1 });

  let worstDailyReturn = 0;
  let tailDays = 0;
  for (const r of returns) {
    if (r < worstDailyReturn) worstDailyReturn = r;
    if (r <= -0.03) tailDays += 1;
  }

  let peak = sim.initialCapital;
  let currentDdDur = 0;
  let maxDrawdownDuration = 0;
  let minEquity = sim.initialCapital;
  for (const eq of sim.equityCurve) {
    if (eq < minEquity) minEquity = eq;
    if (eq >= peak) {
      peak = eq;
      currentDdDur = 0;
    } else {
      currentDdDur += 1;
      if (currentDdDur > maxDrawdownDuration) maxDrawdownDuration = currentDdDur;
    }
  }

  // 시가 갭 진입 후 손실 거래 수 집계
  const barsByCode = new Map(universe.assets.map((a) => [a.code, a.bars]));
  let gapLossCount = 0;
  for (let i = 0; i < sim.trades.length; i++) {
    const tr = sim.trades[i];
    if (tr.side !== 'buy' || tr.bar <= 0) continue;
    const bars = barsByCode.get(tr.code);
    if (!bars || tr.bar >= bars.length) continue;
    const prevClose = bars[tr.bar - 1].close;
    const open = bars[tr.bar].open;
    const gapPct = prevClose > 0 ? Math.abs(open / prevClose - 1) * 100 : 0;
    if (gapPct >= 2.5) {
      const nextExit = sim.trades.slice(i + 1).find((e) => e.code === tr.code && e.side === 'sell');
      if (nextExit && (nextExit.realizedPnl ?? 0) < 0) {
        gapLossCount += 1;
      }
    }
  }

  const clusters: FailureClusterReport[] = [];

  if (stats.cvar95 >= 0.02 || worstDailyReturn <= -0.035) {
    clusters.push({
      id: 'TAIL',
      severity: Math.min(1, stats.cvar95 / 0.05),
      count: Math.max(1, tailDays),
      summary: `일간 꼬리 손실 감지(CVaR95 ${(stats.cvar95 * 100).toFixed(2)}%, 최악 일간 ${(worstDailyReturn * 100).toFixed(2)}%)`,
    });
  }

  if (stats.maxDrawdown >= 0.1 || maxDrawdownDuration >= 15) {
    clusters.push({
      id: 'DD_CLUST',
      severity: Math.min(1, stats.maxDrawdown / 0.3),
      count: maxDrawdownDuration,
      summary: `낙폭 군집 감지(MDD ${(stats.maxDrawdown * 100).toFixed(1)}%, 최대 회복 지연 ${maxDrawdownDuration}봉)`,
    });
  }

  if (sim.ruinBreached || minEquity / sim.initialCapital <= 0.72) {
    clusters.push({
      id: 'RUIN',
      severity: Math.min(1, 1 - minEquity / sim.initialCapital),
      count: 1,
      summary: `자본 훼손 위험 감지(최저 자본비 ${(100 * minEquity / sim.initialCapital).toFixed(1)}%)`,
    });
  }

  const tradeDayRatio = returns.length > 0 ? evalRes.metrics.distinctTradeDays / returns.length : 0;
  if (tradeDayRatio > 0.22 || evalRes.metrics.turnover > 8) {
    clusters.push({
      id: 'OVERTRADE',
      severity: Math.min(1, Math.max(tradeDayRatio / 0.5, evalRes.metrics.turnover / 20)),
      count: evalRes.metrics.distinctTradeDays,
      summary: `과매매 감지(거래일 비율 ${(tradeDayRatio * 100).toFixed(1)}%, 연 회전율 ${evalRes.metrics.turnover.toFixed(1)}배)`,
    });
  }

  if (evalRes.metrics.costRatioToGrossProfit > 0.2 || sim.totalCost / sim.initialCapital > 0.025) {
    clusters.push({
      id: 'FRICTION',
      severity: Math.min(1, evalRes.metrics.costRatioToGrossProfit),
      count: sim.trades.length,
      summary: `거래 마찰 잠식 감지(총이익 대비 비용 ${(evalRes.metrics.costRatioToGrossProfit * 100).toFixed(1)}%)`,
    });
  }

  if (gapLossCount > 0) {
    clusters.push({
      id: 'GAP',
      severity: Math.min(1, gapLossCount / 5),
      count: gapLossCount,
      summary: `시가 갭 진입 손실 ${gapLossCount}건 감지`,
    });
  }

  clusters.sort((a, b) => b.severity - a.severity || a.id.localeCompare(b.id));

  return {
    clusters,
    totalFailures: clusters.reduce((s, c) => s + c.count, 0),
    worstDailyReturn,
    maxDrawdown: stats.maxDrawdown,
    maxDrawdownDuration,
    cvar95: stats.cvar95,
    costRatio: evalRes.metrics.costRatioToGrossProfit,
    gapLossCount,
  };
}

/**
 * 실패 군집 서명에 대응하는 A군 가드레일 후보 격자를 결정론적으로 생성한다.
 */
export function buildCandidateGuardrailsForCluster(
  clusterId: FailureClusterId,
): AdaptiveGuardrailRule[] {
  const make = (
    kind: AdaptiveGuardrailRule['kind'],
    params: Record<string, number | string | boolean>,
  ): AdaptiveGuardrailRule => ({
    kind,
    params,
    provenance: { origin: 'induced', failureClusterId: clusterId },
  });

  switch (clusterId) {
    case 'TAIL':
      return [
        make('stop_pct', { pct: 5 }),
        make('stop_pct', { pct: 8 }),
        make('stop_atr', { atrPeriod: 14, atrMult: 2 }),
        make('vol_target', { volLookback: 20, targetAnnualVolPct: 18, maxScale: 1 }),
        make('portfolio_daily_loss', { maxDailyLossPct: 3, flattenOnTrigger: false }),
      ];
    case 'DD_CLUST':
      return [
        make('drawdown_throttle', { ddThresholdPct: 8, scaleFactor: 0.4 }),
        make('drawdown_throttle', { ddThresholdPct: 12, scaleFactor: 0.5 }),
        make('trailing_chandelier', { atrPeriod: 14, atrMultiplier: 2.5 }),
        make('regime_block', { trendMaPeriod: 60, volLookback: 20, maxAnnualVolPct: 32 }),
      ];
    case 'RUIN':
      return [
        make('drawdown_throttle', { ddThresholdPct: 10, scaleFactor: 0.3 }),
        make('max_weight', { maxWeightPct: 50 }),
        make('stop_pct', { pct: 6 }),
        make('portfolio_daily_loss', { maxDailyLossPct: 2.5, flattenOnTrigger: true }),
      ];
    case 'OVERTRADE':
      return [
        make('loss_streak_cooldown', { maxConsecutiveLosses: 2, cooldownBars: 5 }),
        make('time_stop', { maxBars: 15 }),
        make('max_trades_per_day', { maxTrades: 2 }),
      ];
    case 'FRICTION':
      return [
        make('liquidity_cap', { advLookback: 20, maxParticipationPct: 1.5 }),
        make('loss_streak_cooldown', { maxConsecutiveLosses: 2, cooldownBars: 7 }),
        make('max_weight', { maxWeightPct: 60 }),
      ];
    case 'GAP':
      return [
        make('gap_block', { maxGapPct: 3 }),
        make('limit_proximity_block', { bufferPct: 6 }),
      ];
  }
}

function withRiskPolicy(base: StrategyGenomeV1, risk: RiskPolicyGenome): StrategyGenomeV1 {
  const draft = {
    ...base,
    parentId: base.id,
    risk: structuredClone(risk),
    parents: base.parents.includes(base.id) ? [...base.parents] : [...base.parents, base.id],
  };
  return { ...draft, id: computeGenomeId(draft) };
}

function ruleSignature(rule: AdaptiveGuardrailRule): string {
  const sortedParams = Object.keys(rule.params)
    .sort()
    .map((k) => `${k}=${String(rule.params[k])}`)
    .join(',');
  return `${rule.kind}:${sortedParams}`;
}

function ruleSetKey(rules: readonly AdaptiveGuardrailRule[]): string {
  return rules.map(ruleSignature).sort().join('|');
}

function normalizeShaNumber(value: number, label: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`유니버스 datasetSha 계산 실패(${label}): 비유한 수치(${String(value)})가 포함되어 있습니다.`);
  }
  return Object.is(value, -0) ? '0' : String(value);
}

/**
 * 유니버스의 결정론 SHA-256 해시를 전 종목·전 봉 OHLCV 실데이터로부터 항상 재계산한다.
 * - universe.datasetSha가 제공된 경우에도 무조건 실데이터 해시를 재계산하여 대조하며,
 *   불일치(위조 문자열 또는 단 1봉 OHLCV/volume/isEtf 변조) 시 즉시 명시적 Error를 던진다.
 */
export function computeUniverseDatasetSha(universe: UniverseSeries): string {
  const hash = createHash('sha256');
  hash.update(`kind:${universe.datasetKind}\n`);
  hash.update(`dates:${universe.dates.join(',')}\n`);
  const sortedAssets = [...universe.assets].sort((a, b) => a.code.localeCompare(b.code));
  for (const asset of sortedAssets) {
    hash.update(`asset:${asset.code}:${asset.isEtf ? 1 : 0}:${asset.bars.length}\n`);
    for (let i = 0; i < asset.bars.length; i++) {
      const bar = asset.bars[i];
      const tag = `${asset.code}[${i}]`;
      hash.update(
        `${bar.date},${normalizeShaNumber(bar.open, `${tag}.open`)},${normalizeShaNumber(bar.high, `${tag}.high`)},${normalizeShaNumber(bar.low, `${tag}.low`)},${normalizeShaNumber(bar.close, `${tag}.close`)},${normalizeShaNumber(bar.volume, `${tag}.volume`)};`,
      );
    }
    hash.update('\n');
  }
  const computed = hash.digest('hex');
  if (universe.datasetSha !== undefined) {
    if (typeof universe.datasetSha !== 'string' || universe.datasetSha !== computed) {
      throw new Error(
        `유니버스 datasetSha 무결성 불일치(provided=${String(universe.datasetSha)}, computed=${computed}).`,
      );
    }
  }
  return computed;
}

/**
 * Failure-Driven Guardrail Induction + 3분할(Train / Selection-OOS / Holdout-Eval) +
 * 예산 예약 LOO 가지치기 + 미접촉 Holdout U/H/E Paired Ablation을 수행한다.
 */
export function induceGuardrails(
  universe: UniverseSeries,
  baseGenome: StrategyGenomeV1,
  config: GuardrailInductionConfig,
): GuardrailInductionResult {
  const validation = validateStrategyGenome(baseGenome);
  if (!validation.ok) {
    throw new Error(`유효하지 않은 기본 전략 게놈입니다: ${validation.errors.join('; ')}`);
  }
  validateUniverseDateAlignment(universe);

  const seed = config.seed ?? 'guardrail-induction-v1';
  const bootstrapB = Math.max(40, Math.floor(config.bootstrapB ?? 200));
  const maxRules = Math.max(1, Math.min(8, Math.floor(config.maxRules ?? 4)));
  const complexityPenalty = config.complexityPenaltyPerRule ?? 0.003;
  const priorTrials = Math.max(0, Math.floor(config.priorCumulativeTrials ?? 0));
  // 실데이터 전 종목·전 봉 OHLCV 기반 해시 재계산 및 universe.datasetSha 무결성 대조
  const datasetSha = computeUniverseDatasetSha(universe);

  const totalBars = universe.dates.length;
  const warmup = genomeWarmup(baseGenome);

  const rejectWithStatus = (
    status: 'INSUFFICIENT_DATA' | 'INSUFFICIENT_TRIAL_BUDGET',
    rejectionReason: string,
    splitBoundaries: GuardrailSplitBoundaries,
  ): GuardrailInductionResult => ({
    status,
    rejectionReason,
    unconstrainedWinner: true,
    adoptedPolicy: { unconstrained: true, rules: [] },
    candidateRulesTested: 0,
    trialsConsumed: 0,
    prunedRules: [],
    autopsy: null,
    ablationReport: null,
    oosFoldsUsed: 0,
    datasetSha,
    splitBoundaries,
  });

  // maxTrials 상한 엄격 검증: 내부 상향 금지, 비유한/비정수/최소 예산 미달 시 명시 거부
  const rawMaxTrials = config.maxTrials ?? 60;
  if (
    typeof rawMaxTrials !== 'number' ||
    !Number.isInteger(rawMaxTrials) ||
    rawMaxTrials < MIN_GUARDRAIL_TRIAL_BUDGET
  ) {
    return rejectWithStatus(
      'INSUFFICIENT_TRIAL_BUDGET',
      `maxTrials(${String(config.maxTrials)})는 LOO 포함 최소 탐색 예산(${MIN_GUARDRAIL_TRIAL_BUDGET}) 이상의 유한 양의 정수여야 합니다.`,
      {
        trainStart: 0,
        trainEnd: 0,
        selectionOosStart: 0,
        selectionOosEnd: 0,
        holdoutStart: totalBars,
        holdoutEnd: totalBars,
      },
    );
  }
  const maxTrials = rawMaxTrials;

  const holdoutBars =
    config.holdoutBars !== undefined
      ? config.holdoutBars
      : Math.max(MIN_HOLDOUT_BARS, Math.floor(totalBars * 0.2));

  const rejectInsufficient = (
    rejectionReason: string,
    splitBoundaries: GuardrailSplitBoundaries,
  ): GuardrailInductionResult => rejectWithStatus('INSUFFICIENT_DATA', rejectionReason, splitBoundaries);

  if (!Number.isInteger(holdoutBars) || holdoutBars < MIN_HOLDOUT_BARS || holdoutBars >= totalBars) {
    return rejectInsufficient(
      `holdoutBars(${String(holdoutBars)})는 최소 ${MIN_HOLDOUT_BARS}봉 이상이며 전체 봉 수(${totalBars}) 미만인 정수여야 합니다.`,
      {
        trainStart: 0,
        trainEnd: 0,
        selectionOosStart: 0,
        selectionOosEnd: 0,
        holdoutStart: Math.max(0, totalBars - Math.max(0, Math.floor(Number(holdoutBars) || 0))),
        holdoutEnd: totalBars,
      },
    );
  }

  const holdoutStart = totalBars - holdoutBars;
  const holdoutEnd = totalBars;
  const selectionEnd = holdoutStart;

  const minTrainBars =
    config.minTrainBars ?? Math.max(warmup + 40, Math.floor(selectionEnd * 0.5));
  const testBars = config.testBars ?? Math.max(30, Math.floor(selectionEnd * 0.2));
  const purgeBars = config.purgeBars ?? 5;
  const embargoBars = config.embargoBars ?? 5;

  const wfFullSpec = {
    minTrainBars,
    testBars,
    stepBars: testBars,
    purgeBars,
    embargoBars,
    holdoutBars,
  };
  const { folds } = buildExpandingPurgedWalkForward(universe.dates, wfFullSpec);

  if (folds.length === 0) {
    return rejectInsufficient(
      `[0, ${selectionEnd}) 선택 구간에서 유효한 Purged Walk-Forward 폴드를 1개도 구성할 수 없습니다.`,
      {
        trainStart: 0,
        trainEnd: Math.max(0, minTrainBars - purgeBars),
        selectionOosStart: 0,
        selectionOosEnd: 0,
        holdoutStart,
        holdoutEnd,
      },
    );
  }

  // trainEnd는 folds[0].trainEnd로 불변 고정 — OOS 시작점(folds[0].testStart) 침범 절대 금지
  const trainCutEnd = folds[0].trainEnd;
  const selectionOosStart = folds[0].testStart;
  const selectionOosEnd = folds[folds.length - 1].testEnd;
  const splitBoundaries: GuardrailSplitBoundaries = {
    trainStart: 0,
    trainEnd: trainCutEnd,
    selectionOosStart,
    selectionOosEnd,
    holdoutStart,
    holdoutEnd,
  };

  const minRequiredTrainBars = warmup + MIN_TRAIN_POST_WARMUP_BARS;
  if (trainCutEnd < minRequiredTrainBars) {
    return rejectInsufficient(
      `학습 구간 길이(${trainCutEnd}봉)가 워밍업(${warmup}봉) + 최소 학습 봉(${MIN_TRAIN_POST_WARMUP_BARS}봉) = ${minRequiredTrainBars}봉보다 짧아 OOS 침범 없이 유도를 수행할 수 없습니다.`,
      splitBoundaries,
    );
  }
  if (holdoutStart < warmup || holdoutEnd - holdoutStart < MIN_HOLDOUT_BARS) {
    return rejectInsufficient(
      `봉인 홀드아웃 구간([${holdoutStart}, ${holdoutEnd}))이 워밍업 또는 최소 평가 길이를 수용할 수 없습니다.`,
      splitBoundaries,
    );
  }

  // 선택·탐색·가지치기는 오직 [0, holdoutStart) 슬라이스만 접근(홀드아웃 물리 격리)
  const selectionUniverse = sliceUniverseByIndex(universe, 0, holdoutStart);
  const trainUniverse = sliceUniverseByIndex(selectionUniverse, 0, trainCutEnd);
  const wfSelectionSpec = {
    minTrainBars,
    testBars,
    stepBars: testBars,
    purgeBars,
    embargoBars,
    holdoutBars: 0,
  };

  // LOO 가지치기 및 Selection-OOS 검증용 예산 사전 예약(항상 trialsConsumed <= maxTrials 엄격 준수)
  const oosAndLooReserve = Math.max(2, Math.min(maxRules * 2, Math.floor((maxTrials - 1) / 2)));
  const trainScreenCap = Math.max(2, maxTrials - oosAndLooReserve);
  const hasValidBenchmark =
    typeof universe.benchmarkCode === 'string' &&
    universe.benchmarkCode.trim().length > 0 &&
    universe.assets.some((a) => a.code === universe.benchmarkCode && a.bars.length > 0);

  let trialsConsumed = 0;
  let candidateRulesTested = 0;

  // 1단계: 무제한(U팔) 학습 구간 실행 및 실패 부검
  const genomeU = withRiskPolicy(baseGenome, { unconstrained: true, rules: [] });
  const trainSimU = simulateStrategy(trainUniverse, genomeU, {
    initialCapital: config.initialCapital,
    friction: config.friction,
  });
  trialsConsumed += 1;
  const autopsy = autopsySimulationFailures(trainSimU, trainUniverse);
  const baseTrainStats = computeDrawdownAndCvar(trainSimU.dailyReturns);

  // 2단계: 실패 군집 서명 기반 후보 격자 수집 및 학습 구간 평가(예산 상한 준수)
  const candidatePool: AdaptiveGuardrailRule[] = [];
  const seenSig = new Set<string>();
  const targetClusters: FailureClusterId[] =
    autopsy.clusters.length > 0 ? autopsy.clusters.map((c) => c.id) : ['DD_CLUST', 'TAIL'];

  for (const cid of targetClusters) {
    for (const rule of buildCandidateGuardrailsForCluster(cid)) {
      if (rule.kind === 'regime_block' && !hasValidBenchmark) continue;
      const sig = ruleSignature(rule);
      if (!seenSig.has(sig)) {
        seenSig.add(sig);
        candidatePool.push(rule);
      }
    }
  }

  interface ScoredCandidate {
    rule: AdaptiveGuardrailRule;
    trainScoreGain: number;
  }
  const rankedCandidates: ScoredCandidate[] = [];

  for (const candidate of candidatePool) {
    if (trialsConsumed >= trainScreenCap || trialsConsumed >= maxTrials) break;
    const candGenome = withRiskPolicy(baseGenome, { unconstrained: false, rules: [candidate] });
    // 후보 규칙의 워밍업이 고정된 학습 창 또는 홀드아웃 전 워밍업을 초과하면 학습 창을 확장하지 않고 건너뜀
    const candWarmup = genomeWarmup(candGenome);
    if (candWarmup >= trainUniverse.dates.length || candWarmup > holdoutStart) continue;

    const candTrainSim = simulateStrategy(trainUniverse, candGenome, {
      initialCapital: config.initialCapital,
      friction: config.friction,
    });
    trialsConsumed += 1;
    candidateRulesTested += 1;

    const st = computeDrawdownAndCvar(candTrainSim.dailyReturns);
    const mddGain = baseTrainStats.maxDrawdown - st.maxDrawdown;
    const cvarGain = baseTrainStats.cvar95 - st.cvar95;
    const calmarGain = st.calmar - baseTrainStats.calmar;
    const score = mddGain * 2 + cvarGain * 5 + Math.max(-0.5, Math.min(1, calmarGain)) * 0.1;
    if (score > 0) {
      rankedCandidates.push({ rule: candidate, trainScoreGain: score });
    }
  }
  rankedCandidates.sort((a, b) => b.trainScoreGain - a.trainScoreGain);

  // 3단계: Selection-OOS 폴드 Paired Block Bootstrap(date 키 교집합 정렬) 기반 채택 검증
  interface DatedOosSeries {
    dates: string[];
    returns: number[];
  }
  const selectionOosCache = new Map<string, DatedOosSeries>();
  const evaluateSelectionOos = (
    rules: readonly AdaptiveGuardrailRule[],
    countTrial: boolean,
  ): DatedOosSeries => {
    const key = ruleSetKey(rules);
    const cached = selectionOosCache.get(key);
    if (cached) return cached;

    const g = withRiskPolicy(baseGenome, {
      unconstrained: rules.length === 0,
      rules: structuredClone(rules) as AdaptiveGuardrailRule[],
    });
    const wf = runWalkForwardEvaluation(selectionUniverse, g, wfSelectionSpec, {
      initialCapital: config.initialCapital,
      friction: config.friction,
    });
    if (countTrial) trialsConsumed += 1;
    const out: DatedOosSeries = {
      dates: wf.combinedOosDates,
      returns: wf.combinedOosReturns,
    };
    selectionOosCache.set(key, out);
    return out;
  };

  const baseOos = evaluateSelectionOos([], false);
  let currentRules: AdaptiveGuardrailRule[] = [];
  let currentOos = baseOos;

  const topToValidate = rankedCandidates.slice(0, Math.min(10, rankedCandidates.length));
  for (const item of topToValidate) {
    if (currentRules.length >= maxRules) break;
    if (currentRules.some((r) => r.kind === item.rule.kind)) continue;

    // 후보 1건 OOS 검증(1 trial) 후 채택 시 최악의 LOO 가지치기 비용까지 포함한 예산이 maxTrials 이하인지 엄격 확인
    const nextRules = [...currentRules, item.rule];
    const nextAlreadyCached = selectionOosCache.has(ruleSetKey(nextRules));
    const stepCost = nextAlreadyCached ? 0 : 1;
    const worstCaseLooAfterAdopt = looWorstCaseTrials(nextRules.length);
    if (trialsConsumed + stepCost + worstCaseLooAfterAdopt > maxTrials) {
      break;
    }

    const nextOos = evaluateSelectionOos(nextRules, true);
    if (nextOos.dates.length === 0 || currentOos.dates.length === 0) continue;

    const paired = comparePairedReturnSeries(nextOos.returns, currentOos.returns, {
      datesA: nextOos.dates,
      datesB: currentOos.dates,
      seed: `${seed}::selection_oos::${item.rule.kind}::${trialsConsumed}`,
      bootstrapB,
      avgBlockLength: config.avgBlockLength,
      numTrialsForDsr: priorTrials + trialsConsumed,
    });

    const mddImproved = paired.mddImprovement.ciLow > 0;
    const cvarImproved = paired.cvar95Improvement.ciLow > 0;
    const bestRiskCi = mddImproved
      ? { metric: 'maxDrawdown' as const, ci: paired.mddImprovement }
      : cvarImproved
        ? { metric: 'cvar95' as const, ci: paired.cvar95Improvement }
        : null;

    if (
      bestRiskCi !== null &&
      paired.calmar.mean >= 0 &&
      paired.dsr.mean >= -0.05 &&
      bestRiskCi.ci.mean - complexityPenalty > 0
    ) {
      const evidence: GuardrailEvidence = {
        metric: bestRiskCi.metric,
        deltaMean: bestRiskCi.ci.mean,
        ciLow: bestRiskCi.ci.ciLow,
        ciHigh: bestRiskCi.ci.ciHigh,
        folds: folds.length,
        bootstrapB,
        datasetSha,
        split: 'selection_oos',
      };
      const adoptedRule: AdaptiveGuardrailRule = {
        ...structuredClone(item.rule),
        provenance: {
          origin: 'induced',
          failureClusterId: item.rule.provenance.failureClusterId,
          evidence,
        },
      };
      currentRules = [...currentRules, adoptedRule];
      currentOos = nextOos;
    }
  }

  // 4단계: 예약 예산으로 Leave-One-Out Ablation 가지치기(Selection-OOS 전용, trialsConsumed <= maxTrials 엄격 준수)
  const prunedRules: AdaptiveGuardrailRule[] = [];
  if (currentRules.length > 0) {
    let survivors = [...currentRules];
    let survivorOos = currentOos;

    let changed = true;
    while (changed && survivors.length > 0) {
      changed = false;
      for (let i = 0; i < survivors.length; i++) {
        const target = survivors[i];
        const without = survivors.filter((_, idx) => idx !== i);
        const alreadyCached = without.length === 0 || selectionOosCache.has(ruleSetKey(without));
        if (!alreadyCached && trialsConsumed >= maxTrials) {
          break;
        }
        const withoutOos =
          without.length === 0 ? baseOos : evaluateSelectionOos(without, true);

        const fullStats = computeDrawdownAndCvar(survivorOos.returns);
        const withoutStats = computeDrawdownAndCvar(withoutOos.returns);

        const noWorsening =
          withoutStats.maxDrawdown <= fullStats.maxDrawdown + 1e-6 &&
          withoutStats.cvar95 <= fullStats.cvar95 + 1e-6 &&
          withoutStats.calmar >= fullStats.calmar - 1e-6;

        if (noWorsening) {
          prunedRules.push(target);
          survivors = without;
          survivorOos = withoutOos;
          changed = true;
          break;
        }
      }
    }

    // 최종 생존 규칙 세트 대비 LOO 제거 CI와 split: 'selection_oos'를 모든 생존 규칙에 기록
    const finalizedSurvivors: AdaptiveGuardrailRule[] = [];
    for (let i = 0; i < survivors.length; i++) {
      const target = survivors[i];
      const withoutFinal = survivors.filter((_, idx) => idx !== i);
      const alreadyCached = withoutFinal.length === 0 || selectionOosCache.has(ruleSetKey(withoutFinal));
      if (!alreadyCached && trialsConsumed >= maxTrials) {
        finalizedSurvivors.push({
          ...structuredClone(target),
          provenance: {
            origin: 'ablated_survivor',
            failureClusterId: target.provenance.failureClusterId,
            evidence: target.provenance.evidence,
          },
        });
        continue;
      }
      const withoutFinalOos =
        withoutFinal.length === 0 ? baseOos : evaluateSelectionOos(withoutFinal, true);

      const pairedVsWithout = comparePairedReturnSeries(
        survivorOos.returns,
        withoutFinalOos.returns,
        {
          datesA: survivorOos.dates,
          datesB: withoutFinalOos.dates,
          seed: `${seed}::loo_final::${target.kind}::${i}`,
          bootstrapB,
          avgBlockLength: config.avgBlockLength,
          numTrialsForDsr: priorTrials + trialsConsumed,
        },
      );

      const chosen =
        pairedVsWithout.mddImprovement.mean > 0 &&
        pairedVsWithout.mddImprovement.ciLow >= pairedVsWithout.cvar95Improvement.ciLow
          ? { metric: 'maxDrawdown' as const, ci: pairedVsWithout.mddImprovement }
          : pairedVsWithout.cvar95Improvement.mean > 0
            ? { metric: 'cvar95' as const, ci: pairedVsWithout.cvar95Improvement }
            : { metric: 'calmar' as const, ci: pairedVsWithout.calmar };

      const looEvidence: GuardrailEvidence = {
        metric: chosen.metric,
        deltaMean: chosen.ci.mean,
        ciLow: chosen.ci.ciLow,
        ciHigh: chosen.ci.ciHigh,
        folds: folds.length,
        bootstrapB,
        datasetSha,
        split: 'selection_oos',
      };

      finalizedSurvivors.push({
        ...structuredClone(target),
        provenance: {
          origin: 'ablated_survivor',
          failureClusterId: target.provenance.failureClusterId,
          evidence: looEvidence,
        },
      });
    }

    currentRules = finalizedSurvivors;
  }

  const unconstrainedWinner = currentRules.length === 0;
  const adoptedPolicy: RiskPolicyGenome = unconstrainedWinner
    ? { unconstrained: true, rules: [] }
    : { unconstrained: false, rules: currentRules };

  // 5단계: 선택·가지치기에 전혀 쓰지 않은 [holdoutStart, holdoutEnd) 봉인 평가 구간에서만 최종 U/H/E 비교 실행
  const manualRisk = config.manualPresetRisk ?? DEFAULT_MANUAL_PRESET_RISK;
  const maxArmWarmup = Math.max(
    warmup,
    genomeWarmup(withRiskPolicy(baseGenome, manualRisk)),
    genomeWarmup(withRiskPolicy(baseGenome, adoptedPolicy)),
  );
  const holdoutPrefixStart = Math.max(0, holdoutStart - maxArmWarmup - 1);
  const holdoutEvalUniverse = sliceUniverseByIndex(universe, holdoutPrefixStart, holdoutEnd);
  const localHoldoutEvalStart = holdoutStart - holdoutPrefixStart;

  const ablationReport = runPairedAblation({
    universe: holdoutEvalUniverse,
    baseGenome,
    manualPresetRisk: manualRisk,
    evolvedRisk: adoptedPolicy,
    initialCapital: config.initialCapital,
    friction: config.friction,
    seed: `${seed}::final_uhe_holdout`,
    bootstrapB,
    avgBlockLength: config.avgBlockLength,
    nBudget: trialsConsumed,
    nCumulative: priorTrials + trialsConsumed,
    evalStartIndex: localHoldoutEvalStart,
  });

  return {
    status: 'ok',
    unconstrainedWinner,
    adoptedPolicy,
    candidateRulesTested,
    trialsConsumed,
    prunedRules,
    autopsy,
    ablationReport,
    oosFoldsUsed: folds.length,
    datasetSha,
    splitBoundaries,
  };
}
