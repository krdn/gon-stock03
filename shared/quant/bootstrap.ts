/**
 * 결정론 PRNG, Politis-Romano 정상 블록 부트스트랩(Paired Multi-Asset),
 * 및 U(무제한) / H(수동 프리셋) / E(자율 진화) 3팔 Paired Ablation 비교 모듈.
 *
 * - 두 팔의 일별 수익률 시계열은 date 키 기준 공통 날짜 교집합으로 1:1 정렬해 Paired Bootstrap을 수행한다.
 * - 종목 배열 길이 불일치, 중복/비정렬 날짜, NaN/Infinity 표본은 즉시 명시적 Error를 던져 거부한다.
 * - 동일한 두 정책 비교 시 모든 부트스트랩 표본의 차이가 정확히 0(mean=0, ciLow=0, ciHigh=0)이 된다.
 */
import { createHash } from 'node:crypto';
import { computeGenomeId } from './genome.ts';
import {
  computeDeflatedSharpeRatio,
  computeDrawdownAndCvar,
  evaluateSimulation,
} from './metrics.ts';
import { genomeWarmup } from './signals.ts';
import { simulateStrategy } from './simulator.ts';
import type {
  AblationArmResult,
  AblationReport,
  BootstrapCi,
  FrictionConfig,
  PairedMetricDiffs,
  RiskPolicyGenome,
  StrategyGenomeV1,
  UniverseSeries,
} from './types.ts';

/**
 * 문자열 또는 숫자 시드로부터 SHA-256 + sfc32 기반 결정론 난수 생성기([0, 1))를 만든다.
 */
export function createSeededRng(seed: string | number): () => number {
  const digest = createHash('sha256').update(String(seed)).digest();
  let a = digest.readUInt32BE(0);
  let b = digest.readUInt32BE(4);
  let c = digest.readUInt32BE(8);
  let d = digest.readUInt32BE(12);

  const next = (): number => {
    a >>>= 0;
    b >>>= 0;
    c >>>= 0;
    d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return (t >>> 0) / 4_294_967_296;
  };

  // 초기 상태 워밍업
  for (let i = 0; i < 12; i++) next();
  return next;
}

/**
 * (code, date, scenario) 키 조합으로 재현 가능한 난수 스트림을 생성한다.
 */
export function createKeyedRng(
  baseSeed: string,
  code: string,
  date: string,
  scenario: string,
): () => number {
  return createSeededRng(`${baseSeed}::${code}::${date}::${scenario}`);
}

/**
 * Politis & Romano(1994) 정상 블록 부트스트랩(Stationary Block Bootstrap)의
 * 기하 분포 블록 길이 인덱스 시퀀스를 생성한다.
 */
export function stationaryBlockBootstrapIndices(
  length: number,
  avgBlockLength: number,
  rng: () => number,
): number[] {
  const n = Math.max(0, Math.floor(length));
  if (n === 0) return [];
  if (!Number.isFinite(avgBlockLength) || avgBlockLength < 1) {
    throw new Error(`부트스트랩 오류: avgBlockLength는 1 이상의 유한 숫자여야 합니다(${String(avgBlockLength)}).`);
  }
  const pRestart = 1 / avgBlockLength;
  const indices = new Array<number>(n);

  let current = Math.floor(rng() * n);
  for (let i = 0; i < n; i++) {
    indices[i] = current;
    if (rng() < pRestart) {
      current = Math.floor(rng() * n);
    } else {
      current = (current + 1) % n;
    }
  }
  return indices;
}

/**
 * 다종목 수익률 행렬에 대해 동일 날짜 인덱스를 동시 리샘플링하는 Paired Multi-Asset 부트스트랩 표본을 생성한다.
 * 종목 배열 길이가 다르거나 비유한(NaN/Infinity) 표본이 포함되면 즉시 명시적 Error를 던진다.
 */
export function pairedMultiAssetBootstrapSample(
  assetReturnsByCode: Readonly<Record<string, readonly number[]>>,
  avgBlockLength: number,
  rng: () => number,
): { indices: number[]; sampled: Record<string, number[]> } {
  const codes = Object.keys(assetReturnsByCode);
  if (codes.length === 0) return { indices: [], sampled: {} };
  const n = assetReturnsByCode[codes[0]].length;

  for (const code of codes) {
    const src = assetReturnsByCode[code];
    if (!Array.isArray(src) || src.length !== n) {
      throw new Error(
        `다종목 부트스트랩 입력 오류: 종목(${code}) 길이(${src?.length})가 기준 길이(${n})와 불일치합니다.`,
      );
    }
    for (let i = 0; i < src.length; i++) {
      if (!Number.isFinite(src[i])) {
        throw new Error(
          `다종목 부트스트랩 입력 오류: 종목(${code})[${i}]에 비유한(NaN/Infinity) 표본이 포함되어 있습니다.`,
        );
      }
    }
  }

  const indices = stationaryBlockBootstrapIndices(n, avgBlockLength, rng);
  const sampled: Record<string, number[]> = {};
  for (const code of codes) {
    const src = assetReturnsByCode[code];
    const dst = new Array<number>(indices.length);
    for (let i = 0; i < indices.length; i++) {
      dst[i] = src[indices[i]];
    }
    sampled[code] = dst;
  }
  return { indices, sampled };
}

/**
 * 두 일별 수익률 시계열을 date 키 기준 공통 날짜 교집합으로 1:1 정렬한다.
 * 길이 불일치, 중복/비오름차순 날짜, 비유한(NaN/Infinity) 표본, 빈 교집합은 즉시 Error를 던진다.
 */
export function alignDatedReturnSeries(
  datesA: readonly string[],
  returnsA: readonly number[],
  datesB: readonly string[],
  returnsB: readonly number[],
): { commonDates: string[]; alignedA: number[]; alignedB: number[] } {
  if (datesA.length !== returnsA.length) {
    throw new Error(
      `Paired 정렬 오류(A): 날짜 길이(${datesA.length})와 수익률 길이(${returnsA.length})가 불일치합니다.`,
    );
  }
  if (datesB.length !== returnsB.length) {
    throw new Error(
      `Paired 정렬 오류(B): 날짜 길이(${datesB.length})와 수익률 길이(${returnsB.length})가 불일치합니다.`,
    );
  }

  for (let i = 0; i < returnsA.length; i++) {
    if (typeof datesA[i] !== 'string' || datesA[i].length === 0) {
      throw new Error(`Paired 정렬 오류(A[${i}]): 유효한 날짜 문자열이 아닙니다.`);
    }
    if (i > 0 && !(datesA[i] > datesA[i - 1])) {
      throw new Error(
        `Paired 정렬 오류(A[${i}]): 날짜가 엄격 오름차순·유일하지 않습니다(${datesA[i - 1]} -> ${datesA[i]}).`,
      );
    }
    if (!Number.isFinite(returnsA[i])) {
      throw new Error(`Paired 정렬 오류(A[${i}], ${datesA[i]}): 비유한(NaN/Infinity) 수익률입니다.`);
    }
  }

  const mapB = new Map<string, number>();
  for (let i = 0; i < returnsB.length; i++) {
    if (typeof datesB[i] !== 'string' || datesB[i].length === 0) {
      throw new Error(`Paired 정렬 오류(B[${i}]): 유효한 날짜 문자열이 아닙니다.`);
    }
    if (i > 0 && !(datesB[i] > datesB[i - 1])) {
      throw new Error(
        `Paired 정렬 오류(B[${i}]): 날짜가 엄격 오름차순·유일하지 않습니다(${datesB[i - 1]} -> ${datesB[i]}).`,
      );
    }
    if (!Number.isFinite(returnsB[i])) {
      throw new Error(`Paired 정렬 오류(B[${i}], ${datesB[i]}): 비유한(NaN/Infinity) 수익률입니다.`);
    }
    mapB.set(datesB[i], returnsB[i]);
  }

  const commonDates: string[] = [];
  const alignedA: number[] = [];
  const alignedB: number[] = [];

  for (let i = 0; i < datesA.length; i++) {
    const d = datesA[i];
    const vb = mapB.get(d);
    if (vb !== undefined) {
      commonDates.push(d);
      alignedA.push(returnsA[i]);
      alignedB.push(vb);
    }
  }

  if (commonDates.length === 0) {
    throw new Error('Paired 정렬 오류: 두 시계열 간 공통 거래일 교집합이 비어 있습니다.');
  }

  return { commonDates, alignedA, alignedB };
}

function summarizeBootstrapDistribution(diffs: readonly number[]): BootstrapCi {
  const b = diffs.length;
  if (b === 0) {
    return { mean: 0, std: 0, ciLow: 0, ciHigh: 0, b: 0, pValueOneSided: 1 };
  }
  let sum = 0;
  let nonPositive = 0;
  for (let i = 0; i < b; i++) {
    sum += diffs[i];
    if (diffs[i] <= 0) nonPositive += 1;
  }
  const mean = sum / b;
  let varSum = 0;
  for (let i = 0; i < b; i++) {
    const d = diffs[i] - mean;
    varSum += d * d;
  }
  const std = b > 1 ? Math.sqrt(varSum / (b - 1)) : 0;

  const sorted = [...diffs].sort((a, bVal) => a - bVal);
  const loIdx = Math.max(0, Math.min(b - 1, Math.floor(0.025 * (b - 1))));
  const hiIdx = Math.max(0, Math.min(b - 1, Math.ceil(0.975 * (b - 1))));
  const cleanZero = (v: number) => (Object.is(v, -0) || Math.abs(v) < 1e-15 ? 0 : v);

  return {
    mean: cleanZero(mean),
    std: cleanZero(std),
    ciLow: cleanZero(sorted[loIdx]),
    ciHigh: cleanZero(sorted[hiIdx]),
    b,
    pValueOneSided: (nonPositive + 1) / (b + 1),
  };
}

/** Paired 부트스트랩 비교 옵션. */
export interface PairedBootstrapOptions {
  seed?: string;
  bootstrapB?: number;
  avgBlockLength?: number;
  numTrialsForDsr?: number;
  /** armA 수익률에 1:1 대응하는 날짜 키(지정 시 datesB와 공통 날짜 교집합으로 정렬). */
  datesA?: readonly string[];
  /** armB 수익률에 1:1 대응하는 날짜 키(지정 시 datesA와 공통 날짜 교집합으로 정렬). */
  datesB?: readonly string[];
}

/**
 * 두 정책의 일간 수익률(armA vs armB)에 대해 동일한 Politis-Romano 블록 인덱스로
 * Paired 부트스트랩을 수행하고 (A - B) 지표 차이의 평균 및 95% 신뢰구간을 산출한다.
 * - datesA/datesB가 주어지면 date 키 기준 공통 날짜 교집합으로 1:1 정렬한다.
 * - 날짜 미지정 시 길이가 다르면 조용히 자르지 않고 즉시 오류를 던진다.
 * - NaN/Infinity 표본이 있으면 즉시 오류를 던진다.
 */
export function comparePairedReturnSeries(
  returnsA: readonly number[],
  returnsB: readonly number[],
  options: PairedBootstrapOptions = {},
): PairedMetricDiffs {
  let seriesA: readonly number[];
  let seriesB: readonly number[];

  if (options.datesA !== undefined || options.datesB !== undefined) {
    if (options.datesA === undefined || options.datesB === undefined) {
      throw new Error('Paired 부트스트랩 오류: datesA와 datesB는 함께 제공해야 합니다.');
    }
    const aligned = alignDatedReturnSeries(options.datesA, returnsA, options.datesB, returnsB);
    seriesA = aligned.alignedA;
    seriesB = aligned.alignedB;
  } else {
    if (returnsA.length !== returnsB.length) {
      throw new Error(
        `Paired 부트스트랩 오류: 두 수익률 시계열 길이(${returnsA.length} vs ${returnsB.length})가 일치하지 않습니다(공통 날짜 교집합 정렬에는 datesA/datesB를 전달하세요).`,
      );
    }
    if (returnsA.length === 0) {
      throw new Error('Paired 부트스트랩 오류: 빈 수익률 시계열은 비교할 수 없습니다.');
    }
    for (let i = 0; i < returnsA.length; i++) {
      if (!Number.isFinite(returnsA[i]) || !Number.isFinite(returnsB[i])) {
        throw new Error(`Paired 부트스트랩 오류: 인덱스 ${i}에 비유한(NaN/Infinity) 표본이 포함되어 있습니다.`);
      }
    }
    seriesA = returnsA;
    seriesB = returnsB;
  }

  const n = seriesA.length;
  const b = Math.max(20, Math.floor(options.bootstrapB ?? 300));
  const avgBlockLength = options.avgBlockLength ?? Math.max(5, Math.round(Math.pow(Math.max(1, n), 1 / 3)));
  const numTrials = options.numTrialsForDsr ?? 1;
  if (!Number.isInteger(numTrials) || numTrials < 1) {
    throw new Error(`Paired 부트스트랩 오류: numTrialsForDsr는 1 이상의 정수여야 합니다(${String(numTrials)}).`);
  }
  const rng = createSeededRng(options.seed ?? 'paired-bootstrap-v1');

  const cvarDiffs = new Array<number>(b);
  const mddDiffs = new Array<number>(b);
  const cvarImpDiffs = new Array<number>(b);
  const mddImpDiffs = new Array<number>(b);
  const calmarDiffs = new Array<number>(b);
  const dsrDiffs = new Array<number>(b);
  const netRetDiffs = new Array<number>(b);

  const sampleA = new Array<number>(n);
  const sampleB = new Array<number>(n);

  for (let rep = 0; rep < b; rep++) {
    const idx = stationaryBlockBootstrapIndices(n, avgBlockLength, rng);
    for (let i = 0; i < n; i++) {
      sampleA[i] = seriesA[idx[i]];
      sampleB[i] = seriesB[idx[i]];
    }

    const stA = computeDrawdownAndCvar(sampleA);
    const stB = computeDrawdownAndCvar(sampleB);
    const dsrA = computeDeflatedSharpeRatio({ dailyReturns: sampleA, numTrials }).dsr;
    const dsrB = computeDeflatedSharpeRatio({ dailyReturns: sampleB, numTrials }).dsr;

    const dCvar = stA.cvar95 - stB.cvar95;
    const dMdd = stA.maxDrawdown - stB.maxDrawdown;
    cvarDiffs[rep] = dCvar;
    mddDiffs[rep] = dMdd;
    cvarImpDiffs[rep] = -dCvar;
    mddImpDiffs[rep] = -dMdd;
    calmarDiffs[rep] = stA.calmar - stB.calmar;
    dsrDiffs[rep] = dsrA - dsrB;
    netRetDiffs[rep] = stA.totalReturnPct - stB.totalReturnPct;
  }

  return {
    cvar95: summarizeBootstrapDistribution(cvarDiffs),
    mdd: summarizeBootstrapDistribution(mddDiffs),
    cvar95Improvement: summarizeBootstrapDistribution(cvarImpDiffs),
    mddImprovement: summarizeBootstrapDistribution(mddImpDiffs),
    calmar: summarizeBootstrapDistribution(calmarDiffs),
    dsr: summarizeBootstrapDistribution(dsrDiffs),
    netReturn: summarizeBootstrapDistribution(netRetDiffs),
  };
}

/** U/H/E 3팔 Paired Ablation 실행 입력. */
export interface PairedAblationInput {
  universe: UniverseSeries;
  baseGenome: StrategyGenomeV1;
  manualPresetRisk: RiskPolicyGenome;
  evolvedRisk: RiskPolicyGenome;
  initialCapital: number;
  friction?: Partial<FrictionConfig>;
  seed?: string;
  bootstrapB?: number;
  avgBlockLength?: number;
  nBudget?: number;
  nCumulative?: number;
  evalStartIndex?: number;
}

function buildArmGenome(base: StrategyGenomeV1, risk: RiskPolicyGenome): StrategyGenomeV1 {
  const draft = {
    ...base,
    parentId: base.id,
    risk: structuredClone(risk),
    parents: base.parents.includes(base.id) ? [...base.parents] : [...base.parents, base.id],
  };
  return { ...draft, id: computeGenomeId(draft) };
}

/**
 * 동일 신호·초기 장부·구간·비용·키 난수 스트림으로
 * U(무제한) / H(수동 프리셋) / E(자율 진화) 3팔을 실행하고
 * date 키 기준 공통 거래일 교집합 1:1 정렬로 E - U 및 E - H의 Paired Block Bootstrap 95% 신뢰구간을 산출한다.
 */
export function runPairedAblation(input: PairedAblationInput): AblationReport {
  const seed = input.seed ?? 'ablation-uhe-v1';
  const bootstrapB = Math.max(20, Math.floor(input.bootstrapB ?? 300));
  const nBudget = Math.max(1, Math.floor(input.nBudget ?? 1));
  const nCumulative = Math.max(nBudget, Math.floor(input.nCumulative ?? nBudget));

  const genomeU = buildArmGenome(input.baseGenome, { unconstrained: true, rules: [] });
  const genomeH = buildArmGenome(input.baseGenome, {
    unconstrained: false,
    rules: structuredClone(input.manualPresetRisk.rules),
  });
  const genomeE = buildArmGenome(input.baseGenome, structuredClone(input.evolvedRisk));

  // 세 팔 모두 동일한 평가 시작 인덱스를 공유하도록 워밍업 최대값 이상으로 정렬
  const commonEvalStart = Math.max(
    input.evalStartIndex ?? 0,
    genomeWarmup(genomeU),
    genomeWarmup(genomeH),
    genomeWarmup(genomeE),
  );

  const runArm = (arm: 'U' | 'H' | 'E', genome: StrategyGenomeV1): AblationArmResult => {
    const simulation = simulateStrategy(input.universe, genome, {
      initialCapital: input.initialCapital,
      friction: input.friction,
      evalStartIndex: commonEvalStart,
    });
    const evaluation = evaluateSimulation(simulation, {
      nBudget,
      nCumulative,
      ruleComplexityCount: genome.risk.unconstrained ? 0 : genome.risk.rules.length,
    });
    return {
      arm,
      genomeId: genome.id,
      ruleCount: genome.risk.unconstrained ? 0 : genome.risk.rules.length,
      unconstrained: genome.risk.unconstrained,
      simulation,
      evaluation,
    };
  };

  const armU = runArm('U', genomeU);
  const armH = runArm('H', genomeH);
  const armE = runArm('E', genomeE);

  const alignedEU = alignDatedReturnSeries(
    armE.simulation.evalDates,
    armE.simulation.dailyReturns,
    armU.simulation.evalDates,
    armU.simulation.dailyReturns,
  );
  const avgBlockLength =
    input.avgBlockLength ??
    Math.max(5, Math.round(Math.pow(Math.max(1, alignedEU.commonDates.length), 1 / 3)));

  // (code, date, scenario) 키 시드 파생
  const anchorCode = input.baseGenome.universe.codes[0] ?? 'PORTFOLIO';
  const anchorDate =
    alignedEU.commonDates[alignedEU.commonDates.length - 1] ??
    input.universe.dates[input.universe.dates.length - 1] ??
    '00000000';
  const seedEU = `${seed}::${anchorCode}::${anchorDate}::E_minus_U`;
  const seedEH = `${seed}::${anchorCode}::${anchorDate}::E_minus_H`;

  const eMinusU = comparePairedReturnSeries(
    armE.simulation.dailyReturns,
    armU.simulation.dailyReturns,
    {
      datesA: armE.simulation.evalDates,
      datesB: armU.simulation.evalDates,
      seed: seedEU,
      bootstrapB,
      avgBlockLength,
      numTrialsForDsr: nCumulative,
    },
  );
  const eMinusH = comparePairedReturnSeries(
    armE.simulation.dailyReturns,
    armH.simulation.dailyReturns,
    {
      datesA: armE.simulation.evalDates,
      datesB: armH.simulation.evalDates,
      seed: seedEH,
      bootstrapB,
      avgBlockLength,
      numTrialsForDsr: nCumulative,
    },
  );

  return {
    seed,
    bootstrapB,
    avgBlockLength,
    arms: { U: armU, H: armH, E: armE },
    eMinusU,
    eMinusH,
  };
}
