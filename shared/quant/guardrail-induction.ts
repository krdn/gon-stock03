/**
 * Failure-Driven Guardrail Induction 및 Leave-One-Out Ablation 가지치기 모듈.
 *
 * 1. unconstrained: true(U팔) 실행 후 결정론 실패 부검(TAIL, DD_CLUST, RUIN, OVERTRADE, FRICTION, GAP)
 * 2. 서명별 가드레일 후보 격자 탐색(학습 폴드 전용, 모든 시도를 trialsConsumed에 누적)
 * 3. OOS 폴드 Paired Block Bootstrap 검증(위험 개선 ciLow > 0 ∧ deltaCalmar >= 0 ∧ deltaDsr >= -0.05 ∧ 순이득 > 0)
 * 4. Leave-One-Out Ablation으로 불필요한 규칙 제거
 * 5. 개선 미입증 시 unconstrainedWinner: true를 정직하게 보고
 */
import { createHash } from 'node:crypto';
import { comparePairedReturnSeries, runPairedAblation } from './bootstrap.ts';
import { computeGenomeId } from './genome.ts';
import { computeDrawdownAndCvar, evaluateSimulation } from './metrics.ts';
import { genomeWarmup } from './signals.ts';
import { simulateStrategy } from './simulator.ts';
import { buildExpandingPurgedWalkForward, runWalkForwardEvaluation, sliceUniverseByIndex } from './splits.ts';
import type {
  AdaptiveGuardrailRule,
  FailureAutopsy,
  FailureClusterId,
  FailureClusterReport,
  GuardrailEvidence,
  GuardrailInductionConfig,
  GuardrailInductionResult,
  RiskPolicyGenome,
  SimulationResult,
  StrategyGenomeV1,
  UniverseSeries,
} from './types.ts';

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
      // 다음 동일 종목 매도 체결이 손실인지 확인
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
  return `${rule.kind}:${JSON.stringify(rule.params)}`;
}

function computeDatasetSha(universe: UniverseSeries): string {
  if (universe.datasetSha) return universe.datasetSha;
  const summary = {
    kind: universe.datasetKind,
    dates: [universe.dates[0], universe.dates[universe.dates.length - 1], universe.dates.length],
    codes: universe.assets.map((a) => a.code),
  };
  return createHash('sha256').update(JSON.stringify(summary)).digest('hex');
}

/**
 * Failure-Driven Guardrail Induction + OOS Paired Block Bootstrap 채택 + Leave-One-Out 가지치기를 수행한다.
 */
export function induceGuardrails(
  universe: UniverseSeries,
  baseGenome: StrategyGenomeV1,
  config: GuardrailInductionConfig,
): GuardrailInductionResult {
  const seed = config.seed ?? 'guardrail-induction-v1';
  const bootstrapB = Math.max(40, Math.floor(config.bootstrapB ?? 200));
  const maxTrials = Math.max(10, Math.floor(config.maxTrials ?? 60));
  const maxRules = Math.max(1, Math.min(8, Math.floor(config.maxRules ?? 4)));
  const complexityPenalty = config.complexityPenaltyPerRule ?? 0.003;
  const priorTrials = Math.max(0, Math.floor(config.priorCumulativeTrials ?? 0));
  const datasetSha = computeDatasetSha(universe);

  const totalBars = universe.dates.length;
  const warmup = genomeWarmup(baseGenome);
  const minTrainBars = config.minTrainBars ?? Math.max(warmup + 60, Math.floor(totalBars * 0.45));
  const testBars = config.testBars ?? Math.max(60, Math.floor(totalBars * 0.15));
  const purgeBars = config.purgeBars ?? 5;
  const embargoBars = config.embargoBars ?? 5;

  const wfSpec = { minTrainBars, testBars, stepBars: testBars, purgeBars, embargoBars, holdoutBars: 0 };
  const { folds } = buildExpandingPurgedWalkForward(universe.dates, wfSpec);

  // 학습 전용 슬라이스(첫 번째 OOS 시작 전 순수 학습 구간)
  const trainCutEnd = folds.length > 0 ? folds[0].trainEnd : Math.floor(totalBars * 0.6);
  const trainUniverse = sliceUniverseByIndex(universe, 0, Math.max(warmup + 25, trainCutEnd));

  let trialsConsumed = 0;

  // 1단계: 무제한(U팔) 학습 실행 및 실패 부검
  const genomeU = withRiskPolicy(baseGenome, { unconstrained: true, rules: [] });
  const trainSimU = simulateStrategy(trainUniverse, genomeU, {
    initialCapital: config.initialCapital,
    friction: config.friction,
  });
  trialsConsumed += 1;
  const autopsy = autopsySimulationFailures(trainSimU, trainUniverse);
  const baseTrainStats = computeDrawdownAndCvar(trainSimU.dailyReturns);

  // 2단계: 실패 군집 서명 기반 후보 격자 수집 및 학습 폴드 평가
  const candidatePool: AdaptiveGuardrailRule[] = [];
  const seenSig = new Set<string>();
  const targetClusters: FailureClusterId[] =
    autopsy.clusters.length > 0
      ? autopsy.clusters.map((c) => c.id)
      : ['DD_CLUST', 'TAIL'];

  for (const cid of targetClusters) {
    for (const rule of buildCandidateGuardrailsForCluster(cid)) {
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
    if (trialsConsumed >= maxTrials) break;
    const candGenome = withRiskPolicy(baseGenome, { unconstrained: false, rules: [candidate] });
    const candTrainSim = simulateStrategy(trainUniverse, candGenome, {
      initialCapital: config.initialCapital,
      friction: config.friction,
    });
    trialsConsumed += 1;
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

  // 3단계: OOS 폴드 Paired Block Bootstrap 기반 채택 검증
  const evaluateOosReturns = (rules: readonly AdaptiveGuardrailRule[]): number[] => {
    const g = withRiskPolicy(baseGenome, {
      unconstrained: rules.length === 0,
      rules: structuredClone(rules) as AdaptiveGuardrailRule[],
    });
    if (folds.length > 0) {
      const wf = runWalkForwardEvaluation(universe, g, wfSpec, {
        initialCapital: config.initialCapital,
        friction: config.friction,
      });
      return wf.combinedOosReturns;
    }
    const sim = simulateStrategy(universe, g, {
      initialCapital: config.initialCapital,
      friction: config.friction,
      evalStartIndex: Math.max(warmup, trainCutEnd),
    });
    return sim.dailyReturns;
  };

  const baseOosReturns = evaluateOosReturns([]);
  let currentRules: AdaptiveGuardrailRule[] = [];
  let currentOosReturns = baseOosReturns;
  const candidateEvidence = new Map<string, GuardrailEvidence>();

  const topToValidate = rankedCandidates.slice(0, Math.min(10, rankedCandidates.length));
  for (const item of topToValidate) {
    if (currentRules.length >= maxRules || trialsConsumed >= maxTrials) break;
    if (currentRules.some((r) => r.kind === item.rule.kind)) continue;

    const nextRules = [...currentRules, item.rule];
    const nextOosReturns = evaluateOosReturns(nextRules);
    trialsConsumed += 1;

    const paired = comparePairedReturnSeries(nextOosReturns, currentOosReturns, {
      seed: `${seed}::oos::${item.rule.kind}::${trialsConsumed}`,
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
        folds: Math.max(1, folds.length),
        bootstrapB,
        datasetSha,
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
      currentOosReturns = nextOosReturns;
      candidateEvidence.set(ruleSignature(adoptedRule), evidence);
    }
  }

  // 4단계: Leave-One-Out Ablation 가지치기(제거해도 악화되지 않는 규칙 삭제)
  const prunedRules: AdaptiveGuardrailRule[] = [];
  if (currentRules.length > 0) {
    let survivors = [...currentRules];
    let survivorOos = currentOosReturns;
    let i = 0;
    while (i < survivors.length && trialsConsumed < maxTrials) {
      const target = survivors[i];
      const without = survivors.filter((_, idx) => idx !== i);
      const withoutOos = without.length === 0 ? baseOosReturns : evaluateOosReturns(without);
      trialsConsumed += 1;

      const fullStats = computeDrawdownAndCvar(survivorOos);
      const withoutStats = computeDrawdownAndCvar(withoutOos);

      // 제거해도 MDD, CVaR95, Calmar 어느 것도 악화되지 않으면 불필요 규칙으로 가지치기
      const noWorsening =
        withoutStats.maxDrawdown <= fullStats.maxDrawdown + 1e-6 &&
        withoutStats.cvar95 <= fullStats.cvar95 + 1e-6 &&
        withoutStats.calmar >= fullStats.calmar - 1e-6;

      if (noWorsening) {
        prunedRules.push(target);
        survivors = without;
        survivorOos = withoutOos;
      } else {
        // 생존 규칙의 근거 원장 갱신(전체 vs 제거 비교 기준)
        const pairedVsWithout = comparePairedReturnSeries(survivorOos, withoutOos, {
          seed: `${seed}::loo::${target.kind}::${i}`,
          bootstrapB,
          avgBlockLength: config.avgBlockLength,
          numTrialsForDsr: priorTrials + trialsConsumed,
        });
        const existingEv = candidateEvidence.get(ruleSignature(target));
        const ev: GuardrailEvidence = existingEv ?? {
          metric: 'maxDrawdown',
          deltaMean: pairedVsWithout.mddImprovement.mean,
          ciLow: pairedVsWithout.mddImprovement.ciLow,
          ciHigh: pairedVsWithout.mddImprovement.ciHigh,
          folds: Math.max(1, folds.length),
          bootstrapB,
          datasetSha,
        };
        survivors[i] = {
          ...structuredClone(target),
          provenance: {
            origin: 'ablated_survivor',
            failureClusterId: target.provenance.failureClusterId,
            evidence: ev,
          },
        };
        i += 1;
      }
    }
    currentRules = survivors;
  }

  const unconstrainedWinner = currentRules.length === 0;
  const adoptedPolicy: RiskPolicyGenome = unconstrainedWinner
    ? { unconstrained: true, rules: [] }
    : { unconstrained: false, rules: currentRules };

  // 5단계: 최종 U / H / E 3팔 Paired Ablation 리포트 생성
  const ablationReport = runPairedAblation({
    universe,
    baseGenome,
    manualPresetRisk: config.manualPresetRisk ?? DEFAULT_MANUAL_PRESET_RISK,
    evolvedRisk: adoptedPolicy,
    initialCapital: config.initialCapital,
    friction: config.friction,
    seed: `${seed}::final_uhe`,
    bootstrapB,
    avgBlockLength: config.avgBlockLength,
    nBudget: trialsConsumed,
    nCumulative: priorTrials + trialsConsumed,
    evalStartIndex: folds.length > 0 ? folds[0].testStart : undefined,
  });

  return {
    unconstrainedWinner,
    adoptedPolicy,
    candidateRulesTested: candidatePool.length,
    trialsConsumed,
    prunedRules,
    autopsy,
    ablationReport,
    oosFoldsUsed: Math.max(1, folds.length),
    datasetSha,
  };
}
