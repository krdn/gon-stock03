/**
 * Phase 3 PR-3A 단위·계약·보안 회귀 테스트 (`tests/ai-alpha-p3a-forward-paper-and-hardening.test.ts`).
 *
 * 검증 범위:
 * - A. 무주문 전진검증(`alpha-forward-paper`) AI Alpha 3트랙(`krx_stock_s`, `krx_etf_e`, `dual_ab`) 해시체인 등록·Intent/Settlement(raw 시가)·변조 탐지·하위 호환
 * - A. `latest-scores.json` 확정 생산자 스키마(`ai-alpha-latest-scores/1`) 및 원자적 쓰기·심링크/경로 탈출/NaN/Infinity Fail-Closed
 * - B. PR #508 M-1: Holdout 1회성 마커가 `--out-path`가 아닌 정규 `aiAlphaDir`에 고정(다른 `--out-path` 우회 차단)
 * - B. PR #508 M-2: 아티팩트/WFO 메타/웨어하우스 사전 검증 실패 시 마커 미소진
 * - B. PR #508 M-3: `ai-alpha-store` 캐시/응답 객체 재귀 동결(외부 변이 불변성)
 * - B. PR #508 M-4: `GON_AI_ALPHA_DIR=""`·공백 문자열 서버/Arena CLI/전진검증 배치 CLI 단일 공용 헬퍼 일원화
 * - C. PR #497 이월: `server/research/datasets.ts` `attribution` 누락/빈 집합 Fail-Closed
 * - C. PR #497 이월: `server/http.ts` ↔ `server/autopilot/signal-book.ts` 후보 진입 가드 단일 공용 규칙 통일
 *
 * 안전 불변식: 모든 파일·마커·DB는 `os.tmpdir()` 격리 경로에서만 생성하며 `finally`에서 정리한다.
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  HOLDOUT_ONCE_MARKER_FILENAME,
  acquireHoldoutOnceMarker,
  assertWarehouseDbPreflight,
  parseCliArgs,
  resolveHoldoutMarkerPath,
  runArena,
} from '../scripts/run-ai-alpha-arena.ts';
import {
  ForwardDailyBatchError,
  assertAiAlphaSnapshotMatchesSignalDate,
  buildLatestScoresLedgerRefForIntent,
  extractAiAlphaIntentsFromSnapshot,
  loadAiAlphaLatestScoresInputFile,
  parseAlphaForwardPaperDailyCliArgs,
  resolveBatchAiAlphaDir,
} from '../scripts/run-alpha-forward-paper-daily.ts';
import { isAutopilotArmableStudioCandidate } from '../server/autopilot/signal-book.ts';
import {
  AI_ALPHA_LATEST_SCORES_FILENAME,
  AiAlphaStorePathError,
  clearAiAlphaStoreCache,
  getAiAlphaStoreCacheStats,
  readAiAlphaArtifactsView,
  readAiAlphaHeadToHeadView,
  readAiAlphaLatestScoresView,
  resolveAiAlphaDirInput,
  resolveDefaultAiAlphaDir,
  writeAiAlphaLatestScoresAtomic,
} from '../server/research/ai-alpha-store.ts';
import { inspectForwardPaperVerification } from '../server/research/datasets.ts';
import { krxTradingDates } from '../shared/krx-calendar.ts';
import {
  AI_ALPHA_LATEST_SCORES_SCHEMA,
  ArtifactValidationError,
  canonicalizeArtifactBody,
  computeArtifactId,
  parseAiAlphaArtifactV1,
  validateAiAlphaLatestScoresSnapshot,
  type AiAlphaLatestScoresSnapshotV1,
} from '../shared/quant/ai-alpha/index.ts';
import type { ResearchDailyBar } from '../shared/research/alpha-2024-2026-types.ts';
import {
  bootstrapForwardPaperRun,
  stepForwardPaperDay,
  toIsoCalendarDate,
} from '../shared/research/alpha-forward-paper-engine.ts';
import {
  FORWARD_CHAIN_FILENAME,
  verifyForwardPaperChain,
} from '../shared/research/alpha-forward-paper-ledger.ts';
import {
  FORWARD_AI_ALPHA_PORTFOLIO_IDS,
  ForwardPaperError,
  buildDualAbTargetWeights,
  freezeAlphaForwardPaperConfig,
  normalizeAiAlphaTargetWeights,
  type ForwardAiAlphaTrackRegistration,
  type ForwardSymbolBarBundle,
} from '../shared/research/alpha-forward-paper-types.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const FIXTURE_PATH = resolve(REPO_ROOT, 'tests', 'fixtures', 'ai-alpha-golden-sample.json');

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function buildSyntheticBars(
  ymdDates: readonly string[],
  gen: (idx: number, ymd: string) => { open: number; close: number; high?: number; low?: number; volume?: number },
): ResearchDailyBar[] {
  return ymdDates.map((ymd, idx) => {
    const g = gen(idx, ymd);
    const vol = g.volume ?? 500_000;
    const hi = g.high ?? Math.max(g.open, g.close) + 100;
    const lo = g.low ?? Math.max(100, Math.min(g.open, g.close) - 100);
    return {
      date: ymd,
      open: g.open,
      high: hi,
      low: lo,
      close: g.close,
      volume: vol,
      tradingValue: g.close * vol,
    };
  });
}

function createFixtureUniverse() {
  const allDatesYmd = krxTradingDates('2026-01-02', '2026-12-09');
  const evalStartIdx = 135;
  const specs: Array<{
    code: string;
    name: string;
    instrumentKind: 'stock' | 'etf';
    startPrice: number;
    drift: number;
  }> = [
    { code: '069500', name: 'KODEX 200', instrumentKind: 'etf', startPrice: 32_000, drift: 0.002 },
    { code: '360750', name: 'TIGER 미국S&P500', instrumentKind: 'etf', startPrice: 18_000, drift: 0.0022 },
    { code: '411060', name: 'ACE KRX금현물', instrumentKind: 'etf', startPrice: 15_000, drift: 0.0018 },
    { code: '005930', name: '삼성전자', instrumentKind: 'stock', startPrice: 60_000, drift: 0.0025 },
    { code: '000660', name: 'SK하이닉스', instrumentKind: 'stock', startPrice: 140_000, drift: 0.0024 },
  ];

  const symbols = new Map<string, ForwardSymbolBarBundle>();
  for (const sp of specs) {
    const bars = buildSyntheticBars(allDatesYmd, (idx) => {
      const wave = idx % 2 === 0 ? 1.005 : 0.996;
      const close = Math.max(1_000, Math.round((sp.startPrice * Math.pow(1 + sp.drift, idx) * wave) / 100) * 100);
      const open = Math.max(1_000, close - 200);
      return { open, close };
    });
    symbols.set(sp.code, {
      code: sp.code,
      name: sp.name,
      instrumentKind: sp.instrumentKind,
      rawBars: bars,
      adjustedBars: bars,
    });
  }

  return {
    allDatesYmd,
    evalStartIdx,
    t0Iso: toIsoCalendarDate(allDatesYmd[evalStartIdx]!),
    t1Iso: toIsoCalendarDate(allDatesYmd[evalStartIdx + 1]!),
    t2Iso: toIsoCalendarDate(allDatesYmd[evalStartIdx + 2]!),
    symbols,
    sliceUpTo(idx: number): Map<string, ForwardSymbolBarBundle> {
      const maxYmd = allDatesYmd[idx]!;
      const out = new Map<string, ForwardSymbolBarBundle>();
      for (const [code, b] of symbols.entries()) {
        out.set(code, {
          ...b,
          rawBars: b.rawBars.filter((x) => x.date <= maxYmd),
          adjustedBars: b.adjustedBars.filter((x) => x.date <= maxYmd),
        });
      }
      return out;
    },
  };
}

function makeSampleTracks(): readonly ForwardAiAlphaTrackRegistration[] {
  return [
    {
      trackId: 'krx_stock_s',
      artifactId: 'art-stock-v1-sha256',
      datasetDigest: 'digest-20261217-s',
      horizonDays: 10,
      gate1Passed: false, // Gate 1 미통과 research_only 상태에서도 무주문 전진검증 허용
      status: 'research_only',
      shadowOnly: true,
    },
    {
      trackId: 'krx_etf_e',
      artifactId: 'art-etf-v1-sha256',
      datasetDigest: 'digest-20261217-e',
      horizonDays: 10,
      gate1Passed: false,
      status: 'research_only',
      shadowOnly: true,
    },
    {
      trackId: 'dual_ab',
      artifactId: 'art-dual-ab-v1-sha256',
      datasetDigest: 'digest-20261217-ab',
      horizonDays: 10,
      gate1Passed: false,
      status: 'research_only',
      shadowOnly: true,
      weightShareA: 0.5,
      weightShareB: 0.5,
    },
  ];
}

function makeValidLatestScoresSnapshot(asOfDate = '2026-07-24'): AiAlphaLatestScoresSnapshotV1 {
  return {
    schemaVersion: AI_ALPHA_LATEST_SCORES_SCHEMA,
    asOfDate,
    generatedAt: `${asOfDate}T18:20:00+09:00`,
    track: 'dual_ab',
    artifactId: 'art-dual-ab-v1-sha256',
    datasetDigest: 'digest-20261217-ab',
    holdoutSealed: true,
    shadowOnly: true,
    regimeProbs: [0.65, 0.25, 0.1],
    regimeLabels: ['상승/저변동', '횡보', '하락/고변동'],
    scores: [
      {
        rank: 1,
        code: '005930',
        name: '삼성전자',
        track: 'krx_stock_s',
        alphaScore: 1.42,
        metaWinProb: 0.61,
        targetWeight: 0.5,
      },
      {
        rank: 2,
        code: '069500',
        name: 'KODEX 200',
        track: 'krx_etf_e',
        alphaScore: 0.88,
        metaWinProb: 0.57,
        targetWeight: 0.5,
      },
    ],
    tracks: {
      krx_stock_s: {
        trackId: 'krx_stock_s',
        portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_stock_s,
        artifactId: 'art-stock-v1-sha256',
        datasetDigest: 'digest-20261217-s',
        horizonDays: 10,
        gate1Passed: false,
        status: 'research_only',
        shadowOnly: true,
        regimeProbs: [0.65, 0.25, 0.1],
        regimeLabels: ['상승/저변동', '횡보', '하락/고변동'],
        targetWeights: { '005930': 0.6, '000660': 0.4 },
        scores: [
          {
            rank: 1,
            code: '005930',
            name: '삼성전자',
            track: 'krx_stock_s',
            alphaScore: 1.42,
            metaWinProb: 0.61,
            targetWeight: 0.6,
          },
          {
            rank: 2,
            code: '000660',
            name: 'SK하이닉스',
            track: 'krx_stock_s',
            alphaScore: 1.05,
            metaWinProb: 0.55,
            targetWeight: 0.4,
          },
        ],
      },
      krx_etf_e: {
        trackId: 'krx_etf_e',
        portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_etf_e,
        artifactId: 'art-etf-v1-sha256',
        datasetDigest: 'digest-20261217-e',
        horizonDays: 10,
        gate1Passed: false,
        status: 'research_only',
        shadowOnly: true,
        regimeProbs: [0.65, 0.25, 0.1],
        regimeLabels: ['상승/저변동', '횡보', '하락/고변동'],
        targetWeights: { '069500': 1.0 },
        scores: [
          {
            rank: 1,
            code: '069500',
            name: 'KODEX 200',
            track: 'krx_etf_e',
            alphaScore: 0.88,
            metaWinProb: 0.57,
            targetWeight: 1.0,
          },
        ],
      },
      dual_ab: {
        trackId: 'dual_ab',
        portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.dual_ab,
        artifactId: 'art-dual-ab-v1-sha256',
        datasetDigest: 'digest-20261217-ab',
        horizonDays: 10,
        gate1Passed: false,
        status: 'research_only',
        shadowOnly: true,
        regimeProbs: [0.65, 0.25, 0.1],
        regimeLabels: ['상승/저변동', '횡보', '하락/고변동'],
        targetWeights: { '005930': 0.3, '000660': 0.2, '069500': 0.5 },
        scores: [
          {
            rank: 1,
            code: '005930',
            name: '삼성전자',
            track: 'krx_stock_s',
            alphaScore: 1.42,
            metaWinProb: 0.61,
            targetWeight: 0.3,
          },
          {
            rank: 2,
            code: '069500',
            name: 'KODEX 200',
            track: 'krx_etf_e',
            alphaScore: 0.88,
            metaWinProb: 0.57,
            targetWeight: 0.5,
          },
        ],
      },
    },
  };
}

function makeSignedArtifactForTrack(track: 'krx_stock_s' | 'krx_etf_e') {
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as { artifactRawJson: string };
  const obj = JSON.parse(fixture.artifactRawJson) as Record<string, unknown>;
  obj.track = track;
  obj.horizonDays = 10;
  const parsedBody = parseAiAlphaArtifactV1({ ...obj, artifactId: '0'.repeat(64) });
  const bodyJson = canonicalizeArtifactBody(parsedBody);
  const artifactId = computeArtifactId(parsedBody);
  // canonicalizeArtifactBody는 `{...}` 본문(artifactId 제외)을 반환하므로 원문 JSON에 artifactId를 삽입한다.
  const rawJson = `{"artifactId":${JSON.stringify(artifactId)},${bodyJson.slice(1)}`;
  const artifact = parseAiAlphaArtifactV1(JSON.parse(rawJson));
  return { rawJson, artifact };
}

test('A-1: AI Alpha 3트랙 해시체인 등록·research_only 허용·dual_ab 자동 파생·raw 시가 정산·하위 호환·변조 탐지', () => {
  // 1) 미등록 시 configFreezeSha256에 aiAlphaTracks 키 미포함(하위 호환)
  const defaultFreeze = freezeAlphaForwardPaperConfig();
  assert.equal('aiAlphaTracks' in defaultFreeze.config, false);

  // 2) shadowOnly !== true 거부
  assert.throws(
    () =>
      freezeAlphaForwardPaperConfig({
        aiAlphaTracks: [
          {
            ...makeSampleTracks()[0]!,
            shadowOnly: false as unknown as true,
          },
        ],
      }),
    ForwardPaperError,
  );

  // 3) 비중 검증 헬퍼 Fail-Closed
  assert.throws(() => normalizeAiAlphaTargetWeights({ '005930': Number.NaN }, 'w'), ForwardPaperError);
  assert.throws(() => normalizeAiAlphaTargetWeights({ '005930': Number.POSITIVE_INFINITY }, 'w'), ForwardPaperError);
  assert.throws(() => normalizeAiAlphaTargetWeights({ '005930': -0.1 }, 'w'), ForwardPaperError);
  assert.throws(() => normalizeAiAlphaTargetWeights({ '005930': 0.6, '000660': 0.5 }, 'w'), ForwardPaperError);
  assert.deepEqual(
    buildDualAbTargetWeights({ '005930': 0.6, '000660': 0.4 }, { '069500': 1.0 }, 0.5, 0.5),
    { '000660': 0.2, '005930': 0.3, '069500': 0.5 },
  );

  const tmpDir = makeTempDir('p3a-fp-');
  try {
    const u = createFixtureUniverse();
    const tracks = makeSampleTracks();
    const t1Raw005930 = u.symbols.get('005930')!.rawBars[u.evalStartIdx + 1]!;
    const t1Raw069500 = u.symbols.get('069500')!.rawBars[u.evalStartIdx + 1]!;

    // T_0: krx_stock_s + krx_etf_e만 전달 -> dual_ab 50/50 자동 파생 봉인
    const boot = bootstrapForwardPaperRun({
      ledgerDir: tmpDir,
      runId: 'run-p3a-ai-3track',
      startedDate: u.t0Iso,
      recordedAtIso: `${u.t0Iso}T18:20:00+09:00`,
      configInput: {
        aiAlphaTracks: tracks,
        stock2022Top40Codes: ['005930', '000660'],
        etfFull1x110Codes: ['069500', '360750', '411060'],
        pensionEligibleSpot98Codes: ['069500', '360750', '411060'],
        slippageTiersBps: [5, 10],
      },
      initialSymbolsByCode: u.sliceUpTo(u.evalStartIdx),
      aiAlphaAsOfDate: u.t0Iso,
      aiAlphaIntents: {
        krx_stock_s: {
          trackId: 'krx_stock_s',
          portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_stock_s,
          artifactId: 'art-stock-v1-sha256',
          datasetDigest: 'digest-20261217-s',
          status: 'research_only',
          gate1Passed: false,
          shadowOnly: true,
          targetWeights: { '005930': 0.5 },
        },
        krx_etf_e: {
          trackId: 'krx_etf_e',
          portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_etf_e,
          artifactId: 'art-etf-v1-sha256',
          datasetDigest: 'digest-20261217-e',
          status: 'research_only',
          gate1Passed: false,
          shadowOnly: true,
          targetWeights: { '069500': 0.8 },
        },
      },
    });

    assert.ok(boot.initialIntentRecord);
    const sealedAi = boot.initialIntentRecord.payload.aiAlphaIntents;
    assert.ok(sealedAi);
    assert.equal(sealedAi.krx_stock_s?.status, 'research_only');
    assert.equal(sealedAi.krx_stock_s?.gate1Passed, false);
    assert.equal(sealedAi.krx_stock_s?.shadowOnly, true);
    assert.deepEqual(sealedAi.dual_ab?.targetWeights, { '005930': 0.25, '069500': 0.4 });

    // T_1: Phase 0 사전 검증 부정 케이스 모두 원장 체인 길이 불변(0줄 추가) 검증 (MN-8 / MJ-1)
    const chainPath = join(tmpDir, FORWARD_CHAIN_FILENAME);
    const countChainLines = () =>
      readFileSync(chainPath, 'utf8')
        .split('\n')
        .filter((line) => line.length > 0).length;
    const linesBeforeRejections = countChainLines();

    const phase0InvalidCases: Array<{
      readonly label: string;
      readonly aiAlphaAsOfDate?: string;
      readonly aiAlphaIntents?: Parameters<typeof stepForwardPaperDay>[0]['aiAlphaIntents'];
    }> = [
      {
        label: 'artifactId 불일치',
        aiAlphaIntents: {
          krx_stock_s: {
            trackId: 'krx_stock_s',
            portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_stock_s,
            artifactId: 'wrong-artifact-id',
            datasetDigest: 'digest-20261217-s',
            status: 'research_only',
            gate1Passed: false,
            shadowOnly: true,
            targetWeights: {},
          },
        },
      },
      {
        label: 'shadowOnly=false',
        aiAlphaIntents: {
          krx_stock_s: {
            trackId: 'krx_stock_s',
            portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_stock_s,
            artifactId: 'art-stock-v1-sha256',
            datasetDigest: 'digest-20261217-s',
            status: 'research_only',
            gate1Passed: false,
            shadowOnly: false as unknown as true,
            targetWeights: {},
          },
        },
      },
      {
        label: 'NaN 비중',
        aiAlphaIntents: {
          krx_stock_s: {
            trackId: 'krx_stock_s',
            portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_stock_s,
            artifactId: 'art-stock-v1-sha256',
            datasetDigest: 'digest-20261217-s',
            status: 'research_only',
            gate1Passed: false,
            shadowOnly: true,
            targetWeights: { '005930': Number.NaN },
          },
        },
      },
      {
        label: '과거 asOfDate(stale)',
        aiAlphaAsOfDate: u.t0Iso,
      },
      {
        label: '미래 asOfDate(look-ahead)',
        aiAlphaIntents: {
          krx_stock_s: {
            trackId: 'krx_stock_s',
            portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_stock_s,
            artifactId: 'art-stock-v1-sha256',
            datasetDigest: 'digest-20261217-s',
            status: 'research_only',
            gate1Passed: false,
            shadowOnly: true,
            asOfDate: u.t2Iso,
            targetWeights: {},
          },
        },
      },
      {
        label: 'R2-2 asOfDate 생략 차단(인텐트 전달)',
        aiAlphaIntents: {
          krx_stock_s: {
            trackId: 'krx_stock_s',
            portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_stock_s,
            artifactId: 'art-stock-v1-sha256',
            datasetDigest: 'digest-20261217-s',
            status: 'research_only',
            gate1Passed: false,
            shadowOnly: true,
            targetWeights: {},
          },
        },
      },
      {
        label: 'R2-2 asOfDate 및 격리사유 동시 생략 차단(인텐트 미전달)',
      },
    ];
    for (const tc of phase0InvalidCases) {
      assert.throws(
        () =>
          stepForwardPaperDay({
            ledgerDir: tmpDir,
            evalDate: u.t1Iso,
            recordedAtIso: `${u.t1Iso}T18:20:00+09:00`,
            symbolsByCode: u.sliceUpTo(u.evalStartIdx + 1),
            aiAlphaAsOfDate: tc.aiAlphaAsOfDate,
            aiAlphaIntents: tc.aiAlphaIntents,
          }),
        ForwardPaperError,
        `${tc.label} 거부 실패`,
      );
      assert.equal(countChainLines(), linesBeforeRejections, `${tc.label} 거부 후 체인 길이가 변함`);
    }

    // T_1: 정상 raw 시가 정산 + 전량 현금 인텐트 봉인
    const r1 = stepForwardPaperDay({
      ledgerDir: tmpDir,
      evalDate: u.t1Iso,
      recordedAtIso: `${u.t1Iso}T18:20:00+09:00`,
      symbolsByCode: u.sliceUpTo(u.evalStartIdx + 1),
      aiAlphaAsOfDate: u.t1Iso,
      aiAlphaIntents: {
        krx_stock_s: {
          trackId: 'krx_stock_s',
          portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_stock_s,
          artifactId: 'art-stock-v1-sha256',
          datasetDigest: 'digest-20261217-s',
          status: 'research_only',
          gate1Passed: false,
          shadowOnly: true,
          targetWeights: {},
        },
        krx_etf_e: {
          trackId: 'krx_etf_e',
          portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_etf_e,
          artifactId: 'art-etf-v1-sha256',
          datasetDigest: 'digest-20261217-e',
          status: 'research_only',
          gate1Passed: false,
          shadowOnly: true,
          targetWeights: {},
        },
      },
    });
    assert.equal(r1.status, 'SETTLED_AND_SEALED');
    assert.ok(r1.settlementRecord);
    // 기존 10종 요약 계약 유지
    assert.equal(r1.settlementRecord.payload.summaries10bp.length, 10);
    const aiSett = r1.settlementRecord.payload.aiAlphaSettlements;
    assert.ok(aiSett);
    const stockBuy5 = aiSett.krx_stock_s?.trades.find((t) => t.slippageBps === 5 && t.side === 'buy');
    const etfBuy5 = aiSett.krx_etf_e?.trades.find((t) => t.slippageBps === 5 && t.side === 'buy');
    assert.ok(stockBuy5 && stockBuy5.qty > 0);
    assert.equal(stockBuy5.rawOpenPrice, t1Raw005930.open);
    assert.ok(etfBuy5 && etfBuy5.qty > 0);
    assert.equal(etfBuy5.rawOpenPrice, t1Raw069500.open);
    assert.ok((aiSett.dual_ab?.trades.length ?? 0) >= 4); // 2종목 × 2티어(5/10bp)

    // T_2: 전량 매도 정산 (주식 매도세 20bp > 0, ETF 매도세 0bp === 0)
    const r2 = stepForwardPaperDay({
      ledgerDir: tmpDir,
      evalDate: u.t2Iso,
      recordedAtIso: `${u.t2Iso}T18:20:00+09:00`,
      symbolsByCode: u.sliceUpTo(u.evalStartIdx + 2),
      aiAlphaAsOfDate: u.t2Iso,
    });
    assert.equal(r2.status, 'SETTLED_AND_SEALED');
    const aiSett2 = r2.settlementRecord?.payload.aiAlphaSettlements;
    const stockSell10 = aiSett2?.krx_stock_s?.trades.find((t) => t.slippageBps === 10 && t.side === 'sell');
    const etfSell10 = aiSett2?.krx_etf_e?.trades.find((t) => t.slippageBps === 10 && t.side === 'sell');
    assert.ok(stockSell10 && stockSell10.taxWon > 0);
    assert.ok(etfSell10 && etfSell10.taxWon === 0);

    // 해시체인 검증 통과 + 상태 복원 확인
    const verifiedOk = verifyForwardPaperChain(tmpDir);
    assert.equal(verifiedOk.valid, true);
    assert.ok(verifiedOk.state?.aiAlphaPortfolios10bp?.krx_stock_s);
    assert.ok(verifiedOk.state?.aiAlphaPortfolios10bp?.dual_ab);

    // PR #510 MN-8: RUN_BOOTSTRAPPED가 아닌 실제 INTENT_SEALED / SETTLEMENT_SEALED 라인을 특정 변조해 HASH_TAMPER_DETECTED 직접 증명
    const originalChainRaw = readFileSync(chainPath, 'utf8');
    const originalLines = originalChainRaw.trimEnd().split('\n');
    const intentLineIdx = originalLines.findIndex(
      (line) => JSON.parse(line).recordType === 'INTENT_SEALED',
    );
    const settlementLineIdx = originalLines.findIndex(
      (line) => JSON.parse(line).recordType === 'SETTLEMENT_SEALED',
    );
    assert.ok(intentLineIdx > 0, 'INTENT_SEALED 라인 존재 필요');
    assert.ok(settlementLineIdx > 0, 'SETTLEMENT_SEALED 라인 존재 필요');

    // (1) INTENT_SEALED.aiAlphaIntents 변조
    const intentObj = JSON.parse(originalLines[intentLineIdx]!) as {
      seq: number;
      payload: { aiAlphaIntents: { krx_stock_s: { artifactId: string } } };
    };
    const tamperedIntentLines = [...originalLines];
    tamperedIntentLines[intentLineIdx] = originalLines[intentLineIdx]!.replace(
      intentObj.payload.aiAlphaIntents.krx_stock_s.artifactId,
      'art-stock-v1-sha25X',
    );
    assert.notEqual(tamperedIntentLines[intentLineIdx], originalLines[intentLineIdx]);
    writeFileSync(chainPath, `${tamperedIntentLines.join('\n')}\n`, 'utf8');
    const verifiedBadIntent = verifyForwardPaperChain(tmpDir);
    assert.equal(verifiedBadIntent.valid, false);
    assert.equal(verifiedBadIntent.errorCode, 'HASH_TAMPER_DETECTED');
    assert.equal(verifiedBadIntent.tamperedSeq, intentObj.seq);

    // (2) SETTLEMENT_SEALED.aiAlphaSettlements 변조
    const settObj = JSON.parse(originalLines[settlementLineIdx]!) as {
      seq: number;
      payload: { aiAlphaSettlements: { krx_stock_s: { artifactId: string } } };
    };
    const tamperedSettLines = [...originalLines];
    tamperedSettLines[settlementLineIdx] = originalLines[settlementLineIdx]!.replace(
      settObj.payload.aiAlphaSettlements.krx_stock_s.artifactId,
      'art-stock-v1-sha25Y',
    );
    assert.notEqual(tamperedSettLines[settlementLineIdx], originalLines[settlementLineIdx]);
    writeFileSync(chainPath, `${tamperedSettLines.join('\n')}\n`, 'utf8');
    const verifiedBadSett = verifyForwardPaperChain(tmpDir);
    assert.equal(verifiedBadSett.valid, false);
    assert.equal(verifiedBadSett.errorCode, 'HASH_TAMPER_DETECTED');
    assert.equal(verifiedBadSett.tamperedSeq, settObj.seq);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('A-2: latest-scores.json 생산자 스키마 검증·원자적 쓰기·심링크/경로 탈출/NaN/Infinity Fail-Closed', () => {
  const tmpDir = makeTempDir('p3a-scores-');
  const outsideDir = makeTempDir('p3a-outside-');
  clearAiAlphaStoreCache();
  try {
    const valid = makeValidLatestScoresSnapshot();
    const written = writeAiAlphaLatestScoresAtomic(tmpDir, valid);
    assert.equal(written.filePath, join(tmpDir, AI_ALPHA_LATEST_SCORES_FILENAME));
    assert.ok(written.bytes > 0);
    // 임시 파일 잔존 0건
    assert.equal(readdirSync(tmpDir).filter((f) => f.endsWith('.tmp')).length, 0);

    const view = readAiAlphaLatestScoresView(tmpDir);
    assert.equal(view.available, true);
    assert.equal(view.snapshot?.schemaVersion, AI_ALPHA_LATEST_SCORES_SCHEMA);
    assert.equal(view.snapshot?.asOfDate, '2026-07-24');
    assert.equal(view.snapshot?.datasetDigest, 'digest-20261217-ab');
    assert.equal(view.snapshot?.artifactId, 'art-dual-ab-v1-sha256');

    // extractAiAlphaIntentsFromSnapshot
    const intents = extractAiAlphaIntentsFromSnapshot(valid);
    assert.deepEqual(Object.keys(intents).sort(), ['dual_ab', 'krx_etf_e', 'krx_stock_s']);

    // NaN / Infinity / shadowOnly=false / 비중 합 초과 / 필수 메타 누락 Fail-Closed
    assert.throws(
      () =>
        writeAiAlphaLatestScoresAtomic(tmpDir, {
          ...valid,
          scores: [{ ...valid.scores[0]!, alphaScore: Number.NaN }],
        }),
      ArtifactValidationError,
    );
    assert.throws(
      () =>
        validateAiAlphaLatestScoresSnapshot({
          ...valid,
          regimeProbs: [Number.POSITIVE_INFINITY, 0.5],
        }),
      ArtifactValidationError,
    );
    assert.throws(
      () =>
        validateAiAlphaLatestScoresSnapshot({
          ...valid,
          shadowOnly: false,
        }),
      ArtifactValidationError,
    );
    assert.throws(
      () =>
        validateAiAlphaLatestScoresSnapshot({
          ...valid,
          datasetDigest: '   ',
        }),
      ArtifactValidationError,
    );
    assert.throws(
      () =>
        validateAiAlphaLatestScoresSnapshot({
          ...valid,
          tracks: {
            ...valid.tracks,
            krx_stock_s: {
              ...valid.tracks.krx_stock_s!,
              targetWeights: { '005930': 0.7, '000660': 0.5 },
            },
          },
        }),
      ArtifactValidationError,
    );

    // 심링크 루트 거부
    const symRoot = join(outsideDir, 'sym-root');
    symlinkSync(tmpDir, symRoot);
    assert.throws(() => writeAiAlphaLatestScoresAtomic(symRoot, valid), AiAlphaStorePathError);

    // 경로 탈출 거부 (path.join은 '..'를 정규화하므로 원시 문자열을 전달)
    assert.throws(() => writeAiAlphaLatestScoresAtomic(`${tmpDir}/../escape`, valid), AiAlphaStorePathError);

    // 대상 latest-scores.json이 심링크일 때 거부
    const symTargetDir = makeTempDir('p3a-symtarget-');
    try {
      const targetOutside = join(outsideDir, 'victim.json');
      writeFileSync(targetOutside, 'original', 'utf8');
      symlinkSync(targetOutside, join(symTargetDir, AI_ALPHA_LATEST_SCORES_FILENAME));
      assert.throws(() => writeAiAlphaLatestScoresAtomic(symTargetDir, valid), AiAlphaStorePathError);
      assert.equal(readFileSync(targetOutside, 'utf8'), 'original');
      assert.equal(lstatSync(join(symTargetDir, AI_ALPHA_LATEST_SCORES_FILENAME)).isSymbolicLink(), true);
    } finally {
      rmSync(symTargetDir, { recursive: true, force: true });
    }

    // 입력 파일 심링크 거부
    const symInput = join(outsideDir, 'sym-input.json');
    symlinkSync(join(tmpDir, AI_ALPHA_LATEST_SCORES_FILENAME), symInput);
    assert.throws(() => loadAiAlphaLatestScoresInputFile(symInput), /일반 파일/);
    assert.equal(
      loadAiAlphaLatestScoresInputFile(join(tmpDir, AI_ALPHA_LATEST_SCORES_FILENAME)).asOfDate,
      '2026-07-24',
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('B (M-1 & M-2): Holdout 마커는 aiAlphaDir 고정(다른 --out-path 우회 차단) 및 사전 검증 실패 시 미소진', () => {
  const aiDir = makeTempDir('p3a-arena-ai-');
  const outDirA = makeTempDir('p3a-arena-out-a-');
  const outDirB = makeTempDir('p3a-arena-out-b-');
  const outsideDir = makeTempDir('p3a-arena-outside-');
  try {
    const markerPath = resolveHoldoutMarkerPath(aiDir);
    assert.equal(markerPath, join(aiDir, HOLDOUT_ONCE_MARKER_FILENAME));
    const missingDb = join(aiDir, 'does-not-exist.sqlite');

    // M-2 (a): 아티팩트 부재로 실패 시 마커 미소진
    assert.throws(() =>
      runArena([
        '--allow-holdout-once',
        '--from',
        '2025-10-13',
        '--to',
        '2025-10-14',
        '--ai-alpha-dir',
        aiDir,
        '--db-path',
        missingDb,
        '--out-path',
        join(outDirA, 'h2h.json'),
      ]),
    );
    assert.equal(existsSync(markerPath), false);
    assert.equal(existsSync(join(outDirA, HOLDOUT_ONCE_MARKER_FILENAME)), false);

    // M-2 (b): 아티팩트 + WFO 메타는 유효하나 웨어하우스 DB 누락으로 실패 시 마커 미소진
    const artifactsDir = join(aiDir, 'artifacts');
    mkdirSync(artifactsDir, { recursive: true });
    const stock = makeSignedArtifactForTrack('krx_stock_s');
    const etf = makeSignedArtifactForTrack('krx_etf_e');
    writeFileSync(join(artifactsDir, 'ai-alpha-v1-krx_stock_s-h10.artifact.json'), stock.rawJson, 'utf8');
    writeFileSync(join(artifactsDir, 'ai-alpha-v1-krx_etf_e-h10.artifact.json'), etf.rawJson, 'utf8');
    const makeWfo = (track: 'krx_stock_s' | 'krx_etf_e', datasetDigest: string) =>
      JSON.stringify({
        track,
        horizonDays: 10,
        datasetDigest,
        holdoutSealed: true,
        folds: [],
        foldIdByDate: {},
        scoresByDate: {},
      });
    writeFileSync(join(aiDir, 'wfo-oos-scores-krx_stock_s-h10.json'), makeWfo('krx_stock_s', stock.artifact.datasetDigest), 'utf8');
    writeFileSync(join(aiDir, 'wfo-oos-scores-krx_etf_e-h10.json'), makeWfo('krx_etf_e', etf.artifact.datasetDigest), 'utf8');

    assert.throws(
      () =>
        runArena([
          '--allow-holdout-once',
          '--from',
          '2025-10-13',
          '--to',
          '2025-10-14',
          '--ai-alpha-dir',
          aiDir,
          '--db-path',
          missingDb,
          '--out-path',
          join(outDirA, 'h2h.json'),
        ]),
      /WAREHOUSE_DB_MISSING/,
    );
    assert.equal(existsSync(markerPath), false);

    // M-2 (c): 빈 SQLite(필수 테이블 누락) 실패 시 마커 미소진
    const emptyDb = join(outsideDir, 'empty.sqlite');
    const dbInit = new DatabaseSync(emptyDb);
    dbInit.close();
    assert.throws(() => assertWarehouseDbPreflight(emptyDb), /WAREHOUSE_DB_SCHEMA_INVALID/);

    // M-2 (d): 심링크 DB 거부
    const symDb = join(outsideDir, 'sym.sqlite');
    symlinkSync(emptyDb, symDb);
    assert.throws(() => assertWarehouseDbPreflight(symDb), /WAREHOUSE_DB_UNSAFE/);

    // M-1: 유효한 최소 테이블 DB에서 1회 마커 획득 후, 다른 --out-path(outDirB)로 재시도해도 HOLDOUT_ALREADY_EVALUATED 차단
    const validDb = join(outsideDir, 'valid-min.sqlite');
    const dbValid = new DatabaseSync(validDb);
    dbValid.exec('CREATE TABLE pit_daily_bars_dual (date TEXT, code TEXT);');
    dbValid.exec('CREATE TABLE pit_universe_membership (as_of_quarter TEXT, track TEXT, code TEXT);');
    dbValid.close();

    acquireHoldoutOnceMarker(aiDir, {
      fromIso: '2025-10-13',
      toIso: '2025-10-14',
      outPath: join(outDirA, 'h2h.json'),
    });
    assert.equal(existsSync(markerPath), true);

    assert.throws(
      () =>
        runArena([
          '--allow-holdout-once',
          '--from',
          '2025-10-13',
          '--to',
          '2025-10-14',
          '--ai-alpha-dir',
          aiDir,
          '--db-path',
          validDb,
          '--out-path',
          join(outDirB, 'h2h-bypass.json'),
        ]),
      /HOLDOUT_ALREADY_EVALUATED/,
    );
    assert.equal(existsSync(join(outDirB, HOLDOUT_ONCE_MARKER_FILENAME)), false);

    // M-1: 심링크 markerDir 거부
    const symAiDir = join(outsideDir, 'sym-ai');
    symlinkSync(aiDir, symAiDir);
    assert.throws(
      () =>
        acquireHoldoutOnceMarker(symAiDir, {
          fromIso: '2025-10-13',
          toIso: '2025-10-14',
          outPath: join(outDirA, 'h2h.json'),
        }),
      AiAlphaStorePathError,
    );
  } finally {
    rmSync(aiDir, { recursive: true, force: true });
    rmSync(outDirA, { recursive: true, force: true });
    rmSync(outDirB, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('B (M-3): ai-alpha-store 캐시·응답 객체 재귀 동결(외부 변이 차단)', () => {
  const aiDir = makeTempDir('p3a-freeze-');
  clearAiAlphaStoreCache();
  try {
    writeAiAlphaLatestScoresAtomic(aiDir, makeValidLatestScoresSnapshot());
    writeFileSync(
      join(aiDir, 'head-to-head-latest.json'),
      JSON.stringify({ schemaVersion: 'ai-alpha-head-to-head/1', nested: { arr: [1, 2, 3] } }),
      'utf8',
    );
    const artifactsDir = join(aiDir, 'artifacts');
    mkdirSync(artifactsDir, { recursive: true });
    const stock = makeSignedArtifactForTrack('krx_stock_s');
    writeFileSync(join(artifactsDir, 'stock.artifact.json'), stock.rawJson, 'utf8');

    const scores1 = readAiAlphaLatestScoresView(aiDir);
    assert.equal(Object.isFrozen(scores1), true);
    assert.equal(Object.isFrozen(scores1.snapshot), true);
    assert.throws(() => {
      (scores1.snapshot as Record<string, unknown>).asOfDate = '1999-01-01';
    }, TypeError);

    const h2h1 = readAiAlphaHeadToHeadView(aiDir);
    assert.throws(() => {
      ((h2h1.snapshot as Record<string, unknown>).nested as { arr: number[] }).arr.push(999);
    }, TypeError);

    const art1 = readAiAlphaArtifactsView(aiDir);
    assert.equal(Object.isFrozen(art1.artifacts), true);
    assert.throws(() => {
      (art1.artifacts[0]!.wfoFolds as unknown[]).push({ forged: true });
    }, TypeError);

    // 캐시 히트 후에도 원본 값 유지
    const scores2 = readAiAlphaLatestScoresView(aiDir);
    assert.equal(scores2.snapshot?.asOfDate, '2026-07-24');
    assert.ok(getAiAlphaStoreCacheStats().hits >= 1);
  } finally {
    rmSync(aiDir, { recursive: true, force: true });
  }
});

test('B (M-4): GON_AI_ALPHA_DIR 빈 문자열·공백 문자열 해석 단일 공용 헬퍼 일원화', () => {
  assert.equal(resolveAiAlphaDirInput(undefined, undefined), resolveDefaultAiAlphaDir());
  assert.throws(() => resolveAiAlphaDirInput(undefined, ''), AiAlphaStorePathError);
  assert.throws(() => resolveAiAlphaDirInput(undefined, '   '), AiAlphaStorePathError);
  assert.throws(() => resolveAiAlphaDirInput('', '/tmp/ignored'), AiAlphaStorePathError);

  // Arena CLI
  assert.throws(() => parseCliArgs([], ''), AiAlphaStorePathError);
  assert.throws(() => parseCliArgs([], '   '), AiAlphaStorePathError);
  assert.throws(() => parseCliArgs(['--ai-alpha-dir', '']), AiAlphaStorePathError);

  // Forward-paper daily CLI (PR #510 MN-2: AI Alpha 미사용 시 env 빈/공백 문자열로 하드 실패하지 않고 null 반환)
  const parsedEmpty = parseAlphaForwardPaperDailyCliArgs(['--ai-alpha-dir', '']);
  assert.equal(parsedEmpty.options.aiAlphaDir, '');
  assert.throws(() => resolveBatchAiAlphaDir(parsedEmpty.options), AiAlphaStorePathError);
  assert.equal(resolveBatchAiAlphaDir({}, ''), null);
  assert.equal(resolveBatchAiAlphaDir({}, '   '), null);
  assert.equal(resolveBatchAiAlphaDir({}, undefined), null);
  // AI Alpha 활성화 시에는 빈/공백 env Fail-Closed 유지
  assert.throws(() => resolveBatchAiAlphaDir({ emitLatestScores: true }, ''), AiAlphaStorePathError);
  assert.throws(() => resolveBatchAiAlphaDir({ emitLatestScores: true }, '   '), AiAlphaStorePathError);
  assert.throws(
    () => resolveBatchAiAlphaDir({ configInput: { aiAlphaTracks: makeSampleTracks() } }, ''),
    AiAlphaStorePathError,
  );
  assert.throws(() => resolveBatchAiAlphaDir({}, '', true), AiAlphaStorePathError);

  // Server store (routes.ts에서 AiAlphaStorePathError -> HTTP 400 UNSAFE_AI_ALPHA_PATH 매핑)
  assert.throws(() => readAiAlphaLatestScoresView(''), AiAlphaStorePathError);
  assert.throws(() => readAiAlphaLatestScoresView('   '), AiAlphaStorePathError);
});

test('C-1 (PR #497): datasets.ts inspectForwardPaperVerification attribution 누락/빈 집합 Fail-Closed', () => {
  const tmpDir = makeTempDir('p3a-attr-');
  try {
    const u = createFixtureUniverse();
    bootstrapForwardPaperRun({
      ledgerDir: tmpDir,
      runId: 'run-attr-test-001',
      startedDate: u.t0Iso,
      recordedAtIso: `${u.t0Iso}T18:20:00+09:00`,
      configInput: {
        stock2022Top40Codes: ['005930', '000660'],
        etfFull1x110Codes: ['069500', '360750', '411060'],
        pensionEligibleSpot98Codes: ['069500', '360750', '411060'],
      },
      initialSymbolsByCode: u.sliceUpTo(u.evalStartIdx),
    });
    stepForwardPaperDay({
      ledgerDir: tmpDir,
      evalDate: u.t1Iso,
      recordedAtIso: `${u.t1Iso}T18:20:00+09:00`,
      symbolsByCode: u.sliceUpTo(u.evalStartIdx + 1),
    });

    // attribution 누락/빈 Set -> Fail-Closed
    const noAttr = inspectForwardPaperVerification(tmpDir, undefined);
    assert.equal(noAttr.settlementCount, 0);
    assert.ok(noAttr.failure && noAttr.failure.includes('attribution'));

    const emptyAttr = inspectForwardPaperVerification(tmpDir, new Set());
    assert.equal(emptyAttr.settlementCount, 0);
    assert.ok(emptyAttr.failure && emptyAttr.failure.includes('attribution'));

    // 불일치 토큰 -> Fail-Closed
    const mismatchAttr = inspectForwardPaperVerification(tmpDir, new Set(['unrelated-run']));
    assert.equal(mismatchAttr.settlementCount, 0);
    assert.ok(mismatchAttr.failure);

    // 일치 토큰(runId) -> 인정
    const okAttr = inspectForwardPaperVerification(tmpDir, new Set(['run-attr-test-001']));
    assert.equal(okAttr.chainValid, true);
    assert.equal(okAttr.settlementCount, 1);
    assert.equal(okAttr.failure, null);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('C-2 (PR #497): http.ts ↔ signal-book.ts 단일 후보 진입 가드(isAutopilotArmableStudioCandidate) 통일', () => {
  assert.equal(
    isAutopilotArmableStudioCandidate({ eligible: true, stage: 'paper_probation', armingEligible: true }),
    true,
  );
  // 레거시 하위 호환: paper_probation + eligible=true + armingEligible 미기재
  assert.equal(
    isAutopilotArmableStudioCandidate({ eligible: true, stage: 'paper_probation' }),
    true,
  );
  assert.equal(
    isAutopilotArmableStudioCandidate({ eligible: true, stage: 'candidate', armingEligible: true }),
    false,
  );
  assert.equal(
    isAutopilotArmableStudioCandidate({ eligible: false, stage: 'paper_probation', armingEligible: true }),
    false,
  );
  assert.equal(
    isAutopilotArmableStudioCandidate({ eligible: true, stage: 'paper_probation', armingEligible: false }),
    false,
  );
  assert.equal(
    isAutopilotArmableStudioCandidate({ eligible: true, stage: 'paper_probation', armingEligible: null }),
    false,
  );
  // evidence 필드 검증 (http.ts와 동일 규칙)
  assert.equal(
    isAutopilotArmableStudioCandidate({
      eligible: true,
      stage: 'paper_probation',
      evidence: { stage2RequiredForArming: true },
    }),
    false,
  );
  assert.equal(
    isAutopilotArmableStudioCandidate({
      eligible: true,
      stage: 'paper_probation',
      evidence: { armingEligible: false },
    }),
    false,
  );
  assert.equal(
    isAutopilotArmableStudioCandidate({
      eligible: true,
      stage: 'paper_probation',
      evidence: { forwardExecutionVerification: { passed: false } },
    }),
    false,
  );
  assert.equal(
    isAutopilotArmableStudioCandidate({
      eligible: true,
      stage: 'paper_probation',
      evidence: { backtestDataIntegrity: { passed: false } },
    }),
    false,
  );
  assert.equal(
    isAutopilotArmableStudioCandidate({
      eligible: true,
      stage: 'paper_probation',
      evidence: [1, 2, 3],
    }),
    false,
  );
  assert.equal(
    isAutopilotArmableStudioCandidate({
      eligible: true,
      stage: 'paper_probation',
      evidence: {
        armingEligible: true,
        stage2RequiredForArming: false,
        forwardExecutionVerification: { passed: true },
        backtestDataIntegrity: { passed: true },
      },
    }),
    true,
  );
});

test('R2 감사 회귀 (MJ-1 · MN-1 · MN-5 · MN-7): asOfDate↔signalDate 결속·미등록 ledgerRef null·gate1/status 정합·trim 중복 거부', () => {
  // MJ-1: 과거(stale) / 미래(look-ahead) asOfDate 거부, 동일 일자 허용
  const snap = makeValidLatestScoresSnapshot('2026-07-24');
  assert.doesNotThrow(() => assertAiAlphaSnapshotMatchesSignalDate(snap, '2026-07-24'));
  assert.throws(
    () => assertAiAlphaSnapshotMatchesSignalDate(snap, '2026-07-27'),
    (err: unknown) =>
      err instanceof ForwardDailyBatchError &&
      err.code === 'AI_ALPHA_SCORES_DATE_MISMATCH' &&
      err.message.includes('과거'),
  );
  assert.throws(
    () => assertAiAlphaSnapshotMatchesSignalDate(snap, '2026-07-23'),
    (err: unknown) =>
      err instanceof ForwardDailyBatchError &&
      err.code === 'AI_ALPHA_SCORES_DATE_MISMATCH' &&
      err.message.includes('미래'),
  );
  assert.throws(
    () => extractAiAlphaIntentsFromSnapshot(snap, '2026-07-27'),
    ForwardDailyBatchError,
  );
  const extracted = extractAiAlphaIntentsFromSnapshot(snap, '2026-07-24');
  assert.equal(extracted.krx_stock_s?.asOfDate, '2026-07-24');

  // MN-1: aiAlphaTracks 미등록 시 ledgerRef: null 반환, 등록 + aiAlphaIntents 존재 시에만 ledgerRef 생성
  const fakeIntentRec = {
    seq: 2,
    runId: 'run-mn1',
    recordType: 'INTENT_SEALED',
    recordedAtIso: '2026-07-24T18:20:00+09:00',
    configFreezeSha256: 'a'.repeat(64),
    prevRecordSha256: 'b'.repeat(64),
    recordSha256: 'c'.repeat(64),
    payload: {
      stepIndex: 0,
      signalDate: '2026-07-24',
      targetExecDate: '2026-07-27',
      isRebalanceDay: true,
      kospiBullGate: true,
      inputBarsSnapshotSha256: 'd'.repeat(64),
      rebalanceBandAbs: 0.05,
      targets: {
        sleeveA: null,
        sleeveBPension: null,
        shadowBFull: null,
        shadowIrp70: null,
        shadowATop3: null,
      },
      pendingExits5bp: {} as never,
      pendingExits10bp: {} as never,
      aiAlphaIntents: extracted,
    },
  } as Parameters<typeof buildLatestScoresLedgerRefForIntent>[1];

  assert.equal(buildLatestScoresLedgerRefForIntent('run-mn1', fakeIntentRec, false, '2026-07-24'), null);
  assert.equal(buildLatestScoresLedgerRefForIntent('run-mn1', null, true, '2026-07-24'), null);
  const linkedRef = buildLatestScoresLedgerRefForIntent('run-mn1', fakeIntentRec, true, '2026-07-24');
  assert.equal(linkedRef?.intentSealSha256, 'c'.repeat(64));
  assert.equal(linkedRef?.signalDate, '2026-07-24');
  assert.throws(
    () => buildLatestScoresLedgerRefForIntent('run-mn1', fakeIntentRec, true, '2026-07-23'),
    ForwardDailyBatchError,
  );

  // MN-5: gate1Passed !== true일 때 candidate/paper_probation 동결 거부
  const baseTrack = makeSampleTracks()[0]!;
  assert.throws(
    () =>
      freezeAlphaForwardPaperConfig({
        aiAlphaTracks: [{ ...baseTrack, gate1Passed: false, status: 'candidate' }],
      }),
    ForwardPaperError,
  );
  assert.throws(
    () =>
      freezeAlphaForwardPaperConfig({
        aiAlphaTracks: [{ ...baseTrack, gate1Passed: false, status: 'paper_probation' }],
      }),
    ForwardPaperError,
  );
  assert.doesNotThrow(() =>
    freezeAlphaForwardPaperConfig({
      aiAlphaTracks: [{ ...baseTrack, gate1Passed: true, status: 'candidate' }],
    }),
  );

  // MN-7: 종목코드 trim() 중복 덮어쓰기 및 프로토타입 키 거부
  assert.throws(
    () => normalizeAiAlphaTargetWeights({ '005930': 0.3, ' 005930': 0.3 }, 'w'),
    ForwardPaperError,
  );
  assert.throws(
    () => normalizeAiAlphaTargetWeights({ '005930': 0, ' 005930 ': 0.5 }, 'w'),
    ForwardPaperError,
  );
  assert.throws(
    () => normalizeAiAlphaTargetWeights(JSON.parse('{"__proto__": 0.1}') as Record<string, number>, 'w'),
    ForwardPaperError,
  );
  assert.throws(
    () => normalizeAiAlphaTargetWeights({ constructor: 0.1 } as unknown as Record<string, number>, 'w'),
    ForwardPaperError,
  );
});
