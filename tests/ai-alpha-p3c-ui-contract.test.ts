/**
 * AI Alpha Lab Phase 3 PR-3C UI 계약 단위 테스트 (`M1`~`M3`).
 *
 * - `M1`: `ai-alpha-latest-scores/1` 완전·부분·손상 페이로드 정규화 및 Fail-Closed 검증.
 * - `M2`: `regimeProbs` 무효값 인덱스 보존(`regimeLabels[i]` 매핑 밀림 방지) 검증.
 * - `M3`: `verified=true` 아티팩트 Gate 1 판정(`true`/`false`/`null`/`undefined`) 검증.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AI_ALPHA_LATEST_SCORES_SCHEMA_VERSION,
  formatTrackLabel,
  formatTrackStatusLabel,
  gatePillTone,
  normalizeLatestScores,
  normalizeRegimeLabels,
  normalizeRegimeProbs,
  resolveArtifactGate1,
  type AiAlphaLatestScoresSnapshotV1,
} from '../src/components/research/ai-alpha-helpers.ts';

function buildFullV1Snapshot(): AiAlphaLatestScoresSnapshotV1 {
  return {
    schemaVersion: AI_ALPHA_LATEST_SCORES_SCHEMA_VERSION,
    asOfDate: '2026-12-17',
    generatedAt: '2026-12-17T09:20:00.000Z',
    track: 'dual_ab',
    artifactId: 'a1b2c3d4e5f60123456789abcdef',
    datasetDigest: 'sha256:dataset-001',
    holdoutSealed: true,
    shadowOnly: true,
    regimeProbs: [0.55, 0.3, 0.15],
    regimeLabels: ['저변동 상승', '중립 횡보', '고변동 방어'],
    scores: [
      {
        rank: 2,
        code: '069500',
        name: 'KODEX 200',
        track: 'krx_etf_e',
        alphaScore: 0.42,
        metaWinProb: null,
        targetWeight: 0.2,
      },
      {
        rank: 1,
        code: '005930',
        name: '삼성전자',
        track: 'krx_stock_s',
        alphaScore: 0.91,
        metaWinProb: 0.72,
        targetWeight: 0.15,
      },
    ],
    tracks: {
      krx_stock_s: {
        trackId: 'krx_stock_s',
        portfolioId: 'ai_alpha_krx_stock_s',
        artifactId: 'art-stock-01',
        datasetDigest: 'sha256:stock-01',
        horizonDays: 5,
        gate1Passed: true,
        status: 'candidate',
        shadowOnly: true,
        regimeProbs: [0.6, 0.4],
        regimeLabels: ['상승', '하락'],
        targetWeights: { '005930': 0.15 },
        scores: [
          {
            rank: 1,
            code: '005930',
            name: '삼성전자',
            track: 'krx_stock_s',
            alphaScore: 0.91,
            metaWinProb: 0.72,
            targetWeight: 0.15,
          },
        ],
      },
      krx_etf_e: {
        trackId: 'krx_etf_e',
        portfolioId: 'ai_alpha_krx_etf_e',
        artifactId: 'art-etf-01',
        datasetDigest: 'sha256:etf-01',
        horizonDays: 10,
        gate1Passed: false,
        status: 'research_only',
        shadowOnly: true,
        regimeProbs: [0.2, 0.8],
        regimeLabels: ['위험선호', '방어'],
        targetWeights: {},
        scores: [],
      },
      dual_ab: {
        trackId: 'dual_ab',
        portfolioId: 'ai_alpha_dual_ab',
        artifactId: 'art-dual-01',
        datasetDigest: 'sha256:dual-01',
        horizonDays: 5,
        gate1Passed: true,
        status: 'paper_probation',
        shadowOnly: true,
        regimeProbs: [0.5, 0.5],
        regimeLabels: ['상승', '하락'],
        targetWeights: null,
        scores: [],
      },
    },
    ledgerRef: {
      runId: 'run-20261217-01',
      signalDate: '2026-12-17',
      targetExecDate: '2026-12-18',
      stepIndex: 0,
      intentSealSha256: 'deadbeef0123456789abcdef',
      inputBarsSnapshotSha256: 'cafebabe0123456789abcdef',
    },
  };
}

test('M1: ai-alpha-latest-scores/1 완전 페이로드(dual_ab + tracks + ledgerRef)를 무손실 정규화한다', () => {
  const input = buildFullV1Snapshot();
  const normalized = normalizeLatestScores(input);
  assert.ok(normalized !== null);
  assert.equal(normalized.schemaVersion, 'ai-alpha-latest-scores/1');
  assert.equal(normalized.asOfDate, '2026-12-17');
  assert.equal(normalized.generatedAt, '2026-12-17T09:20:00.000Z');
  assert.equal(normalized.track, 'dual_ab');
  assert.equal(normalized.datasetDigest, 'sha256:dataset-001');
  assert.equal(normalized.holdoutSealed, true);
  assert.equal(normalized.shadowOnly, true);

  // rank 오름차순 정렬 확인
  assert.deepEqual(
    normalized.rows.map(r => ({ rank: r.rank, code: r.code, track: r.track, metaWinProb: r.metaWinProb })),
    [
      { rank: 1, code: '005930', track: 'krx_stock_s', metaWinProb: 0.72 },
      { rank: 2, code: '069500', track: 'krx_etf_e', metaWinProb: null },
    ],
  );

  // tracks: targetWeights 맵 / 전량현금({}) / 유지(null) 구분 보존
  assert.deepEqual(normalized.tracks.krx_stock_s?.targetWeights, { '005930': 0.15 });
  assert.equal(normalized.tracks.krx_stock_s?.gate1Passed, true);
  assert.equal(normalized.tracks.krx_stock_s?.status, 'candidate');

  assert.deepEqual(normalized.tracks.krx_etf_e?.targetWeights, {});
  assert.equal(normalized.tracks.krx_etf_e?.gate1Passed, false);
  assert.equal(normalized.tracks.krx_etf_e?.status, 'research_only');

  assert.equal(normalized.tracks.dual_ab?.targetWeights, null);
  assert.equal(normalized.tracks.dual_ab?.status, 'paper_probation');

  // ledgerRef stepIndex=0 포함 정상 보존
  assert.deepEqual(normalized.ledgerRef, input.ledgerRef);
});

test('M1: 부분 페이로드 및 Phase 2 폴백 응답을 안전하게 수용한다', () => {
  const legacy = normalizeLatestScores({
    as_of_date: '2026-12-10',
    track: 'krx_stock_s',
    regime_probs: [0.7, 0.3],
    regimeLabels: ['상승', '하락'],
    observations: [{ symbol: '005930', name: '삼성전자', score: 0.5, metaProb: 0.6, weight: 0.1 }],
  });
  assert.ok(legacy !== null);
  assert.equal(legacy.schemaVersion, null);
  assert.equal(legacy.asOfDate, '2026-12-10');
  assert.equal(legacy.holdoutSealed, null);
  assert.equal(legacy.shadowOnly, null);
  assert.deepEqual(legacy.regimeProbs, [0.7, 0.3]);
  assert.equal(legacy.rows.length, 1);
  assert.equal(legacy.rows[0]?.code, '005930');
  assert.equal(legacy.rows[0]?.track, null);
  assert.equal(legacy.ledgerRef, null);
  assert.deepEqual(legacy.tracks, {});

  const empty = normalizeLatestScores({});
  assert.ok(empty !== null);
  assert.equal(empty.asOfDate, null);
  assert.deepEqual(empty.regimeProbs, []);
  assert.deepEqual(empty.rows, []);
});

test('M1: 손상·비유한·미지원 스키마 페이로드를 Fail-Closed로 처리한다', () => {
  assert.equal(normalizeLatestScores(null), null);
  assert.equal(normalizeLatestScores(undefined), null);
  assert.equal(normalizeLatestScores([]), null);
  assert.equal(normalizeLatestScores('invalid'), null);
  assert.equal(normalizeLatestScores({ schemaVersion: 'ai-alpha-latest-scores/999' }), null);

  const corrupt = normalizeLatestScores({
    schemaVersion: 'ai-alpha-latest-scores/1',
    asOfDate: '   ',
    track: 'unknown_track',
    holdoutSealed: 'yes',
    shadowOnly: false,
    scores: [
      null,
      { rank: 0, code: '   ' }, // 코드 누락 → 제외
      {
        rank: -3, // 무효 rank → idx+1 폴백
        code: '005930',
        name: 123,
        track: 'dual_ab', // 행 트랙은 stock/etf만 허용
        alphaScore: Number.NaN,
        metaWinProb: 1.2, // 범위 외
        targetWeight: -0.05, // 음수
      },
      {
        rank: 1.5, // 비정수
        code: '000660',
        name: 'SK하이닉스',
        track: 'krx_stock_s',
        alphaScore: Number.POSITIVE_INFINITY,
        metaWinProb: -0.1,
        targetWeight: 2,
      },
    ],
    tracks: {
      evil_track: { trackId: 'evil_track', scores: [] },
      krx_stock_s: {
        trackId: 'krx_etf_e', // 키와 불일치 → 무시
        scores: [],
      },
      krx_etf_e: {
        trackId: 'krx_etf_e',
        horizonDays: 0, // 1 이상 정수 위반
        gate1Passed: 'true',
        status: 'live',
        // 손상된 targetWeights는 전량 현금({})이 아니라 null(유지/미적용)이어야 한다.
        targetWeights: { '069500': Number.NaN },
        regimeProbs: [0.4, Number.NaN, 0.6],
        regimeLabels: ['A', 'B', 'C'],
      },
    },
    ledgerRef: {
      runId: 'run-1',
      signalDate: '2026/12/17', // 잘못된 날짜 형식
      targetExecDate: '2026-12-18',
      stepIndex: -1, // 음수
      intentSealSha256: 'abc',
      inputBarsSnapshotSha256: 'def',
    },
  });

  assert.ok(corrupt !== null);
  assert.equal(corrupt.asOfDate, null);
  assert.equal(corrupt.track, null);
  assert.equal(corrupt.holdoutSealed, null);
  assert.equal(corrupt.shadowOnly, false);
  assert.equal(corrupt.rows.length, 2);
  assert.equal(corrupt.rows[0]?.code, '005930');
  assert.equal(corrupt.rows[0]?.name, null);
  assert.equal(corrupt.rows[0]?.track, null);
  assert.equal(corrupt.rows[0]?.alphaScore, null);
  assert.equal(corrupt.rows[0]?.metaWinProb, null);
  assert.equal(corrupt.rows[0]?.targetWeight, null);
  assert.equal(corrupt.rows[1]?.code, '000660');
  assert.equal(corrupt.rows[1]?.alphaScore, null);
  assert.equal(corrupt.rows[1]?.metaWinProb, null);
  assert.equal(corrupt.rows[1]?.targetWeight, null);

  assert.equal(Object.keys(corrupt.tracks).length, 1);
  assert.equal(corrupt.tracks.krx_stock_s, undefined);
  assert.equal(corrupt.tracks.krx_etf_e?.horizonDays, null);
  assert.equal(corrupt.tracks.krx_etf_e?.gate1Passed, null);
  assert.equal(corrupt.tracks.krx_etf_e?.status, null);
  assert.equal(corrupt.tracks.krx_etf_e?.targetWeights, null);
  assert.deepEqual(corrupt.tracks.krx_etf_e?.regimeProbs, [0.4, null, 0.6]);

  assert.equal(corrupt.ledgerRef, null);
});

test('M2: regimeProbs 무효값이 섞여도 인덱스와 regimeLabels[i] 매핑이 밀리지 않는다', () => {
  const normalized = normalizeLatestScores({
    regimeProbs: [0.6, null, 0.25],
    regimeLabels: ['상승', '횡보', '하락'],
  });
  assert.ok(normalized !== null);
  assert.deepEqual(normalized.regimeProbs, [0.6, null, 0.25]);
  assert.deepEqual(normalized.regimeLabels, ['상승', '횡보', '하락']);
  assert.equal(normalized.regimeLabels[2], '하락');
  assert.equal(normalized.regimeProbs[2], 0.25);

  const mixed = normalizeRegimeProbs([
    undefined,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -0.01,
    1.01,
    '0.5',
    0,
    1,
  ]);
  assert.deepEqual(mixed, [null, null, null, null, null, null, null, 0, 1]);

  // 희소 배열 슬롯 보존
  const sparse: unknown[] = new Array(3);
  sparse[0] = 0.4;
  sparse[2] = 0.6;
  assert.deepEqual(normalizeRegimeProbs(sparse), [0.4, null, 0.6]);
  assert.deepEqual(normalizeRegimeProbs('not-an-array'), []);

  // 라벨 누락 시 인덱스 기반 기본 라벨 채움
  assert.deepEqual(normalizeRegimeLabels(['상승', '', null], 4), ['상승', '레짐 2', '레짐 3', '레짐 4']);
});

test('M3: verified=true 아티팩트에서 gate1Passed true/false/null/undefined 4가지 케이스를 정확히 판정한다', () => {
  const pass = resolveArtifactGate1({ verified: true, gate1Passed: true, oosAuditSummary: null });
  assert.equal(pass.verdict, 'PASS');
  assert.equal(gatePillTone(pass.verdict), 'teal');

  const fail = resolveArtifactGate1({ verified: true, gate1Passed: false, oosAuditSummary: null });
  assert.equal(fail.verdict, 'FAIL');
  assert.equal(gatePillTone(fail.verdict), 'danger');

  const missingNull = resolveArtifactGate1({ verified: true, gate1Passed: null, oosAuditSummary: null });
  assert.equal(missingNull.verdict, '미확인');
  assert.equal(gatePillTone(missingNull.verdict), 'neutral');

  const missingUndef = resolveArtifactGate1({ verified: true, gate1Passed: undefined, oosAuditSummary: {} });
  assert.equal(missingUndef.verdict, '미확인');
  assert.equal(gatePillTone(missingUndef.verdict), 'neutral');

  // 무결성 검증 실패 시 gate1Passed=true여도 미확인
  const unverified = resolveArtifactGate1({ verified: false, gate1Passed: true, oosAuditSummary: null });
  assert.equal(unverified.verdict, '미확인');

  // overallGate1 우선 적용 및 oosAuditSummary.gate1Passed 보조 폴백
  assert.equal(
    resolveArtifactGate1({
      verified: true,
      gate1Passed: null,
      oosAuditSummary: { killCriteria: { overallGate1: 'PASS' } },
    }).verdict,
    'PASS',
  );
  assert.equal(
    resolveArtifactGate1({
      verified: true,
      gate1Passed: null,
      oosAuditSummary: { gate1Passed: false },
    }).verdict,
    'FAIL',
  );
});

test('트랙·상태 라벨 헬퍼가 dual_ab 및 V1 상태를 정확히 변환한다', () => {
  assert.equal(formatTrackLabel('dual_ab'), 'dual_ab (주식+ETF 듀얼)');
  assert.equal(formatTrackLabel('krx_stock_s'), 'krx_stock_s (국내 주식)');
  assert.equal(formatTrackLabel(null), '미제공');
  assert.equal(formatTrackStatusLabel('research_only'), '연구 전용');
  assert.equal(formatTrackStatusLabel('candidate'), '후보');
  assert.equal(formatTrackStatusLabel('paper_probation'), '모의 관측');
  assert.equal(formatTrackStatusLabel(null), '미제공');
});
