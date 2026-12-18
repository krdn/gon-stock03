/**
 * AI Alpha Engine v1 결정론적 순수 TypeScript 추론기 (외부 npm 0개).
 *
 * - `ml/alpha-factory/src/alpha_factory/export/_pure_infer.py`와 1:1 동일한 부동소수점 계산을 수행한다.
 * - `asOfDate <= artifact.trainedThroughDate` 시 즉시 `LookAheadViolationError`를 던진다(우회 플래그 없음).
 * - 기기 시계(`Date.now`, `new Date`) 호출 0건 · Node 24 네이티브 erasable TS 완전 호환.
 */
import {
  AI_ALPHA_SCHEMA_VERSION,
  ArtifactValidationError,
  DEFAULT_MAX_SYMBOLIC_DEPTH,
  LookAheadViolationError,
  assertIsoDate,
  type AiAlphaFeatureRow,
  type AiAlphaInferenceOutput,
  type AiAlphaModelArtifactV1,
  type GbdtBundleV1,
  type GmmDiagRegimeModelV1,
  type LinearModelV1,
  type LogisticMetaClassifierV1,
  type ObliviousDecisionTreeV1,
  type SelectedSymbolicAlphaV1,
  type StandardDecisionTreeV1,
  type SymbolicAstNode,
} from './types.ts';

const LOG_2PI = Math.log(2.0 * Math.PI);
const EPS = 1e-12;
const MIN_VARIANCE = 1e-300;

/** 추론 실행 옵션 (우회/인샘플 허용 플래그는 의도적으로 제공하지 않는다). */
export interface InferOptions {
  /** 사전 계산된 행별 심볼릭 알파 합성 스코어 (`_pure_infer.py` `symbolic_composite` 대응). */
  readonly symbolicComposite?: readonly (number | null | undefined)[];
  /** 심볼릭 AST 평가 최대 허용 깊이 (기본 `DEFAULT_MAX_SYMBOLIC_DEPTH = 16`). */
  readonly maxSymbolicDepth?: number;
}

/** 심볼릭 AST 패널 평가용 시계열 행렬 (`historyByFeature[name][t]`, t는 오름차순 거래일). */
export type SymbolicFeatureSeriesMap = Readonly<Record<string, readonly (number | null | undefined)[]>>;

function isMissing(value: number | null | undefined): value is null | undefined {
  return value === null || value === undefined || Number.isNaN(value);
}

function toCleanFinite(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return value;
}

function extractRowVector(
  row: AiAlphaFeatureRow,
  featureNames: readonly string[],
): (number | null)[] {
  if (Array.isArray(row)) {
    if (row.length !== featureNames.length) {
      throw new ArtifactValidationError(
        `배열 입력 행 길이(${row.length})가 featureNames 길이(${featureNames.length})와 불일치합니다.`,
      );
    }
    const out: (number | null)[] = new Array(row.length);
    for (let i = 0; i < row.length; i += 1) {
      const v = row[i];
      out[i] = v === null || v === undefined ? null : v;
    }
    return out;
  }
  const rec = row as Readonly<Record<string, number | null | undefined>>;
  const out: (number | null)[] = new Array(featureNames.length);
  for (let i = 0; i < featureNames.length; i += 1) {
    const name = featureNames[i];
    const v = Object.hasOwn(rec, name) ? rec[name] : null;
    out[i] = v === null || v === undefined ? null : v;
  }
  return out;
}

function evalStandardTree(tree: StandardDecisionTreeV1, row: readonly (number | null)[]): number {
  const {
    featureIdx,
    threshold,
    leftChild,
    rightChild,
    defaultLeft,
    missingType,
    leafValue,
  } = tree;
  const maxSteps = featureIdx.length;
  let node = 0;
  let steps = 0;

  while (true) {
    if (node < 0 || node >= maxSteps) {
      throw new ArtifactValidationError(`LightGBM 트리 노드 인덱스가 범위를 벗어났습니다: ${node}`);
    }
    if (steps > maxSteps) {
      throw new ArtifactValidationError('LightGBM 트리에 순환 참조가 감지되었습니다.');
    }
    steps += 1;

    const fIdx = featureIdx[node];
    if (fIdx < 0) {
      return leafValue[node];
    }
    const val = fIdx < row.length ? row[fIdx] : null;
    const mtype = missingType[node];
    const thresh = threshold[node];
    const missing = isMissing(val);

    let goLeft: boolean;
    if (mtype === 'None') {
      const v = missing ? 0.0 : val;
      goLeft = v <= thresh;
    } else if (mtype === 'Zero') {
      goLeft = missing || val === 0.0 ? defaultLeft[node] : val <= thresh;
    } else {
      // 'NaN' 기본 분기
      goLeft = missing ? defaultLeft[node] : val <= thresh;
    }

    node = goLeft ? leftChild[node] : rightChild[node];
  }
}

function evalObliviousTree(tree: ObliviousDecisionTreeV1, row: readonly (number | null)[]): number {
  const { splits, leafValues } = tree;
  let leafIdx = 0;
  for (let bitPos = 0; bitPos < splits.length; bitPos += 1) {
    const sp = splits[bitPos];
    const fIdx = sp.featureIdx;
    const val = fIdx < row.length ? row[fIdx] : null;
    let bit: number;
    if (isMissing(val)) {
      bit = sp.nanMode === 'Max' ? 1 : 0;
    } else {
      // CatBoost 내부 float32 비교(`Math.fround(x) > Math.fround(border)`) 1:1 재현
      bit = Math.fround(val) > Math.fround(sp.threshold) ? 1 : 0;
    }
    leafIdx |= bit << bitPos;
  }
  return leafValues[leafIdx];
}

function evalGbdtBundle(bundle: GbdtBundleV1, row: readonly (number | null)[]): number {
  let total = 0.0;
  for (let i = 0; i < bundle.trees.length; i += 1) {
    const tree = bundle.trees[i];
    if (tree.kind === 'standard') {
      total += evalStandardTree(tree, row);
    } else if (tree.kind === 'oblivious') {
      total += evalObliviousTree(tree, row);
    } else {
      throw new ArtifactValidationError('지원하지 않는 트리 종류입니다.');
    }
  }
  return bundle.scale * total + bundle.bias;
}

function evalLinear(
  linearModel: LinearModelV1,
  featureNames: readonly string[],
  row: readonly (number | null)[],
): number {
  const { intercept, weights, imputationMedians, scaleMeans, scaleStds } = linearModel;
  let total = intercept;
  for (let idx = 0; idx < featureNames.length; idx += 1) {
    const name = featureNames[idx];
    const w = Object.hasOwn(weights, name) ? weights[name] : 0.0;
    if (w === 0.0) continue;
    const raw = idx < row.length ? row[idx] : null;
    const filled =
      isMissing(raw) || !Number.isFinite(raw)
        ? Object.hasOwn(imputationMedians, name)
          ? imputationMedians[name]
          : 0.0
        : raw;
    const mu = Object.hasOwn(scaleMeans, name) ? scaleMeans[name] : 0.0;
    const rawSd = Object.hasOwn(scaleStds, name) ? scaleStds[name] : 1.0;
    const sd = rawSd <= EPS ? 1.0 : rawSd;
    total += w * ((filled - mu) / sd);
  }
  return total;
}

function evalGmmDiagProba(
  regimeModel: GmmDiagRegimeModelV1,
  nameToIdx: ReadonlyMap<string, number>,
  row: readonly (number | null)[],
): number[] {
  const k = regimeModel.nComponents;
  const rNames = regimeModel.featureNames;
  const weights = regimeModel.weights;
  if (rNames.length === 0 || k <= 0) {
    let sum = 0.0;
    for (let i = 0; i < weights.length; i += 1) sum += weights[i];
    const denom = sum || 1.0;
    return weights.map((w) => w / denom);
  }

  const d = rNames.length;
  const z: number[] = new Array(d);
  for (let j = 0; j < d; j += 1) {
    const idx = nameToIdx.get(rNames[j]) ?? -1;
    const raw = idx >= 0 && idx < row.length ? row[idx] : null;
    const filled =
      isMissing(raw) || !Number.isFinite(raw) ? regimeModel.imputationMedians[j] : raw;
    const rawSd = regimeModel.scaleStds[j];
    const sd = rawSd > EPS ? rawSd : 1.0;
    z[j] = (filled - regimeModel.scaleMeans[j]) / sd;
  }

  const logProbs: number[] = new Array(k);
  let maxLp = -Infinity;
  for (let c = 0; c < k; c += 1) {
    const w = Math.max(weights[c], MIN_VARIANCE);
    const mc = regimeModel.means[c];
    const vc = regimeModel.covariances[c];
    let logDet = 0.0;
    let quad = 0.0;
    for (let j = 0; j < d; j += 1) {
      const v = Math.max(vc[j], MIN_VARIANCE);
      logDet += Math.log(v);
      const diff = z[j] - mc[j];
      quad += (diff * diff) / v;
    }
    const logPdf = -0.5 * (d * LOG_2PI + logDet + quad);
    const lp = Math.log(w) + logPdf;
    logProbs[c] = lp;
    if (lp > maxLp) maxLp = lp;
  }

  const exps: number[] = new Array(k);
  let denom = 0.0;
  for (let c = 0; c < k; c += 1) {
    const e = Math.exp(logProbs[c] - maxLp);
    exps[c] = e;
    denom += e;
  }
  const safeDenom = denom || 1.0;
  return exps.map((e) => e / safeDenom);
}

function evalLogisticProba(
  classifier: LogisticMetaClassifierV1,
  inputs: readonly number[],
): number {
  const { intercept, weights, imputationMedians, scaleMeans, scaleStds } = classifier;
  let logit = intercept;
  for (let j = 0; j < weights.length; j += 1) {
    const wf = weights[j];
    if (wf === 0.0) continue;
    const raw = j < inputs.length ? inputs[j] : Number.NaN;
    const filled = Number.isFinite(raw) ? raw : imputationMedians[j];
    const rawSd = scaleStds[j];
    const sd = rawSd > EPS ? rawSd : 1.0;
    logit += wf * ((filled - scaleMeans[j]) / sd);
  }
  if (logit >= 0.0) {
    const z = Math.exp(-logit);
    return 1.0 / (1.0 + z);
  }
  const z = Math.exp(logit);
  return z / (1.0 + z);
}

function applyUnaryPointwise(op: string, x: number | null): number | null {
  if (x === null) return null;
  let out: number;
  switch (op) {
    case 'neg':
      out = -x;
      break;
    case 'abs':
      out = Math.abs(x);
      break;
    case 'sign':
      out = Math.sign(x);
      break;
    case 'log1p_abs':
      out = Math.log1p(Math.abs(x));
      break;
    case 'sqrt_abs':
      out = Math.sqrt(Math.abs(x));
      break;
    case 'clip_z':
      out = Math.min(3.0, Math.max(-3.0, x));
      break;
    case 'signed_power':
      out = Math.sign(x) * Math.sqrt(Math.abs(x));
      break;
    case 'square':
      out = x * x;
      break;
    default:
      throw new Error(`지원하지 않는 단항 심볼릭 연산자입니다: ${op}`);
  }
  return Number.isFinite(out) ? out : null;
}

function applyBinaryPointwise(op: string, a: number | null, b: number | null): number | null {
  if (op === 'max2') {
    if (a === null) return b;
    if (b === null) return a;
    return Math.max(a, b);
  }
  if (op === 'min2') {
    if (a === null) return b;
    if (b === null) return a;
    return Math.min(a, b);
  }
  if (a === null || b === null) return null;
  let out: number;
  switch (op) {
    case 'add':
      out = a + b;
      break;
    case 'sub':
      out = a - b;
      break;
    case 'mul':
      out = a * b;
      break;
    case 'div_safe':
      if (Math.abs(b) <= EPS) return null;
      out = a / b;
      break;
    default:
      throw new Error(`지원하지 않는 이항 심볼릭 연산자입니다: ${op}`);
  }
  return Number.isFinite(out) ? out : null;
}

function applyCrossSectional(op: string, values: readonly (number | null)[]): (number | null)[] {
  const n = values.length;
  const out: (number | null)[] = new Array(n).fill(null);
  if (op === 'cs_rank') {
    const valid: { idx: number; val: number }[] = [];
    for (let i = 0; i < n; i += 1) {
      const v = values[i];
      if (v !== null) valid.push({ idx: i, val: v });
    }
    const cnt = valid.length;
    if (cnt === 0) return out;
    valid.sort((a, b) => a.val - b.val);
    let i = 0;
    while (i < cnt) {
      let j = i;
      while (j + 1 < cnt && valid[j + 1].val === valid[i].val) {
        j += 1;
      }
      // Polars rank(method="average")는 1-based 평균 순위
      const avgRank = (i + j) / 2.0 + 1.0;
      const scaled = (avgRank - 0.5) / cnt;
      for (let k = i; k <= j; k += 1) {
        out[valid[k].idx] = scaled;
      }
      i = j + 1;
    }
    return out;
  }
  let sum = 0.0;
  let cnt = 0;
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    if (v !== null) {
      sum += v;
      cnt += 1;
    }
  }
  if (cnt === 0) return out;
  const mu = sum / cnt;
  if (op === 'cs_demean') {
    for (let i = 0; i < n; i += 1) {
      const v = values[i];
      out[i] = v === null ? null : v - mu;
    }
    return out;
  }
  if (op === 'cs_zscore') {
    if (cnt < 2) return out;
    let sq = 0.0;
    for (let i = 0; i < n; i += 1) {
      const v = values[i];
      if (v !== null) {
        const diff = v - mu;
        sq += diff * diff;
      }
    }
    const sd = Math.sqrt(sq / (cnt - 1));
    if (!Number.isFinite(sd) || sd <= EPS) return out;
    for (let i = 0; i < n; i += 1) {
      const v = values[i];
      out[i] = v === null ? null : (v - mu) / sd;
    }
    return out;
  }
  throw new Error(`지원하지 않는 횡단면 심볼릭 연산자입니다: ${op}`);
}

const CS_OP_SET = new Set<string>(['cs_rank', 'cs_zscore', 'cs_demean']);
const UNARY_PW_SET = new Set<string>([
  'neg',
  'abs',
  'sign',
  'log1p_abs',
  'sqrt_abs',
  'clip_z',
  'signed_power',
  'square',
]);
const BINARY_PW_SET = new Set<string>(['add', 'sub', 'mul', 'div_safe', 'max2', 'min2']);

function evalSymbolicBatchNode(
  node: SymbolicAstNode,
  rows: readonly (readonly (number | null)[])[],
  nameToIdx: ReadonlyMap<string, number>,
  depth: number,
  maxDepth: number,
): (number | null)[] {
  if (depth > maxDepth) {
    throw new Error(`심볼릭 AST 깊이가 상한(${maxDepth})을 초과했습니다.`);
  }
  const op = node.op;
  if (op === 'feature') {
    const idx = nameToIdx.get(node.name) ?? -1;
    return rows.map((r) => toCleanFinite(idx >= 0 && idx < r.length ? r[idx] : null));
  }
  const args = node.args;
  if (UNARY_PW_SET.has(op)) {
    if (args.length !== 1) throw new Error(`단항 연산자 '${op}'는 인자 1개가 필요합니다.`);
    const child = evalSymbolicBatchNode(args[0], rows, nameToIdx, depth + 1, maxDepth);
    return child.map((v) => applyUnaryPointwise(op, v));
  }
  if (CS_OP_SET.has(op)) {
    if (args.length !== 1) throw new Error(`횡단면 연산자 '${op}'는 인자 1개가 필요합니다.`);
    const child = evalSymbolicBatchNode(args[0], rows, nameToIdx, depth + 1, maxDepth);
    return applyCrossSectional(op, child);
  }
  if (BINARY_PW_SET.has(op)) {
    if (args.length !== 2) throw new Error(`이항 연산자 '${op}'는 인자 2개가 필요합니다.`);
    const left = evalSymbolicBatchNode(args[0], rows, nameToIdx, depth + 1, maxDepth);
    const right = evalSymbolicBatchNode(args[1], rows, nameToIdx, depth + 1, maxDepth);
    return left.map((lv, i) => applyBinaryPointwise(op, lv, right[i]));
  }
  if (op.startsWith('ts_') || op.startsWith('decay_linear_')) {
    throw new Error(
      `시계열 심볼릭 연산자 '${op}'는 단일 시점 행만으로 평가할 수 없습니다. evaluateSymbolicAstSeries 또는 options.symbolicComposite를 사용하세요.`,
    );
  }
  throw new Error(`지원하지 않는 심볼릭 연산자입니다: ${op}`);
}

/**
 * 단일 행(피처명→값 매핑)에 대해 점별(point-wise) 심볼릭 알파 AST를 평가한다.
 * 미지원 연산자, 시계열/횡단면 연산자, 깊이 상한 초과는 Fail-Closed `Error`로 거부한다.
 */
export function evaluateSymbolicAstRow(
  node: SymbolicAstNode,
  features: Readonly<Record<string, number | null | undefined>>,
  maxDepth: number = DEFAULT_MAX_SYMBOLIC_DEPTH,
): number | null {
  function evalNode(cur: SymbolicAstNode, depth: number): number | null {
    if (depth > maxDepth) {
      throw new Error(`심볼릭 AST 깊이가 상한(${maxDepth})을 초과했습니다.`);
    }
    if (cur.op === 'feature') {
      const raw = Object.hasOwn(features, cur.name) ? features[cur.name] : null;
      return toCleanFinite(raw);
    }
    if (UNARY_PW_SET.has(cur.op)) {
      if (cur.args.length !== 1) throw new Error(`단항 연산자 '${cur.op}'는 인자 1개가 필요합니다.`);
      return applyUnaryPointwise(cur.op, evalNode(cur.args[0], depth + 1));
    }
    if (BINARY_PW_SET.has(cur.op)) {
      if (cur.args.length !== 2) throw new Error(`이항 연산자 '${cur.op}'는 인자 2개가 필요합니다.`);
      return applyBinaryPointwise(
        cur.op,
        evalNode(cur.args[0], depth + 1),
        evalNode(cur.args[1], depth + 1),
      );
    }
    if (CS_OP_SET.has(cur.op)) {
      throw new Error(`횡단면 심볼릭 연산자 '${cur.op}'는 단일 행에서 평가할 수 없습니다.`);
    }
    if (cur.op.startsWith('ts_') || cur.op.startsWith('decay_linear_')) {
      throw new Error(`시계열 심볼릭 연산자 '${cur.op}'는 단일 행에서 평가할 수 없습니다.`);
    }
    throw new Error(`지원하지 않는 심볼릭 연산자입니다: ${String(cur.op)}`);
  }
  return evalNode(node, 1);
}

function rollingWindowStats(
  series: readonly (number | null)[],
  endIdx: number,
  winSize: number,
): number[] {
  const start = Math.max(0, endIdx - winSize + 1);
  const vals: number[] = [];
  for (let i = start; i <= endIdx; i += 1) {
    const v = series[i];
    if (v !== null) vals.push(v);
  }
  return vals;
}

function applyUnaryTimeSeries(
  op: string,
  series: readonly (number | null)[],
): (number | null)[] {
  const n = series.length;
  const out: (number | null)[] = new Array(n).fill(null);

  if (op === 'ts_delta_1' || op === 'ts_delta_5' || op === 'ts_delta_20') {
    const lag = op === 'ts_delta_1' ? 1 : op === 'ts_delta_5' ? 5 : 20;
    for (let i = lag; i < n; i += 1) {
      const a = series[i];
      const b = series[i - lag];
      out[i] = a !== null && b !== null ? a - b : null;
    }
    return out;
  }

  if (op === 'decay_linear_5' || op === 'decay_linear_10') {
    const winSize = op === 'decay_linear_5' ? 5 : 10;
    const minReq = Math.max(1, Math.floor((winSize + 1) / 2));
    for (let i = 0; i < n; i += 1) {
      let num = 0.0;
      let den = 0.0;
      let cnt = 0;
      for (let lag = 0; lag < winSize; lag += 1) {
        const idx = i - lag;
        if (idx < 0) break;
        const v = series[idx];
        if (v !== null) {
          const w = winSize - lag;
          num += v * w;
          den += w;
          cnt += 1;
        }
      }
      out[i] = cnt >= minReq && den > EPS ? num / den : null;
    }
    return out;
  }

  const spec: Record<string, { winSize: number; minSamples: number }> = {
    ts_mean_5: { winSize: 5, minSamples: 3 },
    ts_mean_20: { winSize: 20, minSamples: 10 },
    ts_std_5: { winSize: 5, minSamples: 3 },
    ts_std_20: { winSize: 20, minSamples: 10 },
    ts_rank_10: { winSize: 10, minSamples: 5 },
    ts_rank_20: { winSize: 20, minSamples: 10 },
    ts_min_10: { winSize: 10, minSamples: 5 },
    ts_max_10: { winSize: 10, minSamples: 5 },
    ts_zscore_20: { winSize: 20, minSamples: 10 },
    ts_skew_20: { winSize: 20, minSamples: 20 },
  };
  const cfg = Object.hasOwn(spec, op) ? spec[op] : undefined;
  if (!cfg) {
    throw new Error(`지원하지 않는 시계열 심볼릭 연산자입니다: ${op}`);
  }

  for (let i = 0; i < n; i += 1) {
    const vals = rollingWindowStats(series, i, cfg.winSize);
    if (vals.length < cfg.minSamples) continue;
    if (op === 'ts_mean_5' || op === 'ts_mean_20') {
      let s = 0.0;
      for (const v of vals) s += v;
      out[i] = s / vals.length;
    } else if (op === 'ts_min_10') {
      let m = vals[0];
      for (let j = 1; j < vals.length; j += 1) if (vals[j] < m) m = vals[j];
      out[i] = m;
    } else if (op === 'ts_max_10') {
      let m = vals[0];
      for (let j = 1; j < vals.length; j += 1) if (vals[j] > m) m = vals[j];
      out[i] = m;
    } else if (op === 'ts_rank_10' || op === 'ts_rank_20') {
      const cur = series[i];
      if (cur === null) continue;
      let lo = vals[0];
      let hi = vals[0];
      for (let j = 1; j < vals.length; j += 1) {
        if (vals[j] < lo) lo = vals[j];
        if (vals[j] > hi) hi = vals[j];
      }
      const span = hi - lo;
      out[i] = span > EPS ? (cur - lo) / span : null;
    } else if (op === 'ts_std_5' || op === 'ts_std_20' || op === 'ts_zscore_20') {
      if (vals.length < 2) continue;
      let s = 0.0;
      for (const v of vals) s += v;
      const mu = s / vals.length;
      let sq = 0.0;
      for (const v of vals) {
        const diff = v - mu;
        sq += diff * diff;
      }
      const sd = Math.sqrt(sq / (vals.length - 1));
      if (op === 'ts_zscore_20') {
        const cur = series[i];
        out[i] = cur !== null && sd > EPS ? (cur - mu) / sd : null;
      } else {
        out[i] = sd;
      }
    } else if (op === 'ts_skew_20') {
      const m = vals.length;
      if (m < 3) continue;
      let s = 0.0;
      for (const v of vals) s += v;
      const mu = s / m;
      let m2 = 0.0;
      let m3 = 0.0;
      for (const v of vals) {
        const diff = v - mu;
        const d2 = diff * diff;
        m2 += d2;
        m3 += d2 * diff;
      }
      m2 /= m;
      m3 /= m;
      if (m2 <= EPS) continue;
      const g1 = m3 / Math.pow(m2, 1.5);
      // bias=False (조정 Fisher-Pearson 표준화 적률 계수)
      out[i] = (Math.sqrt(m * (m - 1)) / (m - 2)) * g1;
    }
  }
  return out;
}

function applyRollingCorr20(
  a: readonly (number | null)[],
  b: readonly (number | null)[],
): (number | null)[] {
  const n = Math.min(a.length, b.length);
  const out: (number | null)[] = new Array(n).fill(null);
  const winSize = 20;
  const minSamples = 10;
  for (let i = 0; i < n; i += 1) {
    const start = Math.max(0, i - winSize + 1);
    const xs: number[] = [];
    const ys: number[] = [];
    for (let j = start; j <= i; j += 1) {
      const av = a[j];
      const bv = b[j];
      if (av !== null && bv !== null) {
        xs.push(av);
        ys.push(bv);
      }
    }
    const m = xs.length;
    if (m < minSamples) continue;
    let sx = 0.0;
    let sy = 0.0;
    for (let j = 0; j < m; j += 1) {
      sx += xs[j];
      sy += ys[j];
    }
    const mx = sx / m;
    const my = sy / m;
    let num = 0.0;
    let dx2 = 0.0;
    let dy2 = 0.0;
    for (let j = 0; j < m; j += 1) {
      const dx = xs[j] - mx;
      const dy = ys[j] - my;
      num += dx * dy;
      dx2 += dx * dx;
      dy2 += dy * dy;
    }
    const den = Math.sqrt(dx2 * dy2);
    out[i] = den > EPS ? num / den : null;
  }
  return out;
}

/**
 * 단일 종목의 오름차순 시계열 피처 행렬에 대해 점별·시계열 심볼릭 알파 AST를 엄격 인과로 평가한다.
 * (`symbolic_miner.py` 33종 중 `cs_*` 횡단면 3종 제외 30종 전부 지원; `cs_*`는 배치 평가기 사용.)
 */
export function evaluateSymbolicAstSeries(
  node: SymbolicAstNode,
  seriesByFeature: SymbolicFeatureSeriesMap,
  length: number,
  maxDepth: number = DEFAULT_MAX_SYMBOLIC_DEPTH,
): (number | null)[] {
  function evalNode(cur: SymbolicAstNode, depth: number): (number | null)[] {
    if (depth > maxDepth) {
      throw new Error(`심볼릭 AST 깊이가 상한(${maxDepth})을 초과했습니다.`);
    }
    if (cur.op === 'feature') {
      const src = Object.hasOwn(seriesByFeature, cur.name) ? seriesByFeature[cur.name] : [];
      const out: (number | null)[] = new Array(length);
      for (let i = 0; i < length; i += 1) {
        out[i] = toCleanFinite(i < src.length ? src[i] : null);
      }
      return out;
    }
    if (UNARY_PW_SET.has(cur.op)) {
      if (cur.args.length !== 1) throw new Error(`단항 연산자 '${cur.op}'는 인자 1개가 필요합니다.`);
      return evalNode(cur.args[0], depth + 1).map((v) => applyUnaryPointwise(cur.op, v));
    }
    if (BINARY_PW_SET.has(cur.op)) {
      if (cur.args.length !== 2) throw new Error(`이항 연산자 '${cur.op}'는 인자 2개가 필요합니다.`);
      const left = evalNode(cur.args[0], depth + 1);
      const right = evalNode(cur.args[1], depth + 1);
      return left.map((lv, i) => applyBinaryPointwise(cur.op, lv, right[i]));
    }
    if (cur.op === 'ts_corr_20') {
      if (cur.args.length !== 2) throw new Error("이항 연산자 'ts_corr_20'는 인자 2개가 필요합니다.");
      return applyRollingCorr20(evalNode(cur.args[0], depth + 1), evalNode(cur.args[1], depth + 1));
    }
    if (cur.op.startsWith('ts_') || cur.op.startsWith('decay_linear_')) {
      if (cur.args.length !== 1) throw new Error(`시계열 연산자 '${cur.op}'는 인자 1개가 필요합니다.`);
      return applyUnaryTimeSeries(cur.op, evalNode(cur.args[0], depth + 1));
    }
    if (CS_OP_SET.has(cur.op)) {
      throw new Error(`횡단면 심볼릭 연산자 '${cur.op}'는 단일 종목 시계열에서 평가할 수 없습니다.`);
    }
    throw new Error(`지원하지 않는 심볼릭 연산자입니다: ${String(cur.op)}`);
  }
  return evalNode(node, 1);
}

function computeSymbolicBatchScores(
  alphas: readonly SelectedSymbolicAlphaV1[],
  rows: readonly (readonly (number | null)[])[],
  nameToIdx: ReadonlyMap<string, number>,
  options: InferOptions | undefined,
): (number | null)[] {
  const n = rows.length;
  if (options?.symbolicComposite !== undefined) {
    const out: (number | null)[] = new Array(n);
    for (let i = 0; i < n; i += 1) {
      out[i] = i < options.symbolicComposite.length ? toCleanFinite(options.symbolicComposite[i]) : null;
    }
    return out;
  }
  if (alphas.length === 0) {
    return new Array<number | null>(n).fill(null);
  }
  const maxDepth = options?.maxSymbolicDepth ?? DEFAULT_MAX_SYMBOLIC_DEPTH;
  const sums = new Float64Array(n);
  const wSums = new Float64Array(n);
  for (let a = 0; a < alphas.length; a += 1) {
    const alpha = alphas[a];
    if (alpha.weight === 0.0) continue;
    const vals = evalSymbolicBatchNode(alpha.ast, rows, nameToIdx, 1, maxDepth);
    for (let i = 0; i < n; i += 1) {
      const v = vals[i];
      if (v !== null) {
        sums[i] += alpha.weight * v;
        wSums[i] += Math.abs(alpha.weight);
      }
    }
  }
  const out: (number | null)[] = new Array(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = wSums[i] > 0.0 ? sums[i] / wSums[i] : null;
  }
  return out;
}

/**
 * `AiAlphaModelArtifactV1`로 여러 행(동일 거래일 `asOfDate`)을 일괄 추론한다.
 *
 * `asOfDate <= artifact.trainedThroughDate`이면 즉시 `LookAheadViolationError`를 던진다.
 */
export function inferBatch(
  artifact: AiAlphaModelArtifactV1,
  asOfDate: string,
  rows: readonly AiAlphaFeatureRow[],
  options?: InferOptions,
): AiAlphaInferenceOutput[] {
  if (artifact.schemaVersion !== AI_ALPHA_SCHEMA_VERSION) {
    throw new ArtifactValidationError(
      `지원하지 않는 아티팩트 스키마입니다: ${String(artifact.schemaVersion)}`,
    );
  }

  const normalizedAsOf = assertIsoDate(asOfDate, 'asOfDate');
  const normalizedTrained = assertIsoDate(artifact.trainedThroughDate, 'artifact.trainedThroughDate');
  if (normalizedAsOf <= normalizedTrained) {
    throw new LookAheadViolationError(
      `인샘플 누수 차단: asOfDate(${normalizedAsOf}) <= trainedThroughDate(${normalizedTrained})`,
    );
  }

  const featureNames = artifact.featureNames;
  const nameToIdx = new Map<string, number>();
  for (let i = 0; i < featureNames.length; i += 1) {
    nameToIdx.set(featureNames[i], i);
  }

  const vectors = rows.map((r) => extractRowVector(r, featureNames));
  const symbolicScores = computeSymbolicBatchScores(
    artifact.symbolicAlphas,
    vectors,
    nameToIdx,
    options,
  );

  const gbdtByName = new Map<string, GbdtBundleV1>();
  for (let i = 0; i < artifact.gbdtTrees.length; i += 1) {
    const b = artifact.gbdtTrees[i];
    gbdtByName.set(b.name, b);
  }

  const { linearModel, ensemblePolicy, metaLabeler } = artifact;
  const { regimeModel, classifier } = metaLabeler;
  const outputs: AiAlphaInferenceOutput[] = new Array(rows.length);

  for (let i = 0; i < rows.length; i += 1) {
    const vec = vectors[i];
    const compRaw = new Map<string, number>();
    for (const [name, bundle] of gbdtByName) {
      compRaw.set(name, evalGbdtBundle(bundle, vec));
    }
    const ridge = evalLinear(linearModel, featureNames, vec);
    compRaw.set('ridge', ridge);

    const symVal = symbolicScores[i];
    if (symVal !== null) {
      compRaw.set('symbolic', symVal);
    }

    let combined = 0.0;
    let wSum = 0.0;
    for (let c = 0; c < ensemblePolicy.components.length; c += 1) {
      const comp = ensemblePolicy.components[c];
      const w = comp.weight;
      if (w === 0.0) continue;
      const rawScore = compRaw.get(comp.name);
      if (rawScore === undefined) continue;
      const sd = comp.std <= EPS ? 1.0 : comp.std;
      combined += w * ((rawScore - comp.mean) / sd);
      wSum += Math.abs(w);
    }
    if (wSum > 0.0) {
      combined /= wSum;
    }

    const regimeProbs = evalGmmDiagProba(regimeModel, nameToIdx, vec);
    const metaWinProb = evalLogisticProba(classifier, [combined, ...regimeProbs]);

    outputs[i] = {
      lightgbm: compRaw.get('lightgbm') ?? 0.0,
      catboost: compRaw.get('catboost') ?? 0.0,
      ridge,
      symbolic: symVal ?? 0.0,
      alphaScore: combined,
      regimeProbs,
      metaWinProb,
    };
  }

  return outputs;
}

/**
 * `AiAlphaModelArtifactV1`로 단일 행을 추론한다.
 *
 * `asOfDate <= artifact.trainedThroughDate`이면 즉시 `LookAheadViolationError`를 던진다.
 */
export function inferRow(
  artifact: AiAlphaModelArtifactV1,
  asOfDate: string,
  row: AiAlphaFeatureRow,
  options?: InferOptions,
): AiAlphaInferenceOutput {
  return inferBatch(artifact, asOfDate, [row], options)[0];
}
