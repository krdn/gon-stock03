/**
 * 연구 코어(shared/quant/**) 및 향후 server/research/** 물리 경계 · 무의존성 · Node 24 격리 실행 테스트.
 *
 * 검증 항목:
 * 1. AST 기반 정적/동적 import·export 그래프 해석으로 실행/원장/브로커 모듈 비접근 강제
 * 2. shared/quant/** 내 bare import 0건, 상대 경로 .ts 확장자 명시, 정적 최상단 import, erasable TS 문법 전용 강제
 * 3. 실전 KIS 호스트 부재 및 PromotionStage의 'live' 리터럴 부재 강제
 * 4. 임시 디렉터리에 node_modules 없이 shared/quant/*.ts만 복사한 Node 24 네이티브 격리 실행 검증
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { parseAst } from 'rolldown/parseAst';
import { PROMOTION_STAGES } from '../shared/quant/types.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const QUANT_DIR = join(REPO_ROOT, 'shared', 'quant');
const RESEARCH_SERVER_DIR = join(REPO_ROOT, 'server', 'research');

/** 연구 레이어가 직·간접적으로 절대 import할 수 없는 실행·브로커·원장 모듈 목록. */
const FORBIDDEN_TARGET_MODULES = new Set([
  'server/kis.ts',
  'server/paper.ts',
  'server/realtime.ts',
  'server/store.ts',
  'server/engine.ts',
  'server/http.ts',
]);

/** 실전 KIS 운영 호스트 문자열(테스트 자체 오염 방지를 위해 조합 표현). */
const REAL_KIS_LIVE_HOST = ['openapi', 'koreainvestment', 'com:9443'].join('.');

type AstNode = { type: string; [key: string]: unknown };

function isAstNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && typeof (value as Record<string, unknown>).type === 'string';
}

function collectTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
      results.push(full);
    }
  }
  return results.sort();
}

function walkAst(node: unknown, visit: (n: AstNode) => void): void {
  if (!isAstNode(node)) return;
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) walkAst(item, visit);
    } else if (isAstNode(value)) {
      walkAst(value, visit);
    }
  }
}

interface ExtractedSpecifier {
  specifier: string;
  kind: 'import' | 'export' | 'dynamic_import' | 'require';
  hasAttributes: boolean;
}

function extractSpecifiersFromFile(filePath: string): {
  ast: AstNode;
  specifiers: ExtractedSpecifier[];
  nonErasableFindings: string[];
  nonTopLevelImports: number;
} {
  const source = readFileSync(filePath, 'utf8');
  const ast = parseAst(source, { lang: 'ts' }) as unknown as AstNode;
  const specifiers: ExtractedSpecifier[] = [];
  const nonErasableFindings: string[] = [];

  // 최상위 문장 중 import 문이 실행문 뒤에 배치되었는지 확인
  const body = Array.isArray(ast.body) ? (ast.body as AstNode[]) : [];
  let seenNonImport = false;
  let nonTopLevelImports = 0;
  for (const stmt of body) {
    if (stmt.type === 'ImportDeclaration') {
      if (seenNonImport) nonTopLevelImports += 1;
    } else {
      seenNonImport = true;
    }
  }

  walkAst(ast, (node) => {
    if (node.type === 'ImportDeclaration') {
      const src = node.source as AstNode | undefined;
      if (src && typeof src.value === 'string') {
        const attrs = Array.isArray(node.attributes) ? node.attributes : [];
        specifiers.push({ specifier: src.value, kind: 'import', hasAttributes: attrs.length > 0 });
      }
    } else if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      const src = node.source as AstNode | undefined;
      if (src && typeof src.value === 'string') {
        const attrs = Array.isArray(node.attributes) ? node.attributes : [];
        specifiers.push({ specifier: src.value, kind: 'export', hasAttributes: attrs.length > 0 });
      }
    } else if (node.type === 'ImportExpression') {
      const src = node.source as AstNode | undefined;
      const val = src && typeof src.value === 'string' ? src.value : '<dynamic>';
      specifiers.push({ specifier: val, kind: 'dynamic_import', hasAttributes: false });
    } else if (node.type === 'CallExpression') {
      const callee = node.callee as AstNode | undefined;
      if (callee?.type === 'Identifier' && callee.name === 'require') {
        const args = Array.isArray(node.arguments) ? (node.arguments as AstNode[]) : [];
        const first = args[0];
        const val = first && typeof first.value === 'string' ? first.value : '<require>';
        specifiers.push({ specifier: val, kind: 'require', hasAttributes: false });
      }
    } else if (
      node.type === 'TSEnumDeclaration' ||
      node.type === 'TSParameterProperty' ||
      node.type === 'TSImportEqualsDeclaration' ||
      node.type === 'Decorator'
    ) {
      nonErasableFindings.push(node.type);
    } else if (node.type === 'TSModuleDeclaration' && node.declare !== true) {
      nonErasableFindings.push('TSModuleDeclaration');
    }
  });

  return { ast, specifiers, nonErasableFindings, nonTopLevelImports };
}

function resolveRelativeFile(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')];
  for (const cand of candidates) {
    if (existsSync(cand) && statSync(cand).isFile()) return cand;
  }
  return base;
}

test('shared/quant/** 및 server/research/**는 금지된 실행·브로커·원장 모듈을 직·간접 import하지 않는다', () => {
  const rootFiles = [...collectTsFiles(QUANT_DIR), ...collectTsFiles(RESEARCH_SERVER_DIR)];
  assert.ok(rootFiles.length >= 12, 'shared/quant에 12개 이상의 TS 모듈이 존재해야 합니다.');

  const visited = new Set<string>();
  const queue = [...rootFiles];
  const violations: string[] = [];

  while (queue.length > 0) {
    const file = queue.shift()!;
    if (visited.has(file)) continue;
    visited.add(file);

    const { specifiers } = extractSpecifiersFromFile(file);
    for (const entry of specifiers) {
      if (!entry.specifier.startsWith('.')) continue;
      const resolved = resolveRelativeFile(file, entry.specifier);
      if (!resolved) continue;
      const rel = relative(REPO_ROOT, resolved).replaceAll('\\', '/');
      if (FORBIDDEN_TARGET_MODULES.has(rel)) {
        violations.push(`${relative(REPO_ROOT, file)} -> ${rel} (${entry.kind})`);
      } else if (existsSync(resolved) && resolved.endsWith('.ts') && !visited.has(resolved)) {
        queue.push(resolved);
      }
    }
  }

  assert.deepEqual(violations, [], `금지 모듈 참조가 발견되었습니다: ${violations.join(', ')}`);
});

test('shared/quant/**는 bare import 0건, 상대 경로 .ts 명시, 최상단 정적 import, erasable TS 문법만 사용한다', () => {
  const quantFiles = collectTsFiles(QUANT_DIR);
  assert.equal(quantFiles.length, 12, 'shared/quant 모듈은 정확히 12개여야 합니다.');

  for (const file of quantFiles) {
    const relFile = relative(REPO_ROOT, file);
    const { specifiers, nonErasableFindings, nonTopLevelImports } = extractSpecifiersFromFile(file);

    assert.equal(
      nonTopLevelImports,
      0,
      `${relFile}: 정적 import 문은 파일 최상단에만 배치해야 합니다.`,
    );
    assert.deepEqual(
      nonErasableFindings,
      [],
      `${relFile}: 비-erasable 문법이 발견되었습니다: ${nonErasableFindings.join(', ')}`,
    );

    for (const entry of specifiers) {
      assert.notEqual(
        entry.kind,
        'dynamic_import',
        `${relFile}: 동적 import()는 금지됩니다(${entry.specifier}).`,
      );
      assert.notEqual(
        entry.kind,
        'require',
        `${relFile}: require() 호출은 금지됩니다(${entry.specifier}).`,
      );
      assert.equal(
        entry.hasAttributes,
        false,
        `${relFile}: JSON import 등 import attributes는 금지됩니다(${entry.specifier}).`,
      );

      if (entry.specifier.startsWith('node:')) {
        continue;
      }
      assert.ok(
        entry.specifier.startsWith('./') || entry.specifier.startsWith('../'),
        `${relFile}: bare import가 금지됩니다('${entry.specifier}').`,
      );
      assert.ok(
        entry.specifier.endsWith('.ts'),
        `${relFile}: 상대 import/export에는 .ts 확장자를 명시해야 합니다('${entry.specifier}').`,
      );

      const resolved = resolveRelativeFile(file, entry.specifier);
      assert.ok(
        resolved !== null && resolved.startsWith(QUANT_DIR),
        `${relFile}: shared/quant 외부 경로를 참조할 수 없습니다('${entry.specifier}').`,
      );
    }
  }
});

test("shared/quant/**에 실전 KIS 호스트가 없고 PromotionStage에 'live' 리터럴이 없다", () => {
  const quantFiles = collectTsFiles(QUANT_DIR);
  for (const file of quantFiles) {
    const source = readFileSync(file, 'utf8');
    assert.equal(
      source.includes(REAL_KIS_LIVE_HOST),
      false,
      `${relative(REPO_ROOT, file)}: 실전 KIS 호스트 문자열이 포함되어서는 안 됩니다.`,
    );
  }

  // types.ts AST에서 PromotionStage 타입 별칭의 리터럴 유니온을 직접 검사
  const typesFile = join(QUANT_DIR, 'types.ts');
  const { ast } = extractSpecifiersFromFile(typesFile);
  let promotionStageLiterals: string[] | null = null;

  walkAst(ast, (node) => {
    if (node.type === 'TSTypeAliasDeclaration') {
      const id = node.id as AstNode | undefined;
      if (id?.name === 'PromotionStage') {
        const typeAnn = node.typeAnnotation as AstNode | undefined;
        assert.equal(typeAnn?.type, 'TSUnionType', 'PromotionStage는 문자열 리터럴 유니온이어야 합니다.');
        const types = Array.isArray(typeAnn?.types) ? (typeAnn.types as AstNode[]) : [];
        promotionStageLiterals = types.map((t) => {
          assert.equal(t.type, 'TSLiteralType');
          const lit = t.literal as AstNode;
          return String(lit.value);
        });
      }
    }
  });

  assert.deepEqual(promotionStageLiterals, ['research', 'arena', 'candidate', 'paper_probation']);
  assert.equal(
    (PROMOTION_STAGES as readonly string[]).includes('live'),
    false,
    "PROMOTION_STAGES 런타임 상수에 'live'가 포함되어서는 안 됩니다.",
  );
});

test('Node 24 무 node_modules 격리 디렉터리에서 shared/quant/* 시뮬레이터·지표·DSR·가드레일 유도가 정상 실행된다', () => {
  const sandboxDir = mkdtempSync(join(tmpdir(), 'gon-stock03-quant-isolated-'));
  try {
    const quantCopyDir = join(sandboxDir, 'quant');
    mkdirSync(quantCopyDir, { recursive: true });

    const quantFiles = collectTsFiles(QUANT_DIR);
    for (const src of quantFiles) {
      copyFileSync(src, join(quantCopyDir, relative(QUANT_DIR, src)));
    }
    writeFileSync(join(sandboxDir, 'package.json'), JSON.stringify({ type: 'module' }) + '\n', 'utf8');

    const runnerScript = `
import {
  generateSyntheticBenchmarkUniverse,
  smaSeries,
  rsiSeries,
  macdSeries,
  fromLegacyStrategy,
  validateStrategyGenome,
  simulateStrategy,
  evaluateSimulation,
  computeDeflatedSharpeRatio,
  induceGuardrails,
  evaluatePromotionGuard,
} from './quant/index.ts';

const universe = generateSyntheticBenchmarkUniverse({
  seed: 'isolated-node24-check',
  tradingDays: 260,
  startDate: '20220103',
});

const closes = universe.assets[0].bars.map((b) => b.close);
const sma20 = smaSeries(closes, 20);
const rsi14 = rsiSeries(closes, 14);
const macd = macdSeries(closes, 12, 26, 9);

const genome = fromLegacyStrategy({
  code: universe.assets[0].code,
  rule: { kind: 'ma_crossover', maType: 'sma', fast: 5, slow: 20 },
});
const validation = validateStrategyGenome(genome);

const sim = simulateStrategy(universe, genome, { initialCapital: 10_000_000 });
const evaluated = evaluateSimulation(sim, { nBudget: 3, nCumulative: 10 });
const dsr = computeDeflatedSharpeRatio({ dailyReturns: sim.dailyReturns, numTrials: 10 });

const induced = induceGuardrails(universe, genome, {
  initialCapital: 10_000_000,
  seed: 'isolated-induce',
  bootstrapB: 50,
  maxTrials: 14,
  minTrainBars: 120,
  testBars: 50,
  purgeBars: 3,
  embargoBars: 2,
});

const verdict = evaluatePromotionGuard({
  datasetKind: universe.datasetKind,
  tradingDays: universe.dates.length,
  trainDays: 200,
  holdoutDays: 60,
  rawExecutionCheckPassed: true,
  riskHalted: false,
  hardGatesPassed: evaluated.hardGatesPassed,
  dsrBudget: evaluated.metrics.dsrBudget,
  dsrCumulative: evaluated.metrics.dsrCumulative,
  nBudget: 3,
  nCumulative: 10,
  oosPositiveFoldRatio: 0.7,
  independentRoundTrips: 15,
  distinctTradeDays: 20,
  timeWeightedExposure: 0.4,
  stress2xExpectedReturnPct: 5,
});

console.log(JSON.stringify({
  ok: true,
  smaLastFinite: Number.isFinite(sma20[sma20.length - 1]),
  rsiLastFinite: Number.isFinite(rsi14[rsi14.length - 1]),
  macdLastFinite: Number.isFinite(macd.hist[macd.hist.length - 1]),
  validationOk: validation.ok,
  invariantsVerified: sim.invariantsVerified,
  trades: sim.trades.length,
  dsrFinite: Number.isFinite(dsr.dsr),
  metricKeys: Object.keys(evaluated.metricVector).sort(),
  trialsConsumed: induced.trialsConsumed,
  unconstrainedWinner: induced.unconstrainedWinner,
  promotionEligible: verdict.eligible,
  promotionReasons: verdict.reasons,
}));
`;

    writeFileSync(join(sandboxDir, 'run-isolated.ts'), runnerScript, 'utf8');
    // node_modules가 전혀 없는 격리 환경에서 Node 24 네이티브 TS 직접 실행
    assert.equal(existsSync(join(sandboxDir, 'node_modules')), false);

    const stdout = execFileSync(process.execPath, ['--no-warnings', 'run-isolated.ts'], {
      cwd: sandboxDir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: sandboxDir, NODE_PATH: '' },
      timeout: 30_000,
    });

    const parsed = JSON.parse(stdout.trim()) as {
      ok: boolean;
      smaLastFinite: boolean;
      rsiLastFinite: boolean;
      macdLastFinite: boolean;
      validationOk: boolean;
      invariantsVerified: boolean;
      trades: number;
      dsrFinite: boolean;
      metricKeys: string[];
      trialsConsumed: number;
      promotionEligible: boolean;
      promotionReasons: string[];
    };

    assert.equal(parsed.ok, true);
    assert.equal(parsed.smaLastFinite, true);
    assert.equal(parsed.rsiLastFinite, true);
    assert.equal(parsed.macdLastFinite, true);
    assert.equal(parsed.validationOk, true);
    assert.equal(parsed.invariantsVerified, true);
    assert.equal(parsed.dsrFinite, true);
    assert.deepEqual(parsed.metricKeys, [
      'activityParsimonyQuality',
      'dsrQuality',
      'netEdgeQuality',
      'stabilityQuality',
      'stressRobustQuality',
      'tailRiskQuality',
    ]);
    assert.ok(parsed.trialsConsumed > 0);
    assert.equal(parsed.promotionEligible, false);
    assert.ok(parsed.promotionReasons.includes('SYNTHETIC_NOT_PROMOTABLE'));
  } finally {
    rmSync(sandboxDir, { recursive: true, force: true });
  }
});
