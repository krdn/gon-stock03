/**
 * 불변 승격 후보(Candidate) 평가 및 읽기 전용 호환 계약 DTO 생성기(`server/research/promotion.ts`).
 * - `shared/quant/splits.ts`의 `evaluatePromotionGuard` 단일 진실 원천만 사용한다.
 * - 평가 직전 및 DB 영속화 직전 두 시점 모두 `getRiskHalted()`를 Fail-Closed로 재검사해
 *   `!== false`이면 즉시 `409 Conflict` (`HALTED_BLOCKED` / `RISK_HALTED_BLOCKED`)로 거부한다.
 * - 운영 원장 쓰기 함수나 브로커/모의 실행 모듈을 절대 호출·참조하지 않는다.
 */
import { randomUUID } from 'node:crypto';
import { toLegacyProjection } from '../../shared/quant/genome.ts';
import { evaluatePromotionGuard } from '../../shared/quant/splits.ts';
import type {
  ExecutionTradeRef,
  PromotionGuardInput,
  RawExecutionEvidence,
  StrategyGenomeV1,
} from '../../shared/quant/types.ts';
import { loadResearchDatasetById } from './datasets.ts';
import { DEFAULT_BASELINE_GENOME_ID, ResearchStore } from './research-store.ts';
import {
  ALLOWED_PROMOTION_STAGES,
  BUDGET_PRESET_ITERATIONS,
  ResearchHttpError,
  assertSafeIdentifier,
  canonicalJsonSha256,
  isRiskHaltedFailClosed,
  type CompatibleContractDto,
  type ResearchCandidateRecord,
} from './types.ts';

function assertPromotionNotHalted(getRiskHalted: () => unknown): void {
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
  getRiskHalted: () => unknown;
  getWorkspaceDbPath: () => string;
  runId: string;
  genomeId?: unknown;
  rawExecutionEvidence?: RawExecutionEvidence;
  evalTrades?: readonly ExecutionTradeRef[];
}

/**
 * 지정된 연구 라운드의 챔피언(또는 지정 게놈)에 대해 `evaluatePromotionGuard`를 실행하고
 * 불변 Candidate 레코드(`artifact_hash` 포함)를 `research_candidates`에 저장한다.
 */
export function evaluateAndCreateCandidate(
  options: CreateCandidateOptions,
): ResearchCandidateRecord {
  // 1차 Fail-Closed 위험 정지 검사 (평가 직전)
  assertPromotionNotHalted(options.getRiskHalted);

  const run = options.store.getRunOrThrow(options.runId);
  const rawGenomeId =
    options.genomeId ??
    run.summary?.championGenomeId ??
    run.progress.championGenomeId ??
    run.parentGenomeId ??
    DEFAULT_BASELINE_GENOME_ID;

  const targetGenomeId = assertSafeIdentifier(rawGenomeId, 'genomeId', 80);
  const genomeRec = options.store.getGenomeOrThrow(targetGenomeId);
  const loadedDataset = loadResearchDatasetById(run.datasetId, options.getWorkspaceDbPath());

  const tradingDays = run.summary?.tradingDays ?? loadedDataset.summary.tradingDays;
  const datasetKind = run.summary?.datasetKind ?? loadedDataset.summary.datasetKind;
  const datasetSha = run.summary?.datasetSha ?? loadedDataset.summary.datasetSha;

  let trainDays = 0;
  let holdoutDays = 0;
  if (tradingDays >= 252) {
    holdoutDays =
      run.summary && run.summary.holdoutDays > 0
        ? run.summary.holdoutDays
        : Math.max(25, Math.floor(tradingDays * 0.2));
    trainDays =
      run.summary && run.summary.trainDays > 0
        ? run.summary.trainDays
        : Math.max(0, tradingDays - holdoutDays);
    if (trainDays + holdoutDays > tradingDays) {
      holdoutDays = Math.floor(tradingDays * 0.2);
      trainDays = tradingDays - holdoutDays;
    }
  }

  const nBudget = Math.max(
    1,
    run.summary?.nBudget ?? BUDGET_PRESET_ITERATIONS[run.budgetPreset],
  );
  const nCumulative = Math.max(nBudget, options.store.countCumulativeTrials());

  const evalMetrics = genomeRec.latestMetrics;
  const wfoReport = genomeRec.wfo;
  const stressMatrix = genomeRec.stress;

  const guardInput: PromotionGuardInput = {
    datasetKind,
    tradingDays,
    trainDays,
    holdoutDays,
    rawExecutionEvidence: options.rawExecutionEvidence,
    evalTrades: options.evalTrades,
    riskHalted: false,
    hardGatesPassed: evalMetrics?.hardGatesPassed ?? false,
    dsrBudget: evalMetrics?.metrics.dsrBudget ?? 0,
    dsrCumulative: evalMetrics?.metrics.dsrCumulative ?? 0,
    nBudget,
    nCumulative,
    oosPositiveFoldRatio: wfoReport?.oosPositiveFoldRatio ?? 0,
    independentRoundTrips: evalMetrics?.metrics.independentRoundTrips ?? 0,
    distinctTradeDays: evalMetrics?.metrics.distinctTradeDays ?? 0,
    timeWeightedExposure: evalMetrics?.metrics.timeWeightedExposure ?? 0,
    stress2xExpectedReturnPct: stressMatrix?.cost2xReturnPct ?? -100,
  };

  const verdict = evaluatePromotionGuard(guardInput);
  if (!(ALLOWED_PROMOTION_STAGES as readonly string[]).includes(verdict.recommendedStage)) {
    throw new ResearchHttpError(
      500,
      'FORBIDDEN_PROMOTION_STAGE',
      '허용되지 않는 승격 단계가 감지되었습니다.',
    );
  }

  const legacyProjection = toLegacyProjection(genomeRec.genome);
  const compatibleContractDto = buildReadOnlyCompatibleContractDto(genomeRec.genome);

  const evidence: Record<string, unknown> = {
    datasetId: run.datasetId,
    datasetKind,
    datasetSha,
    tradingDays,
    trainDays,
    holdoutDays,
    nBudget: verdict.nBudget,
    nCumulative: verdict.nCumulative,
    dsrBudget: verdict.dsrBudget,
    dsrCumulative: verdict.dsrCumulative,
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
    genomeId: genomeRec.genomeId,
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
    genomeId: genomeRec.genomeId,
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
