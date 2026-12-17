/**
 * 시간축 검증 분할(Expanding Purged Walk-Forward · CPCV 진단) 및
 * 단일 승격 가드(PromotionGuard) 모듈.
 *
 * - 모든 분할은 전 종목 동일 거래일 경계를 공유하며, purgeBars/embargoBars를 요청보다 조용히 축소하지 않는다.
 * - Walk-Forward는 stepBars >= testBars를 강제하여 동일 날짜 OOS 수익 중복 집계를 원천 차단하고,
 *   선택적 fitGenome(trainSlice, fold) 훅을 지원한다.
 * - CPCV는 나머지 날짜 유실 없이 균등 분할하고, 모든 테스트 블록과 인접한 학습 경계 양측에
 *   정확한 purge+embargo 마스크를 적용한다.
 * - PromotionGuard는 완전 Fail-Closed로 observed_daily_adjusted 화이트리스트, split 정합성,
 *   구조화된 rawExecutionEvidence(friction.ts 연동), riskHalted === false 및 primaryReason 우선순위를 강제한다.
 */
import { MIN_RAW_EXECUTION_SAMPLES, verifyRawExecutionEvidence } from './friction.ts';
import { computeDeflatedSharpeRatio, computeDrawdownAndCvar } from './metrics.ts';
import { genomeWarmup } from './signals.ts';
import { simulateStrategy } from './simulator.ts';
import {
  DATASET_FAMILIES,
  MIN_FORWARD_EXECUTION_SAMPLES,
  type BacktestDataIntegrityVerification,
  type CpcvDiagnosticReport,
  type CpcvPathDetail,
  type DatasetFamily,
  type DatasetKind,
  type ExecutionTradeRef,
  type ForwardExecutionVerification,
  type FrictionConfig,
  type PromotionGuardInput,
  type PromotionRejectionCode,
  type PromotionStage,
  type PromotionVerdict,
  type StrategyGenomeV1,
  type UniverseSeries,
  type WalkForwardFold,
  type WalkForwardFoldResult,
  type WalkForwardReport,
} from './types.ts';

/**
 * 데이터셋 식별자·등급(`datasetId`, `datasetKind`, `datasetFamily`)으로부터
 * 다중검정 누적 시행 풀(`nCumulative`) 격리용 `DatasetFamily`를 결정론·Fail-Closed로 분류·교차검증한다.
 * - 명시 `datasetFamily`가 허용 목록 외이거나 `datasetKind`/`datasetId`와 모순되면 즉시 예외를 던진다.
 * - 알 수 없는 입력은 작은 격리 풀(`'synthetic'`)로 조용히 폴백하지 않고 Fail-Closed 예외를 던진다.
 */
export function resolveDatasetFamily(input: {
  datasetId?: string | null;
  datasetKind?: DatasetKind | string | null;
  datasetFamily?: DatasetFamily | string | null;
}): DatasetFamily {
  const id = typeof input.datasetId === 'string' ? input.datasetId.trim().toLowerCase() : '';
  const kind = typeof input.datasetKind === 'string' ? input.datasetKind.trim().toLowerCase() : '';
  const rawFamily =
    typeof input.datasetFamily === 'string' && input.datasetFamily.trim().length > 0
      ? input.datasetFamily.trim()
      : null;

  let explicitFamily: DatasetFamily | null = null;
  if (rawFamily !== null) {
    if (!(DATASET_FAMILIES as readonly string[]).includes(rawFamily)) {
      throw new RangeError(
        `INVALID_DATASET_FAMILY: 허용되지 않는 datasetFamily('${rawFamily}')입니다.`,
      );
    }
    explicitFamily = rawFamily as DatasetFamily;
  }

  const isAiWarehouseId =
    id.startsWith('ai-alpha-warehouse') ||
    id.startsWith('ai_alpha_warehouse') ||
    id === 'alpha-warehouse';
  const isObservedId = id.startsWith('observed-daily') || id.startsWith('observed_daily');
  const isSyntheticId =
    id.startsWith('synthetic-') || id.startsWith('synthetic_') || id.startsWith('demo-');

  const isObservedKind = kind === 'observed_daily_adjusted' || kind === 'observed_daily_raw';
  const isSyntheticKind =
    kind === 'synthetic_regime_benchmark' || kind === 'demo_sine_fixture';

  if (kind.length > 0 && !isObservedKind && !isSyntheticKind) {
    throw new RangeError(
      `UNRECOGNIZED_DATASET_KIND: 알 수 없는 datasetKind('${input.datasetKind}')입니다.`,
    );
  }

  // datasetId와 datasetKind 간 모순 차단
  if (isSyntheticKind && (isObservedId || isAiWarehouseId)) {
    throw new RangeError(
      `DATASET_FAMILY_MISMATCH: 합성 datasetKind('${kind}')와 관측/웨어하우스 datasetId('${id}')가 충돌합니다.`,
    );
  }
  if (isObservedKind && isSyntheticId) {
    throw new RangeError(
      `DATASET_FAMILY_MISMATCH: 관측 datasetKind('${kind}')와 합성 datasetId('${id}')가 충돌합니다.`,
    );
  }

  // datasetId / datasetKind로부터 기대 패밀리 도출
  let inferredFamily: DatasetFamily | null = null;
  if (isAiWarehouseId) {
    inferredFamily = 'ai_alpha_warehouse';
  } else if (isObservedId || isObservedKind) {
    inferredFamily = 'observed_daily';
  } else if (isSyntheticId || isSyntheticKind) {
    inferredFamily = 'synthetic';
  }

  if (explicitFamily !== null) {
    if (isSyntheticKind && explicitFamily !== 'synthetic') {
      throw new RangeError(
        `DATASET_FAMILY_MISMATCH: 합성 datasetKind('${kind}')에는 'synthetic' 패밀리만 허용됩니다(전달값='${explicitFamily}').`,
      );
    }
    if (isObservedKind && explicitFamily === 'synthetic') {
      throw new RangeError(
        `DATASET_FAMILY_MISMATCH: 관측 datasetKind('${kind}')에 'synthetic' 패밀리를 지정할 수 없습니다.`,
      );
    }
    if (isSyntheticId && explicitFamily !== 'synthetic') {
      throw new RangeError(
        `DATASET_FAMILY_MISMATCH: 합성 datasetId('${id}')에는 'synthetic' 패밀리만 허용됩니다(전달값='${explicitFamily}').`,
      );
    }
    if (isObservedId && explicitFamily === 'synthetic') {
      throw new RangeError(
        `DATASET_FAMILY_MISMATCH: 관측 datasetId('${id}')에 'synthetic' 패밀리를 지정할 수 없습니다.`,
      );
    }
    if (isAiWarehouseId && explicitFamily !== 'ai_alpha_warehouse') {
      throw new RangeError(
        `DATASET_FAMILY_MISMATCH: AI 웨어하우스 datasetId('${id}')에는 'ai_alpha_warehouse' 패밀리만 허용됩니다(전달값='${explicitFamily}').`,
      );
    }
    return explicitFamily;
  }

  if (inferredFamily !== null) {
    return inferredFamily;
  }

  throw new RangeError(
    `UNRECOGNIZED_DATASET_FAMILY: datasetId('${id}')·datasetKind('${kind}')로부터 유효한 datasetFamily를 결정할 수 없습니다.`,
  );
}

/** Expanding Purged Walk-Forward 구성 옵션. */
export interface WalkForwardConfig {
  minTrainBars: number;
  testBars: number;
  /** 폴드 전진 간격(동일 날짜 OOS 중복 집계 방지를 위해 testBars 이상 필수). */
  stepBars?: number;
  purgeBars: number;
  embargoBars: number;
  /** 봉인 Holdout 구간 길이(마지막 holdoutBars는 Walk-Forward에서 완전 제외). */
  holdoutBars?: number;
}

/** Walk-Forward 실행 시뮬레이션 옵션. */
export interface WalkForwardSimParams {
  initialCapital: number;
  friction?: Partial<FrictionConfig>;
  /** 선택적 폴드별 학습 훅(순수 학습 슬라이스 [trainStart, trainEnd)만 전달). */
  fitGenome?: (trainSlice: UniverseSeries, fold: WalkForwardFold) => StrategyGenomeV1;
}

/**
 * 전 종목 공통 거래일 배열을 기준으로 Expanding Purged Walk-Forward 폴드 경계를 생성한다.
 * - stepBars < testBars는 OOS 날짜 중복 집계를 막기 위해 즉시 오류를 던진다.
 * - purgeBars / embargoBars가 요청보다 축소되는 경계 부족 폴드는 절대 생성하지 않고 거부(스킵)한다.
 */
export function buildExpandingPurgedWalkForward(
  dates: readonly string[],
  config: WalkForwardConfig,
): { folds: WalkForwardFold[]; holdoutStart: number; holdoutEnd: number } {
  const totalBars = dates.length;
  const holdoutBars = config.holdoutBars ?? 0;
  const minTrain = config.minTrainBars;
  const testBars = config.testBars;
  const stepBars = config.stepBars ?? testBars;
  const purgeBars = config.purgeBars;
  const embargoBars = config.embargoBars;

  if (!Number.isInteger(minTrain) || minTrain < 1) {
    throw new Error(`Walk-Forward 오류: minTrainBars는 1 이상의 정수여야 합니다(${String(minTrain)}).`);
  }
  if (!Number.isInteger(testBars) || testBars < 1) {
    throw new Error(`Walk-Forward 오류: testBars는 1 이상의 정수여야 합니다(${String(testBars)}).`);
  }
  if (!Number.isInteger(stepBars) || stepBars < testBars) {
    throw new Error(
      `Walk-Forward 오류: stepBars(${String(stepBars)})는 OOS 중복 집계를 막기 위해 testBars(${testBars}) 이상의 정수여야 합니다.`,
    );
  }
  if (!Number.isInteger(purgeBars) || purgeBars < 0) {
    throw new Error(`Walk-Forward 오류: purgeBars는 0 이상의 정수여야 합니다(${String(purgeBars)}).`);
  }
  if (!Number.isInteger(embargoBars) || embargoBars < 0) {
    throw new Error(`Walk-Forward 오류: embargoBars는 0 이상의 정수여야 합니다(${String(embargoBars)}).`);
  }
  if (!Number.isInteger(holdoutBars) || holdoutBars < 0 || holdoutBars > totalBars) {
    throw new Error(
      `Walk-Forward 오류: holdoutBars(${String(holdoutBars)})는 0..${totalBars} 범위의 정수여야 합니다.`,
    );
  }

  for (let i = 1; i < totalBars; i++) {
    if (!(dates[i] > dates[i - 1])) {
      throw new Error(
        `Walk-Forward 오류: 날짜 배열이 엄격 오름차순·유일하지 않습니다(idx=${i}, prev=${dates[i - 1]}, curr=${dates[i]}).`,
      );
    }
  }

  const inSampleEnd = totalBars - holdoutBars;
  const folds: WalkForwardFold[] = [];
  let rawTrainEnd = minTrain;
  let foldIndex = 0;

  while (rawTrainEnd + embargoBars + testBars <= inSampleEnd) {
    const trainStart = 0;
    const trainEnd = rawTrainEnd - purgeBars;
    const purgeStart = trainEnd;
    const purgeEnd = rawTrainEnd;
    const embargoStart = rawTrainEnd;
    const embargoEnd = rawTrainEnd + embargoBars;
    const testStart = embargoEnd;
    const testEnd = testStart + testBars;

    // purgeBars/embargoBars/testBars 중 어느 하나라도 요청보다 축소되면 폴드를 생성하지 않음
    if (
      trainEnd > trainStart &&
      purgeEnd - purgeStart === purgeBars &&
      embargoEnd - embargoStart === embargoBars &&
      testEnd - testStart === testBars &&
      testEnd <= inSampleEnd
    ) {
      folds.push({
        foldIndex,
        trainStart,
        trainEnd,
        purgeStart,
        purgeEnd,
        embargoStart,
        embargoEnd,
        testStart,
        testEnd,
        trainStartDate: dates[trainStart],
        trainEndDate: dates[trainEnd - 1],
        testStartDate: dates[testStart],
        testEndDate: dates[testEnd - 1],
      });
      foldIndex += 1;
    }
    rawTrainEnd += stepBars;
  }

  return {
    folds,
    holdoutStart: inSampleEnd,
    holdoutEnd: totalBars,
  };
}

/**
 * 유니버스 시계열을 전 종목 동일 거래일 인덱스 범위 [start, end)로 안전하게 절단한다.
 * 부분 절단 시 부모 유니버스의 datasetSha는 제거하여 하위 슬라이스의 해시 오용을 방지한다.
 */
export function sliceUniverseByIndex(
  universe: UniverseSeries,
  start: number,
  end: number,
): UniverseSeries {
  const s = Math.max(0, Math.floor(start));
  const e = Math.min(universe.dates.length, Math.floor(end));
  const isFullRange = s === 0 && e === universe.dates.length;
  const { datasetSha, ...rest } = universe;
  return {
    ...rest,
    ...(isFullRange && datasetSha !== undefined ? { datasetSha } : {}),
    dates: universe.dates.slice(s, e),
    assets: universe.assets.map((asset) => ({
      ...asset,
      bars: asset.bars.slice(s, e),
    })),
  };
}

/**
 * Expanding Purged Walk-Forward의 각 OOS 폴드에서 전략을 평가하고 폴드별·집계 OOS 성과를 반환한다.
 * - optional fitGenome(trainSlice, fold) 훅이 제공되면 순수 학습 구간([trainStart, trainEnd))만 전달한다.
 * - 각 폴드 시뮬레이션은 OOS 종료 시점까지만 절단한 데이터에서 최소 워밍업만 선행 실행하고,
 *   성과·거래는 순수 OOS 창 [testStart, testEnd)에서만 날짜 중복 없이 단일 집계한다.
 */
export function runWalkForwardEvaluation(
  universe: UniverseSeries,
  genome: StrategyGenomeV1,
  wfConfig: WalkForwardConfig,
  simParams: WalkForwardSimParams,
): WalkForwardReport {
  const { folds, holdoutStart, holdoutEnd } = buildExpandingPurgedWalkForward(universe.dates, wfConfig);
  const foldResults: WalkForwardFoldResult[] = [];
  const combinedOosDates: string[] = [];
  const combinedOosReturns: number[] = [];
  const seenOosDates = new Set<string>();

  for (const fold of folds) {
    const foldGenome = simParams.fitGenome
      ? simParams.fitGenome(sliceUniverseByIndex(universe, fold.trainStart, fold.trainEnd), fold)
      : genome;
    const warmup = genomeWarmup(foldGenome);
    // OOS 시작점 이전에 워밍업을 수용할 과거 봉이 부족하면 해당 폴드를 거부
    if (fold.testStart < warmup) continue;

    const prefixStart = Math.max(0, fold.testStart - warmup - 1);
    const foldSlice = sliceUniverseByIndex(universe, prefixStart, fold.testEnd);
    const localEvalStart = fold.testStart - prefixStart;
    if (foldSlice.dates.length <= warmup || localEvalStart < warmup) continue;

    const sim = simulateStrategy(foldSlice, foldGenome, {
      initialCapital: simParams.initialCapital,
      friction: simParams.friction,
      evalStartIndex: localEvalStart,
    });

    const stats = computeDrawdownAndCvar(sim.dailyReturns);
    const dsrOut = computeDeflatedSharpeRatio({ dailyReturns: sim.dailyReturns, numTrials: 1 });
    const oosTrades = sim.trades.filter((tr) => tr.bar >= localEvalStart).length;

    for (let idx = 0; idx < sim.evalDates.length; idx++) {
      const d = sim.evalDates[idx];
      if (seenOosDates.has(d)) {
        throw new Error(`Walk-Forward OOS 중복 날짜 집계 감지(${d}).`);
      }
      seenOosDates.add(d);
      combinedOosDates.push(d);
      combinedOosReturns.push(sim.dailyReturns[idx]);
    }

    foldResults.push({
      fold,
      oosReturnPct: stats.totalReturnPct,
      oosSharpe: dsrOut.annualizedSharpe,
      oosMaxDrawdown: stats.maxDrawdown,
      oosCvar95: stats.cvar95,
      oosTrades,
      positive: stats.totalReturnPct > 0,
      dailyDates: [...sim.evalDates],
      dailyReturns: [...sim.dailyReturns],
    });
  }

  const positiveCount = foldResults.filter((f) => f.positive).length;
  const oosPositiveFoldRatio = foldResults.length > 0 ? positiveCount / foldResults.length : 0;
  const returns = foldResults.map((f) => f.oosReturnPct);
  const meanOosReturnPct =
    returns.length > 0 ? returns.reduce((s, v) => s + v, 0) / returns.length : 0;
  const sorted = [...returns].sort((a, b) => a - b);
  const medianOosReturnPct =
    sorted.length === 0
      ? 0
      : sorted.length % 2 === 1
        ? sorted[Math.floor(sorted.length / 2)]
        : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;

  return {
    folds: foldResults,
    holdoutStart,
    holdoutEnd,
    oosPositiveFoldRatio,
    meanOosReturnPct,
    medianOosReturnPct,
    combinedOosDates,
    combinedOosReturns,
  };
}

/**
 * 조합 생성기 C(n, k) (CPCV 진단 분할용).
 */
function combinations(n: number, k: number): number[][] {
  const out: number[][] = [];
  const current: number[] = [];
  const dfs = (start: number) => {
    if (current.length === k) {
      out.push([...current]);
      return;
    }
    for (let i = start; i <= n - (k - current.length); i++) {
      current.push(i);
      dfs(i + 1);
      current.pop();
    }
  };
  dfs(0);
  return out;
}

/**
 * CPCV(Combinatorial Purged Cross-Validation) 진단 전용 분할 평가 함수.
 * - 나머지 날짜 유실 없이 전체 [0, n)을 nGroups개 균등 구간으로 분할한다.
 * - 각 경로에서 연속 테스트 스팬의 좌측 인접 학습 경계에 purgeBars, 우측 인접 학습 경계에 embargoBars 마스크를
 *   요청 길이 그대로 정확 적용하며, 경계 용량 부족 시 축소 대신 INSUFFICIENT_DATA로 거부한다.
 * - 반환 객체에 kind: 'diagnostic_cpcv'와 오해 없는 명칭 negativeOosPathRatio를 기록한다.
 */
export function runCpcvDiagnostic(
  dailyReturns: readonly number[],
  options: { nGroups?: number; kTestGroups?: number; purgeBars?: number; embargoBars?: number } = {},
): CpcvDiagnosticReport {
  if (dailyReturns.some((r) => !Number.isFinite(r))) {
    throw new Error('CPCV 입력 오류: dailyReturns에 비유한(NaN/Infinity) 값이 포함되어 있습니다.');
  }
  const nGroups = options.nGroups ?? 6;
  const kTestGroups = options.kTestGroups ?? 2;
  const purgeBars = options.purgeBars ?? 5;
  const embargoBars = options.embargoBars ?? 5;

  if (!Number.isInteger(nGroups) || nGroups < 4 || nGroups > 10) {
    throw new Error(`CPCV 입력 오류: nGroups는 4~10 정수여야 합니다(${String(nGroups)}).`);
  }
  if (!Number.isInteger(kTestGroups) || kTestGroups < 1 || kTestGroups > nGroups - 2) {
    throw new Error(`CPCV 입력 오류: kTestGroups는 1..${nGroups - 2} 정수여야 합니다(${String(kTestGroups)}).`);
  }
  if (!Number.isInteger(purgeBars) || purgeBars < 0) {
    throw new Error(`CPCV 입력 오류: purgeBars는 0 이상의 정수여야 합니다(${String(purgeBars)}).`);
  }
  if (!Number.isInteger(embargoBars) || embargoBars < 0) {
    throw new Error(`CPCV 입력 오류: embargoBars는 0 이상의 정수여야 합니다(${String(embargoBars)}).`);
  }

  const n = dailyReturns.length;
  // 나머지 날짜 유실 0: floor(g * n / nGroups) .. floor((g + 1) * n / nGroups) 균등 분할
  const groupBounds: { start: number; end: number }[] = [];
  for (let g = 0; g < nGroups; g++) {
    const start = Math.floor((g * n) / nGroups);
    const end = Math.floor(((g + 1) * n) / nGroups);
    groupBounds.push({ start, end });
  }

  const minGroupSize = groupBounds.reduce((min, b) => Math.min(min, b.end - b.start), Number.POSITIVE_INFINITY);
  // 인접 양측 테스트 블록 사이에 끼인 학습 블록도 purgeBars + embargoBars를 축소 없이 수용하고 최소 1봉 이상 남도록 강제
  const minRequiredGroupSize = Math.max(3, purgeBars + embargoBars + 1);
  if (n < nGroups * minRequiredGroupSize || minGroupSize < minRequiredGroupSize) {
    return {
      kind: 'diagnostic_cpcv',
      status: 'INSUFFICIENT_DATA',
      nGroups,
      kTestGroups,
      totalPaths: 0,
      purgeBars,
      embargoBars,
      totalSamples: n,
      groupBounds,
      meanOosSharpe: 0,
      meanTrainSharpe: 0,
      negativeOosPathRatio: 1,
      pathSharpes: [],
      pathDetails: [],
    };
  }

  const combos = combinations(nGroups, kTestGroups);
  const pathSharpes: number[] = [];
  const trainSharpes: number[] = [];
  const pathDetails: CpcvPathDetail[] = [];

  for (const testGroups of combos) {
    const isTest = new Uint8Array(n);
    for (const g of testGroups) {
      const { start, end } = groupBounds[g];
      for (let i = start; i < end; i++) isTest[i] = 1;
    }

    // 연속된 테스트 그룹을 병합해 실제 테스트-학습 경계 스팬만 추출
    const spans: { start: number; end: number }[] = [];
    for (const g of testGroups) {
      const b = groupBounds[g];
      if (spans.length > 0 && spans[spans.length - 1].end === b.start) {
        spans[spans.length - 1].end = b.end;
      } else {
        spans.push({ start: b.start, end: b.end });
      }
    }

    const isPurged = new Uint8Array(n);
    const isEmbargoed = new Uint8Array(n);
    let boundaryValid = true;

    for (const span of spans) {
      // 좌측 인접 학습 경계: [span.start - purgeBars, span.start) 정확히 purgeBars개 제거
      if (span.start > 0 && purgeBars > 0) {
        if (span.start - purgeBars < 0) {
          boundaryValid = false;
          break;
        }
        for (let i = span.start - purgeBars; i < span.start; i++) {
          if (isTest[i] === 1 || isEmbargoed[i] === 1) {
            boundaryValid = false;
            break;
          }
          isPurged[i] = 1;
        }
      }
      if (!boundaryValid) break;

      // 우측 인접 학습 경계: [span.end, span.end + embargoBars) 정확히 embargoBars개 제거
      if (span.end < n && embargoBars > 0) {
        if (span.end + embargoBars > n) {
          boundaryValid = false;
          break;
        }
        for (let i = span.end; i < span.end + embargoBars; i++) {
          if (isTest[i] === 1 || isPurged[i] === 1) {
            boundaryValid = false;
            break;
          }
          isEmbargoed[i] = 1;
        }
      }
      if (!boundaryValid) break;
    }

    if (!boundaryValid) {
      return {
        kind: 'diagnostic_cpcv',
        status: 'INSUFFICIENT_DATA',
        nGroups,
        kTestGroups,
        totalPaths: 0,
        purgeBars,
        embargoBars,
        totalSamples: n,
        groupBounds,
        meanOosSharpe: 0,
        meanTrainSharpe: 0,
        negativeOosPathRatio: 1,
        pathSharpes: [],
        pathDetails: [],
      };
    }

    const oosSlice: number[] = [];
    const trainSlice: number[] = [];
    let purgedCount = 0;
    let embargoedCount = 0;
    for (let i = 0; i < n; i++) {
      if (isTest[i] === 1) {
        oosSlice.push(dailyReturns[i]);
      } else if (isPurged[i] === 1) {
        purgedCount += 1;
      } else if (isEmbargoed[i] === 1) {
        embargoedCount += 1;
      } else {
        trainSlice.push(dailyReturns[i]);
      }
    }

    if (oosSlice.length < 3 || trainSlice.length < 3) {
      return {
        kind: 'diagnostic_cpcv',
        status: 'INSUFFICIENT_DATA',
        nGroups,
        kTestGroups,
        totalPaths: 0,
        purgeBars,
        embargoBars,
        totalSamples: n,
        groupBounds,
        meanOosSharpe: 0,
        meanTrainSharpe: 0,
        negativeOosPathRatio: 1,
        pathSharpes: [],
        pathDetails: [],
      };
    }

    const oosDsr = computeDeflatedSharpeRatio({ dailyReturns: oosSlice, numTrials: 1 });
    const trainDsr = computeDeflatedSharpeRatio({ dailyReturns: trainSlice, numTrials: 1 });
    pathSharpes.push(oosDsr.annualizedSharpe);
    trainSharpes.push(trainDsr.annualizedSharpe);
    pathDetails.push({
      testGroups: [...testGroups],
      trainCount: trainSlice.length,
      oosCount: oosSlice.length,
      purgedCount,
      embargoedCount,
      trainSharpe: trainDsr.annualizedSharpe,
      oosSharpe: oosDsr.annualizedSharpe,
    });
  }

  const meanOosSharpe =
    pathSharpes.length > 0 ? pathSharpes.reduce((s, v) => s + v, 0) / pathSharpes.length : 0;
  const meanTrainSharpe =
    trainSharpes.length > 0 ? trainSharpes.reduce((s, v) => s + v, 0) / trainSharpes.length : 0;
  const negativeCount = pathSharpes.filter((s) => s <= 0).length;
  const negativeOosPathRatio = pathSharpes.length > 0 ? negativeCount / pathSharpes.length : 1;

  return {
    kind: 'diagnostic_cpcv',
    status: 'ok',
    nGroups,
    kTestGroups,
    totalPaths: pathSharpes.length,
    purgeBars,
    embargoBars,
    totalSamples: n,
    groupBounds,
    meanOosSharpe,
    meanTrainSharpe,
    negativeOosPathRatio,
    pathSharpes,
    pathDetails,
  };
}

/** PromotionGuard 활동성 하향 불가 기본 하한 상수. */
export const DEFAULT_PROMO_MIN_ROUND_TRIPS = 10;
export const DEFAULT_PROMO_MIN_TRADE_DAYS = 10;
export const DEFAULT_PROMO_MIN_EXPOSURE = 0.05;

/** 평가 구간 체결 원장 재생 검증 결과. */
interface PromotionEvalLedgerReplayResult {
  valid: boolean;
  totalTradeCount: number;
  distinctTradeDays: number;
  recomputedRoundTrips: number;
}

/**
 * PromotionGuard용 평가 구간 체결 원장(evalTrades)을 initialPositions에서 시작해 순서대로 재생한다.
 * - 각 체결의 date/code/side/qty(양의 안전 정수) 및 선택적 bar(비음수 안전 정수) 유효성과
 *   원장 전체의 date·bar 비감소 순서를 검증한다.
 * - initialPositions가 제공되면 평범한 레코드 객체이며 모든 보유 수량이 비음수 안전 정수인지 검증한다.
 * - metrics.ts의 countIndependentRoundTrips와 동일한 규칙으로, 평가창 내에서 보유 수량이
 *   0 → >0 → 0으로 완전 진입·청산된 에피소드만 1회 독립 왕복으로 재계산한다.
 * - initialPositions[code] > 0으로 평가창 시작 시 이미 보유 중이던 포지션의 잔량 청산은
 *   신규 독립 왕복으로 세지 않으며, 재생 중 매도 수량이 현재 보유 수량을 초과(음수 보유)하면 즉시 무효 처리한다.
 */
function replayPromotionEvalLedger(
  evalTrades: readonly ExecutionTradeRef[] | undefined,
  initialPositions: Readonly<Record<string, number>> | undefined,
): PromotionEvalLedgerReplayResult {
  const invalid: PromotionEvalLedgerReplayResult = {
    valid: false,
    totalTradeCount: 0,
    distinctTradeDays: 0,
    recomputedRoundTrips: 0,
  };

  const positions = new Map<string, { holdingQty: number; openedInEval: boolean }>();
  if (initialPositions !== undefined) {
    if (
      initialPositions === null ||
      typeof initialPositions !== 'object' ||
      Array.isArray(initialPositions)
    ) {
      return invalid;
    }
    const proto = Object.getPrototypeOf(initialPositions);
    if (proto !== Object.prototype && proto !== null) {
      return invalid;
    }
    for (const [code, qty] of Object.entries(initialPositions)) {
      if (
        typeof code !== 'string' ||
        code.length === 0 ||
        code !== code.trim() ||
        typeof qty !== 'number' ||
        !Number.isSafeInteger(qty) ||
        qty < 0
      ) {
        return invalid;
      }
      positions.set(code, { holdingQty: qty, openedInEval: false });
    }
  }

  if (!Array.isArray(evalTrades) || evalTrades.length === 0) {
    return invalid;
  }

  const distinctDates = new Set<string>();
  let prevDate: string | null = null;
  let prevBar: number | null = null;
  let recomputedRoundTrips = 0;

  for (const tr of evalTrades) {
    if (
      !tr ||
      typeof tr !== 'object' ||
      typeof tr.date !== 'string' ||
      tr.date.length === 0 ||
      tr.date !== tr.date.trim() ||
      typeof tr.code !== 'string' ||
      tr.code.length === 0 ||
      tr.code !== tr.code.trim() ||
      (tr.side !== 'buy' && tr.side !== 'sell') ||
      typeof tr.qty !== 'number' ||
      !Number.isSafeInteger(tr.qty) ||
      tr.qty <= 0
    ) {
      return invalid;
    }

    if (prevDate !== null && tr.date < prevDate) {
      return invalid;
    }
    prevDate = tr.date;

    if (tr.bar !== undefined) {
      if (typeof tr.bar !== 'number' || !Number.isSafeInteger(tr.bar) || tr.bar < 0) {
        return invalid;
      }
      if (prevBar !== null && tr.bar < prevBar) {
        return invalid;
      }
      prevBar = tr.bar;
    }

    distinctDates.add(tr.date);

    let state = positions.get(tr.code);
    if (!state) {
      state = { holdingQty: 0, openedInEval: false };
      positions.set(tr.code, state);
    }

    if (tr.side === 'buy') {
      const prevQty = state.holdingQty;
      const nextQty = prevQty + tr.qty;
      if (!Number.isSafeInteger(nextQty)) {
        return invalid;
      }
      if (prevQty === 0 && nextQty > 0) {
        state.openedInEval = true;
      }
      state.holdingQty = nextQty;
    } else {
      // 보유 수량 초과 매도(음수 보유) 원장은 즉시 거부
      if (tr.qty > state.holdingQty) {
        return invalid;
      }
      const nextQty = state.holdingQty - tr.qty;
      state.holdingQty = nextQty;
      if (nextQty === 0) {
        if (state.openedInEval) {
          recomputedRoundTrips += 1;
        }
        state.openedInEval = false;
      }
    }
  }

  return {
    valid: true,
    totalTradeCount: evalTrades.length,
    distinctTradeDays: distinctDates.size,
    recomputedRoundTrips,
  };
}

/**
 * 단일 승격 가드(PromotionGuard) — 완전 Fail-Closed:
 * - tradingDays < 252 시 INSUFFICIENT_DATA를 최우선 primaryReason으로 배치한다.
 * - trainDays/holdoutDays/tradingDays 정수·비음수·합계 정합성(INVALID_SPLIT_COUNTS)을 강제한다.
 * - nBudget/nCumulative 정수·순서 정합성(nBudget >= 1 && nCumulative >= nBudget, INVALID_TRIAL_COUNTS)을 강제한다.
 * - 비율/확률(dsrCumulative, dsrBudget, oosPositiveFoldRatio, timeWeightedExposure)은 [0, 1] 유한 실수,
 *   카운트(independentRoundTrips, distinctTradeDays)는 유한 음이 아닌 정수로 강제한다(INVALID_METRIC_RANGE).
 * - 활동 하한(minRoundTrips, minTradeDays, minExposure)은 NaN/비유한/음수 시 INVALID_THRESHOLD 거부,
 *   기본 하한 미만 하향 시도는 Math.max로 차단(상향만 허용)한다.
 * - datasetKind는 정확히 'observed_daily_adjusted'만 허용하며 알 수 없는 문자열 포함 전부 거부한다.
 * - evalTrades 원장(qty·initialPositions·date/bar 비감소 순서·비음수 보유)을 순서대로 재생하여
 *   countIndependentRoundTrips와 동일한 0 → >0 → 0 독립 왕복 횟수를 직접 재계산·대조하고,
 *   rawExecutionEvidence를 friction.ts(최소 표본·evalTrades 실대조·KRX 호가·±30% 가격제한·매도세·조정계수)로
 *   실제 검증해 분할체결 부풀리기·단순 boolean·1건 자기신고 위조 우회를 모두 차단한다.
 * - riskHalted !== false(true, undefined, null)를 모두 HALTED_BLOCKED로 거부한다.
 */
export function evaluatePromotionGuard(input: PromotionGuardInput): PromotionVerdict {
  const reasons: PromotionRejectionCode[] = [];
  const pushReason = (code: PromotionRejectionCode) => {
    if (!reasons.includes(code)) reasons.push(code);
  };

  // 1. 최우선 거래일 충분성 및 분할 일수 정합성 검증(tradingDays < 252 => primaryReason: INSUFFICIENT_DATA)
  const tradingDaysValid = Number.isInteger(input.tradingDays) && input.tradingDays >= 0;
  const trainDaysValid = Number.isInteger(input.trainDays) && input.trainDays >= 0;
  const holdoutDaysValid = Number.isInteger(input.holdoutDays) && input.holdoutDays >= 0;
  const splitCountsValid =
    tradingDaysValid &&
    trainDaysValid &&
    holdoutDaysValid &&
    input.trainDays + input.holdoutDays <= input.tradingDays;

  if (!Number.isFinite(input.tradingDays) || input.tradingDays < 252) {
    pushReason('INSUFFICIENT_DATA');
  }
  if (!splitCountsValid) {
    pushReason('INVALID_SPLIT_COUNTS');
  }

  // 2. 데이터셋 등급 엄격 화이트리스트 판정('observed_daily_adjusted'만 허용)
  if (input.datasetKind !== 'observed_daily_adjusted') {
    if (input.datasetKind === 'synthetic_regime_benchmark') {
      pushReason('SYNTHETIC_NOT_PROMOTABLE');
    } else if (input.datasetKind === 'observed_daily_raw') {
      pushReason('RAW_NOT_PROMOTABLE');
    } else if (input.datasetKind === 'demo_sine_fixture') {
      pushReason('DEMO_FIXTURE_NOT_PROMOTABLE');
    } else {
      pushReason('UNSUPPORTED_DATASET_KIND');
    }
  }

  // 3. 승격 최소 표본(>= 756, train >= 630, holdout >= 126)
  if (
    splitCountsValid &&
    input.tradingDays >= 252 &&
    (input.tradingDays < 756 || input.trainDays < 630 || input.holdoutDays < 126)
  ) {
    pushReason('INSUFFICIENT_FOR_PROMOTION');
  }

  // 4. 시행 횟수(nBudget, nCumulative) 정수 및 순서 정합성(1 <= nBudget <= nCumulative)
  const trialCountsValid =
    typeof input.nBudget === 'number' &&
    Number.isInteger(input.nBudget) &&
    input.nBudget >= 1 &&
    typeof input.nCumulative === 'number' &&
    Number.isInteger(input.nCumulative) &&
    input.nCumulative >= input.nBudget;
  if (!trialCountsValid) {
    pushReason('INVALID_TRIAL_COUNTS');
  }

  // 5. 비율/확률 [0, 1] 범위 및 활동 카운트 음이 아닌 정수 범위 검증
  const isUnitRatio = (v: unknown): v is number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
  const isNonNegInt = (v: unknown): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0;

  const dsrCumInRange = isUnitRatio(input.dsrCumulative);
  const dsrBudgetInRange = isUnitRatio(input.dsrBudget);
  const oosRatioInRange = isUnitRatio(input.oosPositiveFoldRatio);
  const exposureInRange = isUnitRatio(input.timeWeightedExposure);
  const roundTripsValid = isNonNegInt(input.independentRoundTrips);
  const tradeDaysValid = isNonNegInt(input.distinctTradeDays);

  if (
    !dsrCumInRange ||
    !dsrBudgetInRange ||
    !oosRatioInRange ||
    !exposureInRange ||
    !roundTripsValid ||
    !tradeDaysValid
  ) {
    pushReason('INVALID_METRIC_RANGE');
  }

  // 6. 활동 하한 검증: NaN/비유한/음수 즉시 INVALID_THRESHOLD, 기본 하한 미만 하향은 Math.max로 차단(상향만 허용)
  const resolveIntFloor = (raw: number | undefined, defaultFloor: number): number => {
    if (raw === undefined) return defaultFloor;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
      pushReason('INVALID_THRESHOLD');
      return defaultFloor;
    }
    return Math.max(defaultFloor, raw);
  };
  const resolveRatioFloor = (raw: number | undefined, defaultFloor: number): number => {
    if (raw === undefined) return defaultFloor;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) {
      pushReason('INVALID_THRESHOLD');
      return defaultFloor;
    }
    return Math.max(defaultFloor, raw);
  };

  const minRoundTrips = resolveIntFloor(input.minRoundTrips, DEFAULT_PROMO_MIN_ROUND_TRIPS);
  const minTradeDays = resolveIntFloor(input.minTradeDays, DEFAULT_PROMO_MIN_TRADE_DAYS);
  const minExposure = resolveRatioFloor(input.minExposure, DEFAULT_PROMO_MIN_EXPOSURE);

  // 7. 2단계 검증 계약(Stage 1: backtest_data_integrity, Stage 2: forward_execution_verification)
  //    - Stage 1은 evalTrades 원장 순서 재생 + rawExecutionEvidence 실검증 + shadowLedgerVerified +
  //      (제공 시) backtestDataIntegrity 전 항목의 논리곱(AND)으로 완전 Fail-Closed 판정한다.
  //    - Stage 2는 alpha-forward-paper 또는 KIS VTS broker_executions >= 10건 실체결 대조 결과를
  //      Fail-Closed로 검증해 Plane P 실무장 자격(armingEligible)과 권장 단계('candidate' vs 'paper_probation')를 분리한다.
  const rawExecutionVerification = verifyRawExecutionEvidence(input.rawExecutionEvidence, {
    evalTradeCount: input.evalTradeCount,
    evalTrades: input.evalTrades,
  });

  const ledgerReplay = replayPromotionEvalLedger(input.evalTrades, input.initialPositions);
  const evalTradesUsable = ledgerReplay.valid;
  const evalTotalTradeCount = ledgerReplay.totalTradeCount;
  const evalDistinctTradeDays = ledgerReplay.distinctTradeDays;
  const recomputedRoundTrips = ledgerReplay.recomputedRoundTrips;
  const minMatchedSamples = Math.min(MIN_RAW_EXECUTION_SAMPLES, evalTotalTradeCount);

  const stage1Failures: string[] = [];
  if (!evalTradesUsable) {
    stage1Failures.push('평가 체결 원장(evalTrades) 순서 재생 검증에 실패했습니다.');
  }
  if (!rawExecutionVerification.passed) {
    stage1Failures.push(...rawExecutionVerification.failures);
  }
  if (
    rawExecutionVerification.matchedEvalTradeCount < minMatchedSamples ||
    rawExecutionVerification.matchedEvalTradeCount < 1
  ) {
    stage1Failures.push(
      `실행일 원가격 대조 일치 표본 수(${rawExecutionVerification.matchedEvalTradeCount})가 최소 요구치(${Math.max(1, minMatchedSamples)}) 미만입니다.`,
    );
  }
  if (input.rawExecutionCheckPassed === false) {
    stage1Failures.push('rawExecutionCheckPassed가 명시적으로 false로 지정되었습니다.');
  }
  if (input.shadowLedgerVerified === false) {
    stage1Failures.push('독립 Shadow 원장 불변식(shadowLedgerVerified) 검증에 실패했습니다.');
  }

  let evalLedgerConsistent = true;
  if (evalTradesUsable) {
    if (input.evalTradeCount !== undefined && input.evalTradeCount !== evalTotalTradeCount) {
      evalLedgerConsistent = false;
      stage1Failures.push(
        `evalTradeCount(${input.evalTradeCount})가 evalTrades 길이(${evalTotalTradeCount})와 일치하지 않습니다.`,
      );
    }
    if (roundTripsValid && recomputedRoundTrips !== input.independentRoundTrips) {
      evalLedgerConsistent = false;
      stage1Failures.push(
        `독립 왕복 횟수 재계산(${recomputedRoundTrips})이 보고값(${input.independentRoundTrips})과 일치하지 않습니다.`,
      );
    }
    if (tradeDaysValid && evalDistinctTradeDays < input.distinctTradeDays) {
      evalLedgerConsistent = false;
      stage1Failures.push(
        `원장 거래일 수(${evalDistinctTradeDays})가 보고 거래일 수(${input.distinctTradeDays}) 미만입니다.`,
      );
    }
  }

  const providedStage1 = input.backtestDataIntegrity;
  let providedStage1Ok = true;
  if (providedStage1 !== undefined) {
    const pDualOk = providedStage1.dualPriceIntegrityPassed === true;
    const pCaOk = providedStage1.corporateActionVerified === true;
    const pFrictionOk = providedStage1.frictionAndShadowLedgerVerified === true;
    const pPassedOk = providedStage1.passed === true;
    const pMatchedOk =
      Number.isInteger(providedStage1.matchedEvalTradeCount) &&
      providedStage1.matchedEvalTradeCount >= minMatchedSamples &&
      providedStage1.matchedEvalTradeCount >= 1;
    const pNoFailures = Array.isArray(providedStage1.failures) && providedStage1.failures.length === 0;
    if (!pPassedOk || !pDualOk || !pCaOk || !pFrictionOk || !pMatchedOk || !pNoFailures) {
      providedStage1Ok = false;
      if (Array.isArray(providedStage1.failures) && providedStage1.failures.length > 0) {
        stage1Failures.push(...providedStage1.failures);
      } else {
        stage1Failures.push('1단계 백테스트 데이터 무결성(backtestDataIntegrity) 요건을 충족하지 못했습니다.');
      }
    }
  }

  const stage1Passed =
    evalTradesUsable &&
    evalLedgerConsistent &&
    rawExecutionVerification.passed &&
    rawExecutionVerification.matchedEvalTradeCount >= minMatchedSamples &&
    rawExecutionVerification.matchedEvalTradeCount >= 1 &&
    input.rawExecutionCheckPassed !== false &&
    input.shadowLedgerVerified !== false &&
    providedStage1Ok;

  const uniqueStage1Failures = Array.from(new Set(stage1Failures));
  const backtestDataIntegrity: BacktestDataIntegrityVerification = {
    passed: stage1Passed,
    dualPriceIntegrityPassed:
      providedStage1 !== undefined
        ? providedStage1.dualPriceIntegrityPassed === true && rawExecutionVerification.passed
        : rawExecutionVerification.passed,
    corporateActionVerified:
      providedStage1 !== undefined
        ? providedStage1.corporateActionVerified === true && rawExecutionVerification.passed
        : rawExecutionVerification.passed,
    frictionAndShadowLedgerVerified:
      input.shadowLedgerVerified !== false &&
      evalTradesUsable &&
      evalLedgerConsistent &&
      rawExecutionVerification.passed &&
      (providedStage1 === undefined || providedStage1.frictionAndShadowLedgerVerified === true),
    checkedSamples:
      providedStage1 !== undefined && Number.isInteger(providedStage1.checkedSamples)
        ? Math.min(providedStage1.checkedSamples, rawExecutionVerification.checkedSamples)
        : rawExecutionVerification.checkedSamples,
    requiredSamples: rawExecutionVerification.requiredSamples,
    matchedEvalTradeCount:
      providedStage1 !== undefined && Number.isInteger(providedStage1.matchedEvalTradeCount)
        ? Math.min(providedStage1.matchedEvalTradeCount, rawExecutionVerification.matchedEvalTradeCount)
        : rawExecutionVerification.matchedEvalTradeCount,
    failures: stage1Passed ? [] : uniqueStage1Failures,
  };

  if (!backtestDataIntegrity.passed) {
    pushReason('MISSING_RAW_EXECUTION_BASIS');
  }

  // Stage 2(forward_execution_verification) 엄격 Fail-Closed 판정
  let forwardExecutionVerification: ForwardExecutionVerification;
  if (input.forwardExecutionVerification !== undefined) {
    const fwd = input.forwardExecutionVerification;
    const reqExec =
      typeof fwd.requiredExecutions === 'number' &&
      Number.isInteger(fwd.requiredExecutions) &&
      fwd.requiredExecutions >= MIN_FORWARD_EXECUTION_SAMPLES
        ? fwd.requiredExecutions
        : MIN_FORWARD_EXECUTION_SAMPLES;
    const verifiedExec =
      typeof fwd.verifiedExecutions === 'number' &&
      Number.isInteger(fwd.verifiedExecutions) &&
      fwd.verifiedExecutions >= 0
        ? fwd.verifiedExecutions
        : 0;
    const brokerMatchedCount =
      typeof fwd.brokerMatchedCount === 'number' &&
      Number.isInteger(fwd.brokerMatchedCount) &&
      fwd.brokerMatchedCount >= 0
        ? fwd.brokerMatchedCount
        : 0;
    const forwardPaperSettlementCount =
      typeof fwd.forwardPaperSettlementCount === 'number' &&
      Number.isInteger(fwd.forwardPaperSettlementCount) &&
      fwd.forwardPaperSettlementCount >= 0
        ? fwd.forwardPaperSettlementCount
        : 0;
    const forwardPaperChainValid = fwd.forwardPaperChainValid === true;
    const fwdFailures = Array.isArray(fwd.failures)
      ? fwd.failures.filter((f): f is string => typeof f === 'string' && f.length > 0)
      : [];

    const sourceValid =
      (fwd.source === 'alpha_forward_paper' &&
        forwardPaperChainValid &&
        forwardPaperSettlementCount >= reqExec) ||
      (fwd.source === 'kis_vts_broker_executions' && brokerMatchedCount >= reqExec);

    const stage2Passed =
      fwd.passed === true &&
      sourceValid &&
      verifiedExec >= reqExec &&
      fwdFailures.length === 0;

    forwardExecutionVerification = {
      passed: stage2Passed,
      source: stage2Passed ? fwd.source : fwd.source === 'alpha_forward_paper' || fwd.source === 'kis_vts_broker_executions' ? fwd.source : 'none',
      verifiedExecutions: verifiedExec,
      requiredExecutions: reqExec,
      brokerMatchedCount,
      forwardPaperSettlementCount,
      forwardPaperChainValid,
      failures: stage2Passed
        ? []
        : fwdFailures.length > 0
          ? fwdFailures
          : [
              `Plane P 실무장 전 2단계 전진 실체결 대조(alpha-forward-paper 또는 KIS VTS broker_executions >= ${reqExec}건)가 필요합니다(현재 ${verifiedExec}건).`,
            ],
    };
  } else {
    // Fail-Closed 기본 판정: 명시적 Stage 2(forwardExecutionVerification) 근거가 제공되지 않으면
    // 실무장 자격(armingEligible)과 paper_probation 승격을 절대 허용하지 않는다.
    forwardExecutionVerification = {
      passed: false,
      source: 'none',
      verifiedExecutions: 0,
      requiredExecutions: MIN_FORWARD_EXECUTION_SAMPLES,
      brokerMatchedCount: 0,
      forwardPaperSettlementCount: 0,
      forwardPaperChainValid: false,
      failures: [
        `Plane P 실무장 전 2단계 전진 실체결 대조(forwardExecutionVerification: alpha-forward-paper 또는 KIS VTS broker_executions >= ${MIN_FORWARD_EXECUTION_SAMPLES}건)가 명시적으로 검증되지 않았습니다.`,
      ],
    };
  }

  // 8. 긴급정지(riskHalted !== false 모두 거부) 및 C군 Hard Gate
  if (input.riskHalted !== false) {
    pushReason('HALTED_BLOCKED');
  }
  if (input.hardGatesPassed !== true) {
    pushReason('HARD_GATES_FAILED');
  }

  // 9. 누적 시행 횟수 기반 DSR 및 OOS 폴드 안정성 검증
  if (!dsrCumInRange || input.dsrCumulative < 0.95) {
    pushReason('LOW_DSR_CUMULATIVE');
  }
  if (!oosRatioInRange || input.oosPositiveFoldRatio < 0.6) {
    pushReason('LOW_OOS_POSITIVE_FOLD_RATIO');
  }

  // 10. 최소 활동성(자기신고 및 evalTrades 원장 재생 실측치 동시 충족) 및 비용×2 스트레스 검증
  if (
    !roundTripsValid ||
    input.independentRoundTrips < minRoundTrips ||
    (evalTradesUsable && recomputedRoundTrips < minRoundTrips)
  ) {
    pushReason('MIN_ROUND_TRIPS');
  }
  if (
    !tradeDaysValid ||
    input.distinctTradeDays < minTradeDays ||
    (evalTradesUsable && evalDistinctTradeDays < minTradeDays)
  ) {
    pushReason('MIN_TRADE_DAYS');
  }
  if (!exposureInRange || input.timeWeightedExposure < minExposure) {
    pushReason('MIN_EXPOSURE');
  }
  if (!Number.isFinite(input.stress2xExpectedReturnPct) || input.stress2xExpectedReturnPct <= 0) {
    pushReason('FAILED_2X_COST_STRESS');
  }

  const eligible = reasons.length === 0;
  const armingEligible =
    eligible && backtestDataIntegrity.passed && forwardExecutionVerification.passed;
  const stage2RequiredForArming = eligible && !forwardExecutionVerification.passed;
  // 실거래 영구 잠금: 최상한은 'paper_probation'이며 Stage 2 미충족 적격 후보는 'candidate'로 분리 등록한다.
  const recommendedStage: PromotionStage = !eligible
    ? 'research'
    : armingEligible
      ? 'paper_probation'
      : 'candidate';

  const safeNBudget =
    typeof input.nBudget === 'number' && Number.isInteger(input.nBudget) && input.nBudget >= 1
      ? input.nBudget
      : 1;
  const safeNCum =
    typeof input.nCumulative === 'number' &&
    Number.isInteger(input.nCumulative) &&
    input.nCumulative >= safeNBudget
      ? input.nCumulative
      : safeNBudget;

  return {
    eligible,
    recommendedStage,
    armingEligible,
    stage2RequiredForArming,
    reasons,
    primaryReason: reasons[0] ?? null,
    nBudget: safeNBudget,
    nCumulative: safeNCum,
    dsrBudget: input.dsrBudget,
    dsrCumulative: input.dsrCumulative,
    rawExecutionVerification,
    backtestDataIntegrity,
    forwardExecutionVerification,
  };
}
