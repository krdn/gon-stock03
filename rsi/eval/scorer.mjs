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
 *   `holdout-benchmark.json` 실데이터 해시(`computeUniverseDatasetSha`),
 *   전체 평가 입력 정규화 해시(`computeFullEvaluationInputSha256`) 및 동결 신뢰 설정
 *   (`{EVAL_DIR}/rsi/eval/eval-pins.json`) 핀을 엄격 검증한 뒤 채점한다.
 * - `bwrap --clearenv` 환경에서도 외부 env나 Holdout `manifest.json` 상향 오버라이드에 의존하지 않고
 *   오직 단일 동결 `eval-pins.json`의 `cumulativeTrials`와 양 split 공통 CLI 인자(`--cumulative-trials`)로만
 *   `train`·`holdout` 양 split에 동일한 누적 DSR 시행 수(`N_budget = 72`, `N_cumulative = max(72, pin, cli)`)를
 *   고정한다. Holdout `manifest.json`에 누적 시행 수가 기재된 경우 비정상 값이면 거부하고 동결 런 `nCumulative`와
 *   불일치하면 즉시 `HOLDOUT_TRIALS_MISMATCH`로 거부한다.
 * - Holdout 채점은 `eval-pins.json`의 단일 쌍(`expectedHoldoutDatasetKind`, `expectedHoldoutFullInputSha256`)으로만
 *   검증하며, 핀 미설정 시 `HOLDOUT_PIN_REQUIRED`, 기대 `datasetKind` 불일치 시 `HOLDOUT_KIND_MISMATCH`,
 *   해시/핀 불일치 시 `HOLDOUT_DATASET_SHA_MISMATCH` · `HOLDOUT_FULL_INPUT_SHA_MISMATCH` · `HOLDOUT_PIN_MISMATCH`로
 *   Fail-Closed 차단한다.
 * - Expanding Purged WFO + B군 시장 물리 고정 + 비용×2 스트레스 + 고정 예산/신뢰 누적 DSR을
 *   수행해 `parseStrictEvaluationJson` 호환 단일 JSON 객체 1개만 `stdout`으로 출력한다.
 * - 동결 부트스트랩(`__rsi_eval_bootstrap.mjs`)의 fd 3 nonce 봉투 전송을 보장하기 위해
 *   정상 완료 시 절대 조기 `process.exit(0)`을 호출하지 않고 자연 반환한다.
 */

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

/** 동결 평가 신뢰 설정 스키마 버전 */
export const EVAL_PINS_SCHEMA_VERSION = 'gon-stock03.rsi.eval-pins/1';

/** 동결 평가 신뢰 설정 기본 경로 (`{EVAL_DIR}/rsi/eval/eval-pins.json`) */
export const DEFAULT_EVAL_PINS_PATH = fileURLToPath(new URL('./eval-pins.json', import.meta.url));

/**
 * 기본 결정론 합성 Holdout(`createHoldoutBenchmarkUniverse('krx-synth-holdout-v1')`)의
 * OHLCV 전 봉 실데이터 튜플 기대 SHA-256.
 */
export const EXPECTED_SYNTHETIC_HOLDOUT_DATASET_SHA =
  '408f30a8ce12798e1906a42847eefce7550275234d1f6fd74beee8e73072d668';

/**
 * 기본 결정론 합성 Holdout(`createHoldoutBenchmarkUniverse('krx-synth-holdout-v1')`)의
 * 전체 평가 입력 정규화 SHA-256 핀(`datasetKind`, `benchmarkCode`, `dates`, 자산·봉 순서 및 메타 포함).
 */
export const EXPECTED_SYNTHETIC_HOLDOUT_FULL_INPUT_SHA256 =
  'cf08399928a178f423836d830618cda91a9736664f3cdd8f44a4afeedd6201ac';

const SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const ALLOWED_EVAL_PINS_KEYS = new Set([
  'schemaVersion',
  'cumulativeTrials',
  'expectedHoldoutDatasetKind',
  'expectedHoldoutFullInputSha256',
  'fileSha256',
]);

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
 * 전체 평가 입력 정규화 해시 계산용 유한 숫자를 정규화한다(`-0` -> `0`, 비유한값 Fail-Closed).
 * @param {unknown} value
 * @param {string} label
 * @returns {number}
 */
function normalizeFullInputNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`FULL_INPUT_SHA_INVALID: ${label}에 비유한 수치(${String(value)})가 포함되어 있습니다.`);
  }
  return Object.is(value, -0) ? 0 : value;
}

/**
 * 전체 평가 입력 정규화 해시 계산용 선택 문자열 필드를 정규화한다(`undefined`/`null` -> `null`).
 * @param {unknown} value
 * @param {string} label
 * @returns {string | null}
 */
function normalizeOptionalStringField(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new Error(
      `FULL_INPUT_SHA_INVALID: ${label} 필드는 문자열·null·undefined만 허용됩니다(type=${typeof value}).`,
    );
  }
  return value;
}

/**
 * 전체 평가 입력 정규화 SHA-256 해시를 계산한다.
 * - `datasetKind`, `benchmarkCode`, `dates`, 그리고 자산 배열 순서·봉 배열 순서를 보존한
 *   `assets[].{ code, name, sector, isEtf, bars[{ date, open, high, low, close, volume }] }`를
 *   고정 키 순서로 결정론 JSON 직렬화해 SHA-256(64자리 소문자 16진수)을 산출한다.
 * - 동결 스냅샷(`frozen.repoPaths`)에서 `scripts/` 없이 독립 실행되며,
 *   `scripts/research-export.ts`의 `computeFullEvaluationInputSha256`와 100% 동일한 규칙을 유지한다.
 *
 * @param {any} universe
 * @returns {string}
 */
export function computeFullEvaluationInputSha256(universe) {
  if (!universe || typeof universe !== 'object' || Array.isArray(universe)) {
    throw new Error('FULL_INPUT_SHA_INVALID: 유효한 UniverseSeries 객체가 필요합니다.');
  }
  if (typeof universe.datasetKind !== 'string' || !universe.datasetKind) {
    throw new Error('FULL_INPUT_SHA_INVALID: universe.datasetKind가 유효하지 않습니다.');
  }
  if (!Array.isArray(universe.dates)) {
    throw new Error('FULL_INPUT_SHA_INVALID: universe.dates 배열이 필요합니다.');
  }
  if (!Array.isArray(universe.assets)) {
    throw new Error('FULL_INPUT_SHA_INVALID: universe.assets 배열이 필요합니다.');
  }

  const normalized = {
    datasetKind: universe.datasetKind,
    benchmarkCode: normalizeOptionalStringField(universe.benchmarkCode, 'universe.benchmarkCode'),
    dates: universe.dates.map((d, idx) => {
      if (typeof d !== 'string') {
        throw new Error(`FULL_INPUT_SHA_INVALID: universe.dates[${idx}]는 문자열이어야 합니다.`);
      }
      return d;
    }),
    assets: universe.assets.map((asset, assetIdx) => {
      if (!asset || typeof asset !== 'object' || Array.isArray(asset)) {
        throw new Error(`FULL_INPUT_SHA_INVALID: universe.assets[${assetIdx}]가 객체가 아닙니다.`);
      }
      if (typeof asset.code !== 'string' || !asset.code) {
        throw new Error(`FULL_INPUT_SHA_INVALID: universe.assets[${assetIdx}].code가 유효하지 않습니다.`);
      }
      if (typeof asset.isEtf !== 'boolean') {
        throw new Error(`FULL_INPUT_SHA_INVALID: universe.assets[${assetIdx}].isEtf는 boolean이어야 합니다.`);
      }
      if (!Array.isArray(asset.bars)) {
        throw new Error(`FULL_INPUT_SHA_INVALID: universe.assets[${assetIdx}].bars 배열이 필요합니다.`);
      }
      return {
        code: asset.code,
        name: normalizeOptionalStringField(asset.name, `universe.assets[${assetIdx}].name`),
        sector: normalizeOptionalStringField(asset.sector, `universe.assets[${assetIdx}].sector`),
        isEtf: asset.isEtf,
        bars: asset.bars.map((bar, barIdx) => {
          const tag = `universe.assets[${assetIdx}](${asset.code}).bars[${barIdx}]`;
          if (!bar || typeof bar !== 'object' || Array.isArray(bar) || typeof bar.date !== 'string') {
            throw new Error(`FULL_INPUT_SHA_INVALID: ${tag} 형식이 유효하지 않습니다.`);
          }
          return {
            date: bar.date,
            open: normalizeFullInputNumber(bar.open, `${tag}.open`),
            high: normalizeFullInputNumber(bar.high, `${tag}.high`),
            low: normalizeFullInputNumber(bar.low, `${tag}.low`),
            close: normalizeFullInputNumber(bar.close, `${tag}.close`),
            volume: normalizeFullInputNumber(bar.volume, `${tag}.volume`),
          };
        }),
      };
    }),
  };

  return sha256Hex(JSON.stringify(normalized));
}

/**
 * 동결 신뢰 설정(`eval-pins.json`) 객체 스키마를 Fail-Closed로 엄격 검증한다.
 * - `expectedHoldoutDatasetKind`: 허용된 datasetKind 3종 중 단일 값 필수.
 * - `expectedHoldoutFullInputSha256`: `null` 또는 64자리 소문자 16진수 SHA-256 필수
 *   (`train` 진단 분리를 위해 기본 파싱에서 `null`을 허용하되, Holdout 진입 시 즉시 `HOLDOUT_PIN_REQUIRED`로 차단).
 *
 * @param {unknown} raw
 * @returns {{
 *   schemaVersion: string,
 *   cumulativeTrials: number,
 *   expectedHoldoutDatasetKind: string,
 *   expectedHoldoutFullInputSha256: string | null,
 * }}
 */
export function validateEvalPins(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('EVAL_PINS_INVALID: eval-pins.json은 JSON 객체여야 합니다.');
  }
  const obj = /** @type {Record<string, unknown>} */ (raw);
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_EVAL_PINS_KEYS.has(key)) {
      throw new Error(`EVAL_PINS_INVALID: eval-pins.json에 허용되지 않은 키가 있습니다: '${key}'.`);
    }
  }
  if (obj.schemaVersion !== EVAL_PINS_SCHEMA_VERSION) {
    throw new Error(
      `EVAL_PINS_SCHEMA_MISMATCH: expected=${EVAL_PINS_SCHEMA_VERSION}, actual=${String(obj.schemaVersion)}`,
    );
  }
  if (
    typeof obj.cumulativeTrials !== 'number' ||
    !Number.isSafeInteger(obj.cumulativeTrials) ||
    obj.cumulativeTrials < 1
  ) {
    throw new Error(
      `INVALID_CUMULATIVE_TRIALS (EVAL_PINS_INVALID): eval-pins.json cumulativeTrials는 1 이상의 안전한 정수여야 합니다(actual=${String(obj.cumulativeTrials)}).`,
    );
  }
  if (
    typeof obj.expectedHoldoutDatasetKind !== 'string' ||
    !ALLOWED_DATASET_KINDS.has(obj.expectedHoldoutDatasetKind)
  ) {
    throw new Error(
      `EVAL_PINS_INVALID (HOLDOUT_DATASET_KIND_INVALID): expectedHoldoutDatasetKind는 허용된 datasetKind(${[...ALLOWED_DATASET_KINDS].join(', ')}) 중 하나여야 합니다(actual=${String(obj.expectedHoldoutDatasetKind)}).`,
    );
  }
  const hasExpectedPinKey = Object.prototype.hasOwnProperty.call(
    obj,
    'expectedHoldoutFullInputSha256',
  );
  const rawExpectedPin = obj.expectedHoldoutFullInputSha256;
  const validExpectedPin =
    rawExpectedPin === null ||
    (typeof rawExpectedPin === 'string' && SHA256_LOWER_HEX_RE.test(rawExpectedPin));
  if (!hasExpectedPinKey || !validExpectedPin) {
    throw new Error(
      `EVAL_PINS_INVALID (HOLDOUT_PIN_REQUIRED): expectedHoldoutFullInputSha256은 null 또는 64자리 소문자 16진수 SHA-256이어야 합니다(actual=${String(rawExpectedPin)}).`,
    );
  }

  /** @type {Readonly<Record<string, string>> | undefined} */
  let frozenFileSha256;
  if (Object.prototype.hasOwnProperty.call(obj, 'fileSha256') && obj.fileSha256 !== undefined) {
    const rawMap = obj.fileSha256;
    if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
      throw new Error('EVAL_PINS_INVALID: eval-pins.json fileSha256은 JSON 객체여야 합니다.');
    }
    /** @type {Record<string, string>} */
    const normalizedMap = {};
    for (const [relPath, digest] of Object.entries(/** @type {Record<string, unknown>} */ (rawMap))) {
      if (
        typeof relPath !== 'string' ||
        !relPath.trim() ||
        relPath.startsWith('/') ||
        relPath.includes('\\') ||
        relPath.includes('\0') ||
        /(?:^|\/)\.\.(?:\/|$)/.test(relPath)
      ) {
        throw new Error(
          `EVAL_PINS_INVALID: eval-pins.json fileSha256 키가 안전한 상대 경로가 아닙니다: '${String(relPath)}'.`,
        );
      }
      if (typeof digest !== 'string' || !SHA256_LOWER_HEX_RE.test(digest)) {
        throw new Error(
          `EVAL_PINS_INVALID: eval-pins.json fileSha256['${relPath}']는 64자리 소문자 16진수 SHA-256이어야 합니다.`,
        );
      }
      normalizedMap[relPath] = digest;
    }
    frozenFileSha256 = Object.freeze(normalizedMap);
  }

  return Object.freeze({
    schemaVersion: EVAL_PINS_SCHEMA_VERSION,
    cumulativeTrials: obj.cumulativeTrials,
    expectedHoldoutDatasetKind: obj.expectedHoldoutDatasetKind,
    expectedHoldoutFullInputSha256: rawExpectedPin,
    ...(frozenFileSha256 ? { fileSha256: frozenFileSha256 } : {}),
  });
}

/**
 * 동결 스냅샷 내부의 `eval-pins.json`을 심볼릭 링크 차단 방식으로 읽고 스키마 검증한다.
 * `bwrap --clearenv` 환경에서도 외부 환경변수에 의존하지 않고 동일하게 동작한다.
 *
 * @param {string} [pinsPath]
 */
export function loadEvalPins(pinsPath = DEFAULT_EVAL_PINS_PATH) {
  let rawBuf;
  try {
    rawBuf = readRegularBufferNoFollow(pinsPath, 'eval-pins');
  } catch (err) {
    throw new Error(
      `EVAL_PINS_INVALID: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(rawBuf.toString('utf8'));
  } catch (err) {
    throw new Error(
      `EVAL_PINS_CORRUPT: eval-pins.json JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return validateEvalPins(parsed);
}

/**
 * 심볼릭 링크를 따라가지 않고 일반 정규 파일의 raw Buffer를 읽는다.
 * @param {string} filePath
 * @param {string} label
 * @returns {Buffer}
 */
function readRegularBufferNoFollow(filePath, label) {
  const resolved = path.resolve(filePath);
  const st = lstatSync(resolved, { throwIfNoEntry: false });
  if (!st) {
    throw new Error(`${label} 파일을 찾을 수 없습니다: ${resolved}`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`보안 차단: ${label} 경로에 심볼릭 링크는 허용되지 않습니다: ${resolved}`);
  }
  if (!st.isFile()) {
    throw new Error(`보안 차단: ${label} 경로가 일반 정규 파일이 아닙니다: ${resolved}`);
  }
  return readFileSync(resolved);
}

/**
 * 양의 정수 누적 시행 수 입력을 엄격 검증한다.
 * `undefined`, `null`, 빈 문자열은 미주입(`null`)으로 취급하고,
 * 비정수·0·음수·NaN·비유한값·비숫자 문자열은 Fail-Closed로 즉시 거부한다.
 *
 * @param {unknown} raw
 * @param {string} label
 * @returns {number | null}
 */
function parseStrictPositiveIntTrials(raw, label) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return null;
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(
        `INVALID_CUMULATIVE_TRIALS: ${label}는 양의 정수여야 합니다(actual=${JSON.stringify(raw)}).`,
      );
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new Error(
        `INVALID_CUMULATIVE_TRIALS: ${label}는 1 이상의 안전한 정수여야 합니다(actual=${JSON.stringify(raw)}).`,
      );
    }
    return parsed;
  }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 1) {
      throw new Error(
        `INVALID_CUMULATIVE_TRIALS: ${label}는 1 이상의 안전한 정수여야 합니다(actual=${String(raw)}).`,
      );
    }
    return raw;
  }
  throw new Error(
    `INVALID_CUMULATIVE_TRIALS: ${label} 형식이 올바르지 않습니다(type=${typeof raw}).`,
  );
}

/**
 * 기본 탐색 예산(`nBudget = 72`)과 단일 동결 `eval-pins.json`의 `cumulativeTrials` 및
 * 양 split 공통 CLI 인자(`--cumulative-trials`)만으로
 * 하향 불가(`Math.max(nBudget, pin.cumulativeTrials, cli)`) 누적 DSR 시행 수를 산출한다.
 * 외부 환경변수나 Holdout `manifest.json` 값으로 split 간 불일치 상향 적용을 허용하지 않는다.
 *
 * @param {{
 *   nBudget?: number,
 *   pinCumulativeTrials?: unknown,
 *   cliCumulativeTrials?: unknown,
 * }} [options]
 * @returns {{ nBudget: number, nCumulative: number, source: string }}
 */
export function resolveCumulativeTrials(options = {}) {
  const nBudget =
    options.nBudget === undefined
      ? FIXED_DSR_N_BUDGET
      : Math.max(FIXED_DSR_N_BUDGET, parseStrictPositiveIntTrials(options.nBudget, 'nBudget') ?? FIXED_DSR_N_BUDGET);

  const candidates = [];
  const pinParsed = parseStrictPositiveIntTrials(
    options.pinCumulativeTrials,
    'eval-pins.cumulativeTrials',
  );
  if (pinParsed !== null) {
    candidates.push({ source: 'eval_pins', value: pinParsed });
  }
  const cliParsed = parseStrictPositiveIntTrials(
    options.cliCumulativeTrials,
    'cli:--cumulative-trials',
  );
  if (cliParsed !== null) {
    candidates.push({ source: 'cli:--cumulative-trials', value: cliParsed });
  }

  if (candidates.length === 0) {
    return {
      nBudget,
      nCumulative: nBudget,
      source: 'budget_default',
    };
  }

  let best = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i].value > best.value) {
      best = candidates[i];
    }
  }

  if (best.value < nBudget) {
    return {
      nBudget,
      nCumulative: nBudget,
      source: `${best.source}(clamped_to_budget)`,
    };
  }

  const tiedSources = candidates.filter((c) => c.value === best.value).map((c) => c.source);
  return {
    nBudget,
    nCumulative: best.value,
    source: tiedSources.length > 1 ? `max(${tiedSources.join(',')})` : best.source,
  };
}

/**
 * Holdout `manifest.json`(및 선택적 `manifest.meta`)에 누적 시행 수 필드가 포함된 경우
 * 상향 오버라이드 없이 동결 런 설정 `expectedNCumulative`와의 엄격 일치를 검증한다.
 * - 관련 필드가 모두 없으면 통과한다.
 * - 1 이상의 안전한 정수가 아닌 비정상 값이면 즉시 `INVALID_CUMULATIVE_TRIALS`로 거부한다.
 * - 유효한 양의 정수라도 `expectedNCumulative`와 다르면 즉시 `HOLDOUT_TRIALS_MISMATCH`로 거부한다.
 *
 * @param {Record<string, unknown> | null | undefined} manifest
 * @param {number} expectedNCumulative
 */
export function verifyHoldoutManifestCumulativeTrials(manifest, expectedNCumulative) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return;
  }

  /** @type {Array<[string, unknown]>} */
  const entries = [];
  if (
    Object.prototype.hasOwnProperty.call(manifest, 'cumulativeTrials') &&
    manifest.cumulativeTrials !== undefined
  ) {
    entries.push(['manifest.cumulativeTrials', manifest.cumulativeTrials]);
  }
  if (
    Object.prototype.hasOwnProperty.call(manifest, 'nCumulative') &&
    manifest.nCumulative !== undefined
  ) {
    entries.push(['manifest.nCumulative', manifest.nCumulative]);
  }
  const meta = manifest.meta;
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    const metaObj = /** @type {Record<string, unknown>} */ (meta);
    if (
      Object.prototype.hasOwnProperty.call(metaObj, 'cumulativeTrials') &&
      metaObj.cumulativeTrials !== undefined
    ) {
      entries.push(['manifest.meta.cumulativeTrials', metaObj.cumulativeTrials]);
    }
    if (
      Object.prototype.hasOwnProperty.call(metaObj, 'nCumulative') &&
      metaObj.nCumulative !== undefined
    ) {
      entries.push(['manifest.meta.nCumulative', metaObj.nCumulative]);
    }
  }

  for (const [label, val] of entries) {
    if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 1) {
      throw new Error(
        `INVALID_CUMULATIVE_TRIALS: ${label}는 1 이상의 안전한 정수여야 합니다(actual=${JSON.stringify(val)}).`,
      );
    }
    if (val !== expectedNCumulative) {
      throw new Error(
        `HOLDOUT_TRIALS_MISMATCH: ${label}(${val})가 동결 런 설정 nCumulative(${expectedNCumulative})와 일치하지 않습니다.`,
      );
    }
  }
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
 * @param {{
 *   split: string,
 *   reason: string,
 *   gateFailures?: string[],
 *   genomeId?: string | null,
 *   nBudget?: number,
 *   nCumulative?: number,
 *   nCumulativeSource?: string,
 * }} info
 */
export function buildFailedScorePayload(info) {
  const metricVector = { ...ZERO_METRIC_VECTOR };
  const nBudget = info.nBudget ?? FIXED_DSR_N_BUDGET;
  const nCumulative = Math.max(nBudget, info.nCumulative ?? nBudget);
  const nCumulativeSource = info.nCumulativeSource ?? 'budget_default';
  return {
    totalScore: 0,
    deterministicScore: 0,
    hardGatesPassed: false,
    components: buildComponents(metricVector),
    metricVector,
    meta: {
      split: info.split,
      genomeId: info.genomeId ?? null,
      nBudget,
      nCumulative,
      nCumulativeSource,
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
 * 외부 봉인 `{HOLDOUT_DIR}`에서 다음 Fail-Closed 순서로 무결성·종류·핀·누적 시행 수 일치를 모두 통과한 번들만 반환한다:
 * 1. 동결 `eval-pins.json`의 `expectedHoldoutDatasetKind` 유효성 및 `expectedHoldoutFullInputSha256` 필수 설정 확인(`HOLDOUT_PIN_REQUIRED`)
 * 2. `manifest.datasetKind === evalPins.expectedHoldoutDatasetKind` 및 `universe.datasetKind === evalPins.expectedHoldoutDatasetKind` 선행 일치 확인(`HOLDOUT_KIND_MISMATCH`)
 * 3. `manifest.sha256` 파일 바이트 대조 및 `manifest.datasetSha` === `computeUniverseDatasetSha(universe)` (`HOLDOUT_DATASET_SHA_MISMATCH`)
 * 4. `manifest.fullInputSha256` === `computeFullEvaluationInputSha256(universe)` (`HOLDOUT_FULL_INPUT_SHA_MISMATCH`)
 * 5. `computedFullInputSha256` === `evalPins.expectedHoldoutFullInputSha256` (`HOLDOUT_PIN_MISMATCH`)
 * 6. `manifest.json`에 누적 시행 수 필드가 있으면 동결 런 `nCumulative`와 엄격 일치 검증(`INVALID_CUMULATIVE_TRIALS` / `HOLDOUT_TRIALS_MISMATCH`).
 * 누락·심볼릭 링크·JSON 손상·종류/해시/핀/시행 수 불일치 시 즉시 예외를 던진다.
 *
 * @param {string | undefined} holdoutDir
 * @param {{
 *   evalPins?: {
 *     schemaVersion: string,
 *     cumulativeTrials: number,
 *     expectedHoldoutDatasetKind: string,
 *     expectedHoldoutFullInputSha256: string | null,
 *   },
 *   pinsPath?: string,
 *   pinnedHoldoutSha256?: string | null,
 *   cliCumulativeTrials?: unknown,
 *   expectedNCumulative?: number,
 * }} [options]
 */
export function loadVerifiedHoldoutBundle(holdoutDir, options = {}) {
  const evalPins =
    options.evalPins !== undefined
      ? validateEvalPins(options.evalPins)
      : loadEvalPins(options.pinsPath);

  const expectedPin = evalPins.expectedHoldoutFullInputSha256;
  if (typeof expectedPin !== 'string' || !SHA256_LOWER_HEX_RE.test(expectedPin)) {
    throw new Error(
      `HOLDOUT_PIN_REQUIRED: Holdout(${evalPins.expectedHoldoutDatasetKind}) 평가에는 동결 eval-pins.json의 expectedHoldoutFullInputSha256(64자리 소문자 SHA-256) 핀 설정이 필수입니다.`,
    );
  }

  const expectedNCumulative =
    options.expectedNCumulative !== undefined
      ? parseStrictPositiveIntTrials(options.expectedNCumulative, 'expectedNCumulative')
      : resolveCumulativeTrials({
          nBudget: FIXED_DSR_N_BUDGET,
          pinCumulativeTrials: evalPins.cumulativeTrials,
          cliCumulativeTrials: options.cliCumulativeTrials,
        }).nCumulative;
  if (expectedNCumulative === null || expectedNCumulative < FIXED_DSR_N_BUDGET) {
    throw new Error(
      `INVALID_CUMULATIVE_TRIALS: expectedNCumulative는 ${FIXED_DSR_N_BUDGET} 이상의 안전한 정수여야 합니다(actual=${String(options.expectedNCumulative)}).`,
    );
  }

  if (typeof holdoutDir !== 'string' || !holdoutDir.trim()) {
    throw new Error('HOLDOUT_DIR_MISSING: holdout 채점에는 {HOLDOUT_DIR} 경로가 필수입니다.');
  }

  const resolvedDir = path.resolve(holdoutDir);
  const dirStat = lstatSync(resolvedDir, { throwIfNoEntry: false });
  if (!dirStat) {
    throw new Error(`HOLDOUT_DIR_NOT_FOUND: Holdout 디렉터리가 존재하지 않습니다: ${resolvedDir}`);
  }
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
  if (typeof manifest.sha256 !== 'string' || !SHA256_HEX_RE.test(manifest.sha256)) {
    throw new Error('HOLDOUT_MANIFEST_SHA_INVALID: manifest.sha256은 64자리 16진수 SHA-256이어야 합니다.');
  }
  if (typeof manifest.datasetKind !== 'string' || !ALLOWED_DATASET_KINDS.has(manifest.datasetKind)) {
    throw new Error(`HOLDOUT_DATASET_KIND_INVALID: 지원하지 않는 datasetKind=${String(manifest.datasetKind)}`);
  }
  if (manifest.datasetKind !== evalPins.expectedHoldoutDatasetKind) {
    throw new Error(
      `HOLDOUT_KIND_MISMATCH: manifest.datasetKind(${manifest.datasetKind})가 동결 eval-pins.json의 expectedHoldoutDatasetKind(${evalPins.expectedHoldoutDatasetKind})와 일치하지 않습니다.`,
    );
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

  if (!universe || typeof universe !== 'object' || Array.isArray(universe)) {
    throw new Error('HOLDOUT_BENCHMARK_SCHEMA_INVALID: 유효한 UniverseSeries 구조가 아닙니다.');
  }
  if (typeof universe.datasetKind !== 'string' || !ALLOWED_DATASET_KINDS.has(universe.datasetKind)) {
    throw new Error(
      `HOLDOUT_DATASET_KIND_INVALID: holdout-benchmark.json의 datasetKind가 유효하지 않습니다(actual=${String(universe.datasetKind)}).`,
    );
  }
  if (
    universe.datasetKind !== evalPins.expectedHoldoutDatasetKind ||
    universe.datasetKind !== manifest.datasetKind
  ) {
    throw new Error(
      `HOLDOUT_KIND_MISMATCH: universe.datasetKind(${universe.datasetKind})가 기대값(${evalPins.expectedHoldoutDatasetKind}) 또는 manifest.datasetKind(${manifest.datasetKind})와 일치하지 않습니다.`,
    );
  }
  if (
    !Array.isArray(universe.dates) ||
    universe.dates.length < 60 ||
    !Array.isArray(universe.assets) ||
    universe.assets.length === 0
  ) {
    throw new Error('HOLDOUT_BENCHMARK_SCHEMA_INVALID: 유효한 UniverseSeries 구조가 아닙니다.');
  }

  // 1단계: manifest.datasetSha 필수 존재 및 OHLCV 실데이터 해시(computeUniverseDatasetSha) 대조
  if (typeof manifest.datasetSha !== 'string' || !SHA256_LOWER_HEX_RE.test(manifest.datasetSha)) {
    throw new Error(
      `HOLDOUT_DATASET_SHA_MISMATCH: manifest.datasetSha가 누락되었거나 64자리 소문자 16진수 SHA-256 형식이 아닙니다(actual=${String(manifest.datasetSha)}).`,
    );
  }

  let computedDatasetSha;
  try {
    computedDatasetSha = computeUniverseDatasetSha(universe);
  } catch (err) {
    throw new Error(
      `HOLDOUT_DATASET_SHA_MISMATCH: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (manifest.datasetSha !== computedDatasetSha) {
    throw new Error(
      `HOLDOUT_DATASET_SHA_MISMATCH: manifest=${manifest.datasetSha}, computed=${computedDatasetSha}`,
    );
  }
  if (universe.datasetSha !== undefined && universe.datasetSha !== computedDatasetSha) {
    throw new Error(
      `HOLDOUT_DATASET_SHA_MISMATCH: universe=${String(universe.datasetSha)}, computed=${computedDatasetSha}`,
    );
  }

  // 2단계: manifest.fullInputSha256 필수 존재 및 전체 평가 입력 정규화 해시(computeFullEvaluationInputSha256) 대조
  if (
    typeof manifest.fullInputSha256 !== 'string' ||
    !SHA256_LOWER_HEX_RE.test(manifest.fullInputSha256)
  ) {
    throw new Error(
      `HOLDOUT_FULL_INPUT_SHA_MISMATCH: manifest.fullInputSha256이 누락되었거나 64자리 소문자 16진수 SHA-256 형식이 아닙니다(actual=${String(manifest.fullInputSha256)}).`,
    );
  }

  let computedFullInputSha256;
  try {
    computedFullInputSha256 = computeFullEvaluationInputSha256(universe);
  } catch (err) {
    throw new Error(
      `HOLDOUT_FULL_INPUT_SHA_MISMATCH: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (manifest.fullInputSha256 !== computedFullInputSha256) {
    throw new Error(
      `HOLDOUT_FULL_INPUT_SHA_MISMATCH: manifest=${manifest.fullInputSha256}, computed=${computedFullInputSha256}`,
    );
  }

  // 3단계: 동결 eval-pins.json의 단일 expectedHoldoutFullInputSha256 핀 대조
  if (computedFullInputSha256 !== expectedPin) {
    throw new Error(
      `HOLDOUT_PIN_MISMATCH: ${evalPins.expectedHoldoutDatasetKind} holdout fullInputSha256 불일치(expected=${expectedPin}, actual=${computedFullInputSha256}).`,
    );
  }

  // 선택적 호출자 명시 추가 핀 옵션 검증(eval-pins.json 필수 검증을 절대 완화하지 않음)
  if ('pinnedHoldoutSha256' in options) {
    const rawPinned = options.pinnedHoldoutSha256;
    if (rawPinned !== undefined && rawPinned !== null && String(rawPinned).trim() !== '') {
      const pinnedHex = String(rawPinned).trim();
      if (!SHA256_LOWER_HEX_RE.test(pinnedHex)) {
        throw new Error(
          `HOLDOUT_PIN_MISMATCH: pinnedHoldoutSha256은 64자리 소문자 16진수 SHA-256이어야 합니다(actual=${pinnedHex}).`,
        );
      }
      if (computedFullInputSha256 !== pinnedHex) {
        throw new Error(
          `HOLDOUT_PIN_MISMATCH: pinnedHoldoutSha256 불일치(expected=${pinnedHex}, actual=${computedFullInputSha256}).`,
        );
      }
    }
  }

  // 4단계: Holdout manifest.json 누적 시행 수 메타가 포함된 경우 동결 런 nCumulative와 엄격 일치 확인
  verifyHoldoutManifestCumulativeTrials(manifest, expectedNCumulative);

  return { universe, manifest, computedDatasetSha, computedFullInputSha256 };
}

/**
 * 외부 봉인 `{HOLDOUT_DIR}`을 엄격 검증한 뒤 Holdout `UniverseSeries`를 로드한다.
 *
 * @param {string | undefined} holdoutDir
 * @param {{
 *   evalPins?: {
 *     schemaVersion: string,
 *     cumulativeTrials: number,
 *     expectedHoldoutDatasetKind: string,
 *     expectedHoldoutFullInputSha256: string | null,
 *   },
 *   pinsPath?: string,
 *   pinnedHoldoutSha256?: string | null,
 *   cliCumulativeTrials?: unknown,
 *   expectedNCumulative?: number,
 * }} [options]
 */
export function loadVerifiedHoldoutUniverse(holdoutDir, options = {}) {
  return loadVerifiedHoldoutBundle(holdoutDir, options).universe;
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

  const hasUniverseSafeField = genome.universe.safeAsset !== undefined;
  const rawSignalSafe = isPortfolio ? (genome.signal.safeAsset ?? null) : null;
  const rawUniverseSafe = hasUniverseSafeField ? (genome.universe.safeAsset ?? null) : undefined;

  const signalSafePresent = !isPortfolio || !rawSignalSafe || availCodes.has(rawSignalSafe);
  const universeSafePresent =
    !hasUniverseSafeField || !rawUniverseSafe || availCodes.has(rawUniverseSafe);
  const universeCodesPresent = genome.universe.codes.every((c) => availCodes.has(c));

  const allPresent =
    baseCodes.every((c) => availCodes.has(c)) &&
    universeCodesPresent &&
    signalSafePresent &&
    universeSafePresent;
  if (allPresent) {
    return genome;
  }

  const nonBondCodes = universe.assets
    .filter((a) => a.sector !== 'BondETF')
    .map((a) => a.code);
  const bondCodes = universe.assets
    .filter((a) => a.sector === 'BondETF')
    .map((a) => a.code);
  const etfCodes = universe.assets
    .filter((a) => a.isEtf)
    .map((a) => a.code);
  const allOrdered = [...nonBondCodes, ...bondCodes];

  const baseCodeSet = new Set(baseCodes);
  const keptBaseCodes = new Set();
  for (const c of baseCodes) {
    if (availCodes.has(c)) keptBaseCodes.add(c);
  }

  /**
   * safeAsset 1건을 대상 유니버스 기준으로 먼저 확정한다.
   * Holdout 유니버스에 기존 safeAsset이 존재하고 baseCodes와 겹치지 않으면 유지하고,
   * 없으면 baseCodes와 겹치지 않는 BondETF → 일반 ETF 순으로 선택한다.
   * @param {string | null} currentSafe
   * @returns {string | null}
   */
  const resolveSafeAsset = (currentSafe) => {
    if (!currentSafe) return null;
    if (availCodes.has(currentSafe) && !baseCodeSet.has(currentSafe)) {
      return currentSafe;
    }
    return (
      bondCodes.find((c) => !baseCodeSet.has(c)) ??
      etfCodes.find((c) => !baseCodeSet.has(c)) ??
      null
    );
  };

  // 1) safeAsset을 먼저 확정하고 used 집합에 우선 예약해 fallbackPool과의 충돌(UNIVERSE_BIND_INVALID)을 원천 차단
  const nextSignalSafe = isPortfolio ? resolveSafeAsset(rawSignalSafe) : null;
  const nextUniverseSafe = hasUniverseSafeField
    ? resolveSafeAsset(rawUniverseSafe ?? null)
    : undefined;

  const used = new Set(keptBaseCodes);
  if (nextSignalSafe) used.add(nextSignalSafe);
  if (nextUniverseSafe) used.add(nextUniverseSafe);

  // 2) 예약된 safeAsset과 기존 유지 종목을 제외한 fallbackPool에서 위험 자산 코드 할당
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

  const nextUniverse = {
    ...genome.universe,
    codes: nextCodes,
    ...(hasUniverseSafeField ? { safeAsset: nextUniverseSafe } : {}),
  };
  const nextSignal = isPortfolio
    ? { ...genome.signal, assets: nextCodes, safeAsset: nextSignalSafe }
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
 * 검증된 게놈을 주어진 유니버스 위에서 WFO + B군 마찰 + 비용×2 스트레스 + 고정 예산/신뢰 누적 DSR로 채점한다.
 *
 * @param {any} genome
 * @param {any} universe
 * @param {"train" | "holdout"} split
 * @param {{
 *   pinCumulativeTrials?: unknown,
 *   cliCumulativeTrials?: unknown,
 *   pinsPath?: string,
 *   fullInputSha256?: string,
 * }} [options]
 */
export function scoreGenomeOnUniverse(genome, universe, split, options = {}) {
  const pinCumulativeTrials =
    'pinCumulativeTrials' in options
      ? options.pinCumulativeTrials
      : loadEvalPins(options.pinsPath).cumulativeTrials;

  const cumulativeInfo = resolveCumulativeTrials({
    nBudget: FIXED_DSR_N_BUDGET,
    pinCumulativeTrials,
    cliCumulativeTrials: options.cliCumulativeTrials,
  });

  const fullInputSha256 = options.fullInputSha256 ?? computeFullEvaluationInputSha256(universe);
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
    nBudget: cumulativeInfo.nBudget,
    nCumulative: cumulativeInfo.nCumulative,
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
      nBudget: cumulativeInfo.nBudget,
      nCumulative: cumulativeInfo.nCumulative,
      nCumulativeSource: cumulativeInfo.source,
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
      fullInputSha256,
      frictionVersion: baseSim.frictionVersion,
      nBudget: evalResult.nBudget,
      nCumulative: evalResult.nCumulative,
      nCumulativeSource: cumulativeInfo.source,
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
 * CLI 인자에서 플래그 값(`--flag value` 및 `--flag=value`)을 추출한다.
 * @param {string[]} args
 * @param {string} flag
 * @returns {string | undefined}
 */
function getOpt(args, flag) {
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (tok === flag) {
      return i + 1 < args.length && args[i + 1] && !args[i + 1].startsWith('--')
        ? args[i + 1]
        : undefined;
    }
    if (tok.startsWith(prefix)) {
      const val = tok.slice(prefix.length);
      return val || undefined;
    }
  }
  return undefined;
}

/**
 * CLI 인자에서 `--cumulative-trials <양의정수>` 또는 `--cumulative-trials=<양의정수>`를 엄격 추출한다.
 * 플래그가 전달되었지만 값이 누락·빈 문자열·비정상인 경우 즉시 Fail-Closed 예외를 던진다.
 *
 * @param {string[]} args
 * @returns {number | null}
 */
export function parseCliCumulativeTrials(args) {
  let foundValue = null;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    let rawVal;
    if (tok === '--cumulative-trials') {
      if (i + 1 >= args.length) {
        throw new Error(
          'INVALID_CUMULATIVE_TRIALS: --cumulative-trials 옵션 값이 누락되었습니다.',
        );
      }
      rawVal = args[i + 1];
      i += 1;
      if (rawVal === '' || rawVal.startsWith('--')) {
        throw new Error(
          `INVALID_CUMULATIVE_TRIALS: --cumulative-trials 옵션 값이 비어 있거나 잘못되었습니다(actual=${JSON.stringify(rawVal)}).`,
        );
      }
    } else if (tok.startsWith('--cumulative-trials=')) {
      rawVal = tok.slice('--cumulative-trials='.length);
      if (rawVal.trim() === '') {
        throw new Error(
          'INVALID_CUMULATIVE_TRIALS: --cumulative-trials= 옵션 값이 비어 있습니다.',
        );
      }
    } else {
      continue;
    }

    const parsed = parseStrictPositiveIntTrials(rawVal, 'cli:--cumulative-trials');
    if (parsed === null) {
      throw new Error(
        `INVALID_CUMULATIVE_TRIALS: --cumulative-trials는 양의 정수여야 합니다(actual=${JSON.stringify(rawVal)}).`,
      );
    }
    foundValue = foundValue === null ? parsed : Math.max(foundValue, parsed);
  }
  return foundValue;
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
    if (
      tok === '--capture' ||
      tok === '--holdout-dir' ||
      tok === '--split' ||
      tok === '--cumulative-trials'
    ) {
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
  let evalPins;
  try {
    evalPins = loadEvalPins();
  } catch (err) {
    console.error(`[rsi/scorer] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

  let cliCumulativeTrials = null;
  try {
    cliCumulativeTrials = parseCliCumulativeTrials(argv);
  } catch (err) {
    console.error(`[rsi/scorer] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

  let cumulativeInfo;
  try {
    cumulativeInfo = resolveCumulativeTrials({
      nBudget: FIXED_DSR_N_BUDGET,
      pinCumulativeTrials: evalPins.cumulativeTrials,
      cliCumulativeTrials,
    });
  } catch (err) {
    console.error(`[rsi/scorer] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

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
  let computedFullInputSha256;
  try {
    if (split === 'holdout') {
      const bundle = loadVerifiedHoldoutBundle(holdoutDir, {
        evalPins,
        expectedNCumulative: cumulativeInfo.nCumulative,
      });
      universe = bundle.universe;
      computedFullInputSha256 = bundle.computedFullInputSha256;
    } else {
      universe = createTrainBenchmarkUniverse(TRAIN_BENCHMARK_SEED);
      computedFullInputSha256 = computeFullEvaluationInputSha256(universe);
    }
  } catch (err) {
    console.error(`[rsi/scorer] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

  console.error(
    `[rsi/scorer] dsr_trials split=${split} nBudget=${cumulativeInfo.nBudget} nCumulative=${cumulativeInfo.nCumulative} nCumulativeSource=${cumulativeInfo.source}`,
  );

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
          nBudget: cumulativeInfo.nBudget,
          nCumulative: cumulativeInfo.nCumulative,
          nCumulativeSource: cumulativeInfo.source,
        }),
      ),
    );
    return;
  }

  try {
    const result = scoreGenomeOnUniverse(captureCheck.genome, universe, split, {
      pinCumulativeTrials: evalPins.cumulativeTrials,
      cliCumulativeTrials,
      fullInputSha256: computedFullInputSha256,
    });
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
          nBudget: cumulativeInfo.nBudget,
          nCumulative: cumulativeInfo.nCumulative,
          nCumulativeSource: cumulativeInfo.source,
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
