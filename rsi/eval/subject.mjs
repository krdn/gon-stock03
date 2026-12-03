#!/usr/bin/env node
/**
 * gon-stock03 RSI 2단계 평가기 — Stage 1: 후보 직렬화·정규화 스크립트 (`rsi/eval/subject.mjs`).
 *
 * 보안·격리 계약:
 * - 읽기 전용 워크트리(process.cwd())의 `rsi/candidate.json`만 읽어 `shared/quant/genome.ts`로
 *   엄격 검증·정규화·내용 주소 해시(`genomeId`) 및 SHA-256 다이제스트를 산출한다.
 * - `{HOLDOUT_DIR}`·`{CAPTURE_FILE}` 및 채점 데이터셋을 절대 참조하지 않으며,
 *   `train`/`holdout` 양 split에서 완전히 동일한 정규화 출력 JSON 1개만 `stdout`으로 출력한다.
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  canonicalizeGenome,
  computeGenomeId,
  validateStrategyGenome,
} from '../../shared/quant/genome.ts';

/** `subject.mjs` 표준 출력 스키마 버전 */
export const SUBJECT_OUTPUT_SCHEMA_VERSION = 'rsi-subject/1';

/** 후보 게놈 파일의 저장소 상대 경로 */
export const CANDIDATE_REL_PATH = 'rsi/candidate.json';

/**
 * 심볼릭 링크를 따라가지 않고 정규 후보 파일 UTF-8 원문을 읽는다.
 * @param {string} filePath
 * @returns {string}
 */
function readRegularUtf8NoFollow(filePath) {
  const resolved = path.resolve(filePath);
  if (!existsSync(resolved)) {
    throw new Error(`후보 게놈 파일을 찾을 수 없습니다: ${CANDIDATE_REL_PATH}`);
  }
  const st = lstatSync(resolved);
  if (st.isSymbolicLink()) {
    throw new Error(`보안 차단: 심볼릭 링크 후보 파일은 허용되지 않습니다: ${CANDIDATE_REL_PATH}`);
  }
  if (!st.isFile()) {
    throw new Error(`보안 차단: 후보 경로가 일반 정규 파일이 아닙니다: ${CANDIDATE_REL_PATH}`);
  }
  return readFileSync(resolved, 'utf8');
}

/**
 * 워크트리 루트의 `rsi/candidate.json`을 검증·정규화해 단일 페이로드 객체로 반환한다.
 *
 * @param {{ worktreeDir?: string }} [options]
 * @returns {{
 *   schemaVersion: string,
 *   genome: Record<string, unknown>,
 *   canonicalJson: string,
 *   genomeId: string,
 *   digestSha256: string,
 * }}
 */
export function buildSubjectOutput(options = {}) {
  const worktreeDir = path.resolve(options.worktreeDir || process.cwd());
  const candidatePath = path.join(worktreeDir, 'rsi', 'candidate.json');
  const rawText = readRegularUtf8NoFollow(candidatePath);

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `rsi/candidate.json JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const validation = validateStrategyGenome(parsed);
  if (!validation.ok) {
    throw new Error(`StrategyGenomeV1 검증 실패: ${validation.errors.join('; ')}`);
  }

  const genome = validation.genome;
  const canonicalJson = canonicalizeGenome(genome);
  const genomeId = computeGenomeId(genome);
  if (genomeId !== genome.id) {
    throw new Error(`genomeId 불일치: expected=${genomeId}, actual=${genome.id}`);
  }
  const digestSha256 = createHash('sha256').update(canonicalJson, 'utf8').digest('hex');

  return {
    schemaVersion: SUBJECT_OUTPUT_SCHEMA_VERSION,
    genome,
    canonicalJson,
    genomeId,
    digestSha256,
  };
}

/**
 * `subject.mjs` CLI 진입점.
 * 정상 종료 시 `process.exit(0)`을 직접 호출하지 않고 자연 반환한다.
 */
export function main() {
  try {
    const payload = buildSubjectOutput({ worktreeDir: process.cwd() });
    console.log(JSON.stringify(payload));
  } catch (err) {
    console.error(`[rsi/subject] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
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
