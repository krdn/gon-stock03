/**
 * AI Alpha v1 정규 JSON 직렬화 및 SHA-256 `artifactId` 무결성 검증기.
 *
 * - 허용 Node 내장 모듈: `node:crypto` 단독 (`shared/quant/genome.ts` 동일 패턴).
 * - PR #503 `m7` Python/JS 부동소수점 직렬화 계약 대응:
 *   Python `json.dumps(..., sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)`는
 *   JS `JSON.stringify`와 두 가지 차이를 가진다.
 *   1. 정수 값 float에 `.0` 접미사를 붙인다 (`1.0` vs `1`, `0.0` vs `0`, `-0.0` vs `0`).
 *   2. 지수 표기 전환 임계값과 지수 0-패딩이 다르다:
 *      Python은 `|x| < 1e-4` 또는 `|x| >= 1e16`에서 최소 2자리 지수(`e-05`, `e+16`)를 쓰고,
 *      JS는 `|x| < 1e-6` 또는 `|x| >= 1e21`에서 0-패딩 없이(`e-7`, `e+21`) 출력한다.
 * - 따라서 본 모듈은 두 경로를 모두 제공한다:
 *   1. `computeArtifactIdFromJson` / `verifyArtifactJsonIntegrity`: 원문 JSON의 숫자 리터럴 토큰을
 *      무손실 보존한 채 키 정렬·공백 제거·`artifactId` 제외 후 SHA-256을 계산한다(임의 `oosAuditSummary` 포함 100% 정합).
 *      **주의(M6)**: 원문 경로는 "토큰 충실" 방식(문자열 이스케이프·숫자 표기를 원문 그대로 유지)이므로
 *      **원문이 Python 정규 표기(`ensure_ascii=False`, `repr(float)`)일 때만 일치**한다.
 *      동일 값이라도 다른 표기(예: `1E5`, `0.10`, `"\u00e9"`)를 쓴 직렬화 출력은 안전 방향(거짓 거부)으로 불일치 판정된다.
 *   2. `computeArtifactId` / `verifyArtifactIntegrity`: 파싱된 JS 객체에서 `AiAlphaModelArtifactV1`
 *      정수 경로 스키마(`AI_ALPHA_V1_INT_PATHS`)와 `formatPythonFloat`로 Python 정규 JSON을 재현한다.
 * - 소비자 로딩은 원문 검증 → 파싱 → `__proto__` 거부 → 객체 경로 재검증을 단일 단계로 수행하는
 *   `loadVerifiedAiAlphaArtifact(rawJson)` 진입점을 사용해야 한다.
 */
import { createHash } from 'node:crypto';
import {
  ArtifactValidationError,
  parseAiAlphaArtifactV1,
  type AiAlphaModelArtifactBodyV1,
  type AiAlphaModelArtifactV1,
} from './types.ts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const FORBIDDEN_RAW_KEYS = new Set<string>(['__proto__']);

/** 원문 아티팩트 JSON 최대 허용 바이트 상한 (8 MiB, PR #504 M5). */
export const MAX_ARTIFACT_JSON_BYTES = 8 * 1024 * 1024;

function assertWithinMaxArtifactBytes(rawJson: string): void {
  if (typeof rawJson !== 'string') {
    throw new ArtifactValidationError('아티팩트 원문은 문자열이어야 합니다.');
  }
  if (rawJson.length > MAX_ARTIFACT_JSON_BYTES) {
    throw new ArtifactValidationError(
      `아티팩트 JSON 크기가 상한(${MAX_ARTIFACT_JSON_BYTES} bytes)을 초과했습니다.`,
    );
  }
  if (rawJson.length * 3 > MAX_ARTIFACT_JSON_BYTES) {
    const byteLen = new TextEncoder().encode(rawJson).byteLength;
    if (byteLen > MAX_ARTIFACT_JSON_BYTES) {
      throw new ArtifactValidationError(
        `아티팩트 JSON 크기(${byteLen} bytes)가 상한(${MAX_ARTIFACT_JSON_BYTES} bytes)을 초과했습니다.`,
      );
    }
  }
}

/**
 * Python `artifact_v1.py`가 `int`로 직렬화하는 정규 경로 집합 (`.0` 미부여).
 * 그 외 모든 숫자 필드는 `float`로 직렬화된다.
 */
const AI_ALPHA_V1_INT_PATHS = new Set<string>([
  'horizonDays',
  'executionLagDays',
  'gbdtTrees[].trees[].depth',
  'gbdtTrees[].trees[].featureIdx[]',
  'gbdtTrees[].trees[].leftChild[]',
  'gbdtTrees[].trees[].rightChild[]',
  'gbdtTrees[].trees[].splits[].featureIdx',
  'metaLabeler.regimeModel.nComponents',
  'portfolioPolicy.executionLagDays',
  'portfolioPolicy.topK',
  'portfolioPolicy.tranches',
  'symbolicAlphas[].depth',
  'symbolicAlphas[].size',
  'oosAuditSummary.activeFeatureCount',
  'oosAuditSummary.advBlockedEntries',
  'oosAuditSummary.cpcvPathCount',
  'oosAuditSummary.cpcvSplitCount',
  'oosAuditSummary.delistedLiquidations',
  'oosAuditSummary.devHoldoutPurgeDays',
  'oosAuditSummary.executionLagDays',
  'oosAuditSummary.foldOofCounts[].fold_id',
  'oosAuditSummary.foldOofCounts[].meta_oof_samples',
  'oosAuditSummary.foldOofCounts[].test_samples',
  'oosAuditSummary.foldOofCounts[].train_samples',
  'oosAuditSummary.metaLabelerFinalOofSamples',
  'oosAuditSummary.metaLabelerFinalTotalSamples',
  'oosAuditSummary.nTrials',
  'oosAuditSummary.nTrialsBreakdown.baseModels',
  'oosAuditSummary.nTrialsBreakdown.ensemble',
  'oosAuditSummary.nTrialsBreakdown.metaSizer',
  'oosAuditSummary.nTrialsBreakdown.symbolicMiner',
  'oosAuditSummary.nTrialsBreakdown.symbolicMinerDevVal',
  'oosAuditSummary.nTrialsBreakdown.tuningTrials',
  'oosAuditSummary.oosDays',
  'oosAuditSummary.symbolicAlphasSelected',
  'oosAuditSummary.wfoFolds',
]);

/** 원문 JSON 무결성 검증 결과. */
export interface ArtifactIntegrityResult {
  readonly valid: boolean;
  readonly expected: string | null;
  readonly actual: string;
}

/**
 * Python `sort_keys=True`와 동일한 Unicode 코드 포인트 기준 문자열 비교기.
 */
function compareCodePoints(a: string, b: string): number {
  let ia = 0;
  let ib = 0;
  while (ia < a.length && ib < b.length) {
    const ca = a.codePointAt(ia) ?? 0;
    const cb = b.codePointAt(ib) ?? 0;
    if (ca !== cb) return ca < cb ? -1 : 1;
    ia += ca > 0xffff ? 2 : 1;
    ib += cb > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/**
 * JS `number`(IEEE-754 float64)를 Python 3 `json.dumps` / `repr(float)`와 동일한 문자열로 포맷한다.
 * 비유한 값(`NaN`, `Infinity`, `-Infinity`)은 Fail-Closed `Error`로 즉시 거부한다.
 */
export function formatPythonFloat(value: number): string {
  if (!Number.isFinite(value)) {
    throw new ArtifactValidationError(`정규 JSON 직렬화 오류: 비유한 float(${String(value)})는 허용되지 않습니다.`);
  }
  if (Object.is(value, -0)) return '-0.0';
  if (value === 0) return '0.0';

  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  const raw = abs.toString();

  let digits: string;
  let exp: number;

  const eIdx = raw.indexOf('e');
  if (eIdx !== -1) {
    const mant = raw.slice(0, eIdx);
    exp = Number(raw.slice(eIdx + 1));
    digits = mant.replace('.', '');
  } else if (raw.startsWith('0.')) {
    const frac = raw.slice(2);
    let lz = 0;
    while (lz < frac.length && frac.charCodeAt(lz) === 48) {
      lz += 1;
    }
    digits = frac.slice(lz);
    exp = -(lz + 1);
  } else {
    const dotIdx = raw.indexOf('.');
    if (dotIdx === -1) {
      digits = raw;
      exp = raw.length - 1;
    } else {
      digits = raw.slice(0, dotIdx) + raw.slice(dotIdx + 1);
      exp = dotIdx - 1;
    }
  }

  // 불필요한 후행 0 제거 (최단 라운드트립 유효숫자 유지)
  let end = digits.length;
  while (end > 1 && digits.charCodeAt(end - 1) === 48) {
    end -= 1;
  }
  digits = digits.slice(0, end);

  if (exp < -4 || exp >= 16) {
    const mant = digits.length === 1 ? digits : `${digits[0]}.${digits.slice(1)}`;
    const expSign = exp < 0 ? '-' : '+';
    const expAbs = String(Math.abs(exp)).padStart(2, '0');
    return `${sign}${mant}e${expSign}${expAbs}`;
  }

  if (exp < 0) {
    return `${sign}0.${'0'.repeat(-exp - 1)}${digits}`;
  }
  if (digits.length <= exp + 1) {
    return `${sign}${digits}${'0'.repeat(exp + 1 - digits.length)}.0`;
  }
  return `${sign}${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`;
}

function serializePythonCompatible(
  value: unknown,
  path: string,
  omitTopLevelArtifactId: boolean,
  depth: number,
): string {
  if (depth > 64) {
    throw new ArtifactValidationError('정규 JSON 직렬화 오류: 중첩 깊이가 상한(64)을 초과했습니다.');
  }
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new ArtifactValidationError(`정규 JSON 직렬화 오류: 비유한 숫자(${String(value)})는 허용되지 않습니다.`);
    }
    if (AI_ALPHA_V1_INT_PATHS.has(path) && Number.isSafeInteger(value) && !Object.is(value, -0)) {
      return String(value);
    }
    return formatPythonFloat(value);
  }
  if (Array.isArray(value)) {
    const childPath = `${path}[]`;
    const parts: string[] = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      parts[i] = serializePythonCompatible(value[i], childPath, false, depth + 1);
    }
    return `[${parts.join(',')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => {
        if (omitTopLevelArtifactId && k === 'artifactId') return false;
        if (obj[k] === undefined) {
          throw new ArtifactValidationError(`정규 JSON 직렬화 오류: undefined 값(${path ? `${path}.${k}` : k})은 허용되지 않습니다.`);
        }
        return true;
      })
      .sort(compareCodePoints);

    const parts: string[] = new Array(keys.length);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const childPath = path ? `${path}.${k}` : k;
      parts[i] = `${JSON.stringify(k)}:${serializePythonCompatible(obj[k], childPath, false, depth + 1)}`;
    }
    return `{${parts.join(',')}}`;
  }
  throw new ArtifactValidationError(`정규 JSON 직렬화 오류: 지원하지 않는 타입(${typeof value})입니다.`);
}

/**
 * 파싱된 AI Alpha 아티팩트(또는 본문)를 Python `canonical_json_bytes` 호환 정규 JSON 문자열로 직렬화한다.
 * 최상위 `artifactId` 키가 존재하면 자동으로 제외한다.
 */
export function canonicalizeArtifactBody(
  artifactOrBody: AiAlphaModelArtifactBodyV1 | AiAlphaModelArtifactV1 | Readonly<Record<string, unknown>>,
): string {
  if (artifactOrBody === null || typeof artifactOrBody !== 'object' || Array.isArray(artifactOrBody)) {
    throw new ArtifactValidationError('정규 JSON 직렬화 오류: 최상위 값은 객체여야 합니다.');
  }
  return serializePythonCompatible(artifactOrBody, '', true, 0);
}

/**
 * 파싱된 아티팩트 본문(`artifactId` 제외)의 64자리 소문자 SHA-256 `artifactId`를 계산한다.
 * Python `artifact_v1.py`의 `canonical_json_bytes` 해시와 일치한다.
 */
export function computeArtifactId(
  artifactWithoutId: AiAlphaModelArtifactBodyV1 | AiAlphaModelArtifactV1 | Readonly<Record<string, unknown>>,
): string {
  const canonical = canonicalizeArtifactBody(artifactWithoutId);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * 파싱된 `AiAlphaModelArtifactV1` 객체의 `artifactId` 무결성을 검증한다.
 */
export function verifyArtifactIntegrity(artifact: AiAlphaModelArtifactV1): boolean {
  if (!SHA256_HEX_RE.test(artifact.artifactId)) {
    return false;
  }
  const actual = computeArtifactId(artifact);
  return actual === artifact.artifactId;
}

interface RawJsonCursor {
  readonly src: string;
  pos: number;
  extractedArtifactId: string | null;
}

function skipWs(cur: RawJsonCursor): void {
  const { src } = cur;
  while (cur.pos < src.length) {
    const ch = src.charCodeAt(cur.pos);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      cur.pos += 1;
    } else {
      break;
    }
  }
}

function readStringToken(cur: RawJsonCursor): string {
  const { src } = cur;
  const start = cur.pos;
  if (src.charCodeAt(start) !== 34) {
    throw new ArtifactValidationError(`JSON 파싱 오류(위치 ${start}): 문자열 시작 따옴표가 필요합니다.`);
  }
  cur.pos += 1;
  while (cur.pos < src.length) {
    const ch = src.charCodeAt(cur.pos);
    if (ch === 92) {
      // 이스케이프 문자 건너뛰기
      cur.pos += 2;
      continue;
    }
    if (ch === 34) {
      cur.pos += 1;
      const raw = src.slice(start, cur.pos);
      // JSON.parse로 이스케이프/제어문자 유효성 검증 (SyntaxError -> ArtifactValidationError 통일)
      try {
        JSON.parse(raw);
      } catch {
        throw new ArtifactValidationError(`JSON 파싱 오류(위치 ${start}): 유효하지 않은 문자열 이스케이프입니다.`);
      }
      return raw;
    }
    if (ch < 0x20) {
      throw new ArtifactValidationError(`JSON 파싱 오류(위치 ${cur.pos}): 이스케이프되지 않은 제어 문자입니다.`);
    }
    cur.pos += 1;
  }
  throw new ArtifactValidationError(`JSON 파싱 오류(위치 ${start}): 닫히지 않은 문자열입니다.`);
}

const JSON_NUMBER_TOKEN_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function readNumberToken(cur: RawJsonCursor): string {
  JSON_NUMBER_TOKEN_RE.lastIndex = cur.pos;
  const match = JSON_NUMBER_TOKEN_RE.exec(cur.src);
  if (!match) {
    throw new ArtifactValidationError(`JSON 파싱 오류(위치 ${cur.pos}): 유효하지 않은 숫자 토큰입니다.`);
  }
  const token = match[0];
  const parsed = Number(token);
  if (!Number.isFinite(parsed)) {
    throw new ArtifactValidationError(`JSON 파싱 오류(위치 ${cur.pos}): 비유한 숫자(${token})는 허용되지 않습니다.`);
  }
  cur.pos += token.length;
  return token;
}

function canonicalizeRawValue(cur: RawJsonCursor, isRoot: boolean, depth: number): string {
  if (depth > 64) {
    throw new ArtifactValidationError('JSON 파싱 오류: 중첩 깊이가 상한(64)을 초과했습니다.');
  }
  skipWs(cur);
  if (cur.pos >= cur.src.length) {
    throw new ArtifactValidationError('JSON 파싱 오류: 예기치 않은 입력 끝입니다.');
  }
  const ch = cur.src.charCodeAt(cur.pos);
  if (ch === 123) {
    // '{'
    cur.pos += 1;
    skipWs(cur);
    const entries: { key: string; rawKey: string; rawVal: string }[] = [];
    const seen = new Set<string>();
    if (cur.pos < cur.src.length && cur.src.charCodeAt(cur.pos) === 125) {
      cur.pos += 1;
      return '{}';
    }
    while (true) {
      skipWs(cur);
      const rawKey = readStringToken(cur);
      const key = JSON.parse(rawKey) as string;
      if (FORBIDDEN_RAW_KEYS.has(key)) {
        throw new ArtifactValidationError(`JSON 파싱 오류: 금지된 객체 키('${key}')는 허용되지 않습니다.`);
      }
      if (seen.has(key)) {
        throw new ArtifactValidationError(`JSON 파싱 오류: 중복 객체 키('${key}')는 허용되지 않습니다.`);
      }
      seen.add(key);
      skipWs(cur);
      if (cur.src.charCodeAt(cur.pos) !== 58) {
        throw new ArtifactValidationError(`JSON 파싱 오류(위치 ${cur.pos}): ':'가 필요합니다.`);
      }
      cur.pos += 1;
      const rawVal = canonicalizeRawValue(cur, false, depth + 1);
      if (isRoot && key === 'artifactId') {
        const parsedId: unknown = JSON.parse(rawVal);
        cur.extractedArtifactId = typeof parsedId === 'string' ? parsedId : null;
      } else {
        entries.push({ key, rawKey, rawVal });
      }
      skipWs(cur);
      const sep = cur.src.charCodeAt(cur.pos);
      if (sep === 125) {
        cur.pos += 1;
        break;
      }
      if (sep !== 44) {
        throw new ArtifactValidationError(`JSON 파싱 오류(위치 ${cur.pos}): ',' 또는 '}'가 필요합니다.`);
      }
      cur.pos += 1;
    }
    entries.sort((a, b) => compareCodePoints(a.key, b.key));
    return `{${entries.map((e) => `${e.rawKey}:${e.rawVal}`).join(',')}}`;
  }
  if (ch === 91) {
    // '['
    cur.pos += 1;
    skipWs(cur);
    if (cur.pos < cur.src.length && cur.src.charCodeAt(cur.pos) === 93) {
      cur.pos += 1;
      return '[]';
    }
    const items: string[] = [];
    while (true) {
      items.push(canonicalizeRawValue(cur, false, depth + 1));
      skipWs(cur);
      const sep = cur.src.charCodeAt(cur.pos);
      if (sep === 93) {
        cur.pos += 1;
        break;
      }
      if (sep !== 44) {
        throw new ArtifactValidationError(`JSON 파싱 오류(위치 ${cur.pos}): ',' 또는 ']'가 필요합니다.`);
      }
      cur.pos += 1;
    }
    return `[${items.join(',')}]`;
  }
  if (ch === 34) return readStringToken(cur);
  if (cur.src.startsWith('true', cur.pos)) {
    cur.pos += 4;
    return 'true';
  }
  if (cur.src.startsWith('false', cur.pos)) {
    cur.pos += 5;
    return 'false';
  }
  if (cur.src.startsWith('null', cur.pos)) {
    cur.pos += 4;
    return 'null';
  }
  if (ch === 45 || (ch >= 48 && ch <= 57)) {
    return readNumberToken(cur);
  }
  throw new ArtifactValidationError(`JSON 파싱 오류(위치 ${cur.pos}): 예기치 않은 토큰입니다.`);
}

/**
 * 원문 JSON 문자열에서 숫자 리터럴 토큰(`1.0`, `1e-05` 등)을 무손실 보존한 채
 * 키 정렬·공백 제거·최상위 `artifactId` 제외 정규 JSON과 `artifactId`를 추출한다.
 *
 * 원문이 Python 정규 표기(`ensure_ascii=False`, `repr(float)`)일 때만 Python 해시와 일치한다.
 */
export function canonicalizeRawArtifactJson(rawJson: string): {
  readonly canonical: string;
  readonly artifactId: string | null;
} {
  assertWithinMaxArtifactBytes(rawJson);
  const cur: RawJsonCursor = { src: rawJson, pos: 0, extractedArtifactId: null };
  skipWs(cur);
  if (cur.pos >= cur.src.length || cur.src.charCodeAt(cur.pos) !== 123) {
    throw new ArtifactValidationError('JSON 파싱 오류: 아티팩트 루트는 JSON 객체여야 합니다.');
  }
  const canonical = canonicalizeRawValue(cur, true, 0);
  skipWs(cur);
  if (cur.pos !== cur.src.length) {
    throw new ArtifactValidationError(`JSON 파싱 오류(위치 ${cur.pos}): 루트 객체 뒤에 불필요한 문자가 있습니다.`);
  }
  return { canonical, artifactId: cur.extractedArtifactId };
}

/**
 * 원문 JSON 문자열로부터 `artifactId` SHA-256을 계산한다(숫자 리터럴 토큰 무손실 보존).
 */
export function computeArtifactIdFromJson(rawJson: string): string {
  const { canonical } = canonicalizeRawArtifactJson(rawJson);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * 원문 JSON 문자열의 `artifactId` 무결성을 숫자 리터럴 토큰 무손실 방식으로 검증한다.
 */
export function verifyArtifactJsonIntegrity(rawJson: string): ArtifactIntegrityResult {
  const { canonical, artifactId } = canonicalizeRawArtifactJson(rawJson);
  const actual = createHash('sha256').update(canonical, 'utf8').digest('hex');
  const valid = artifactId !== null && SHA256_HEX_RE.test(artifactId) && artifactId === actual;
  return { valid, expected: artifactId, actual };
}

/**
 * 원문 JSON으로부터 무결성·스키마·객체 경로 재검증을 모두 통과한 `AiAlphaModelArtifactV1`을 반환한다 (PR #504 M7 단일 진입점).
 *
 * 1. 크기 상한(`MAX_ARTIFACT_JSON_BYTES`)·깊이·중복 키·`__proto__` 키 거부·원문 SHA-256 `artifactId` 검증
 * 2. `JSON.parse` 및 `parseAiAlphaArtifactV1` 스키마·교차 정합성 검증
 * 3. 파싱된 객체 경로 `verifyArtifactIntegrity` 재검증 (알 수 없는 키 드롭·변조 차단)
 */
export function loadVerifiedAiAlphaArtifact(rawJson: string): AiAlphaModelArtifactV1 {
  const rawCheck = verifyArtifactJsonIntegrity(rawJson);
  if (!rawCheck.valid) {
    throw new ArtifactValidationError(
      `원문 JSON 무결성 검증 실패(expected=${String(rawCheck.expected)}, actual=${rawCheck.actual}).`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new ArtifactValidationError('JSON.parse에 실패했습니다.');
  }
  const artifact = parseAiAlphaArtifactV1(parsed);
  if (!verifyArtifactIntegrity(artifact)) {
    throw new ArtifactValidationError(
      `파싱 객체 경로 무결성 재검증 실패(artifactId=${artifact.artifactId}).`,
    );
  }
  return artifact;
}
