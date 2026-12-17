/**
 * 불변 승격 후보(Candidate) 평가 및 읽기 전용 호환 계약 DTO 생성기(`server/research/promotion.ts`).
 * - 완료(`run.state === 'completed' && summary?.status === 'ok'`)된 라운드와 해당 라운드 내에서
 *   채점 완료(`status === 'scored'`)된 시행(`research_trials`)만 허용한다.
 * - 전역 `research_genomes.latest_metrics_json`이나 클라이언트 자기신고 입력(`evalTrades`, `rawExecutionEvidence` 등)을
 *   절대 신뢰하지 않고, 불변 `run.datasetSha` 무결성을 대조한 서버 데이터셋·시뮬레이션·읽기 전용 원장 증거만 사용한다.
 * - 평가 직전 및 DB 영속화 직전 두 시점 모두 `getRiskHalted()`를 Fail-Closed로 재검사한다.
 */
import { randomUUID } from 'node:crypto';
import { toLegacyProjection, validateStrategyGenome } from '../../shared/quant/genome.ts';
import { computeUniverseDatasetSha } from '../../shared/quant/guardrail-induction.ts';
import { evaluateSimulation } from '../../shared/quant/metrics.ts';
import {
  evaluatePromotionGuard,
  resolveDatasetFamily,
  sliceUniverseByIndex,
} from '../../shared/quant/splits.ts';
import type {
  BacktestDataIntegrityVerification,
  EvaluationResult,
  ExecutionTradeRef,
  PromotionGuardInput,
  SimulationResult,
  StrategyGenomeV1,
  WalkForwardReport,
} from '../../shared/quant/types.ts';
import { ResearchComputePool } from './compute-pool.ts';
import {
  deriveServerRawExecutionBasis,
  loadResearchDatasetById,
} from './datasets.ts';
import type {
  AsyncDbWriteRetryOptions,
  DbFileIdentity,
  ResearchStore,
} from './research-store.ts';
import {
  ALLOWED_PROMOTION_STAGES,
  ResearchHttpError,
  assertAllowedObjectKeys,
  assertSafeIdentifier,
  canonicalJsonSha256,
  isRiskHaltedFailClosed,
  type CompatibleContractDto,
  type ResearchCandidateRecord,
} from './types.ts';

const PROMOTION_INITIAL_CAPITAL = 100_000_000;
const MAX_TRIAL_DRIFT_RETRIES = 2;

const ALLOWED_CREATE_CANDIDATE_OPTION_KEYS: ReadonlySet<string> = new Set([
  'store',
  'getRiskHalted',
  'getWorkspaceDbPath',
  'runId',
  'genomeId',
  'computePool',
  'beforePersistHook',
  'dbWriteRetry',
  'expectedDbIdentity',
  'onPrepareDataset',
  'forwardPaperDir',
  'signal',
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
  computePool?: ResearchComputePool;
  /** 테스트 전용: 워커 평가 완료 직후·저장 트랜잭션 진입 직전 호출 훅. */
  beforePersistHook?: (attempt: number) => void | Promise<void>;
  /** 비차단 SQLite 쓰기 잠금 재시도 옵션(기본 1500ms). */
  dbWriteRetry?: AsyncDbWriteRetryOptions;
  /** 파일 기반 DB 식별자 기준값(생략 시 store 기준 자동 조회). */
  expectedDbIdentity?: DbFileIdentity | null;
  /** 테스트·관측용: 데이터셋 로드/슬라이스 준비 직전 콜백(admission 전 미호출 검증용). */
  onPrepareDataset?: () => void;
  /**
   * 18:15 무주문 전진검증 원장(`alpha-forward-paper`) 디렉터리 경로(선택, Stage 2 대조용).
   * - 대시보드 조회 API(`GET /api/research/alpha-forward-paper`)는 미설정 시 기본 원장 디렉터리를 읽지만,
   *   승격 심사 Stage 2는 격리 테스트 및 비의도 호스트 경로 오염을 막기 위해 `forwardPaperDir`(또는
   *   `routes.ts`에서 `GON_ALPHA_FORWARD_PAPER_DIR` 등으로 명시 주입된 값)가 전달된 경우에만 검사한다.
   */
  forwardPaperDir?: string;
  /** 서비스 종료 시 비동기 쓰기 재시도·커밋을 즉시 중단하기 위한 AbortSignal. */
  signal?: AbortSignal;
}

/**
 * 완료(`completed` & `summary.status === 'ok'`)된 연구 라운드의 채점(`scored`) 시행에 대해
 * 서버 불변 증거만을 사용해 `evaluatePromotionGuard`를 실행하고 Candidate 레코드를 저장한다.
 * - 무거운 동기 CPU 시뮬레이션(1x/2x + WFO)은 격리 계산 워커(`ResearchComputePool`)로 오프로딩한다.
 * - SQLite I/O 및 `getRiskHalted()` 2중 Fail-Closed 검사는 메인 스레드에서 유지한다.
 */
export async function evaluateAndCreateCandidate(
  options: CreateCandidateOptions,
): Promise<ResearchCandidateRecord> {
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

  // 선행 풀 용량 예약(permit)을 데이터셋 재로드·해시·슬라이스 준비보다 먼저 수행한다.
  // 포화 시 무거운 데이터셋 준비를 생략하고 즉시 503 QUEUE_FULL을 반환한다.
  const ownedPool = options.computePool ? null : new ResearchComputePool();
  const activePool = options.computePool ?? ownedPool!;
  const acquired = activePool.tryAcquirePermit();
  if (!acquired.acquired) {
    if (ownedPool) {
      await ownedPool.dispose();
    }
    throw acquired.error;
  }
  const permit = acquired.permit;

  const workspaceDbPath = options.getWorkspaceDbPath();
  let datasetFamily;
  try {
    datasetFamily = resolveDatasetFamily({
      datasetFamily: run.datasetFamily ?? null,
      datasetId: run.datasetId,
      datasetKind: run.datasetKind,
    });
  } catch (err) {
    permit.release();
    if (ownedPool) {
      await ownedPool.dispose();
    }
    throw new ResearchHttpError(
      409,
      'DATASET_FAMILY_MISMATCH',
      err instanceof Error ? err.message : '라운드의 datasetFamily와 datasetKind가 일치하지 않습니다.',
    );
  }
  const nBudget = Math.max(1, run.summary.nBudget);
  const initialTotalTrials = options.store.countCumulativeTrials(datasetFamily);
  const initialNCumulative = Math.max(nBudget, initialTotalTrials);

  let universe;
  let datasetKind;
  let tradingDays: number;
  let holdoutDays: number;
  let trainDays: number;
  let devSim1x: SimulationResult;
  let workerEvalMetrics: EvaluationResult;
  let evalTrades: ExecutionTradeRef[];
  let wfoReport: WalkForwardReport;
  let stress2xTotalReturnPct: number;

  try {
    let submittedPromise: ReturnType<ResearchComputePool['runPromotionEval']>;
    try {
      options.onPrepareDataset?.();
      // 데이터셋 재로드(캐시 우회) 및 불변 datasetSha 일치 Fail-Closed 검증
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

      universe = loadedDataset.universe;
      datasetKind = universe.datasetKind;
      tradingDays = universe.dates.length;
      holdoutDays = Math.max(25, Math.floor(tradingDays * 0.2));
      trainDays = Math.max(0, tradingDays - holdoutDays);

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

      // run.datasetFamily와 재로드된 universe.datasetKind 정합성 Fail-Closed 교차검증
      try {
        const verifiedFamily = resolveDatasetFamily({
          datasetFamily,
          datasetId: run.datasetId,
          datasetKind,
        });
        if (verifiedFamily !== datasetFamily) {
          throw new Error(`datasetFamily 불일치(${datasetFamily} vs ${verifiedFamily})`);
        }
      } catch (err) {
        throw new ResearchHttpError(
          409,
          'DATASET_FAMILY_MISMATCH',
          err instanceof Error
            ? err.message
            : '재로드된 데이터셋의 datasetKind와 라운드의 datasetFamily가 일치하지 않습니다.',
        );
      }

      // 전역 research_genomes 행을 일절 참조하지 않고, 검증된 universe + 불변 trial 게놈 스냅샷으로 서버 증거를 격리 워커에서 도출
      const devUniverse = sliceUniverseByIndex(universe, 0, trainDays);
      submittedPromise = activePool.submitPromotionEvalWithPermit(permit, {
        devUniverse,
        genome: immutableGenome,
        initialCapital: PROMOTION_INITIAL_CAPITAL,
        nBudget,
        nCumulative: initialNCumulative,
      }).promise;
    } catch (prepErr) {
      permit.release();
      throw prepErr;
    }

    const computed = await submittedPromise;
    devSim1x = computed.devSim1x;
    workerEvalMetrics = computed.evalMetrics;
    evalTrades = computed.evalTrades;
    wfoReport = computed.wfoReport;
    stress2xTotalReturnPct = computed.stress2xTotalReturnPct;
  } finally {
    permit.release();
    if (ownedPool) {
      await ownedPool.dispose();
    }
  }

  const { sha256: evalTradesSha256 } = canonicalJsonSha256(evalTrades);

  const targetCodes = Array.from(new Set(evalTrades.map((tr) => tr.code.trim().toUpperCase())));
  const rawBasis = deriveServerRawExecutionBasis(workspaceDbPath, universe, evalTrades, {
    store: options.store,
    ...(options.forwardPaperDir !== undefined ? { forwardPaperDir: options.forwardPaperDir } : {}),
    attribution: {
      genomeId: immutableGenome.id,
      runId: run.id,
      strategyIds: [
        immutableGenome.id,
        `pending-strategy-${immutableGenome.id.slice(0, 12)}`,
        run.id,
      ],
      targetCodes,
    },
  });
  const rawExecutionEvidence = rawBasis.evidence;
  const backtestIntegrityEvidence = rawBasis.backtestEvidence;
  const rawExecutionDiagnostics = rawBasis.rawExecutionDiagnostics;
  const corporateActionLedger = rawBasis.corporateActionLedger;
  const shadowLedgerVerified = devSim1x.invariantsVerified === true;
  const effectiveBacktestIntegrity: BacktestDataIntegrityVerification = shadowLedgerVerified
    ? rawBasis.backtestDataIntegrity
    : {
        ...rawBasis.backtestDataIntegrity,
        passed: false,
        frictionAndShadowLedgerVerified: false,
        failures: [
          ...rawBasis.backtestDataIntegrity.failures,
          devSim1x.invariantViolationReason ??
            '독립 Shadow 원장 불변식(invariantsVerified) 검증에 실패했습니다.',
        ],
      };

  const ruleComplexityCount = immutableGenome.risk.unconstrained
    ? 0
    : immutableGenome.risk.rules.length;
  const legacyProjection = toLegacyProjection(immutableGenome);
  const compatibleContractDto = buildReadOnlyCompatibleContractDto(immutableGenome);

  const buildCandidateForTrials = (
    effectiveNCumulative: number,
    reusableInitialMetrics: EvaluationResult | null,
  ): ResearchCandidateRecord => {
    const evalMetrics =
      reusableInitialMetrics ??
      evaluateSimulation(devSim1x, {
        nBudget,
        nCumulative: effectiveNCumulative,
        stressExpectedReturnPct: stress2xTotalReturnPct,
        oosPositiveFoldRatio: wfoReport.oosPositiveFoldRatio,
        ruleComplexityCount,
      });

    const guardInput: PromotionGuardInput = {
      datasetKind,
      tradingDays,
      trainDays,
      holdoutDays,
      rawExecutionEvidence: (rawExecutionEvidence ?? backtestIntegrityEvidence) ?? undefined,
      backtestDataIntegrity: effectiveBacktestIntegrity,
      forwardExecutionVerification: rawBasis.forwardExecutionVerification,
      shadowLedgerVerified,
      evalTradeCount: evalTrades.length,
      evalTrades,
      initialPositions: {},
      riskHalted: false,
      hardGatesPassed: evalMetrics.hardGatesPassed,
      dsrBudget: evalMetrics.metrics.dsrBudget,
      dsrCumulative: evalMetrics.metrics.dsrCumulative,
      nBudget,
      nCumulative: effectiveNCumulative,
      oosPositiveFoldRatio: wfoReport.oosPositiveFoldRatio,
      independentRoundTrips: evalMetrics.metrics.independentRoundTrips,
      distinctTradeDays: evalMetrics.metrics.distinctTradeDays,
      timeWeightedExposure: evalMetrics.metrics.timeWeightedExposure,
      stress2xExpectedReturnPct: stress2xTotalReturnPct,
    };

    const verdict = evaluatePromotionGuard(guardInput);
    if (!(ALLOWED_PROMOTION_STAGES as readonly string[]).includes(verdict.recommendedStage)) {
      throw new ResearchHttpError(
        500,
        'FORBIDDEN_PROMOTION_STAGE',
        '허용되지 않는 승격 단계가 감지되었습니다.',
      );
    }

    // 주의(원자성·해시 결정성): candidate.evidence 및 artifactHash에는
    // insertCandidateIfTrialsMatch가 잠금 검증하는 자기 패밀리(datasetFamily)의 nCumulative만 기록한다.
    // 타 패밀리의 가변 카운트(trialsCumulativeByFamily)는 해시 불안정 및 비원자 스냅샷을 유발하므로 포함하지 않는다.
    const evidence: Record<string, unknown> = {
      runId: run.id,
      trialId: scoredTrial.trialId,
      datasetId: run.datasetId,
      datasetKind,
      datasetFamily,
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
      stress2xExpectedReturnPct: stress2xTotalReturnPct,
      corporateActionLedger,
      rawExecutionEvidence,
      backtestIntegrityEvidence,
      rawExecutionDiagnostics,
      rawExecutionVerification: verdict.rawExecutionVerification,
      backtestDataIntegrity: verdict.backtestDataIntegrity,
      forwardExecutionVerification: verdict.forwardExecutionVerification,
      armingEligible: verdict.armingEligible,
      stage2RequiredForArming: verdict.stage2RequiredForArming,
      legacyCompatibility: legacyProjection.compatible
        ? { compatible: true, kind: legacyProjection.kind, code: legacyProjection.code }
        : {
            compatible: false,
            reason: legacyProjection.reason,
            details: legacyProjection.details,
          },
    };

    // artifactHash 결정성: 시계(Date.now) 기반 임시 초안 기간(startsAt/endsAt)은 해시 입력에서 제외한다.
    const compatibleContractForHash = compatibleContractDto
      ? {
          ...compatibleContractDto,
          tradingSettingsDraftTemplate: {
            ...compatibleContractDto.tradingSettingsDraftTemplate,
            terms: {
              ...compatibleContractDto.tradingSettingsDraftTemplate.terms,
              startsAt: undefined,
              endsAt: undefined,
            },
          },
        }
      : null;

    const { sha256: artifactHash } = canonicalJsonSha256({
      schemaVersion: 'research-candidate-artifact/1',
      runId: run.id,
      trialId: scoredTrial.trialId,
      genomeId: immutableGenome.id,
      datasetFamily,
      datasetSha: expectedDatasetSha,
      evalTradesSha256,
      corporateActionLedger,
      rawExecutionDiagnostics,
      backtestDataIntegrity: verdict.backtestDataIntegrity,
      forwardExecutionVerification: verdict.forwardExecutionVerification,
      armingEligible: verdict.armingEligible,
      stage2RequiredForArming: verdict.stage2RequiredForArming,
      eligible: verdict.eligible,
      recommendedStage: verdict.recommendedStage,
      primaryReason: verdict.primaryReason,
      reasons: verdict.reasons,
      compatibleContractDto: compatibleContractForHash,
      evidence,
    });

    return {
      id: `cand-${randomUUID()}`,
      runId: run.id,
      genomeId: immutableGenome.id,
      artifactHash,
      eligible: verdict.eligible,
      recommendedStage: verdict.recommendedStage,
      armingEligible: verdict.armingEligible,
      stage2RequiredForArming: verdict.stage2RequiredForArming,
      backtestDataIntegrity: verdict.backtestDataIntegrity,
      forwardExecutionVerification: verdict.forwardExecutionVerification,
      primaryReason: verdict.primaryReason,
      reasons: verdict.reasons,
      compatibleContractDto,
      evidence,
      createdAt: new Date().toISOString(),
    };
  };

  // 워커 평가 완료 후 저장 시점의 최신 누적 시행 수(totalTrials) 검증 및 원자적 영속화
  // - totalTrials가 평가 시작 시점보다 증가했다면 오래된 스냅샷을 절대 저장하지 않고 최신 값으로 DSR·판정을 재평가한다.
  // - 파일 기반 DB는 `BEGIN IMMEDIATE` 쓰기 잠금 하에 `SELECT COUNT(*) FROM research_trials`와 `INSERT`를 원자적으로 결합한다.
  const throwIfClosing = (): void => {
    if (options.signal?.aborted || options.store.isClosed()) {
      throw new ResearchHttpError(
        503,
        'SERVICE_CLOSING',
        '연구 서비스가 종료 중이어서 승격 후보 저장을 중단했습니다.',
      );
    }
  };

  let lastObservedTrials = initialTotalTrials;
  for (let attempt = 0; attempt <= MAX_TRIAL_DRIFT_RETRIES; attempt++) {
    throwIfClosing();
    // 2차 Fail-Closed 위험 정지 재검사 (DB 저장 직전)
    assertPromotionNotHalted(options.getRiskHalted);

    const currentTotalTrials = options.store.countCumulativeTrials(datasetFamily);
    lastObservedTrials = currentTotalTrials;
    const effectiveNCumulative = Math.max(nBudget, currentTotalTrials);
    const canReuseWorkerMetrics = effectiveNCumulative === initialNCumulative;
    const candidate = buildCandidateForTrials(
      effectiveNCumulative,
      canReuseWorkerMetrics ? workerEvalMetrics : null,
    );

    if (options.beforePersistHook) {
      await options.beforePersistHook(attempt);
    }

    throwIfClosing();

    const txOutcome = await options.store.insertCandidateIfTrialsMatch({
      candidate,
      nBudget,
      expectedEffectiveNCumulative: effectiveNCumulative,
      datasetFamily,
      assertNotHalted: () => assertPromotionNotHalted(options.getRiskHalted),
      expectedIdentity: options.expectedDbIdentity,
      retry: options.dbWriteRetry,
      signal: options.signal,
    });

    if (txOutcome.kind === 'drift') {
      lastObservedTrials = txOutcome.lockedTotalTrials;
      continue;
    }

    throwIfClosing();
    return txOutcome.candidate;
  }

  throw new ResearchHttpError(
    409,
    'TRIAL_COUNT_CONFLICT',
    `승격 후보 저장 중 누적 시행 횟수가 반복 변경되어 충돌이 발생했습니다(최신=${lastObservedTrials}).`,
    {
      initialTotalTrials,
      latestTotalTrials: lastObservedTrials,
    },
  );
}
