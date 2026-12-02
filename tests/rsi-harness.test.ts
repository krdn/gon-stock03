/**
 * gon-stock03 RSI 무인 등반 하네스 · 봉인 데이터 내보내기 · 공개 저장소 위생 계약 테스트 (`tests/rsi-harness.test.ts`).
 *
 * CI 독립성 원칙:
 * - GitHub Actions CI에는 외부 `gon-orca-bots` 런타임이 설치되어 있지 않으므로 모든 계약 검증을
 *   자체 구현으로 100% 독립 수행한다.
 * - 로컬 환경에 `gon-orca-bots` 모듈이 존재하면 추가로 실모듈(`parseProgramMarkdown`, `parseStrictEvaluationJson`)
 *   교차 대조까지 수행하되, 미존재 시 skip하지 않고 자체 검증 전 항목이 항상 실행·통과된다.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parseAst } from 'vite';
import {
  METRIC_VECTOR_WEIGHTS,
  canonicalizeGenome,
  computeGenomeId,
  evaluatePromotionGuard,
  validateStrategyGenome,
  type StrategyGenomeV1,
} from '../shared/quant/index.ts';
import {
  assertOutsideGitRepository,
  exportSyntheticHoldout,
  ResearchExportError,
} from '../scripts/research-export.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const RSI_DIR = path.join(REPO_ROOT, 'rsi');
const PROGRAM_MD_PATH = path.join(RSI_DIR, 'program.md');
const CANDIDATE_PATH = path.join(RSI_DIR, 'candidate.json');
const SEEDS_DIR = path.join(RSI_DIR, 'seeds');
const EVAL_DIR = path.join(RSI_DIR, 'eval');
const QUANT_DIR = path.join(REPO_ROOT, 'shared', 'quant');
const EXPORT_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'research-export.ts');

const EXPECTED_METRIC_IDS = [
  'dsrQuality',
  'netEdgeQuality',
  'tailRiskQuality',
  'stressRobustQuality',
  'stabilityQuality',
  'activityParsimonyQuality',
] as const;

const EXPECTED_SEED_FILES = [
  'seed-unconstrained-baseline.json',
  'seed-donchian.json',
  'seed-rsi2.json',
  'seed-ts-momentum.json',
  'seed-zscore.json',
  'seed-ibs.json',
  'seed-ensemble.json',
] as const;

const LOCAL_ORCA_BOTS_SRC = '/home/gon/orca/projects/gon-orca-bots/src';

type AstNode = { type: string; [key: string]: unknown };

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Record<string, unknown>).type === 'string'
  );
}

function walkAst(node: unknown, visit: (n: AstNode) => void): void {
  if (!isAstNode(node)) return;
  visit(node);
  for (const val of Object.values(node)) {
    if (Array.isArray(val)) {
      for (const item of val) walkAst(item, visit);
    } else if (isAstNode(val)) {
      walkAst(val, visit);
    }
  }
}

function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * `rsi-program/1` 독립 계약 파서(CI 독립 검증용).
 * YAML frontmatter 금지, 단일 표준 ```json 펜스, 동일 객체 중복 키 금지, 허용 키 스키마를 검증한다.
 */
function parseAndValidateProgramMdStandalone(rawMarkdown: string): {
  contract: Record<string, any>;
  instructions: string;
} {
  const normalized = rawMarkdown.replace(/\r\n/g, '\n');
  assert.ok(Buffer.byteLength(normalized, 'utf8') > 0, 'program.md가 비어 있으면 안 됩니다.');
  assert.ok(Buffer.byteLength(normalized, 'utf8') <= 64 * 1024, 'program.md는 64KiB 이하이어야 합니다.');
  assert.equal(/^---[ \t]*(?:\n|$)/.test(normalized), false, 'YAML frontmatter(---)는 금지됩니다.');

  const lines = normalized.split('\n');
  const blocks: Array<{
    fenceChar: string;
    lang: string;
    extraInfo: string;
    body: string;
    startOffset: number;
    endOffset: number;
  }> = [];

  let offset = 0;
  let open: {
    fenceChar: string;
    fenceLen: number;
    lang: string;
    extraInfo: string;
    bodyLines: string[];
    startOffset: number;
  } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const step = line.length + (i < lines.length - 1 ? 1 : 0);
    if (!open) {
      const m = line.match(/^ {0,3}(`{3,}|~{3,})([^\n]*)$/);
      if (m) {
        const marker = m[1];
        const rawInfo = (m[2] || '').trim();
        const parts = rawInfo.split(/\s+/).filter(Boolean);
        open = {
          fenceChar: marker[0],
          fenceLen: marker.length,
          lang: (parts[0] || '').toLowerCase(),
          extraInfo: parts.slice(1).join(' '),
          bodyLines: [],
          startOffset: offset,
        };
      }
    } else {
      const closeRe = new RegExp(`^ {0,3}${open.fenceChar}{${open.fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        blocks.push({
          fenceChar: open.fenceChar,
          lang: open.lang,
          extraInfo: open.extraInfo,
          body: open.bodyLines.join('\n'),
          startOffset: open.startOffset,
          endOffset: offset + step,
        });
        open = null;
      } else {
        open.bodyLines.push(line);
      }
    }
    offset += step;
  }

  assert.equal(open, null, '닫히지 않은 코드펜스가 있습니다.');
  const jsonBlocks = blocks.filter(
    (b) => b.lang === 'json' || b.lang === 'jsonc' || b.lang.startsWith('json'),
  );
  assert.equal(jsonBlocks.length, 1, `JSON 코드펜스는 정확히 1개여야 합니다(현재 ${jsonBlocks.length}개).`);

  const target = jsonBlocks[0];
  assert.equal(target.fenceChar, '`', '~~~json 대신 표준 ```json 코드펜스를 사용해야 합니다.');
  assert.equal(target.lang, 'json', '언어 태그는 정확히 json이어야 합니다.');
  assert.equal(target.extraInfo, '', '```json 뒤에 추가 info 문자열이 없어야 합니다.');

  // 정적 스캐너로 동일 객체 스코프 내 중복 JSON 키 탐지
  const stack: Array<{ type: 'obj' | 'arr'; keys: Set<string>; expectingKey: boolean; lastStr: string | null }> = [];
  let idx = 0;
  const text = target.body;
  while (idx < text.length) {
    const ch = text[idx];
    if (/\s/.test(ch)) {
      idx += 1;
      continue;
    }
    if (ch === '{') {
      stack.push({ type: 'obj', keys: new Set(), expectingKey: true, lastStr: null });
      idx += 1;
      continue;
    }
    if (ch === '[') {
      stack.push({ type: 'arr', keys: new Set(), expectingKey: false, lastStr: null });
      idx += 1;
      continue;
    }
    if (ch === '}' || ch === ']') {
      stack.pop();
      idx += 1;
      continue;
    }
    if (ch === ',') {
      const top = stack[stack.length - 1];
      if (top && top.type === 'obj') {
        top.expectingKey = true;
        top.lastStr = null;
      }
      idx += 1;
      continue;
    }
    if (ch === ':') {
      const top = stack[stack.length - 1];
      if (top && top.type === 'obj' && top.expectingKey && top.lastStr !== null) {
        assert.equal(top.keys.has(top.lastStr), false, `중복 JSON 키 감지: ${top.lastStr}`);
        top.keys.add(top.lastStr);
        top.expectingKey = false;
        top.lastStr = null;
      }
      idx += 1;
      continue;
    }
    if (ch === '"') {
      let rawStr = '';
      idx += 1;
      while (idx < text.length) {
        const c = text[idx];
        if (c === '\\') {
          rawStr += text.slice(idx, idx + 2);
          idx += 2;
          continue;
        }
        if (c === '"') {
          idx += 1;
          break;
        }
        rawStr += c;
        idx += 1;
      }
      const top = stack[stack.length - 1];
      if (top && top.type === 'obj' && top.expectingKey) {
        top.lastStr = JSON.parse(`"${rawStr}"`);
      }
      continue;
    }
    idx += 1;
  }

  const contract = JSON.parse(target.body) as Record<string, any>;
  const instructions = (
    normalized.slice(0, target.startOffset) + normalized.slice(target.endOffset)
  ).trim();
  return { contract, instructions };
}

/**
 * AST(`vite` `parseAst`)로 모듈의 모든 정적·동적 상대 import/export 경로를 재귀 수집한다.
 */
function collectRelativeImportGraphAst(entryFiles: readonly string[]): Set<string> {
  const visited = new Set<string>();
  const queue = entryFiles.map((f) => path.resolve(f));

  while (queue.length > 0) {
    const file = queue.shift()!;
    if (visited.has(file)) continue;
    assert.ok(existsSync(file), `상대 import 대상 파일이 존재하지 않습니다: ${file}`);
    visited.add(file);

    if (file.endsWith('.json')) continue;

    const source = readFileSync(file, 'utf8');
    const lang = file.endsWith('.ts') ? 'ts' : 'js';
    const ast = parseAst(source, { lang }) as unknown as AstNode;
    const relSpecs: string[] = [];

    walkAst(ast, (node) => {
      if (
        node.type === 'ImportDeclaration' ||
        node.type === 'ExportNamedDeclaration' ||
        node.type === 'ExportAllDeclaration'
      ) {
        const src = node.source as AstNode | undefined;
        if (src && typeof src.value === 'string' && src.value.startsWith('.')) {
          relSpecs.push(src.value);
        }
      } else if (node.type === 'ImportExpression') {
        const src = node.source as AstNode | undefined;
        if (src?.type === 'Literal' && typeof src.value === 'string' && src.value.startsWith('.')) {
          relSpecs.push(src.value);
        }
      }
    });

    for (const spec of relSpecs) {
      const target = path.resolve(path.dirname(file), spec);
      assert.ok(
        existsSync(target) && statSync(target).isFile(),
        `${path.relative(REPO_ROOT, file)}: 상대 import '${spec}' 해석 실패`,
      );
      if (!visited.has(target)) {
        queue.push(target);
      }
    }
  }

  return visited;
}

/**
 * `rsi/program.md`의 `frozen.repoPaths` 파일들만 복사한 무 `node_modules` 격리 평가 스냅샷 디렉터리를 구성한다.
 */
function createIsolatedFrozenEvalSnapshot(frozenRepoPaths: readonly string[]): string {
  const snapDir = mkdtempSync(path.join(tmpdir(), 'gon-stock03-rsi-eval-snap-'));
  for (const relPath of frozenRepoPaths) {
    const srcAbs = path.join(REPO_ROOT, relPath);
    const dstAbs = path.join(snapDir, relPath);
    assert.ok(existsSync(srcAbs), `동결 경로 파일이 존재하지 않습니다: ${relPath}`);
    mkdirSync(path.dirname(dstAbs), { recursive: true });
    copyFileSync(srcAbs, dstAbs);
  }
  return snapDir;
}

/**
 * 호스트 캡처 JSON(`{ exitCode, signal, timedOut, truncated, durationMs, stdout, stderr }`)을 생성한다.
 */
function writeCaptureEnvelope(
  dir: string,
  fileName: string,
  subjectStdout: string,
  overrides: Partial<{
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    truncated: boolean;
    stderr: string;
  }> = {},
): string {
  const outPath = path.join(dir, fileName);
  const payload = {
    exitCode: overrides.exitCode !== undefined ? overrides.exitCode : 0,
    signal: overrides.signal !== undefined ? overrides.signal : null,
    timedOut: overrides.timedOut ?? false,
    truncated: overrides.truncated ?? false,
    durationMs: 12.5,
    stdout: subjectStdout,
    stderr: overrides.stderr ?? '',
  };
  writeFileSync(outPath, `${JSON.stringify(payload)}\n`, 'utf8');
  return outPath;
}

/**
 * 임의 게놈 객체에 대해 `subject.mjs` 표준 출력 JSON 문자열을 생성한다.
 */
function formatSubjectPayloadForGenome(genome: StrategyGenomeV1): string {
  const canonicalJson = canonicalizeGenome(genome);
  const genomeId = computeGenomeId(genome);
  const digestSha256 = sha256Hex(canonicalJson);
  return JSON.stringify({
    schemaVersion: 'rsi-subject/1',
    genome,
    canonicalJson,
    genomeId,
    digestSha256,
  });
}

test('1. rsi/program.md는 rsi-program/1 단일 JSON 펜스·허용/금지 키·예산·2단계 평가·antiBloat 계약을 만족한다', async () => {
  const raw = readFileSync(PROGRAM_MD_PATH, 'utf8');
  const { contract, instructions } = parseAndValidateProgramMdStandalone(raw);

  assert.ok(instructions.length > 0, 'program.md 변이 지시문 본문이 비어 있으면 안 됩니다.');

  const allowedTopKeys = new Set([
    'schemaVersion',
    'project',
    'objective',
    'scope',
    'budget',
    'mutation',
    'evaluation',
    'frozen',
    'antiBloat',
    'lineage',
  ]);
  for (const key of Object.keys(contract)) {
    assert.ok(allowedTopKeys.has(key), `알 수 없는 최상위 계약 키: ${key}`);
  }

  assert.equal(contract.schemaVersion, 'rsi-program/1');
  assert.equal(contract.project, 'krdn/gon-stock03');
  assert.equal(typeof contract.objective, 'string');
  assert.ok(contract.objective.trim().length > 10);

  // scope 검증
  assert.deepEqual(contract.scope.allowedPatterns, ['^rsi/candidate\\.json$']);
  const requiredForbidden = [
    '^server/',
    '^src/',
    '^shared/',
    '^tests/',
    '^scripts/',
    '^rsi/eval/',
    '^rsi/seeds/',
    '^docs/',
    '^package(?:-lock)?\\.json$',
  ];
  for (const pat of requiredForbidden) {
    assert.ok(
      contract.scope.extraForbiddenPatterns.includes(pat),
      `extraForbiddenPatterns에 '${pat}'가 누락되었습니다.`,
    );
  }

  // budget 검증
  assert.deepEqual(contract.budget, {
    maxIterations: 12,
    maxWallTimeMs: 900000,
    maxConsecutiveReverts: 4,
    maxConsecutiveErrors: 2,
    maxHoldoutQueries: 8,
    minImprovement: 0.25,
    holdoutTolerance: 0,
    cumulativeHoldoutTolerance: 0,
  });

  // mutation 검증
  assert.equal(contract.mutation.adapter, 'patch-json');
  assert.deepEqual(contract.mutation.argv, ['node', '--no-warnings', '{EVAL_DIR}/rsi/eval/propose.mjs']);
  assert.equal(contract.mutation.network, 'none');
  assert.deepEqual(contract.mutation.passEnv, []);

  // evaluation 2단계 분리 및 금지 플레이스홀더 검증
  assert.equal(contract.evaluation.train.argv, undefined, '단일 argv 평가는 금지됩니다.');
  assert.equal(contract.evaluation.holdout.argv, undefined, '단일 argv 평가는 금지됩니다.');
  assert.deepEqual(contract.evaluation.train.subject.argv, [
    'node',
    '--no-warnings',
    '{EVAL_DIR}/rsi/eval/subject.mjs',
  ]);
  assert.deepEqual(contract.evaluation.train.scorer.argv, [
    'node',
    '--no-warnings',
    '{EVAL_DIR}/rsi/eval/scorer.mjs',
    '{CAPTURE_FILE}',
  ]);
  assert.deepEqual(contract.evaluation.holdout.subject.argv, [
    'node',
    '--no-warnings',
    '{EVAL_DIR}/rsi/eval/subject.mjs',
  ]);
  assert.deepEqual(contract.evaluation.holdout.scorer.argv, [
    'node',
    '--no-warnings',
    '{EVAL_DIR}/rsi/eval/scorer.mjs',
    '{CAPTURE_FILE}',
    '{HOLDOUT_DIR}',
  ]);

  for (const splitSpec of [contract.evaluation.train, contract.evaluation.holdout]) {
    for (const arg of splitSpec.subject.argv as string[]) {
      assert.equal(arg.includes('{HOLDOUT_DIR}'), false);
      assert.equal(arg.includes('{CAPTURE_FILE}'), false);
    }
  }

  assert.deepEqual(contract.evaluation.metricIds, [...EXPECTED_METRIC_IDS]);
  assert.equal(contract.evaluation.requireDeterministicGain, true);
  assert.equal(contract.evaluation.noiseRuns, 1);

  assert.deepEqual(contract.antiBloat, {
    maxNetAddedLines: 120,
    maxNetAddedBytes: 16384,
  });

  // 로컬 환경에 gon-orca-bots가 설치되어 있으면 실모듈 parseProgramMarkdown 교차 검증도 함께 수행
  const localParserPath = path.join(LOCAL_ORCA_BOTS_SRC, 'rsi-program.mjs');
  if (existsSync(localParserPath)) {
    const mod = await import(pathToFileURL(localParserPath).href);
    const official = mod.parseProgramMarkdown(raw);
    assert.equal(official.contract.schemaVersion, 'rsi-program/1');
    assert.equal(official.contract.project, 'krdn/gon-stock03');
    assert.deepEqual(official.contract.evaluation.metricIds, [...EXPECTED_METRIC_IDS]);
  }
});

test('2. program.md frozen.repoPaths는 rsi/eval/*.mjs 및 shared/quant/*.ts의 AST 전체 상대 import 폐포·package.json·시드 전수를 누락 없이 포함한다', () => {
  const raw = readFileSync(PROGRAM_MD_PATH, 'utf8');
  const { contract } = parseAndValidateProgramMdStandalone(raw);
  const frozenList: string[] = contract.frozen?.repoPaths ?? [];
  const frozenSet = new Set(frozenList);

  assert.equal(frozenSet.size, frozenList.length, 'frozen.repoPaths에 중복 항목이 없어야 합니다.');
  assert.ok(frozenSet.has('package.json'), 'package.json이 frozen.repoPaths에 포함되어야 합니다.');

  const evalScripts = readdirSync(EVAL_DIR)
    .filter((f) => f.endsWith('.mjs'))
    .map((f) => path.join(EVAL_DIR, f))
    .sort();
  assert.equal(evalScripts.length, 3, 'rsi/eval/에는 3개(.mjs) 스크립트가 존재해야 합니다.');

  const quantFiles = readdirSync(QUANT_DIR)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))
    .map((f) => path.join(QUANT_DIR, f))
    .sort();
  assert.equal(quantFiles.length, 12, 'shared/quant/에는 정확히 12개의 .ts 모듈이 존재해야 합니다.');

  const seedFiles = readdirSync(SEEDS_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => path.join(SEEDS_DIR, f))
    .sort();
  assert.equal(seedFiles.length, 7, 'rsi/seeds/에는 정확히 7개의 시드 JSON이 존재해야 합니다.');

  // AST 기반 전체 상대 import 그래프 재귀 수집
  const closureAbs = collectRelativeImportGraphAst([...evalScripts, ...quantFiles]);
  const missingFromFrozen: string[] = [];

  for (const absPath of closureAbs) {
    const rel = path.relative(REPO_ROOT, absPath).replaceAll('\\', '/');
    if (!frozenSet.has(rel)) {
      missingFromFrozen.push(rel);
    }
  }
  for (const absPath of [...quantFiles, ...evalScripts, ...seedFiles]) {
    const rel = path.relative(REPO_ROOT, absPath).replaceAll('\\', '/');
    if (!frozenSet.has(rel)) {
      missingFromFrozen.push(rel);
    }
  }

  assert.deepEqual(
    missingFromFrozen,
    [],
    `frozen.repoPaths에서 누락된 의존 파일이 발견되었습니다: ${missingFromFrozen.join(', ')}`,
  );
});

test('3. rsi/seeds/*.json 7종 및 rsi/candidate.json은 모두 StrategyGenomeV1 유효·내용주소 ID 일치·초기 unconstrained=true를 만족한다', () => {
  const actualSeedFiles = readdirSync(SEEDS_DIR).filter((f) => f.endsWith('.json')).sort();
  assert.deepEqual(actualSeedFiles, [...EXPECTED_SEED_FILES].sort());

  for (const fileName of EXPECTED_SEED_FILES) {
    const absPath = path.join(SEEDS_DIR, fileName);
    const parsed = JSON.parse(readFileSync(absPath, 'utf8'));
    const validation = validateStrategyGenome(parsed);
    assert.equal(
      validation.ok,
      true,
      `${fileName} 검증 실패: ${validation.ok ? '' : validation.errors.join('; ')}`,
    );
    if (validation.ok) {
      assert.equal(validation.genome.id, computeGenomeId(validation.genome), `${fileName} id 해시 불일치`);
    }
  }

  const baselineSeed = JSON.parse(
    readFileSync(path.join(SEEDS_DIR, 'seed-unconstrained-baseline.json'), 'utf8'),
  );
  assert.equal(baselineSeed.risk.unconstrained, true);
  assert.deepEqual(baselineSeed.risk.rules, []);

  const candidate = JSON.parse(readFileSync(CANDIDATE_PATH, 'utf8'));
  const candValidation = validateStrategyGenome(candidate);
  assert.equal(
    candValidation.ok,
    true,
    `rsi/candidate.json 검증 실패: ${candValidation.ok ? '' : candValidation.errors.join('; ')}`,
  );
  if (candValidation.ok) {
    assert.equal(candValidation.genome.id, computeGenomeId(candValidation.genome));
    assert.equal(candValidation.genome.risk.unconstrained, true);
    assert.deepEqual(candValidation.genome.risk.rules, []);
    assert.equal(candValidation.genome.id, baselineSeed.id);
  }
});

test('4. subject.mjs는 train/holdout 양 split에서 동일한 정규화 게놈·digestSha256을 출력하고 holdout 경로를 미참조한다', () => {
  const subjectSource = readFileSync(path.join(EVAL_DIR, 'subject.mjs'), 'utf8');
  const subjectAst = parseAst(subjectSource, { lang: 'js' }) as unknown as AstNode;
  const forbiddenSubjectTokens = [
    'HOLDOUT_DIR',
    'CAPTURE_FILE',
    'RSI_SUBJECT_CAPTURE_FILE',
    'holdout-benchmark.json',
  ];
  walkAst(subjectAst, (node) => {
    if (node.type === 'Literal' && typeof node.value === 'string') {
      for (const tok of forbiddenSubjectTokens) {
        assert.equal(node.value.includes(tok), false, `subject.mjs 문자열 리터럴에 금지 토큰('${tok}') 포함`);
      }
    } else if (node.type === 'Identifier' && typeof node.name === 'string') {
      for (const tok of forbiddenSubjectTokens) {
        assert.equal(node.name.includes(tok), false, `subject.mjs 식별자에 금지 토큰('${tok}') 포함`);
      }
    }
  });

  const runSubject = (split: 'train' | 'holdout') =>
    execFileSync(process.execPath, ['--no-warnings', path.join(EVAL_DIR, 'subject.mjs')], {
      cwd: REPO_ROOT,
      env: { PATH: process.env.PATH ?? '', RSI_SPLIT: split, RSI_EVAL_STAGE: 'subject' },
      encoding: 'utf8',
      timeout: 15_000,
    }).trim();

  const trainOut = runSubject('train');
  const holdoutOut = runSubject('holdout');
  assert.equal(trainOut, holdoutOut, 'subject.mjs 출력은 train/holdout 양 split에서 바이트 단위로 동일해야 합니다.');

  const parsed = JSON.parse(trainOut);
  assert.equal(parsed.schemaVersion, 'rsi-subject/1');
  const validation = validateStrategyGenome(parsed.genome);
  assert.equal(validation.ok, true);
  if (validation.ok) {
    const expectedCanonical = canonicalizeGenome(validation.genome);
    assert.equal(parsed.canonicalJson, expectedCanonical);
    assert.equal(parsed.genomeId, computeGenomeId(validation.genome));
    assert.equal(parsed.digestSha256, sha256Hex(expectedCanonical));
  }
});

test('5. scorer.mjs는 node_modules·워크트리 없는 동결 스냅샷에서 train·holdout 양 split을 격리 채점하며 6대 키·결정론 점수 계약을 만족한다', async () => {
  // 동결 부트스트랩 fd 3 전송 보호: scorer.mjs AST에서 process.exit(...) 직접 호출 금지 확인
  const scorerSource = readFileSync(path.join(EVAL_DIR, 'scorer.mjs'), 'utf8');
  const scorerAst = parseAst(scorerSource, { lang: 'js' }) as unknown as AstNode;
  let hasProcessExitCall = false;
  walkAst(scorerAst, (node) => {
    if (node.type === 'CallExpression' && isAstNode(node.callee) && node.callee.type === 'MemberExpression') {
      const obj = node.callee.object as AstNode | undefined;
      const prop = node.callee.property as AstNode | undefined;
      if (obj?.type === 'Identifier' && obj.name === 'process' && prop?.type === 'Identifier' && prop.name === 'exit') {
        hasProcessExitCall = true;
      }
    }
  });
  assert.equal(hasProcessExitCall, false, 'scorer.mjs는 조기 process.exit()을 호출할 수 없습니다.');

  const { contract } = parseAndValidateProgramMdStandalone(readFileSync(PROGRAM_MD_PATH, 'utf8'));
  const evalSnapDir = createIsolatedFrozenEvalSnapshot(contract.frozen.repoPaths);
  const workTmpDir = mkdtempSync(path.join(tmpdir(), 'gon-stock03-rsi-scorer-io-'));
  const sealedHoldoutDir = path.join(workTmpDir, 'sealed-holdout');

  try {
    assert.equal(existsSync(path.join(evalSnapDir, 'node_modules')), false, '동결 스냅샷에 node_modules가 없어야 합니다.');

    // 외부 봉인 Holdout 벤치마크 생성
    const exportSummary = exportSyntheticHoldout({ outDir: sealedHoldoutDir });
    assert.equal(exportSummary.tradingDays, 500);

    // Stage 1: 동결 스냅샷의 subject.mjs 실행 -> 캡처 파일 저장
    const subjStdout = execFileSync(
      process.execPath,
      ['--no-warnings', path.join(evalSnapDir, 'rsi/eval/subject.mjs')],
      {
        cwd: REPO_ROOT,
        env: { PATH: process.env.PATH ?? '', RSI_SPLIT: 'train', RSI_EVAL_STAGE: 'subject' },
        encoding: 'utf8',
        timeout: 15_000,
      },
    );
    const captureFile = writeCaptureEnvelope(workTmpDir, 'capture.json', subjStdout);

    // Stage 2-A: train split 무워크트리(cwd=/tmp) 채점
    const trainStdout = execFileSync(
      process.execPath,
      ['--no-warnings', path.join(evalSnapDir, 'rsi/eval/scorer.mjs'), captureFile],
      {
        cwd: tmpdir(),
        env: {
          PATH: process.env.PATH ?? '',
          RSI_SPLIT: 'train',
          RSI_EVAL_STAGE: 'scorer',
          RSI_SUBJECT_CAPTURE_FILE: captureFile,
        },
        encoding: 'utf8',
        timeout: 60_000,
      },
    ).trim();

    // Stage 2-B: holdout split 무워크트리(cwd=/tmp) 채점
    const holdoutStdout = execFileSync(
      process.execPath,
      ['--no-warnings', path.join(evalSnapDir, 'rsi/eval/scorer.mjs'), captureFile, sealedHoldoutDir],
      {
        cwd: tmpdir(),
        env: {
          PATH: process.env.PATH ?? '',
          RSI_SPLIT: 'holdout',
          RSI_EVAL_STAGE: 'scorer',
          RSI_SUBJECT_CAPTURE_FILE: captureFile,
        },
        encoding: 'utf8',
        timeout: 60_000,
      },
    ).trim();

    for (const [label, rawJson] of [
      ['train', trainStdout],
      ['holdout', holdoutStdout],
    ] as const) {
      const res = JSON.parse(rawJson);
      assert.equal(res.hardGatesPassed, true, `${label} 기준선은 Hard Gate를 통과해야 합니다.`);
      assert.equal(res.totalScore, res.deterministicScore, `${label}: totalScore === deterministicScore`);
      assert.ok(res.totalScore > 0 && res.totalScore <= 100, `${label} 점수가 (0, 100] 범위여야 합니다.`);
      assert.deepEqual(Object.keys(res.metricVector).sort(), [...EXPECTED_METRIC_IDS].sort());
      assert.equal(res.components.length, 6);
      assert.equal(res.meta.nBudget, 72);
      assert.equal(res.meta.nCumulative, 72);

      let weightedSum = 0;
      for (const id of EXPECTED_METRIC_IDS) {
        const val = res.metricVector[id];
        assert.ok(typeof val === 'number' && val >= 0 && val <= 1, `${label}.${id} 범위 위반`);
        weightedSum += METRIC_VECTOR_WEIGHTS[id] * val;
      }
      assert.equal(res.totalScore, round4(100 * weightedSum), `${label} 가중합 점수 일치 검증`);

      // 로컬에 gon-orca-bots가 있으면 parseStrictEvaluationJson 교차 대조
      const localRunnerPath = path.join(LOCAL_ORCA_BOTS_SRC, 'rsi-runner.mjs');
      if (existsSync(localRunnerPath)) {
        const runnerMod = await import(pathToFileURL(localRunnerPath).href);
        const strictParsed = runnerMod.parseStrictEvaluationJson(rawJson, label);
        assert.equal(strictParsed.valid, true, `${label}: parseStrictEvaluationJson 실패`);
        assert.equal(strictParsed.totalScore, res.totalScore);
        assert.equal(strictParsed.deterministicScore, res.deterministicScore);
        assert.equal(strictParsed.hardGatesPassed, true);
      }
    }
  } finally {
    rmSync(evalSnapDir, { recursive: true, force: true });
    rmSync(workTmpDir, { recursive: true, force: true });
  }
});

test('6. Holdout manifest.json SHA-256 변조·데이터 변조·누락 시 scorer.mjs는 즉시 non-zero exit로 실패한다', () => {
  const workTmpDir = mkdtempSync(path.join(tmpdir(), 'gon-stock03-rsi-holdout-tamper-'));
  try {
    const subjStdout = execFileSync(
      process.execPath,
      ['--no-warnings', path.join(EVAL_DIR, 'subject.mjs')],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    const captureFile = writeCaptureEnvelope(workTmpDir, 'capture.json', subjStdout);

    // 케이스 A: manifest.json sha256 1글자 변조
    const dirA = path.join(workTmpDir, 'tamper-manifest');
    exportSyntheticHoldout({ outDir: dirA });
    const manifestPathA = path.join(dirA, 'manifest.json');
    chmodSync(manifestPathA, 0o600);
    const manifestA = JSON.parse(readFileSync(manifestPathA, 'utf8'));
    const flippedFirst = manifestA.sha256.startsWith('0') ? '1' : '0';
    manifestA.sha256 = `${flippedFirst}${manifestA.sha256.slice(1)}`;
    writeFileSync(manifestPathA, `${JSON.stringify(manifestA, null, 2)}\n`, 'utf8');

    const resA = spawnSync(
      process.execPath,
      ['--no-warnings', path.join(EVAL_DIR, 'scorer.mjs'), captureFile, dirA],
      {
        cwd: tmpdir(),
        env: { PATH: process.env.PATH ?? '', RSI_SPLIT: 'holdout', RSI_EVAL_STAGE: 'scorer' },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    assert.notEqual(resA.status, 0, 'SHA-256 변조 시 non-zero 종료가 필수입니다.');
    assert.ok(resA.stderr.includes('HOLDOUT_SHA256_MISMATCH'), `예상 오류 코드 누락: ${resA.stderr}`);

    // 케이스 B: manifest.json 삭제(누락)
    const dirB = path.join(workTmpDir, 'missing-manifest');
    exportSyntheticHoldout({ outDir: dirB });
    chmodSync(path.join(dirB, 'manifest.json'), 0o600);
    rmSync(path.join(dirB, 'manifest.json'));

    const resB = spawnSync(
      process.execPath,
      ['--no-warnings', path.join(EVAL_DIR, 'scorer.mjs'), captureFile, dirB],
      {
        cwd: tmpdir(),
        env: { PATH: process.env.PATH ?? '', RSI_SPLIT: 'holdout', RSI_EVAL_STAGE: 'scorer' },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    assert.notEqual(resB.status, 0, 'manifest.json 누락 시 non-zero 종료가 필수입니다.');

    // 케이스 C: holdout-benchmark.json 내용 변조
    const dirC = path.join(workTmpDir, 'tamper-data');
    exportSyntheticHoldout({ outDir: dirC });
    const dataPathC = path.join(dirC, 'holdout-benchmark.json');
    chmodSync(dataPathC, 0o600);
    writeFileSync(dataPathC, `${readFileSync(dataPathC, 'utf8')} `, 'utf8');

    const resC = spawnSync(
      process.execPath,
      ['--no-warnings', path.join(EVAL_DIR, 'scorer.mjs'), captureFile, dirC],
      {
        cwd: tmpdir(),
        env: { PATH: process.env.PATH ?? '', RSI_SPLIT: 'holdout', RSI_EVAL_STAGE: 'scorer' },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    assert.notEqual(resC.status, 0, 'holdout-benchmark.json 변조 시 non-zero 종료가 필수입니다.');

    // 케이스 D: {HOLDOUT_DIR} 인자 미전달
    const resD = spawnSync(
      process.execPath,
      ['--no-warnings', path.join(EVAL_DIR, 'scorer.mjs'), captureFile],
      {
        cwd: tmpdir(),
        env: { PATH: process.env.PATH ?? '', RSI_SPLIT: 'holdout', RSI_EVAL_STAGE: 'scorer' },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    assert.notEqual(resD.status, 0, 'holdout split에서 {HOLDOUT_DIR} 누락 시 non-zero 종료가 필수입니다.');
  } finally {
    rmSync(workTmpDir, { recursive: true, force: true });
  }
});

test('7. propose.mjs patch-json 프로토콜·중복 가설 회피·소진 종료 및 실제 scorer.mjs 기반 KEEP/REVERT 양방향 전이를 검증한다', () => {
  const workTmpDir = mkdtempSync(path.join(tmpdir(), 'gon-stock03-rsi-propose-'));
  const sealedHoldoutDir = path.join(workTmpDir, 'sealed-holdout');

  try {
    exportSyntheticHoldout({ outDir: sealedHoldoutDir });

    const baseUtf8 = readFileSync(CANDIDATE_PATH, 'utf8');
    const baseSha = sha256Hex(baseUtf8);
    const baseGenome = JSON.parse(baseUtf8) as StrategyGenomeV1;

    const invokePropose = (history: Array<Record<string, unknown>>, lowestId = 'tailRiskQuality') => {
      const stdinPayload = JSON.stringify({
        v: 1,
        iteration: history.length + 1,
        baselineTrainScore: 54.158,
        lowestComponents: [{ id: lowestId, normalizedScore: 0.45, weight: 0.2 }],
        history,
        instructions: '단일 가설 제안 테스트',
        files: [{ path: 'rsi/candidate.json', sha256: baseSha, utf8: baseUtf8 }],
      });
      const res = spawnSync(
        process.execPath,
        ['--no-warnings', path.join(EVAL_DIR, 'propose.mjs')],
        {
          cwd: tmpdir(),
          input: stdinPayload,
          encoding: 'utf8',
          timeout: 15_000,
        },
      );
      assert.equal(res.status, 0, `propose.mjs 실패: ${res.stderr}`);
      return JSON.parse(res.stdout.trim());
    };

    // 7-1) 첫 제안: unconstrained -> induced 적응형 가드레일 발견 및 beforeSha256·유효 게놈 검증
    const firstProposal = invokePropose([]);
    assert.equal(firstProposal.kind, 'patch');
    assert.equal(typeof firstProposal.hypothesis, 'string');
    assert.equal(firstProposal.edits.length, 1);
    assert.equal(firstProposal.edits[0].path, 'rsi/candidate.json');
    assert.equal(firstProposal.edits[0].beforeSha256, baseSha);

    const firstMutated = JSON.parse(firstProposal.edits[0].utf8) as StrategyGenomeV1;
    const firstCheck = validateStrategyGenome(firstMutated);
    assert.equal(firstCheck.ok, true);
    assert.equal(firstMutated.id, computeGenomeId(firstMutated));
    assert.equal(firstMutated.risk.unconstrained, false, '첫 제안은 무제한 상태에서 적응형 리스크 가드레일을 발견해야 합니다.');
    assert.ok(firstMutated.risk.rules.length >= 1);
    assert.equal(firstMutated.risk.rules[0].provenance.origin, 'induced');

    // 7-2) 반복 호출 시 중복 가설 회피 및 전체 가설 소진 시 { kind: "stop", hypothesis: null } 반환 검증
    const seenHypotheses = new Set<string>();
    const history: Array<Record<string, unknown>> = [];
    let stoppedCleanly = false;

    for (let step = 0; step < 40; step += 1) {
      const prop = invokePropose(history);
      if (prop.kind === 'stop') {
        assert.equal(prop.hypothesis, null);
        stoppedCleanly = true;
        break;
      }
      assert.equal(prop.kind, 'patch');
      assert.equal(seenHypotheses.has(prop.hypothesis), false, `중복 가설 반복 감지: ${prop.hypothesis}`);
      seenHypotheses.add(prop.hypothesis);

      const edit = prop.edits[0];
      assert.equal(edit.beforeSha256, baseSha);
      const parsedNext = JSON.parse(edit.utf8) as StrategyGenomeV1;
      const check = validateStrategyGenome(parsedNext);
      assert.equal(check.ok, true, `제안 게놈 검증 실패(${prop.hypothesis})`);
      assert.equal(parsedNext.id, computeGenomeId(parsedNext));

      history.push({
        iteration: step + 1,
        hypothesis: prop.hypothesis,
        changedFiles: ['rsi/candidate.json'],
        action: 'REVERT',
        reasonCode: 'INSUFFICIENT_IMPROVEMENT',
        trainDelta: -0.1,
      });
    }
    assert.equal(stoppedCleanly, true, '모든 가설 소진 후 kind="stop"으로 종료해야 합니다.');
    assert.ok(seenHypotheses.size >= 10, `충분한 탐색 가설 다양성 필요(현재 ${seenHypotheses.size}개).`);

    // 7-3) 실제 scorer.mjs 실행으로 KEEP(점수 상승 + Holdout 비회귀) 및 REVERT(점수 하락 + Hard Gate 실패) 양쪽 전이 검증
    const runScorerForGenome = (genome: StrategyGenomeV1, split: 'train' | 'holdout', name: string) => {
      const cap = writeCaptureEnvelope(workTmpDir, `cap-${name}-${split}.json`, formatSubjectPayloadForGenome(genome));
      const args = ['--no-warnings', path.join(EVAL_DIR, 'scorer.mjs'), cap];
      if (split === 'holdout') args.push(sealedHoldoutDir);
      const out = execFileSync(process.execPath, args, {
        cwd: tmpdir(),
        env: { PATH: process.env.PATH ?? '', RSI_SPLIT: split, RSI_EVAL_STAGE: 'scorer' },
        encoding: 'utf8',
        timeout: 60_000,
      }).trim();
      return JSON.parse(out);
    };

    const baseTrain = runScorerForGenome(baseGenome, 'train', 'base');
    const baseHoldout = runScorerForGenome(baseGenome, 'holdout', 'base');

    // KEEP 전이 후보: propose.mjs 첫 제안(적응형 vol_target(15%) 가드레일 유도)
    const keepTrain = runScorerForGenome(firstMutated, 'train', 'keep');
    const keepHoldout = runScorerForGenome(firstMutated, 'holdout', 'keep');
    assert.equal(keepTrain.hardGatesPassed, true);
    assert.equal(keepHoldout.hardGatesPassed, true);
    assert.ok(
      keepTrain.totalScore - baseTrain.totalScore >= 0.25,
      `KEEP 후보는 train 점수가 최소 0.25 이상 상승해야 합니다(base=${baseTrain.totalScore}, cand=${keepTrain.totalScore}).`,
    );
    assert.ok(
      keepHoldout.totalScore >= baseHoldout.totalScore,
      `KEEP 후보는 Holdout 비회귀(tolerance=0)를 만족해야 합니다(base=${baseHoldout.totalScore}, cand=${keepHoldout.totalScore}).`,
    );

    // REVERT 전이 후보 1 (점수 하락): seed-rsi2.json
    const degradedGenome = JSON.parse(readFileSync(path.join(SEEDS_DIR, 'seed-rsi2.json'), 'utf8')) as StrategyGenomeV1;
    const degradedTrain = runScorerForGenome(degradedGenome, 'train', 'degraded');
    assert.ok(
      degradedTrain.totalScore < baseTrain.totalScore,
      `열화 후보는 train 점수가 기준선보다 낮아야 합니다(base=${baseTrain.totalScore}, degraded=${degradedTrain.totalScore}).`,
    );

    // REVERT 전이 후보 2 (Hard Gate 실패): subject 실패 캡처 -> 6키 모두 0 + hardGatesPassed: false
    const failCap = writeCaptureEnvelope(workTmpDir, 'cap-fail.json', '', { exitCode: 1, stderr: 'invalid candidate' });
    const failOut = execFileSync(
      process.execPath,
      ['--no-warnings', path.join(EVAL_DIR, 'scorer.mjs'), failCap],
      {
        cwd: tmpdir(),
        env: { PATH: process.env.PATH ?? '', RSI_SPLIT: 'train', RSI_EVAL_STAGE: 'scorer' },
        encoding: 'utf8',
        timeout: 30_000,
      },
    ).trim();
    const failRes = JSON.parse(failOut);
    assert.equal(failRes.hardGatesPassed, false);
    assert.equal(failRes.totalScore, 0);
    assert.equal(failRes.deterministicScore, 0);
    assert.deepEqual(Object.keys(failRes.metricVector).sort(), [...EXPECTED_METRIC_IDS].sort());
    for (const id of EXPECTED_METRIC_IDS) {
      assert.equal(failRes.metricVector[id], 0);
    }
  } finally {
    rmSync(workTmpDir, { recursive: true, force: true });
  }
});

test('8. scripts/research-export.ts는 저장소 내부 경로를 FORBIDDEN_REPO_OUTPUT_DIR로 거부하고 외부 봉인(0700/0400)·SHA-256·readOnly SQLite 진단을 정확히 수행한다', () => {
  const workTmpDir = mkdtempSync(path.join(tmpdir(), 'gon-stock03-export-test-'));

  try {
    // 8-1) Git 저장소 내부 기존 하위 경로 거부
    assert.throws(
      () => assertOutsideGitRepository(path.join(REPO_ROOT, 'rsi')),
      (err: unknown) => err instanceof ResearchExportError && err.code === 'FORBIDDEN_REPO_OUTPUT_DIR',
    );

    // 8-2) Git 저장소 내부 미생성 중첩 하위 경로 거부
    const nonExistentRepoSub = path.join(REPO_ROOT, 'rsi', 'nonexistent-seal-dir', 'nested-child');
    assert.throws(
      () => assertOutsideGitRepository(nonExistentRepoSub),
      (err: unknown) => err instanceof ResearchExportError && err.code === 'FORBIDDEN_REPO_OUTPUT_DIR',
    );

    // CLI subprocess로도 FORBIDDEN_REPO_OUTPUT_DIR 즉시 거부 확인
    const cliReject = spawnSync(
      process.execPath,
      ['--no-warnings', EXPORT_SCRIPT_PATH, '--mode', 'synthetic-holdout', '--out-dir', nonExistentRepoSub],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    assert.notEqual(cliReject.status, 0);
    assert.ok(cliReject.stderr.includes('FORBIDDEN_REPO_OUTPUT_DIR'));
    assert.equal(existsSync(path.join(REPO_ROOT, 'rsi', 'nonexistent-seal-dir')), false);

    // 8-3) 외부 심볼릭 링크를 통한 저장소 내부 우회 거부
    const sneakySymlink = path.join(workTmpDir, 'link-to-repo');
    symlinkSync(REPO_ROOT, sneakySymlink);
    assert.throws(
      () => assertOutsideGitRepository(path.join(sneakySymlink, 'rsi', 'nested-via-link')),
      (err: unknown) => err instanceof ResearchExportError && err.code === 'FORBIDDEN_REPO_OUTPUT_DIR',
    );

    // 8-4) 외부 임시 디렉터리에서 CLI synthetic-holdout 생성·권한(0700/0400)·SHA-256 정합성 검증
    const extOutDir = path.join(workTmpDir, 'sealed-synth-out');
    const cliOk = spawnSync(
      process.execPath,
      ['--no-warnings', EXPORT_SCRIPT_PATH, '--mode', 'synthetic-holdout', '--out-dir', extOutDir],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    assert.equal(cliOk.status, 0, `synthetic-holdout 실패: ${cliOk.stderr}`);
    const summary = JSON.parse(cliOk.stdout.trim());
    assert.equal(summary.ok, true);
    assert.equal(summary.datasetKind, 'synthetic_regime_benchmark');
    assert.equal(summary.tradingDays, 500);
    assert.equal(summary.assetCount, 10);
    assert.ok(summary.unseenCodes.length >= 4);

    assert.equal(lstatSync(extOutDir).mode & 0o777, 0o700, '출력 디렉터리 권한은 0700이어야 합니다.');
    const dataFile = path.join(extOutDir, 'holdout-benchmark.json');
    const manifestFile = path.join(extOutDir, 'manifest.json');
    assert.equal(lstatSync(dataFile).mode & 0o777, 0o400, 'holdout-benchmark.json 권한은 0400이어야 합니다.');
    assert.equal(lstatSync(manifestFile).mode & 0o777, 0o400, 'manifest.json 권한은 0400이어야 합니다.');

    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    assert.equal(manifest.schemaVersion, 'research-sealed-manifest/1');
    assert.equal(manifest.fileName, 'holdout-benchmark.json');
    assert.equal(manifest.sha256, sha256Hex(readFileSync(dataFile)));

    // --force 없이 재실행 시 OUTPUT_ALREADY_EXISTS 거부
    const cliNoForce = spawnSync(
      process.execPath,
      ['--no-warnings', EXPORT_SCRIPT_PATH, '--mode', 'synthetic-holdout', '--out-dir', extOutDir],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    assert.notEqual(cliNoForce.status, 0);
    assert.ok(cliNoForce.stderr.includes('OUTPUT_ALREADY_EXISTS'));

    // --force 명시 시 안전 재생성 및 0400 유지
    const cliForce = spawnSync(
      process.execPath,
      ['--no-warnings', EXPORT_SCRIPT_PATH, '--mode', 'synthetic-holdout', '--out-dir', extOutDir, '--force'],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    assert.equal(cliForce.status, 0, `--force 재실행 실패: ${cliForce.stderr}`);
    assert.equal(lstatSync(dataFile).mode & 0o777, 0o400);
    assert.equal(lstatSync(manifestFile).mode & 0o777, 0o400);

    // 8-5) observed-export: 임시 SQLite 원장 readOnly 조회 + 표본 충분성(756일 대비) 진단 검증
    const tmpDbPath = path.join(workTmpDir, 'mock-workspace.sqlite');
    const db = new DatabaseSync(tmpDbPath);
    try {
      db.exec(`
        CREATE TABLE daily_runs (id TEXT PRIMARY KEY, body TEXT NOT NULL);
        CREATE TABLE daily_bars (run_id TEXT NOT NULL, date TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(run_id, date));
        CREATE TABLE market_instruments (code TEXT PRIMARY KEY, exchange TEXT NOT NULL, body TEXT NOT NULL);
      `);
      db.prepare('INSERT INTO market_instruments VALUES (?, ?, ?)').run(
        '005930',
        'KOSPI',
        JSON.stringify({ code: '005930', name: '테스트종목', exchange: 'KOSPI', kind: 'stock', sector: 'IT' }),
      );
      db.prepare('INSERT INTO daily_runs VALUES (?, ?)').run(
        'run-1',
        JSON.stringify({
          id: 'run-1',
          code: '005930',
          adjustment: 'adjusted',
          to: '20250228',
          startedAt: '2025-02-28T09:00:00Z',
          coverageComplete: true,
          quality: { state: 'passed' },
        }),
      );
      const insBar = db.prepare('INSERT INTO daily_bars VALUES (?, ?, ?)');
      const cursor = new Date('2025-01-02T00:00:00Z');
      let inserted = 0;
      while (inserted < 40) {
        if (cursor.getUTCDay() !== 0 && cursor.getUTCDay() !== 6) {
          const ymd = cursor.toISOString().slice(0, 10).replaceAll('-', '');
          const px = 70_000 + inserted * 100;
          insBar.run(
            'run-1',
            ymd,
            JSON.stringify({
              date: ymd,
              open: px,
              high: px + 500,
              low: px - 500,
              close: px + 200,
              volume: 1_000_000,
              code: '005930',
              adjustment: 'adjusted',
              source: 'kis-rest',
              collectedAt: '2025-02-28T09:00:00Z',
            }),
          );
          inserted += 1;
        }
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
    } finally {
      db.close();
    }

    const obsOutDir = path.join(workTmpDir, 'sealed-observed-out');
    const obsCli = spawnSync(
      process.execPath,
      ['--no-warnings', EXPORT_SCRIPT_PATH, '--mode', 'observed-export', '--db', tmpDbPath, '--out-dir', obsOutDir],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    assert.equal(obsCli.status, 0, `observed-export 실패: ${obsCli.stderr}`);
    const obsSummary = JSON.parse(obsCli.stdout.trim());
    assert.equal(obsSummary.ok, true);
    assert.equal(obsSummary.datasetKind, 'observed_daily_adjusted');
    assert.equal(obsSummary.tradingDays, 40);
    assert.equal(obsSummary.sampleSufficiency.requiredTradingDays, 756);
    assert.equal(obsSummary.sampleSufficiency.currentTradingDays, 40);
    assert.equal(obsSummary.sampleSufficiency.deficitToPromotion, 716);
    assert.equal(obsSummary.sampleSufficiency.status, 'INSUFFICIENT_DATA');
    assert.equal(obsSummary.sampleSufficiency.promotionEligibleBySampleSize, false);
    assert.equal(lstatSync(path.join(obsOutDir, 'observed-benchmark.json')).mode & 0o777, 0o400);
    assert.equal(lstatSync(path.join(obsOutDir, 'manifest.json')).mode & 0o777, 0o400);
    const obsManifest = JSON.parse(readFileSync(path.join(obsOutDir, 'manifest.json'), 'utf8'));
    assert.equal(
      obsManifest.sha256,
      sha256Hex(readFileSync(path.join(obsOutDir, 'observed-benchmark.json'))),
    );
  } finally {
    rmSync(workTmpDir, { recursive: true, force: true });
  }
});

test('9. synthetic_regime_benchmark 후보는 PromotionGuard에서 영구 거부되며 공개 저장소 추적 파일에 비공개 데이터·원장 0건이다', () => {
  const verdict = evaluatePromotionGuard({
    datasetKind: 'synthetic_regime_benchmark',
    tradingDays: 1_000,
    trainDays: 800,
    holdoutDays: 200,
    riskHalted: false,
    hardGatesPassed: true,
    dsrBudget: 0.99,
    dsrCumulative: 0.99,
    nBudget: 72,
    nCumulative: 72,
    oosPositiveFoldRatio: 0.85,
    independentRoundTrips: 40,
    distinctTradeDays: 80,
    timeWeightedExposure: 0.4,
    stress2xExpectedReturnPct: 18,
  });
  assert.equal(verdict.eligible, false);
  assert.ok(
    verdict.reasons.includes('SYNTHETIC_NOT_PROMOTABLE'),
    `SYNTHETIC_NOT_PROMOTABLE 누락: ${verdict.reasons.join(', ')}`,
  );

  // 공개 저장소 위생 가드: 비공개 연구 원장·봉인 홀드아웃·환경 비밀 파일 추적 0건
  const trackedRaw = execFileSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 10_000,
  });
  const trackedFiles = trackedRaw.split('\0').filter(Boolean);
  const forbiddenTracked = trackedFiles.filter(
    (rel) =>
      rel.startsWith('.local/') ||
      /\.sqlite(?:-(?:wal|shm))?$/i.test(rel) ||
      /(?:^|\/)holdout-benchmark\.json$/i.test(rel) ||
      /(?:^|\/)observed-benchmark\.json$/i.test(rel) ||
      (/(?:^|\/)\.env(?:\.|$)/.test(rel) && !rel.endsWith('.env.example')),
  );
  assert.deepEqual(
    forbiddenTracked,
    [],
    `공개 저장소에 비공개 파일이 추적되고 있습니다: ${forbiddenTracked.join(', ')}`,
  );
});
