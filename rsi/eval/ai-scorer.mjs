#!/usr/bin/env node
/**
 * gon-stock03 AI Alpha RSI 격리 채점기 (`rsi/eval/ai-scorer.mjs`).
 *
 * 보안·격리·정량 불변식:
 * - Node 24 ESM 순수 JS, 외부 의존성·상대 import 0개 (`node:*` 내장 모듈만 사용).
 * - `eval-pins.json`의 `fileSha256`에 등록된 모든 파일(특히 `rsi/eval/ai-scorer.mjs`)의
 *   SHA-256을 실파일과 대조하고, 누락·불일치·손상 시 즉시 Fail-Closed(`ok: false`, `exitCode = 1`).
 * - Holdout 구간(`2025-10-13~`) 완전 격리: CLI 인자/환경변수/리포트 내 Holdout 플래그,
 *   `holdoutReport`, `holdoutSealed === false`, 또는 `2025-10-12` 초과 평가·종료 날짜가
 *   하나라도 감지되면 즉시 Fail-Closed 거부.
 * - `requireDeterministicGain` 상시 강제: 기준선(`--baseline`) 대비 결정론 점수가
 *   `score - baselineScore >= minGain`이고 모든 Hard Gate(DSR·Sharpe·MDD·비용 2x·회전율·
 *   5대 Kill Criteria)를 통과할 때만 `keep: true`.
 * - 심볼릭 링크(`lstatSync` + `O_NOFOLLOW`) 및 경로 탈출(`..`, 루트 경계 이탈) 차단.
 * - `rsi-runner.mjs` `parseStrictEvaluationJson` 및 fd 3 nonce 봉투와 호환되도록
 *   `stdout`에 단일 JSON 객체 1개만 출력하고, 정상 완료 시 `process.exit(0)`을 호출하지 않는다.
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 채점기 출력 스키마 버전 */
export const AI_SCORER_SCHEMA_VERSION = 'gon-stock03.rsi.ai-scorer/1';

/** 동결 평가 신뢰 설정 스키마 버전 (`rsi/eval/scorer.mjs`와 동일) */
export const EVAL_PINS_SCHEMA_VERSION = 'gon-stock03.rsi.eval-pins/1';

/** `eval-pins.json` 내 본 채점기 필수 핀 키 */
export const AI_SCORER_PIN_KEY = 'rsi/eval/ai-scorer.mjs';

/** 개발(WFO/CPCV) 허용 최종 거래일 (포함). 이 날짜 초과는 봉인 Holdout 구간으로 간주한다. */
export const HOLDOUT_CUTOFF_DATE = '2025-10-12';

/** 봉인 Holdout 시작일 */
export const HOLDOUT_START_DATE = '2025-10-13';

/** 동결 평가 신뢰 설정 기본 경로 */
export const DEFAULT_EVAL_PINS_PATH = fileURLToPath(new URL('./eval-pins.json', import.meta.url));

/** 기본 최소 결정론 개선 폭 (`0..100` 점수 척도, `rsi/program.md` `minImprovement`와 정합) */
export const DEFAULT_MIN_GAIN = 0.25;

/** 단일 JSON 입력 파일 최대 허용 크기 (16 MiB) */
export const MAX_JSON_FILE_BYTES = 16 * 1024 * 1024;

/** 6대 결정론 AI Alpha 평가 지표 키 */
export const AI_METRIC_IDS = Object.freeze([
  'dsrQuality',
  'sharpeQuality',
  'tailRiskQuality',
  'stressRobustQuality',
  'turnoverQuality',
  'predictabilityQuality',
]);

/** 6대 지표 가중치 (합계 1.0) */
export const AI_METRIC_WEIGHTS = Object.freeze({
  dsrQuality: 0.25,
  sharpeQuality: 0.2,
  tailRiskQuality: 0.2,
  stressRobustQuality: 0.15,
  turnoverQuality: 0.1,
  predictabilityQuality: 0.1,
});

/** 소유자 확정(`item:783`, 2026-12-18) 공식 보류 트랙 — 승격·Keep·Holdout 대상 제외 */
export const SUSPENDED_TRACKS = Object.freeze(new Set(['krx_etf_e']));

/** 기본 Hard Gate 정량 하한/상한 (완화 금지 기준) */
export const DEFAULT_GUARD_LIMITS = Object.freeze({
  minDsrObserved: 0.95,
  minOosSharpe: 0,
  maxMddAbs: 0.35,
  minStress2xNetReturnPct: 0,
  maxAnnualTurnover: 12,
});

const SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;
const ISO_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:$|T)/;
const TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/** Holdout 플래그/인자 차단 정규식 */
const FORBIDDEN_HOLDOUT_ARG_RE = /^--(?:evaluate-holdout|allow-holdout-once|holdout(?:-dir)?|use-holdout|include-holdout)(?:=|$)/i;

/** Holdout 활성화 환경변수 키 */
const FORBIDDEN_HOLDOUT_ENV_KEYS = Object.freeze([
  'EVALUATE_HOLDOUT',
  'ALLOW_HOLDOUT_ONCE',
  'AI_ALPHA_ALLOW_HOLDOUT',
  'HOLDOUT_DIR',
  'RSI_HOLDOUT_DIR',
  'RSI_EVALUATE_HOLDOUT',
]);

/** Holdout 날짜(`> 2025-10-12`) 초과를 검사할 리포트 날짜 키 목록 */
const REPORT_DATE_KEYS = new Set([
  'asOfDate',
  'as_of_date',
  'windowEnd',
  'window_end',
  'windowStart',
  'window_start',
  'oosEndDate',
  'oos_end_date',
  'oosStartDate',
  'oos_start_date',
  'devTrainEndDate',
  'dev_train_end_date',
  'trainedThroughDate',
  'trained_through_date',
  'testEnd',
  'test_end',
  'endDate',
  'end_date',
  'evalEndDate',
  'eval_end_date',
  'lastLabelRealizationDate',
  'last_label_realization_date',
]);

/** 외부 봉인 Holdout 경로 패턴 */
const SEALED_HOLDOUT_PATH_RE = /(?:^|[\\/])holdout-benchmark\.json$|(?:^|[\\/])sealed[\\/].*holdout/i;

/**
 * 구조화된 Fail-Closed 오류를 표현한다.
 */
export class AiScorerError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'AiScorerError';
    this.code = code;
  }
}

/**
 * 버퍼 또는 UTF-8 문자열의 SHA-256 64자리 소문자 16진수 해시를 계산한다.
 * @param {Buffer | string} content
 * @returns {string}
 */
export function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * 소수점 6자리 반올림 유한 숫자를 반환한다(`-0` 정규화 포함).
 * @param {number} value
 * @returns {number}
 */
function round6(value) {
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * 값을 `[min, max]` 구간으로 제한한다.
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(value, min, max) {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * `eval-pins.json` 경로로부터 핀 상대 경로 해석 기준 루트를 유도한다.
 * `<root>/rsi/eval/eval-pins.json` 구조이면 `<root>`를, 아니면 핀 파일의 부모 디렉터리를 반환한다.
 * @param {string} pinsPath
 * @returns {string}
 */
export function inferRootDirFromPinsPath(pinsPath) {
  const resolvedPins = path.resolve(pinsPath);
  const evalDir = path.dirname(resolvedPins);
  const rsiDir = path.dirname(evalDir);
  if (path.basename(evalDir) === 'eval' && path.basename(rsiDir) === 'rsi') {
    return path.dirname(rsiDir);
  }
  return evalDir;
}

/**
 * `rootDir` 내부의 모든 중간 경로 구성요소에 심볼릭 링크가 없는지 확인한다.
 * @param {string} rootDir
 * @param {string} targetPath
 * @param {string} label
 */
function assertNoSymlinkBetween(rootDir, targetPath, label) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new AiScorerError(
      'PATH_TRAVERSAL',
      `보안 차단: ${label} 경로가 허용 루트(${resolvedRoot})를 벗어났습니다: ${resolvedTarget}`,
    );
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cursor = resolvedRoot;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    const st = lstatSync(cursor, { throwIfNoEntry: false });
    if (!st) {
      throw new AiScorerError('FILE_NOT_FOUND', `${label} 파일을 찾을 수 없습니다: ${resolvedTarget}`);
    }
    if (st.isSymbolicLink()) {
      throw new AiScorerError(
        'SYMLINK_FORBIDDEN',
        `보안 차단: ${label} 경로에 심볼릭 링크가 포함되어 있습니다: ${cursor}`,
      );
    }
  }
}

/**
 * 심볼릭 링크(`lstatSync` + `O_NOFOLLOW`)·경로 탈출·크기 초과를 차단하고 정규 파일 Buffer를 읽는다.
 *
 * @param {string} rawFilePath
 * @param {string} label
 * @param {{ allowedRoot?: string | null, maxBytes?: number, rejectTraversal?: boolean }} [options]
 * @returns {Buffer}
 */
export function readRegularBufferNoFollow(rawFilePath, label, options = {}) {
  const { allowedRoot = null, maxBytes = MAX_JSON_FILE_BYTES, rejectTraversal = true } = options;
  if (typeof rawFilePath !== 'string' || !rawFilePath.trim()) {
    throw new AiScorerError('INVALID_PATH', `${label} 경로가 비어 있습니다.`);
  }
  if (rawFilePath.includes('\0')) {
    throw new AiScorerError('INVALID_PATH', `보안 차단: ${label} 경로에 NUL 바이트가 포함되었습니다.`);
  }
  if (rejectTraversal && TRAVERSAL_SEGMENT_RE.test(rawFilePath)) {
    throw new AiScorerError(
      'PATH_TRAVERSAL',
      `보안 차단: ${label} 경로에 상위 디렉터리 이동(..)은 허용되지 않습니다: ${rawFilePath}`,
    );
  }
  if (SEALED_HOLDOUT_PATH_RE.test(rawFilePath)) {
    throw new AiScorerError(
      'HOLDOUT_PATH_FORBIDDEN',
      `보안 차단: ${label} 경로가 외부 봉인 Holdout 경로를 가리킵니다: ${rawFilePath}`,
    );
  }

  const resolved = path.resolve(rawFilePath);
  if (SEALED_HOLDOUT_PATH_RE.test(resolved)) {
    throw new AiScorerError(
      'HOLDOUT_PATH_FORBIDDEN',
      `보안 차단: ${label} 경로가 외부 봉인 Holdout 경로를 가리킵니다: ${resolved}`,
    );
  }

  if (allowedRoot !== null && allowedRoot !== undefined) {
    assertNoSymlinkBetween(allowedRoot, resolved, label);
  }

  const st = lstatSync(resolved, { throwIfNoEntry: false });
  if (!st) {
    throw new AiScorerError('FILE_NOT_FOUND', `${label} 파일을 찾을 수 없습니다: ${resolved}`);
  }
  if (st.isSymbolicLink()) {
    throw new AiScorerError(
      'SYMLINK_FORBIDDEN',
      `보안 차단: ${label} 경로에 심볼릭 링크는 허용되지 않습니다: ${resolved}`,
    );
  }
  if (!st.isFile()) {
    throw new AiScorerError(
      'NOT_REGULAR_FILE',
      `보안 차단: ${label} 경로가 일반 정규 파일이 아닙니다: ${resolved}`,
    );
  }

  let fd;
  try {
    fd = openSync(resolved, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
  } catch (err) {
    const errno = /** @type {NodeJS.ErrnoException} */ (err);
    if (errno && errno.code === 'ELOOP') {
      throw new AiScorerError(
        'SYMLINK_FORBIDDEN',
        `보안 차단: ${label} 열기 중 심볼릭 링크(ELOOP)가 감지되었습니다: ${resolved}`,
      );
    }
    throw new AiScorerError(
      'FILE_READ_ERROR',
      `${label} 파일을 열 수 없습니다: ${errno instanceof Error ? errno.message : String(errno)}`,
    );
  }

  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new AiScorerError(
        'NOT_REGULAR_FILE',
        `보안 차단: ${label} 파일 디스크립터가 일반 정규 파일이 아닙니다: ${resolved}`,
      );
    }
    if (fst.size > maxBytes) {
      throw new AiScorerError(
        'FILE_TOO_LARGE',
        `${label} 파일 크기(${fst.size}B)가 허용 상한(${maxBytes}B)을 초과했습니다.`,
      );
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * `eval-pins.json`을 읽고 스키마 및 `fileSha256` 등록 파일 전수의 SHA-256을 검증한다.
 *
 * @param {{ pinsPath?: string, rootDir?: string }} [options]
 */
export function loadAndVerifyEvalPins(options = {}) {
  const pinsPath = path.resolve(options.pinsPath || DEFAULT_EVAL_PINS_PATH);
  const rawPinsArg = options.pinsPath || DEFAULT_EVAL_PINS_PATH;
  const rawBuf = readRegularBufferNoFollow(rawPinsArg, 'eval-pins', { rejectTraversal: true });

  let parsed;
  try {
    parsed = JSON.parse(rawBuf.toString('utf8'));
  } catch (err) {
    throw new AiScorerError(
      'EVAL_PINS_CORRUPT',
      `eval-pins.json JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AiScorerError('EVAL_PINS_INVALID', 'eval-pins.json은 JSON 객체여야 합니다.');
  }
  const obj = /** @type {Record<string, unknown>} */ (parsed);
  if (obj.schemaVersion !== EVAL_PINS_SCHEMA_VERSION) {
    throw new AiScorerError(
      'EVAL_PINS_SCHEMA_MISMATCH',
      `eval-pins.json schemaVersion 불일치: expected=${EVAL_PINS_SCHEMA_VERSION}, actual=${String(obj.schemaVersion)}`,
    );
  }

  const fileSha256 = obj.fileSha256;
  if (!fileSha256 || typeof fileSha256 !== 'object' || Array.isArray(fileSha256)) {
    throw new AiScorerError(
      'EVAL_PIN_MISSING',
      'eval-pins.json에 fileSha256 객체가 누락되었습니다.',
    );
  }
  const pinMap = /** @type {Record<string, unknown>} */ (fileSha256);
  const entries = Object.entries(pinMap);
  if (entries.length === 0) {
    throw new AiScorerError('EVAL_PIN_MISSING', 'eval-pins.json fileSha256이 비어 있습니다.');
  }
  if (!Object.prototype.hasOwnProperty.call(pinMap, AI_SCORER_PIN_KEY)) {
    throw new AiScorerError(
      'EVAL_PIN_MISSING',
      `eval-pins.json fileSha256에 필수 핀 '${AI_SCORER_PIN_KEY}'이 누락되었습니다.`,
    );
  }

  const rootDir = path.resolve(options.rootDir || inferRootDirFromPinsPath(pinsPath));
  /** @type {string[]} */
  const verifiedFiles = [];

  for (const [relPath, expectedHash] of entries) {
    if (
      typeof relPath !== 'string' ||
      !relPath.trim() ||
      relPath.startsWith('/') ||
      relPath.includes('\\') ||
      relPath.includes('\0') ||
      TRAVERSAL_SEGMENT_RE.test(relPath)
    ) {
      throw new AiScorerError(
        'EVAL_PINS_INVALID',
        `eval-pins.json fileSha256 키가 안전한 상대 경로가 아닙니다: '${String(relPath)}'`,
      );
    }
    if (typeof expectedHash !== 'string' || !SHA256_LOWER_HEX_RE.test(expectedHash)) {
      throw new AiScorerError(
        'EVAL_PINS_INVALID',
        `eval-pins.json fileSha256['${relPath}']는 64자리 소문자 SHA-256이어야 합니다.`,
      );
    }

    const targetAbs = path.resolve(rootDir, relPath);
    let fileBuf;
    try {
      fileBuf = readRegularBufferNoFollow(targetAbs, `pin(${relPath})`, {
        allowedRoot: rootDir,
        rejectTraversal: false,
      });
    } catch (err) {
      if (err instanceof AiScorerError) {
        if (err.code === 'FILE_NOT_FOUND') {
          throw new AiScorerError(
            'EVAL_PIN_MISSING',
            `핀 등록 파일을 찾을 수 없습니다: ${relPath} (${targetAbs})`,
          );
        }
        throw err;
      }
      throw new AiScorerError('EVAL_PIN_INVALID', String(err));
    }

    const actualHash = sha256Hex(fileBuf);
    if (actualHash !== expectedHash) {
      throw new AiScorerError(
        'EVAL_PIN_MISMATCH',
        `SHA-256 핀 불일치(${relPath}): expected=${expectedHash}, actual=${actualHash}`,
      );
    }
    verifiedFiles.push(relPath);
  }

  return Object.freeze({
    pinsPath,
    rootDir,
    pins: obj,
    verifiedFiles: Object.freeze(verifiedFiles.sort()),
  });
}

/**
 * CLI 인자와 환경변수에서 Holdout 접근 시도를 즉시 차단한다.
 *
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
export function assertNoHoldoutArgsOrEnv(argv, env = process.env) {
  for (let i = 0; i < argv.length; i += 1) {
    const tok = String(argv[i] ?? '');
    if (FORBIDDEN_HOLDOUT_ARG_RE.test(tok)) {
      throw new AiScorerError(
        'HOLDOUT_FORBIDDEN',
        `보안 차단: AI Alpha RSI 채점기에서 Holdout 인자('${tok}')는 금지됩니다.`,
      );
    }
    if (tok === '--split') {
      const next = String(argv[i + 1] ?? '').trim().toLowerCase();
      if (next === 'holdout') {
        throw new AiScorerError(
          'HOLDOUT_FORBIDDEN',
          "보안 차단: '--split holdout'은 AI Alpha RSI 채점기에서 금지됩니다.",
        );
      }
    }
    if (tok.toLowerCase().startsWith('--split=')) {
      const val = tok.slice('--split='.length).trim().toLowerCase();
      if (val === 'holdout') {
        throw new AiScorerError(
          'HOLDOUT_FORBIDDEN',
          "보안 차단: '--split=holdout'은 AI Alpha RSI 채점기에서 금지됩니다.",
        );
      }
    }
  }

  const rawSplitEnv = String(env?.RSI_SPLIT ?? '').trim().toLowerCase();
  if (rawSplitEnv === 'holdout') {
    throw new AiScorerError(
      'HOLDOUT_FORBIDDEN',
      "보안 차단: 환경변수 RSI_SPLIT='holdout'은 AI Alpha RSI 채점기에서 금지됩니다.",
    );
  }
  for (const key of FORBIDDEN_HOLDOUT_ENV_KEYS) {
    const val = env?.[key];
    if (typeof val === 'string') {
      const trimmed = val.trim().toLowerCase();
      if (trimmed && trimmed !== '0' && trimmed !== 'false') {
        throw new AiScorerError(
          'HOLDOUT_FORBIDDEN',
          `보안 차단: Holdout 환경변수 '${key}'가 활성화되어 있습니다.`,
        );
      }
    }
  }
}

/**
 * 날짜 문자열이 유효한 `YYYY-MM-DD`인지 검증하고 `HOLDOUT_CUTOFF_DATE` 초과 시 차단한다.
 * @param {string} rawDate
 * @param {string} fieldPath
 */
function assertDateBeforeHoldout(rawDate, fieldPath) {
  const trimmed = rawDate.trim();
  if (!trimmed) return;
  const match = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (!match) {
    throw new AiScorerError(
      'INVALID_DATE',
      `${fieldPath} 날짜 형식이 YYYY-MM-DD가 아닙니다: '${rawDate}'`,
    );
  }
  const ymd = match[1];
  const parsed = new Date(`${ymd}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== ymd) {
    throw new AiScorerError('INVALID_DATE', `${fieldPath}에 유효하지 않은 달력 날짜가 있습니다: '${rawDate}'`);
  }
  if (ymd > HOLDOUT_CUTOFF_DATE) {
    throw new AiScorerError(
      'HOLDOUT_DATE_VIOLATION',
      `보안 차단: ${fieldPath}(${ymd})가 봉인 Holdout 직전 허용일(${HOLDOUT_CUTOFF_DATE})을 초과했습니다.`,
    );
  }
}

/**
 * 리포트 JSON 객체 전체를 재귀 검사해 Holdout 평가 결과·봉인 해제·날짜 초과를 차단한다.
 *
 * @param {unknown} node
 * @param {string} [label]
 * @param {number} [depth]
 */
export function assertReportHoldoutIsolated(node, label = 'report', depth = 0) {
  if (depth > 32) {
    throw new AiScorerError('REPORT_TOO_DEEP', `${label} 중첩 깊이가 허용 상한(32)을 초과했습니다.`);
  }
  if (node === null || node === undefined || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      assertReportHoldoutIsolated(node[i], `${label}[${i}]`, depth + 1);
    }
    return;
  }

  const obj = /** @type {Record<string, unknown>} */ (node);
  for (const [key, value] of Object.entries(obj)) {
    const fieldPath = `${label}.${key}`;
    if (key === 'holdoutReport' || key === 'holdout_report' || key === 'holdoutMetrics' || key === 'holdout_metrics') {
      if (value !== null && value !== undefined && value !== false) {
        throw new AiScorerError(
          'HOLDOUT_DATA_FORBIDDEN',
          `보안 차단: ${fieldPath}에 Holdout 평가 결과가 포함되어 있습니다.`,
        );
      }
      continue;
    }
    if (key === 'holdout' && value !== null && value !== undefined && value !== false) {
      throw new AiScorerError(
        'HOLDOUT_DATA_FORBIDDEN',
        `보안 차단: ${fieldPath}에 Holdout 데이터가 포함되어 있습니다.`,
      );
    }
    if ((key === 'holdoutSealed' || key === 'holdout_sealed') && value === false) {
      throw new AiScorerError(
        'HOLDOUT_UNSEALED',
        `보안 차단: ${fieldPath}가 false입니다. 봉인 해제된 리포트는 채점할 수 없습니다.`,
      );
    }
    if (
      (key === 'holdoutEvaluated' ||
        key === 'holdout_evaluated' ||
        key === 'evaluateHoldout' ||
        key === 'evaluate_holdout' ||
        key === 'allowHoldoutOnce' ||
        key === 'allow_holdout_once') &&
      value === true
    ) {
      throw new AiScorerError(
        'HOLDOUT_DATA_FORBIDDEN',
        `보안 차단: ${fieldPath}가 true로 설정되어 있습니다.`,
      );
    }
    if (key === 'split' && typeof value === 'string' && value.trim().toLowerCase() === 'holdout') {
      throw new AiScorerError(
        'HOLDOUT_DATA_FORBIDDEN',
        `보안 차단: ${fieldPath}가 'holdout'입니다.`,
      );
    }
    if (
      key === 'gate2And3_forwardAndHoldout' &&
      value &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      const status = String(/** @type {Record<string, unknown>} */ (value).status ?? '').toUpperCase();
      if (status.includes('EVALUATED')) {
        throw new AiScorerError(
          'HOLDOUT_DATA_FORBIDDEN',
          `보안 차단: ${fieldPath}.status(${status})가 Holdout 소진 상태를 나타냅니다.`,
        );
      }
    }
    if (REPORT_DATE_KEYS.has(key) && typeof value === 'string') {
      assertDateBeforeHoldout(value, fieldPath);
    }
    if (value && typeof value === 'object') {
      assertReportHoldoutIsolated(value, fieldPath, depth + 1);
    }
  }
}

/**
 * 리포트에서 후보 키 중 첫 번째로 존재하는 값을 찾는다.
 * @param {Record<string, unknown>} source
 * @param {readonly string[]} keys
 * @returns {{ found: boolean, key: string | null, value: unknown }}
 */
function pickFirst(source, keys) {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined) {
      return { found: true, key, value: source[key] };
    }
  }
  return { found: false, key: null, value: undefined };
}

/**
 * 리포트에서 유한 숫자 지표를 엄격 추출한다(`NaN`/`Infinity`/결측 시 오류).
 * @param {Record<string, unknown>} audit
 * @param {Record<string, unknown>} root
 * @param {readonly string[]} keys
 * @param {string} canonicalName
 * @param {boolean} required
 * @returns {number | null}
 */
function extractFiniteMetric(audit, root, keys, canonicalName, required) {
  const fromAudit = pickFirst(audit, keys);
  const picked = fromAudit.found ? fromAudit : pickFirst(root, keys);
  if (!picked.found || picked.value === null) {
    if (required) {
      throw new AiScorerError(
        'MISSING_METRIC',
        `필수 정량 지표 '${canonicalName}'가 리포트에 누락되었습니다.`,
      );
    }
    return null;
  }
  if (typeof picked.value !== 'number' || !Number.isFinite(picked.value)) {
    throw new AiScorerError(
      'NON_FINITE_METRIC',
      `지표 '${picked.key}' 값이 유한 숫자가 아닙니다: ${String(picked.value)}`,
    );
  }
  return Object.is(picked.value, -0) ? 0 : picked.value;
}

/**
 * `MetricVector6`로부터 `parseStrictEvaluationJson` 규격 `components` 배열을 생성한다.
 * @param {Record<string, number>} metricVector
 */
function buildComponents(metricVector) {
  return AI_METRIC_IDS.map((id) => ({
    id,
    kind: 'deterministic',
    normalizedScore: round6(metricVector[id] ?? 0),
    weight: AI_METRIC_WEIGHTS[id],
  }));
}

/**
 * 단일 학습/Arena 리포트 객체에서 결정론 점수와 Hard Gate 판정을 산출한다.
 *
 * @param {unknown} rawReport
 * @param {string} [label]
 * @param {typeof DEFAULT_GUARD_LIMITS} [limits]
 */
export function scoreSingleReport(rawReport, label = 'report', limits = DEFAULT_GUARD_LIMITS) {
  if (!rawReport || typeof rawReport !== 'object' || Array.isArray(rawReport)) {
    throw new AiScorerError('INVALID_REPORT', `${label}는 JSON 객체여야 합니다.`);
  }
  assertReportHoldoutIsolated(rawReport, label);

  const root = /** @type {Record<string, unknown>} */ (rawReport);
  const rawAudit = root.oosAuditSummary;
  const audit =
    rawAudit && typeof rawAudit === 'object' && !Array.isArray(rawAudit)
      ? /** @type {Record<string, unknown>} */ (rawAudit)
      : root;

  const dsrObserved = /** @type {number} */ (
    extractFiniteMetric(audit, root, ['dsrObserved', 'dsr_observed', 'dsr'], 'dsrObserved', true)
  );
  const oosSharpe = /** @type {number} */ (
    extractFiniteMetric(audit, root, ['oosSharpe', 'oos_sharpe', 'sharpe'], 'oosSharpe', true)
  );
  const oosMdd = /** @type {number} */ (
    extractFiniteMetric(audit, root, ['oosMdd', 'oos_mdd', 'mdd'], 'oosMdd', true)
  );
  const stress2xNetReturnPct = /** @type {number} */ (
    extractFiniteMetric(
      audit,
      root,
      [
        'stress2xNetReturnPct',
        'stress_2x_net_return_pct',
        'stress2xNetExcessReturnPct',
        'stress_2x_net_excess_return_pct',
      ],
      'stress2xNetReturnPct',
      true,
    )
  );
  const oosAnnualTurnover = /** @type {number} */ (
    extractFiniteMetric(
      audit,
      root,
      ['oosAnnualTurnover', 'oos_annual_turnover', 'annualTurnover', 'annual_turnover'],
      'oosAnnualTurnover',
      true,
    )
  );
  const oosRankIc = extractFiniteMetric(
    audit,
    root,
    ['oosRankIc', 'oos_rank_ic', 'rankIc', 'rank_ic'],
    'oosRankIc',
    false,
  );

  // 필수 5대 Kill Criteria 확인 (누락·비문자열·미통과 시 Fail-Closed)
  const rawKill = Object.prototype.hasOwnProperty.call(audit, 'killCriteria')
    ? audit.killCriteria
    : root.killCriteria;
  /** @type {string | null} */
  let overallGate1 = null;
  /** @type {string | null} */
  let killTrackStatus = null;
  if (rawKill !== undefined && rawKill !== null) {
    if (typeof rawKill !== 'object' || Array.isArray(rawKill)) {
      throw new AiScorerError('INVALID_REPORT', `${label}.killCriteria는 객체여야 합니다.`);
    }
    const killObj = /** @type {Record<string, unknown>} */ (rawKill);
    if (typeof killObj.overallGate1 === 'string') {
      overallGate1 = killObj.overallGate1;
    }
    if (typeof killObj.trackStatus === 'string') {
      killTrackStatus = killObj.trackStatus.trim();
    }
  }

  const rawTrack =
    typeof root.track === 'string'
      ? root.track.trim()
      : typeof audit.track === 'string'
        ? audit.track.trim()
        : null;
  const trackSuspended =
    (rawTrack !== null && SUSPENDED_TRACKS.has(rawTrack)) || killTrackStatus === 'SUSPENDED';

  /** @type {string[]} */
  const gateFailures = [];
  if (trackSuspended) {
    gateFailures.push(`TRACK_SUSPENDED(${rawTrack ?? 'status=SUSPENDED'})`);
  }
  if (dsrObserved < limits.minDsrObserved) {
    gateFailures.push(`DSR_BELOW_MIN(${dsrObserved}<${limits.minDsrObserved})`);
  }
  if (oosSharpe <= limits.minOosSharpe) {
    gateFailures.push(`SHARPE_NON_POSITIVE(${oosSharpe}<=${limits.minOosSharpe})`);
  }
  if (Math.abs(oosMdd) > limits.maxMddAbs) {
    gateFailures.push(`MDD_EXCEEDS_MAX(${Math.abs(oosMdd)}>${limits.maxMddAbs})`);
  }
  if (stress2xNetReturnPct <= limits.minStress2xNetReturnPct) {
    gateFailures.push(
      `STRESS_2X_NON_POSITIVE(${stress2xNetReturnPct}<=${limits.minStress2xNetReturnPct})`,
    );
  }
  if (oosAnnualTurnover < 0 || oosAnnualTurnover > limits.maxAnnualTurnover) {
    gateFailures.push(
      `TURNOVER_OUT_OF_RANGE(${oosAnnualTurnover}, max=${limits.maxAnnualTurnover})`,
    );
  }
  if (overallGate1 !== 'PASS') {
    gateFailures.push(
      `KILL_CRITERIA_MISSING_OR_FAILED(overallGate1=${overallGate1 === null ? 'MISSING_OR_INVALID' : overallGate1})`,
    );
  }

  /** @type {Record<string, number>} */
  const metricVector = {
    dsrQuality: round6(clamp(dsrObserved, 0, 1) * 100),
    sharpeQuality: round6(clamp((oosSharpe + 0.5) / 3.0, 0, 1) * 100),
    tailRiskQuality: round6(clamp(1 - Math.abs(oosMdd) / 0.5, 0, 1) * 100),
    stressRobustQuality: round6(clamp((stress2xNetReturnPct + 20) / 80, 0, 1) * 100),
    turnoverQuality: round6(clamp(1 - Math.max(0, oosAnnualTurnover) / 20, 0, 1) * 100),
    predictabilityQuality:
      oosRankIc !== null ? round6(clamp((oosRankIc + 0.02) / 0.1, 0, 1) * 100) : 0,
  };

  let weightedSum = 0;
  for (const id of AI_METRIC_IDS) {
    weightedSum += metricVector[id] * AI_METRIC_WEIGHTS[id];
  }
  const deterministicScore = round6(weightedSum);

  return {
    deterministicScore,
    hardGatesPassed: gateFailures.length === 0,
    gateFailures,
    metricVector,
    components: buildComponents(metricVector),
    extracted: {
      dsrObserved,
      oosSharpe,
      oosMdd,
      stress2xNetReturnPct,
      oosAnnualTurnover,
      oosRankIc,
      overallGate1,
      track: rawTrack,
      trackSuspended,
    },
  };
}

/**
 * JSON 파일을 심볼릭 링크·경로 탈출 차단 방식으로 읽고 파싱한다.
 * `rsi-runner.mjs` 호스트 캡처 봉투(`{ exitCode, stdout, ... }`)도 투명하게 언래핑한다.
 *
 * @param {string} rawPath
 * @param {string} label
 * @param {{ allowedRoot?: string | null }} [options]
 * @returns {unknown}
 */
function readReportJson(rawPath, label, options = {}) {
  const buf = readRegularBufferNoFollow(rawPath, label, {
    allowedRoot: options.allowedRoot ?? null,
    rejectTraversal: true,
  });
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch (err) {
    throw new AiScorerError(
      'REPORT_CORRUPT',
      `${label} JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    typeof /** @type {Record<string, unknown>} */ (parsed).stdout === 'string' &&
    Object.prototype.hasOwnProperty.call(parsed, 'exitCode')
  ) {
    const envObj = /** @type {Record<string, unknown>} */ (parsed);
    if (envObj.exitCode !== 0 || envObj.timedOut === true || envObj.truncated === true) {
      throw new AiScorerError(
        'CAPTURE_FAILED',
        `${label} 호스트 캡처가 실패했습니다(exitCode=${String(envObj.exitCode)}).`,
      );
    }
    try {
      return JSON.parse(String(envObj.stdout));
    } catch (err) {
      throw new AiScorerError(
        'REPORT_CORRUPT',
        `${label} 캡처 stdout JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return parsed;
}

/**
 * Fail-Closed 거부 시 표준 평가 JSON 페이로드를 생성한다.
 * @param {string} errorCode
 * @param {string} reason
 * @param {{ dryRun?: boolean, minGain?: number }} [meta]
 */
export function buildRejectedPayload(errorCode, reason, meta = {}) {
  /** @type {Record<string, number>} */
  const metricVector = {};
  for (const id of AI_METRIC_IDS) {
    metricVector[id] = 0;
  }
  return {
    schemaVersion: AI_SCORER_SCHEMA_VERSION,
    ok: false,
    keep: false,
    decision: 'REJECT',
    errorCode,
    reason,
    totalScore: 0,
    deterministicScore: 0,
    hardGatesPassed: false,
    components: buildComponents(metricVector),
    metricVector,
    requireDeterministicGain: true,
    minGain: meta.minGain ?? DEFAULT_MIN_GAIN,
    baselineScore: null,
    delta: null,
    gateFailures: [errorCode],
    pinVerification: null,
    holdoutGuard: {
      ok: !errorCode.startsWith('HOLDOUT_'),
      cutoffDate: HOLDOUT_CUTOFF_DATE,
    },
    meta: {
      dryRun: Boolean(meta.dryRun),
    },
  };
}

/**
 * 전체 채점 파이프라인을 실행한다(핀 검증 -> Holdout 차단 -> 결정론 점수 -> Keep/Discard).
 *
 * @param {{
 *   reportPath?: string,
 *   report?: unknown,
 *   baselinePath?: string,
 *   baseline?: unknown,
 *   pinsPath?: string,
 *   rootDir?: string,
 *   minGain?: number,
 *   dryRun?: boolean,
 *   argv?: readonly string[],
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
 * }} options
 */
export function evaluateAiAlpha(options) {
  const minGain = options.minGain === undefined ? DEFAULT_MIN_GAIN : options.minGain;
  if (typeof minGain !== 'number' || !Number.isFinite(minGain) || minGain <= 0) {
    throw new AiScorerError(
      'INVALID_MIN_GAIN',
      `minGain은 0보다 큰 유한 숫자여야 합니다(actual=${String(minGain)}).`,
    );
  }

  assertNoHoldoutArgsOrEnv(options.argv ?? [], options.env ?? process.env);

  const pinCheck = loadAndVerifyEvalPins({
    pinsPath: options.pinsPath,
    rootDir: options.rootDir,
  });

  const pathContainmentRoot = options.rootDir ? path.resolve(options.rootDir) : null;
  const candidateReport =
    options.report !== undefined
      ? options.report
      : readReportJson(String(options.reportPath ?? ''), 'report', {
          allowedRoot: pathContainmentRoot,
        });

  const hasBaseline = options.baseline !== undefined || Boolean(options.baselinePath);
  const baselineReport = hasBaseline
    ? options.baseline !== undefined
      ? options.baseline
      : readReportJson(String(options.baselinePath ?? ''), 'baseline', {
          allowedRoot: pathContainmentRoot,
        })
    : null;

  const candidateScored = scoreSingleReport(candidateReport, 'report');
  const baselineScored =
    baselineReport !== null ? scoreSingleReport(baselineReport, 'baseline') : null;

  const baselineScore = baselineScored ? baselineScored.deterministicScore : null;
  const delta =
    baselineScore !== null ? round6(candidateScored.deterministicScore - baselineScore) : null;

  let keep = false;
  /** @type {'KEEP' | 'DISCARD' | 'BASELINE_ONLY'} */
  let decision = 'BASELINE_ONLY';
  /** @type {string[]} */
  const gateFailures = [...candidateScored.gateFailures];

  if (baselineScore !== null && delta !== null) {
    const gainMet = delta >= minGain;
    if (!gainMet) {
      gateFailures.push(`DETERMINISTIC_GAIN_NOT_MET(delta=${delta}<minGain=${minGain})`);
    }
    keep = candidateScored.hardGatesPassed && gainMet;
    decision = keep ? 'KEEP' : 'DISCARD';
  }

  return {
    schemaVersion: AI_SCORER_SCHEMA_VERSION,
    ok: true,
    keep,
    decision,
    totalScore: candidateScored.deterministicScore,
    deterministicScore: candidateScored.deterministicScore,
    hardGatesPassed: candidateScored.hardGatesPassed,
    components: candidateScored.components,
    metricVector: candidateScored.metricVector,
    requireDeterministicGain: true,
    minGain,
    baselineScore,
    delta,
    gateFailures,
    pinVerification: {
      ok: true,
      pinsPath: pinCheck.pinsPath,
      verifiedFiles: pinCheck.verifiedFiles,
    },
    holdoutGuard: {
      ok: true,
      cutoffDate: HOLDOUT_CUTOFF_DATE,
    },
    meta: {
      dryRun: Boolean(options.dryRun),
      candidate: candidateScored.extracted,
      baseline: baselineScored ? baselineScored.extracted : null,
    },
  };
}

/**
 * CLI 인자 배열을 파싱한다.
 * @param {readonly string[]} argv
 */
function parseCliArgs(argv) {
  /** @type {{
   *   reportPath: string | undefined,
   *   baselinePath: string | undefined,
   *   pinsPath: string | undefined,
   *   rootDir: string | undefined,
   *   minGain: number | undefined,
   *   dryRun: boolean,
   *   split: string | undefined,
   *   positionals: string[],
   * }} */
  const out = {
    reportPath: undefined,
    baselinePath: undefined,
    pinsPath: undefined,
    rootDir: undefined,
    minGain: undefined,
    dryRun: false,
    split: undefined,
    positionals: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--dry-run') {
      out.dryRun = true;
      continue;
    }
    const eqIdx = tok.indexOf('=');
    const hasEq = tok.startsWith('--') && eqIdx > 2;
    const flag = hasEq ? tok.slice(0, eqIdx) : tok;
    const takeValue = () => {
      if (hasEq) return tok.slice(eqIdx + 1);
      const next = argv[i + 1];
      if (next === undefined) {
        throw new AiScorerError('MISSING_ARG_VALUE', `옵션 '${flag}'의 값이 누락되었습니다.`);
      }
      i += 1;
      return next;
    };

    if (flag === '--report' || flag === '--capture') {
      out.reportPath = takeValue();
    } else if (flag === '--baseline') {
      out.baselinePath = takeValue();
    } else if (flag === '--pins') {
      out.pinsPath = takeValue();
    } else if (flag === '--root') {
      out.rootDir = takeValue();
    } else if (flag === '--split') {
      out.split = takeValue().trim().toLowerCase();
    } else if (flag === '--min-gain') {
      const raw = takeValue();
      const num = Number(raw);
      if (!Number.isFinite(num) || num <= 0) {
        throw new AiScorerError('INVALID_MIN_GAIN', `--min-gain은 0보다 큰 유한 숫자여야 합니다: '${raw}'`);
      }
      out.minGain = num;
    } else if (tok.startsWith('--')) {
      throw new AiScorerError('UNKNOWN_OPTION', `지원하지 않는 옵션입니다: '${tok}'`);
    } else {
      out.positionals.push(tok);
    }
  }

  if (!out.reportPath && out.positionals.length > 0) {
    out.reportPath = out.positionals[0];
  }
  return out;
}

/**
 * `ai-scorer.mjs` CLI 진입점.
 * 정상 완료 시 `process.exit(0)`을 호출하지 않고 자연 반환한다.
 *
 * @param {string[]} [argv]
 * @param {NodeJS.ProcessEnv} [env]
 */
export function main(argv = process.argv.slice(2), env = process.env) {
  let dryRun = argv.includes('--dry-run');
  try {
    assertNoHoldoutArgsOrEnv(argv, env);
    const parsed = parseCliArgs(argv);
    dryRun = parsed.dryRun;

    if (parsed.split && parsed.split !== 'train' && parsed.split !== 'dev') {
      throw new AiScorerError(
        'INVALID_SPLIT',
        `지원하지 않는 --split 값입니다(train/dev만 허용): '${parsed.split}'`,
      );
    }

    const reportPath = parsed.reportPath || env.RSI_SUBJECT_CAPTURE_FILE;
    if (!reportPath) {
      throw new AiScorerError('MISSING_REPORT', '--report <path>(또는 --capture) 인자가 필요합니다.');
    }

    const result = evaluateAiAlpha({
      reportPath,
      baselinePath: parsed.baselinePath,
      pinsPath: parsed.pinsPath,
      rootDir: parsed.rootDir,
      minGain: parsed.minGain,
      dryRun: parsed.dryRun,
      argv,
      env,
    });
    console.log(JSON.stringify(result));
  } catch (err) {
    const code = err instanceof AiScorerError ? err.code : 'INTERNAL_ERROR';
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[rsi/ai-scorer] ${code}: ${message}`);
    console.log(JSON.stringify(buildRejectedPayload(code, message, { dryRun })));
    process.exitCode = 1;
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  main();
}
