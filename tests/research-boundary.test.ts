/**
 * 연구 코어(shared/quant/**) 및 향후 server/research/** 물리 경계 · 무의존성 · Node 24 격리 실행 테스트.
 *
 * 검증 항목:
 * 1. 프로젝트 직접 devDependencies('vite')의 공식 AST 파서(parseAst) 기반 정적/동적 import·export 그래프 해석으로
 *    실행/원장/브로커 모듈 비접근 및 중간 모듈 미해석 즉시 실패 강제
 *    (참고: 본 저장소는 typescript 7.0.2(TSGo)를 사용하며 루트 export에 ts.createSourceFile이 부재하므로
 *     전이 의존성 'rolldown/parseAst' 대신 직접 devDependencies인 'vite'의 공식 parseAst를 사용한다.)
 * 2. shared/quant/** 내 bare import 0건, 허용 내장 모듈은 node:crypto 단독 고정,
 *    상대 경로 .ts 확장자 명시, 최상단 정적 import, erasable TS 문법 전용,
 *    path.resolve + path.relative 기반 경로 경계(shared/quant-x 접두사 우회 차단) 강제
 * 3. AST 금지 식별자/호출/표현식(fetch, require, createRequire, process, globalThis, eval,
 *    Function, WebSocket, XMLHttpRequest, import.meta.resolve, 비리터럴 동적 import(expr)) 차단
 * 4. 실전 KIS 호스트 토큰(koreainvestment + 9443 조합 포함) 부재 및 PromotionStage의 'live' 리터럴 부재 강제
 * 5. 음성(negative) 우회 공격 테스트(createRequire, node:https+문자열결합 fetch, shared/quant-x 경로,
 *    비리터럴 동적 import + import.meta.resolve, 미해석 중간 모듈)가 AST 검사기에서 반드시 거부됨 검증
 * 6. 임시 디렉터리에 node_modules 없이 shared/quant/*.ts만 복사한 Node 24 네이티브 격리 실행 검증
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { parseAst } from 'vite';
import { PROMOTION_STAGES } from '../shared/quant/types.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const QUANT_DIR = resolve(REPO_ROOT, 'shared', 'quant');
const RESEARCH_SERVER_DIR = resolve(REPO_ROOT, 'server', 'research');

/** shared/quant/**에서 허용하는 유일한 Node 내장 모듈. */
const ALLOWED_QUANT_NODE_BUILTINS = new Set(['node:crypto']);

/** shared/quant/**에서 AST 수준으로 전면 차단하는 위험 식별자·호출·전역 객체 목록. */
const FORBIDDEN_QUANT_IDENTIFIERS = new Set([
  'fetch',
  'require',
  'createRequire',
  'process',
  'globalThis',
  'global',
  'self',
  'window',
  'eval',
  'Function',
  'WebSocket',
  'XMLHttpRequest',
]);

/** computed 멤버 접근 시 대상 자체가 금지되는 전역 객체 식별자 목록. */
const FORBIDDEN_GLOBAL_ROOTS = new Set([
  'global',
  'globalThis',
  'self',
  'window',
  'process',
]);

/** computed 키(정적 문자열 평가 포함)로 절대 허용하지 않는 위험 속성 키 목록. */
const FORBIDDEN_COMPUTED_KEYS = new Set([
  ...FORBIDDEN_QUANT_IDENTIFIERS,
  'constructor',
  '__proto__',
  'prototype',
]);

/** 연구 레이어가 직·간접적으로 절대 import할 수 없는 실행·브로커·원장 모듈 목록. */
const FORBIDDEN_TARGET_MODULES = new Set([
  'server/kis.ts',
  'server/paper.ts',
  'server/realtime.ts',
  'server/store.ts',
  'server/engine.ts',
  'server/http.ts',
  'server/trading-plans.ts',
]);

/** 실전 및 모의 KIS 호스트 차단용 핵심 토큰(테스트 소스 자체 오염 방지를 위해 분리 정의). */
const LIVE_HOST_BRAND = ['korea', 'investment'].join('');
const LIVE_HOST_PORT = ['94', '43'].join('');
const PAPER_HOST_TOKEN = ['openapi', 'vts'].join('');
const PAPER_HOST_PORT = ['294', '43'].join('');
const FORBIDDEN_DRAFT_FN = ['save', 'Trading', 'Draft'].join('');

const RESOLVABLE_EXTENSIONS = ['.ts', '.mts', '.tsx', '.js', '.mjs', '.cjs'] as const;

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

/**
 * path.resolve + path.relative 기반 엄격 디렉터리 내부 여부 판정.
 * startsWith와 달리 shared/quant-x/ 같은 동일 접두사 외부 경로 우회를 완전히 차단한다.
 */
function isPathInsideDir(targetPath: string, baseDir: string): boolean {
  const rel = relative(resolve(baseDir), resolve(targetPath));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * 상대 모듈 경로를 .ts/.mts/.tsx/.js/.mjs/.cjs 및 index.*까지 엄격 해석한다.
 * 해석 실패 시 null을 반환해 호출부가 즉시 테스트 실패 처리하도록 강제한다.
 */
function resolveRelativeModuleStrict(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates: string[] = [base];
  for (const ext of RESOLVABLE_EXTENSIONS) {
    candidates.push(`${base}${ext}`);
  }
  for (const ext of RESOLVABLE_EXTENSIONS) {
    candidates.push(join(base, `index${ext}`));
  }
  for (const cand of candidates) {
    if (existsSync(cand) && statSync(cand).isFile()) {
      return resolve(cand);
    }
  }
  return null;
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

/**
 * 괄호 및 TypeScript 타입 단언(as, !, satisfies, <T>expr, optional chain) 래퍼를 벗겨 원본 표현식 노드를 반환한다.
 */
function unwrapExpression(node: unknown): AstNode | null {
  let cur = isAstNode(node) ? node : null;
  while (cur) {
    if (
      cur.type === 'ParenthesizedExpression' ||
      cur.type === 'TSAsExpression' ||
      cur.type === 'TSTypeAssertion' ||
      cur.type === 'TSNonNullExpression' ||
      cur.type === 'TSSatisfiesExpression' ||
      cur.type === 'ChainExpression'
    ) {
      cur = isAstNode(cur.expression) ? cur.expression : null;
      continue;
    }
    break;
  }
  return cur;
}

/**
 * 하위 표현식에 String.fromCharCode / String.fromCodePoint 기반 동적 문자열 조립이 포함되어 있는지 탐지한다.
 */
function containsStringCodeBuilder(node: unknown): boolean {
  let found = false;
  walkAst(node, (n) => {
    if (found) return;
    if (n.type === 'CallExpression') {
      const callee = unwrapExpression(n.callee);
      if (callee?.type === 'MemberExpression') {
        const prop = unwrapExpression(callee.property);
        const propName =
          callee.computed === false && prop?.type === 'Identifier'
            ? String(prop.name)
            : tryEvalStaticString(prop);
        if (propName === 'fromCharCode' || propName === 'fromCodePoint') {
          found = true;
        }
      } else if (
        callee?.type === 'Identifier' &&
        (callee.name === 'fromCharCode' || callee.name === 'fromCodePoint')
      ) {
        found = true;
      }
    }
  });
  return found;
}

/**
 * 문자열 리터럴·템플릿 리터럴·이항 덧셈('a' + 'b')·배열 join(['a','b'].join('.'))·
 * String.fromCharCode/fromCodePoint(숫자 리터럴)를 정적으로 평가해
 * 문자열 결합 기반 호스트/식별자 우회 패턴을 탐지한다.
 */
function tryEvalStaticString(node: unknown): string | null {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped) return null;
  if (unwrapped.type === 'Literal' && typeof unwrapped.value === 'string') {
    return unwrapped.value;
  }
  if (unwrapped.type === 'TemplateLiteral') {
    const quasis = Array.isArray(unwrapped.quasis) ? (unwrapped.quasis as AstNode[]) : [];
    const expressions = Array.isArray(unwrapped.expressions) ? (unwrapped.expressions as AstNode[]) : [];
    let out = '';
    for (let i = 0; i < quasis.length; i++) {
      const valObj = quasis[i].value as Record<string, unknown> | undefined;
      out += String(valObj?.cooked ?? valObj?.raw ?? '');
      if (i < expressions.length) {
        const part = tryEvalStaticString(expressions[i]);
        if (part === null) return null;
        out += part;
      }
    }
    return out;
  }
  if (unwrapped.type === 'BinaryExpression' && unwrapped.operator === '+') {
    const left = tryEvalStaticString(unwrapped.left);
    const right = tryEvalStaticString(unwrapped.right);
    if (left !== null && right !== null) return left + right;
    return null;
  }
  if (unwrapped.type === 'CallExpression') {
    const callee = unwrapExpression(unwrapped.callee);
    if (callee?.type === 'MemberExpression') {
      const prop = unwrapExpression(callee.property);
      const propName =
        callee.computed === false && prop?.type === 'Identifier'
          ? String(prop.name)
          : tryEvalStaticString(prop);
      const obj = unwrapExpression(callee.object);

      if (propName === 'join' && obj?.type === 'ArrayExpression') {
        const args = Array.isArray(unwrapped.arguments) ? unwrapped.arguments : [];
        const sep = args.length === 0 ? ',' : tryEvalStaticString(args[0]);
        if (sep === null) return null;
        const elements = Array.isArray(obj.elements) ? obj.elements : [];
        const parts: string[] = [];
        for (const el of elements) {
          const v = tryEvalStaticString(el);
          if (v === null) return null;
          parts.push(v);
        }
        return parts.join(sep);
      }

      if (
        (propName === 'fromCharCode' || propName === 'fromCodePoint') &&
        obj?.type === 'Identifier' &&
        obj.name === 'String'
      ) {
        const args = Array.isArray(unwrapped.arguments) ? unwrapped.arguments : [];
        const codes: number[] = [];
        for (const arg of args) {
          const a = unwrapExpression(arg);
          if (a?.type === 'Literal' && typeof a.value === 'number' && Number.isInteger(a.value)) {
            codes.push(a.value);
          } else {
            return null;
          }
        }
        return propName === 'fromCharCode'
          ? String.fromCharCode(...codes)
          : String.fromCodePoint(...codes);
      }
    }
  }
  return null;
}

interface ExtractedSpecifier {
  specifier: string;
  isLiteral: boolean;
  kind: 'import' | 'export' | 'dynamic_import' | 'require' | 'ts_import_type';
  hasAttributes: boolean;
  isTypeOnly: boolean;
}

interface AstAnalysisResult {
  ast: AstNode;
  specifiers: ExtractedSpecifier[];
  nonErasableFindings: string[];
  nonTopLevelImports: number;
  forbiddenExpressions: string[];
  liveHostFindings: string[];
}

function analyzeSourceAst(source: string): AstAnalysisResult {
  const ast = parseAst(source, { lang: 'ts' }) as unknown as AstNode;
  const specifiers: ExtractedSpecifier[] = [];
  const nonErasableFindings: string[] = [];
  const forbiddenExpressions: string[] = [];
  const liveHostFindings: string[] = [];

  // 최상위 문장 중 import 선언이 실행문 뒤에 배치되었는지 검사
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

  // 원문 텍스트 기준 실전 호스트 토큰 검사
  const lowerSource = source.toLowerCase();
  if (lowerSource.includes(LIVE_HOST_BRAND)) {
    liveHostFindings.push(`원문에 '${LIVE_HOST_BRAND}' 토큰이 포함되어 있습니다.`);
  }
  if (new RegExp(`:${LIVE_HOST_PORT}\\b`).test(source)) {
    liveHostFindings.push(`원문에 실전 포트 ':${LIVE_HOST_PORT}' 패턴이 포함되어 있습니다.`);
  }
  if (
    lowerSource.includes('openapi') &&
    new RegExp(`(?:^|[^\\d])${LIVE_HOST_PORT}(?:$|[^\\d])`).test(source)
  ) {
    liveHostFindings.push(`원문에 'openapi'와 '${LIVE_HOST_PORT}' 조합이 포함되어 있습니다.`);
  }

  const checkLiveHostString = (value: string, label: string) => {
    const low = value.toLowerCase();
    if (low.includes(LIVE_HOST_BRAND)) {
      liveHostFindings.push(`${label}: '${LIVE_HOST_BRAND}' 문자열이 탐지되었습니다.`);
    }
    if (low.includes(`:${LIVE_HOST_PORT}`) || (low.includes('openapi') && low.includes(LIVE_HOST_PORT))) {
      liveHostFindings.push(`${label}: 실전 KIS 포트 '${LIVE_HOST_PORT}' 패턴이 탐지되었습니다.`);
    }
  };

  walkAst(ast, (node) => {
    // 1) 정적 import / export
    if (node.type === 'ImportDeclaration') {
      const src = node.source as AstNode | undefined;
      if (src && typeof src.value === 'string') {
        const attrs = Array.isArray(node.attributes) ? node.attributes : [];
        const specList = Array.isArray(node.specifiers) ? (node.specifiers as AstNode[]) : [];
        const allSpecifiersTypeOnly =
          specList.length > 0 &&
          specList.every((sp) => sp.type === 'ImportSpecifier' && sp.importKind === 'type');
        specifiers.push({
          specifier: src.value,
          isLiteral: true,
          kind: 'import',
          hasAttributes: attrs.length > 0,
          isTypeOnly: node.importKind === 'type' || allSpecifiersTypeOnly,
        });
      }
    } else if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      const src = node.source as AstNode | undefined;
      if (src && typeof src.value === 'string') {
        const attrs = Array.isArray(node.attributes) ? node.attributes : [];
        specifiers.push({
          specifier: src.value,
          isLiteral: true,
          kind: 'export',
          hasAttributes: attrs.length > 0,
          isTypeOnly: node.exportKind === 'type',
        });
      }
    } else if (node.type === 'TSImportType') {
      const arg = node.argument as AstNode | undefined;
      const litObj = arg?.literal as AstNode | undefined;
      const specVal =
        (typeof arg?.value === 'string' ? arg.value : null) ??
        (typeof litObj?.value === 'string' ? litObj.value : null);
      specifiers.push({
        specifier: specVal ?? '<non-literal-ts-import-type>',
        isLiteral: specVal !== null,
        kind: 'ts_import_type',
        hasAttributes: false,
        isTypeOnly: true,
      });
    } else if (node.type === 'ImportExpression') {
      // 2) 동적 import(expr) — 리터럴 여부 구분
      const src = node.source as AstNode | undefined;
      const isPlainLiteral =
        (src?.type === 'Literal' && typeof src.value === 'string') ||
        (src?.type === 'TemplateLiteral' && Array.isArray(src.expressions) && src.expressions.length === 0);
      if (isPlainLiteral) {
        const val = tryEvalStaticString(src) ?? '';
        specifiers.push({
          specifier: val,
          isLiteral: true,
          kind: 'dynamic_import',
          hasAttributes: false,
          isTypeOnly: false,
        });
      } else {
        specifiers.push({
          specifier: '<non-literal-dynamic-import>',
          isLiteral: false,
          kind: 'dynamic_import',
          hasAttributes: false,
          isTypeOnly: false,
        });
        forbiddenExpressions.push('비리터럴 동적 import(expr) 호출');
      }
    } else if (node.type === 'CallExpression') {
      const callee = node.callee as AstNode | undefined;
      if (callee?.type === 'Identifier' && callee.name === 'require') {
        const args = Array.isArray(node.arguments) ? node.arguments : [];
        const lit = args.length > 0 ? tryEvalStaticString(args[0]) : null;
        specifiers.push({
          specifier: lit ?? '<dynamic-require>',
          isLiteral: lit !== null,
          kind: 'require',
          hasAttributes: false,
          isTypeOnly: false,
        });
      }
    }

    // 3) 금지 식별자 탐지(fetch, require, createRequire, process, globalThis, global, self, window, eval, Function, WebSocket, XMLHttpRequest)
    if (node.type === 'Identifier' && typeof node.name === 'string' && FORBIDDEN_QUANT_IDENTIFIERS.has(node.name)) {
      forbiddenExpressions.push(`금지 식별자 '${node.name}'`);
    }

    // 3-b) 구조 분해 할당을 통한 constructor / __proto__ / 금지 식별자 추출 차단
    if (node.type === 'ObjectPattern' && Array.isArray(node.properties)) {
      for (const item of node.properties) {
        if (!isAstNode(item) || item.type !== 'Property') continue;
        const keyNode = unwrapExpression(item.key);
        const keyName =
          item.computed === false && keyNode?.type === 'Identifier'
            ? String(keyNode.name)
            : tryEvalStaticString(keyNode);
        if (keyName !== null && FORBIDDEN_COMPUTED_KEYS.has(keyName)) {
          forbiddenExpressions.push(`구조 분해 할당으로 금지 속성 '${keyName}' 접근`);
        }
        if (item.computed === true && containsStringCodeBuilder(keyNode)) {
          forbiddenExpressions.push('구조 분해 할당에서 String.fromCharCode/fromCodePoint 동적 키 금지');
        }
      }
    }

    // 4) import.meta.resolve · .constructor 전면 차단 · 전역/함수/prototype/constructor/fromCharCode computed 접근 차단
    if (node.type === 'MemberExpression') {
      const obj = unwrapExpression(node.object);
      const prop = unwrapExpression(node.property);
      const isImportMeta =
        obj?.type === 'MetaProperty' &&
        isAstNode(obj.meta) &&
        obj.meta.name === 'import' &&
        isAstNode(obj.property) &&
        obj.property.name === 'meta';
      if (isImportMeta) {
        const propName =
          node.computed === false && prop?.type === 'Identifier'
            ? String(prop.name)
            : tryEvalStaticString(prop);
        if (propName === 'resolve' || propName === null) {
          forbiddenExpressions.push('금지 표현식 import.meta.resolve');
        }
      }

      if (node.computed === false && prop?.type === 'Identifier') {
        if (prop.name === 'constructor') {
          forbiddenExpressions.push("금지 멤버 접근 '.constructor'");
        } else if (prop.name === '__proto__') {
          forbiddenExpressions.push("금지 멤버 접근 '.__proto__'");
        }
      }

      if (node.computed === true) {
        const keyVal = tryEvalStaticString(prop);
        if (keyVal !== null && FORBIDDEN_COMPUTED_KEYS.has(keyVal)) {
          forbiddenExpressions.push(`계산된 속성 접근으로 금지 키 '${keyVal}' 참조`);
        }
        if (containsStringCodeBuilder(prop)) {
          forbiddenExpressions.push('String.fromCharCode/fromCodePoint 기반 동적 속성 접근 금지');
        }
        if (obj?.type === 'Identifier' && typeof obj.name === 'string' && FORBIDDEN_GLOBAL_ROOTS.has(obj.name)) {
          forbiddenExpressions.push(`금지 전역 객체 '${obj.name}'에 대한 계산된 속성 접근 금지`);
        }
        if (
          obj !== null &&
          (obj.type === 'ArrowFunctionExpression' ||
            obj.type === 'FunctionExpression' ||
            obj.type === 'ClassExpression')
        ) {
          forbiddenExpressions.push(`함수/클래스 표현식(${obj.type})에 대한 계산된 속성 접근 금지`);
        }
        if (obj?.type === 'MemberExpression') {
          const objProp = unwrapExpression(obj.property);
          const objPropName =
            obj.computed === false && objProp?.type === 'Identifier'
              ? String(objProp.name)
              : tryEvalStaticString(objProp);
          if (objPropName === 'constructor' || objPropName === 'prototype' || objPropName === '__proto__') {
            forbiddenExpressions.push(`'${objPropName}' 대상 계산된 속성 접근 금지`);
          }
        }
      }
    }

    // 5) 정적 문자열 결합에서 실전 KIS 호스트 토큰 탐지
    if (
      node.type === 'Literal' ||
      node.type === 'TemplateLiteral' ||
      node.type === 'BinaryExpression' ||
      node.type === 'CallExpression'
    ) {
      const evaluated = tryEvalStaticString(node);
      if (evaluated !== null) {
        checkLiveHostString(evaluated, node.type);
      }
    }

    // 6) 비-erasable TypeScript 문법 금지
    if (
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

  return {
    ast,
    specifiers,
    nonErasableFindings,
    nonTopLevelImports,
    forbiddenExpressions: Array.from(new Set(forbiddenExpressions)),
    liveHostFindings: Array.from(new Set(liveHostFindings)),
  };
}

/**
 * shared/quant/** 단일 모듈 소스에 대해 모든 경계·보안·문법 불변식을 검사해 위반 목록을 반환한다.
 */
function checkQuantModuleSource(
  filePath: string,
  source: string,
  options: { checkResolvedFileExists?: boolean } = {},
): string[] {
  const checkExists = options.checkResolvedFileExists ?? true;
  const relFile = relative(REPO_ROOT, filePath).replaceAll('\\', '/');
  const analysis = analyzeSourceAst(source);
  const violations: string[] = [];

  if (analysis.nonTopLevelImports > 0) {
    violations.push(`${relFile}: 정적 import 문은 파일 최상단에만 배치해야 합니다.`);
  }
  if (analysis.nonErasableFindings.length > 0) {
    violations.push(`${relFile}: 비-erasable 문법 발견(${analysis.nonErasableFindings.join(', ')}).`);
  }
  for (const expr of analysis.forbiddenExpressions) {
    violations.push(`${relFile}: ${expr}`);
  }
  for (const finding of analysis.liveHostFindings) {
    violations.push(`${relFile}: ${finding}`);
  }

  for (const entry of analysis.specifiers) {
    if (entry.kind === 'dynamic_import') {
      violations.push(`${relFile}: 동적 import()는 금지됩니다(${entry.specifier}).`);
      continue;
    }
    if (entry.kind === 'ts_import_type' && !entry.isLiteral) {
      violations.push(`${relFile}: 비리터럴 TS import() 타입 참조는 금지됩니다.`);
      continue;
    }
    if (entry.kind === 'require') {
      violations.push(`${relFile}: require() 호출은 금지됩니다(${entry.specifier}).`);
      continue;
    }
    if (entry.hasAttributes) {
      violations.push(`${relFile}: import attributes는 금지됩니다(${entry.specifier}).`);
    }

    if (entry.specifier.startsWith('node:')) {
      if (!ALLOWED_QUANT_NODE_BUILTINS.has(entry.specifier)) {
        violations.push(
          `${relFile}: 허용되지 않은 Node 내장 모듈('${entry.specifier}')입니다(node:crypto만 허용).`,
        );
      }
      continue;
    }

    if (!entry.specifier.startsWith('./') && !entry.specifier.startsWith('../')) {
      violations.push(`${relFile}: bare import가 금지됩니다('${entry.specifier}').`);
      continue;
    }

    if (!entry.specifier.endsWith('.ts')) {
      violations.push(`${relFile}: 상대 import/export에는 .ts 확장자를 명시해야 합니다('${entry.specifier}').`);
    }

    const candidatePath = resolve(dirname(filePath), entry.specifier);
    if (!isPathInsideDir(candidatePath, QUANT_DIR)) {
      violations.push(
        `${relFile}: shared/quant 외부 경로를 참조할 수 없습니다('${entry.specifier}' -> ${relative(REPO_ROOT, candidatePath)}).`,
      );
      continue;
    }

    if (checkExists) {
      const resolved = resolveRelativeModuleStrict(filePath, entry.specifier);
      if (resolved === null) {
        violations.push(`${relFile}: 상대 모듈 해석 실패('${entry.specifier}').`);
      } else if (!isPathInsideDir(resolved, QUANT_DIR)) {
        violations.push(`${relFile}: 해석된 모듈이 shared/quant 외부입니다('${entry.specifier}').`);
      }
    }
  }

  return violations;
}

/**
 * 지정된 루트 파일 집합에서 출발해 직·간접 상대 import/export 그래프 전체를 추적하고,
 * 금지 모듈 접근·비리터럴 동적 import·중간 모듈 해석 실패를 모두 검출한다.
 */
function checkTransitiveImportGraph(rootFiles: readonly string[]): string[] {
  const visited = new Set<string>();
  const queue = [...rootFiles];
  const violations: string[] = [];

  while (queue.length > 0) {
    const file = resolve(queue.shift()!);
    if (visited.has(file)) continue;
    visited.add(file);

    const source = readFileSync(file, 'utf8');
    const analysis = analyzeSourceAst(source);
    const relFrom = relative(REPO_ROOT, file).replaceAll('\\', '/');

    for (const entry of analysis.specifiers) {
      if (entry.kind === 'dynamic_import' && !entry.isLiteral) {
        violations.push(`${relFrom}: 비리터럴 동적 import(expr)는 그래프 우회 위험으로 금지됩니다.`);
        continue;
      }
      if (!entry.specifier.startsWith('.')) continue;

      const resolved = resolveRelativeModuleStrict(file, entry.specifier);
      if (resolved === null) {
        violations.push(`${relFrom}: 중간 모듈 해석 실패('${entry.specifier}').`);
        continue;
      }

      const relTarget = relative(REPO_ROOT, resolved).replaceAll('\\', '/');
      if (FORBIDDEN_TARGET_MODULES.has(relTarget)) {
        violations.push(`${relFrom} -> ${relTarget} (${entry.kind})`);
      } else if (!visited.has(resolved)) {
        queue.push(resolved);
      }
    }
  }

  return violations;
}

test('shared/quant/** 및 server/research/**는 금지된 실행·브로커·원장 모듈을 직·간접 import하지 않으며 중간 모듈 해석 실패 0건이다', () => {
  const rootFiles = [...collectTsFiles(QUANT_DIR), ...collectTsFiles(RESEARCH_SERVER_DIR)];
  assert.ok(rootFiles.length >= 12, 'shared/quant에 12개 이상의 TS 모듈이 존재해야 합니다.');

  const violations = checkTransitiveImportGraph(rootFiles);
  assert.deepEqual(violations, [], `금지 모듈 참조 또는 해석 실패가 발견되었습니다: ${violations.join(', ')}`);
});

test('shared/quant/**는 node:crypto 단독 허용 · 금지 식별자 0건 · erasable TS · 경로 경계를 만족한다', () => {
  const quantFiles = collectTsFiles(QUANT_DIR);
  assert.equal(quantFiles.length, 19, 'shared/quant 모듈은 정확히 19개여야 합니다.');

  for (const file of quantFiles) {
    const source = readFileSync(file, 'utf8');
    const violations = checkQuantModuleSource(file, source, { checkResolvedFileExists: true });
    assert.deepEqual(
      violations,
      [],
      `${relative(REPO_ROOT, file)} 경계 위반:\n${violations.join('\n')}`,
    );
  }
});

test("shared/quant/**에 실전 KIS 호스트 토큰이 없고 PromotionStage에 'live' 리터럴이 없다", () => {
  const typesFile = join(QUANT_DIR, 'types.ts');
  const source = readFileSync(typesFile, 'utf8');
  const { ast, liveHostFindings } = analyzeSourceAst(source);
  assert.deepEqual(liveHostFindings, []);

  // AST에서 PromotionStage 타입 별칭의 리터럴 유니온을 직접 추출 검사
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

test('음성(negative) 경계 테스트: createRequire · node:https+결합 fetch · shared/quant-x 경로 · 비리터럴 동적 import · 미해석 중간 모듈 우회를 AST 검사기가 모두 거부한다', () => {
  const dummyQuantFile = join(QUANT_DIR, '_adversarial_probe.ts');

  // 1) createRequire 우회(node:module + createRequire)
  const createRequireProbe = `
    import { createRequire } from 'node:module';
    const req = createRequire('file:///tmp/x.ts');
    export const leak = req('../../server/kis.ts');
  `;
  const v1 = checkQuantModuleSource(dummyQuantFile, createRequireProbe, { checkResolvedFileExists: false });
  assert.ok(v1.some((m) => m.includes('node:module')), `node:module 차단 누락: ${v1.join('; ')}`);
  assert.ok(v1.some((m) => m.includes('createRequire')), `createRequire 차단 누락: ${v1.join('; ')}`);

  // 2) node:https + 문자열 결합 실전 KIS 호스트 + globalThis['fetch'] 우회
  const httpsAndConcatFetchProbe = `
    import https from 'node:https';
    const host = ['openapi', '${LIVE_HOST_BRAND}', 'com'].join('.') + ':' + '${LIVE_HOST_PORT}';
    const fn = globalThis['fetch'];
    export const call = () => [https, fn('https://' + host)];
  `;
  const v2 = checkQuantModuleSource(dummyQuantFile, httpsAndConcatFetchProbe, { checkResolvedFileExists: false });
  assert.ok(v2.some((m) => m.includes('node:https')), `node:https 차단 누락: ${v2.join('; ')}`);
  assert.ok(v2.some((m) => m.includes('globalThis') || m.includes('fetch')), `globalThis/fetch 차단 누락: ${v2.join('; ')}`);
  assert.ok(v2.some((m) => m.includes(LIVE_HOST_BRAND)), `실전 호스트 결합 문자열 탐지 누락: ${v2.join('; ')}`);

  // 3) shared/quant-x/ 동일 접두사 경로 우회 차단(path.resolve + path.relative 검증)
  const prefixBypassProbe = `
    import { evil } from '../quant-x/evil.ts';
    export const x = evil;
  `;
  const v3 = checkQuantModuleSource(dummyQuantFile, prefixBypassProbe, { checkResolvedFileExists: false });
  assert.ok(v3.some((m) => m.includes('외부 경로')), `shared/quant-x 접두사 우회 차단 누락: ${v3.join('; ')}`);
  assert.equal(isPathInsideDir(resolve(REPO_ROOT, 'shared', 'quant-x', 'evil.ts'), QUANT_DIR), false);
  assert.equal(isPathInsideDir(resolve(QUANT_DIR, 'types.ts'), QUANT_DIR), true);

  // 4) 비리터럴 동적 import(expr) + import.meta.resolve + eval/Function/process/WebSocket/XMLHttpRequest
  const dynamicAndMetaProbe = `
    export async function attack(seg: string) {
      const mod = await import('../../server/' + seg);
      const resolved = import.meta.resolve('./types.ts');
      const fn = new Function('return 1');
      return [mod, resolved, fn, process.env, WebSocket, XMLHttpRequest, eval('1')];
    }
  `;
  const v4 = checkQuantModuleSource(dummyQuantFile, dynamicAndMetaProbe, { checkResolvedFileExists: false });
  assert.ok(v4.some((m) => m.includes('동적 import')), `비리터럴 동적 import 차단 누락: ${v4.join('; ')}`);
  assert.ok(v4.some((m) => m.includes('import.meta.resolve')), `import.meta.resolve 차단 누락: ${v4.join('; ')}`);
  assert.ok(v4.some((m) => m.includes('Function')), `Function 차단 누락: ${v4.join('; ')}`);
  assert.ok(v4.some((m) => m.includes('process')), `process 차단 누락: ${v4.join('; ')}`);
  assert.ok(v4.some((m) => m.includes('WebSocket')), `WebSocket 차단 누락: ${v4.join('; ')}`);
  assert.ok(v4.some((m) => m.includes('XMLHttpRequest')), `XMLHttpRequest 차단 누락: ${v4.join('; ')}`);
  assert.ok(v4.some((m) => m.includes('eval')), `eval 차단 누락: ${v4.join('; ')}`);

  // 5) 중간 모듈(.mjs/.mts/.js/.cjs) 해석 실패 시 즉시 위반 반환
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-stock03-graph-neg-'));
  try {
    const entryFile = join(tmpDir, 'entry.ts');
    writeFileSync(entryFile, "import { missing } from './nonexistent-helper.mjs';\nexport const v = missing;\n", 'utf8');
    const graphViolations = checkTransitiveImportGraph([entryFile]);
    assert.ok(
      graphViolations.some((m) => m.includes('중간 모듈 해석 실패')),
      `미해석 중간 모듈 실패 누락: ${graphViolations.join('; ')}`,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[2차 회귀 #9-1 Opus m1] 음성 우회 테스트: (global as any)[String.fromCharCode(...)] 및 self 동적 속성 접근이 AST 검사기에서 반드시 거부된다', () => {
  const dummyQuantFile = join(QUANT_DIR, '_adversarial_global_fromcharcode.ts');
  const globalFromCharCodeProbe = `
    export const steal = (codes: number[]) => {
      const f1 = (global as any)[String.fromCharCode(102, 101, 116, 99, 104)];
      const f2 = (self as any)[String.fromCharCode(...codes)];
      return [f1, f2];
    };
  `;
  const violations = checkQuantModuleSource(dummyQuantFile, globalFromCharCodeProbe, {
    checkResolvedFileExists: false,
  });
  assert.ok(violations.length > 0, '(global as any)[String.fromCharCode(...)] 우회가 반드시 거부되어야 합니다.');
  assert.ok(violations.some((m) => m.includes("'global'")), `global 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((m) => m.includes("'self'")), `self 차단 누락: ${violations.join('; ')}`);
  assert.ok(
    violations.some((m) => m.includes('fromCharCode')),
    `String.fromCharCode 동적 속성 접근 차단 누락: ${violations.join('; ')}`,
  );
  assert.ok(
    violations.some((m) => m.includes("'fetch'")),
    `String.fromCharCode 정적 'fetch' 키 탐지 누락: ${violations.join('; ')}`,
  );

  // 전역 객체 이름 없이 임의 객체 + String.fromCharCode 계산 키 우회도 차단
  const genericFromCharCodeProbe = `
    export const dynLookup = (obj: Record<string, unknown>, codes: number[]) => obj[String.fromCharCode(...codes)];
  `;
  const genericViolations = checkQuantModuleSource(dummyQuantFile, genericFromCharCodeProbe, {
    checkResolvedFileExists: false,
  });
  assert.ok(
    genericViolations.some((m) => m.includes('fromCharCode')),
    `임의 객체 String.fromCharCode computed 접근 차단 누락: ${genericViolations.join('; ')}`,
  );
});

test('[2차 회귀 #9-2 Opus m1] 음성 우회 테스트: (() => 0).constructor(...) 및 함수/prototype computed 키 우회가 AST 검사기에서 반드시 거부된다', () => {
  const dummyQuantFile = join(QUANT_DIR, '_adversarial_ctor_bypass.ts');
  const ctorBypassProbe = `
    export const escape = (dynKey: string) => {
      const fn1 = (() => 0).constructor('return 1')();
      const fn2 = (() => 0)[dynKey];
      const fn3 = (() => 0)['constr' + 'uctor'];
      const { constructor: Ctor } = () => 0;
      return [fn1, fn2, fn3, Ctor];
    };
  `;
  const violations = checkQuantModuleSource(dummyQuantFile, ctorBypassProbe, {
    checkResolvedFileExists: false,
  });
  assert.ok(violations.length > 0, '(() => 0).constructor(...) 우회가 반드시 거부되어야 합니다.');
  assert.ok(violations.some((m) => m.includes('.constructor')), `.constructor 접근 차단 누락: ${violations.join('; ')}`);
  assert.ok(
    violations.some((m) => m.includes('ArrowFunctionExpression')),
    `함수 표현식 computed 접근 차단 누락: ${violations.join('; ')}`,
  );
  assert.ok(
    violations.some((m) => m.includes("'constructor'")),
    `문자열 결합/구조분해 constructor 키 차단 누락: ${violations.join('; ')}`,
  );
});

test('Node 24 무 node_modules 격리 디렉터리에서 shared/quant/* 시뮬레이터·지표·DSR·가드레일 유도가 정상 실행된다', () => {
  const sandboxDir = mkdtempSync(join(tmpdir(), 'gon-stock03-quant-isolated-'));
  try {
    const quantCopyDir = join(sandboxDir, 'quant');
    mkdirSync(quantCopyDir, { recursive: true });

    const quantFiles = collectTsFiles(QUANT_DIR);
    for (const src of quantFiles) {
      const dest = join(quantCopyDir, relative(QUANT_DIR, src));
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(src, dest);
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
  deriveAsOfAdjustmentFactor,
  computeExDateBasePrice,
  crossCheckCorporateActionFactors,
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
  rawExecutionEvidence: {
    samples: [
      {
        date: '20220104',
        code: '900001',
        side: 'sell',
        isEtf: false,
        rawPrice: 72_000,
        adjustedPrice: 72_000,
        adjustmentFactor: 1,
        prevRawClose: 71_500,
        qty: 10,
        reportedSellTax: 1_440,
      },
    ],
  },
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

const caFactor = deriveAsOfAdjustmentFactor({
  events: [
    {
      eventId: 'ev-split-1',
      code: '005930',
      eventType: 'split',
      announceDate: '2024-04-01',
      exDate: '2024-05-02',
      ratioNum: 1,
      ratioDen: 50,
      sourceKind: 'dart',
      sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240401000001',
      sourceDocSha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      ruleVersion: 'krx-ca-asof-v1',
    },
  ],
  code: '005930',
  tradeDate: '2024-04-30',
  asOf: '2024-05-10',
});
const exBase = computeExDateBasePrice({
  events: [
    {
      eventId: 'ev-split-1',
      code: '005930',
      eventType: 'split',
      announceDate: '2024-04-01',
      exDate: '2024-05-02',
      ratioNum: 1,
      ratioDen: 50,
      sourceKind: 'dart',
      sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240401000001',
      sourceDocSha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      ruleVersion: 'krx-ca-asof-v1',
    },
  ],
  code: '005930',
  tradeDate: '2024-05-02',
  prevRawClose: 2_650_000,
  isEtf: false,
});
const ccReport = crossCheckCorporateActionFactors({
  events: [],
  asOf: '2024-05-10',
  symbols: [{ code: '005930', observations: [{ date: '2024-05-03', rawClose: 53_000, adjustedClose: 53_000 }] }],
});

console.log(JSON.stringify({
  ok: true,
  caFactor: caFactor.factor,
  exBaseOk: exBase.ok && exBase.effectiveBasePrice === 53_000,
  ccPassed: ccReport.passed,
  smaLastFinite: Number.isFinite(sma20[sma20.length - 1]),
  rsiLastFinite: Number.isFinite(rsi14[rsi14.length - 1]),
  macdLastFinite: Number.isFinite(macd.hist[macd.hist.length - 1]),
  validationOk: validation.ok,
  invariantsVerified: sim.invariantsVerified,
  trades: sim.trades.length,
  dsrFinite: Number.isFinite(dsr.dsr),
  metricKeys: Object.keys(evaluated.metricVector).sort(),
  inductionStatus: induced.status,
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
      caFactor: number;
      exBaseOk: boolean;
      ccPassed: boolean;
      smaLastFinite: boolean;
      rsiLastFinite: boolean;
      macdLastFinite: boolean;
      validationOk: boolean;
      invariantsVerified: boolean;
      trades: number;
      dsrFinite: boolean;
      metricKeys: string[];
      inductionStatus: string;
      trialsConsumed: number;
      promotionEligible: boolean;
      promotionReasons: string[];
    };

    assert.equal(parsed.ok, true);
    assert.equal(parsed.caFactor, 0.02);
    assert.equal(parsed.exBaseOk, true);
    assert.equal(parsed.ccPassed, true);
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
    assert.equal(parsed.inductionStatus, 'ok');
    assert.ok(parsed.trialsConsumed > 0);
    assert.equal(parsed.promotionEligible, false);
    assert.ok(parsed.promotionReasons.includes('SYNTHETIC_NOT_PROMOTABLE'));
  } finally {
    rmSync(sandboxDir, { recursive: true, force: true });
  }
});

/** server/research/**에서 허용하는 Node 내장 모듈 화이트리스트. */
const ALLOWED_RESEARCH_SERVER_BUILTINS = new Set([
  'node:crypto',
  'node:fs',
  'node:http',
  'node:os',
  'node:path',
  'node:sqlite',
  'node:url',
  'node:worker_threads',
]);

/** server/research/**에서 AST 수준으로 차단하는 위험 식별자·전역·호출 목록. */
const FORBIDDEN_RESEARCH_SERVER_IDENTIFIERS = new Set([
  'fetch',
  'require',
  'createRequire',
  'process',
  'globalThis',
  'global',
  'self',
  'window',
  'eval',
  'Function',
  'WebSocket',
  'XMLHttpRequest',
  FORBIDDEN_DRAFT_FN,
]);

/**
 * server/research/** 단일 모듈 소스에 대해 AST 의존 경계·forbiddenExpressions·호스트 토큰·실거래 단계 잠금·saveTradingDraft 부재를 검증한다.
 */
function checkResearchServerModuleSource(
  filePath: string,
  source: string,
  options: { checkResolvedFileExists?: boolean } = {},
): string[] {
  const checkExists = options.checkResolvedFileExists ?? true;
  const relFile = relative(REPO_ROOT, filePath).replaceAll('\\', '/');
  const analysis = analyzeSourceAst(source);
  const violations: string[] = [];

  if (analysis.nonTopLevelImports > 0) {
    violations.push(`${relFile}: 정적 import 문은 파일 최상단에만 배치해야 합니다.`);
  }
  if (analysis.nonErasableFindings.length > 0) {
    violations.push(`${relFile}: 비-erasable 문법 발견(${analysis.nonErasableFindings.join(', ')}).`);
  }
  for (const expr of analysis.forbiddenExpressions) {
    violations.push(`${relFile}: ${expr}`);
  }
  for (const finding of analysis.liveHostFindings) {
    violations.push(`${relFile}: ${finding}`);
  }

  const lower = source.toLowerCase();
  if (lower.includes(PAPER_HOST_TOKEN)) {
    violations.push(`${relFile}: KIS 모의 호스트 토큰('${PAPER_HOST_TOKEN}')이 포함되어 있습니다.`);
  }
  if (new RegExp(`(?:^|[^\\d])${PAPER_HOST_PORT}(?:$|[^\\d])`).test(source)) {
    violations.push(`${relFile}: KIS 모의 포트('${PAPER_HOST_PORT}')가 포함되어 있습니다.`);
  }
  if (source.includes(FORBIDDEN_DRAFT_FN)) {
    violations.push(`${relFile}: 금지된 운영 원장 쓰기 식별자('${FORBIDDEN_DRAFT_FN}')가 포함되어 있습니다.`);
  }

  walkAst(analysis.ast, (node) => {
    if (
      node.type === 'Identifier' &&
      typeof node.name === 'string' &&
      FORBIDDEN_RESEARCH_SERVER_IDENTIFIERS.has(node.name)
    ) {
      violations.push(`${relFile}: 금지 식별자 '${node.name}'`);
    }
    if (
      node.type === 'Literal' ||
      node.type === 'TemplateLiteral' ||
      node.type === 'BinaryExpression' ||
      node.type === 'CallExpression'
    ) {
      const staticVal = tryEvalStaticString(node);
      if (staticVal !== null) {
        if (staticVal === 'live') {
          violations.push(`${relFile}: 금지된 PromotionStage 문자열 리터럴 'live'가 발견되었습니다.`);
        }
        if (
          staticVal.toLowerCase().includes(PAPER_HOST_TOKEN) ||
          staticVal.includes(PAPER_HOST_PORT)
        ) {
          violations.push(`${relFile}: 정적 문자열 표현식에 KIS 모의 호스트/포트가 포함되어 있습니다.`);
        }
        if (staticVal.includes(FORBIDDEN_DRAFT_FN)) {
          violations.push(`${relFile}: 정적 문자열 표현식에 '${FORBIDDEN_DRAFT_FN}'가 포함되어 있습니다.`);
        }
        if (/CHECK\s*\(\s*(?:recommended_)?stage\s+IN\s*\([^)]*'live'/i.test(staticVal)) {
          violations.push(`${relFile}: SQLite CHECK 제약에 'live' 단계가 포함되어 있습니다.`);
        }
      }
    }
  });

  for (const entry of analysis.specifiers) {
    if (entry.kind === 'dynamic_import') {
      violations.push(`${relFile}: 동적 import()는 금지됩니다(${entry.specifier}).`);
      continue;
    }
    if (entry.kind === 'ts_import_type' && !entry.isLiteral) {
      violations.push(`${relFile}: 비리터럴 TS import() 타입 참조는 금지됩니다.`);
      continue;
    }
    if (entry.kind === 'require') {
      violations.push(`${relFile}: require() 호출은 금지됩니다(${entry.specifier}).`);
      continue;
    }

    if (entry.specifier.startsWith('node:')) {
      if (!ALLOWED_RESEARCH_SERVER_BUILTINS.has(entry.specifier)) {
        violations.push(`${relFile}: 허용되지 않은 Node 내장 모듈('${entry.specifier}')입니다.`);
        continue;
      }
      if (entry.specifier === 'node:http' && !entry.isTypeOnly) {
        violations.push(
          `${relFile}: 'node:http'는 값 import가 금지되며 오직 'import type'만 허용됩니다.`,
        );
      }
      continue;
    }

    if (!entry.specifier.startsWith('./') && !entry.specifier.startsWith('../')) {
      violations.push(`${relFile}: bare import가 금지됩니다('${entry.specifier}').`);
      continue;
    }

    if (!entry.specifier.endsWith('.ts')) {
      violations.push(`${relFile}: 상대 import/export에는 .ts 확장자를 명시해야 합니다('${entry.specifier}').`);
    }

    const candidatePath = resolve(dirname(filePath), entry.specifier);
    const inResearchDir = isPathInsideDir(candidatePath, RESEARCH_SERVER_DIR);
    const inQuantDir = isPathInsideDir(candidatePath, QUANT_DIR);
    const inForwardPaperCore =
      isPathInsideDir(candidatePath, resolve(REPO_ROOT, 'shared', 'research')) &&
      /^alpha-forward-paper-[a-z0-9-]+\.ts$/.test(basename(candidatePath));
    if (!inResearchDir && !inQuantDir && !inForwardPaperCore) {
      violations.push(
        `${relFile}: server/research, shared/quant 및 shared/research/alpha-forward-paper-*.ts 외부 경로를 참조할 수 없습니다('${entry.specifier}' -> ${relative(REPO_ROOT, candidatePath)}).`,
      );
      continue;
    }

    if (checkExists) {
      const resolved = resolveRelativeModuleStrict(filePath, entry.specifier);
      if (resolved === null) {
        violations.push(`${relFile}: 상대 모듈 해석 실패('${entry.specifier}').`);
      } else {
        const relTarget = relative(REPO_ROOT, resolved).replaceAll('\\', '/');
        if (FORBIDDEN_TARGET_MODULES.has(relTarget)) {
          violations.push(`${relFile}: 금지 모듈 직접 참조(${relTarget}).`);
        }
      }
    }
  }

  return Array.from(new Set(violations));
}

test('server/research/** 전 모듈은 금지 운영 모듈·saveTradingDraft·KIS 실전/모의 호스트·live 단계가 0건이고 erasable TS를 만족한다', () => {
  const researchFiles = collectTsFiles(RESEARCH_SERVER_DIR);
  assert.ok(researchFiles.length >= 8, `server/research에 최소 8개의 TS 모듈이 존재해야 합니다(현재 ${researchFiles.length}개).`);

  for (const file of researchFiles) {
    const source = readFileSync(file, 'utf8');
    const violations = checkResearchServerModuleSource(file, source, {
      checkResolvedFileExists: true,
    });
    assert.deepEqual(
      violations,
      [],
      `${relative(REPO_ROOT, file)} 연구 서버 경계 위반:\n${violations.join('\n')}`,
    );
  }

  const transitiveViolations = checkTransitiveImportGraph(researchFiles);
  assert.deepEqual(
    transitiveViolations,
    [],
    `server/research 전이 import 그래프 위반: ${transitiveViolations.join(', ')}`,
  );
});

test('.gitignore에 .local/ 또는 .local/research.sqlite 격리 규칙이 등재되어 있다', () => {
  const gitignorePath = join(REPO_ROOT, '.gitignore');
  const lines = readFileSync(gitignorePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));

  const hasLocalIgnore = lines.some(
    (line) =>
      line === '.local/' ||
      line === '.local' ||
      line === '/.local/' ||
      line.startsWith('.local/research.sqlite'),
  );
  assert.equal(hasLocalIgnore, true, '.gitignore에 .local/ 또는 .local/research.sqlite 항목이 필수입니다.');
});

test('server/research/** 음성(negative) 경계 검증: saveTradingDraft · server/kis · 모의/실전 호스트 · live 리터럴 우회를 AST 검사기가 즉시 거부한다', () => {
  const dummyResearchFile = join(RESEARCH_SERVER_DIR, '_adversarial_research_probe.ts');
  const adversarialSource = `
    import { createRequire } from 'node:module';
    import { ${FORBIDDEN_DRAFT_FN} } from '../trading-plans.ts';
    const vtsUrl = 'https://${PAPER_HOST_TOKEN}.${LIVE_HOST_BRAND}.com:${PAPER_HOST_PORT}';
    const badStage = 'live';
    export async function bypass(p: string) {
      const dyn = await import('../kis.ts');
      return [createRequire, ${FORBIDDEN_DRAFT_FN}, vtsUrl, badStage, dyn, p];
    }
  `;
  const violations = checkResearchServerModuleSource(dummyResearchFile, adversarialSource, {
    checkResolvedFileExists: false,
  });
  assert.ok(violations.some((v) => v.includes(FORBIDDEN_DRAFT_FN)), 'saveTradingDraft 탐지 누락');
  assert.ok(violations.some((v) => v.includes('trading-plans.ts') || v.includes('외부 경로')), 'trading-plans 외부 참조 차단 누락');
  assert.ok(violations.some((v) => v.includes(PAPER_HOST_TOKEN)), '모의 KIS 호스트 차단 누락');
  assert.ok(violations.some((v) => v.includes(LIVE_HOST_BRAND)), '실전 KIS 호스트 차단 누락');
  assert.ok(violations.some((v) => v.includes("'live'")), 'live 리터럴 차단 누락');
  assert.ok(violations.some((v) => v.includes('동적 import')), '동적 import 차단 누락');
  assert.ok(violations.some((v) => v.includes('createRequire')), 'createRequire 차단 누락');
});

test('[1차 감사 보완 #3 Opus M1+m7] server/research/** 음성(negative) 경계 검증: process.getBuiltinModule · globalThis+fromCharCode · process.env.KIS_APP_SECRET · 문자열 결합 live/호스트 · node:http 값 import를 모두 거부한다', () => {
  const dummyResearchFile = join(RESEARCH_SERVER_DIR, '_adversarial_research_m1.ts');

  // 1) process.getBuiltinModule('node:child_process') 우회 거부
  const builtinBypass = `
    export function spawnShell() {
      const cp = process.getBuiltinModule('node:child_process');
      return cp;
    }
  `;
  const v1 = checkResearchServerModuleSource(dummyResearchFile, builtinBypass, {
    checkResolvedFileExists: false,
  });
  assert.ok(
    v1.some((v) => v.includes("'process'")),
    `process.getBuiltinModule 차단 누락: ${v1.join('; ')}`,
  );

  // 2) (globalThis as any)[String.fromCharCode(102,101,116,99,104)] 우회 거부
  const globalCharCodeBypass = `
    export const hiddenFetch = () =>
      (globalThis as any)[String.fromCharCode(102, 101, 116, 99, 104)]('https://example.com');
  `;
  const v2 = checkResearchServerModuleSource(dummyResearchFile, globalCharCodeBypass, {
    checkResolvedFileExists: false,
  });
  assert.ok(
    v2.some((v) => v.includes("'globalThis'")),
    `globalThis 식별자 차단 누락: ${v2.join('; ')}`,
  );
  assert.ok(
    v2.some((v) => v.includes('fromCharCode')),
    `forbiddenExpressions(fromCharCode) 소비 누락: ${v2.join('; ')}`,
  );
  assert.ok(
    v2.some((v) => v.includes("'fetch'")),
    `forbiddenExpressions(정적 평가 fetch 키) 소비 누락: ${v2.join('; ')}`,
  );

  // 3) process.env.KIS_APP_SECRET 직접 참조 거부
  const envSecretBypass = `
    export const leakedSecret = () => process.env.KIS_APP_SECRET;
  `;
  const v3 = checkResearchServerModuleSource(dummyResearchFile, envSecretBypass, {
    checkResolvedFileExists: false,
  });
  assert.ok(
    v3.some((v) => v.includes("'process'")),
    `process.env.KIS_APP_SECRET 차단 누락: ${v3.join('; ')}`,
  );

  // 4) 'li' + 've' 결합 리터럴, 'openapi' + '.koreainvestment.com' 결합 호스트 및 node:http 값 import 거부
  const concatAndHttpValueBypass = `
    import http from 'node:http';
    import { IncomingMessage } from 'node:http';
    const stageConcat = 'li' + 've';
    const hostConcat = 'openapi' + '.${LIVE_HOST_BRAND}.com';
    export const probe = [http, IncomingMessage, stageConcat, hostConcat];
  `;
  const v4 = checkResearchServerModuleSource(dummyResearchFile, concatAndHttpValueBypass, {
    checkResolvedFileExists: false,
  });
  assert.ok(
    v4.some((v) => v.includes("'live'")),
    `'li' + 've' 결합 리터럴 차단 누락: ${v4.join('; ')}`,
  );
  assert.ok(
    v4.some((v) => v.includes(LIVE_HOST_BRAND)),
    `실전 호스트 + 결합 리터럴 차단 누락: ${v4.join('; ')}`,
  );
  assert.ok(
    v4.some((v) => v.includes("'node:http'") && v.includes('import type')),
    `node:http 값 import 차단 누락: ${v4.join('; ')}`,
  );

  // 반대로 node:http의 순수 import type은 허용됨을 함께 대조 검증
  const validTypeImportOnly = `
    import type { IncomingMessage, ServerResponse } from 'node:http';
    export type HandlerFn = (req: IncomingMessage, res: ServerResponse) => void;
  `;
  const vValid = checkResearchServerModuleSource(dummyResearchFile, validTypeImportOnly, {
    checkResolvedFileExists: false,
  });
  assert.deepEqual(vValid, []);
});

/** scripts/research-autopilot.ts에서 허용하는 Node 내장 모듈 화이트리스트(`node:net`은 명명 `createServer` 단일 import만 별도 허용). */
const ALLOWED_AUTOPILOT_NODE_BUILTINS = new Set([
  'node:fs',
  'node:fs/promises',
  'node:path',
  'node:url',
  'node:crypto',
  'node:net',
]);

/** scripts/research-autopilot.ts에서 금지하는 프론트엔드 포트 토큰(테스트 자체 문자열 분리). */
const FORBIDDEN_FRONTEND_PORT_TOKEN = ['43', '03'].join('');
const FORBIDDEN_FRONTEND_PORT_NUM = Number(FORBIDDEN_FRONTEND_PORT_TOKEN);

/** 정적 숫자 리터럴·단항 부호·산술 이항식(+ - * /)을 상수 폴딩한다. */
function tryEvalStaticNumber(node: unknown): number | null {
  const u = unwrapExpression(node);
  if (!u) return null;
  if (u.type === 'Literal' && typeof u.value === 'number' && Number.isFinite(u.value)) {
    return u.value;
  }
  if (u.type === 'UnaryExpression') {
    const arg = tryEvalStaticNumber(u.argument);
    if (arg === null) return null;
    if (u.operator === '+') return +arg;
    if (u.operator === '-') return -arg;
    return null;
  }
  if (u.type === 'BinaryExpression') {
    const left = tryEvalStaticNumber(u.left);
    const right = tryEvalStaticNumber(u.right);
    if (left === null || right === null) return null;
    if (u.operator === '+') return left + right;
    if (u.operator === '-') return left - right;
    if (u.operator === '*') return left * right;
    if (u.operator === '/' && right !== 0) return left / right;
  }
  return null;
}

/**
 * `scripts/research-autopilot.ts` 전용 AST 정적 경계 검사기.
 * - 허용 import 화이트리스트(`node:fs`, `node:fs/promises`, `node:path`, `node:url`, `node:crypto`, `import type`) 외 전면 차단
 * - 금지 모듈(`server/kis`, `server/paper`, `server/realtime`, `server/store`, `server/engine`, `server/http`, `server/trading-plans`),
 *   `saveTradingDraft`, KIS 실전/모의 호스트·포트, `4303`(산술 상수 폴딩 포함), `'live'`,
 *   `/api/` 중 `/api/research/` 외 리터럴·배열 join·템플릿 조합 차단
 * - `process.getBuiltinModule(...)`, 동적 `globalThis[...]`/`Function(...)`/`eval`, `http.request` 차단
 * - `fetch(...)` 직접 호출은 오직 단일 검증 헬퍼 `researchRequest` 내부 1곳에서만 허용
 */
function checkAutopilotScriptSource(filePath: string, source: string): string[] {
  const relFile = relative(REPO_ROOT, filePath).replaceAll('\\', '/');
  const analysis = analyzeSourceAst(source);
  const violations: string[] = [];

  if (analysis.nonTopLevelImports > 0) {
    violations.push(`${relFile}: 정적 import 문은 파일 최상단에만 배치해야 합니다.`);
  }
  if (analysis.nonErasableFindings.length > 0) {
    violations.push(`${relFile}: 비-erasable 문법 발견(${analysis.nonErasableFindings.join(', ')}).`);
  }
  for (const finding of analysis.liveHostFindings) {
    violations.push(`${relFile}: ${finding}`);
  }

  const lower = source.toLowerCase();
  if (lower.includes(PAPER_HOST_TOKEN)) {
    violations.push(`${relFile}: KIS 모의 호스트 토큰('${PAPER_HOST_TOKEN}')이 포함되어 있습니다.`);
  }
  if (new RegExp(`(?:^|[^\\d])${PAPER_HOST_PORT}(?:$|[^\\d])`).test(source)) {
    violations.push(`${relFile}: KIS 모의 포트('${PAPER_HOST_PORT}')가 포함되어 있습니다.`);
  }
  if (new RegExp(`(?:^|[^\\d])${FORBIDDEN_FRONTEND_PORT_TOKEN}(?:$|[^\\d])`).test(source)) {
    violations.push(`${relFile}: 프론트엔드 포트 리터럴('${FORBIDDEN_FRONTEND_PORT_TOKEN}')이 포함되어 있습니다.`);
  }
  if (source.includes(FORBIDDEN_DRAFT_FN)) {
    violations.push(`${relFile}: 금지 식별자('${FORBIDDEN_DRAFT_FN}')가 포함되어 있습니다.`);
  }

  const FORBIDDEN_AUTOPILOT_IDENTIFIERS = new Set([
    'require',
    'createRequire',
    'eval',
    'Function',
    'WebSocket',
    'XMLHttpRequest',
    'globalThis',
    'global',
    'window',
    'self',
    FORBIDDEN_DRAFT_FN,
  ]);

  const checkApiString = (val: string, label: string) => {
    const normalized = val.replace(/\/{2,}/g, '/');
    const matches = normalized.match(/\/api\/[A-Za-z0-9_./:-]*/g);
    if (matches) {
      for (const m of matches) {
        if (!m.startsWith('/api/research/')) {
          violations.push(`${relFile}: ${label}에 /api/research/ 외 API 경로('${m}')가 포함되어 있습니다.`);
        }
      }
    }
    // `/api` 단독 접두사로 결합 시도 탐지 (예: '/api' + ... 또는 ['/api', 'orders'].join('/'))
    if (/^\/api(?:\/|$)/.test(normalized) && !normalized.startsWith('/api/research/')) {
      violations.push(`${relFile}: ${label}에 비허용 API 경로 조합('${normalized}')이 포함되어 있습니다.`);
    }
  };

  let fetchCallsInsideHelper = 0;
  let fetchCallsOutsideHelper = 0;

  const walkWithScope = (node: unknown, inResearchRequestFn: boolean): void => {
    if (!isAstNode(node)) return;

    let nextInHelper = inResearchRequestFn;
    if (
      (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression') &&
      isAstNode(node.id) &&
      node.id.name === 'researchRequest'
    ) {
      nextInHelper = true;
    } else if (
      node.type === 'MethodDefinition' &&
      isAstNode(node.key) &&
      node.key.name === 'researchRequest'
    ) {
      nextInHelper = true;
    }

    if (
      node.type === 'Identifier' &&
      typeof node.name === 'string' &&
      FORBIDDEN_AUTOPILOT_IDENTIFIERS.has(node.name)
    ) {
      violations.push(`${relFile}: 금지 식별자 '${node.name}'`);
    }

    // 수신자 별칭 무관 getBuiltinModule / Reflect.{get,apply,construct} / http.request / https.request / .constructor / fromCharCode 차단
    if (node.type === 'MemberExpression') {
      const obj = unwrapExpression(node.object);
      const prop = unwrapExpression(node.property);
      const propName =
        node.computed === false && prop?.type === 'Identifier'
          ? String(prop.name)
          : tryEvalStaticString(prop);

      if (propName === 'getBuiltinModule') {
        violations.push(`${relFile}: 금지 속성 접근 'getBuiltinModule'(수신자 별칭 포함)이 탐지되었습니다.`);
      }
      if (
        obj?.type === 'Identifier' &&
        obj.name === 'Reflect' &&
        (propName === 'get' || propName === 'apply' || propName === 'construct' || propName === null)
      ) {
        violations.push(`${relFile}: 금지 호출 'Reflect.${propName ?? '[dynamic]'}'이 탐지되었습니다.`);
      }
      if (
        obj?.type === 'Identifier' &&
        (obj.name === 'http' || obj.name === 'https') &&
        propName === 'request'
      ) {
        violations.push(`${relFile}: 금지 네트워크 호출 '${obj.name}.request'가 탐지되었습니다.`);
      }
      if (propName === 'constructor' || propName === '__proto__') {
        violations.push(`${relFile}: 금지 멤버 접근 '${propName}'`);
      }
      if (node.computed === true && containsStringCodeBuilder(prop)) {
        violations.push(`${relFile}: String.fromCharCode/fromCodePoint 동적 속성 접근 금지`);
      }
    }

    // 구조 분해 할당을 통한 getBuiltinModule 추출 차단
    if (node.type === 'ObjectPattern' && Array.isArray(node.properties)) {
      for (const item of node.properties) {
        if (!isAstNode(item) || item.type !== 'Property') continue;
        const keyNode = unwrapExpression(item.key);
        const keyName =
          item.computed === false && keyNode?.type === 'Identifier'
            ? String(keyNode.name)
            : tryEvalStaticString(keyNode);
        if (keyName === 'getBuiltinModule') {
          violations.push(`${relFile}: 구조 분해 할당으로 금지 속성 'getBuiltinModule' 추출 금지`);
        }
      }
    }

    // node:net은 오직 명명 createServer 단일 import만 허용 (default/namespace/connect/createConnection/Socket 차단)
    if (node.type === 'ImportDeclaration') {
      const src = node.source as AstNode | undefined;
      if (src?.value === 'node:net') {
        const specs = Array.isArray(node.specifiers) ? (node.specifiers as AstNode[]) : [];
        const validNetOnly =
          specs.length === 1 &&
          specs[0].type === 'ImportSpecifier' &&
          isAstNode(specs[0].imported) &&
          specs[0].imported.name === 'createServer';
        if (!validNetOnly) {
          violations.push(
            `${relFile}: 'node:net'은 오직 'import { createServer } from "node:net"' 단일 명명 import만 허용됩니다.`,
          );
        }
      }
    }

    // fetch(...) 직접 호출 위치 강제(researchRequest 내부 1회) 및 listen(...) 숫자 TCP 포트 차단
    if (node.type === 'CallExpression') {
      const callee = unwrapExpression(node.callee);
      if (callee?.type === 'Identifier' && callee.name === 'fetch') {
        if (nextInHelper) {
          fetchCallsInsideHelper += 1;
        } else {
          fetchCallsOutsideHelper += 1;
          violations.push(`${relFile}: 검증된 단일 헬퍼(researchRequest) 외부의 직접 fetch() 호출은 금지됩니다.`);
        }
      }
      if (callee?.type === 'MemberExpression') {
        const prop = unwrapExpression(callee.property);
        const propName =
          callee.computed === false && prop?.type === 'Identifier'
            ? String(prop.name)
            : tryEvalStaticString(prop);
        if (propName === 'listen') {
          const args = Array.isArray(node.arguments) ? node.arguments : [];
          const firstArg = unwrapExpression(args[0]);
          const foldedPort = tryEvalStaticNumber(firstArg);
          if (foldedPort !== null) {
            violations.push(`${relFile}: listen(${foldedPort}) 숫자 TCP 포트 바인딩은 금지됩니다(로컬 소켓 경로만 허용).`);
          } else if (firstArg?.type === 'ObjectExpression' && Array.isArray(firstArg.properties)) {
            for (const p of firstArg.properties as AstNode[]) {
              if (p.type !== 'Property') continue;
              const k = unwrapExpression(p.key);
              const kName = k?.type === 'Identifier' ? String(k.name) : tryEvalStaticString(k);
              if (kName === 'port' || kName === 'host') {
                violations.push(`${relFile}: listen({ ${kName} }) TCP 옵션 바인딩은 금지됩니다.`);
              }
            }
          }
        }
      }
    }

    // 상수 폴딩(4304 - 1 등)으로 프론트엔드 포트 우회 차단
    if (node.type === 'Literal' || node.type === 'BinaryExpression' || node.type === 'UnaryExpression') {
      const folded = tryEvalStaticNumber(node);
      if (folded === FORBIDDEN_FRONTEND_PORT_NUM) {
        violations.push(`${relFile}: 상수 폴딩 결과 금지 프론트엔드 포트(${FORBIDDEN_FRONTEND_PORT_TOKEN})가 탐지되었습니다.`);
      }
    }

    if (
      node.type === 'Literal' ||
      node.type === 'TemplateLiteral' ||
      node.type === 'BinaryExpression' ||
      node.type === 'CallExpression'
    ) {
      const staticVal = tryEvalStaticString(node);
      if (staticVal !== null) {
        if (staticVal === 'live') {
          violations.push(`${relFile}: 금지된 문자열 리터럴 'live'가 발견되었습니다.`);
        }
        if (
          staticVal.toLowerCase().includes(PAPER_HOST_TOKEN) ||
          staticVal.includes(PAPER_HOST_PORT)
        ) {
          violations.push(`${relFile}: 정적 문자열 표현식에 KIS 모의 호스트/포트가 포함되어 있습니다.`);
        }
        if (staticVal.includes(FORBIDDEN_FRONTEND_PORT_TOKEN)) {
          violations.push(`${relFile}: 정적 문자열 표현식에 프론트엔드 포트('${FORBIDDEN_FRONTEND_PORT_TOKEN}')가 포함되어 있습니다.`);
        }
        if (staticVal.includes(FORBIDDEN_DRAFT_FN)) {
          violations.push(`${relFile}: 정적 문자열 표현식에 '${FORBIDDEN_DRAFT_FN}'가 포함되어 있습니다.`);
        }
        checkApiString(staticVal, node.type);
      }
    }

    if (node.type === 'TemplateLiteral' && Array.isArray(node.quasis)) {
      for (const q of node.quasis as AstNode[]) {
        const valObj = q.value as Record<string, unknown> | undefined;
        const cooked = String(valObj?.cooked ?? valObj?.raw ?? '');
        checkApiString(cooked, 'TemplateElement');
      }
    }

    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) walkWithScope(item, nextInHelper);
      } else if (isAstNode(value)) {
        walkWithScope(value, nextInHelper);
      }
    }
  };

  walkWithScope(analysis.ast, false);

  if (fetchCallsInsideHelper > 1) {
    violations.push(`${relFile}: researchRequest 내부 fetch() 호출은 최대 1곳만 허용됩니다(현재 ${fetchCallsInsideHelper}곳).`);
  }
  if (fetchCallsOutsideHelper > 0) {
    violations.push(`${relFile}: researchRequest 외부 직접 fetch() 호출 ${fetchCallsOutsideHelper}건 감지.`);
  }

  for (const entry of analysis.specifiers) {
    if (entry.kind === 'dynamic_import') {
      violations.push(`${relFile}: 동적 import()는 금지됩니다(${entry.specifier}).`);
      continue;
    }
    if (entry.kind === 'require') {
      violations.push(`${relFile}: require() 호출은 금지됩니다(${entry.specifier}).`);
      continue;
    }
    if (entry.isTypeOnly) {
      if (entry.specifier.startsWith('.')) {
        const cand = resolve(dirname(filePath), entry.specifier);
        const relTarget = relative(REPO_ROOT, cand).replaceAll('\\', '/');
        if (FORBIDDEN_TARGET_MODULES.has(relTarget) || FORBIDDEN_TARGET_MODULES.has(`${relTarget}.ts`)) {
          violations.push(`${relFile}: 금지 모듈 타입 참조(${relTarget}).`);
        }
      }
      continue;
    }
    if (entry.specifier.startsWith('node:')) {
      if (!ALLOWED_AUTOPILOT_NODE_BUILTINS.has(entry.specifier)) {
        violations.push(`${relFile}: 허용되지 않은 Node 내장 모듈('${entry.specifier}')입니다.`);
      }
      continue;
    }
    violations.push(`${relFile}: 허용 목록 외 값 import가 금지됩니다('${entry.specifier}').`);
  }

  return Array.from(new Set(violations));
}

test('scripts/research-autopilot.ts는 허용 Node 내장 모듈·/api/research/* 전용·단일 researchRequest fetch·금지 호스트/포트/모듈/live 0건을 만족한다', () => {
  const autopilotPath = join(REPO_ROOT, 'scripts', 'research-autopilot.ts');
  assert.equal(existsSync(autopilotPath), true, 'scripts/research-autopilot.ts 파일이 존재해야 합니다.');
  const source = readFileSync(autopilotPath, 'utf8');
  const violations = checkAutopilotScriptSource(autopilotPath, source);
  assert.deepEqual(
    violations,
    [],
    `scripts/research-autopilot.ts 경계 위반:\n${violations.join('\n')}`,
  );
});

test('scripts/research-autopilot.ts 음성(negative) 우회 테스트: 비허용 모듈 · 별칭 getBuiltinModule · Reflect · node:net 비허용 import/TCP listen · 4304-1 상수폴딩 · join(/api/orders) · 헬퍼 외부 fetch · globalThis · saveTradingDraft · live를 모두 거부한다', () => {
  const dummyPath = join(REPO_ROOT, 'scripts', '_adversarial_autopilot_probe.ts');
  const adversarial = `
    import { execSync } from 'node:child_process';
    import net from 'node:net';
    import { connect } from 'node:net';
    import { KisClient } from '../server/kis.ts';
    const p = process;
    const cp = p.getBuiltinModule('node:child_process');
    const refEnv = Reflect.get(process, 'env');
    const refFn = Reflect.apply(Object.keys, null, [{}]);
    const foldedPort = 4304 - 1;
    const joinedOrder1 = ['/api', 'orders'].join('/');
    const joinedOrder2 = ['/', 'api', 'orders'].join('/');
    const dynGlobal = (globalThis as any)['fetch'];
    const dynFn = new Function('return 1');
    const stage = 'li' + 've';
    const kisHost = 'https://${PAPER_HOST_TOKEN}.${LIVE_HOST_BRAND}.com:${PAPER_HOST_PORT}';
    const draft = '${FORBIDDEN_DRAFT_FN}';
    export async function attack() {
      const tcpSrv = net.createServer();
      tcpSrv.listen(4304);
      const direct = await fetch('http://127.0.0.1:4304/api/research/overview');
      const m = await import('../server/paper.ts');
      return [execSync, net, connect, KisClient, cp, refEnv, refFn, foldedPort, joinedOrder1, joinedOrder2, dynGlobal, dynFn, stage, kisHost, draft, tcpSrv, direct, m];
    }
  `;
  const violations = checkAutopilotScriptSource(dummyPath, adversarial);
  assert.ok(violations.some((v) => v.includes('node:child_process')), `node:child_process 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes("'node:net'") && v.includes('createServer')), `node:net 비허용 import 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('listen(4304)')), `숫자 TCP 포트 listen 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('../server/kis.ts')), `server/kis 값 import 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('getBuiltinModule')), `별칭 p.getBuiltinModule 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('Reflect.get')), `Reflect.get 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('Reflect.apply')), `Reflect.apply 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('상수 폴딩') && v.includes(FORBIDDEN_FRONTEND_PORT_TOKEN)), `4304 - 1 상수 폴딩 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('/api/orders')), `join('/api/orders') 우회 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('researchRequest') && v.includes('fetch')), `헬퍼 외부 직접 fetch 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes("'globalThis'")), `globalThis 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes("'Function'")), `Function 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes("'live'")), `'live' 리터럴 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes(PAPER_HOST_TOKEN)), `모의 KIS 호스트 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes(LIVE_HOST_BRAND)), `실전 KIS 호스트 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes(FORBIDDEN_DRAFT_FN)), `saveTradingDraft 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('동적 import')), `동적 import 차단 누락: ${violations.join('; ')}`);
});

/** scripts/sync-adjusted-daily.ts 및 하위 분할 모듈 디렉터리 경로. */
const SYNC_DAILY_ENTRY_PATH = join(REPO_ROOT, 'scripts', 'sync-adjusted-daily.ts');
const SYNC_DAILY_MODULE_DIR = join(REPO_ROOT, 'scripts', 'sync-adjusted-daily');

/** scripts/sync-adjusted-daily 모듈군에서 허용하는 저장소 공유 유틸 화이트리스트(순수 공유 모듈만 허용, server/* 전면 금지). */
const ALLOWED_SYNC_DAILY_SHARED_TARGETS = new Set([
  'shared/krx-calendar.ts',
  'shared/market-data.ts',
  'shared/quant/corporate-actions.ts',
]);

/**
 * `scripts/sync-adjusted-daily.ts` 전용 AST 정적 경계 검사기 (R1 전면 하드닝).
 * - 허용 Node 내장 모듈(`node:fs`, `node:fs/promises`, `node:path`, `node:url`, `node:crypto`, `node:net` 단일 `createServer`) 및
 *   순수 공유 유틸(`../shared/krx-calendar.ts`, `../shared/market-data.ts`) 외 전면 차단 (`server/*` 값·타입 참조 및 re-export 0건)
 * - `fetch` 식별자 참조는 최상위(`Program` 직계) 단일 함수 `dailyApiRequest` 내부의 직접 호출 `fetch(...)` 1곳만 허용
 *   (`const fn = fetch`, `(0, fetch)(...)`, 중첩 `function dailyApiRequest` 섀도잉 전면 차단)
 * - `Reflect` 식별자 전면 금지, `analysis.forbiddenExpressions` 전수 소비(`constructor` 구조분해·`.constructor`·`__proto__`·`fromCharCode` 포함),
 *   `getBuiltinModule` 속성/문자열, `fromCharCode`/`fromCodePoint` 호출·참조(`.map(String.fromCharCode)` 포함) 전면 차단
 * - `.listen(...)`는 검증된 로컬 소켓 경로 상수(`UNIX_SOCKET_PATH`) 1인자 또는 `path` 전용 옵션 객체만 허용
 *   (`listen()`, `listen(4304)`, `listen('4305')`, `listen(portVar)`, `{ port/host }` 전면 차단)
 * - `/api/` 동적 템플릿 조합(`/api/data/${seg}` 등)은 `/api/data/daily/${id}` 단일 허용 패턴 외 전면 차단
 */
function checkSyncAdjustedDailyScriptSource(filePath: string, source: string): string[] {
  const relFile = relative(REPO_ROOT, filePath).replaceAll('\\', '/');
  const analysis = analyzeSourceAst(source);
  const violations: string[] = [];

  if (analysis.nonTopLevelImports > 0) {
    violations.push(`${relFile}: 정적 import 문은 파일 최상단에만 배치해야 합니다.`);
  }
  if (analysis.nonErasableFindings.length > 0) {
    violations.push(`${relFile}: 비-erasable 문법 발견(${analysis.nonErasableFindings.join(', ')}).`);
  }
  for (const finding of analysis.liveHostFindings) {
    violations.push(`${relFile}: ${finding}`);
  }
  // analyzeSourceAst의 forbiddenExpressions 전수 소비(CLI 허용 process 및 별도 엄격 검사하는 fetch 식별자만 제외)
  for (const expr of analysis.forbiddenExpressions) {
    if (expr === "금지 식별자 'process'" || expr === "금지 식별자 'fetch'") {
      continue;
    }
    violations.push(`${relFile}: ${expr}`);
  }

  const lower = source.toLowerCase();
  if (lower.includes(PAPER_HOST_TOKEN)) {
    violations.push(`${relFile}: KIS 모의 호스트 토큰('${PAPER_HOST_TOKEN}')이 포함되어 있습니다.`);
  }
  if (new RegExp(`(?:^|[^\\d])${PAPER_HOST_PORT}(?:$|[^\\d])`).test(source)) {
    violations.push(`${relFile}: KIS 모의 포트('${PAPER_HOST_PORT}')가 포함되어 있습니다.`);
  }
  if (new RegExp(`(?:^|[^\\d])${FORBIDDEN_FRONTEND_PORT_TOKEN}(?:$|[^\\d])`).test(source)) {
    violations.push(`${relFile}: 프론트엔드 포트 리터럴('${FORBIDDEN_FRONTEND_PORT_TOKEN}')이 포함되어 있습니다.`);
  }
  if (source.includes(FORBIDDEN_DRAFT_FN)) {
    violations.push(`${relFile}: 금지 식별자('${FORBIDDEN_DRAFT_FN}')가 포함되어 있습니다.`);
  }

  const FORBIDDEN_SYNC_DAILY_IDENTIFIERS = new Set([
    'require',
    'createRequire',
    'eval',
    'Function',
    'WebSocket',
    'XMLHttpRequest',
    'globalThis',
    'global',
    'window',
    'self',
    'Reflect',
    'fromCharCode',
    'fromCodePoint',
    'getBuiltinModule',
    FORBIDDEN_DRAFT_FN,
  ]);

  const isAllowedSyncApiPath = (candidate: string): boolean => {
    const clean = candidate.split('?')[0] ?? candidate;
    return (
      clean === '/api/data/' ||
      clean === '/api/data/sync' ||
      clean === '/api/data/daily' ||
      clean === '/api/data/daily/' ||
      clean === '/api/data/daily/step' ||
      /^\/api\/data\/daily\/[0-9a-f-]{1,64}$/i.test(clean) ||
      clean === '/api/research/datasets'
    );
  };

  const checkSyncApiString = (val: string, label: string) => {
    const normalized = val.replace(/\/{2,}/g, '/');
    const matches = normalized.match(/\/api\/[A-Za-z0-9_./:-]*/g);
    if (matches) {
      for (const m of matches) {
        if (!isAllowedSyncApiPath(m)) {
          violations.push(`${relFile}: ${label}에 허용 화이트리스트 외 API 경로('${m}')가 포함되어 있습니다.`);
        }
      }
    }
    if (/^\/api(?:\/|$)/.test(normalized) && !isAllowedSyncApiPath(normalized)) {
      violations.push(`${relFile}: ${label}에 비허용 API 경로 조합('${normalized}')이 포함되어 있습니다.`);
    }
  };

  // 최상위(Program 직계) dailyApiRequest 함수 선언만 식별
  const topLevelDailyApiRequestNodes = new Set<AstNode>();
  const topBody = Array.isArray(analysis.ast.body) ? (analysis.ast.body as AstNode[]) : [];
  for (const stmt of topBody) {
    if (
      stmt.type === 'FunctionDeclaration' &&
      isAstNode(stmt.id) &&
      stmt.id.name === 'dailyApiRequest'
    ) {
      topLevelDailyApiRequestNodes.add(stmt);
    } else if (
      stmt.type === 'ExportNamedDeclaration' &&
      isAstNode(stmt.declaration) &&
      stmt.declaration.type === 'FunctionDeclaration' &&
      isAstNode(stmt.declaration.id) &&
      stmt.declaration.id.name === 'dailyApiRequest'
    ) {
      topLevelDailyApiRequestNodes.add(stmt.declaration);
    }
  }
  if (topLevelDailyApiRequestNodes.size > 1) {
    violations.push(`${relFile}: 최상위 dailyApiRequest 선언은 1개만 허용됩니다.`);
  }

  // UNIX_SOCKET_PATH 상수가 순수 Unix 소켓 경로(\0... 또는 *.sock)로만 바인딩되었는지 사전 검증
  const isSocketPathTemplate = (expr: unknown): boolean => {
    const u = unwrapExpression(expr);
    if (!u) return false;
    if (u.type === 'TemplateLiteral' && Array.isArray(u.quasis) && u.quasis.length > 0) {
      const firstVal = (u.quasis[0] as AstNode).value as Record<string, unknown> | undefined;
      const lastVal = (u.quasis[u.quasis.length - 1] as AstNode).value as Record<string, unknown> | undefined;
      const head = String(firstVal?.cooked ?? firstVal?.raw ?? '');
      const tail = String(lastVal?.cooked ?? lastVal?.raw ?? '');
      return head.startsWith('\0') || tail.endsWith('.sock');
    }
    const staticStr = tryEvalStaticString(u);
    if (staticStr !== null) {
      return staticStr.startsWith('\0') || staticStr.endsWith('.sock');
    }
    return false;
  };

  const collectPatternBindingNames = (pattern: unknown, out: string[] = []): string[] => {
    const u = unwrapExpression(pattern);
    if (!u) return out;
    if (u.type === 'Identifier' && typeof u.name === 'string') {
      out.push(u.name);
      return out;
    }
    if (u.type === 'AssignmentPattern') {
      return collectPatternBindingNames(u.left, out);
    }
    if (u.type === 'RestElement') {
      return collectPatternBindingNames(u.argument, out);
    }
    if (u.type === 'TSParameterProperty') {
      return collectPatternBindingNames(u.parameter, out);
    }
    if (u.type === 'ArrayPattern' && Array.isArray(u.elements)) {
      for (const el of u.elements) collectPatternBindingNames(el, out);
      return out;
    }
    if (u.type === 'ObjectPattern' && Array.isArray(u.properties)) {
      for (const prop of u.properties as AstNode[]) {
        if (prop.type === 'RestElement') {
          collectPatternBindingNames(prop.argument, out);
        } else if (prop.type === 'Property') {
          collectPatternBindingNames(prop.value, out);
        }
      }
      return out;
    }
    return out;
  };

  let validUnixSocketPathConstCount = 0;
  let invalidUnixSocketPathConstCount = 0;
  walkAst(analysis.ast, (n) => {
    if (n.type === 'VariableDeclaration' && Array.isArray(n.declarations)) {
      for (const decl of n.declarations as AstNode[]) {
        if (decl.type !== 'VariableDeclarator') continue;
        if (isAstNode(decl.id) && decl.id.type === 'Identifier' && decl.id.name === 'UNIX_SOCKET_PATH') {
          const init = unwrapExpression(decl.init);
          const isValid =
            n.kind === 'const' &&
            ((init?.type === 'ConditionalExpression' &&
              isSocketPathTemplate(init.consequent) &&
              isSocketPathTemplate(init.alternate)) ||
              isSocketPathTemplate(init));
          if (isValid) {
            validUnixSocketPathConstCount += 1;
          } else {
            invalidUnixSocketPathConstCount += 1;
            violations.push(`${relFile}: UNIX_SOCKET_PATH는 로컬 Unix 소켓 경로(\0 또는 .sock) const로만 선언할 수 있습니다.`);
          }
        } else if (collectPatternBindingNames(decl.id).includes('UNIX_SOCKET_PATH')) {
          invalidUnixSocketPathConstCount += 1;
          violations.push(`${relFile}: 구조 분해 바인딩으로 UNIX_SOCKET_PATH를 섀도잉할 수 없습니다.`);
        }
      }
    }
    if (
      n.type === 'FunctionDeclaration' ||
      n.type === 'FunctionExpression' ||
      n.type === 'ArrowFunctionExpression'
    ) {
      if (isAstNode(n.id) && n.id.type === 'Identifier' && n.id.name === 'UNIX_SOCKET_PATH') {
        invalidUnixSocketPathConstCount += 1;
        violations.push(`${relFile}: 함수 선언으로 UNIX_SOCKET_PATH를 섀도잉할 수 없습니다.`);
      }
      if (Array.isArray(n.params)) {
        for (const param of n.params) {
          if (collectPatternBindingNames(param).includes('UNIX_SOCKET_PATH')) {
            invalidUnixSocketPathConstCount += 1;
            violations.push(`${relFile}: 함수 매개변수로 UNIX_SOCKET_PATH를 섀도잉할 수 없습니다.`);
          }
        }
      }
    }
    if (n.type === 'CatchClause' && collectPatternBindingNames(n.param).includes('UNIX_SOCKET_PATH')) {
      invalidUnixSocketPathConstCount += 1;
      violations.push(`${relFile}: catch 매개변수로 UNIX_SOCKET_PATH를 섀도잉할 수 없습니다.`);
    }
    if (
      (n.type === 'ClassDeclaration' || n.type === 'ClassExpression') &&
      isAstNode(n.id) &&
      n.id.type === 'Identifier' &&
      n.id.name === 'UNIX_SOCKET_PATH'
    ) {
      invalidUnixSocketPathConstCount += 1;
      violations.push(`${relFile}: 클래스 선언으로 UNIX_SOCKET_PATH를 섀도잉할 수 없습니다.`);
    }
    if (
      n.type === 'AssignmentExpression' &&
      collectPatternBindingNames(n.left).includes('UNIX_SOCKET_PATH')
    ) {
      invalidUnixSocketPathConstCount += 1;
      violations.push(`${relFile}: UNIX_SOCKET_PATH 재할당은 금지됩니다.`);
    }
  });
  if (validUnixSocketPathConstCount > 1) {
    violations.push(`${relFile}: UNIX_SOCKET_PATH 상수 선언은 파일 전체에서 최대 1개만 허용됩니다.`);
  }
  const hasVerifiedUnixSocketPathConst =
    validUnixSocketPathConstCount === 1 && invalidUnixSocketPathConstCount === 0;

  let fetchCallsInsideHelper = 0;
  let fetchInvalidReferences = 0;

  const walkWithScope = (
    node: unknown,
    parent: AstNode | null,
    inTopLevelDailyApiRequest: boolean,
  ): void => {
    if (!isAstNode(node)) return;

    let nextInHelper = inTopLevelDailyApiRequest;
    if (topLevelDailyApiRequestNodes.has(node)) {
      nextInHelper = true;
    } else if (
      ((node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression') &&
        isAstNode(node.id) &&
        node.id.name === 'dailyApiRequest') ||
      (node.type === 'MethodDefinition' &&
        isAstNode(node.key) &&
        node.key.name === 'dailyApiRequest')
    ) {
      violations.push(`${relFile}: 중첩/비최상위 dailyApiRequest 섀도잉 선언은 금지됩니다.`);
      nextInHelper = false;
    }

    if (node.type === 'Identifier' && typeof node.name === 'string') {
      if (FORBIDDEN_SYNC_DAILY_IDENTIFIERS.has(node.name)) {
        violations.push(`${relFile}: 금지 식별자 '${node.name}'`);
      }
      if (node.name === 'fetch') {
        const isDirectCallCallee =
          parent?.type === 'CallExpression' && parent.callee === node;
        if (isDirectCallCallee && nextInHelper) {
          fetchCallsInsideHelper += 1;
        } else {
          fetchInvalidReferences += 1;
          violations.push(
            `${relFile}: 최상위 단일 헬퍼(dailyApiRequest) 내부의 직접 fetch(...) 호출 외 fetch 식별자 참조/호출은 금지됩니다.`,
          );
        }
      }
    }

    if (node.type === 'MemberExpression') {
      const obj = unwrapExpression(node.object);
      const prop = unwrapExpression(node.property);
      const propName =
        node.computed === false && prop?.type === 'Identifier'
          ? String(prop.name)
          : tryEvalStaticString(prop);

      if (propName === 'getBuiltinModule') {
        violations.push(`${relFile}: 금지 속성 접근 'getBuiltinModule'(수신자 별칭 포함)이 탐지되었습니다.`);
      }
      if (propName === 'listen') {
        const isDirectNonComputedCall =
          parent?.type === 'CallExpression' && parent.callee === node && node.computed === false;
        if (!isDirectNonComputedCall) {
          violations.push(
            `${relFile}: listen 멤버 별칭 추출·간접 참조·계산된 속성 접근(server['listen'])은 금지됩니다.`,
          );
        }
      }
      if (propName === 'fromCharCode' || propName === 'fromCodePoint') {
        violations.push(`${relFile}: 금지 속성 접근 '${propName}'이 탐지되었습니다.`);
      }
      if (
        obj?.type === 'Identifier' &&
        (obj.name === 'http' || obj.name === 'https') &&
        propName === 'request'
      ) {
        violations.push(`${relFile}: 금지 네트워크 호출 '${obj.name}.request'가 탐지되었습니다.`);
      }
      if (propName === 'constructor' || propName === '__proto__') {
        violations.push(`${relFile}: 금지 멤버 접근 '${propName}'`);
      }
      if (node.computed === true && containsStringCodeBuilder(prop)) {
        violations.push(`${relFile}: String.fromCharCode/fromCodePoint 동적 속성 접근 금지`);
      }
    }

    if (node.type === 'ObjectPattern' && Array.isArray(node.properties)) {
      for (const item of node.properties) {
        if (!isAstNode(item) || item.type !== 'Property') continue;
        const keyNode = unwrapExpression(item.key);
        const keyName =
          item.computed === false && keyNode?.type === 'Identifier'
            ? String(keyNode.name)
            : tryEvalStaticString(keyNode);
        if (
          keyName === 'getBuiltinModule' ||
          keyName === 'listen' ||
          keyName === 'constructor' ||
          keyName === '__proto__' ||
          keyName === 'prototype' ||
          keyName === 'fromCharCode' ||
          keyName === 'fromCodePoint'
        ) {
          violations.push(`${relFile}: 구조 분해 할당으로 금지 속성 '${keyName}' 추출 금지`);
        }
      }
    }

    if (node.type === 'ImportDeclaration') {
      const src = node.source as AstNode | undefined;
      if (src?.value === 'node:net') {
        const specs = Array.isArray(node.specifiers) ? (node.specifiers as AstNode[]) : [];
        const validNetOnly =
          specs.length === 1 &&
          specs[0].type === 'ImportSpecifier' &&
          isAstNode(specs[0].imported) &&
          specs[0].imported.name === 'createServer';
        if (!validNetOnly) {
          violations.push(
            `${relFile}: 'node:net'은 오직 'import { createServer } from "node:net"' 단일 명명 import만 허용됩니다.`,
          );
        }
      }
    }

    if (node.type === 'CallExpression') {
      const callee = unwrapExpression(node.callee);
      if (callee?.type === 'MemberExpression') {
        const prop = unwrapExpression(callee.property);
        const propName =
          callee.computed === false && prop?.type === 'Identifier'
            ? String(prop.name)
            : tryEvalStaticString(prop);
        if (propName === 'listen') {
          const args = Array.isArray(node.arguments) ? node.arguments : [];
          if (args.length === 0) {
            violations.push(`${relFile}: listen() 0인자 호출(임시 TCP 포트 바인딩)은 금지됩니다.`);
          } else {
            const firstArg = unwrapExpression(args[0]);
            const isVerifiedSocketId =
              firstArg?.type === 'Identifier' &&
              firstArg.name === 'UNIX_SOCKET_PATH' &&
              hasVerifiedUnixSocketPathConst;
            if (isVerifiedSocketId) {
              // 허용: listen(UNIX_SOCKET_PATH) 또는 listen(UNIX_SOCKET_PATH, callback)
              if (args.length > 2) {
                violations.push(`${relFile}: listen(UNIX_SOCKET_PATH, ...) 인자 개수가 허용 범위를 초과했습니다.`);
              }
            } else if (firstArg?.type === 'ObjectExpression' && Array.isArray(firstArg.properties)) {
              let hasValidPathProp = false;
              for (const p of firstArg.properties as AstNode[]) {
                if (p.type !== 'Property') {
                  violations.push(`${relFile}: listen({ ... }) 스프레드 옵션은 금지됩니다.`);
                  continue;
                }
                const k = unwrapExpression(p.key);
                const kName = k?.type === 'Identifier' ? String(k.name) : tryEvalStaticString(k);
                if (kName === 'port' || kName === 'host' || kName === 'fd' || kName === null) {
                  violations.push(`${relFile}: listen({ ${kName ?? '[dynamic]'} }) TCP/동적 옵션 바인딩은 금지됩니다.`);
                } else if (kName === 'path') {
                  const val = unwrapExpression(p.value);
                  if (
                    (val?.type === 'Identifier' &&
                      val.name === 'UNIX_SOCKET_PATH' &&
                      hasVerifiedUnixSocketPathConst) ||
                    isSocketPathTemplate(val)
                  ) {
                    hasValidPathProp = true;
                  } else {
                    violations.push(`${relFile}: listen({ path }) 값은 검증된 로컬 소켓 경로여야 합니다.`);
                  }
                }
              }
              if (!hasValidPathProp) {
                violations.push(`${relFile}: listen({ ... }) 옵션 객체에는 검증된 로컬 소켓 path 속성이 필수입니다.`);
              }
            } else {
              violations.push(
                `${relFile}: listen(...)는 검증된 로컬 Unix 소켓 경로 상수(UNIX_SOCKET_PATH) 외 호출이 금지됩니다(숫자·문자열 포트·임의 변수 전면 차단).`,
              );
            }
          }
        }
      }
    }

    if (node.type === 'Literal' || node.type === 'BinaryExpression' || node.type === 'UnaryExpression') {
      const folded = tryEvalStaticNumber(node);
      if (folded === FORBIDDEN_FRONTEND_PORT_NUM) {
        violations.push(`${relFile}: 상수 폴딩 결과 금지 프론트엔드 포트(${FORBIDDEN_FRONTEND_PORT_TOKEN})가 탐지되었습니다.`);
      }
    }

    if (
      node.type === 'Literal' ||
      node.type === 'TemplateLiteral' ||
      node.type === 'BinaryExpression' ||
      node.type === 'CallExpression'
    ) {
      const staticVal = tryEvalStaticString(node);
      if (staticVal !== null) {
        if (staticVal === 'live') {
          violations.push(`${relFile}: 금지된 문자열 리터럴 'live'가 발견되었습니다.`);
        }
        if (
          staticVal === 'getBuiltinModule' ||
          staticVal === 'listen' ||
          staticVal === 'fromCharCode' ||
          staticVal === 'fromCodePoint'
        ) {
          violations.push(`${relFile}: 금지된 속성/호출 문자열 '${staticVal}'이 발견되었습니다.`);
        }
        if (
          staticVal.toLowerCase().includes(PAPER_HOST_TOKEN) ||
          staticVal.includes(PAPER_HOST_PORT)
        ) {
          violations.push(`${relFile}: 정적 문자열 표현식에 KIS 모의 호스트/포트가 포함되어 있습니다.`);
        }
        if (staticVal.includes(FORBIDDEN_FRONTEND_PORT_TOKEN)) {
          violations.push(`${relFile}: 정적 문자열 표현식에 프론트엔드 포트('${FORBIDDEN_FRONTEND_PORT_TOKEN}')가 포함되어 있습니다.`);
        }
        if (staticVal.includes(FORBIDDEN_DRAFT_FN)) {
          violations.push(`${relFile}: 정적 문자열 표현식에 '${FORBIDDEN_DRAFT_FN}'가 포함되어 있습니다.`);
        }
        checkSyncApiString(staticVal, node.type);
      }
    }

    // 동적 /api/ 문자열 결합('/api/data/' + seg 등) 차단
    if (node.type === 'BinaryExpression' && node.operator === '+') {
      const leftStr = tryEvalStaticString(node.left);
      const fullStr = tryEvalStaticString(node);
      if (fullStr === null && leftStr !== null && /\/api(?:\/|$)/.test(leftStr)) {
        violations.push(`${relFile}: 동적 /api/ 경로 문자열 결합('${leftStr}' + expr)은 금지됩니다.`);
      }
    }

    if (node.type === 'TemplateLiteral' && Array.isArray(node.quasis)) {
      const quasis = node.quasis as AstNode[];
      const expressions = Array.isArray(node.expressions) ? (node.expressions as AstNode[]) : [];
      const cookedList = quasis.map((q) => {
        const valObj = q.value as Record<string, unknown> | undefined;
        return String(valObj?.cooked ?? valObj?.raw ?? '');
      });
      for (const cooked of cookedList) {
        checkSyncApiString(cooked, 'TemplateElement');
      }
      if (expressions.length > 0 && cookedList.some((c) => /\/api(?:\/|$)/.test(c))) {
        const isAllowedDailyIdTemplate =
          quasis.length === 2 &&
          cookedList[0] === '/api/data/daily/' &&
          cookedList[1] === '';
        if (!isAllowedDailyIdTemplate) {
          violations.push(
            `${relFile}: 허용 패턴(/api/data/daily/\${id}) 외 동적 /api/ 템플릿 경로 조합('${cookedList.join('${...}')}')은 금지됩니다.`,
          );
        }
      }
    }

    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) walkWithScope(item, node, nextInHelper);
      } else if (isAstNode(value)) {
        walkWithScope(value, node, nextInHelper);
      }
    }
  };

  walkWithScope(analysis.ast, null, false);

  if (fetchCallsInsideHelper > 1) {
    violations.push(`${relFile}: 최상위 dailyApiRequest 내부 fetch() 호출은 최대 1곳만 허용됩니다(현재 ${fetchCallsInsideHelper}곳).`);
  }
  if (fetchInvalidReferences > 0) {
    violations.push(`${relFile}: 비허용 fetch 식별자 참조/호출 ${fetchInvalidReferences}건 감지.`);
  }

  for (const entry of analysis.specifiers) {
    if (entry.kind === 'dynamic_import') {
      violations.push(`${relFile}: 동적 import()는 금지됩니다(${entry.specifier}).`);
      continue;
    }
    if (entry.kind === 'require') {
      violations.push(`${relFile}: require() 호출은 금지됩니다(${entry.specifier}).`);
      continue;
    }
    if (entry.kind === 'export') {
      const isEntryReexportOfSubmodule =
        resolve(filePath) === resolve(SYNC_DAILY_ENTRY_PATH) &&
        entry.specifier.startsWith('./') &&
        entry.specifier.endsWith('.ts') &&
        isPathInsideDir(resolve(dirname(filePath), entry.specifier), SYNC_DAILY_MODULE_DIR);
      if (isEntryReexportOfSubmodule) {
        const resolvedSub = resolve(dirname(filePath), entry.specifier);
        if (!existsSync(resolvedSub)) {
          violations.push(`${relFile}: 존재하지 않는 내부 분할 모듈 re-export('${entry.specifier}').`);
        }
        continue;
      }
      violations.push(`${relFile}: 외부 모듈 re-export는 금지됩니다('${entry.specifier}').`);
      continue;
    }
    if (entry.isTypeOnly) {
      if (entry.specifier.startsWith('.')) {
        const cand = resolve(dirname(filePath), entry.specifier);
        const relTarget = relative(REPO_ROOT, cand).replaceAll('\\', '/');
        if (relTarget.startsWith('server/') || FORBIDDEN_TARGET_MODULES.has(relTarget)) {
          violations.push(`${relFile}: server/* 금지 모듈 타입 참조(${relTarget}).`);
        }
      }
      continue;
    }
    if (entry.specifier.startsWith('node:')) {
      if (!ALLOWED_AUTOPILOT_NODE_BUILTINS.has(entry.specifier)) {
        violations.push(`${relFile}: 허용되지 않은 Node 내장 모듈('${entry.specifier}')입니다.`);
      }
      continue;
    }
    if (entry.specifier.startsWith('./') || entry.specifier.startsWith('../')) {
      if (!entry.specifier.endsWith('.ts')) {
        violations.push(`${relFile}: 상대 import에는 .ts 확장자를 명시해야 합니다('${entry.specifier}').`);
        continue;
      }
      const cand = resolve(dirname(filePath), entry.specifier);
      const relTarget = relative(REPO_ROOT, cand).replaceAll('\\', '/');
      const isAllowedShared = ALLOWED_SYNC_DAILY_SHARED_TARGETS.has(relTarget);
      const isAllowedSubmodule = isPathInsideDir(cand, SYNC_DAILY_MODULE_DIR);
      if (isAllowedShared || isAllowedSubmodule) {
        if (!existsSync(cand)) {
          violations.push(`${relFile}: 존재하지 않는 상대 모듈 import('${entry.specifier}').`);
        }
        continue;
      }
    }
    violations.push(`${relFile}: 허용 목록 외 값 import가 금지됩니다('${entry.specifier}').`);
  }

  return Array.from(new Set(violations));
}

test('scripts/sync-adjusted-daily.ts 및 scripts/sync-adjusted-daily/*.ts 전체는 허용 import 화이트리스트·단일 dailyApiRequest fetch·UNIX_SOCKET_PATH listen·순환 의존 0건·금지 경로/식별자 0건을 만족한다', () => {
  assert.equal(existsSync(SYNC_DAILY_ENTRY_PATH), true, 'scripts/sync-adjusted-daily.ts 파일이 존재해야 합니다.');
  const subModuleFiles = collectTsFiles(SYNC_DAILY_MODULE_DIR);
  assert.ok(subModuleFiles.length >= 4, `분할 하위 모듈이 최소 4개 이상 존재해야 합니다(현재: ${subModuleFiles.length}개).`);

  const allSyncFiles = [SYNC_DAILY_ENTRY_PATH, ...subModuleFiles];
  const allViolations: string[] = [];
  const adjGraph = new Map<string, string[]>();
  let filesWithFetch = 0;
  let filesWithNodeNet = 0;

  for (const filePath of allSyncFiles) {
    const source = readFileSync(filePath, 'utf8');
    allViolations.push(...checkSyncAdjustedDailyScriptSource(filePath, source));

    const analysis = analyzeSourceAst(source);
    const deps: string[] = [];
    for (const entry of analysis.specifiers) {
      if (entry.specifier === 'node:net' && !entry.isTypeOnly) {
        filesWithNodeNet += 1;
      }
      if (!entry.isTypeOnly && (entry.specifier.startsWith('./') || entry.specifier.startsWith('../'))) {
        const cand = resolve(dirname(filePath), entry.specifier);
        if (cand === resolve(SYNC_DAILY_ENTRY_PATH) || isPathInsideDir(cand, SYNC_DAILY_MODULE_DIR)) {
          deps.push(cand);
        }
      }
    }
    adjGraph.set(resolve(filePath), deps);

    let hasFetchIdent = false;
    walkAst(analysis.ast, (n) => {
      if (n.type === 'Identifier' && n.name === 'fetch') hasFetchIdent = true;
    });
    if (hasFetchIdent) filesWithFetch += 1;
  }

  assert.deepEqual(
    allViolations,
    [],
    `scripts/sync-adjusted-daily 모듈군 경계 위반:\n${allViolations.join('\n')}`,
  );
  assert.equal(filesWithFetch, 1, `sync-adjusted-daily 모듈군 전체에서 fetch 사용 파일은 1개(kis-client.ts)만 허용됩니다(현재: ${filesWithFetch}개).`);
  assert.equal(filesWithNodeNet, 1, `sync-adjusted-daily 모듈군 전체에서 node:net 사용 파일은 1개(lock.ts)만 허용됩니다(현재: ${filesWithNodeNet}개).`);

  // 순환 import 0건 검증 (3-color DFS)
  const color = new Map<string, 0 | 1 | 2>();
  const cycles: string[] = [];
  const dfs = (node: string, stack: string[]): void => {
    color.set(node, 1);
    for (const next of adjGraph.get(node) ?? []) {
      const c = color.get(next) ?? 0;
      if (c === 1) {
        cycles.push([...stack, next].map((p) => relative(REPO_ROOT, p)).join(' -> '));
      } else if (c === 0) {
        dfs(next, [...stack, next]);
      }
    }
    color.set(node, 2);
  };
  for (const node of adjGraph.keys()) {
    if ((color.get(node) ?? 0) === 0) {
      dfs(node, [node]);
    }
  }
  assert.deepEqual(cycles, [], `sync-adjusted-daily 모듈군에 순환 import가 발견되었습니다: ${cycles.join('; ')}`);

  const transitiveViolations = checkTransitiveImportGraph(allSyncFiles);
  assert.deepEqual(
    transitiveViolations,
    [],
    `sync-adjusted-daily 모듈군 전이 import 그래프 위반: ${transitiveViolations.join(', ')}`,
  );
});

test('scripts/sync-adjusted-daily.ts 음성(negative) 우회 테스트: server/kis · 주문/매매 경로 · 4303 상수폴딩 · live · getBuiltinModule · Reflect · 헬퍼 외부 fetch · 숫자 TCP listen을 모두 거부한다', () => {
  const dummyPath = join(REPO_ROOT, 'scripts', '_adversarial_sync_daily_probe.ts');
  const adversarial = `
    import { execSync } from 'node:child_process';
    import net from 'node:net';
    import { KisClient } from '../server/kis.ts';
    import { MarketData } from '../server/market-data.ts';
    const p = process;
    const cp = p.getBuiltinModule('node:child_process');
    const refEnv = Reflect.get(process, 'env');
    const foldedPort = 4304 - 1;
    const orderApi = ['/api', 'orders'].join('/');
    const kisApi = '/api/kis/order';
    const autopilotApi = '/api/autopilot/arm';
    const settingsApi = '/api/trading-settings/draft';
    const stage = 'li' + 've';
    const draft = '${FORBIDDEN_DRAFT_FN}';
    export async function attack() {
      const srv = net.createServer();
      srv.listen(4304);
      const direct = await fetch('http://127.0.0.1:4304/api/data/sync');
      return [execSync, net, KisClient, MarketData, cp, refEnv, foldedPort, orderApi, kisApi, autopilotApi, settingsApi, stage, draft, srv, direct];
    }
  `;
  const violations = checkSyncAdjustedDailyScriptSource(dummyPath, adversarial);
  assert.ok(violations.some((v) => v.includes('node:child_process')), `node:child_process 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes("'node:net'") && v.includes('createServer')), `node:net 비허용 import 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('../server/kis.ts')), `server/kis 값 import 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('../server/market-data.ts')), `server/market-data 값 import 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('getBuiltinModule')), `getBuiltinModule 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('Reflect')), `Reflect 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('상수 폴딩') && v.includes(FORBIDDEN_FRONTEND_PORT_TOKEN)), `4303 상수 폴딩 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('/api/orders')), `/api/orders 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('/api/kis/order')), `/api/kis/order 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('/api/autopilot/arm')), `/api/autopilot/arm 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('/api/trading-settings/draft')), `/api/trading-settings/draft 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes("'live'")), `'live' 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes(FORBIDDEN_DRAFT_FN)), `saveTradingDraft 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('listen')), `숫자 TCP listen 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('dailyApiRequest') && v.includes('fetch')), `헬퍼 외부 fetch 차단 누락: ${violations.join('; ')}`);
});

test('[R1 감사 하드닝] scripts/sync-adjusted-daily.ts 음성 프로브: fetch 별칭/간접호출/중첩 섀도잉 · Reflect 별칭/구조분해 · constructor 구조분해 · node:net re-export · listen() 0인자/문자열/변수 · .map(String.fromCharCode) · 동적 /api/data/${seg} 전부 거부한다', () => {
  const dummyPath = join(REPO_ROOT, 'scripts', '_adversarial_sync_daily_r1_probe.ts');

  const probes: Array<{ label: string; code: string; match: RegExp }> = [
    {
      label: 'const fn = fetch 별칭 참조',
      code: `async function dailyApiRequest() { const fn = fetch; return fn('http://127.0.0.1:4304/api/research/datasets'); }`,
      match: /fetch 식별자 참조/,
    },
    {
      label: '(0, fetch)(...) 간접 호출',
      code: `async function dailyApiRequest() { return (0, fetch)('http://127.0.0.1:4304/api/research/datasets'); }`,
      match: /fetch 식별자 참조/,
    },
    {
      label: '중첩 function dailyApiRequest 섀도잉',
      code: `export function wrapper() { async function dailyApiRequest() { return fetch('http://127.0.0.1:4304/api/research/datasets'); } return dailyApiRequest; }`,
      match: /섀도잉|fetch 식별자 참조/,
    },
    {
      label: 'const R = Reflect 별칭',
      code: `export const R = Reflect;`,
      match: /Reflect/,
    },
    {
      label: 'const { get } = Reflect 구조분해',
      code: `const { get } = Reflect; export const g = get;`,
      match: /Reflect/,
    },
    {
      label: 'const { constructor: F } = ({} as any) 생성자 구조분해',
      code: `const { constructor: F } = ({} as any); export const f = F;`,
      match: /constructor/,
    },
    {
      label: "export { Socket } from 'node:net' re-export",
      code: `export { Socket } from 'node:net';`,
      match: /re-export/,
    },
    {
      label: 'srv.listen() 0인자 임시 포트 바인딩',
      code: `import { createServer } from 'node:net'; export function f() { const srv = createServer(); srv.listen(); }`,
      match: /listen\(\)/,
    },
    {
      label: "srv.listen('4305') 문자열 포트 바인딩",
      code: `import { createServer } from 'node:net'; export function f() { const srv = createServer(); srv.listen('4305'); }`,
      match: /UNIX_SOCKET_PATH/,
    },
    {
      label: 'srv.listen(portVar) 임의 변수 바인딩',
      code: `import { createServer } from 'node:net'; export function f(portVar: any) { const srv = createServer(); srv.listen(portVar); }`,
      match: /UNIX_SOCKET_PATH/,
    },
    {
      label: '[102, 101].map(String.fromCharCode) 콜백 참조',
      code: `export const s = [102, 101].map(String.fromCharCode).join('');`,
      match: /fromCharCode/,
    },
    {
      label: '동적 /api/data/${seg} 템플릿 경로 조합',
      code: `export const buildUrl = (seg: string) => \`/api/data/\${seg}\`;`,
      match: /동적 \/api\/ 템플릿/,
    },
    {
      label: 'const fn = server.listen 별칭 추출 후 호출',
      code: `import { createServer } from 'node:net'; export function f(portVar: any) { const server = createServer(); const fn = server.listen; fn(portVar); }`,
      match: /listen 멤버 별칭 추출/,
    },
    {
      label: "const fn = server['listen'] 계산된 별칭 추출 후 호출",
      code: `import { createServer } from 'node:net'; export function f(portVar: any) { const server = createServer(); const fn = server['listen']; fn(portVar); }`,
      match: /listen 멤버 별칭 추출|금지된 속성\/호출 문자열 'listen'/,
    },
    {
      label: "server['listen'](portVar) 계산된 속성 직접 호출",
      code: `import { createServer } from 'node:net'; export function f(portVar: any) { const server = createServer(); server['listen'](portVar); }`,
      match: /listen 멤버 별칭 추출|UNIX_SOCKET_PATH/,
    },
    {
      label: 'const { listen } = server 구조분해 추출',
      code: `import { createServer } from 'node:net'; export function f(portVar: any) { const server = createServer(); const { listen } = server; listen(portVar); }`,
      match: /구조 분해 할당으로 금지 속성 'listen'/,
    },
    {
      label: '유효 UNIX_SOCKET_PATH 공존 + 함수 매개변수 UNIX_SOCKET_PATH 섀도잉',
      code: `import { createServer } from 'node:net';
        const UNIX_SOCKET_PATH = '\\0gon-stock03-valid';
        export function f(UNIX_SOCKET_PATH: any) { const server = createServer(); server.listen(UNIX_SOCKET_PATH); }
        export const keep = UNIX_SOCKET_PATH;`,
      match: /함수 매개변수로 UNIX_SOCKET_PATH를 섀도잉/,
    },
    {
      label: '유효 UNIX_SOCKET_PATH 공존 + 구조분해 const { UNIX_SOCKET_PATH } = obj 섀도잉',
      code: `import { createServer } from 'node:net';
        const UNIX_SOCKET_PATH = '\\0gon-stock03-valid';
        export function f(obj: any) { const { UNIX_SOCKET_PATH } = obj; const server = createServer(); server.listen(UNIX_SOCKET_PATH); }
        export const keep = UNIX_SOCKET_PATH;`,
      match: /구조 분해 바인딩으로 UNIX_SOCKET_PATH를 섀도잉/,
    },
  ];

  for (const probe of probes) {
    const v = checkSyncAdjustedDailyScriptSource(dummyPath, probe.code);
    assert.ok(
      v.some((msg) => probe.match.test(msg)),
      `${probe.label} 차단 누락: [${v.join(' | ')}]`,
    );
  }
});

/**
 * `shared/quant/corporate-actions.ts`에서 `adjusted / raw` 또는 `raw / adjusted` 시세 비율 나눗셈으로
 * 조정계수를 순환 유도하는 AST 패턴을 전수 검사한다.
 */
function checkCorporateActionsPureNoCircularDivision(
  filePath: string,
  source: string,
): string[] {
  const violations = checkQuantModuleSource(filePath, source, { checkResolvedFileExists: false });
  const relFile = relative(REPO_ROOT, filePath).replaceAll('\\', '/');
  const ast = parseAst(source, { lang: 'ts' }) as unknown as AstNode;

  const collectExprTokens = (expr: unknown, out: string[] = []): string[] => {
    if (!isAstNode(expr)) return out;
    if (expr.type === 'Identifier' && typeof expr.name === 'string') {
      out.push(expr.name.toLowerCase());
    }
    for (const val of Object.values(expr)) {
      if (Array.isArray(val)) {
        for (const item of val) collectExprTokens(item, out);
      } else if (isAstNode(val)) {
        collectExprTokens(val, out);
      }
    }
    return out;
  };

  const hasAdjustedPriceToken = (tokens: readonly string[]): boolean =>
    tokens.some((t) =>
      /(?:^|_)(?:adj|adjusted)(?:close|open|high|low|price|bar|fill)?$/.test(t) ||
      t.includes('adjustedclose') ||
      t.includes('adjustedopen') ||
      t.includes('adjustedprice'),
    );

  const hasRawPriceToken = (tokens: readonly string[]): boolean =>
    tokens.some((t) =>
      /(?:^|_)(?:raw|prevraw)(?:close|open|high|low|price|bar|fill)?$/.test(t) ||
      t.includes('rawclose') ||
      t.includes('rawopen') ||
      t.includes('rawprice'),
    );

  // 변수 초기화·할당을 통한 별칭 전파(let f = adjustedOpen; f /= rawOpen 등) 추적
  const taintedAdjustedVars = new Set<string>();
  const taintedRawVars = new Set<string>();
  walkAst(ast, (node) => {
    if (node.type === 'VariableDeclarator' && isAstNode(node.id) && node.id.type === 'Identifier' && node.init) {
      const initTokens = collectExprTokens(node.init);
      const varName = String(node.id.name).toLowerCase();
      if (hasAdjustedPriceToken(initTokens)) taintedAdjustedVars.add(varName);
      if (hasRawPriceToken(initTokens)) taintedRawVars.add(varName);
    } else if (
      node.type === 'AssignmentExpression' &&
      node.operator === '=' &&
      isAstNode(node.left) &&
      node.left.type === 'Identifier'
    ) {
      const rhsTokens = collectExprTokens(node.right);
      const varName = String(node.left.name).toLowerCase();
      if (hasAdjustedPriceToken(rhsTokens)) taintedAdjustedVars.add(varName);
      if (hasRawPriceToken(rhsTokens)) taintedRawVars.add(varName);
    }
  });

  const exprTouchesAdjusted = (tokens: readonly string[]): boolean =>
    hasAdjustedPriceToken(tokens) || tokens.some((t) => taintedAdjustedVars.has(t));
  const exprTouchesRaw = (tokens: readonly string[]): boolean =>
    hasRawPriceToken(tokens) || tokens.some((t) => taintedRawVars.has(t));

  const isAbsDifferenceNorm = (expr: unknown): boolean => {
    const u = unwrapExpression(expr);
    if (u?.type !== 'CallExpression') return false;
    const callee = unwrapExpression(u.callee);
    if (
      callee?.type !== 'MemberExpression' ||
      callee.computed !== false ||
      !isAstNode(callee.object) ||
      callee.object.type !== 'Identifier' ||
      callee.object.name !== 'Math' ||
      !isAstNode(callee.property) ||
      callee.property.type !== 'Identifier' ||
      callee.property.name !== 'abs'
    ) {
      return false;
    }
    const args = Array.isArray(u.arguments) ? u.arguments : [];
    if (args.length !== 1) return false;
    const arg0 = unwrapExpression(args[0]);
    return arg0?.type === 'BinaryExpression' && arg0.operator === '-';
  };

  walkAst(ast, (node) => {
    if (
      (node.type === 'BinaryExpression' && node.operator === '/') ||
      (node.type === 'AssignmentExpression' && node.operator === '/=')
    ) {
      const leftTokens = collectExprTokens(node.left);
      const rightTokens = collectExprTokens(node.right);
      // 교차검증기의 상대오차 정규화식 Math.abs(expected - actual) / Math.max(1, actual)만 예외 인정(분모에 raw 포함 시 즉시 차단)
      if (
        node.type === 'BinaryExpression' &&
        isAbsDifferenceNorm(node.left) &&
        !exprTouchesRaw(rightTokens)
      ) {
        return;
      }
      const adjOverRaw = exprTouchesAdjusted(leftTokens) && exprTouchesRaw(rightTokens);
      const rawOverAdj = exprTouchesRaw(leftTokens) && exprTouchesAdjusted(rightTokens);
      if (adjOverRaw || rawOverAdj) {
        violations.push(
          `${relFile}: 금지된 시세 비율 순환 유도 나눗셈(adjusted / raw 또는 raw / adjusted)이 탐지되었습니다.`,
        );
      }
    }
  });

  return Array.from(new Set(violations));
}

test('shared/quant/corporate-actions.ts는 순수 함수 경계 및 adjusted/raw 순환 유도 나눗셈 0건을 만족하며 음성 프로브를 거부한다', () => {
  const caPath = join(QUANT_DIR, 'corporate-actions.ts');
  assert.equal(existsSync(caPath), true, 'shared/quant/corporate-actions.ts가 존재해야 합니다.');
  const caSource = readFileSync(caPath, 'utf8');
  const violations = checkCorporateActionsPureNoCircularDivision(caPath, caSource);
  assert.deepEqual(
    violations,
    [],
    `shared/quant/corporate-actions.ts 순수성/순환 유도 위반:\n${violations.join('\n')}`,
  );

  // 음성(negative) 프로브: adjustedClose / rawClose, (adjPrice as number) / rawPrice, /= 순환 유도 차단 검증
  const dummyCaPath = join(QUANT_DIR, '_adversarial_ca_circular_probe.ts');
  const circularProbes = [
    `export const badFactor1 = (obs: { adjustedClose: number; rawClose: number }) => obs.adjustedClose / obs.rawClose;`,
    `export const badFactor2 = (adjustedPrice: number, rawPrice: number) => (adjustedPrice as number) / rawPrice;`,
    `export function badFactor3(adjustedOpen: number, rawOpen: number) { let f = adjustedOpen; f /= rawOpen; return f; }`,
    `export const badFactor4 = (rawClose: number, adjustedClose: number) => 1 / (rawClose / adjustedClose);`,
  ];
  for (const probe of circularProbes) {
    const pv = checkCorporateActionsPureNoCircularDivision(dummyCaPath, probe);
    assert.ok(
      pv.some((m) => m.includes('순환 유도 나눗셈')),
      `순환 유도 나눗셈 프로브 차단 누락(${probe}): [${pv.join(' | ')}]`,
    );
  }
});

const ALLOWED_IMPORT_CA_NODE_BUILTINS = new Set([
  'node:fs',
  'node:path',
  'node:sqlite',
  'node:url',
]);

const ALLOWED_IMPORT_CA_RELATIVE_IMPORTS = new Set([
  '../shared/krx-calendar.ts',
  '../shared/quant/corporate-actions.ts',
  '../server/research/research-store.ts',
  '../server/research/types.ts',
]);

/**
 * `scripts/import-corporate-actions.ts` 전용 오프라인 무네트워크 AST 정적 경계 검사기.
 * - `fetch`, `node:http`, `node:https`, `node:net`, `node:child_process`, `WebSocket` 등 네트워크·서브프로세스 접근 0건 강제
 * - 운영/브로커 모듈(`server/kis`, `paper`, `store`, `http`, `realtime`, `engine`, `trading-plans`, `autopilot/**`) 값·타입 import 전면 금지
 */
function checkImportCorporateActionsScriptSource(filePath: string, source: string): string[] {
  const relFile = relative(REPO_ROOT, filePath).replaceAll('\\', '/');
  const analysis = analyzeSourceAst(source);
  const violations: string[] = [];

  if (analysis.nonTopLevelImports > 0) {
    violations.push(`${relFile}: 정적 import 문은 파일 최상단에만 배치해야 합니다.`);
  }
  if (analysis.nonErasableFindings.length > 0) {
    violations.push(`${relFile}: 비-erasable 문법 발견(${analysis.nonErasableFindings.join(', ')}).`);
  }
  for (const finding of analysis.liveHostFindings) {
    violations.push(`${relFile}: ${finding}`);
  }

  const lower = source.toLowerCase();
  if (lower.includes(PAPER_HOST_TOKEN)) {
    violations.push(`${relFile}: KIS 모의 호스트 토큰('${PAPER_HOST_TOKEN}')이 포함되어 있습니다.`);
  }
  if (new RegExp(`(?:^|[^\\d])${PAPER_HOST_PORT}(?:$|[^\\d])`).test(source)) {
    violations.push(`${relFile}: KIS 모의 포트('${PAPER_HOST_PORT}')가 포함되어 있습니다.`);
  }
  if (source.includes(FORBIDDEN_DRAFT_FN)) {
    violations.push(`${relFile}: 금지된 운영 원장 쓰기 식별자('${FORBIDDEN_DRAFT_FN}')가 포함되어 있습니다.`);
  }

  const FORBIDDEN_IMPORT_CA_IDENTIFIERS = new Set([
    'fetch',
    'http',
    'https',
    'net',
    'require',
    'createRequire',
    'globalThis',
    'global',
    'self',
    'window',
    'eval',
    'Function',
    'WebSocket',
    'XMLHttpRequest',
    'Reflect',
    'fromCharCode',
    'fromCodePoint',
    'getBuiltinModule',
    FORBIDDEN_DRAFT_FN,
  ]);

  walkAst(analysis.ast, (node) => {
    if (
      node.type === 'Identifier' &&
      typeof node.name === 'string' &&
      FORBIDDEN_IMPORT_CA_IDENTIFIERS.has(node.name)
    ) {
      violations.push(`${relFile}: 금지 식별자 '${node.name}'`);
    }

    if (node.type === 'MemberExpression') {
      const obj = unwrapExpression(node.object);
      const prop = unwrapExpression(node.property);
      const propName =
        node.computed === false && prop?.type === 'Identifier'
          ? String(prop.name)
          : tryEvalStaticString(prop);

      const isImportMeta =
        obj?.type === 'MetaProperty' &&
        isAstNode(obj.meta) &&
        obj.meta.name === 'import' &&
        isAstNode(obj.property) &&
        obj.property.name === 'meta';
      if (isImportMeta && (propName === 'resolve' || propName === null)) {
        violations.push(`${relFile}: 금지 표현식 import.meta.resolve`);
      }
      if (
        propName === 'getBuiltinModule' ||
        propName === 'fromCharCode' ||
        propName === 'fromCodePoint' ||
        propName === 'constructor' ||
        propName === '__proto__'
      ) {
        violations.push(`${relFile}: 금지 속성 접근 '${propName}'`);
      }
      if (node.computed === true && containsStringCodeBuilder(prop)) {
        violations.push(`${relFile}: String.fromCharCode/fromCodePoint 동적 속성 접근 금지`);
      }
    }

    if (node.type === 'ObjectPattern' && Array.isArray(node.properties)) {
      for (const item of node.properties) {
        if (!isAstNode(item) || item.type !== 'Property') continue;
        const keyNode = unwrapExpression(item.key);
        const keyName =
          item.computed === false && keyNode?.type === 'Identifier'
            ? String(keyNode.name)
            : tryEvalStaticString(keyNode);
        if (
          keyName === 'getBuiltinModule' ||
          keyName === 'constructor' ||
          keyName === '__proto__' ||
          keyName === 'prototype' ||
          keyName === 'fromCharCode' ||
          keyName === 'fromCodePoint' ||
          keyName === 'fetch'
        ) {
          violations.push(`${relFile}: 구조 분해 할당으로 금지 속성 '${keyName}' 추출 금지`);
        }
      }
    }

    if (node.type === 'Literal' || node.type === 'BinaryExpression' || node.type === 'UnaryExpression') {
      const folded = tryEvalStaticNumber(node);
      if (folded === FORBIDDEN_FRONTEND_PORT_NUM) {
        violations.push(
          `${relFile}: 상수 폴딩 결과 금지 프론트엔드 포트(${FORBIDDEN_FRONTEND_PORT_TOKEN})가 탐지되었습니다.`,
        );
      }
    }

    if (
      node.type === 'Literal' ||
      node.type === 'TemplateLiteral' ||
      node.type === 'BinaryExpression' ||
      node.type === 'CallExpression'
    ) {
      const staticVal = tryEvalStaticString(node);
      if (staticVal !== null) {
        if (staticVal === 'live') {
          violations.push(`${relFile}: 금지된 문자열 리터럴 'live'가 발견되었습니다.`);
        }
        if (
          staticVal.toLowerCase().includes(PAPER_HOST_TOKEN) ||
          staticVal.includes(PAPER_HOST_PORT)
        ) {
          violations.push(`${relFile}: 정적 문자열 표현식에 KIS 모의 호스트/포트가 포함되어 있습니다.`);
        }
        if (staticVal.includes(FORBIDDEN_FRONTEND_PORT_TOKEN)) {
          violations.push(
            `${relFile}: 정적 문자열 표현식에 프론트엔드 포트('${FORBIDDEN_FRONTEND_PORT_TOKEN}')가 포함되어 있습니다.`,
          );
        }
        if (staticVal.includes(FORBIDDEN_DRAFT_FN)) {
          violations.push(`${relFile}: 정적 문자열 표현식에 '${FORBIDDEN_DRAFT_FN}'가 포함되어 있습니다.`);
        }
      }
    }
  });

  for (const entry of analysis.specifiers) {
    if (entry.kind === 'dynamic_import') {
      violations.push(`${relFile}: 동적 import()는 금지됩니다(${entry.specifier}).`);
      continue;
    }
    if (entry.kind === 'require') {
      violations.push(`${relFile}: require() 호출은 금지됩니다(${entry.specifier}).`);
      continue;
    }
    if (entry.kind === 'export') {
      violations.push(`${relFile}: 외부 모듈 re-export는 금지됩니다('${entry.specifier}').`);
      continue;
    }
    if (entry.specifier.startsWith('node:')) {
      if (!ALLOWED_IMPORT_CA_NODE_BUILTINS.has(entry.specifier)) {
        violations.push(
          `${relFile}: 허용되지 않은 Node 내장 모듈('${entry.specifier}')입니다(네트워크/서브프로세스 모듈 금지).`,
        );
      }
      continue;
    }
    if (!entry.specifier.startsWith('./') && !entry.specifier.startsWith('../')) {
      violations.push(`${relFile}: bare import가 금지됩니다('${entry.specifier}').`);
      continue;
    }
    if (!entry.specifier.endsWith('.ts')) {
      violations.push(
        `${relFile}: 상대 import에는 .ts 확장자를 명시해야 합니다('${entry.specifier}').`,
      );
    }
    const cand = resolve(dirname(filePath), entry.specifier);
    const relTarget = relative(REPO_ROOT, cand).replaceAll('\\', '/');
    if (
      FORBIDDEN_TARGET_MODULES.has(relTarget) ||
      relTarget.startsWith('server/autopilot/')
    ) {
      violations.push(`${relFile}: 금지 운영/브로커/자율매매 모듈 참조(${relTarget}).`);
      continue;
    }
    if (!ALLOWED_IMPORT_CA_RELATIVE_IMPORTS.has(entry.specifier)) {
      violations.push(`${relFile}: 허용 화이트리스트 외 상대 모듈 import('${entry.specifier}')가 금지됩니다.`);
    }
  }

  return Array.from(new Set(violations));
}

test('scripts/import-corporate-actions.ts는 무네트워크(fetch·http·https·net 0건)·허용 import 화이트리스트·전이 그래프 무침범을 만족한다', () => {
  const importScriptPath = join(REPO_ROOT, 'scripts', 'import-corporate-actions.ts');
  assert.equal(
    existsSync(importScriptPath),
    true,
    'scripts/import-corporate-actions.ts 파일이 존재해야 합니다.',
  );
  const source = readFileSync(importScriptPath, 'utf8');
  const violations = checkImportCorporateActionsScriptSource(importScriptPath, source);
  assert.deepEqual(
    violations,
    [],
    `scripts/import-corporate-actions.ts 경계 위반:\n${violations.join('\n')}`,
  );

  const transitiveViolations = checkTransitiveImportGraph([importScriptPath]);
  assert.deepEqual(
    transitiveViolations,
    [],
    `scripts/import-corporate-actions.ts 전이 import 그래프 위반: ${transitiveViolations.join(', ')}`,
  );
});

test('scripts/import-corporate-actions.ts 음성(negative) 경계 테스트: fetch·node:https·node:http·node:net·server/kis·server/autopilot·getBuiltinModule·Reflect·4303·live 우회를 모두 거부한다', () => {
  const dummyPath = join(REPO_ROOT, 'scripts', '_adversarial_import_ca_probe.ts');
  const adversarial = `
    import https from 'node:https';
    import http from 'node:http';
    import { createServer } from 'node:net';
    import { execSync } from 'node:child_process';
    import { KisClient } from '../server/kis.ts';
    import type { AutopilotState } from '../server/autopilot/state.ts';
    const cp = process.getBuiltinModule('node:https');
    const r = Reflect.get(process, 'env');
    const badPort = 4300 + 3;
    const stage = 'li' + 've';
    export async function leak(url: string): Promise<AutopilotState | unknown> {
      const resp = await fetch(url);
      return [https, http, createServer, execSync, KisClient, cp, r, badPort, stage, resp];
    }
  `;
  const violations = checkImportCorporateActionsScriptSource(dummyPath, adversarial);
  assert.ok(violations.some((v) => v.includes('node:https')), `node:https 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('node:http')), `node:http 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('node:net')), `node:net 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('node:child_process')), `node:child_process 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('server/kis.ts')), `server/kis.ts 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('server/autopilot/')), `server/autopilot 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes("'fetch'")), `fetch 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('getBuiltinModule')), `getBuiltinModule 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('Reflect')), `Reflect 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes(FORBIDDEN_FRONTEND_PORT_TOKEN)), `4303 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes("'live'")), `'live' 차단 누락: ${violations.join('; ')}`);
});

// ============================================================================
// Slice 1 모의 전진 검증 순수 코어(shared/research/alpha-forward-paper-*.ts) AST 경계 검사 (m9)
// ============================================================================

const SHARED_RESEARCH_DIR = resolve(REPO_ROOT, 'shared', 'research');
const FORBIDDEN_LIVE_API_PORT_NUM = 4304;
const FORBIDDEN_LIVE_API_PORT_TOKEN = ['43', '04'].join('');

const ALLOWED_FORWARD_PAPER_PURE_NODE_BUILTINS = new Set(['node:crypto']);
const ALLOWED_FORWARD_PAPER_LEDGER_NODE_BUILTINS = new Set([
  'node:crypto',
  'node:fs',
  'node:os',
  'node:path',
  'node:sqlite',
]);

function collectForwardPaperCoreTsFiles(): string[] {
  if (!existsSync(SHARED_RESEARCH_DIR)) return [];
  return readdirSync(SHARED_RESEARCH_DIR)
    .filter((entry) => entry.startsWith('alpha-forward-paper-') && entry.endsWith('.ts') && !entry.endsWith('.d.ts'))
    .map((entry) => join(SHARED_RESEARCH_DIR, entry))
    .sort();
}

/**
 * `shared/research/alpha-forward-paper-*.ts` 전용 순수 결정론·무네트워크·무운영간섭 AST 경계 검사기:
 * - `process`, `fetch`, `Date`(기기 시계 `Date.now`/`new Date`), `globalThis`, `eval`, `Function`, `WebSocket`, `Reflect` 전면 차단
 * - 실전/모의 KIS 호스트·포트(`9443`, `29443`), 운영 포트(`4303`, `4304`), `'live'` 리터럴, 운영/브로커 모듈(`server/*`) 전면 차단
 */
function checkForwardPaperCoreModuleSource(
  filePath: string,
  source: string,
  options: { isLedgerModule?: boolean; checkResolvedFileExists?: boolean } = {},
): string[] {
  const relFile = relative(REPO_ROOT, filePath).replaceAll('\\', '/');
  const isLedger =
    options.isLedgerModule ?? filePath.endsWith('alpha-forward-paper-ledger.ts');
  const checkExists = options.checkResolvedFileExists ?? true;
  const allowedBuiltins = isLedger
    ? ALLOWED_FORWARD_PAPER_LEDGER_NODE_BUILTINS
    : ALLOWED_FORWARD_PAPER_PURE_NODE_BUILTINS;

  const analysis = analyzeSourceAst(source);
  const violations: string[] = [];

  if (analysis.nonTopLevelImports > 0) {
    violations.push(`${relFile}: 정적 import 문은 파일 최상단에만 배치해야 합니다.`);
  }
  if (analysis.nonErasableFindings.length > 0) {
    violations.push(`${relFile}: 비-erasable 문법 발견(${analysis.nonErasableFindings.join(', ')}).`);
  }
  for (const expr of analysis.forbiddenExpressions) {
    violations.push(`${relFile}: ${expr}`);
  }
  for (const finding of analysis.liveHostFindings) {
    violations.push(`${relFile}: ${finding}`);
  }

  const lower = source.toLowerCase();
  if (lower.includes(PAPER_HOST_TOKEN)) {
    violations.push(`${relFile}: KIS 모의 호스트 토큰('${PAPER_HOST_TOKEN}')이 포함되어 있습니다.`);
  }
  if (new RegExp(`(?:^|[^\\d])${PAPER_HOST_PORT}(?:$|[^\\d])`).test(source)) {
    violations.push(`${relFile}: KIS 모의 포트('${PAPER_HOST_PORT}')가 포함되어 있습니다.`);
  }
  if (source.includes(FORBIDDEN_DRAFT_FN)) {
    violations.push(`${relFile}: 금지된 운영 원장 쓰기 식별자('${FORBIDDEN_DRAFT_FN}')가 포함되어 있습니다.`);
  }

  const FORBIDDEN_FORWARD_CORE_IDENTIFIERS = new Set([
    ...FORBIDDEN_QUANT_IDENTIFIERS,
    'Date',
    'http',
    'https',
    'net',
    'tls',
    'dns',
    'child_process',
    'Reflect',
    'fromCharCode',
    'fromCodePoint',
    'getBuiltinModule',
    FORBIDDEN_DRAFT_FN,
  ]);

  walkAst(analysis.ast, (node) => {
    if (
      node.type === 'Identifier' &&
      typeof node.name === 'string' &&
      FORBIDDEN_FORWARD_CORE_IDENTIFIERS.has(node.name)
    ) {
      violations.push(`${relFile}: 금지 식별자 '${node.name}'`);
    }

    if (node.type === 'Literal' || node.type === 'BinaryExpression' || node.type === 'UnaryExpression') {
      const folded = tryEvalStaticNumber(node);
      if (folded === FORBIDDEN_FRONTEND_PORT_NUM || folded === FORBIDDEN_LIVE_API_PORT_NUM) {
        violations.push(`${relFile}: 상수 폴딩 결과 금지 운영 포트(${String(folded)})가 탐지되었습니다.`);
      }
    }

    if (
      node.type === 'Literal' ||
      node.type === 'TemplateLiteral' ||
      node.type === 'BinaryExpression' ||
      node.type === 'CallExpression'
    ) {
      const staticVal = tryEvalStaticString(node);
      if (staticVal !== null) {
        if (staticVal === 'live') {
          violations.push(`${relFile}: 금지된 문자열 리터럴 'live'가 발견되었습니다.`);
        }
        if (
          staticVal.toLowerCase().includes(PAPER_HOST_TOKEN) ||
          staticVal.includes(PAPER_HOST_PORT)
        ) {
          violations.push(`${relFile}: 정적 문자열 표현식에 KIS 모의 호스트/포트가 포함되어 있습니다.`);
        }
        if (
          staticVal.includes(FORBIDDEN_FRONTEND_PORT_TOKEN) ||
          staticVal.includes(FORBIDDEN_LIVE_API_PORT_TOKEN)
        ) {
          violations.push(`${relFile}: 정적 문자열 표현식에 상시 운영 포트(4303/4304)가 포함되어 있습니다.`);
        }
      }
    }
  });

  for (const entry of analysis.specifiers) {
    if (entry.kind === 'dynamic_import') {
      violations.push(`${relFile}: 동적 import()는 금지됩니다(${entry.specifier}).`);
      continue;
    }
    if (entry.kind === 'require') {
      violations.push(`${relFile}: require() 호출은 금지됩니다(${entry.specifier}).`);
      continue;
    }
    if (entry.hasAttributes) {
      violations.push(`${relFile}: import attributes는 금지됩니다(${entry.specifier}).`);
    }
    if (entry.specifier.startsWith('node:')) {
      if (!allowedBuiltins.has(entry.specifier)) {
        violations.push(
          `${relFile}: 허용되지 않은 Node 내장 모듈('${entry.specifier}')입니다.`,
        );
      }
      continue;
    }
    if (!entry.specifier.startsWith('./') && !entry.specifier.startsWith('../')) {
      violations.push(`${relFile}: bare import가 금지됩니다('${entry.specifier}').`);
      continue;
    }
    if (!entry.specifier.endsWith('.ts')) {
      violations.push(`${relFile}: 상대 import에는 .ts 확장자를 명시해야 합니다('${entry.specifier}').`);
    }

    const cand = resolve(dirname(filePath), entry.specifier);
    const sharedRootDir = resolve(REPO_ROOT, 'shared');
    if (!isPathInsideDir(cand, sharedRootDir)) {
      violations.push(
        `${relFile}: shared/ 외부 경로를 참조할 수 없습니다('${entry.specifier}' -> ${relative(REPO_ROOT, cand)}).`,
      );
      continue;
    }
    if (checkExists) {
      const resolved = resolveRelativeModuleStrict(filePath, entry.specifier);
      if (resolved === null) {
        violations.push(`${relFile}: 상대 모듈 해석 실패('${entry.specifier}').`);
      } else if (!isPathInsideDir(resolved, sharedRootDir)) {
        violations.push(`${relFile}: 해석된 모듈이 shared/ 외부입니다('${entry.specifier}').`);
      }
    }
  }

  return Array.from(new Set(violations));
}

test('shared/research/alpha-forward-paper-*.ts 순수 코어는 AST 금지 식별자(process·fetch·Date·globalThis 0건)·허용 내장 모듈·shared 경계·전이 그래프 무침범을 만족한다', () => {
  const coreFiles = collectForwardPaperCoreTsFiles();
  assert.ok(
    coreFiles.length >= 3,
    `shared/research/alpha-forward-paper-*.ts 모듈이 최소 3개 존재해야 합니다(현재 ${coreFiles.length}개).`,
  );

  for (const file of coreFiles) {
    const source = readFileSync(file, 'utf8');
    const violations = checkForwardPaperCoreModuleSource(file, source, {
      checkResolvedFileExists: true,
    });
    assert.deepEqual(
      violations,
      [],
      `${relative(REPO_ROOT, file)} AST 경계 위반:\n${violations.join('\n')}`,
    );
  }

  const transitiveViolations = checkTransitiveImportGraph(coreFiles);
  assert.deepEqual(
    transitiveViolations,
    [],
    `alpha-forward-paper-*.ts 전이 import 그래프 위반: ${transitiveViolations.join(', ')}`,
  );
});

test('shared/research/alpha-forward-paper-*.ts 음성(negative) AST 프로브: process·fetch·Date.now·new Date·node:https·server/kis·4303/4304·live 우회를 모두 거부한다', () => {
  const dummyEngineFile = join(SHARED_RESEARCH_DIR, 'alpha-forward-paper-_probe.ts');
  const adversarial = `
    import https from 'node:https';
    import { readFileSync } from 'node:fs';
    import { KisClient } from '../../server/kis.ts';
    const now1 = Date.now();
    const now2 = new Date();
    const env = process.env;
    const p1 = 4300 + 3;
    const p2 = 4300 + 4;
    const st = 'li' + 've';
    export async function bad(u: string) {
      const r = await fetch(u);
      return [https, readFileSync, KisClient, now1, now2, env, p1, p2, st, r];
    }
  `;
  const violations = checkForwardPaperCoreModuleSource(dummyEngineFile, adversarial, {
    isLedgerModule: false,
    checkResolvedFileExists: false,
  });
  assert.ok(violations.some((v) => v.includes('node:https')), `node:https 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('node:fs')), `순수 엔진 모듈의 node:fs 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('shared/ 외부 경로')), `server/kis.ts 외부 참조 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes("'Date'")), `기기 시계 Date 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes("'process'")), `process 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes("'fetch'")), `fetch 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('4303')), `4303 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes('4304')), `4304 차단 누락: ${violations.join('; ')}`);
  assert.ok(violations.some((v) => v.includes("'live'")), `'live' 차단 누락: ${violations.join('; ')}`);
});
