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
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parseAst } from 'vite';
import {
  METRIC_VECTOR_WEIGHTS,
  canonicalizeGenome,
  computeGenomeId,
  computeUniverseDatasetSha,
  createHoldoutBenchmarkUniverse,
  createTrainBenchmarkUniverse,
  evaluatePromotionGuard,
  validateStrategyGenome,
  type StrategyGenomeV1,
  type UniverseSeries,
} from '../shared/quant/index.ts';
import {
  assertOutsideGitRepository,
  computeFullEvaluationInputSha256,
  exportObservedFromSqlite,
  exportSyntheticHoldout,
  ResearchExportError,
  writeSealedReadOnlyFile,
} from '../scripts/research-export.ts';

interface EvalPinsConfig {
  schemaVersion: string;
  cumulativeTrials: number;
  expectedHoldoutDatasetKind:
    | 'synthetic_regime_benchmark'
    | 'observed_daily_adjusted'
    | 'observed_daily_raw';
  expectedHoldoutFullInputSha256: string | null;
}

interface ScorerScorePayload {
  totalScore: number;
  deterministicScore: number;
  hardGatesPassed: boolean;
  components: Array<{ id: string; kind: string; normalizedScore: number; weight: number }>;
  metricVector: Record<string, number>;
  meta: Record<string, unknown>;
}

interface ScorerModule {
  EVAL_PINS_SCHEMA_VERSION: string;
  EXPECTED_SYNTHETIC_HOLDOUT_DATASET_SHA: string;
  EXPECTED_SYNTHETIC_HOLDOUT_FULL_INPUT_SHA256: string;
  FIXED_DSR_N_BUDGET: number;
  bindGenomeToUniverse: (genome: StrategyGenomeV1, universe: UniverseSeries) => StrategyGenomeV1;
  computeFullEvaluationInputSha256: (universe: UniverseSeries) => string;
  loadEvalPins: (pinsPath?: string) => EvalPinsConfig;
  parseCliCumulativeTrials: (args: string[]) => number | null;
  verifyHoldoutManifestCumulativeTrials: (
    manifest: Record<string, unknown> | null | undefined,
    expectedNCumulative: number,
  ) => void;
  loadVerifiedHoldoutUniverse: (
    holdoutDir: string | undefined,
    options?: {
      evalPins?: EvalPinsConfig;
      pinsPath?: string;
      pinnedHoldoutSha256?: string | null;
      cliCumulativeTrials?: unknown;
      expectedNCumulative?: number;
    },
  ) => UniverseSeries;
  resolveCumulativeTrials: (options?: {
    nBudget?: number;
    pinCumulativeTrials?: unknown;
    cliCumulativeTrials?: unknown;
  }) => { nBudget: number; nCumulative: number; source: string };
  scoreGenomeOnUniverse: (
    genome: StrategyGenomeV1,
    universe: UniverseSeries,
    split: 'train' | 'holdout',
    options?: {
      pinCumulativeTrials?: unknown;
      cliCumulativeTrials?: unknown;
      pinsPath?: string;
      fullInputSha256?: string;
    },
  ) => ScorerScorePayload;
}

interface ProposeModule {
  buildCandidatePatchProposal: (payload: {
    v?: number;
    iteration?: number;
    baselineTrainScore?: number;
    lowestComponents?: Array<{ id: string; normalizedScore: number; weight: number }>;
    history?: Array<Record<string, unknown>>;
    instructions?: string;
    files?: Array<{ path: string; sha256: string; utf8: string }>;
  }) => {
    kind: 'patch' | 'stop';
    hypothesis: string | null;
    edits?: Array<{ path: string; beforeSha256: string; utf8: string }>;
  };
}

let cachedScorerMod: ScorerModule | null = null;
let cachedProposeMod: ProposeModule | null = null;

async function loadScorerModule(): Promise<ScorerModule> {
  if (!cachedScorerMod) {
    cachedScorerMod = (await import(pathToFileURL(path.join(EVAL_DIR, 'scorer.mjs')).href)) as ScorerModule;
  }
  return cachedScorerMod;
}

async function loadProposeModule(): Promise<ProposeModule> {
  if (!cachedProposeMod) {
    cachedProposeMod = (await import(pathToFileURL(path.join(EVAL_DIR, 'propose.mjs')).href)) as ProposeModule;
  }
  return cachedProposeMod;
}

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

/**
 * 로컬 `gon-orca-bots` 모듈 경로를 환경변수(`GON_ORCA_BOTS_DIR`) 또는 `$HOME/.local/opt/gon-orca-bots`
 * 기준으로 동적 탐색한다(루트 및 `src/` 하위 경로 모두 지원).
 */
function resolveGonOrcaBotsModule(fileName: string): string | null {
  const baseDir = process.env.GON_ORCA_BOTS_DIR?.trim()
    ? path.resolve(process.env.GON_ORCA_BOTS_DIR.trim())
    : path.join(homedir(), '.local', 'opt', 'gon-orca-bots');
  for (const candidate of [path.join(baseDir, fileName), path.join(baseDir, 'src', fileName)]) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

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
        if (!src || src.type !== 'Literal' || typeof src.value !== 'string') {
          assert.fail(
            `${path.relative(REPO_ROOT, file)}: 비리터럴 동적 import(expr)는 frozen.repoPaths 정적 폐포 검증을 우회할 수 있어 금지됩니다.`,
          );
        }
        if (src.value.startsWith('.')) {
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
  const localParserPath = resolveGonOrcaBotsModule('rsi-program.mjs');
  if (localParserPath) {
    const mod = await import(pathToFileURL(localParserPath).href);
    const official = mod.parseProgramMarkdown(raw);
    assert.equal(official.contract.schemaVersion, 'rsi-program/1');
    assert.equal(official.contract.project, 'krdn/gon-stock03');
    assert.deepEqual(official.contract.evaluation.metricIds, [...EXPECTED_METRIC_IDS]);
  }
});

test('2. program.md frozen.repoPaths는 rsi/eval/*.mjs·eval-pins.json 및 shared/quant/*.ts의 AST 전체 상대 import 폐포·package.json·시드 전수(총 24건)를 누락 없이 포함한다', async () => {
  const scorerMod = await loadScorerModule();
  const raw = readFileSync(PROGRAM_MD_PATH, 'utf8');
  const { contract } = parseAndValidateProgramMdStandalone(raw);
  const frozenList: string[] = contract.frozen?.repoPaths ?? [];
  const frozenSet = new Set(frozenList);

  assert.equal(frozenSet.size, frozenList.length, 'frozen.repoPaths에 중복 항목이 없어야 합니다.');
  assert.equal(frozenList.length, 24, `frozen.repoPaths는 정확히 24건이어야 합니다(현재 ${frozenList.length}건).`);
  assert.ok(frozenSet.has('package.json'), 'package.json이 frozen.repoPaths에 포함되어야 합니다.');
  assert.ok(
    frozenSet.has('rsi/eval/eval-pins.json'),
    'rsi/eval/eval-pins.json이 frozen.repoPaths에 포함되어야 합니다.',
  );

  const evalScripts = readdirSync(EVAL_DIR)
    .filter((f) => f.endsWith('.mjs'))
    .map((f) => path.join(EVAL_DIR, f))
    .sort();
  assert.equal(evalScripts.length, 3, 'rsi/eval/에는 3개(.mjs) 스크립트가 존재해야 합니다.');

  const evalJsonFiles = readdirSync(EVAL_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => path.join(EVAL_DIR, f))
    .sort();
  assert.deepEqual(
    evalJsonFiles.map((p) => path.basename(p)),
    ['eval-pins.json'],
    'rsi/eval/에는 eval-pins.json 동결 설정 파일이 존재해야 합니다.',
  );

  // eval-pins.json 기본 스키마 및 합성 Holdout fullInputSha256 교차 일치 검증
  const loadedPins = scorerMod.loadEvalPins();
  const synthHoldoutUniverse = createHoldoutBenchmarkUniverse();
  const exportFullSha = computeFullEvaluationInputSha256(synthHoldoutUniverse);
  const scorerFullSha = scorerMod.computeFullEvaluationInputSha256(synthHoldoutUniverse);
  assert.equal(exportFullSha, scorerFullSha, 'research-export와 scorer의 fullInputSha256이 일치해야 합니다.');
  assert.equal(loadedPins.schemaVersion, 'gon-stock03.rsi.eval-pins/1');
  assert.equal(loadedPins.cumulativeTrials, 72);
  assert.equal(loadedPins.expectedHoldoutDatasetKind, 'synthetic_regime_benchmark');
  assert.equal(loadedPins.expectedHoldoutFullInputSha256, exportFullSha);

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
  for (const absPath of [...quantFiles, ...evalScripts, ...evalJsonFiles, ...seedFiles]) {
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
      const localRunnerPath = resolveGonOrcaBotsModule('rsi-runner.mjs');
      if (localRunnerPath) {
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
    const expectedSynthFullSha = computeFullEvaluationInputSha256(
      JSON.parse(readFileSync(dataFile, 'utf8')) as UniverseSeries,
    );
    assert.equal(manifest.fullInputSha256, expectedSynthFullSha);
    assert.equal(summary.fullInputSha256, expectedSynthFullSha);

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
          nextDate: null,
          status: { complete: true },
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
    const expectedObsFullSha = computeFullEvaluationInputSha256(
      JSON.parse(readFileSync(path.join(obsOutDir, 'observed-benchmark.json'), 'utf8')) as UniverseSeries,
    );
    assert.equal(obsManifest.fullInputSha256, expectedObsFullSha);
    assert.equal(obsSummary.fullInputSha256, expectedObsFullSha);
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

/**
 * `gon-orca-bots` `decideKeepOrRevert` 결정론 계약 독립 검증기(CI 독립 실행용).
 * 로컬 환경에 `gon-orca-bots/rsi-climber.mjs`가 존재하면 실모듈 반환값과 100% 교차 대조한다.
 */
function decideKeepOrRevertContract(ctx: {
  hardGatesPassed: boolean;
  baselineTrainScore: number;
  candidateTrainScore: number;
  baselineDeterministicScore?: number | null;
  candidateDeterministicScore?: number | null;
  baselineHoldoutScore?: number | null;
  candidateHoldoutScore?: number | null;
  initialHoldoutScore?: number | null;
  minImprovement?: number;
  holdoutTolerance?: number;
  cumulativeHoldoutTolerance?: number | null;
  requireHoldout?: boolean;
  requireDeterministicGain?: boolean;
}): {
  action: 'KEEP' | 'REVERT';
  reasonCode: string;
  trainDelta: number;
  holdoutDelta: number | null;
} {
  const minImprovement = ctx.minImprovement ?? 0.1;
  const holdoutTolerance = ctx.holdoutTolerance ?? 0;
  const validScores =
    Number.isFinite(ctx.baselineTrainScore) && Number.isFinite(ctx.candidateTrainScore);
  const trainDelta = validScores
    ? +(ctx.candidateTrainScore - ctx.baselineTrainScore).toFixed(4)
    : 0;
  const hasHoldout =
    typeof ctx.baselineHoldoutScore === 'number' &&
    Number.isFinite(ctx.baselineHoldoutScore) &&
    typeof ctx.candidateHoldoutScore === 'number' &&
    Number.isFinite(ctx.candidateHoldoutScore);
  const holdoutDelta = hasHoldout
    ? +(ctx.candidateHoldoutScore! - ctx.baselineHoldoutScore!).toFixed(4)
    : null;

  if (!validScores || ctx.hardGatesPassed !== true) {
    return { action: 'REVERT', reasonCode: 'HARD_GATE_FAILED', trainDelta, holdoutDelta };
  }
  if (ctx.requireDeterministicGain) {
    const validDet =
      typeof ctx.baselineDeterministicScore === 'number' &&
      Number.isFinite(ctx.baselineDeterministicScore) &&
      typeof ctx.candidateDeterministicScore === 'number' &&
      Number.isFinite(ctx.candidateDeterministicScore);
    if (!validDet) {
      return { action: 'REVERT', reasonCode: 'MISSING_DETERMINISTIC_SCORE', trainDelta, holdoutDelta };
    }
    if (ctx.candidateDeterministicScore! <= ctx.baselineDeterministicScore!) {
      return { action: 'REVERT', reasonCode: 'NO_DETERMINISTIC_GAIN', trainDelta, holdoutDelta };
    }
  }
  if (trainDelta < minImprovement) {
    return { action: 'REVERT', reasonCode: 'INSUFFICIENT_IMPROVEMENT', trainDelta, holdoutDelta };
  }
  if (ctx.requireHoldout && !hasHoldout) {
    return { action: 'REVERT', reasonCode: 'MISSING_REQUIRED_HOLDOUT', trainDelta, holdoutDelta: null };
  }
  if (hasHoldout && holdoutDelta! < -holdoutTolerance) {
    return { action: 'REVERT', reasonCode: 'HOLDOUT_REGRESSION', trainDelta, holdoutDelta };
  }
  if (
    hasHoldout &&
    typeof ctx.initialHoldoutScore === 'number' &&
    Number.isFinite(ctx.initialHoldoutScore)
  ) {
    const cumTol =
      typeof ctx.cumulativeHoldoutTolerance === 'number' &&
      Number.isFinite(ctx.cumulativeHoldoutTolerance)
        ? ctx.cumulativeHoldoutTolerance
        : holdoutTolerance;
    const cumulativeDelta = +(ctx.candidateHoldoutScore! - ctx.initialHoldoutScore).toFixed(4);
    if (cumulativeDelta < -cumTol) {
      return { action: 'REVERT', reasonCode: 'CUMULATIVE_HOLDOUT_REGRESSION', trainDelta, holdoutDelta };
    }
  }
  return { action: 'KEEP', reasonCode: 'SCORE_IMPROVED_AND_VERIFIED', trainDelta, holdoutDelta };
}

/**
 * `rsi-ledger/2` JSONL 상태 전이 독립 검증기(CI 독립 실행용).
 * `run_start` → (`PREPARE` → `KEEP` | `REVERT`) → `run_end` 불변식 및
 * `parentNodeId`, `parentSha`, `candidateSha`, `resultSha` 연쇄 일치를 검증한다.
 */
function validateLedgerV2Standalone(records: Array<Record<string, any>>): {
  valid: boolean;
  reason?: string;
} {
  if (records.length === 0 || records[0].type !== 'run_start' || records[0].schema !== 'rsi-ledger/2') {
    return { valid: false, reason: '첫 행이 rsi-ledger/2 run_start가 아닙니다.' };
  }
  const runId = records[0].runId;
  let lastConfirmedSha: string = records[0].startSha;
  let currentParentNodeId: string | null = null;
  let lastIteration = 0;
  let openPrepare: Record<string, any> | null = null;
  let ended = false;

  for (let i = 1; i < records.length; i += 1) {
    const rec = records[i];
    if (ended) return { valid: false, reason: 'run_end 이후 추가 레코드가 있습니다.' };
    if (rec.schema !== 'rsi-ledger/2' || rec.runId !== runId) {
      return { valid: false, reason: 'schema 또는 runId가 일치하지 않습니다.' };
    }
    if (rec.type === 'PREPARE') {
      if (openPrepare || rec.iteration <= lastIteration || rec.parentSha !== lastConfirmedSha) {
        return { valid: false, reason: 'PREPARE 상태 전이 위반' };
      }
      if (rec.parentNodeId !== currentParentNodeId) {
        return { valid: false, reason: 'PREPARE parentNodeId 불일치' };
      }
      openPrepare = rec;
    } else if (rec.type === 'iteration') {
      if (rec.iteration <= lastIteration || rec.parentSha !== lastConfirmedSha) {
        return { valid: false, reason: 'iteration 번호 또는 parentSha 불일치' };
      }
      if (rec.parentNodeId !== currentParentNodeId) {
        return { valid: false, reason: `iteration parentNodeId 불일치(expected=${String(currentParentNodeId)}, actual=${String(rec.parentNodeId)})` };
      }
      if (rec.action === 'KEEP') {
        if (
          !openPrepare ||
          openPrepare.iteration !== rec.iteration ||
          rec.candidateSha !== openPrepare.expectedCommit ||
          rec.resultSha !== rec.candidateSha
        ) {
          return { valid: false, reason: '선행 PREPARE 누락 또는 candidateSha 불일치 KEEP 감지' };
        }
        lastConfirmedSha = rec.candidateSha;
        currentParentNodeId = rec.nodeId;
        openPrepare = null;
      } else if (rec.action === 'REVERT' || rec.action === 'ERROR') {
        if (openPrepare) {
          if (openPrepare.iteration !== rec.iteration) {
            return { valid: false, reason: '미결 PREPARE iteration 불일치' };
          }
          openPrepare = null;
        }
        if (rec.candidateSha !== null || rec.resultSha !== lastConfirmedSha) {
          return { valid: false, reason: 'REVERT candidateSha/resultSha 불일치' };
        }
      } else {
        return { valid: false, reason: `알 수 없는 action: ${String(rec.action)}` };
      }
      lastIteration = rec.iteration;
    } else if (rec.type === 'run_end') {
      if (openPrepare || rec.finalHeadSha !== lastConfirmedSha) {
        return { valid: false, reason: 'run_end finalHeadSha 불일치 또는 미결 PREPARE 잔존' };
      }
      ended = true;
    } else {
      return { valid: false, reason: `알 수 없는 type: ${String(rec.type)}` };
    }
  }
  return { valid: true };
}

test('10. [Astra M1 + R3 M1] scorer.mjs는 동결 eval-pins·공통 CLI만으로 양 split 동일 nCumulative를 고정하고 manifest 불일치를 HOLDOUT_TRIALS_MISMATCH로 차단한다', async () => {
  const {
    FIXED_DSR_N_BUDGET,
    resolveCumulativeTrials,
    verifyHoldoutManifestCumulativeTrials,
  } = await loadScorerModule();
  // 10-1) 단위 검증: 기본값·pin/CLI 상향·하향 방지·비정상 입력 거부·manifest 누적 시행 수 일치/불일치 검증
  assert.deepEqual(resolveCumulativeTrials({}), {
    nBudget: FIXED_DSR_N_BUDGET,
    nCumulative: 72,
    source: 'budget_default',
  });
  assert.deepEqual(resolveCumulativeTrials({ cliCumulativeTrials: '   ' }), {
    nBudget: FIXED_DSR_N_BUDGET,
    nCumulative: 72,
    source: 'budget_default',
  });
  assert.deepEqual(resolveCumulativeTrials({ pinCumulativeTrials: 240 }), {
    nBudget: 72,
    nCumulative: 240,
    source: 'eval_pins',
  });
  assert.deepEqual(resolveCumulativeTrials({ pinCumulativeTrials: 18 }), {
    nBudget: 72,
    nCumulative: 72,
    source: 'eval_pins(clamped_to_budget)',
  });
  assert.deepEqual(
    resolveCumulativeTrials({ pinCumulativeTrials: 120, cliCumulativeTrials: '300' }),
    {
      nBudget: 72,
      nCumulative: 300,
      source: 'cli:--cumulative-trials',
    },
  );
  assert.deepEqual(
    resolveCumulativeTrials({ pinCumulativeTrials: 288, cliCumulativeTrials: 288 }),
    {
      nBudget: 72,
      nCumulative: 288,
      source: 'max(eval_pins,cli:--cumulative-trials)',
    },
  );
  assert.deepEqual(resolveCumulativeTrials({ cliCumulativeTrials: 30 }), {
    nBudget: 72,
    nCumulative: 72,
    source: 'cli:--cumulative-trials(clamped_to_budget)',
  });

  for (const invalidVal of ['0', '-5', '72.5', 'NaN', 'Infinity', 'abc', 0, -10, 12.3, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => resolveCumulativeTrials({ cliCumulativeTrials: invalidVal }),
      /INVALID_CUMULATIVE_TRIALS/,
      `비정상 입력(${String(invalidVal)})은 거부되어야 합니다.`,
    );
  }

  // manifest 누적 시행 수 검증기 단위 테스트: 미기재·일치 통과, 불일치 HOLDOUT_TRIALS_MISMATCH, 비정상 INVALID_CUMULATIVE_TRIALS
  assert.doesNotThrow(() => verifyHoldoutManifestCumulativeTrials({}, 72));
  assert.doesNotThrow(() => verifyHoldoutManifestCumulativeTrials({ cumulativeTrials: 72 }, 72));
  assert.doesNotThrow(() =>
    verifyHoldoutManifestCumulativeTrials({ cumulativeTrials: 288, meta: { cumulativeTrials: 288 } }, 288),
  );
  assert.throws(
    () => verifyHoldoutManifestCumulativeTrials({ cumulativeTrials: 360 }, 72),
    /HOLDOUT_TRIALS_MISMATCH/,
  );
  assert.throws(
    () => verifyHoldoutManifestCumulativeTrials({ nCumulative: 144 }, 72),
    /HOLDOUT_TRIALS_MISMATCH/,
  );
  assert.throws(
    () => verifyHoldoutManifestCumulativeTrials({ meta: { cumulativeTrials: 360 } }, 72),
    /HOLDOUT_TRIALS_MISMATCH/,
  );
  assert.throws(
    () => verifyHoldoutManifestCumulativeTrials({ cumulativeTrials: 72, nCumulative: 360 }, 72),
    /HOLDOUT_TRIALS_MISMATCH/,
  );
  for (const badManifestTrials of [0, -5, 72.5, '72', null, true]) {
    assert.throws(
      () => verifyHoldoutManifestCumulativeTrials({ cumulativeTrials: badManifestTrials }, 72),
      /INVALID_CUMULATIVE_TRIALS/,
      `비정상 manifest.cumulativeTrials(${String(badManifestTrials)})는 거부되어야 합니다.`,
    );
  }

  // 10-2) CLI subprocess 검증: 기본 / env 우회 차단 / 공통 CLI 상향(288) / 하향 클램프(12->72) / Holdout manifest 불일치·일치·비정상
  const workTmpDir = mkdtempSync(path.join(tmpdir(), 'gon-stock03-rsi-dsr-cum-'));
  try {
    const subjStdout = execFileSync(
      process.execPath,
      ['--no-warnings', path.join(EVAL_DIR, 'subject.mjs')],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    const captureFile = writeCaptureEnvelope(workTmpDir, 'capture.json', subjStdout);

    const runCliTrainScorer = (extraArgs: string[] = [], envExtra: Record<string, string> = {}) =>
      spawnSync(
        process.execPath,
        ['--no-warnings', path.join(EVAL_DIR, 'scorer.mjs'), captureFile, ...extraArgs],
        {
          cwd: tmpdir(),
          env: {
            PATH: process.env.PATH ?? '',
            RSI_SPLIT: 'train',
            RSI_EVAL_STAGE: 'scorer',
            ...envExtra,
          },
          encoding: 'utf8',
          timeout: 60_000,
        },
      );

    const baseRes = runCliTrainScorer();
    assert.equal(baseRes.status, 0, `기본 train 실행 실패: ${baseRes.stderr}`);
    assert.ok(baseRes.stderr.includes('nBudget=72'));
    assert.ok(baseRes.stderr.includes('nCumulative=72'));
    assert.ok(baseRes.stderr.includes('nCumulativeSource=eval_pins'));
    const baseJson = JSON.parse(baseRes.stdout.trim());
    assert.equal(baseJson.meta.nBudget, 72);
    assert.equal(baseJson.meta.nCumulative, 72);
    assert.equal(baseJson.meta.nCumulativeSource, 'eval_pins');

    // 외부 환경변수 RSI_CUMULATIVE_TRIALS는 양 split 고정 계약을 덮어쓸 수 없음
    const envIgnoredRes = runCliTrainScorer([], { RSI_CUMULATIVE_TRIALS: '288' });
    assert.equal(envIgnoredRes.status, 0, `환경변수 무시 실행 실패: ${envIgnoredRes.stderr}`);
    const envIgnoredJson = JSON.parse(envIgnoredRes.stdout.trim());
    assert.equal(envIgnoredJson.meta.nCumulative, 72);
    assert.equal(envIgnoredJson.meta.nCumulativeSource, 'eval_pins');

    const highRes = runCliTrainScorer(['--cumulative-trials=288']);
    assert.equal(highRes.status, 0, `CLI 상향 누적 실행 실패: ${highRes.stderr}`);
    assert.ok(highRes.stderr.includes('nBudget=72'));
    assert.ok(highRes.stderr.includes('nCumulative=288'));
    assert.ok(highRes.stderr.includes('nCumulativeSource=cli:--cumulative-trials'));
    const highJson = JSON.parse(highRes.stdout.trim());
    assert.equal(highJson.meta.nBudget, 72);
    assert.equal(highJson.meta.nCumulative, 288);
    assert.equal(highJson.meta.nCumulativeSource, 'cli:--cumulative-trials');
    assert.ok(
      highJson.metricVector.dsrQuality <= baseJson.metricVector.dsrQuality,
      '누적 시행 수 증가 시 dsrQuality는 단조 비증가해야 합니다.',
    );

    const lowRes = runCliTrainScorer(['--cumulative-trials=12']);
    assert.equal(lowRes.status, 0, `하향 시도 클램프 실행 실패: ${lowRes.stderr}`);
    const lowJson = JSON.parse(lowRes.stdout.trim());
    assert.equal(lowJson.meta.nBudget, 72);
    assert.equal(lowJson.meta.nCumulative, 72, 'nCumulative는 nBudget=72 미만으로 하향될 수 없습니다.');
    assert.equal(lowJson.meta.nCumulativeSource, 'eval_pins');
    assert.equal(lowJson.totalScore, baseJson.totalScore);

    // parseStrictEvaluationJson 호환성 확인
    const localRunnerPath = resolveGonOrcaBotsModule('rsi-runner.mjs');
    if (localRunnerPath) {
      const runnerMod = await import(pathToFileURL(localRunnerPath).href);
      const parsed = runnerMod.parseStrictEvaluationJson(highRes.stdout.trim(), 'train');
      assert.equal(parsed.valid, true);
      assert.equal(parsed.totalScore, highJson.totalScore);
    }

    // Holdout manifest.cumulativeTrials: 동결 런 nCumulative(72)와 불일치(360) 시 상향 적용 금지 -> 즉시 HOLDOUT_TRIALS_MISMATCH 거부
    const holdoutCumDir = path.join(workTmpDir, 'holdout-cum-manifest');
    exportSyntheticHoldout({ outDir: holdoutCumDir });
    const holdoutManifestPath = path.join(holdoutCumDir, 'manifest.json');
    const writeHoldoutManifestTrials = (value: unknown) => {
      chmodSync(holdoutManifestPath, 0o600);
      const obj = JSON.parse(readFileSync(holdoutManifestPath, 'utf8'));
      obj.cumulativeTrials = value;
      writeFileSync(holdoutManifestPath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
      chmodSync(holdoutManifestPath, 0o400);
    };
    const runHoldoutWithArgs = (extraArgs: string[] = []) =>
      spawnSync(
        process.execPath,
        ['--no-warnings', path.join(EVAL_DIR, 'scorer.mjs'), captureFile, holdoutCumDir, ...extraArgs],
        {
          cwd: tmpdir(),
          env: {
            PATH: process.env.PATH ?? '',
            RSI_SPLIT: 'holdout',
            RSI_EVAL_STAGE: 'scorer',
          },
          encoding: 'utf8',
          timeout: 60_000,
        },
      );

    writeHoldoutManifestTrials(360);
    const holdoutMismatchRes = runHoldoutWithArgs();
    assert.notEqual(
      holdoutMismatchRes.status,
      0,
      'Holdout manifest.cumulativeTrials(360) != 동결 nCumulative(72)는 즉시 거부되어야 합니다.',
    );
    assert.ok(
      holdoutMismatchRes.stderr.includes('HOLDOUT_TRIALS_MISMATCH'),
      `HOLDOUT_TRIALS_MISMATCH 누락: ${holdoutMismatchRes.stderr}`,
    );

    // 공통 CLI --cumulative-trials=360으로 동결 런 설정과 정확히 일치시키면 정상 통과
    const holdoutMatchedCliRes = runHoldoutWithArgs(['--cumulative-trials=360']);
    assert.equal(
      holdoutMatchedCliRes.status,
      0,
      `동결 런 nCumulative(360) 일치 Holdout 실행 실패: ${holdoutMatchedCliRes.stderr}`,
    );
    assert.ok(holdoutMatchedCliRes.stderr.includes('nBudget=72'));
    assert.ok(holdoutMatchedCliRes.stderr.includes('nCumulative=360'));
    assert.ok(holdoutMatchedCliRes.stderr.includes('nCumulativeSource=cli:--cumulative-trials'));
    const holdoutMatchedCliJson = JSON.parse(holdoutMatchedCliRes.stdout.trim());
    assert.equal(holdoutMatchedCliJson.meta.nBudget, 72);
    assert.equal(holdoutMatchedCliJson.meta.nCumulative, 360);
    assert.equal(holdoutMatchedCliJson.meta.nCumulativeSource, 'cli:--cumulative-trials');

    // Holdout manifest.cumulativeTrials가 기본 동결 eval-pins(72)와 정확히 일치하면 정상 통과
    writeHoldoutManifestTrials(72);
    const holdoutMatchedPinRes = runHoldoutWithArgs();
    assert.equal(
      holdoutMatchedPinRes.status,
      0,
      `기본 eval-pins(72) 일치 Holdout 실행 실패: ${holdoutMatchedPinRes.stderr}`,
    );
    const holdoutMatchedPinJson = JSON.parse(holdoutMatchedPinRes.stdout.trim());
    assert.equal(holdoutMatchedPinJson.meta.nBudget, 72);
    assert.equal(holdoutMatchedPinJson.meta.nCumulative, 72);
    assert.equal(holdoutMatchedPinJson.meta.nCumulativeSource, 'eval_pins');

    // Holdout manifest.cumulativeTrials 비정상 값(0, -5, 72.5, '72', null) -> 즉시 INVALID_CUMULATIVE_TRIALS 거부
    for (const badManifestVal of [0, -5, 72.5, '72', null]) {
      writeHoldoutManifestTrials(badManifestVal);
      const badManifestRes = runHoldoutWithArgs();
      assert.notEqual(
        badManifestRes.status,
        0,
        `비정상 manifest.cumulativeTrials=${String(badManifestVal)}는 거부되어야 합니다.`,
      );
      assert.ok(
        badManifestRes.stderr.includes('INVALID_CUMULATIVE_TRIALS'),
        `오류 코드 누락(${String(badManifestVal)}): ${badManifestRes.stderr}`,
      );
    }

    for (const bad of ['0', '-5', '72.5', 'NaN', 'Infinity', 'not-a-number']) {
      const badRes = runCliTrainScorer([`--cumulative-trials=${bad}`]);
      assert.notEqual(badRes.status, 0, `비정상 --cumulative-trials='${bad}'는 거부되어야 합니다.`);
      assert.ok(badRes.stderr.includes('INVALID_CUMULATIVE_TRIALS'), `오류 코드 누락(${bad}): ${badRes.stderr}`);
    }
  } finally {
    rmSync(workTmpDir, { recursive: true, force: true });
  }
});

test('11. [Astra M2 + Carbon m1] Holdout manifest.datasetSha·fullInputSha256 필수 검증 및 eval-pins.json 핀 고정(HOLDOUT_DATASET_SHA_MISMATCH / HOLDOUT_PIN_MISMATCH / HOLDOUT_PIN_REQUIRED)', async () => {
  const {
    EXPECTED_SYNTHETIC_HOLDOUT_DATASET_SHA,
    EXPECTED_SYNTHETIC_HOLDOUT_FULL_INPUT_SHA256,
    loadEvalPins,
    loadVerifiedHoldoutUniverse,
  } = await loadScorerModule();
  const defaultPins = loadEvalPins();
  const workTmpDir = mkdtempSync(path.join(tmpdir(), 'gon-stock03-rsi-holdout-pin-'));
  try {
    // 11-1) 기본 synthetic-holdout 출력의 datasetSha 및 fullInputSha256이 기대 핀과 100% 일치
    const defaultDir = path.join(workTmpDir, 'default-synth');
    const defaultSummary = exportSyntheticHoldout({ outDir: defaultDir });
    assert.equal(defaultSummary.datasetSha, EXPECTED_SYNTHETIC_HOLDOUT_DATASET_SHA);
    assert.equal(defaultSummary.fullInputSha256, EXPECTED_SYNTHETIC_HOLDOUT_FULL_INPUT_SHA256);
    const loadedDefault = loadVerifiedHoldoutUniverse(defaultDir, {
      pinnedHoldoutSha256: EXPECTED_SYNTHETIC_HOLDOUT_FULL_INPUT_SHA256,
    });
    assert.equal(loadedDefault.dates.length, 500);

    // 11-2) manifest.datasetSha 누락·null·형식 오류·값 변조 및 universe.datasetSha 변조 -> HOLDOUT_DATASET_SHA_MISMATCH
    const mutateManifestField = (label: string, mutator: (m: Record<string, any>) => void) => {
      const dir = path.join(workTmpDir, `bad-dsha-${label}`);
      exportSyntheticHoldout({ outDir: dir });
      const mp = path.join(dir, 'manifest.json');
      chmodSync(mp, 0o600);
      const manifest = JSON.parse(readFileSync(mp, 'utf8'));
      mutator(manifest);
      writeFileSync(mp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      assert.throws(
        () => loadVerifiedHoldoutUniverse(dir),
        /HOLDOUT_DATASET_SHA_MISMATCH/,
        `${label}: HOLDOUT_DATASET_SHA_MISMATCH가 발생해야 합니다.`,
      );
    };

    mutateManifestField('missing', (m) => {
      delete m.datasetSha;
    });
    mutateManifestField('null', (m) => {
      m.datasetSha = null;
    });
    mutateManifestField('bad-format', (m) => {
      m.datasetSha = 'not-a-64-hex-sha';
    });
    mutateManifestField('uppercase-hex', (m) => {
      m.datasetSha = EXPECTED_SYNTHETIC_HOLDOUT_DATASET_SHA.toUpperCase();
    });
    mutateManifestField('wrong-hex', (m) => {
      const flip = m.datasetSha.startsWith('0') ? '1' : '0';
      m.datasetSha = `${flip}${m.datasetSha.slice(1)}`;
    });

    // universe.datasetSha 변조(파일 sha256은 재계산해 일치시키되 universe.datasetSha만 틀리게 조작)
    const badUniverseShaDir = path.join(workTmpDir, 'bad-universe-dsha');
    exportSyntheticHoldout({ outDir: badUniverseShaDir });
    const dp = path.join(badUniverseShaDir, 'holdout-benchmark.json');
    const mp = path.join(badUniverseShaDir, 'manifest.json');
    chmodSync(dp, 0o600);
    chmodSync(mp, 0o600);
    const uObj = JSON.parse(readFileSync(dp, 'utf8'));
    uObj.datasetSha = 'f'.repeat(64);
    const uStr = `${JSON.stringify(uObj, null, 2)}\n`;
    writeFileSync(dp, uStr, 'utf8');
    const mObj = JSON.parse(readFileSync(mp, 'utf8'));
    mObj.sha256 = sha256Hex(uStr);
    writeFileSync(mp, `${JSON.stringify(mObj, null, 2)}\n`, 'utf8');
    assert.throws(() => loadVerifiedHoldoutUniverse(badUniverseShaDir), /HOLDOUT_DATASET_SHA_MISMATCH/);

    // 11-3) 다른 시드로 정상 재수출된 synthetic Holdout -> EXPECTED_SYNTHETIC_HOLDOUT_DATASET_SHA 핀 불일치(HOLDOUT_PIN_MISMATCH)
    const altSeedDir = path.join(workTmpDir, 'alt-seed-synth');
    const altSummary = exportSyntheticHoldout({ outDir: altSeedDir, seed: 'krx-synth-holdout-alt-v9' });
    assert.notEqual(altSummary.datasetSha, EXPECTED_SYNTHETIC_HOLDOUT_DATASET_SHA);
    assert.throws(() => loadVerifiedHoldoutUniverse(altSeedDir), /HOLDOUT_PIN_MISMATCH/);

    // 11-4) RSI_PINNED_HOLDOUT_SHA256 불일치 및 형식 오류 -> HOLDOUT_PIN_MISMATCH (합성·관측 모두)
    assert.throws(
      () => loadVerifiedHoldoutUniverse(defaultDir, { pinnedHoldoutSha256: 'a'.repeat(64) }),
      /HOLDOUT_PIN_MISMATCH/,
    );
    assert.throws(
      () => loadVerifiedHoldoutUniverse(defaultDir, { pinnedHoldoutSha256: 'invalid-pin' }),
      /HOLDOUT_PIN_MISMATCH/,
    );

    // 관측 데이터(observed_daily_adjusted) Holdout 번들에서의 단일 쌍(expectedHoldoutDatasetKind + expectedHoldoutFullInputSha256) 검증
    const obsHoldoutDir = path.join(workTmpDir, 'observed-holdout');
    mkdirSync(obsHoldoutDir, { recursive: true });
    const baseSynth = createHoldoutBenchmarkUniverse();
    const obsDraft: UniverseSeries = {
      datasetKind: 'observed_daily_adjusted',
      datasetId: 'observed:adjusted:holdout-test',
      dates: baseSynth.dates.slice(0, 80),
      assets: baseSynth.assets.slice(0, 3).map((a) => ({ ...a, bars: a.bars.slice(0, 80) })),
      benchmarkCode: baseSynth.assets[0].code,
    };
    const obsDatasetSha = computeUniverseDatasetSha(obsDraft);
    const obsFinal: UniverseSeries = { ...obsDraft, datasetSha: obsDatasetSha };
    const obsFullInputSha256 = computeFullEvaluationInputSha256(obsFinal);
    const obsText = `${JSON.stringify(obsFinal, null, 2)}\n`;
    writeFileSync(path.join(obsHoldoutDir, 'holdout-benchmark.json'), obsText, 'utf8');
    writeFileSync(
      path.join(obsHoldoutDir, 'manifest.json'),
      `${JSON.stringify(
        {
          schemaVersion: 'research-sealed-manifest/1',
          mode: 'observed-export',
          datasetKind: 'observed_daily_adjusted',
          datasetId: obsFinal.datasetId,
          datasetSha: obsDatasetSha,
          fullInputSha256: obsFullInputSha256,
          fileName: 'holdout-benchmark.json',
          sha256: sha256Hex(obsText),
          byteLength: Buffer.byteLength(obsText, 'utf8'),
          assetCount: obsFinal.assets.length,
          tradingDays: obsFinal.dates.length,
          firstDate: obsFinal.dates[0],
          lastDate: obsFinal.dates[obsFinal.dates.length - 1],
          codes: obsFinal.assets.map((a) => a.code),
          benchmarkCode: obsFinal.benchmarkCode ?? null,
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    assert.throws(
      () => loadVerifiedHoldoutUniverse(obsHoldoutDir),
      /HOLDOUT_KIND_MISMATCH/,
      '기본 합성 런 eval-pins.json에 관측 Holdout 번들을 제출하면 즉시 HOLDOUT_KIND_MISMATCH로 거부되어야 합니다.',
    );
    assert.throws(
      () =>
        loadVerifiedHoldoutUniverse(obsHoldoutDir, {
          evalPins: {
            ...defaultPins,
            expectedHoldoutDatasetKind: 'observed_daily_adjusted',
            expectedHoldoutFullInputSha256: null,
          },
        }),
      /HOLDOUT_PIN_REQUIRED/,
      '관측 런에서 expectedHoldoutFullInputSha256이 null이면 즉시 HOLDOUT_PIN_REQUIRED로 거부되어야 합니다.',
    );
    const loadedObs = loadVerifiedHoldoutUniverse(obsHoldoutDir, {
      evalPins: {
        ...defaultPins,
        expectedHoldoutDatasetKind: 'observed_daily_adjusted',
        expectedHoldoutFullInputSha256: obsFullInputSha256,
      },
    });
    assert.equal(loadedObs.datasetKind, 'observed_daily_adjusted');
    assert.throws(
      () =>
        loadVerifiedHoldoutUniverse(defaultDir, {
          evalPins: {
            ...defaultPins,
            expectedHoldoutDatasetKind: 'observed_daily_adjusted',
            expectedHoldoutFullInputSha256: obsFullInputSha256,
          },
        }),
      /HOLDOUT_KIND_MISMATCH/,
      '관측 런 eval-pins.json에 공개 합성 번들을 제출하면 즉시 HOLDOUT_KIND_MISMATCH로 거부되어야 합니다.',
    );
    assert.throws(
      () =>
        loadVerifiedHoldoutUniverse(obsHoldoutDir, {
          evalPins: {
            ...defaultPins,
            expectedHoldoutDatasetKind: 'observed_daily_adjusted',
            expectedHoldoutFullInputSha256: 'b'.repeat(64),
          },
        }),
      /HOLDOUT_PIN_MISMATCH/,
    );
  } finally {
    rmSync(workTmpDir, { recursive: true, force: true });
  }
});

test('12. [Carbon M2] bindGenomeToUniverse는 safeAsset을 우선 예약하고 단일·포트폴리오 게놈 모두 UNIVERSE_BIND_INVALID 없이 Holdout에 바인딩한다', async () => {
  const { bindGenomeToUniverse, scoreGenomeOnUniverse } = await loadScorerModule();
  const holdoutU = createHoldoutBenchmarkUniverse();
  const holdoutCodes = new Set(holdoutU.assets.map((a) => a.code));
  const baseSingle = JSON.parse(readFileSync(CANDIDATE_PATH, 'utf8')) as StrategyGenomeV1;

  // 12-1) 단일 게놈 + Holdout 미노출 safeAsset('900010') + 9종목(Holdout과 겹치지 않는 다수 종목 포함)
  const singleWithMissingSafeDraft: Omit<StrategyGenomeV1, 'id'> = {
    ...baseSingle,
    universe: {
      codes: ['900001', '900002', '900003', '900004', '900005', '900006', '900007', '900008', '900009'],
      safeAsset: '900010',
    },
  };
  const singleWithMissingSafe: StrategyGenomeV1 = {
    ...singleWithMissingSafeDraft,
    id: computeGenomeId(singleWithMissingSafeDraft),
  };
  assert.equal(validateStrategyGenome(singleWithMissingSafe).ok, true);

  const boundSingle1 = bindGenomeToUniverse(singleWithMissingSafe, holdoutU);
  assert.equal(boundSingle1.universe.safeAsset, '900104', 'BondETF(900104)가 우선 safeAsset으로 예약되어야 합니다.');
  assert.equal(boundSingle1.universe.codes.includes('900104'), false, '예약된 safeAsset이 codes에 중복 편입되면 안 됩니다.');
  assert.ok(boundSingle1.universe.codes.every((c) => holdoutCodes.has(c)));

  // 12-2) 단일 게놈 + 이미 Holdout에 존재하는 safeAsset('900104') + 10개 미노출 위험 종목(충돌 유발 시나리오)
  const singleWithPresentSafeDraft: Omit<StrategyGenomeV1, 'id'> = {
    ...baseSingle,
    universe: {
      codes: ['900001', '900007', '900008', '900009', '800001', '800002', '800003', '800004', '800005', '800006'],
      safeAsset: '900104',
    },
  };
  const singleWithPresentSafe: StrategyGenomeV1 = {
    ...singleWithPresentSafeDraft,
    id: computeGenomeId(singleWithPresentSafeDraft),
  };
  assert.equal(validateStrategyGenome(singleWithPresentSafe).ok, true);

  const boundSingle2 = bindGenomeToUniverse(singleWithPresentSafe, holdoutU);
  assert.equal(boundSingle2.universe.safeAsset, '900104');
  assert.equal(boundSingle2.universe.codes.includes('900104'), false);
  assert.equal(boundSingle2.universe.codes.length, 9);
  const scoredSingle = scoreGenomeOnUniverse(singleWithPresentSafe, holdoutU, 'holdout');
  assert.equal(typeof scoredSingle.totalScore, 'number');

  // 12-3) 포트폴리오 게놈: signal.safeAsset='900010'(미노출), universe.safeAsset=null(명시적 null), assets는 Holdout에 전부 존재
  const portNullUniSafeDraft: Omit<StrategyGenomeV1, 'id'> = {
    schemaVersion: 'strategy-genome/1',
    parentId: null,
    family: 'portfolio_allocation',
    signal: {
      kind: 'dual_momentum',
      assets: ['900001', '900002', '900003'],
      safeAsset: '900010',
      rebalanceDays: 20,
      lookbackDays: 60,
    },
    universe: {
      codes: ['900001', '900002', '900003'],
      safeAsset: null,
    },
    execution: { timing: 'next_open', rebalanceDays: 20 },
    sizing: { kind: 'all_in', maxAllocationPct: 100 },
    risk: { unconstrained: true, rules: [] },
    parents: [],
    provenance: { origin: 'test_fixture' },
  };
  const portNullUniSafe: StrategyGenomeV1 = {
    ...portNullUniSafeDraft,
    id: computeGenomeId(portNullUniSafeDraft),
  };
  assert.equal(validateStrategyGenome(portNullUniSafe).ok, true);

  const boundPort1 = bindGenomeToUniverse(portNullUniSafe, holdoutU);
  assert.equal(boundPort1.signal.kind, 'dual_momentum');
  if (boundPort1.signal.kind === 'dual_momentum') {
    assert.equal(boundPort1.signal.safeAsset, '900104', 'universe.safeAsset이 null이어도 signal.safeAsset은 독립 바인딩되어야 합니다.');
    assert.equal(boundPort1.signal.assets.includes('900104'), false);
  }
  assert.equal(boundPort1.universe.safeAsset, null, '명시적 universe.safeAsset=null은 그대로 보존되어야 합니다.');

  // 12-4) 포트폴리오 게놈: signal.safeAsset='900103'(Holdout 존재), universe.safeAsset='900010'(미노출), assets 일부 미노출
  const portSplitSafeDraft: Omit<StrategyGenomeV1, 'id'> = {
    ...portNullUniSafeDraft,
    signal: {
      kind: 'faber_gtaa',
      assets: ['900001', '900007', '900008', '900009'],
      safeAsset: '900103',
      rebalanceDays: 20,
      smaPeriod: 100,
    },
    universe: {
      codes: ['900001', '900007', '900008', '900009'],
      safeAsset: '900010',
    },
  };
  const portSplitSafe: StrategyGenomeV1 = {
    ...portSplitSafeDraft,
    id: computeGenomeId(portSplitSafeDraft),
  };
  assert.equal(validateStrategyGenome(portSplitSafe).ok, true);

  const boundPort2 = bindGenomeToUniverse(portSplitSafe, holdoutU);
  if (boundPort2.signal.kind === 'faber_gtaa') {
    assert.equal(boundPort2.signal.safeAsset, '900103', 'Holdout에 존재하는 signal.safeAsset(900103)은 유지되어야 합니다.');
    assert.equal(boundPort2.signal.assets.includes('900103'), false);
    assert.equal(boundPort2.signal.assets.includes('900104'), false);
    assert.ok(boundPort2.signal.assets.every((c) => holdoutCodes.has(c)));
  }
  assert.equal(boundPort2.universe.safeAsset, '900104', '미노출 universe.safeAsset은 독립적으로 BondETF(900104)로 바인딩되어야 합니다.');
  assert.equal(boundPort2.universe.codes.includes('900104'), false);
  assert.equal(boundPort2.universe.codes.includes('900103'), false);

  const scoredPort = scoreGenomeOnUniverse(portSplitSafe, holdoutU, 'holdout');
  assert.equal(typeof scoredPort.totalScore, 'number');
});

test('13. [Carbon M1 + Astra M3 + Astra m1] research-export는 dangling/순환 symlink·bare Git·.git 내부를 거부하고 force 교체 실패 시 기존 0400 권한을 보존한다', () => {
  const workTmpDir = mkdtempSync(path.join(tmpdir(), 'gon-stock03-export-hardening-'));
  try {
    // 13-1) 저장소 내부 미생성 경로를 가리키는 dangling symlink -> FORBIDDEN_REPO_OUTPUT_DIR
    const danglingToRepo = path.join(workTmpDir, 'dangling-to-repo');
    symlinkSync(path.join(REPO_ROOT, 'rsi', 'does-not-exist-yet', 'sealed'), danglingToRepo);
    assert.throws(
      () => assertOutsideGitRepository(danglingToRepo),
      (err: unknown) => err instanceof ResearchExportError && err.code === 'FORBIDDEN_REPO_OUTPUT_DIR',
    );
    assert.throws(
      () => assertOutsideGitRepository(path.join(danglingToRepo, 'nested-child')),
      (err: unknown) => err instanceof ResearchExportError && err.code === 'FORBIDDEN_REPO_OUTPUT_DIR',
    );

    // 13-2) 저장소 외부 미생성 경로를 가리키는 dangling symlink -> FORBIDDEN_SYMLINK_OUTPUT_DIR
    const danglingOutside = path.join(workTmpDir, 'dangling-outside');
    symlinkSync(path.join(workTmpDir, 'target-does-not-exist'), danglingOutside);
    assert.throws(
      () => assertOutsideGitRepository(danglingOutside),
      (err: unknown) => err instanceof ResearchExportError && err.code === 'FORBIDDEN_SYMLINK_OUTPUT_DIR',
    );
    assert.throws(
      () => assertOutsideGitRepository(path.join(danglingOutside, 'sub')),
      (err: unknown) => err instanceof ResearchExportError && err.code === 'FORBIDDEN_SYMLINK_OUTPUT_DIR',
    );

    // 13-3) 순환 심볼릭 링크 -> FORBIDDEN_SYMLINK_OUTPUT_DIR
    const loopA = path.join(workTmpDir, 'loop-a');
    const loopB = path.join(workTmpDir, 'loop-b');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    assert.throws(
      () => assertOutsideGitRepository(loopA),
      (err: unknown) => err instanceof ResearchExportError && err.code === 'FORBIDDEN_SYMLINK_OUTPUT_DIR',
    );

    // 13-4) bare Git 저장소 및 하위 경로 거부 -> FORBIDDEN_REPO_OUTPUT_DIR
    const bareRepoDir = path.join(workTmpDir, 'sample-bare.git');
    execFileSync('git', ['init', '--bare', '-b', 'main', bareRepoDir], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 10_000,
    });
    for (const target of [
      bareRepoDir,
      path.join(bareRepoDir, 'sealed-out'),
      path.join(bareRepoDir, 'objects', 'sealed-out'),
    ]) {
      assert.throws(
        () => assertOutsideGitRepository(target),
        (err: unknown) => err instanceof ResearchExportError && err.code === 'FORBIDDEN_REPO_OUTPUT_DIR',
        `bare Git 경로(${target})는 거부되어야 합니다.`,
      );
    }

    // 13-5) 일반 Git 저장소 `.git` 관리 디렉터리 내부 거부 -> FORBIDDEN_REPO_OUTPUT_DIR
    const normalRepoDir = path.join(workTmpDir, 'sample-normal-repo');
    execFileSync('git', ['init', '-b', 'main', normalRepoDir], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 10_000,
    });
    assert.throws(
      () => assertOutsideGitRepository(path.join(normalRepoDir, '.git', 'sealed-out')),
      (err: unknown) => err instanceof ResearchExportError && err.code === 'FORBIDDEN_REPO_OUTPUT_DIR',
    );

    // 13-6) force 교체 실패 시 기존 0400 파일 권한·내용 완전 보존 및 임시 파일 정리
    const sealDir = path.join(workTmpDir, 'atomic-seal-dir');
    mkdirSync(sealDir, { recursive: true, mode: 0o700 });
    const sealedFile = path.join(sealDir, 'holdout-benchmark.json');
    writeSealedReadOnlyFile(sealedFile, '{"v":1}\n', false);
    assert.equal(lstatSync(sealedFile).mode & 0o777, 0o400);

    // 13-6a) rename 단계 실패 주입
    assert.throws(
      () =>
        writeSealedReadOnlyFile(sealedFile, '{"v":2}\n', true, {
          rename: () => {
            throw new Error('INJECTED_RENAME_EIO');
          },
        }),
      /INJECTED_RENAME_EIO/,
    );
    assert.equal(lstatSync(sealedFile).mode & 0o777, 0o400, '교체 실패 후에도 기존 파일 권한은 0400이어야 합니다.');
    assert.equal(readFileSync(sealedFile, 'utf8'), '{"v":1}\n', '교체 실패 후에도 기존 파일 내용이 유지되어야 합니다.');
    assert.deepEqual(
      readdirSync(sealDir).filter((f) => f.startsWith('.tmp-sealed-')),
      [],
      '실패한 임시 파일이 잔존하면 안 됩니다.',
    );

    // 13-6b) 실제 OS 쓰기 실패(디렉터리 읽기 전용 0500) 시 기존 파일 권한 0400 유지
    chmodSync(sealDir, 0o500);
    try {
      assert.throws(() => writeSealedReadOnlyFile(sealedFile, '{"v":3}\n', true));
      assert.equal(lstatSync(sealedFile).mode & 0o777, 0o400);
      assert.equal(readFileSync(sealedFile, 'utf8'), '{"v":1}\n');
    } finally {
      chmodSync(sealDir, 0o700);
    }

    // 13-6c) 정상 --force 교체 시 0400 권한 및 새 내용 반영
    writeSealedReadOnlyFile(sealedFile, '{"v":4}\n', true);
    assert.equal(lstatSync(sealedFile).mode & 0o777, 0o400);
    assert.equal(readFileSync(sealedFile, 'utf8'), '{"v":4}\n');
  } finally {
    rmSync(workTmpDir, { recursive: true, force: true });
  }
});

test('14. [Astra M4 + Carbon m2] observed-export는 비통과/미완료 run을 rejectedRuns[]로 배제하고 단기 종목을 skippedShortCodes[]로 분리하며 --codes 필터를 지원한다', () => {
  const workTmpDir = mkdtempSync(path.join(tmpdir(), 'gon-stock03-obs-quality-'));

  const buildWeekdayYmds = (startIso: string, count: number): string[] => {
    const out: string[] = [];
    const cur = new Date(`${startIso}T00:00:00Z`);
    while (out.length < count) {
      if (cur.getUTCDay() !== 0 && cur.getUTCDay() !== 6) {
        out.push(cur.toISOString().slice(0, 10).replaceAll('-', ''));
      }
      cur.setUTCDate(cur.getUTCDate() + 1);
    }
    return out;
  };

  try {
    // 14-1) 품질 실패/미완료 run만 존재하는 DB -> NO_ELIGIBLE_OBSERVED_RUNS로 실패, 비통과 run 절대 내보내지 않음
    const failOnlyDbPath = path.join(workTmpDir, 'fail-only.sqlite');
    const failDb = new DatabaseSync(failOnlyDbPath);
    try {
      failDb.exec(`
        CREATE TABLE daily_runs (id TEXT PRIMARY KEY, body TEXT NOT NULL);
        CREATE TABLE daily_bars (run_id TEXT NOT NULL, date TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(run_id, date));
      `);
      const badRuns = [
        { id: 'r-failed', code: '005930', adjustment: 'adjusted', coverageComplete: true, nextDate: null, status: { complete: true }, quality: { state: 'failed' } },
        { id: 'r-unverified', code: '000660', adjustment: 'adjusted', coverageComplete: true, nextDate: null, status: { complete: true }, quality: { state: 'unverified' } },
        { id: 'r-partial-cov', code: '035420', adjustment: 'adjusted', coverageComplete: false, nextDate: null, status: { complete: true }, quality: { state: 'passed' } },
        { id: 'r-partial-next', code: '051910', adjustment: 'adjusted', coverageComplete: true, nextDate: '20250215', status: { complete: true }, quality: { state: 'passed' } },
        { id: 'r-status-inc', code: '069500', adjustment: 'adjusted', coverageComplete: true, nextDate: null, status: { complete: false, phase: 'loading' }, quality: { state: 'passed' } },
        { id: 'r-status-err', code: '105560', adjustment: 'adjusted', coverageComplete: true, nextDate: null, status: { complete: true, error: 'rate limit' }, quality: { state: 'passed' } },
      ];
      const insRun = failDb.prepare('INSERT INTO daily_runs VALUES (?, ?)');
      const insBar = failDb.prepare('INSERT INTO daily_bars VALUES (?, ?, ?)');
      const dates20 = buildWeekdayYmds('2025-01-02', 20);
      for (const r of badRuns) {
        insRun.run(r.id, JSON.stringify(r));
        for (const d of dates20) {
          insBar.run(r.id, d, JSON.stringify({ date: d, open: 10000, high: 10100, low: 9900, close: 10050, volume: 100000 }));
        }
      }
    } finally {
      failDb.close();
    }

    const failOutDir = path.join(workTmpDir, 'fail-out');
    assert.throws(
      () => exportObservedFromSqlite({ dbPath: failOnlyDbPath, outDir: failOutDir }),
      (err: unknown) => {
        if (!(err instanceof ResearchExportError) || err.code !== 'NO_ELIGIBLE_OBSERVED_RUNS') {
          return false;
        }
        const rejected = (err.details?.rejectedRuns as Array<{ runId: string }>) ?? [];
        return rejected.length === 6;
      },
    );
    assert.equal(existsSync(failOutDir), false, '통과 run이 0건이면 출력 디렉터리/파일을 생성하지 않아야 합니다.');

    // 14-2) 주력 장기 3종목(100일) + 단기 신규상장 1종목(15일) + 품질 실패/미완료 2종목 혼합 DB
    const mixedDbPath = path.join(workTmpDir, 'mixed.sqlite');
    const mixedDb = new DatabaseSync(mixedDbPath);
    try {
      mixedDb.exec(`
        CREATE TABLE daily_runs (id TEXT PRIMARY KEY, body TEXT NOT NULL);
        CREATE TABLE daily_bars (run_id TEXT NOT NULL, date TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(run_id, date));
        CREATE TABLE market_instruments (code TEXT PRIMARY KEY, exchange TEXT NOT NULL, body TEXT NOT NULL);
      `);
      const insInst = mixedDb.prepare('INSERT INTO market_instruments VALUES (?, ?, ?)');
      const insRun = mixedDb.prepare('INSERT INTO daily_runs VALUES (?, ?)');
      const insBar = mixedDb.prepare('INSERT INTO daily_bars VALUES (?, ?, ?)');
      const dates100 = buildWeekdayYmds('2024-09-02', 100);
      const datesShort15 = dates100.slice(-15);

      const specs = [
        { id: 'run-005930', code: '005930', kind: 'stock', dates: dates100, coverageComplete: true, qualityState: 'passed' },
        { id: 'run-000660', code: '000660', kind: 'stock', dates: dates100, coverageComplete: true, qualityState: 'passed' },
        { id: 'run-069500', code: '069500', kind: 'etf', dates: dates100, coverageComplete: true, qualityState: 'passed' },
        { id: 'run-450000', code: '450000', kind: 'stock', dates: datesShort15, coverageComplete: true, qualityState: 'passed' },
        { id: 'run-035420', code: '035420', kind: 'stock', dates: dates100, coverageComplete: true, qualityState: 'failed' },
        { id: 'run-051910', code: '051910', kind: 'stock', dates: dates100, coverageComplete: false, qualityState: 'passed' },
      ];
      for (const s of specs) {
        insInst.run(s.code, 'KOSPI', JSON.stringify({ code: s.code, name: `종목-${s.code}`, kind: s.kind }));
        insRun.run(
          s.id,
          JSON.stringify({
            id: s.id,
            code: s.code,
            adjustment: 'adjusted',
            to: s.dates[s.dates.length - 1],
            coverageComplete: s.coverageComplete,
            nextDate: null,
            status: { complete: true, error: null },
            quality: { state: s.qualityState },
          }),
        );
        for (let i = 0; i < s.dates.length; i += 1) {
          const px = 50_000 + i * 50;
          insBar.run(
            s.id,
            s.dates[i],
            JSON.stringify({ date: s.dates[i], open: px, high: px + 300, low: px - 300, close: px + 100, volume: 500_000 }),
          );
        }
      }
    } finally {
      mixedDb.close();
    }

    const mixedOutDir = path.join(workTmpDir, 'mixed-out');
    const mixedSummary = exportObservedFromSqlite({ dbPath: mixedDbPath, outDir: mixedOutDir });
    assert.deepEqual(mixedSummary.exportedCodes, ['000660', '005930', '069500']);
    assert.equal(mixedSummary.tradingDays, 100, '단기 종목 1건으로 인해 주력 100일 교집합이 절단되면 안 됩니다.');
    assert.deepEqual(mixedSummary.skippedShortCodes, ['450000']);
    assert.deepEqual(mixedSummary.skippedCodes, ['450000']);
    assert.deepEqual(
      mixedSummary.rejectedRuns.map((r) => r.code).sort(),
      ['035420', '051910'],
    );
    assert.ok(/^[0-9a-f]{64}$/.test(mixedSummary.datasetSha));

    // 14-3) CLI --codes 필터 지원 및 잘못된 코드 거부
    const filteredOutDir = path.join(workTmpDir, 'filtered-out');
    const cliFiltered = spawnSync(
      process.execPath,
      [
        '--no-warnings',
        EXPORT_SCRIPT_PATH,
        '--mode',
        'observed-export',
        '--db',
        mixedDbPath,
        '--out-dir',
        filteredOutDir,
        '--codes',
        '005930,069500',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    assert.equal(cliFiltered.status, 0, `--codes 필터 실행 실패: ${cliFiltered.stderr}`);
    const filteredSummary = JSON.parse(cliFiltered.stdout.trim());
    assert.deepEqual(filteredSummary.exportedCodes, ['005930', '069500']);
    assert.equal(filteredSummary.tradingDays, 100);
    assert.deepEqual(filteredSummary.skippedShortCodes, []);
    assert.deepEqual(filteredSummary.rejectedRuns, []);

    const cliBadCodes = spawnSync(
      process.execPath,
      [
        '--no-warnings',
        EXPORT_SCRIPT_PATH,
        '--mode',
        'observed-export',
        '--db',
        mixedDbPath,
        '--out-dir',
        path.join(workTmpDir, 'bad-codes-out'),
        '--codes',
        'BAD-CODE',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    assert.notEqual(cliBadCodes.status, 0);
    assert.ok(cliBadCodes.stderr.includes('INVALID_CODES_FILTER'));
  } finally {
    rmSync(workTmpDir, { recursive: true, force: true });
  }
});

test('15. [Astra M5] 실제 decideKeepOrRevert 런타임 판정(KEEP/HOLDOUT_REGRESSION/INSUFFICIENT_IMPROVEMENT) 및 rsi-ledger/2 원장 전이를 검증한다', async () => {
  const { loadVerifiedHoldoutUniverse, scoreGenomeOnUniverse } = await loadScorerModule();
  const { buildCandidatePatchProposal } = await loadProposeModule();
  const workTmpDir = mkdtempSync(path.join(tmpdir(), 'gon-stock03-rsi-ledger-v2-'));
  const sealedHoldoutDir = path.join(workTmpDir, 'sealed-holdout');

  try {
    exportSyntheticHoldout({ outDir: sealedHoldoutDir });
    const trainU = createTrainBenchmarkUniverse();
    const holdoutU = loadVerifiedHoldoutUniverse(sealedHoldoutDir);

    const { contract } = parseAndValidateProgramMdStandalone(readFileSync(PROGRAM_MD_PATH, 'utf8'));
    const baseUtf8 = readFileSync(CANDIDATE_PATH, 'utf8');
    const baseSha = sha256Hex(baseUtf8);
    const baseGenome = JSON.parse(baseUtf8) as StrategyGenomeV1;

    // propose.mjs에서 실제 3연속 제안 추출:
    // prop1(risk-vol-target-15), prop2(sizing-vol-target-18), prop3(sizing-atr-risk-120)
    const proposals: Array<{ hypothesis: string; genome: StrategyGenomeV1 }> = [];
    const propHistory: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 3; i += 1) {
      const p = buildCandidatePatchProposal({
        v: 1,
        iteration: i + 1,
        baselineTrainScore: 54.158,
        lowestComponents: [{ id: 'tailRiskQuality', normalizedScore: 0.45, weight: 0.2 }],
        history: propHistory,
        files: [{ path: 'rsi/candidate.json', sha256: baseSha, utf8: baseUtf8 }],
      });
      assert.equal(p.kind, 'patch');
      proposals.push({ hypothesis: p.hypothesis!, genome: JSON.parse(p.edits![0].utf8) });
      propHistory.push({ hypothesis: p.hypothesis });
    }

    const tsMomGenome = JSON.parse(readFileSync(path.join(SEEDS_DIR, 'seed-ts-momentum.json'), 'utf8')) as StrategyGenomeV1;
    const rsi2Genome = JSON.parse(readFileSync(path.join(SEEDS_DIR, 'seed-rsi2.json'), 'utf8')) as StrategyGenomeV1;

    const scorePair = (g: StrategyGenomeV1) => ({
      train: scoreGenomeOnUniverse(g, trainU, 'train'),
      holdout: scoreGenomeOnUniverse(g, holdoutU, 'holdout'),
    });

    const baseScores = scorePair(baseGenome);
    const prop1Scores = scorePair(proposals[0].genome);
    const prop2Scores = scorePair(proposals[1].genome);
    const prop3Scores = scorePair(proposals[2].genome);
    const overfitScores = scorePair(tsMomGenome);
    const degradedScores = scorePair(rsi2Genome);

    // 로컬 gon-orca-bots 실모듈(rsi-climber.mjs, rsi-program.mjs) 동적 로드
    const climberPath = resolveGonOrcaBotsModule('rsi-climber.mjs');
    const programModPath = resolveGonOrcaBotsModule('rsi-program.mjs');
    const realClimber = climberPath ? await import(pathToFileURL(climberPath).href) : null;
    const realProgram = programModPath ? await import(pathToFileURL(programModPath).href) : null;

    const evalVerdict = (ctx: Parameters<typeof decideKeepOrRevertContract>[0]) => {
      const standalone = decideKeepOrRevertContract(ctx);
      if (realClimber?.decideKeepOrRevert) {
        const real = realClimber.decideKeepOrRevert(ctx);
        assert.equal(real.action, standalone.action, '실모듈 decideKeepOrRevert action 불일치');
        assert.equal(real.reasonCode, standalone.reasonCode, '실모듈 decideKeepOrRevert reasonCode 불일치');
        assert.equal(real.trainDelta, standalone.trainDelta);
        assert.equal(real.holdoutDelta, standalone.holdoutDelta);
        return real;
      }
      return standalone;
    };

    const runId = 'run-test-20261202-001';
    const programSha = sha256Hex(readFileSync(PROGRAM_MD_PATH, 'utf8'));
    const lineageId = realProgram?.computeLineageId
      ? realProgram.computeLineageId(contract.project, programSha)
      : `lin-${sha256Hex(`${contract.project}:${programSha}`).slice(0, 12)}`;
    const nodeIdFor = (iter: number) =>
      realProgram?.computeNodeId
        ? realProgram.computeNodeId(runId, iter)
        : `node-${sha256Hex(`${runId}:${iter}`).slice(0, 16)}`;

    const startSha = sha256Hex('commit-start').slice(0, 40);
    const keepSha1 = sha256Hex('commit-keep-1').slice(0, 40);
    const keepSha2 = sha256Hex('commit-keep-2').slice(0, 40);

    const ledgerPath = path.join(workTmpDir, 'ledger.jsonl');
    const records: Array<Record<string, any>> = [];
    const appendRec = (rec: Record<string, any>) => {
      records.push(rec);
      if (realProgram?.appendLedgerV2Record) {
        realProgram.appendLedgerV2Record(ledgerPath, rec);
      } else {
        writeFileSync(ledgerPath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
      }
    };

    appendRec({
      schema: 'rsi-ledger/2',
      type: 'run_start',
      runId,
      lineageId,
      project: contract.project,
      startSha,
      baseline: {
        train: baseScores.train.totalScore,
        deterministic: baseScores.train.deterministicScore,
        holdout: baseScores.holdout.totalScore,
        holdoutPassed: baseScores.holdout.hardGatesPassed,
        metricVector: baseScores.train.metricVector,
      },
    });

    let curParentNodeId: string | null = null;
    let curParentSha = startSha;
    let curTrain = baseScores.train;
    let curHoldout = baseScores.holdout;
    const initialHoldoutScore = baseScores.holdout.totalScore;

    // Iteration 1: KEEP (prop1: Train 상승 + Holdout 비회귀)
    const v1 = evalVerdict({
      hardGatesPassed: prop1Scores.train.hardGatesPassed && prop1Scores.holdout.hardGatesPassed,
      baselineTrainScore: curTrain.totalScore,
      candidateTrainScore: prop1Scores.train.totalScore,
      baselineDeterministicScore: curTrain.deterministicScore,
      candidateDeterministicScore: prop1Scores.train.deterministicScore,
      baselineHoldoutScore: curHoldout.totalScore,
      candidateHoldoutScore: prop1Scores.holdout.totalScore,
      initialHoldoutScore,
      minImprovement: contract.budget.minImprovement,
      holdoutTolerance: contract.budget.holdoutTolerance,
      cumulativeHoldoutTolerance: contract.budget.cumulativeHoldoutTolerance,
      requireHoldout: true,
      requireDeterministicGain: contract.evaluation.requireDeterministicGain,
    });
    assert.equal(v1.action, 'KEEP');
    assert.equal(v1.reasonCode, 'SCORE_IMPROVED_AND_VERIFIED');
    const node1 = nodeIdFor(1);
    appendRec({
      schema: 'rsi-ledger/2',
      type: 'PREPARE',
      runId,
      lineageId,
      iteration: 1,
      nodeId: node1,
      parentNodeId: curParentNodeId,
      parentSha: curParentSha,
      expectedCommit: keepSha1,
    });
    appendRec({
      schema: 'rsi-ledger/2',
      type: 'iteration',
      runId,
      lineageId,
      iteration: 1,
      nodeId: node1,
      parentNodeId: curParentNodeId,
      parentSha: curParentSha,
      candidateSha: keepSha1,
      resultSha: keepSha1,
      hypothesis: proposals[0].hypothesis,
      changedFiles: ['rsi/candidate.json'],
      action: v1.action,
      reasonCode: v1.reasonCode,
    });
    curParentNodeId = node1;
    curParentSha = keepSha1;
    curTrain = prop1Scores.train;
    curHoldout = prop1Scores.holdout;

    // Iteration 2: KEEP (prop2: 추가 Train 상승 + Holdout 비회귀)
    const v2 = evalVerdict({
      hardGatesPassed: prop2Scores.train.hardGatesPassed && prop2Scores.holdout.hardGatesPassed,
      baselineTrainScore: curTrain.totalScore,
      candidateTrainScore: prop2Scores.train.totalScore,
      baselineDeterministicScore: curTrain.deterministicScore,
      candidateDeterministicScore: prop2Scores.train.deterministicScore,
      baselineHoldoutScore: curHoldout.totalScore,
      candidateHoldoutScore: prop2Scores.holdout.totalScore,
      initialHoldoutScore,
      minImprovement: contract.budget.minImprovement,
      holdoutTolerance: contract.budget.holdoutTolerance,
      cumulativeHoldoutTolerance: contract.budget.cumulativeHoldoutTolerance,
      requireHoldout: true,
      requireDeterministicGain: contract.evaluation.requireDeterministicGain,
    });
    assert.equal(v2.action, 'KEEP');
    assert.equal(v2.reasonCode, 'SCORE_IMPROVED_AND_VERIFIED');
    const node2 = nodeIdFor(2);
    appendRec({
      schema: 'rsi-ledger/2',
      type: 'PREPARE',
      runId,
      lineageId,
      iteration: 2,
      nodeId: node2,
      parentNodeId: curParentNodeId,
      parentSha: curParentSha,
      expectedCommit: keepSha2,
    });
    appendRec({
      schema: 'rsi-ledger/2',
      type: 'iteration',
      runId,
      lineageId,
      iteration: 2,
      nodeId: node2,
      parentNodeId: curParentNodeId,
      parentSha: curParentSha,
      candidateSha: keepSha2,
      resultSha: keepSha2,
      hypothesis: proposals[1].hypothesis,
      changedFiles: ['rsi/candidate.json'],
      action: v2.action,
      reasonCode: v2.reasonCode,
    });
    curParentNodeId = node2;
    curParentSha = keepSha2;
    curTrain = prop2Scores.train;
    curHoldout = prop2Scores.holdout;

    // Iteration 3: REVERT (HOLDOUT_REGRESSION — seed-ts-momentum은 Train 크게 상승하나 Holdout 하락)
    const v3 = evalVerdict({
      hardGatesPassed: overfitScores.train.hardGatesPassed && overfitScores.holdout.hardGatesPassed,
      baselineTrainScore: curTrain.totalScore,
      candidateTrainScore: overfitScores.train.totalScore,
      baselineDeterministicScore: curTrain.deterministicScore,
      candidateDeterministicScore: overfitScores.train.deterministicScore,
      baselineHoldoutScore: curHoldout.totalScore,
      candidateHoldoutScore: overfitScores.holdout.totalScore,
      initialHoldoutScore,
      minImprovement: contract.budget.minImprovement,
      holdoutTolerance: contract.budget.holdoutTolerance,
      cumulativeHoldoutTolerance: contract.budget.cumulativeHoldoutTolerance,
      requireHoldout: true,
      requireDeterministicGain: contract.evaluation.requireDeterministicGain,
    });
    assert.equal(v3.action, 'REVERT');
    assert.equal(v3.reasonCode, 'HOLDOUT_REGRESSION');
    appendRec({
      schema: 'rsi-ledger/2',
      type: 'iteration',
      runId,
      lineageId,
      iteration: 3,
      nodeId: nodeIdFor(3),
      parentNodeId: curParentNodeId,
      parentSha: curParentSha,
      candidateSha: null,
      resultSha: curParentSha,
      hypothesis: '과적합 시계열 모멘텀 전환 [h:seed-ts-momentum]',
      changedFiles: ['rsi/candidate.json'],
      action: v3.action,
      reasonCode: v3.reasonCode,
    });

    // Iteration 4: REVERT (INSUFFICIENT_IMPROVEMENT — prop3은 prop2 대비 Train 소폭 상승(+0.031 < 0.25))
    const v4 = evalVerdict({
      hardGatesPassed: prop3Scores.train.hardGatesPassed,
      baselineTrainScore: curTrain.totalScore,
      candidateTrainScore: prop3Scores.train.totalScore,
      baselineDeterministicScore: curTrain.deterministicScore,
      candidateDeterministicScore: prop3Scores.train.deterministicScore,
      baselineHoldoutScore: curHoldout.totalScore,
      candidateHoldoutScore: prop3Scores.holdout.totalScore,
      initialHoldoutScore,
      minImprovement: contract.budget.minImprovement,
      holdoutTolerance: contract.budget.holdoutTolerance,
      cumulativeHoldoutTolerance: contract.budget.cumulativeHoldoutTolerance,
      requireHoldout: true,
      requireDeterministicGain: contract.evaluation.requireDeterministicGain,
    });
    assert.equal(v4.action, 'REVERT');
    assert.equal(v4.reasonCode, 'INSUFFICIENT_IMPROVEMENT');
    appendRec({
      schema: 'rsi-ledger/2',
      type: 'iteration',
      runId,
      lineageId,
      iteration: 4,
      nodeId: nodeIdFor(4),
      parentNodeId: curParentNodeId,
      parentSha: curParentSha,
      candidateSha: null,
      resultSha: curParentSha,
      hypothesis: proposals[2].hypothesis,
      changedFiles: ['rsi/candidate.json'],
      action: v4.action,
      reasonCode: v4.reasonCode,
    });

    // Iteration 5: REVERT (NO_DETERMINISTIC_GAIN — seed-rsi2 열화 후보)
    const v5 = evalVerdict({
      hardGatesPassed: degradedScores.train.hardGatesPassed,
      baselineTrainScore: curTrain.totalScore,
      candidateTrainScore: degradedScores.train.totalScore,
      baselineDeterministicScore: curTrain.deterministicScore,
      candidateDeterministicScore: degradedScores.train.deterministicScore,
      baselineHoldoutScore: curHoldout.totalScore,
      candidateHoldoutScore: degradedScores.holdout.totalScore,
      initialHoldoutScore,
      minImprovement: contract.budget.minImprovement,
      holdoutTolerance: contract.budget.holdoutTolerance,
      cumulativeHoldoutTolerance: contract.budget.cumulativeHoldoutTolerance,
      requireHoldout: true,
      requireDeterministicGain: contract.evaluation.requireDeterministicGain,
    });
    assert.equal(v5.action, 'REVERT');
    assert.equal(v5.reasonCode, 'NO_DETERMINISTIC_GAIN');
    appendRec({
      schema: 'rsi-ledger/2',
      type: 'iteration',
      runId,
      lineageId,
      iteration: 5,
      nodeId: nodeIdFor(5),
      parentNodeId: curParentNodeId,
      parentSha: curParentSha,
      candidateSha: null,
      resultSha: curParentSha,
      hypothesis: '열화 RSI(2) 전환 [h:seed-rsi2]',
      changedFiles: ['rsi/candidate.json'],
      action: v5.action,
      reasonCode: v5.reasonCode,
    });

    appendRec({
      schema: 'rsi-ledger/2',
      type: 'run_end',
      runId,
      lineageId,
      stopReason: 'COMPLETED',
      finalHeadSha: curParentSha,
      keptCount: 2,
      revertedCount: 3,
      errorCount: 0,
    });

    // 원장 전이 검증: parentNodeId·candidateSha 연쇄 확인
    const iterRecs = records.filter((r) => r.type === 'iteration');
    assert.equal(iterRecs[0].parentNodeId, null);
    assert.equal(iterRecs[0].candidateSha, keepSha1);
    assert.equal(iterRecs[1].parentNodeId, node1);
    assert.equal(iterRecs[1].candidateSha, keepSha2);
    assert.equal(iterRecs[2].parentNodeId, node2);
    assert.equal(iterRecs[2].candidateSha, null);
    assert.equal(iterRecs[2].reasonCode, 'HOLDOUT_REGRESSION');
    assert.equal(iterRecs[3].parentNodeId, node2);
    assert.equal(iterRecs[3].candidateSha, null);
    assert.equal(iterRecs[3].reasonCode, 'INSUFFICIENT_IMPROVEMENT');
    assert.equal(iterRecs[4].parentNodeId, node2);
    assert.equal(iterRecs[4].candidateSha, null);
    assert.equal(iterRecs[4].reasonCode, 'NO_DETERMINISTIC_GAIN');

    assert.equal(validateLedgerV2Standalone(records).valid, true);
    if (realProgram?.readRsiLedger && realProgram?.validateLedgerTransitions) {
      const parsedReal = realProgram.readRsiLedger(ledgerPath);
      const transReal = realProgram.validateLedgerTransitions(parsedReal);
      assert.equal(transReal.valid, true, `gon-orca-bots 원장 검증 실패: ${transReal.reason ?? ''}`);
      assert.equal(transReal.lastConfirmedSha, keepSha2);
    }

    // 반례: PREPARE가 누락된 위조 KEEP 원장은 거부되어야 함
    const forgedRecords = records.filter((r) => r.type !== 'PREPARE');
    assert.equal(validateLedgerV2Standalone(forgedRecords).valid, false);
    if (realProgram?.validateLedgerTransitions) {
      const forgedCheck = realProgram.validateLedgerTransitions({
        records: forgedRecords,
        corruptLines: 0,
        middleCorruptLines: 0,
        trailingPartialLine: false,
      });
      assert.equal(forgedCheck.valid, false);
    }
  } finally {
    rmSync(workTmpDir, { recursive: true, force: true });
  }
});

test('16. [Carbon m4 + m5] collectRelativeImportGraphAst는 비리터럴 동적 import(expr)를 차단하고 propose.mjs는 전략 패밀리 전환 시 진화된 sizing을 보존한다', async () => {
  const { buildCandidatePatchProposal } = await loadProposeModule();
  // 16-1) 비리터럴 동적 import(expr) AST 차단 반례 회귀 테스트
  const workTmpDir = mkdtempSync(path.join(tmpdir(), 'gon-stock03-ast-dyn-import-'));
  try {
    const dynIdentFile = path.join(workTmpDir, 'dyn-ident.mjs');
    writeFileSync(dynIdentFile, 'export async function load(p) { return import(p); }\n', 'utf8');
    assert.throws(
      () => collectRelativeImportGraphAst([dynIdentFile]),
      /비리터럴 동적 import/,
      '식별자 기반 동적 import(p)는 assert.fail로 차단되어야 합니다.',
    );

    const dynTemplateFile = path.join(workTmpDir, 'dyn-template.mjs');
    writeFileSync(dynTemplateFile, 'export async function load(x) { return import(`./mod-${x}.mjs`); }\n', 'utf8');
    assert.throws(
      () => collectRelativeImportGraphAst([dynTemplateFile]),
      /비리터럴 동적 import/,
      '템플릿 리터럴 기반 동적 import도 assert.fail로 차단되어야 합니다.',
    );

    // 정적 리터럴 동적 import('./dep.mjs')는 정상 수집
    const depFile = path.join(workTmpDir, 'dep.mjs');
    const staticDynFile = path.join(workTmpDir, 'static-dyn.mjs');
    writeFileSync(depFile, 'export const ok = true;\n', 'utf8');
    writeFileSync(staticDynFile, "export async function load() { return import('./dep.mjs'); }\n", 'utf8');
    const collected = collectRelativeImportGraphAst([staticDynFile]);
    assert.equal(collected.has(path.resolve(depFile)), true);
  } finally {
    rmSync(workTmpDir, { recursive: true, force: true });
  }

  // 16-2) propose.mjs seedFamilyMutations 진화 sizing 보존 회귀 테스트
  const baseGenome = JSON.parse(readFileSync(CANDIDATE_PATH, 'utf8')) as StrategyGenomeV1;
  const evolvedSizing = {
    kind: 'atr_risk' as const,
    atrPeriod: 14,
    riskPerTradeBps: 120,
    atrStopMultiple: 2.5,
    maxAllocationPct: 85,
  };
  const evolvedDraft: Omit<StrategyGenomeV1, 'id'> = {
    ...baseGenome,
    sizing: evolvedSizing,
    risk: {
      unconstrained: false,
      rules: [
        {
          kind: 'vol_target',
          params: { volLookback: 20, targetAnnualVolPct: 15, maxScale: 1 },
          provenance: { origin: 'induced', failureClusterId: 'TAIL' },
        },
      ],
    },
  };
  const evolvedGenome: StrategyGenomeV1 = {
    ...evolvedDraft,
    id: computeGenomeId(evolvedDraft),
  };
  assert.equal(validateStrategyGenome(evolvedGenome).ok, true);

  const evolvedUtf8 = `${JSON.stringify(evolvedGenome, null, 2)}\n`;
  const evolvedSha = sha256Hex(evolvedUtf8);

  // sizing·param 가설을 이미 시도한 이력을 주입해 seed-ts-momentum 및 seed-ibs 전환을 강제 유도
  const triedHistory = [
    { hypothesis: 'skip [h:sizing-vol-target-18]' },
    { hypothesis: 'skip [h:sizing-atr-risk-120]' },
    { hypothesis: 'skip [h:sizing-fixed-fraction-75]' },
    { hypothesis: 'skip [h:param-ma-8-35]' },
    { hypothesis: 'skip [h:param-ma-12-50]' },
    { hypothesis: 'skip [h:param-ma-sma-10-40]' },
  ];

  const propTsMom = buildCandidatePatchProposal({
    v: 1,
    iteration: 7,
    baselineTrainScore: 55,
    lowestComponents: [{ id: 'dsrQuality', normalizedScore: 0.3, weight: 0.25 }],
    history: triedHistory,
    files: [{ path: 'rsi/candidate.json', sha256: evolvedSha, utf8: evolvedUtf8 }],
  });
  assert.equal(propTsMom.kind, 'patch');
  assert.ok(propTsMom.hypothesis?.includes('[h:seed-ts-momentum]'));
  const mutatedTsMom = JSON.parse(propTsMom.edits![0].utf8) as StrategyGenomeV1;
  assert.equal(mutatedTsMom.signal.kind, 'ts_momentum');
  assert.deepEqual(
    mutatedTsMom.sizing,
    evolvedSizing,
    '이미 진화된 sizing(atr_risk)은 전략 패밀리 전환 시 seed.sizing(vol_target)으로 덮어쓰지 않고 보존되어야 합니다.',
  );
  assert.deepEqual(mutatedTsMom.risk, evolvedGenome.risk, '이미 유도된 적응형 리스크 가드레일도 보존되어야 합니다.');

  // 반대로 sizing.kind === 'all_in'인 경우에는 seed.sizing을 그대로 채택
  const allInDraft: Omit<StrategyGenomeV1, 'id'> = {
    ...evolvedDraft,
    sizing: { kind: 'all_in', maxAllocationPct: 100 },
  };
  const allInGenome: StrategyGenomeV1 = { ...allInDraft, id: computeGenomeId(allInDraft) };
  const allInUtf8 = `${JSON.stringify(allInGenome, null, 2)}\n`;
  const propFromAllIn = buildCandidatePatchProposal({
    v: 1,
    iteration: 7,
    baselineTrainScore: 55,
    lowestComponents: [{ id: 'dsrQuality', normalizedScore: 0.3, weight: 0.25 }],
    history: triedHistory,
    files: [{ path: 'rsi/candidate.json', sha256: sha256Hex(allInUtf8), utf8: allInUtf8 }],
  });
  assert.equal(propFromAllIn.kind, 'patch');
  const mutatedFromAllIn = JSON.parse(propFromAllIn.edits![0].utf8) as StrategyGenomeV1;
  assert.equal(mutatedFromAllIn.sizing.kind, 'vol_target', 'all_in 출발 시에는 시드 기본 sizing을 채택해야 합니다.');
});

test('17. [Astra R2 M1] clearenv 모사 동결 eval-pins.json 양 split 동일 적용·CLI --cumulative-trials 지원 및 비정상 입력/손상 eval-pins Fail-Closed 검증', () => {
  const { contract } = parseAndValidateProgramMdStandalone(readFileSync(PROGRAM_MD_PATH, 'utf8'));
  const evalSnapDir = createIsolatedFrozenEvalSnapshot(contract.frozen.repoPaths);
  const workTmpDir = mkdtempSync(path.join(tmpdir(), 'gon-stock03-rsi-clearenv-pins-'));
  const sealedHoldoutDir = path.join(workTmpDir, 'sealed-holdout');

  try {
    assert.equal(existsSync(path.join(evalSnapDir, 'node_modules')), false);
    assert.equal(existsSync(path.join(evalSnapDir, 'rsi/eval/eval-pins.json')), true);

    exportSyntheticHoldout({ outDir: sealedHoldoutDir });

    const subjStdout = execFileSync(
      process.execPath,
      ['--no-warnings', path.join(evalSnapDir, 'rsi/eval/subject.mjs')],
      {
        cwd: REPO_ROOT,
        env: { RSI_SPLIT: 'train', RSI_EVAL_STAGE: 'subject' },
        encoding: 'utf8',
        timeout: 15_000,
      },
    );
    const captureFile = writeCaptureEnvelope(workTmpDir, 'capture.json', subjStdout);

    const runClearenvScorer = (
      snapDir: string,
      split: 'train' | 'holdout',
      extraArgs: string[] = [],
    ) => {
      const args = ['--no-warnings', path.join(snapDir, 'rsi/eval/scorer.mjs'), captureFile];
      if (split === 'holdout') args.push(sealedHoldoutDir);
      args.push(...extraArgs);
      return spawnSync(process.execPath, args, {
        cwd: tmpdir(),
        // bwrap --clearenv 모사: 외부 환경변수 전면 제거
        env: { RSI_SPLIT: split, RSI_EVAL_STAGE: 'scorer' },
        encoding: 'utf8',
        timeout: 60_000,
      });
    };

    // 17-1) 기본 eval-pins.json(72)에서 clearenv 양 split 실행
    const baseTrain = runClearenvScorer(evalSnapDir, 'train');
    assert.equal(baseTrain.status, 0, `clearenv 기본 train 실패: ${baseTrain.stderr}`);
    const baseTrainJson = JSON.parse(baseTrain.stdout.trim());
    assert.equal(baseTrainJson.meta.nBudget, 72);
    assert.equal(baseTrainJson.meta.nCumulative, 72);
    assert.equal(baseTrainJson.meta.nCumulativeSource, 'eval_pins');

    // 17-2) 동결 스냅샷의 eval-pins.json cumulativeTrials를 288로 갱신 -> clearenv에서 train·holdout 양 split 동일하게 288 적용
    const pinsPath = path.join(evalSnapDir, 'rsi/eval/eval-pins.json');
    const origPins = JSON.parse(readFileSync(pinsPath, 'utf8'));
    writeFileSync(
      pinsPath,
      `${JSON.stringify({ ...origPins, cumulativeTrials: 288 }, null, 2)}\n`,
      'utf8',
    );

    const train288 = runClearenvScorer(evalSnapDir, 'train');
    const holdout288 = runClearenvScorer(evalSnapDir, 'holdout');
    assert.equal(train288.status, 0, `clearenv train(288) 실패: ${train288.stderr}`);
    assert.equal(holdout288.status, 0, `clearenv holdout(288) 실패: ${holdout288.stderr}`);

    for (const [label, res] of [
      ['train', train288],
      ['holdout', holdout288],
    ] as const) {
      assert.ok(res.stderr.includes('nBudget=72'), `${label}: stderr nBudget 누락`);
      assert.ok(res.stderr.includes('nCumulative=288'), `${label}: stderr nCumulative=288 누락`);
      assert.ok(res.stderr.includes('nCumulativeSource=eval_pins'), `${label}: stderr nCumulativeSource 누락`);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.hardGatesPassed, true);
      assert.equal(parsed.meta.nBudget, 72);
      assert.equal(parsed.meta.nCumulative, 288);
      assert.equal(parsed.meta.nCumulativeSource, 'eval_pins');
    }
    const train288Json = JSON.parse(train288.stdout.trim());
    assert.ok(
      train288Json.metricVector.dsrQuality <= baseTrainJson.metricVector.dsrQuality,
      'cumulativeTrials 증가(72->288) 시 dsrQuality는 단조 비증가해야 합니다.',
    );

    // 17-2b) clearenv에서 동결 eval-pins(288)와 Holdout manifest.cumulativeTrials 불일치(72)->HOLDOUT_TRIALS_MISMATCH, 일치(288)->통과
    const snapManifestPath = path.join(sealedHoldoutDir, 'manifest.json');
    const origSnapManifest = JSON.parse(readFileSync(snapManifestPath, 'utf8'));
    const setSnapManifestTrials = (val: number | undefined) => {
      chmodSync(snapManifestPath, 0o600);
      const next = { ...origSnapManifest };
      if (val === undefined) {
        delete next.cumulativeTrials;
      } else {
        next.cumulativeTrials = val;
      }
      writeFileSync(snapManifestPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
      chmodSync(snapManifestPath, 0o400);
    };
    try {
      setSnapManifestTrials(72);
      const holdoutMismatch288 = runClearenvScorer(evalSnapDir, 'holdout');
      assert.notEqual(holdoutMismatch288.status, 0);
      assert.ok(
        holdoutMismatch288.stderr.includes('HOLDOUT_TRIALS_MISMATCH'),
        `clearenv manifest 불일치(72 vs 288) HOLDOUT_TRIALS_MISMATCH 누락: ${holdoutMismatch288.stderr}`,
      );

      setSnapManifestTrials(288);
      const holdoutMatch288 = runClearenvScorer(evalSnapDir, 'holdout');
      assert.equal(holdoutMatch288.status, 0, `clearenv manifest 일치(288) 실패: ${holdoutMatch288.stderr}`);
      assert.equal(JSON.parse(holdoutMatch288.stdout.trim()).meta.nCumulative, 288);
    } finally {
      setSnapManifestTrials(undefined);
    }

    // 17-3) CLI --cumulative-trials <N> 및 --cumulative-trials=<N> 지원(양 split 동일 적용 + 하향 불가)
    const trainCliSpace = runClearenvScorer(evalSnapDir, 'train', ['--cumulative-trials', '360']);
    const holdoutCliEq = runClearenvScorer(evalSnapDir, 'holdout', ['--cumulative-trials=432']);
    assert.equal(trainCliSpace.status, 0, `CLI space 옵션 실패: ${trainCliSpace.stderr}`);
    assert.equal(holdoutCliEq.status, 0, `CLI '=' 옵션 실패: ${holdoutCliEq.stderr}`);
    assert.equal(JSON.parse(trainCliSpace.stdout.trim()).meta.nCumulative, 360);
    assert.equal(JSON.parse(trainCliSpace.stdout.trim()).meta.nCumulativeSource, 'cli:--cumulative-trials');
    assert.equal(JSON.parse(holdoutCliEq.stdout.trim()).meta.nCumulative, 432);
    assert.equal(JSON.parse(holdoutCliEq.stdout.trim()).meta.nCumulativeSource, 'cli:--cumulative-trials');

    // CLI로 pin(288) 미만(144)을 전달해도 하향 불가 -> 288 유지
    const cliLowerAttempt = runClearenvScorer(evalSnapDir, 'train', ['--cumulative-trials=144']);
    assert.equal(cliLowerAttempt.status, 0, `CLI 하향 클램프 실패: ${cliLowerAttempt.stderr}`);
    assert.equal(JSON.parse(cliLowerAttempt.stdout.trim()).meta.nCumulative, 288);
    assert.equal(JSON.parse(cliLowerAttempt.stdout.trim()).meta.nCumulativeSource, 'eval_pins');

    // 17-4) 비정상 CLI --cumulative-trials 입력 -> 즉시 Fail-Closed 거부
    const invalidCliArgsList: string[][] = [
      ['--cumulative-trials', '0'],
      ['--cumulative-trials', '-5'],
      ['--cumulative-trials=-5'],
      ['--cumulative-trials', '72.5'],
      ['--cumulative-trials=NaN'],
      ['--cumulative-trials=abc'],
      ['--cumulative-trials='],
      ['--cumulative-trials'],
      ['--cumulative-trials', '--split', 'train'],
    ];
    for (const badArgs of invalidCliArgsList) {
      const badRes = runClearenvScorer(evalSnapDir, 'train', badArgs);
      assert.notEqual(badRes.status, 0, `비정상 CLI 인자(${badArgs.join(' ')})는 거부되어야 합니다.`);
      assert.ok(
        badRes.stderr.includes('INVALID_CUMULATIVE_TRIALS'),
        `오류 코드 누락(${badArgs.join(' ')}): ${badRes.stderr}`,
      );
    }

    // 17-5) eval-pins.json 누락·JSON 손상·스키마 오류·비정상 cumulativeTrials -> train/holdout 양쪽 Fail-Closed 거부
    const badPinCases: Array<{ name: string; content: string | null; expectedCode: RegExp }> = [
      { name: 'missing', content: null, expectedCode: /EVAL_PINS_INVALID/ },
      { name: 'corrupt-json', content: '{invalid json', expectedCode: /EVAL_PINS_CORRUPT/ },
      {
        name: 'wrong-schema',
        content: JSON.stringify({ ...origPins, schemaVersion: 'wrong/1' }),
        expectedCode: /EVAL_PINS_SCHEMA_MISMATCH/,
      },
      {
        name: 'trials-zero',
        content: JSON.stringify({ ...origPins, cumulativeTrials: 0 }),
        expectedCode: /INVALID_CUMULATIVE_TRIALS/,
      },
      {
        name: 'trials-neg',
        content: JSON.stringify({ ...origPins, cumulativeTrials: -10 }),
        expectedCode: /INVALID_CUMULATIVE_TRIALS/,
      },
      {
        name: 'trials-float',
        content: JSON.stringify({ ...origPins, cumulativeTrials: 72.5 }),
        expectedCode: /INVALID_CUMULATIVE_TRIALS/,
      },
      {
        name: 'trials-string',
        content: JSON.stringify({ ...origPins, cumulativeTrials: '72' }),
        expectedCode: /INVALID_CUMULATIVE_TRIALS/,
      },
      {
        name: 'trials-null',
        content: JSON.stringify({ ...origPins, cumulativeTrials: null }),
        expectedCode: /INVALID_CUMULATIVE_TRIALS/,
      },
      {
        name: 'missing-expected-kind',
        content: JSON.stringify({
          schemaVersion: origPins.schemaVersion,
          cumulativeTrials: origPins.cumulativeTrials,
          expectedHoldoutFullInputSha256: origPins.expectedHoldoutFullInputSha256,
        }),
        expectedCode: /EVAL_PINS_INVALID/,
      },
      {
        name: 'invalid-expected-kind',
        content: JSON.stringify({ ...origPins, expectedHoldoutDatasetKind: 'invalid_kind' }),
        expectedCode: /EVAL_PINS_INVALID/,
      },
      {
        name: 'legacy-dual-pin-keys',
        content: JSON.stringify({
          schemaVersion: origPins.schemaVersion,
          cumulativeTrials: origPins.cumulativeTrials,
          syntheticHoldoutFullInputSha256: origPins.expectedHoldoutFullInputSha256,
          observedHoldoutFullInputSha256: null,
        }),
        expectedCode: /EVAL_PINS_INVALID/,
      },
    ];

    for (const tc of badPinCases) {
      if (tc.content === null) {
        rmSync(pinsPath, { force: true });
      } else {
        writeFileSync(pinsPath, `${tc.content}\n`, 'utf8');
      }
      for (const split of ['train', 'holdout'] as const) {
        const res = runClearenvScorer(evalSnapDir, split);
        assert.notEqual(res.status, 0, `${tc.name}(${split}): 손상/누락 eval-pins.json은 거부되어야 합니다.`);
        assert.match(res.stderr, tc.expectedCode, `${tc.name}(${split}): 예상 오류 코드 불일치`);
      }
    }
  } finally {
    rmSync(evalSnapDir, { recursive: true, force: true });
    rmSync(workTmpDir, { recursive: true, force: true });
  }
});

test('18. [Astra R2 M2 + R3 M2] 단일 쌍(expectedHoldoutDatasetKind + expectedHoldoutFullInputSha256) 고정·HOLDOUT_KIND_MISMATCH·HOLDOUT_PIN_REQUIRED·HOLDOUT_PIN_MISMATCH 검증', () => {
  const { contract } = parseAndValidateProgramMdStandalone(readFileSync(PROGRAM_MD_PATH, 'utf8'));
  const evalSnapDir = createIsolatedFrozenEvalSnapshot(contract.frozen.repoPaths);
  const workTmpDir = mkdtempSync(path.join(tmpdir(), 'gon-stock03-rsi-obs-pin-'));

  try {
    const subjStdout = execFileSync(
      process.execPath,
      ['--no-warnings', path.join(evalSnapDir, 'rsi/eval/subject.mjs')],
      {
        cwd: REPO_ROOT,
        env: { RSI_SPLIT: 'holdout', RSI_EVAL_STAGE: 'subject' },
        encoding: 'utf8',
        timeout: 15_000,
      },
    );
    const captureFile = writeCaptureEnvelope(workTmpDir, 'capture.json', subjStdout);

    // 공개 합성 Holdout 번들 준비
    const synthDir = path.join(workTmpDir, 'synth-holdout');
    exportSyntheticHoldout({ outDir: synthDir });

    const writeObservedHoldoutBundle = (
      dirName: string,
      datasetKind: 'observed_daily_adjusted' | 'observed_daily_raw',
    ) => {
      const dir = path.join(workTmpDir, dirName);
      mkdirSync(dir, { recursive: true });
      const base = createHoldoutBenchmarkUniverse();
      const draft: UniverseSeries = {
        datasetKind,
        datasetId: `observed:${datasetKind}:test`,
        dates: base.dates,
        assets: base.assets,
        benchmarkCode: base.benchmarkCode,
      };
      const datasetSha = computeUniverseDatasetSha(draft);
      const finalU: UniverseSeries = { ...draft, datasetSha };
      const fullInputSha256 = computeFullEvaluationInputSha256(finalU);
      const text = `${JSON.stringify(finalU, null, 2)}\n`;
      writeFileSync(path.join(dir, 'holdout-benchmark.json'), text, 'utf8');
      writeFileSync(
        path.join(dir, 'manifest.json'),
        `${JSON.stringify(
          {
            schemaVersion: 'research-sealed-manifest/1',
            mode: 'observed-export',
            datasetKind,
            datasetId: finalU.datasetId,
            datasetSha,
            fullInputSha256,
            fileName: 'holdout-benchmark.json',
            sha256: sha256Hex(text),
            byteLength: Buffer.byteLength(text, 'utf8'),
            assetCount: finalU.assets.length,
            tradingDays: finalU.dates.length,
            firstDate: finalU.dates[0],
            lastDate: finalU.dates[finalU.dates.length - 1],
            codes: finalU.assets.map((a) => a.code),
            benchmarkCode: finalU.benchmarkCode ?? null,
            createdAt: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      return { dir, fullInputSha256 };
    };

    const obsAdj = writeObservedHoldoutBundle('obs-adj-holdout', 'observed_daily_adjusted');
    const obsRaw = writeObservedHoldoutBundle('obs-raw-holdout', 'observed_daily_raw');

    const runScorerSplit = (
      split: 'train' | 'holdout',
      holdoutDir?: string,
      extraEnv: Record<string, string> = {},
    ) => {
      const args = ['--no-warnings', path.join(evalSnapDir, 'rsi/eval/scorer.mjs'), captureFile];
      if (split === 'holdout' && holdoutDir) args.push(holdoutDir);
      return spawnSync(process.execPath, args, {
        cwd: tmpdir(),
        env: { RSI_SPLIT: split, RSI_EVAL_STAGE: 'scorer', ...extraEnv },
        encoding: 'utf8',
        timeout: 60_000,
      });
    };
    const runHoldoutScorer = (holdoutDir: string, extraEnv: Record<string, string> = {}) =>
      runScorerSplit('holdout', holdoutDir, extraEnv);

    const pinsPath = path.join(evalSnapDir, 'rsi/eval/eval-pins.json');
    const origPins = JSON.parse(readFileSync(pinsPath, 'utf8'));

    // 18-1) 공개 기본 합성 런(expectedHoldoutDatasetKind: synthetic_regime_benchmark)에 관측 번들(adjusted/raw) 제출 -> 즉시 HOLDOUT_KIND_MISMATCH 거부
    for (const [label, bundle] of [
      ['observed_daily_adjusted', obsAdj],
      ['observed_daily_raw', obsRaw],
    ] as const) {
      const resKindMismatch = runHoldoutScorer(bundle.dir);
      assert.notEqual(resKindMismatch.status, 0, `${label}: 합성 런에 관측 번들 제출 시 거부되어야 합니다.`);
      assert.ok(
        resKindMismatch.stderr.includes('HOLDOUT_KIND_MISMATCH'),
        `${label}: HOLDOUT_KIND_MISMATCH 누락: ${resKindMismatch.stderr}`,
      );
    }

    // 18-2) 관측 런(expectedHoldoutDatasetKind: observed_daily_adjusted, expectedHoldoutFullInputSha256: null)
    //       train split 진단은 정상 통과하되, holdout split은 즉시 HOLDOUT_PIN_REQUIRED 거부(환경변수 우회 시도 포함)
    writeFileSync(
      pinsPath,
      `${JSON.stringify(
        {
          ...origPins,
          expectedHoldoutDatasetKind: 'observed_daily_adjusted',
          expectedHoldoutFullInputSha256: null,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    const trainWithNullHoldoutPin = runScorerSplit('train');
    assert.equal(
      trainWithNullHoldoutPin.status,
      0,
      `expectedHoldoutFullInputSha256=null에서도 train 진단은 통과해야 합니다: ${trainWithNullHoldoutPin.stderr}`,
    );

    const resNullPinObs = runHoldoutScorer(obsAdj.dir);
    assert.notEqual(resNullPinObs.status, 0);
    assert.ok(
      resNullPinObs.stderr.includes('HOLDOUT_PIN_REQUIRED'),
      `관측 런 null 핀 HOLDOUT_PIN_REQUIRED 누락: ${resNullPinObs.stderr}`,
    );

    const envBypassAttempt = runHoldoutScorer(obsAdj.dir, {
      RSI_PINNED_HOLDOUT_SHA256: obsAdj.fullInputSha256,
    });
    assert.notEqual(envBypassAttempt.status, 0);
    assert.ok(envBypassAttempt.stderr.includes('HOLDOUT_PIN_REQUIRED'));

    // observed_daily_raw 관측 런에서도 null 핀 시 즉시 HOLDOUT_PIN_REQUIRED 거부
    writeFileSync(
      pinsPath,
      `${JSON.stringify(
        {
          ...origPins,
          expectedHoldoutDatasetKind: 'observed_daily_raw',
          expectedHoldoutFullInputSha256: null,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    const resNullPinRaw = runHoldoutScorer(obsRaw.dir);
    assert.notEqual(resNullPinRaw.status, 0);
    assert.ok(resNullPinRaw.stderr.includes('HOLDOUT_PIN_REQUIRED'));

    // 18-3) 잘못된 형식의 expectedHoldoutFullInputSha256 -> 즉시 거부(HOLDOUT_PIN_REQUIRED 포함)
    writeFileSync(
      pinsPath,
      `${JSON.stringify(
        {
          ...origPins,
          expectedHoldoutDatasetKind: 'observed_daily_adjusted',
          expectedHoldoutFullInputSha256: 'not-64-hex',
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    const badFormatRes = runHoldoutScorer(obsAdj.dir);
    assert.notEqual(badFormatRes.status, 0);
    assert.ok(badFormatRes.stderr.includes('HOLDOUT_PIN_REQUIRED'));

    // 18-4) 관측 런(expectedHoldoutDatasetKind: observed_daily_adjusted + 유효 64-hex 핀) 설정 후 교차 종류·위조·일치 검증
    writeFileSync(
      pinsPath,
      `${JSON.stringify(
        {
          ...origPins,
          expectedHoldoutDatasetKind: 'observed_daily_adjusted',
          expectedHoldoutFullInputSha256: obsAdj.fullInputSha256,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    // 핵심 공격 차단: 관측 런에 공개 합성 번들 제출 -> 즉시 HOLDOUT_KIND_MISMATCH 거부
    const obsRunWithSynthRes = runHoldoutScorer(synthDir);
    assert.notEqual(obsRunWithSynthRes.status, 0, '관측 런에 공개 합성 번들 제출은 거부되어야 합니다.');
    assert.ok(
      obsRunWithSynthRes.stderr.includes('HOLDOUT_KIND_MISMATCH'),
      `관측 런 합성 번들 HOLDOUT_KIND_MISMATCH 누락: ${obsRunWithSynthRes.stderr}`,
    );

    // 관측 adjusted 런에 observed_daily_raw 제출 -> 즉시 HOLDOUT_KIND_MISMATCH 거부
    const obsAdjRunWithRawRes = runHoldoutScorer(obsRaw.dir);
    assert.notEqual(obsAdjRunWithRawRes.status, 0);
    assert.ok(
      obsAdjRunWithRawRes.stderr.includes('HOLDOUT_KIND_MISMATCH'),
      `observed_daily_raw 교차 제출 HOLDOUT_KIND_MISMATCH 누락: ${obsAdjRunWithRawRes.stderr}`,
    );

    // manifest.datasetKind만 observed_daily_adjusted로 위조하고 universe.datasetKind는 synthetic인 경우에도 HOLDOUT_KIND_MISMATCH 거부
    const spoofedDir = path.join(workTmpDir, 'spoofed-manifest-kind');
    exportSyntheticHoldout({ outDir: spoofedDir });
    const spoofedManifestPath = path.join(spoofedDir, 'manifest.json');
    chmodSync(spoofedManifestPath, 0o600);
    const spoofedManifest = JSON.parse(readFileSync(spoofedManifestPath, 'utf8'));
    spoofedManifest.datasetKind = 'observed_daily_adjusted';
    writeFileSync(spoofedManifestPath, `${JSON.stringify(spoofedManifest, null, 2)}\n`, 'utf8');
    const spoofedRes = runHoldoutScorer(spoofedDir);
    assert.notEqual(spoofedRes.status, 0);
    assert.ok(
      spoofedRes.stderr.includes('HOLDOUT_KIND_MISMATCH'),
      `위조 manifest.datasetKind HOLDOUT_KIND_MISMATCH 누락: ${spoofedRes.stderr}`,
    );

    // 정확한 관측 번들 + 정확한 단일 핀 설정 -> clearenv에서 정상 통과
    const okRes = runHoldoutScorer(obsAdj.dir);
    assert.equal(okRes.status, 0, `정확한 관측 핀 통과 실패: ${okRes.stderr}`);
    const parsedOk = JSON.parse(okRes.stdout.trim());
    assert.equal(parsedOk.hardGatesPassed, true);
    assert.equal(parsedOk.meta.datasetKind, 'observed_daily_adjusted');
    assert.equal(parsedOk.meta.fullInputSha256, obsAdj.fullInputSha256);

    // 18-5) 다른 64자리 SHA-256 핀 -> HOLDOUT_PIN_MISMATCH 거부
    writeFileSync(
      pinsPath,
      `${JSON.stringify(
        {
          ...origPins,
          expectedHoldoutDatasetKind: 'observed_daily_adjusted',
          expectedHoldoutFullInputSha256: 'c'.repeat(64),
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    const wrongPinRes = runHoldoutScorer(obsAdj.dir);
    assert.notEqual(wrongPinRes.status, 0);
    assert.ok(
      wrongPinRes.stderr.includes('HOLDOUT_PIN_MISMATCH'),
      `HOLDOUT_PIN_MISMATCH 누락: ${wrongPinRes.stderr}`,
    );
  } finally {
    rmSync(evalSnapDir, { recursive: true, force: true });
    rmSync(workTmpDir, { recursive: true, force: true });
  }
});

test('19. [Astra R2 M3] fullInputSha256 교차 일치 및 자산 순서 반전·benchmarkCode·sector 변경 재수출 위조 시 HOLDOUT_PIN_MISMATCH 차단 검증', async () => {
  const scorerMod = await loadScorerModule();
  const { contract } = parseAndValidateProgramMdStandalone(readFileSync(PROGRAM_MD_PATH, 'utf8'));
  const evalSnapDir = createIsolatedFrozenEvalSnapshot(contract.frozen.repoPaths);
  const workTmpDir = mkdtempSync(path.join(tmpdir(), 'gon-stock03-rsi-fullinput-tamper-'));

  try {
    // 19-1) research-export.ts와 scorer.mjs의 computeFullEvaluationInputSha256 교차 일치 검증(Train & Holdout)
    for (const u of [createTrainBenchmarkUniverse(), createHoldoutBenchmarkUniverse()]) {
      assert.equal(
        computeFullEvaluationInputSha256(u),
        scorerMod.computeFullEvaluationInputSha256(u),
        '두 모듈의 computeFullEvaluationInputSha256은 바이트 단위로 동일해야 합니다.',
      );
    }

    const subjStdout = execFileSync(
      process.execPath,
      ['--no-warnings', path.join(evalSnapDir, 'rsi/eval/subject.mjs')],
      {
        cwd: REPO_ROOT,
        env: { RSI_SPLIT: 'holdout', RSI_EVAL_STAGE: 'subject' },
        encoding: 'utf8',
        timeout: 15_000,
      },
    );
    const captureFile = writeCaptureEnvelope(workTmpDir, 'capture.json', subjStdout);

    // 19-2) manifest.fullInputSha256 누락/불일치 -> HOLDOUT_FULL_INPUT_SHA_MISMATCH 거부
    const missingFullDir = path.join(workTmpDir, 'missing-full-sha');
    exportSyntheticHoldout({ outDir: missingFullDir });
    const missingManifestPath = path.join(missingFullDir, 'manifest.json');
    chmodSync(missingManifestPath, 0o600);
    const mf = JSON.parse(readFileSync(missingManifestPath, 'utf8'));
    delete mf.fullInputSha256;
    writeFileSync(missingManifestPath, `${JSON.stringify(mf, null, 2)}\n`, 'utf8');
    assert.throws(
      () => scorerMod.loadVerifiedHoldoutUniverse(missingFullDir),
      /HOLDOUT_FULL_INPUT_SHA_MISMATCH/,
    );

    // 19-3) 재수출 위조 공격 3종: sha256·datasetSha·fullInputSha256까지 모두 정상 재계산해도 eval-pins.json에서 즉시 HOLDOUT_PIN_MISMATCH 거부
    const baseHoldout = createHoldoutBenchmarkUniverse();
    const origDatasetSha = computeUniverseDatasetSha(baseHoldout);
    const origFullSha = computeFullEvaluationInputSha256(baseHoldout);

    const forgeryCases: Array<{ name: string; mutate: (u: UniverseSeries) => UniverseSeries }> = [
      {
        name: 'reversed-assets',
        mutate: (u) => ({
          ...u,
          assets: [...u.assets].reverse(),
        }),
      },
      {
        name: 'changed-benchmark-code',
        mutate: (u) => ({
          ...u,
          benchmarkCode: '900103',
        }),
      },
      {
        name: 'changed-sector',
        mutate: (u) => ({
          ...u,
          assets: u.assets.map((a, idx) => (idx === 0 ? { ...a, sector: 'BondETF' } : a)),
        }),
      },
    ];

    for (const fc of forgeryCases) {
      const forgedDir = path.join(workTmpDir, `forged-${fc.name}`);
      mkdirSync(forgedDir, { recursive: true });

      const forgedDraft = fc.mutate(structuredClone(baseHoldout));
      const forgedDatasetSha = computeUniverseDatasetSha({ ...forgedDraft, datasetSha: undefined });
      const forgedUniverse: UniverseSeries = { ...forgedDraft, datasetSha: forgedDatasetSha };
      const forgedFullSha = computeFullEvaluationInputSha256(forgedUniverse);

      // datasetSha는 동일하게 유지되어도 fullInputSha256은 반드시 달라져야 함
      assert.equal(forgedDatasetSha, origDatasetSha, `${fc.name}: datasetSha 동일성 전제 확인`);
      assert.notEqual(forgedFullSha, origFullSha, `${fc.name}: fullInputSha256은 반드시 변경되어야 합니다.`);

      const text = `${JSON.stringify(forgedUniverse, null, 2)}\n`;
      writeFileSync(path.join(forgedDir, 'holdout-benchmark.json'), text, 'utf8');
      writeFileSync(
        path.join(forgedDir, 'manifest.json'),
        `${JSON.stringify(
          {
            schemaVersion: 'research-sealed-manifest/1',
            mode: 'synthetic-holdout',
            datasetKind: 'synthetic_regime_benchmark',
            datasetId: forgedUniverse.datasetId ?? 'holdout:forged',
            datasetSha: forgedDatasetSha,
            fullInputSha256: forgedFullSha,
            fileName: 'holdout-benchmark.json',
            sha256: sha256Hex(text),
            byteLength: Buffer.byteLength(text, 'utf8'),
            assetCount: forgedUniverse.assets.length,
            tradingDays: forgedUniverse.dates.length,
            firstDate: forgedUniverse.dates[0],
            lastDate: forgedUniverse.dates[forgedUniverse.dates.length - 1],
            codes: forgedUniverse.assets.map((a) => a.code),
            benchmarkCode: forgedUniverse.benchmarkCode ?? null,
            createdAt: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
        'utf8',
      );

      const res = spawnSync(
        process.execPath,
        ['--no-warnings', path.join(evalSnapDir, 'rsi/eval/scorer.mjs'), captureFile, forgedDir],
        {
          cwd: tmpdir(),
          env: { RSI_SPLIT: 'holdout', RSI_EVAL_STAGE: 'scorer' },
          encoding: 'utf8',
          timeout: 60_000,
        },
      );
      assert.notEqual(res.status, 0, `${fc.name}: 위조 재수출 Holdout은 거부되어야 합니다.`);
      assert.ok(
        res.stderr.includes('HOLDOUT_PIN_MISMATCH'),
        `${fc.name}: HOLDOUT_PIN_MISMATCH 누락: ${res.stderr}`,
      );
    }
  } finally {
    rmSync(evalSnapDir, { recursive: true, force: true });
    rmSync(workTmpDir, { recursive: true, force: true });
  }
});

test('20. [Astra R2 M4] observed-export는 nextDate === null 및 status.complete === true 누락·미완료 run을 rejectedRuns로 격리하고 적격 부재 시 NO_ELIGIBLE_OBSERVED_RUNS로 거부한다', () => {
  const workTmpDir = mkdtempSync(path.join(tmpdir(), 'gon-stock03-obs-strict-complete-'));
  const dbPath = path.join(workTmpDir, 'strict-complete.sqlite');

  const dates: string[] = [];
  const cursor = new Date('2025-01-02T00:00:00Z');
  while (dates.length < 30) {
    if (cursor.getUTCDay() !== 0 && cursor.getUTCDay() !== 6) {
      dates.push(cursor.toISOString().slice(0, 10).replaceAll('-', ''));
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  try {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE daily_runs (id TEXT PRIMARY KEY, body TEXT NOT NULL);
        CREATE TABLE daily_bars (run_id TEXT NOT NULL, date TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(run_id, date));
      `);
      const incompleteRuns: Array<Record<string, unknown>> = [
        { id: 'r-no-next', code: '005930', adjustment: 'adjusted', coverageComplete: true, status: { complete: true }, quality: { state: 'passed' } },
        { id: 'r-no-status', code: '000660', adjustment: 'adjusted', coverageComplete: true, nextDate: null, quality: { state: 'passed' } },
        { id: 'r-null-status', code: '035420', adjustment: 'adjusted', coverageComplete: true, nextDate: null, status: null, quality: { state: 'passed' } },
        { id: 'r-str-status', code: '051910', adjustment: 'adjusted', coverageComplete: true, nextDate: null, status: 'complete', quality: { state: 'passed' } },
        { id: 'r-empty-status', code: '069500', adjustment: 'adjusted', coverageComplete: true, nextDate: null, status: {}, quality: { state: 'passed' } },
        { id: 'r-status-false', code: '105560', adjustment: 'adjusted', coverageComplete: true, nextDate: null, status: { complete: false }, quality: { state: 'passed' } },
        { id: 'r-next-date-str', code: '035720', adjustment: 'adjusted', coverageComplete: true, nextDate: '2026-01-02', status: { complete: true }, quality: { state: 'passed' } },
      ];
      const insRun = db.prepare('INSERT INTO daily_runs VALUES (?, ?)');
      const insBar = db.prepare('INSERT INTO daily_bars VALUES (?, ?, ?)');
      for (const r of incompleteRuns) {
        insRun.run(String(r.id), JSON.stringify(r));
        for (const d of dates) {
          insBar.run(
            String(r.id),
            d,
            JSON.stringify({ date: d, open: 20_000, high: 20_500, low: 19_500, close: 20_100, volume: 300_000 }),
          );
        }
      }
    } finally {
      db.close();
    }

    // 20-1) 적격 run 0건 -> 7건 전부 rejectedRuns로 격리되고 NO_ELIGIBLE_OBSERVED_RUNS로 실패
    const failOutDir = path.join(workTmpDir, 'fail-out');
    let capturedRejected: Array<{ runId: string; reasons: string[] }> = [];
    assert.throws(
      () => exportObservedFromSqlite({ dbPath, outDir: failOutDir }),
      (err: unknown) => {
        if (!(err instanceof ResearchExportError) || err.code !== 'NO_ELIGIBLE_OBSERVED_RUNS') {
          return false;
        }
        capturedRejected = (err.details?.rejectedRuns as Array<{ runId: string; reasons: string[] }>) ?? [];
        return true;
      },
    );
    assert.equal(capturedRejected.length, 7);
    const byId = new Map(capturedRejected.map((r) => [r.runId, r.reasons]));
    assert.ok(byId.get('r-no-next')?.includes('next_date_missing'));
    assert.ok(byId.get('r-no-status')?.includes('status_missing'));
    assert.ok(byId.get('r-null-status')?.includes('status_missing'));
    assert.ok(byId.get('r-str-status')?.includes('status_missing'));
    assert.ok(byId.get('r-empty-status')?.includes('status_incomplete'));
    assert.ok(byId.get('r-status-false')?.includes('status_incomplete'));
    assert.ok(byId.get('r-next-date-str')?.includes('partial_next_date_pending'));
    assert.equal(existsSync(failOutDir), false);

    // 20-2) 명시적 nextDate: null && status: { complete: true } 적격 1건 추가 시 해당 1건만 내보내고 나머지 7건은 rejectedRuns 유지
    const db2 = new DatabaseSync(dbPath);
    try {
      db2.prepare('INSERT INTO daily_runs VALUES (?, ?)').run(
        'r-valid',
        JSON.stringify({
          id: 'r-valid',
          code: '005380',
          adjustment: 'adjusted',
          coverageComplete: true,
          nextDate: null,
          status: { complete: true },
          quality: { state: 'passed' },
        }),
      );
      const insBar = db2.prepare('INSERT INTO daily_bars VALUES (?, ?, ?)');
      for (const d of dates) {
        insBar.run(
          'r-valid',
          d,
          JSON.stringify({ date: d, open: 200_000, high: 202_000, low: 198_000, close: 201_000, volume: 400_000 }),
        );
      }
    } finally {
      db2.close();
    }

    const okOutDir = path.join(workTmpDir, 'ok-out');
    const summary = exportObservedFromSqlite({ dbPath, outDir: okOutDir });
    assert.deepEqual(summary.exportedCodes, ['005380']);
    assert.equal(summary.rejectedRuns.length, 7);
    assert.ok(/^[0-9a-f]{64}$/.test(summary.fullInputSha256));
  } finally {
    rmSync(workTmpDir, { recursive: true, force: true });
  }
});
