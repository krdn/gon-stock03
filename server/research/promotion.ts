/**
 * 불변 승격 후보(Candidate) 평가 및 읽기 전용 호환 계약 DTO 생성기(`server/research/promotion.ts`).
 * - 완료(`run.state === 'completed' && summary?.status === 'ok'`)된 라운드와 해당 라운드 내에서
 *   채점 완료(`status === 'scored'`)된 시행(`research_trials`)만 허용한다.
 * - 전역 `research_genomes.latest_metrics_json`이나 클라이언트 자기신고 입력(`evalTrades`, `rawExecutionEvidence` 등)을
 *   절대 신뢰하지 않고, 불변 `run.datasetSha` 무결성을 대조한 서버 데이터셋·시뮬레이션·읽기 전용 원장 증거만 사용한다.
 * - 평가 직전 및 DB 영속화 직전 두 시점 모두 `getRiskHalted()`를 Fail-Closed로 재검사한다.
 */
import { randomUUID } from 'node:crypto';
import { DEFAULT_FRICTION_CONFIG } from '../../shared/quant/friction.ts';
import { toLegacyProjection, validateStrategyGenome } from '../../shared/quant/genome.ts';
import { computeUniverseDatasetSha } from '../../shared/quant/guardrail-induction.ts';
import { computeDrawdownAndCvar, evaluateSimulation } from '../../shared/quant/metrics.ts';
import { simulateStrategy } from '../../shared/quant/simulator.ts';
import {
  evaluatePromotionGuard,
  runWalkForwardEvaluation,
  sliceUniverseByIndex,
} from '../../shared/quant/splits.ts';
import type {
  ExecutionTradeRef,
  PromotionGuardInput,
  StrategyGenomeV1,
} from '../../shared/quant/types.ts';
import {
  deriveServerRawExecutionBasis,
  loadResearchDatasetById,
} from './datasets.ts';
import type { ResearchStore } from './research-store.ts';
import {
  ALLOWED_PROMOTION_STAGES,
  ResearchHttpError,
  assertAllowedObjectKeys,
  assertSafeIdentifier,
  buildResearchWfoConfig,
  canonicalJsonSha256,
  isRiskHaltedFailClosed,
  type CompatibleContractDto,
  type ResearchCandidateRecord,
} from './types.ts';

const PROMOTION_INITIAL_CAPITAL = 100_000_000;

const ALLOWED_CREATE_CANDIDATE_OPTION_KEYS: ReadonlySet<string> = new Set([
  'store',
  'getRiskHalted',
  'getWorkspaceDbPath',
  'runId',
  'genomeId',
]);

function assertPromotionNotHalted(getRiskHalted: (barIndex?: number) => unknown): void {
  if (isRiskHaltedFailClosed(getRiskHalted)) {
    throw new ResearchHttpError(
      409,
      'HALTED_BLOCKED',
      '위험 정지(Fail-Closed) 상태에서는 Candidate 생성 및 승격 심사를 수행할 수 없습니다.',
      {
        errorCode: 'RISK_HALTED_BLOCKED',
        primaryReason: 'HALTED_BLOCKED',
        reasons: ['HALTED_BLOCKED', 'RISK_HALTED_BLOCKED'],
      },
    );
  }
}

/**
 * `toLegacyProjection(genome)`이 `compatible: true`인 게놈에 한해
 * 기존 매매 설정 초안(`/api/trading-settings/draft`)과 구조 호환되는 읽기 전용 템플릿 DTO를 구성한다.
 */
export function buildReadOnlyCompatibleContractDto(
  genome: StrategyGenomeV1,
): CompatibleContractDto | null {
  const projection = toLegacyProjection(genome);
  if (!projection.compatible) {
    return null;
  }

  let fast = 10;
  let slow = 40;
  if (projection.kind === 'single' && projection.rule.kind === 'ma_crossover') {
    fast = projection.rule.fast;
    slow = projection.rule.slow;
  }

  const nowMs = Date.now();
  const startsAt = new Date(nowMs + 24 * 3_600_000).toISOString();
  const endsAt = new Date(nowMs + 8 * 24 * 3_600_000).toISOString();

  return {
    readOnly: true,
    projectionKind: projection.kind,
    code: projection.code,
    rule: projection.rule,
    ...(projection.kind === 'single' && projection.overlay ? { overlay: projection.overlay } : {}),
    strategyPayload: {
      name: `연구후보-${genome.id.slice(0, 8)}`,
      code: projection.code,
      fast,
      slow,
      qty: 1,
      environment: 'kis-paper',
      rule: projection.rule,
      ...(projection.kind === 'single' && projection.overlay
        ? { overlay: projection.overlay }
        : {}),
    },
    tradingSettingsDraftTemplate: {
      expectedId: null,
      terms: {
        kind: 'strategy',
        strategyId: `pending-strategy-${genome.id.slice(0, 12)}`,
        revision: 1,
        startsAt,
        endsAt,
        maxOrderAmount: 1_000_000,
        maxAttempts: 5,
        maxTotalAmount: 5_000_000,
        sellPolicy: 'account',
      },
    },
  };
}

export interface CreateCandidateOptions {
  store: ResearchStore;
  getRiskHalted: (barIndex?: number) => unknown;
  getWorkspaceDbPath: () => string;
  runId: string;
  genomeId?: unknown;
}

/**
 * 완료(`completed` & `summary.status === 'ok'`)된 연구 라운드의 채점(`scored`) 시행에 대해
 * 서버 불변 증거만을 사용해 `evaluatePromotionGuard`를 실행하고 Candidate 레코드를 저장한다.
 */
export function evaluateAndCreateCandidate(
  options: CreateCandidateOptions,
): ResearchCandidateRecord {
  assertAllowedObjectKeys(
    options as unknown as Record<string, unknown>,
    ALLOWED_CREATE_CANDIDATE_OPTION_KEYS,
    'evaluateAndCreateCandidate options',
  );

  // 1차 Fail-Closed 위험 정지 검사 (평가 직전)
  assertPromotionNotHalted(options.getRiskHalted);

  const run = options.store.getRunOrThrow(options.runId);

  // 완료 run 전용 검증 (queued, running, paused, cancelled, failed 및 summary.status !== 'ok' 전면 409 거부)
  if (run.state !== 'completed' || !run.summary || run.summary.status !== 'ok') {
    throw new ResearchHttpError(
      409,
      'RUN_NOT_COMPLETED_OK',
      `완료('completed' 및 summary.status='ok')된 연구 라운드에서만 Candidate를 생성할 수 있습니다(state='${run.state}', summaryStatus='${String(run.summary?.status ?? 'null')}').`,
      {
        runId: run.id,
        state: run.state,
        summaryStatus: run.summary?.status ?? null,
      },
    );
  }

  const expectedDatasetSha = run.datasetSha ?? run.summary.datasetSha;
  if (
    typeof expectedDatasetSha !== 'string' ||
    expectedDatasetSha.length === 0 ||
    (run.datasetSha !== null &&
      run.summary.datasetSha !== null &&
      run.datasetSha !== run.summary.datasetSha)
  ) {
    throw new ResearchHttpError(
      409,
      'INVALID_RUN_DATASET_SHA',
      '연구 라운드에 유효한 불변 데이터셋 SHA 기록이 없습니다.',
    );
  }

  const rawGenomeId =
    options.genomeId !== undefined ? options.genomeId : run.summary.championGenomeId;
  const targetGenomeId = assertSafeIdentifier(rawGenomeId, 'genomeId', 80);

  // Run-Trial 결속 검증: 반드시 해당 run_id 소속 + status = 'scored' 시행이어야 허용
  const scoredTrial = options.store.getScoredTrialForRunAndGenome(run.id, targetGenomeId);
  if (!scoredTrial || !scoredTrial.genome) {
    throw new ResearchHttpError(
      409,
      'TRIAL_NOT_SCORED_IN_RUN',
      `지정된 게놈(${targetGenomeId})은 해당 연구 라운드(${run.id})에서 채점 완료('scored')된 시행이 아닙니다.`,
      { runId: run.id, genomeId: targetGenomeId },
    );
  }

  const validatedGenome = validateStrategyGenome(scoredTrial.genome);
  if (!validatedGenome.ok || validatedGenome.genome.id !== scoredTrial.genomeId) {
    throw new ResearchHttpError(
      409,
      'CORRUPTED_TRIAL_GENOME',
      '채점 시행에 저장된 게놈 스냅샷의 무결성 검증에 실패했습니다.',
    );
  }
  const immutableGenome = validatedGenome.genome;

  if (
    scoredTrial.trialEvidence &&
    scoredTrial.trialEvidence.datasetSha !== expectedDatasetSha
  ) {
    throw new ResearchHttpError(
      409,
      'DATASET_SHA_MISMATCH',
      '시행 기록의 datasetSha와 라운드의 datasetSha가 일치하지 않습니다.',
    );
  }

  // 데이터셋 재로드(캐시 우회) 및 불변 datasetSha 일치 Fail-Closed 검증
  const workspaceDbPath = options.getWorkspaceDbPath();
  const loadedDataset = loadResearchDatasetById(run.datasetId, workspaceDbPath, {
    bypassCache: true,
  });
  if (!loadedDataset.universe || loadedDataset.summary.datasetSha !== expectedDatasetSha) {
    throw new ResearchHttpError(
      409,
      'DATASET_SHA_MISMATCH',
      `재로드된 데이터셋 해시(${String(loadedDataset.summary.datasetSha)})가 라운드 실행 시점 해시(${expectedDatasetSha})와 일치하지 않습니다.`,
      {
        expectedDatasetSha,
        actualDatasetSha: loadedDataset.summary.datasetSha,
      },
    );
  }

  let verifiedUniverseSha: string;
  try {
    verifiedUniverseSha = computeUniverseDatasetSha(loadedDataset.universe);
  } catch (err) {
    throw new ResearchHttpError(
      409,
      'DATASET_SHA_MISMATCH',
      `유니버스 해시 재검증 실패: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (verifiedUniverseSha !== expectedDatasetSha) {
    throw new ResearchHttpError(
      409,
      'DATASET_SHA_MISMATCH',
      `유니버스 실데이터 해시(${verifiedUniverseSha})가 라운드 해시(${expectedDatasetSha})와 불일치합니다.`,
    );
  }

  const universe = loadedDataset.universe;
  const datasetKind = universe.datasetKind;
  const tradingDays = universe.dates.length;
  const holdoutDays = Math.max(25, Math.floor(tradingDays * 0.2));
  const trainDays = Math.max(0, tradingDays - holdoutDays);

  if (
    datasetKind !== run.summary.datasetKind ||
    tradingDays !== run.summary.tradingDays ||
    trainDays !== run.summary.trainDays ||
    holdoutDays !== run.summary.holdoutDays
  ) {
    throw new ResearchHttpError(
      409,
      'DATASET_SPLIT_MISMATCH',
      '재로드된 데이터셋의 거래일·분할 경계가 완료 라운드 요약과 일치하지 않습니다.',
    );
  }

  // 전역 research_genomes 행을 일절 참조하지 않고, 검증된 universe + 불변 trial 게놈 스냅샷으로 서버 증거를 직접 도출
  const devUniverse = sliceUniverseByIndex(universe, 0, trainDays);
  const devSim1x = simulateStrategy(devUniverse, immutableGenome, {
    initialCapital: PROMOTION_INITIAL_CAPITAL,
    friction: DEFAULT_FRICTION_CONFIG,
  });
  const devSim2x = simulateStrategy(devUniverse, immutableGenome, {
    initialCapital: PROMOTION_INITIAL_CAPITAL,
    friction: { ...DEFAULT_FRICTION_CONFIG, costMultiplier: 2 },
  });
  const stats2x = computeDrawdownAndCvar(devSim2x.dailyReturns);
  const wfoReport = runWalkForwardEvaluation(
    devUniverse,
    immutableGenome,
    buildResearchWfoConfig(devUniverse.dates.length),
    {
      initialCapital: PROMOTION_INITIAL_CAPITAL,
      friction: DEFAULT_FRICTION_CONFIG,
    },
  );

  const nBudget = Math.max(1, run.summary.nBudget);
  const nCumulative = Math.max(nBudget, options.store.countCumulativeTrials());
  const ruleComplexityCount = immutableGenome.risk.unconstrained
    ? 0
    : immutableGenome.risk.rules.length;

  const evalMetrics = evaluateSimulation(devSim1x, {
    nBudget,
    nCumulative,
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
  const { sha256: evalTradesSha256 } = canonicalJsonSha256(evalTrades);

  const rawBasis = deriveServerRawExecutionBasis(workspaceDbPath, universe, evalTrades, {
    store: options.store,
  });
  const rawExecutionEvidence = rawBasis.evidence;
  const rawExecutionDiagnostics = rawBasis.rawExecutionDiagnostics;
  const corporateActionLedger = rawBasis.corporateActionLedger;

  const guardInput: PromotionGuardInput = {
    datasetKind,
    tradingDays,
    trainDays,
    holdoutDays,
    rawExecutionEvidence: rawExecutionEvidence ?? undefined,
    evalTradeCount: evalTrades.length,
    evalTrades,
    initialPositions: {},
    riskHalted: false,
    hardGatesPassed: evalMetrics.hardGatesPassed,
    dsrBudget: evalMetrics.metrics.dsrBudget,
    dsrCumulative: evalMetrics.metrics.dsrCumulative,
    nBudget,
    nCumulative,
    oosPositiveFoldRatio: wfoReport.oosPositiveFoldRatio,
    independentRoundTrips: evalMetrics.metrics.independentRoundTrips,
    distinctTradeDays: evalMetrics.metrics.distinctTradeDays,
    timeWeightedExposure: evalMetrics.metrics.timeWeightedExposure,
    stress2xExpectedReturnPct: stats2x.totalReturnPct,
  };

  const verdict = evaluatePromotionGuard(guardInput);
  if (!(ALLOWED_PROMOTION_STAGES as readonly string[]).includes(verdict.recommendedStage)) {
    throw new ResearchHttpError(
      500,
      'FORBIDDEN_PROMOTION_STAGE',
      '허용되지 않는 승격 단계가 감지되었습니다.',
    );
  }

  const legacyProjection = toLegacyProjection(immutableGenome);
  const compatibleContractDto = buildReadOnlyCompatibleContractDto(immutableGenome);

  const evidence: Record<string, unknown> = {
    runId: run.id,
    trialId: scoredTrial.trialId,
    datasetId: run.datasetId,
    datasetKind,
    datasetSha: expectedDatasetSha,
    evalTradesSha256,
    evalTradeCount: evalTrades.length,
    tradingDays,
    trainDays,
    holdoutDays,
    nBudget: verdict.nBudget,
    nCumulative: verdict.nCumulative,
    dsrBudget: verdict.dsrBudget,
    dsrCumulative: verdict.dsrCumulative,
    oosPositiveFoldRatio: wfoReport.oosPositiveFoldRatio,
    stress2xExpectedReturnPct: stats2x.totalReturnPct,
    corporateActionLedger,
    rawExecutionEvidence,
    rawExecutionDiagnostics,
    rawExecutionVerification: verdict.rawExecutionVerification,
    legacyCompatibility: legacyProjection.compatible
      ? { compatible: true, kind: legacyProjection.kind, code: legacyProjection.code }
      : {
          compatible: false,
          reason: legacyProjection.reason,
          details: legacyProjection.details,
        },
  };

  const { sha256: artifactHash } = canonicalJsonSha256({
    schemaVersion: 'research-candidate-artifact/1',
    runId: run.id,
    trialId: scoredTrial.trialId,
    genomeId: immutableGenome.id,
    datasetSha: expectedDatasetSha,
    evalTradesSha256,
    corporateActionLedger,
    rawExecutionDiagnostics,
    eligible: verdict.eligible,
    recommendedStage: verdict.recommendedStage,
    primaryReason: verdict.primaryReason,
    reasons: verdict.reasons,
    compatibleContractDto,
    evidence,
  });

  const candidate: ResearchCandidateRecord = {
    id: `cand-${randomUUID()}`,
    runId: run.id,
    genomeId: immutableGenome.id,
    artifactHash,
    eligible: verdict.eligible,
    recommendedStage: verdict.recommendedStage,
    primaryReason: verdict.primaryReason,
    reasons: verdict.reasons,
    compatibleContractDto,
    evidence,
    createdAt: new Date().toISOString(),
  };

  // 2차 Fail-Closed 위험 정지 재검사 (DB 저장 직전 최종 시점)
  assertPromotionNotHalted(options.getRiskHalted);

  return options.store.insertCandidate(candidate);
}
