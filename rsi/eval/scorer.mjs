#!/usr/bin/env node
/**
 * gon-stock03 RSI 2단계 평가기 — Stage 2: 무워크트리 격리 채점 스크립트 (`rsi/eval/scorer.mjs`).
 *
 * 보안·격리·정량 계약:
 * - `maskWorktree: true` 및 `node_modules` 부재 동결 스냅샷(`{EVAL_DIR}`)에서 Node 24로 독립 실행된다.
 * - 호스트가 직렬화한 `{CAPTURE_FILE}`(또는 `RSI_SUBJECT_CAPTURE_FILE`)에서 후보 게놈을 읽어
 *   `validateStrategyGenome` · `canonicalizeGenome` · `computeGenomeId` · `digestSha256`을 재검증한다.
 * - `RSI_SPLIT === 'train'`일 때는 동결 `shared/quant/benchmark-data.ts`의 결정론 멀티레짐 생성기
 *   (`synthetic_regime_benchmark`, 10종목 × 1,000거래일)를 사용하고,
 *   `RSI_SPLIT === 'holdout'`일 때는 외부 봉인 `{HOLDOUT_DIR}`의 `manifest.json` SHA-256과
 *   `holdout-benchmark.json` 실데이터 해시(`computeUniverseDatasetSha`)를 엄격 검증한 뒤 채점한다.
 * - Expanding Purged WFO + B군 시장 물리 고정 + 비용×2 스트레스 + 고정 예산 DSR(`N_budget = 72`)을
 *   수행해 `parseStrictEvaluationJson` 호환 단일 JSON 객체 1개만 `stdout`으로 출력한다.
 * - 동결 부트스트랩(`__rsi_eval_bootstrap.mjs`)의 fd 3 nonce 봉투 전송을 보장하기 위해
 *   정상 완료 시 절대 조기 `process.exit(0)`을 호출하지 않고 자연 반환한다.
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTrainBenchmarkUniverse } from '../../shared/quant/benchmark-data.ts';
import { DEFAULT_FRICTION_CONFIG, isFrictionRelaxed } from '../../shared/quant/friction.ts';
import {
  canonicalizeGenome,
  computeGenomeId,
  validateStrategyGenome,
} from '../../shared/quant/genome.ts';
import { computeUniverseDatasetSha } from '../../shared/quant/guardrail-induction.ts';
import {
  METRIC_VECTOR_WEIGHTS,
  ZERO_METRIC_VECTOR,
  computeDrawdownAndCvar,
  evaluateSimulation,
} from '../../shared/quant/metrics.ts';
import { simulateStrategy } from '../../shared/quant/simulator.ts';
import { runWalkForwardEvaluation } from '../../shared/quant/splits.ts';

/** 초기 모의 자본 (1억 원) */
export const SCORER_INITIAL_CAPITAL = 100_000_000;

/** `program.md` 탐색 예산(`maxIterations = 12`) 기준 고정 DSR 시행 예산 (`12 * 6 = 72`) */
export const FIXED_DSR_N_BUDGET = 72;

/** 학습용 합성 벤치마크 고정 시드 */
export const TRAIN_BENCHMARK_SEED = 'krx-synth-train-v1';

/** `subject.mjs` 출력 기대 스키마 */
export const EXPECTED_SUBJECT_SCHEMA = 'rsi-subject/1';

/** 외부 봉인 매니페스트 기대 스키마 */
export const EXPECTED_SEALED_MANIFEST_SCHEMA = 'research-sealed-manifest/1';

/** 외부 봉인 Holdout 기본 데이터 파일명 */
export const HOLDOUT_BENCHMARK_FILENAME = 'holdout-benchmark.json';

/** 외부 봉인 Holdout 매니페스트 파일명 */
export const HOLDOUT_MANIFEST_FILENAME = 'manifest.json';

/** 6대 불변 MetricVector6 키 순서 */
export const METRIC_IDS = Object.freeze([
  'dsrQuality',
  'netEdgeQuality',
  'tailRiskQuality',
  'stressRobustQuality',
  'stabilityQuality',
  'activityParsimonyQuality',
]);

const COST_EPS = 1e-6;
const PORTFOLIO_SIGNAL_KINDS = new Set([
  'dual_momentum',
  'faber_gtaa',
  'krx_sector_rs',
  'clenow_momentum',
  'price_regime',
]);
const ALLOWED_DATASET_KINDS = new Set([
  'synthetic_regime_benchmark',
  'observed_daily_adjusted',
  'observed_daily_raw',
]);

/**
 * 버퍼 또는 UTF-8 문자열의 SHA-256 16진수 해시를 계산한다.
 * @param {Buffer | string} content
 * @returns {string}
 */
function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * 심볼릭 링크를 따라가지 않고 일반 정규 파일의 raw Buffer를 읽는다.
 * @param {string} filePath
 * @param {string} label
 * @returns {Buffer}
 */
function readRegularBufferNoFollow(filePath, label) {
  const resolved = path.resolve(filePath);
  if (!existsSync(resolved)) {
    throw new Error(`${label} 파일을 찾을 수 없습니다: ${resolved}`);
  }
  const st = lstatSync(resolved);
  if (st.isSymbolicLink()) {
    throw new Error(`보안 차단: ${label} 경로에 심볼릭 링크는 허용되지 않습니다: ${resolved}`);
  }
  if (!st.isFile()) {
    throw new Error(`보안 차단: ${label} 경로가 일반 정규 파일이 아닙니다: ${resolved}`);
  }
  return readFileSync(resolved);
}

/**
 * `MetricVector6`로부터 `parseStrictEvaluationJson` 규격 `components` 배열을 생성한다.
 * @param {Record<string, number>} metricVector
 */
function buildComponents(metricVector) {
  return METRIC_IDS.map((id) => ({
    id,
    kind: 'deterministic',
    normalizedScore: typeof metricVector[id] === 'number' && Number.isFinite(metricVector[id])
      ? metricVector[id]
      : 0,
    weight: METRIC_VECTOR_WEIGHTS[id],
  }));
}

/**
 * Hard Gate 실패 또는 후보 무효 시 6개 키 모두 0을 채운 표준 평가 JSON 객체를 생성한다.
 * @param {{ split: string, reason: string, gateFailures?: string[], genomeId?: string | null }} info
 */
export function buildFailedScorePayload(info) {
  const metricVector = { ...ZERO_METRIC_VECTOR };
  return {
    totalScore: 0,
    deterministicScore: 0,
    hardGatesPassed: false,
    components: buildComponents(metricVector),
    metricVector,
    meta: {
      split: info.split,
      genomeId: info.genomeId ?? null,
      nBudget: FIXED_DSR_N_BUDGET,
      nCumulative: FIXED_DSR_N_BUDGET,
      gateFailures: info.gateFailures ?? ['CANDIDATE_INVALID'],
      failureReason: info.reason,
    },
  };
}

/**
 * 호스트가 직렬화한 `{CAPTURE_FILE}`에서 후보 게놈을 추출하고 무결성을 재검증한다.
 * @param {string} capturePath
 */
export function loadAndVerifyCapture(capturePath) {
  const rawBuf = readRegularBufferNoFollow(capturePath, 'capture');
  let captureObj;
  try {
    captureObj = JSON.parse(rawBuf.toString('utf8'));
  } catch (err) {
    throw new Error(
      `CAPTURE_JSON_INVALID: 캡처 파일 JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!captureObj || typeof captureObj !== 'object' || Array.isArray(captureObj)) {
    throw new Error('CAPTURE_FORMAT_INVALID: 캡처 파일은 JSON 객체여야 합니다.');
  }

  if (
    captureObj.exitCode !== 0 ||
    captureObj.signal ||
    captureObj.timedOut ||
    captureObj.truncated
  ) {
    return {
      ok: false,
      reason: `subject 실행 실패(exitCode=${String(captureObj.exitCode)}, signal=${String(captureObj.signal)}, timedOut=${String(captureObj.timedOut)}, truncated=${String(captureObj.truncated)})`,
    };
  }

  let subjectPayload;
  try {
    subjectPayload = JSON.parse(String(captureObj.stdout || '').trim());
  } catch (err) {
    return {
      ok: false,
      reason: `subject stdout JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!subjectPayload || typeof subjectPayload !== 'object' || Array.isArray(subjectPayload)) {
    return { ok: false, reason: 'subject 출력이 JSON 객체가 아닙니다.' };
  }
  if (subjectPayload.schemaVersion !== EXPECTED_SUBJECT_SCHEMA) {
    return {
      ok: false,
      reason: `subject schemaVersion 불일치(expected=${EXPECTED_SUBJECT_SCHEMA}, actual=${String(subjectPayload.schemaVersion)})`,
    };
  }

  const validation = validateStrategyGenome(subjectPayload.genome);
  if (!validation.ok) {
    return {
      ok: false,
      reason: `후보 StrategyGenomeV1 검증 실패: ${validation.errors.join('; ')}`,
    };
  }

  const genome = validation.genome;
  const expectedCanonical = canonicalizeGenome(genome);
  const expectedGenomeId = computeGenomeId(genome);
  const expectedDigest = sha256Hex(expectedCanonical);

  if (subjectPayload.canonicalJson !== expectedCanonical) {
    return { ok: false, reason: 'subject canonicalJson 재검증 불일치' };
  }
  if (subjectPayload.genomeId !== expectedGenomeId || genome.id !== expectedGenomeId) {
    return { ok: false, reason: 'subject genomeId 내용 주소 해시 재검증 불일치' };
  }
  if (subjectPayload.digestSha256 !== expectedDigest) {
    return { ok: false, reason: 'subject digestSha256 재검증 불일치' };
  }

  return {
    ok: true,
    genome,
    genomeId: expectedGenomeId,
    digestSha256: expectedDigest,
  };
}

/**
 * 외부 봉인 `{HOLDOUT_DIR}`에서 `manifest.json` SHA-256과 `holdout-benchmark.json` 실데이터 해시를
 * 엄격 검증한 뒤 Holdout `UniverseSeries`를 로드한다.
 * 누락·심볼릭 링크·JSON 손상·SHA-256 불일치 시 즉시 예외를 던진다.
 *
 * @param {string | undefined} holdoutDir
 */
export function loadVerifiedHoldoutUniverse(holdoutDir) {
  if (typeof holdoutDir !== 'string' || !holdoutDir.trim()) {
    throw new Error('HOLDOUT_DIR_MISSING: holdout 채점에는 {HOLDOUT_DIR} 경로가 필수입니다.');
  }

  const resolvedDir = path.resolve(holdoutDir);
  if (!existsSync(resolvedDir)) {
    throw new Error(`HOLDOUT_DIR_NOT_FOUND: Holdout 디렉터리가 존재하지 않습니다: ${resolvedDir}`);
  }
  const dirStat = lstatSync(resolvedDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`HOLDOUT_DIR_INVALID: Holdout 경로는 심볼릭 링크가 아닌 디렉터리여야 합니다: ${resolvedDir}`);
  }

  const manifestPath = path.join(resolvedDir, HOLDOUT_MANIFEST_FILENAME);
  const manifestBuf = readRegularBufferNoFollow(manifestPath, 'holdout manifest');
  let manifest;
  try {
    manifest = JSON.parse(manifestBuf.toString('utf8'));
  } catch (err) {
    throw new Error(
      `HOLDOUT_MANIFEST_CORRUPT: manifest.json 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('HOLDOUT_MANIFEST_INVALID: manifest.json은 객체여야 합니다.');
  }
  if (manifest.schemaVersion !== EXPECTED_SEALED_MANIFEST_SCHEMA) {
    throw new Error(
      `HOLDOUT_MANIFEST_SCHEMA_MISMATCH: expected=${EXPECTED_SEALED_MANIFEST_SCHEMA}, actual=${String(manifest.schemaVersion)}`,
    );
  }
  if (manifest.fileName !== HOLDOUT_BENCHMARK_FILENAME) {
    throw new Error(
      `HOLDOUT_MANIFEST_FILENAME_INVALID: expected=${HOLDOUT_BENCHMARK_FILENAME}, actual=${String(manifest.fileName)}`,
    );
  }
  if (typeof manifest.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(manifest.sha256)) {
    throw new Error('HOLDOUT_MANIFEST_SHA_INVALID: manifest.sha256은 64자리 16진수 SHA-256이어야 합니다.');
  }
  if (typeof manifest.datasetKind !== 'string' || !ALLOWED_DATASET_KINDS.has(manifest.datasetKind)) {
    throw new Error(`HOLDOUT_DATASET_KIND_INVALID: 지원하지 않는 datasetKind=${String(manifest.datasetKind)}`);
  }

  const dataPath = path.join(resolvedDir, manifest.fileName);
  const dataBuf = readRegularBufferNoFollow(dataPath, 'holdout benchmark');
  const actualSha256 = sha256Hex(dataBuf);
  if (actualSha256 !== manifest.sha256.toLowerCase()) {
    throw new Error(
      `HOLDOUT_SHA256_MISMATCH: expected=${manifest.sha256.toLowerCase()}, actual=${actualSha256}`,
    );
  }

  let universe;
  try {
    universe = JSON.parse(dataBuf.toString('utf8'));
  } catch (err) {
    throw new Error(
      `HOLDOUT_BENCHMARK_CORRUPT: holdout-benchmark.json 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (
    !universe ||
    typeof universe !== 'object' ||
    Array.isArray(universe) ||
    universe.datasetKind !== manifest.datasetKind ||
    !Array.isArray(universe.dates) ||
    universe.dates.length < 60 ||
    !Array.isArray(universe.assets) ||
    universe.assets.length === 0
  ) {
    throw new Error('HOLDOUT_BENCHMARK_SCHEMA_INVALID: 유효한 UniverseSeries 구조가 아닙니다.');
  }

  // OHLCV 전 종목·전 봉 실데이터 해시 재계산 및 universe.datasetSha 무결성 대조
  const computedDatasetSha = computeUniverseDatasetSha(universe);
  if (typeof manifest.datasetSha === 'string' && manifest.datasetSha !== computedDatasetSha) {
    throw new Error(
      `HOLDOUT_DATASET_SHA_MISMATCH: manifest=${manifest.datasetSha}, computed=${computedDatasetSha}`,
    );
  }

  return universe;
}

/**
 * 후보 게놈의 종목 코드를 대상 유니버스(특히 미노출 종목이 포함된 Holdout 유니버스)에
 * 결정론적으로 바인딩한다. 모든 코드가 이미 존재하면 원본 게놈을 그대로 반환한다.
 *
 * @param {any} genome
 * @param {any} universe
 */
export function bindGenomeToUniverse(genome, universe) {
  const availCodes = new Set(universe.assets.map((a) => a.code));
  const isPortfolio = PORTFOLIO_SIGNAL_KINDS.has(genome.signal?.kind);
  const baseCodes = isPortfolio ? genome.signal.assets : genome.universe.codes;
  const baseSafe = isPortfolio
    ? (genome.universe.safeAsset !== undefined ? genome.universe.safeAsset : genome.signal.safeAsset)
    : (genome.universe.safeAsset ?? null);

  const allPresent =
    baseCodes.every((c) => availCodes.has(c)) &&
    (!baseSafe || availCodes.has(baseSafe));
  if (allPresent) {
    return genome;
  }

  const nonBondCodes = universe.assets
    .filter((a) => a.sector !== 'BondETF')
    .map((a) => a.code);
  const bondCodes = universe.assets
    .filter((a) => a.sector === 'BondETF')
    .map((a) => a.code);
  const allOrdered = [...nonBondCodes, ...bondCodes];

  const used = new Set();
  for (const c of baseCodes) {
    if (availCodes.has(c)) used.add(c);
  }
  const fallbackPool = allOrdered.filter((c) => !used.has(c));

  const nextCodes = [];
  for (const c of baseCodes) {
    if (availCodes.has(c)) {
      nextCodes.push(c);
    } else if (fallbackPool.length > 0) {
      const rep = fallbackPool.shift();
      used.add(rep);
      nextCodes.push(rep);
    }
  }

  if (nextCodes.length === 0) {
    throw new Error('UNIVERSE_BIND_FAILED: 대상 유니버스에 매핑 가능한 종목이 없습니다.');
  }

  let nextSafe = baseSafe;
  if (nextSafe && !availCodes.has(nextSafe)) {
    const safeCand =
      bondCodes.find((c) => !nextCodes.includes(c)) ??
      universe.assets.find((a) => a.isEtf && !nextCodes.includes(a.code))?.code ??
      null;
    nextSafe = safeCand;
  }

  const nextUniverse = {
    ...genome.universe,
    codes: nextCodes,
    ...(genome.universe.safeAsset !== undefined ? { safeAsset: nextSafe } : {}),
  };
  const nextSignal = isPortfolio
    ? { ...genome.signal, assets: nextCodes, safeAsset: nextSafe }
    : genome.signal;

  const draft = {
    ...genome,
    signal: nextSignal,
    universe: nextUniverse,
  };
  const rebound = {
    ...draft,
    id: computeGenomeId(draft),
  };
  const check = validateStrategyGenome(rebound);
  if (!check.ok) {
    throw new Error(`UNIVERSE_BIND_INVALID: ${check.errors.join('; ')}`);
  }
  return check.genome;
}

/**
 * 거래별 비용 내역(`commission`, `tax`, `slippage`, `impactBps`, `spreadBps`)과
 * B군 시장 물리 고정(`isFrictionRelaxed`)을 명시적으로 이중 검증한다.
 *
 * @param {any} sim
 * @returns {{ ok: boolean, reasons: string[] }}
 */
export function verifySimulationFrictionAndCosts(sim) {
  const reasons = [];
  const relaxed = isFrictionRelaxed(sim.frictionConfig, sim.frictionVersion);
  if (relaxed.relaxed) {
    reasons.push(`FRICTION_RELAXED: ${relaxed.reasons.join('; ')}`);
  }

  for (let i = 0; i < sim.trades.length; i += 1) {
    const t = sim.trades[i];
    const c = t?.cost;
    if (!c || typeof c !== 'object') {
      reasons.push(`trades[${i}]: cost 객체 누락`);
      continue;
    }
    const fields = [c.commission, c.tax, c.slippage, c.totalCost, c.impactBps, c.spreadBps];
    if (fields.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
      reasons.push(`trades[${i}]: 비유한 또는 음수 비용/마찰 필드 감지`);
      continue;
    }
    if (Math.abs(c.commission + c.tax + c.slippage - c.totalCost) > COST_EPS) {
      reasons.push(`trades[${i}]: 비용 합계 불일치`);
    }
    if (c.frictionVersion !== sim.frictionVersion) {
      reasons.push(`trades[${i}]: frictionVersion 불일치`);
    }
  }

  return { ok: reasons.length === 0, reasons };
}

/**
 * 유니버스 길이에만 의존하는 고정 Expanding Purged WFO 분할 설정을 반환한다.
 * (후보 게놈에 따라 폴드 경계가 흔들리지 않도록 순수 거래일 길이만으로 고정한다.)
 *
 * @param {number} totalBars
 */
function buildWfoConfigForLength(totalBars) {
  if (totalBars >= 800) {
    return {
      minTrainBars: 300,
      testBars: 110,
      stepBars: 110,
      purgeBars: 5,
      embargoBars: 5,
      holdoutBars: 0,
    };
  }
  if (totalBars >= 400) {
    return {
      minTrainBars: 220,
      testBars: 65,
      stepBars: 65,
      purgeBars: 5,
      embargoBars: 5,
      holdoutBars: 0,
    };
  }
  const minTrainBars = Math.max(60, Math.floor(totalBars * 0.45));
  const testBars = Math.max(25, Math.floor(totalBars * 0.15));
  return {
    minTrainBars,
    testBars,
    stepBars: testBars,
    purgeBars: 5,
    embargoBars: 5,
    holdoutBars: 0,
  };
}

/**
 * 검증된 게놈을 주어진 유니버스 위에서 WFO + B군 마찰 + 비용×2 스트레스 + 고정 예산 DSR로 채점한다.
 *
 * @param {any} genome
 * @param {any} universe
 * @param {"train" | "holdout"} split
 */
export function scoreGenomeOnUniverse(genome, universe, split) {
  const boundGenome = bindGenomeToUniverse(genome, universe);

  const baseSim = simulateStrategy(universe, boundGenome, {
    initialCapital: SCORER_INITIAL_CAPITAL,
    friction: DEFAULT_FRICTION_CONFIG,
  });
  const stressSim = simulateStrategy(universe, boundGenome, {
    initialCapital: SCORER_INITIAL_CAPITAL,
    friction: { ...DEFAULT_FRICTION_CONFIG, costMultiplier: 2 },
  });

  const baseCostCheck = verifySimulationFrictionAndCosts(baseSim);
  const stressCostCheck = verifySimulationFrictionAndCosts(stressSim);

  const stressStats = computeDrawdownAndCvar(stressSim.dailyReturns);
  const wfConfig = buildWfoConfigForLength(universe.dates.length);
  const wfReport = runWalkForwardEvaluation(universe, boundGenome, wfConfig, {
    initialCapital: SCORER_INITIAL_CAPITAL,
    friction: DEFAULT_FRICTION_CONFIG,
  });

  const ruleComplexityCount = boundGenome.risk.unconstrained ? 0 : boundGenome.risk.rules.length;
  const evalResult = evaluateSimulation(baseSim, {
    nBudget: FIXED_DSR_N_BUDGET,
    nCumulative: FIXED_DSR_N_BUDGET,
    stressExpectedReturnPct: stressStats.totalReturnPct,
    oosPositiveFoldRatio: wfReport.folds.length > 0 ? wfReport.oosPositiveFoldRatio : 0,
    ruleComplexityCount,
  });

  if (!baseCostCheck.ok || !stressCostCheck.ok || !evalResult.hardGatesPassed) {
    const extraFails = [];
    if (!baseCostCheck.ok || !stressCostCheck.ok) {
      extraFails.push('MISSING_COST_BREAKDOWN');
    }
    const mergedFails = [...new Set([...evalResult.gateFailures, ...extraFails])];
    return buildFailedScorePayload({
      split,
      genomeId: genome.id,
      gateFailures: mergedFails,
      reason: mergedFails.join(', ') || 'HARD_GATES_FAILED',
    });
  }

  const metricVector = {};
  for (const key of METRIC_IDS) {
    metricVector[key] = evalResult.metricVector[key];
  }

  return {
    totalScore: evalResult.totalScore,
    deterministicScore: evalResult.deterministicScore,
    hardGatesPassed: true,
    components: buildComponents(metricVector),
    metricVector,
    meta: {
      split,
      genomeId: genome.id,
      evaluatedGenomeId: boundGenome.id,
      datasetKind: universe.datasetKind,
      datasetSha: universe.datasetSha ?? null,
      frictionVersion: baseSim.frictionVersion,
      nBudget: evalResult.nBudget,
      nCumulative: evalResult.nCumulative,
      gateFailures: [],
      oosFolds: wfReport.folds.length,
      oosPositiveFoldRatio: +wfReport.oosPositiveFoldRatio.toFixed(4),
      stress2xReturnPct: +stressStats.totalReturnPct.toFixed(4),
      tradeCount: baseSim.trades.length,
      independentRoundTrips: evalResult.metrics.independentRoundTrips,
      maxDrawdownPct: +(evalResult.metrics.maxDrawdown * 100).toFixed(4),
      cagrPct: +(evalResult.metrics.cagr * 100).toFixed(4),
    },
  };
}

/**
 * CLI 인자에서 플래그 값을 추출한다.
 * @param {string[]} args
 * @param {string} flag
 * @returns {string | undefined}
 */
function getOpt(args, flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('--')
    ? args[idx + 1]
    : undefined;
}

/**
 * 플래그가 아닌 위치 인자 배열을 추출한다.
 * @param {string[]} args
 * @returns {string[]}
 */
function getPositionals(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (tok === '--capture' || tok === '--holdout-dir' || tok === '--split') {
      i += 1;
      continue;
    }
    if (tok.startsWith('--')) continue;
    out.push(tok);
  }
  return out;
}

/**
 * `scorer.mjs` CLI 진입점.
 * 정상 종료 시 `process.exit(0)`을 절대 호출하지 않고 자연 반환해 fd 3 봉투 전송을 보장한다.
 *
 * @param {string[]} [argv]
 */
export function main(argv = process.argv.slice(2)) {
  const positionals = getPositionals(argv);
  const capturePath =
    getOpt(argv, '--capture') || positionals[0] || process.env.RSI_SUBJECT_CAPTURE_FILE;
  const holdoutDir = getOpt(argv, '--holdout-dir') || positionals[1];
  const rawSplit = (getOpt(argv, '--split') || process.env.RSI_SPLIT || 'train').trim();

  if (rawSplit !== 'train' && rawSplit !== 'holdout') {
    console.error(`[rsi/scorer] 지원하지 않는 RSI_SPLIT 값입니다: '${rawSplit}'`);
    process.exitCode = 1;
    return;
  }
  const split = /** @type {"train" | "holdout"} */ (rawSplit);

  if (!capturePath) {
    console.error('[rsi/scorer] {CAPTURE_FILE} 인자 또는 RSI_SUBJECT_CAPTURE_FILE이 필요합니다.');
    process.exitCode = 1;
    return;
  }

  let universe;
  try {
    universe =
      split === 'holdout'
        ? loadVerifiedHoldoutUniverse(holdoutDir)
        : createTrainBenchmarkUniverse(TRAIN_BENCHMARK_SEED);
  } catch (err) {
    console.error(`[rsi/scorer] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

  let captureCheck;
  try {
    captureCheck = loadAndVerifyCapture(capturePath);
  } catch (err) {
    console.error(`[rsi/scorer] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

  if (!captureCheck.ok) {
    console.error(`[rsi/scorer] 후보 캡처 검증 실패: ${captureCheck.reason}`);
    console.log(
      JSON.stringify(
        buildFailedScorePayload({
          split,
          reason: captureCheck.reason,
          gateFailures: ['CANDIDATE_CAPTURE_FAILED'],
        }),
      ),
    );
    return;
  }

  try {
    const result = scoreGenomeOnUniverse(captureCheck.genome, universe, split);
    console.log(JSON.stringify(result));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[rsi/scorer] 평가 실행 오류: ${msg}`);
    console.log(
      JSON.stringify(
        buildFailedScorePayload({
          split,
          genomeId: captureCheck.genomeId,
          reason: msg,
          gateFailures: ['SIMULATION_ERROR'],
        }),
      ),
    );
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL(
    (() => {
      try {
        return realpathSync(process.argv[1]);
      } catch {
        return path.resolve(process.argv[1]);
      }
    })(),
  ).href === import.meta.url;

if (isDirectRun) {
  main();
}
