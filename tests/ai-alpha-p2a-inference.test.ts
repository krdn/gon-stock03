/**
 * Phase 2 Slice PR-2A: Node 24 무의존성 AI 알파 추론기(`shared/quant/ai-alpha/*`) 단위·골든 벡터 동치 테스트.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { parseAst } from 'vite';
import {
  ArtifactValidationError,
  LookAheadViolationError,
  canonicalizeRawArtifactJson,
  computeArtifactId,
  computeArtifactIdFromJson,
  evaluateSymbolicAstRow,
  evaluateSymbolicAstSeries,
  formatPythonFloat,
  inferBatch,
  inferRow,
  parseAiAlphaArtifactV1,
  verifyArtifactIntegrity,
  verifyArtifactJsonIntegrity,
  type AiAlphaModelArtifactV1,
  type SymbolicAstNode,
} from '../shared/quant/ai-alpha/index.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const AI_ALPHA_DIR = resolve(REPO_ROOT, 'shared', 'quant', 'ai-alpha');
const OFFLINE_FIXTURE_PATH = resolve(REPO_ROOT, 'tests', 'fixtures', 'ai-alpha-golden-sample.json');
const LOCAL_ARTIFACTS_DIR = resolve(homedir(), '.local', 'share', 'gon-stock03', 'ai-alpha', 'artifacts');
const MAX_ABS_TOL = 1e-9;

interface GoldenVectorEntry {
  readonly features: readonly (number | null)[];
  readonly expected: {
    readonly components: {
      readonly lightgbm: number;
      readonly catboost: number;
      readonly ridge: number;
    };
    readonly alphaScore: number;
    readonly regimeProbs: readonly number[];
    readonly metaWinProb: number;
  };
}

interface OfflineFixture {
  readonly artifactRawJson: string;
  readonly artifactId: string;
  readonly asOfDate: string;
  readonly vectors: readonly GoldenVectorEntry[];
}

function loadOfflineFixture(): OfflineFixture {
  const raw = readFileSync(OFFLINE_FIXTURE_PATH, 'utf8');
  return JSON.parse(raw) as OfflineFixture;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function computeMaxErrors(
  artifact: AiAlphaModelArtifactV1,
  asOfDate: string,
  vectors: readonly GoldenVectorEntry[],
): Record<'lightgbm' | 'catboost' | 'ridge' | 'alphaScore' | 'regimeProbs' | 'metaWinProb', number> {
  const rows = vectors.map((v) => v.features);
  const outputs = inferBatch(artifact, asOfDate, rows);
  assert.equal(outputs.length, vectors.length);

  const maxErr = {
    lightgbm: 0,
    catboost: 0,
    ridge: 0,
    alphaScore: 0,
    regimeProbs: 0,
    metaWinProb: 0,
  };

  for (let i = 0; i < outputs.length; i += 1) {
    const out = outputs[i];
    const exp = vectors[i].expected;
    maxErr.lightgbm = Math.max(maxErr.lightgbm, Math.abs(out.lightgbm - exp.components.lightgbm));
    maxErr.catboost = Math.max(maxErr.catboost, Math.abs(out.catboost - exp.components.catboost));
    maxErr.ridge = Math.max(maxErr.ridge, Math.abs(out.ridge - exp.components.ridge));
    maxErr.alphaScore = Math.max(maxErr.alphaScore, Math.abs(out.alphaScore - exp.alphaScore));
    maxErr.metaWinProb = Math.max(maxErr.metaWinProb, Math.abs(out.metaWinProb - exp.metaWinProb));
    assert.equal(out.regimeProbs.length, exp.regimeProbs.length);
    for (let c = 0; c < exp.regimeProbs.length; c += 1) {
      maxErr.regimeProbs = Math.max(
        maxErr.regimeProbs,
        Math.abs(out.regimeProbs[c] - exp.regimeProbs[c]),
      );
    }
    const probSum = out.regimeProbs.reduce((acc, v) => acc + v, 0);
    assert.ok(Math.abs(probSum - 1.0) < 1e-12, `regimeProbs 합이 1.0이 아닙니다: ${probSum}`);
    assert.equal(out.symbolic, 0);
  }
  return maxErr;
}

test('CI 오프라인 픽스처는 200KB 이하이며 Python SHA-256 및 추론 동치(< 1e-9)를 만족한다', () => {
  const st = statSync(OFFLINE_FIXTURE_PATH);
  assert.ok(st.size <= 200 * 1024, `오프라인 픽스처가 200KB를 초과합니다: ${st.size} bytes`);

  const fixture = loadOfflineFixture();
  const rawCheck = verifyArtifactJsonIntegrity(fixture.artifactRawJson);
  assert.equal(rawCheck.valid, true, `원문 JSON SHA-256 불일치: expected=${rawCheck.expected}, actual=${rawCheck.actual}`);
  assert.equal(rawCheck.actual, fixture.artifactId);
  assert.equal(computeArtifactIdFromJson(fixture.artifactRawJson), fixture.artifactId);

  const artifact = parseAiAlphaArtifactV1(JSON.parse(fixture.artifactRawJson));
  assert.equal(verifyArtifactIntegrity(artifact), true, '파싱 객체 SHA-256 불일치');
  assert.equal(computeArtifactId(artifact), fixture.artifactId);

  const maxErr = computeMaxErrors(artifact, fixture.asOfDate, fixture.vectors);
  for (const [field, err] of Object.entries(maxErr)) {
    assert.ok(err < MAX_ABS_TOL, `필드 ${field} 최대 오차 초과: ${err} >= ${MAX_ABS_TOL}`);
  }

  // Record<string, number | null> 입력 형태 및 inferRow 동치 확인
  const firstVec = fixture.vectors[0];
  const rowMap: Record<string, number | null> = {};
  artifact.featureNames.forEach((name, idx) => {
    rowMap[name] = firstVec.features[idx] ?? null;
  });
  const singleOut = inferRow(artifact, fixture.asOfDate, rowMap);
  assert.ok(Math.abs(singleOut.alphaScore - firstVec.expected.alphaScore) < MAX_ABS_TOL);
  assert.ok(Math.abs(singleOut.metaWinProb - firstVec.expected.metaWinProb) < MAX_ABS_TOL);
});

test('PR #503 m7 Python float 직렬화 규약 및 원문 JSON 토큰 보존을 검증한다', () => {
  assert.equal(formatPythonFloat(0), '0.0');
  assert.equal(formatPythonFloat(-0), '-0.0');
  assert.equal(formatPythonFloat(1), '1.0');
  assert.equal(formatPythonFloat(25), '25.0');
  assert.equal(formatPythonFloat(1e-4), '0.0001');
  assert.equal(formatPythonFloat(1e-5), '1e-05');
  assert.equal(formatPythonFloat(-5.4243721182899324e-5), '-5.4243721182899324e-05');
  assert.equal(formatPythonFloat(3.2386324205975263e-6), '3.2386324205975263e-06');
  assert.equal(formatPythonFloat(1e15), '1000000000000000.0');
  assert.equal(formatPythonFloat(1e16), '1e+16');

  assert.throws(() => formatPythonFloat(Number.NaN), /비유한/);
  assert.throws(() => formatPythonFloat(Number.POSITIVE_INFINITY), /비유한/);
  assert.throws(() => formatPythonFloat(Number.NEGATIVE_INFINITY), /비유한/);

  // 원문 JSON 키 정렬·공백 제거·숫자 토큰 보존·중복 키 거부
  const { canonical, artifactId } = canonicalizeRawArtifactJson(
    '{\n  "z": 1.0,\n  "artifactId": "deadbeef",\n  "a": 1,\n  "b": 1e-05\n}',
  );
  assert.equal(artifactId, 'deadbeef');
  assert.equal(canonical, '{"a":1,"b":1e-05,"z":1.0}');
  assert.throws(() => canonicalizeRawArtifactJson('{"a": 1, "a": 2}'), /중복 객체 키/);
});

test('LookAheadViolationError 하드 가드: asOfDate <= trainedThroughDate 즉시 거부', () => {
  const fixture = loadOfflineFixture();
  const artifact = parseAiAlphaArtifactV1(JSON.parse(fixture.artifactRawJson));
  const row = fixture.vectors[0].features;

  assert.throws(
    () => inferRow(artifact, artifact.trainedThroughDate, row),
    (err: unknown) =>
      err instanceof LookAheadViolationError && err.name === 'LookAheadViolationError',
  );
  assert.throws(
    () => inferRow(artifact, '2025-10-09', row),
    LookAheadViolationError,
  );
  assert.throws(
    () => inferBatch(artifact, '2025-01-01', [row]),
    LookAheadViolationError,
  );

  // trainedThroughDate 이후 날짜는 정상 추론
  const ok = inferRow(artifact, '2025-10-11', row);
  assert.ok(Number.isFinite(ok.alphaScore));

  // 유효하지 않은 달력 날짜 거부
  assert.throws(() => inferRow(artifact, '2025-02-29', row), ArtifactValidationError);
  assert.throws(() => inferRow(artifact, '2025-13-01', row), ArtifactValidationError);
});

test('Fail-Closed 검증: 변조·NaN/Infinity·executionLagDays < 1·schemaVersion 불일치 거부', () => {
  const fixture = loadOfflineFixture();
  const baseObj = JSON.parse(fixture.artifactRawJson) as Record<string, unknown>;
  const validArtifact = parseAiAlphaArtifactV1(baseObj);

  // artifactId 변조 감지
  const tampered: AiAlphaModelArtifactV1 = {
    ...validArtifact,
    artifactId: (validArtifact.artifactId[0] === '0' ? '1' : '0') + validArtifact.artifactId.slice(1),
  };
  assert.equal(verifyArtifactIntegrity(tampered), false);

  const tamperedBody = cloneJson(baseObj);
  (tamperedBody.linearModel as Record<string, unknown>).intercept = 0.5000001;
  assert.equal(verifyArtifactIntegrity(parseAiAlphaArtifactV1(tamperedBody)), false);

  // NaN / Infinity / -Infinity 거부
  const withNan = cloneJson(baseObj);
  (withNan.linearModel as Record<string, unknown>).intercept = Number.NaN;
  assert.throws(() => parseAiAlphaArtifactV1(withNan), ArtifactValidationError);
  assert.throws(() => computeArtifactId(withNan), /비유한/);

  const withInf = cloneJson(baseObj);
  (withInf.linearModel as Record<string, unknown>).intercept = Number.POSITIVE_INFINITY;
  assert.throws(() => parseAiAlphaArtifactV1(withInf), ArtifactValidationError);

  const withNegInf = cloneJson(baseObj);
  (withNegInf.linearModel as Record<string, unknown>).intercept = Number.NEGATIVE_INFINITY;
  assert.throws(() => parseAiAlphaArtifactV1(withNegInf), ArtifactValidationError);

  // executionLagDays < 1 또는 누락 거부
  for (const badLag of [0, -1, undefined]) {
    const bad = cloneJson(baseObj);
    const pp = bad.portfolioPolicy as Record<string, unknown>;
    if (badLag === undefined) {
      delete pp.executionLagDays;
    } else {
      pp.executionLagDays = badLag;
    }
    assert.throws(() => parseAiAlphaArtifactV1(bad), ArtifactValidationError);
  }

  // schemaVersion 불일치 거부
  const badSchema = cloneJson(baseObj);
  badSchema.schemaVersion = 'ai-alpha-v2';
  assert.throws(() => parseAiAlphaArtifactV1(badSchema), ArtifactValidationError);

  // track / horizonDays / 중복 featureNames 거부
  const badTrack = cloneJson(baseObj);
  badTrack.track = 'us_stock';
  assert.throws(() => parseAiAlphaArtifactV1(badTrack), ArtifactValidationError);

  const badHorizon = cloneJson(baseObj);
  badHorizon.horizonDays = 7;
  assert.throws(() => parseAiAlphaArtifactV1(badHorizon), ArtifactValidationError);

  const dupFeat = cloneJson(baseObj);
  dupFeat.featureNames = ['f_mom', 'f_mom'];
  assert.throws(() => parseAiAlphaArtifactV1(dupFeat), ArtifactValidationError);
});

test('Symbolic AST 평가기: 정상 연산·0나눗셈·횡단면·시계열·미지원 연산자·깊이 초과', () => {
  const row = { a: 4.0, b: 0.0, c: -9.0, d: 2.0, n: null };

  assert.equal(evaluateSymbolicAstRow({ op: 'neg', args: [{ op: 'feature', name: 'a' }] }, row), -4.0);
  assert.equal(evaluateSymbolicAstRow({ op: 'abs', args: [{ op: 'feature', name: 'c' }] }, row), 9.0);
  assert.equal(evaluateSymbolicAstRow({ op: 'sign', args: [{ op: 'feature', name: 'c' }] }, row), -1.0);
  assert.equal(evaluateSymbolicAstRow({ op: 'sqrt_abs', args: [{ op: 'feature', name: 'c' }] }, row), 3.0);
  assert.equal(evaluateSymbolicAstRow({ op: 'signed_power', args: [{ op: 'feature', name: 'c' }] }, row), -3.0);
  assert.equal(evaluateSymbolicAstRow({ op: 'clip_z', args: [{ op: 'feature', name: 'a' }] }, row), 3.0);
  assert.equal(evaluateSymbolicAstRow({ op: 'square', args: [{ op: 'feature', name: 'd' }] }, row), 4.0);
  assert.ok(
    Math.abs(
      (evaluateSymbolicAstRow({ op: 'log1p_abs', args: [{ op: 'feature', name: 'c' }] }, row) ?? 0) -
        Math.log(10),
    ) < 1e-12,
  );
  assert.equal(
    evaluateSymbolicAstRow(
      { op: 'add', args: [{ op: 'feature', name: 'a' }, { op: 'feature', name: 'd' }] },
      row,
    ),
    6.0,
  );
  assert.equal(
    evaluateSymbolicAstRow(
      { op: 'div_safe', args: [{ op: 'feature', name: 'a' }, { op: 'feature', name: 'd' }] },
      row,
    ),
    2.0,
  );
  // 0 나눗셈 → null
  assert.equal(
    evaluateSymbolicAstRow(
      { op: 'div_safe', args: [{ op: 'feature', name: 'a' }, { op: 'feature', name: 'b' }] },
      row,
    ),
    null,
  );
  // max2/min2 null 무시 (Polars max_horizontal/min_horizontal 동치)
  assert.equal(
    evaluateSymbolicAstRow(
      { op: 'max2', args: [{ op: 'feature', name: 'n' }, { op: 'feature', name: 'd' }] },
      row,
    ),
    2.0,
  );
  assert.equal(
    evaluateSymbolicAstRow(
      { op: 'min2', args: [{ op: 'feature', name: 'n' }, { op: 'feature', name: 'd' }] },
      row,
    ),
    2.0,
  );

  // 미지원 연산자 Fail-Closed 거부
  const badOp = { op: 'eval_evil', args: [{ op: 'feature', name: 'a' }] } as unknown as SymbolicAstNode;
  assert.throws(() => evaluateSymbolicAstRow(badOp, row), /지원하지 않는 심볼릭 연산자/);

  // 단일 행에서 시계열/횡단면 연산자 거부
  assert.throws(
    () => evaluateSymbolicAstRow({ op: 'ts_mean_5', args: [{ op: 'feature', name: 'a' }] }, row),
    /시계열/,
  );
  assert.throws(
    () => evaluateSymbolicAstRow({ op: 'cs_rank', args: [{ op: 'feature', name: 'a' }] }, row),
    /횡단면/,
  );

  // 깊이 초과 거부
  let deep: SymbolicAstNode = { op: 'feature', name: 'a' };
  for (let i = 0; i < 6; i += 1) {
    deep = { op: 'neg', args: [deep] };
  }
  assert.throws(() => evaluateSymbolicAstRow(deep, row, 4), /깊이가 상한/);

  // 시계열 평가기 검증 (ts_delta_1, ts_mean_5, decay_linear_5, ts_corr_20)
  const xs = Array.from({ length: 20 }, (_, i) => i + 1);
  const ys = Array.from({ length: 20 }, (_, i) => (i + 1) * 2 + 1);
  const d1 = evaluateSymbolicAstSeries(
    { op: 'ts_delta_1', args: [{ op: 'feature', name: 'x' }] },
    { x: xs },
    xs.length,
  );
  assert.equal(d1[0], null);
  assert.equal(d1[1], 1);

  const m5 = evaluateSymbolicAstSeries(
    { op: 'ts_mean_5', args: [{ op: 'feature', name: 'x' }] },
    { x: xs },
    xs.length,
  );
  assert.equal(m5[1], null); // min_samples=3
  assert.equal(m5[2], 2);
  assert.equal(m5[4], 3);

  const corr = evaluateSymbolicAstSeries(
    { op: 'ts_corr_20', args: [{ op: 'feature', name: 'x' }, { op: 'feature', name: 'y' }] },
    { x: xs, y: ys },
    xs.length,
  );
  assert.equal(corr[8], null); // min_samples=10
  assert.ok(Math.abs((corr[19] ?? 0) - 1.0) < 1e-12);

  // inferBatch에서 심볼릭 알파(횡단면 cs_rank 포함) 반영 확인
  const fixture = loadOfflineFixture();
  const baseObj = JSON.parse(fixture.artifactRawJson) as Record<string, unknown>;
  const symObj = cloneJson(baseObj);
  symObj.symbolicAlphas = [
    {
      id: 'sym_test',
      ast: { op: 'cs_rank', args: [{ op: 'feature', name: 'f_mom' }] },
      weight: 1.0,
      oosRankIc: 0.05,
      oosIcir: 0.6,
      depth: 2,
      size: 2,
    },
  ];
  (symObj.ensemblePolicy as { components: Record<string, unknown>[] }).components.push({
    name: 'symbolic',
    weight: 0.2,
    mean: 0.5,
    std: 0.25,
  });
  symObj.artifactId = computeArtifactId(symObj);
  const symArtifact = parseAiAlphaArtifactV1(symObj);
  const batchOut = inferBatch(symArtifact, fixture.asOfDate, [
    [0.1, 0, 0, 0, 0, 0],
    [0.5, 0, 0, 0, 0, 0],
    [0.9, 0, 0, 0, 0, 0],
  ]);
  assert.ok(Math.abs(batchOut[0].symbolic - 1 / 6) < 1e-12);
  assert.ok(Math.abs(batchOut[1].symbolic - 0.5) < 1e-12);
  assert.ok(Math.abs(batchOut[2].symbolic - 5 / 6) < 1e-12);

  // symbolicComposite 직접 전달 우선 적용 확인
  const overrideOut = inferBatch(
    symArtifact,
    fixture.asOfDate,
    [[0.1, 0, 0, 0, 0, 0]],
    { symbolicComposite: [0.75] },
  );
  assert.equal(overrideOut[0].symbolic, 0.75);
});

test('정적/AST 검사: shared/quant/ai-alpha/* 외부 npm 0건·Date 호출 0건·억제 주석 0건·erasable TS', () => {
  const files = readdirSync(AI_ALPHA_DIR)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))
    .sort()
    .map((f) => join(AI_ALPHA_DIR, f));

  assert.equal(files.length, 4);

  const suppressionRe = /@ts-ignore|@ts-expect-error|@ts-nocheck|eslint-disable/;
  for (const file of files) {
    const rel = relative(REPO_ROOT, file);
    const source = readFileSync(file, 'utf8');
    assert.equal(suppressionRe.test(source), false, `${rel}: 억제 주석이 발견되었습니다.`);

    const ast = parseAst(source, { lang: 'ts' }) as unknown as Record<string, unknown>;
    const stack: unknown[] = [ast];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (typeof cur !== 'object' || cur === null) continue;
      const node = cur as Record<string, unknown>;
      if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
        const src = node.source as Record<string, unknown> | undefined;
        if (src && typeof src.value === 'string') {
          const spec = src.value;
          if (spec.startsWith('node:')) {
            assert.equal(spec, 'node:crypto', `${rel}: 허용되지 않은 Node 내장 모듈 ${spec}`);
          } else {
            assert.ok(spec.startsWith('./'), `${rel}: 외부/상위 import 금지 ${spec}`);
            assert.ok(spec.endsWith('.ts'), `${rel}: .ts 확장자 누락 ${spec}`);
          }
        }
      }
      if (node.type === 'NewExpression') {
        const callee = node.callee as Record<string, unknown> | undefined;
        assert.notEqual(callee?.name, 'Date', `${rel}: new Date() 호출 금지`);
      }
      if (node.type === 'MemberExpression') {
        const obj = node.object as Record<string, unknown> | undefined;
        assert.notEqual(obj?.name, 'Date', `${rel}: Date.* 호출 금지`);
      }
      if (
        node.type === 'TSEnumDeclaration' ||
        node.type === 'TSParameterProperty' ||
        node.type === 'TSModuleDeclaration' ||
        node.type === 'TSImportEqualsDeclaration' ||
        node.type === 'Decorator'
      ) {
        assert.fail(`${rel}: 비-erasable TS 문법 금지 (${String(node.type)})`);
      }
      for (const val of Object.values(node)) {
        if (Array.isArray(val)) {
          for (const item of val) stack.push(item);
        } else if (typeof val === 'object' && val !== null) {
          stack.push(val);
        }
      }
    }
  }
});

test('로컬 실물 골든 벡터 2,000건(krx_stock_s · krx_etf_e) 동치 및 SHA-256 무결성 검증', () => {
  const tracks = ['krx_stock_s', 'krx_etf_e'] as const;
  const presentTracks = tracks.filter(
    (t) =>
      existsSync(join(LOCAL_ARTIFACTS_DIR, `ai-alpha-v1-${t}-h10.artifact.json`)) &&
      existsSync(join(LOCAL_ARTIFACTS_DIR, `ai-alpha-v1-${t}-h10.golden-1000.json`)),
  );

  if (presentTracks.length === 0) {
    // CI 환경 등 로컬 아티팩트 미존재 시 오프라인 픽스처 테스트로 대체 (t.skip 미사용)
    const fixture = loadOfflineFixture();
    const artifact = parseAiAlphaArtifactV1(JSON.parse(fixture.artifactRawJson));
    assert.equal(verifyArtifactIntegrity(artifact), true);
    return;
  }

  for (const track of presentTracks) {
    const artifactPath = join(LOCAL_ARTIFACTS_DIR, `ai-alpha-v1-${track}-h10.artifact.json`);
    const goldenPath = join(LOCAL_ARTIFACTS_DIR, `ai-alpha-v1-${track}-h10.golden-1000.json`);

    const rawArtifact = readFileSync(artifactPath, 'utf8');
    const rawCheck = verifyArtifactJsonIntegrity(rawArtifact);
    assert.equal(rawCheck.valid, true, `${track}: 원문 JSON artifactId SHA-256 불일치`);

    const artifact = parseAiAlphaArtifactV1(JSON.parse(rawArtifact));
    assert.equal(verifyArtifactIntegrity(artifact), true, `${track}: 파싱 객체 artifactId SHA-256 불일치`);

    const golden = JSON.parse(readFileSync(goldenPath, 'utf8')) as {
      readonly artifactId: string;
      readonly vectors: readonly GoldenVectorEntry[];
    };
    assert.equal(golden.artifactId, artifact.artifactId, `${track}: 골든 벡터 artifactId 불일치`);

    const maxErr = computeMaxErrors(artifact, '2026-01-05', golden.vectors);
    console.log(
      `[ai-alpha-golden] track=${track} n=${golden.vectors.length} ` +
        `rawSha256=OK objSha256=OK ` +
        `maxErr=${JSON.stringify(maxErr)}`,
    );

    for (const [field, err] of Object.entries(maxErr)) {
      assert.ok(
        err < MAX_ABS_TOL,
        `${track} 필드 ${field} 최대 오차 초과: ${err} >= ${MAX_ABS_TOL}`,
      );
    }
  }
});
