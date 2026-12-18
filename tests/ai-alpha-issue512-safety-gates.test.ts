/**
 * 이슈 #512 섹션 1 · 섹션 2 안전 게이트 해소 단위·배선 통합 테스트 (`tests/ai-alpha-issue512-safety-gates.test.ts`).
 *
 * 검증 범위:
 * - §1-1 & §1-2 (R2-1): `runAlphaForwardPaperDailyBatch` 내 상류 AI 스냅샷 지연/불일치(과거 stale / 미래 look-ahead /
 *   파일 누락 / 스키마 실패 / 아티팩트 불일치) 격리 — 기준 8/10종 정상 봉인(`MISSED_SEAL_HOLD` 0건) + AI 트랙 Fail-Closed 격리
 * - §1-3 (R2-2): `stepForwardPaperDay` 직접 호출 시 등록된 AI 트랙에 대한 `asOfDate`(또는 명시적 격리 사유) 생략 불가
 * - §1-4 (MN-1b): `latest-scores.json` 전체 내용 해시(`snapshotSha256`) `INTENT_SEALED` 봉인 및 변조 탐지
 * - §1-5 (MN-3): `buildDualAbTargetWeights` 편측 `null`(보유 유지) 현금 오해석 차단 및 다일 슬리브 목표 비중 보존
 * - §1-6 (MN-4): `settleAiAlphaTrackAtRawOpen` 미검증 기업행위 `CORP_ACTION_PENDING` 보류 및 verified 분할·배당 반영
 * - §2-7: `.holdout-evaluated.lock` 파일 `fsync` + 부모 디렉터리 `fsync`(POSIX `EINVAL` 허용 / `ENOENT`·`ELOOP` 차단) + 디렉터리 범위
 * - §2-8 (MN-6): `validateAiAlphaLatestScoresSnapshot` `generatedAt` ISO 8601, `ledgerRef` 64hex, `scores[].targetWeight` 합계,
 *   `tracks[raw.track]` 존재 및 문자열 trimmed 비공백 일관성
 * - §2-9: `readPromotedStudioCandidatesFromResearchDb` + `isAutopilotArmableStudioCandidate` 레거시 행·손상 행 격리(임시 SQLite 픽스처)
 */
import assert from 'node:assert/strict';
import {
  closeSync,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  HOLDOUT_ONCE_MARKER_FILENAME,
  acquireHoldoutOnceMarker,
  type HoldoutMarkerFsOps,
} from '../scripts/run-ai-alpha-arena.ts';
import { runForwardPaperCli } from '../scripts/alpha-forward-paper-cli.ts';
import {
  DEFAULT_AI_ALPHA_ACTIVE_FORWARD_TRACKS,
  DEFAULT_FORWARD_AI_ALPHA_ACTIVE_TRACK_IDS,
  collectExtraHeldSpecsFromState,
  computeAiAlphaLatestScoresSnapshotSha256,
  deriveForwardAiAlphaTracksFromSnapshot,
  parseAlphaForwardPaperDailyCliArgs,
  parseForwardAiAlphaTrackIds,
  runAlphaForwardPaperDailyBatch,
  verifyAiAlphaLatestScoresAgainstForwardChain,
  type AiAlphaIsolationLogEvent,
} from '../scripts/run-alpha-forward-paper-daily.ts';
import { isAutopilotArmableStudioCandidate } from '../server/autopilot/signal-book.ts';
import { readPromotedStudioCandidatesFromResearchDb } from '../server/http.ts';
import {
  AI_ALPHA_LATEST_SCORES_FILENAME,
  clearAiAlphaStoreCache,
  readAiAlphaLatestScoresView,
} from '../server/research/ai-alpha-store.ts';
import { createResearchMount } from '../server/research/routes.ts';
import { krxTradingDates } from '../shared/krx-calendar.ts';
import {
  AI_ALPHA_LATEST_SCORES_SCHEMA,
  ArtifactValidationError,
  validateAiAlphaLatestScoresSnapshot,
  type AiAlphaLatestScoresSnapshotV1,
} from '../shared/quant/ai-alpha/index.ts';
import { CORPORATE_ACTION_RULE_VERSION } from '../shared/quant/corporate-actions.ts';
import { computeGenomeId, fromLegacyStrategy } from '../shared/quant/genome.ts';
import type { ResearchDailyBar } from '../shared/research/alpha-2024-2026-types.ts';
import {
  bootstrapForwardPaperRun,
  stepForwardPaperDay,
} from '../shared/research/alpha-forward-paper-engine.ts';
import {
  FORWARD_CHAIN_FILENAME,
  verifyForwardPaperChain,
} from '../shared/research/alpha-forward-paper-ledger.ts';
import {
  FORWARD_AI_ALPHA_PORTFOLIO_IDS,
  ForwardPaperError,
  buildDualAbTargetWeights,
  type AlphaForwardPaperConfigInput,
  type ForwardAiAlphaTrackRegistration,
  type ForwardSymbolBarBundle,
} from '../shared/research/alpha-forward-paper-types.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeSampleAiTracks(): readonly ForwardAiAlphaTrackRegistration[] {
  return [
    {
      trackId: 'krx_stock_s',
      artifactId: 'art-stock-512-sha256',
      datasetDigest: 'digest-stock-512',
      horizonDays: 5,
      gate1Passed: false,
      status: 'research_only',
      shadowOnly: true,
    },
    {
      trackId: 'krx_etf_e',
      artifactId: 'art-etf-512-sha256',
      datasetDigest: 'digest-etf-512',
      horizonDays: 10,
      gate1Passed: false,
      status: 'research_only',
      shadowOnly: true,
    },
    {
      trackId: 'dual_ab',
      artifactId: 'art-dual-512-sha256',
      datasetDigest: 'digest-dual-512',
      horizonDays: 5,
      gate1Passed: false,
      status: 'research_only',
      shadowOnly: true,
      weightShareA: 0.5,
      weightShareB: 0.5,
    },
  ];
}

function makeValidSnapshot(asOfDate: string): AiAlphaLatestScoresSnapshotV1 {
  return {
    schemaVersion: AI_ALPHA_LATEST_SCORES_SCHEMA,
    asOfDate,
    generatedAt: `${asOfDate}T18:10:00+09:00`,
    track: 'dual_ab',
    artifactId: 'art-dual-512-sha256',
    datasetDigest: 'digest-dual-512',
    holdoutSealed: true,
    shadowOnly: true,
    regimeProbs: [0.6, 0.3, 0.1],
    regimeLabels: ['상승/저변동', '중립', '방어'],
    scores: [
      {
        rank: 1,
        code: '005930',
        name: '삼성전자',
        track: 'krx_stock_s',
        alphaScore: 1.25,
        metaWinProb: 0.62,
        targetWeight: 0.5,
      },
      {
        rank: 2,
        code: '069500',
        name: 'KODEX 200',
        track: 'krx_etf_e',
        alphaScore: 0.92,
        metaWinProb: 0.58,
        targetWeight: 0.5,
      },
    ],
    tracks: {
      krx_stock_s: {
        trackId: 'krx_stock_s',
        portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_stock_s,
        artifactId: 'art-stock-512-sha256',
        datasetDigest: 'digest-stock-512',
        horizonDays: 5,
        gate1Passed: false,
        status: 'research_only',
        shadowOnly: true,
        regimeProbs: [0.6, 0.3, 0.1],
        regimeLabels: ['상승/저변동', '중립', '방어'],
        targetWeights: { '005930': 0.6, '000660': 0.4 },
        scores: [
          {
            rank: 1,
            code: '005930',
            name: '삼성전자',
            track: 'krx_stock_s',
            alphaScore: 1.25,
            metaWinProb: 0.62,
            targetWeight: 0.6,
          },
          {
            rank: 2,
            code: '000660',
            name: 'SK하이닉스',
            track: 'krx_stock_s',
            alphaScore: 1.05,
            metaWinProb: 0.56,
            targetWeight: 0.4,
          },
        ],
      },
      krx_etf_e: {
        trackId: 'krx_etf_e',
        portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_etf_e,
        artifactId: 'art-etf-512-sha256',
        datasetDigest: 'digest-etf-512',
        horizonDays: 10,
        gate1Passed: false,
        status: 'research_only',
        shadowOnly: true,
        regimeProbs: [0.6, 0.3, 0.1],
        regimeLabels: ['상승/저변동', '중립', '방어'],
        targetWeights: { '069500': 1.0 },
        scores: [
          {
            rank: 1,
            code: '069500',
            name: 'KODEX 200',
            track: 'krx_etf_e',
            alphaScore: 0.92,
            metaWinProb: 0.58,
            targetWeight: 1.0,
          },
        ],
      },
      dual_ab: {
        trackId: 'dual_ab',
        portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.dual_ab,
        artifactId: 'art-dual-512-sha256',
        datasetDigest: 'digest-dual-512',
        horizonDays: 5,
        gate1Passed: false,
        status: 'research_only',
        shadowOnly: true,
        regimeProbs: [0.6, 0.3, 0.1],
        regimeLabels: ['상승/저변동', '중립', '방어'],
        targetWeights: { '005930': 0.3, '000660': 0.2, '069500': 0.5 },
        scores: [
          {
            rank: 1,
            code: '005930',
            name: '삼성전자',
            track: 'krx_stock_s',
            alphaScore: 1.25,
            metaWinProb: 0.62,
            targetWeight: 0.3,
          },
          {
            rank: 2,
            code: '069500',
            name: 'KODEX 200',
            track: 'krx_etf_e',
            alphaScore: 0.92,
            metaWinProb: 0.58,
            targetWeight: 0.5,
          },
        ],
      },
    },
  };
}

function createFixtureUniverse(options?: {
  readonly split035420AtOffset?: number;
  readonly splitRatioDen?: number;
  readonly dividend035420AtOffset?: { readonly offset: number; readonly dpsWon: number };
}) {
  const ymdList = krxTradingDates('2026-01-02', '2026-08-31');
  const toIso = (ymd: string) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
  const specs = [
    { code: '005930', name: '삼성전자', kind: 'stock' as const, base: 70_000, drift: 0.002 },
    { code: '000660', name: 'SK하이닉스', kind: 'stock' as const, base: 180_000, drift: 0.0025 },
    { code: '035420', name: 'NAVER', kind: 'stock' as const, base: 200_000, drift: 0.0 },
    { code: '069500', name: 'KODEX 200', kind: 'etf' as const, base: 38_000, drift: 0.0015 },
    { code: '360750', name: 'TIGER 미국S&P500', kind: 'etf' as const, base: 19_000, drift: 0.0018 },
    { code: '411060', name: 'ACE KRX금현물', kind: 'etf' as const, base: 15_000, drift: 0.001 },
  ];
  const evalStartIdx = 135;
  const splitIdx =
    options?.split035420AtOffset !== undefined
      ? evalStartIdx + options.split035420AtOffset
      : -1;
  const ratioDen = options?.splitRatioDen ?? 1;
  const divIdx =
    options?.dividend035420AtOffset !== undefined
      ? evalStartIdx + options.dividend035420AtOffset.offset
      : -1;
  const dpsWon = options?.dividend035420AtOffset?.dpsWon ?? 0;

  const fullSymbols = new Map<string, ForwardSymbolBarBundle>();
  for (const s of specs) {
    const rawBars: ResearchDailyBar[] = [];
    const adjustedBars: ResearchDailyBar[] = [];
    for (let i = 0; i < ymdList.length; i += 1) {
      const ymd = ymdList[i]!;
      const unsplitBase =
        s.drift === 0
          ? s.base
          : Math.round((s.base * Math.pow(1 + s.drift, i)) / 100) * 100;
      const is035420 = s.code === '035420';
      const afterSplit = is035420 && splitIdx >= 0 && i >= splitIdx;
      const afterDiv = is035420 && divIdx >= 0 && i >= divIdx;

      const rawPrice = Math.max(
        100,
        Math.round(unsplitBase / (afterSplit ? ratioDen : 1)) - (afterDiv ? dpsWon : 0),
      );
      const adjPrice =
        is035420 && splitIdx >= 0
          ? Math.max(100, Math.round(unsplitBase / ratioDen) - (afterDiv ? dpsWon : 0))
          : rawPrice;
      const rawVol = 1_000_000 * (afterSplit ? ratioDen : 1);

      rawBars.push({
        date: ymd,
        open: rawPrice,
        high: Math.round(rawPrice * 1.01),
        low: Math.round(rawPrice * 0.99),
        close: rawPrice,
        volume: rawVol,
        tradingValue: rawPrice * rawVol,
      });
      adjustedBars.push({
        date: ymd,
        open: adjPrice,
        high: Math.round(adjPrice * 1.01),
        low: Math.round(adjPrice * 0.99),
        close: adjPrice,
        volume: rawVol,
        tradingValue: adjPrice * rawVol,
      });
    }
    fullSymbols.set(s.code, {
      code: s.code,
      name: s.name,
      instrumentKind: s.kind,
      rawBars,
      adjustedBars,
    });
  }

  const sliceUpTo = (endIdx: number): Map<string, ForwardSymbolBarBundle> => {
    const maxYmd = ymdList[endIdx]!;
    const sliced = new Map<string, ForwardSymbolBarBundle>();
    for (const [code, b] of fullSymbols.entries()) {
      sliced.set(code, {
        ...b,
        rawBars: b.rawBars.filter((bar) => bar.date <= maxYmd),
        adjustedBars: b.adjustedBars.filter((bar) => bar.date <= maxYmd),
      });
    }
    return sliced;
  };

  return {
    evalStartIdx,
    isoAt: (offset: number) => toIso(ymdList[evalStartIdx + offset]!),
    sliceUpTo,
  };
}

function createMockKisTransportForDates(tradingDatesYmd: readonly string[]): typeof fetch {
  return async (input, init) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const parsed = new URL(rawUrl);

    if (method === 'POST' && parsed.pathname === '/oauth2/tokenP') {
      return new Response(
        JSON.stringify({
          access_token: 'mock_vts_token_issue512',
          token_type: 'Bearer',
          expires_in: 86400,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (
      method === 'GET' &&
      parsed.pathname === '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice'
    ) {
      const code = parsed.searchParams.get('FID_INPUT_ISCD') ?? '005930';
      const from = parsed.searchParams.get('FID_INPUT_DATE_1') ?? '';
      const to = parsed.searchParams.get('FID_INPUT_DATE_2') ?? '';
      const base = 30_000 + (Number(code.slice(-3)) || 100) * 10;
      const windowDates = tradingDatesYmd.filter((d) => d >= from && d <= to);
      const output2 = windowDates
        .slice(-100)
        .reverse()
        .map((d) => {
          const idx = tradingDatesYmd.indexOf(d);
          const close = Math.max(1000, Math.round((base * (1 + 0.0015 * idx)) / 100) * 100);
          const vol = 1_500_000;
          return {
            stck_bsop_date: d,
            stck_oprc: String(close),
            stck_hgpr: String(close + 200),
            stck_lwpr: String(close - 200),
            stck_clpr: String(close),
            acml_vol: String(vol),
            acml_tr_pbmn: String(close * vol),
          };
        });
      return new Response(
        JSON.stringify({ rt_cd: '0', msg_cd: 'MCA00000', msg1: '정상', output2 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    return new Response('NOT_FOUND', { status: 404 });
  };
}

test('§1-1 · §1-2 (R2-1) · §1-4 (MN-1b): runAlphaForwardPaperDailyBatch 내 AI 스냅샷 불일치/누락/오류 격리 및 기준 8/10종 정상 봉인 통합 검증', async () => {
  const tmp = makeTempDir('issue512-r2-1-');
  try {
    const ledgerDir = join(tmp, 'paper-forward');
    const aiAlphaDir = join(tmp, 'ai-alpha');
    const lockFile = join(tmp, 'kis.lock');
    const all2026Dates = krxTradingDates('2026-01-02', '2026-12-30');
    const mockTransport = createMockKisTransportForDates(all2026Dates);
    const warnings: AiAlphaIsolationLogEvent[] = [];

    const miniConfig: AlphaForwardPaperConfigInput = {
      stock2022Top40Codes: ['005930', '000660'],
      etfFull1x110Codes: ['069500', '360750'],
      pensionEligibleSpot98Codes: ['069500', '360750'],
      bm1Code: '069500',
      bm2Code: '360750',
      slippageTiersBps: [10],
      aiAlphaTracks: makeSampleAiTracks(),
    };

    const baseDeps = {
      resolveKisCredentials: async () => ({
        key: 'FAKE_KIS_KEY_512',
        secret: 'FAKE_KIS_SECRET_512',
        account: '50123456',
        product: '01',
      }),
      baseKisTransport: mockTransport,
      kisSpacingMs: 0,
      minWarmupBars: 140,
      fullLookbackCalendarDays: 260,
      resolveGitCommitSha: () => '1c3dcd1a3e7fb3e9e37e777ad494fcff527087c7',
      onAiAlphaIsolationWarning: (ev: AiAlphaIsolationLogEvent) => {
        warnings.push(ev);
      },
    };

    // 1) T_0 (2026-12-07): 정상 일치 스냅샷으로 부트스트랩 + snapshotSha256 체인 봉인 확인
    const t0Snap = makeValidSnapshot('2026-12-07');
    const expectedT0Sha = computeAiAlphaLatestScoresSnapshotSha256(t0Snap);
    const bootRes = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'bootstrap',
        t0Date: '2026-12-07',
        ledgerDir,
        aiAlphaDir,
        kisLockFile: lockFile,
        configInput: miniConfig,
        witnessMode: 'local-only',
        aiAlphaScoresSnapshot: t0Snap,
      },
      { ...baseDeps, nowKstFn: () => '2026-12-07T18:20:00+09:00' },
    );
    assert.equal(bootRes.ok, true);
    assert.equal(bootRes.code, 'BOOTSTRAPPED_AND_SEALED');
    assert.equal(bootRes.aiAlphaIsolation?.status, 'sealed');
    assert.equal(bootRes.aiAlphaIsolation?.snapshotSha256, expectedT0Sha);
    assert.equal(bootRes.aiAlphaLatestScoresPath, join(aiAlphaDir, AI_ALPHA_LATEST_SCORES_FILENAME));
    assert.equal(warnings.length, 0);

    // 디스크에 ledgerRef가 추가되어 기록된 latest-scores.json의 정규화 해시가 체인 봉인 해시와 동일해야 한다(MN-1b)
    const diskT0Snap = JSON.parse(
      readFileSync(bootRes.aiAlphaLatestScoresPath!, 'utf8'),
    ) as AiAlphaLatestScoresSnapshotV1;
    assert.equal(diskT0Snap.ledgerRef?.signalDate, '2026-12-07');
    assert.equal(computeAiAlphaLatestScoresSnapshotSha256(diskT0Snap), expectedT0Sha);

    // 2) T_1 (2026-12-08): 과거(stale) 스냅샷(asOfDate=2026-12-07 < 2026-12-08) 주입 -> 배치 중단 없이 기준 전략 정상 봉인 + AI 격리
    const staleRunRes = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'run',
        ledgerDir,
        aiAlphaDir,
        kisLockFile: lockFile,
        witnessMode: 'local-only',
        aiAlphaScoresSnapshot: makeValidSnapshot('2026-12-07'),
      },
      { ...baseDeps, nowKstFn: () => '2026-12-08T18:20:00+09:00' },
    );
    assert.equal(staleRunRes.ok, true);
    assert.equal(staleRunRes.exitCode, 0);
    assert.equal(staleRunRes.code, 'SETTLED_AND_SEALED');
    assert.equal(staleRunRes.aiAlphaIsolation?.status, 'quarantined_date_mismatch');
    assert.equal(staleRunRes.aiAlphaIsolation?.reasonCode, 'AI_ALPHA_SCORES_DATE_MISMATCH');
    assert.equal(staleRunRes.aiAlphaIsolation?.snapshotAsOfDate, '2026-12-07');
    assert.equal(staleRunRes.aiAlphaLatestScoresPath, undefined);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0]!.detail?.includes('과거'));

    // 디스크의 latest-scores.json은 T_0 참조를 유지하고 T_1에 허위 덮어쓰기되지 않아야 한다
    const diskAfterStale = JSON.parse(
      readFileSync(join(aiAlphaDir, AI_ALPHA_LATEST_SCORES_FILENAME), 'utf8'),
    ) as AiAlphaLatestScoresSnapshotV1;
    assert.equal(diskAfterStale.ledgerRef?.signalDate, '2026-12-07');

    // 3) T_2 (2026-12-09): 미래(look-ahead) 스냅샷(asOfDate=2026-12-10 > 2026-12-09) 주입 ->
    //    전일(T_1) 기준 전략 주문서가 정상 정산(missedSealCount === 0!)되고 당일(T_2)도 정상 봉인됨을 증명
    const futureRunRes = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'run',
        ledgerDir,
        aiAlphaDir,
        kisLockFile: lockFile,
        witnessMode: 'local-only',
        aiAlphaScoresSnapshot: makeValidSnapshot('2026-12-10'),
      },
      { ...baseDeps, nowKstFn: () => '2026-12-09T18:20:00+09:00' },
    );
    assert.equal(futureRunRes.ok, true);
    assert.equal(futureRunRes.code, 'SETTLED_AND_SEALED');
    assert.equal(futureRunRes.aiAlphaIsolation?.status, 'quarantined_date_mismatch');
    assert.equal(warnings.length, 2);
    assert.ok(warnings[1]!.detail?.includes('미래'));

    // 4) T_3 (2026-12-10): 미존재 스코어 파일 경로 주입 -> 기준 전략 정상 봉인 + AI 격리
    const missingFileRes = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'run',
        ledgerDir,
        aiAlphaDir,
        kisLockFile: lockFile,
        witnessMode: 'local-only',
        aiAlphaScoresFile: join(tmp, 'non-existent-scores.json'),
      },
      { ...baseDeps, nowKstFn: () => '2026-12-10T18:20:00+09:00' },
    );
    assert.equal(missingFileRes.ok, true);
    assert.equal(missingFileRes.code, 'SETTLED_AND_SEALED');
    assert.equal(missingFileRes.aiAlphaIsolation?.status, 'quarantined_missing_or_invalid');
    assert.equal(warnings.length, 3);

    // 5) T_4 (2026-12-11): 정상 일치 스냅샷 재공급 -> AI 봉인 및 latest-scores.json 갱신 복구
    const t4Snap = makeValidSnapshot('2026-12-11');
    const t4Sha = computeAiAlphaLatestScoresSnapshotSha256(t4Snap);
    const recoveredRes = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'run',
        ledgerDir,
        aiAlphaDir,
        kisLockFile: lockFile,
        witnessMode: 'local-only',
        aiAlphaScoresSnapshot: t4Snap,
      },
      { ...baseDeps, nowKstFn: () => '2026-12-11T18:20:00+09:00' },
    );
    assert.equal(recoveredRes.ok, true);
    assert.equal(recoveredRes.code, 'SETTLED_AND_SEALED');
    assert.equal(recoveredRes.aiAlphaIsolation?.status, 'sealed');
    assert.equal(recoveredRes.aiAlphaIsolation?.snapshotSha256, t4Sha);

    const verified = verifyForwardPaperChain(ledgerDir);
    assert.equal(verified.valid, true);
    // T_1..T_4 4거래일 동안 기준 8/10종의 MISSED_SEAL_HOLD가 단 1건도 발생하지 않았음을 증명
    assert.equal(verified.state?.missedSealCount, 0);
    assert.equal(verified.state?.settledTradingDays, 4);

    // T_1, T_2, T_3의 INTENT_SEALED에서 AI 트랙이 모두 targetWeights: null(Fail-Closed) + skipReason으로 봉인되었는지 확인
    const intentRecords = verified.records.filter((r) => r.recordType === 'INTENT_SEALED');
    assert.equal(intentRecords.length, 5);
    const t0Intent = intentRecords[0]!.payload as {
      aiAlphaSnapshotSha256?: string;
      aiAlphaIntents?: Record<string, { snapshotSha256?: string; targetWeights: unknown }>;
    };
    assert.equal(t0Intent.aiAlphaSnapshotSha256, expectedT0Sha);
    assert.equal(t0Intent.aiAlphaIntents?.krx_stock_s?.snapshotSha256, expectedT0Sha);
    assert.equal(t0Intent.aiAlphaIntents?.dual_ab?.snapshotSha256, expectedT0Sha);

    for (const quarantinedIdx of [1, 2, 3]) {
      const qPayload = intentRecords[quarantinedIdx]!.payload as {
        aiAlphaSnapshotSha256?: string;
        aiAlphaQuarantineReason?: string;
        aiAlphaIntents?: Record<string, { targetWeights: unknown; skipReason?: string }>;
      };
      assert.equal(qPayload.aiAlphaSnapshotSha256, undefined);
      assert.ok(qPayload.aiAlphaQuarantineReason && qPayload.aiAlphaQuarantineReason.length > 0);
      assert.equal(qPayload.aiAlphaIntents?.krx_stock_s?.targetWeights, null);
      assert.equal(qPayload.aiAlphaIntents?.krx_etf_e?.targetWeights, null);
      assert.equal(qPayload.aiAlphaIntents?.dual_ab?.targetWeights, null);
      assert.ok(qPayload.aiAlphaIntents?.krx_stock_s?.skipReason);
    }

    // MN-1b 변조 탐지: INTENT_SEALED의 snapshotSha256 1글자 변조 시 HASH_TAMPER_DETECTED
    const chainPath = join(ledgerDir, FORWARD_CHAIN_FILENAME);
    const rawChain = readFileSync(chainPath, 'utf8');
    const flippedSha = `${expectedT0Sha.slice(0, 63)}${expectedT0Sha.endsWith('0') ? '1' : '0'}`;
    writeFileSync(chainPath, rawChain.replaceAll(expectedT0Sha, flippedSha), 'utf8');
    const tamperedVerify = verifyForwardPaperChain(ledgerDir);
    assert.equal(tamperedVerify.valid, false);
    assert.equal(tamperedVerify.errorCode, 'HASH_TAMPER_DETECTED');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('§1-3 (R2-2) · §1-5 (MN-3): stepForwardPaperDay asOfDate 필수화 및 buildDualAbTargetWeights 편측 null 의미 정합화', () => {
  // 1) buildDualAbTargetWeights 순수 함수 단위 검증
  assert.equal(buildDualAbTargetWeights(null, null), null);
  // 편측 null + 직전 비중 미제공 -> 현금({}) 오해석 차단(Fail-Closed)
  assert.throws(
    () => buildDualAbTargetWeights({ '005930': 0.8 }, null, 0.5, 0.5),
    (err: unknown) =>
      err instanceof ForwardPaperError && err.message.includes('AI_ALPHA_DUAL_AB_ASYMMETRIC_HOLD'),
  );
  assert.throws(
    () => buildDualAbTargetWeights(null, { '069500': 1.0 }, 0.5, 0.5),
    (err: unknown) =>
      err instanceof ForwardPaperError && err.message.includes('AI_ALPHA_DUAL_AB_ASYMMETRIC_HOLD'),
  );
  // 명시적 전량 현금({}) 전달 시 정상 결합
  assert.deepEqual(buildDualAbTargetWeights({ '005930': 0.8 }, {}, 0.5, 0.5), { '005930': 0.4 });
  // 편측 null + 직전 확정 슬리브 목표 비중 제공 시 보유 비중 유지
  assert.deepEqual(
    buildDualAbTargetWeights({ '000660': 0.6 }, null, 0.5, 0.5, {
      etfWeights: { '069500': 0.8 },
    }),
    { '000660': 0.3, '069500': 0.4 },
  );

  // 2) 엔진 다일 실행: T_0 편측 null 거부 -> T_0 양측 봉인 후 T_1 편측 null 보유 비중 보존 + R2-2 asOfDate 생략 거부
  const tmp = makeTempDir('issue512-mn3-r22-');
  try {
    const u = createFixtureUniverse();
    const tracks = makeSampleAiTracks();

    // T_0에서 직전 ETF 슬리브 비중 없이 krx_stock_s만 전달하면 Fail-Closed 거부
    const badBootDir = join(tmp, 'bad-t0');
    assert.throws(
      () =>
        bootstrapForwardPaperRun({
          ledgerDir: badBootDir,
          runId: 'run-bad-t0-unilateral',
          startedDate: u.isoAt(0),
          recordedAtIso: `${u.isoAt(0)}T18:20:00+09:00`,
          configInput: {
            aiAlphaTracks: tracks,
            stock2022Top40Codes: ['005930', '000660'],
            etfFull1x110Codes: ['069500', '360750'],
            pensionEligibleSpot98Codes: ['069500', '360750'],
          },
          initialSymbolsByCode: u.sliceUpTo(u.evalStartIdx),
          aiAlphaAsOfDate: u.isoAt(0),
          aiAlphaIntents: {
            krx_stock_s: {
              trackId: 'krx_stock_s',
              portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_stock_s,
              artifactId: 'art-stock-512-sha256',
              datasetDigest: 'digest-stock-512',
              status: 'research_only',
              gate1Passed: false,
              shadowOnly: true,
              targetWeights: { '005930': 0.8 },
            },
          },
        }),
      (err: unknown) =>
        err instanceof ForwardPaperError && err.message.includes('AI_ALPHA_DUAL_AB_ASYMMETRIC_HOLD'),
    );

    const okDir = join(tmp, 'ok-chain');
    bootstrapForwardPaperRun({
      ledgerDir: okDir,
      runId: 'run-ok-mn3',
      startedDate: u.isoAt(0),
      recordedAtIso: `${u.isoAt(0)}T18:20:00+09:00`,
      configInput: {
        aiAlphaTracks: tracks,
        stock2022Top40Codes: ['005930', '000660'],
        etfFull1x110Codes: ['069500', '360750'],
        pensionEligibleSpot98Codes: ['069500', '360750'],
      },
      initialSymbolsByCode: u.sliceUpTo(u.evalStartIdx),
      aiAlphaAsOfDate: u.isoAt(0),
      aiAlphaIntents: {
        krx_stock_s: {
          trackId: 'krx_stock_s',
          portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_stock_s,
          artifactId: 'art-stock-512-sha256',
          datasetDigest: 'digest-stock-512',
          status: 'research_only',
          gate1Passed: false,
          shadowOnly: true,
          targetWeights: { '005930': 0.8 },
        },
        krx_etf_e: {
          trackId: 'krx_etf_e',
          portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_etf_e,
          artifactId: 'art-etf-512-sha256',
          datasetDigest: 'digest-etf-512',
          status: 'research_only',
          gate1Passed: false,
          shadowOnly: true,
          targetWeights: { '069500': 0.6 },
        },
      },
    });

    // R2-2: stepForwardPaperDay 직접 호출 시 asOfDate 및 격리 사유 모두 생략하면 거부
    assert.throws(
      () =>
        stepForwardPaperDay({
          ledgerDir: okDir,
          evalDate: u.isoAt(1),
          recordedAtIso: `${u.isoAt(1)}T18:20:00+09:00`,
          symbolsByCode: u.sliceUpTo(u.evalStartIdx + 1),
        }),
      (err: unknown) =>
        err instanceof ForwardPaperError && err.message.includes('AI_ALPHA_AS_OF_DATE_REQUIRED'),
    );

    // T_1: krx_stock_s만 리밸런싱({ '000660': 0.4 })하고 krx_etf_e는 null(보유 유지, horizon=10 비리밸런싱일) ->
    //      dual_ab가 ETF를 현금 청산하지 않고 T_0의 { '069500': 0.6 } 슬리브를 보존({ '000660': 0.2, '069500': 0.3 })
    const t1Step = stepForwardPaperDay({
      ledgerDir: okDir,
      evalDate: u.isoAt(1),
      recordedAtIso: `${u.isoAt(1)}T18:20:00+09:00`,
      symbolsByCode: u.sliceUpTo(u.evalStartIdx + 1),
      aiAlphaIntents: {
        krx_stock_s: {
          trackId: 'krx_stock_s',
          portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_stock_s,
          artifactId: 'art-stock-512-sha256',
          datasetDigest: 'digest-stock-512',
          status: 'research_only',
          gate1Passed: false,
          shadowOnly: true,
          asOfDate: u.isoAt(1),
          targetWeights: { '000660': 0.4 },
        },
        krx_etf_e: {
          trackId: 'krx_etf_e',
          portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_etf_e,
          artifactId: 'art-etf-512-sha256',
          datasetDigest: 'digest-etf-512',
          status: 'research_only',
          gate1Passed: false,
          shadowOnly: true,
          asOfDate: u.isoAt(1),
          targetWeights: null,
        },
      },
    });
    assert.equal(t1Step.status, 'SETTLED_AND_SEALED');
    assert.deepEqual(t1Step.intentRecord?.payload.aiAlphaIntents?.dual_ab?.targetWeights, {
      '000660': 0.2,
      '069500': 0.3,
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('§1-6 (MN-4): AI 트랙 단독 보유 종목의 미검증 액면분할 시 CORP_ACTION_PENDING 보류 및 verified 분할·현금배당 반영으로 허위 평가손실 차단', () => {
  const tmp = makeTempDir('issue512-mn4-');
  try {
    // 035420(NAVER)을 기준 전략 유니버스(005930, 000660)에서 제외하고 AI 트랙만 단독 보유하도록 구성
    // T_0: 200,000원 -> T_1 체결 -> T_2: 5:1 액면분할(40,000원) + 주당 1,000원 현금배당(39,000원)
    const u = createFixtureUniverse({
      split035420AtOffset: 2,
      splitRatioDen: 5,
      dividend035420AtOffset: { offset: 2, dpsWon: 1_000 },
    });
    const ledgerDir = join(tmp, 'ca-ledger');
    const tracks: readonly ForwardAiAlphaTrackRegistration[] = [
      {
        trackId: 'krx_stock_s',
        artifactId: 'art-stock-ca',
        datasetDigest: 'digest-stock-ca',
        horizonDays: 5,
        gate1Passed: false,
        status: 'research_only',
        shadowOnly: true,
        initialCapitalWon: 50_000_000,
      },
    ];

    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'run-mn4-ai-ca',
      startedDate: u.isoAt(0),
      recordedAtIso: `${u.isoAt(0)}T18:20:00+09:00`,
      configInput: {
        aiAlphaTracks: tracks,
        stock2022Top40Codes: ['005930', '000660'],
        etfFull1x110Codes: ['069500', '360750'],
        pensionEligibleSpot98Codes: ['069500', '360750'],
        slippageTiersBps: [5],
        feeBps: 0,
        stockSellTransactionTaxBps: 0,
      },
      initialSymbolsByCode: u.sliceUpTo(u.evalStartIdx),
      aiAlphaAsOfDate: u.isoAt(0),
      aiAlphaIntents: {
        krx_stock_s: {
          trackId: 'krx_stock_s',
          portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_stock_s,
          artifactId: 'art-stock-ca',
          datasetDigest: 'digest-stock-ca',
          status: 'research_only',
          gate1Passed: false,
          shadowOnly: true,
          targetWeights: { '035420': 0.8 },
        },
      },
    });

    // T_1: 035420을 200,000원 근처에서 매수 체결 후 보유 유지(null) 봉인
    const t1 = stepForwardPaperDay({
      ledgerDir,
      evalDate: u.isoAt(1),
      recordedAtIso: `${u.isoAt(1)}T18:20:00+09:00`,
      symbolsByCode: u.sliceUpTo(u.evalStartIdx + 1),
      aiAlphaAsOfDate: u.isoAt(1),
    });
    assert.equal(t1.status, 'SETTLED_AND_SEALED');
    const preSplitState = t1.settlementRecord?.payload.aiAlphaSettlements?.krx_stock_s?.state5bp;
    assert.ok(preSplitState);
    const preQty = preSplitState.positions['035420']?.qty ?? 0;
    assert.ok(preQty > 0);

    // T_2 (1): verified 기업행위 이벤트 미제공 시 -80% 허위 손실 정산 대신 즉시 CORP_ACTION_PENDING 보류!
    const pendingRes = stepForwardPaperDay({
      ledgerDir,
      evalDate: u.isoAt(2),
      recordedAtIso: `${u.isoAt(2)}T18:20:00+09:00`,
      symbolsByCode: u.sliceUpTo(u.evalStartIdx + 2),
      aiAlphaAsOfDate: u.isoAt(2),
    });
    assert.equal(pendingRes.status, 'CORP_ACTION_PENDING');
    assert.ok(pendingRes.pendingCorporateActions.some((s) => s.code === '035420'));

    // T_2 (2): verified 5:1 액면분할 + 주당 1,000원 현금배당 이벤트 제공 시 정상 정산 및 총자산 보존
    const settledRes = stepForwardPaperDay({
      ledgerDir,
      evalDate: u.isoAt(2),
      recordedAtIso: `${u.isoAt(2)}T18:20:00+09:00`,
      symbolsByCode: u.sliceUpTo(u.evalStartIdx + 2),
      aiAlphaAsOfDate: u.isoAt(2),
      corporateActions: {
        verifiedEvents: [
          {
            eventId: 'ca-split-035420-5to1',
            code: '035420',
            eventType: 'split',
            announceDate: u.isoAt(1),
            exDate: u.isoAt(2),
            ratioNum: 1,
            ratioDen: 5,
            cashAmount: null,
            exBasePrice: 39_000,
            sourceKind: 'dart',
            sourceUrl: 'https://dart.fss.or.kr/example-split',
            sourceDocSha256: 'a'.repeat(64),
            ruleVersion: CORPORATE_ACTION_RULE_VERSION,
            supersedesEventId: null,
            recordedAt: `${u.isoAt(1)}T18:00:00Z`,
          },
          {
            eventId: 'ca-div-035420-1000',
            code: '035420',
            eventType: 'cash_dividend',
            announceDate: u.isoAt(1),
            exDate: u.isoAt(2),
            ratioNum: 1,
            ratioDen: 1,
            cashAmount: 1_000,
            exBasePrice: null,
            sourceKind: 'dart',
            sourceUrl: 'https://dart.fss.or.kr/example-div',
            sourceDocSha256: 'b'.repeat(64),
            ruleVersion: CORPORATE_ACTION_RULE_VERSION,
            supersedesEventId: null,
            recordedAt: `${u.isoAt(1)}T18:00:00Z`,
          },
        ],
      },
    });
    assert.equal(settledRes.status, 'SETTLED_AND_SEALED');
    const postState = settledRes.settlementRecord?.payload.aiAlphaSettlements?.krx_stock_s?.state5bp;
    assert.ok(postState);
    // 분할 전 주당 1,000원 현금배당(preQty * 1,000) 가산 후 5:1 분할(preQty * 5, 종가 39,000원):
    // preQty * 1,000 + (preQty * 5) * 39,000 = preQty * 196,000 -> 분할+배당으로 인한 -80% 허위 손실 0건!
    // (순서: 배당 현금 가산(preQty * 1,000) 후 5:1 분할 좌수 스케일링(preQty * 5))
    assert.equal(postState.positions['035420']?.qty, preQty * 5);
    assert.equal(postState.cashWon, preSplitState.cashWon + preQty * 1_000);
    // 만약 배당이 분할 후 기준 주당 1,000원이 아닌 분할 전 보유 좌수 기준 권리락 반영 후에도 총자산 급락(-80%)이 발생하지 않음
    assert.ok(postState.drawdownPct > -5, `허위 평가손실 발생: drawdownPct=${postState.drawdownPct}`);
    assert.ok(
      settledRes.settlementRecord?.payload.appliedCorporateActionEventIds.includes(
        'ca-split-035420-5to1',
      ),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('§2-7: acquireHoldoutOnceMarker 파일 fsync + 부모 디렉터리 fsync(EINVAL 허용, ENOENT/ELOOP 차단) 및 디렉터리 범위 검증', () => {
  const tmp = makeTempDir('issue512-holdout-fsync-');
  try {
    const aiDir1 = join(tmp, 'ai-dir-1');
    const callTrace: string[] = [];
    const spyOps: HoldoutMarkerFsOps = {
      openSync: ((pathLike, flags, mode) => {
        const target = String(pathLike);
        const fd = openSync(pathLike, flags, mode);
        callTrace.push(target === aiDir1 ? `openDir:${fd}` : `openFile:${fd}`);
        return fd;
      }) as typeof openSync,
      writeSync: ((fd, buffer, offset, length, position) => {
        callTrace.push(`writeFile:${fd}`);
        return writeSync(fd, buffer as NodeJS.ArrayBufferView, offset, length, position);
      }) as typeof writeSync,
      fchmodSync: ((fd, mode) => {
        callTrace.push(`fchmod:${fd}`);
        fchmodSync(fd, mode);
      }) as typeof fchmodSync,
      fstatSync,
      fsyncSync: ((fd) => {
        callTrace.push(`fsync:${fd}`);
        fsyncSync(fd);
      }) as typeof fsyncSync,
      closeSync: ((fd) => {
        callTrace.push(`close:${fd}`);
        closeSync(fd);
      }) as typeof closeSync,
      lstatSync,
      realpathSync,
    };

    const marker1 = acquireHoldoutOnceMarker(
      aiDir1,
      {
        fromIso: '2025-10-13',
        toIso: '2025-11-01',
        outPath: join(aiDir1, 'head-to-head-latest.json'),
      },
      spyOps,
    );
    assert.equal(marker1, join(aiDir1, HOLDOUT_ONCE_MARKER_FILENAME));
    const openFileStep = callTrace.findIndex((s) => s.startsWith('openFile:'));
    const fileFd = callTrace[openFileStep]!.split(':')[1]!;
    const openDirStep = callTrace.findIndex((s) => s.startsWith('openDir:'));
    const dirFd = callTrace[openDirStep]!.split(':')[1]!;
    assert.ok(openFileStep >= 0 && openDirStep > openFileStep);
    assert.ok(callTrace.indexOf(`writeFile:${fileFd}`) < callTrace.indexOf(`fsync:${fileFd}`));
    assert.ok(callTrace.indexOf(`fsync:${fileFd}`) < callTrace.indexOf(`close:${fileFd}`));
    assert.ok(callTrace.indexOf(`close:${fileFd}`) < openDirStep);
    const fsyncDirStep = callTrace.indexOf(`fsync:${dirFd}`, openDirStep);
    const closeDirStep = callTrace.indexOf(`close:${dirFd}`, openDirStep);
    assert.ok(openDirStep < fsyncDirStep);
    assert.ok(fsyncDirStep < closeDirStep);

    // 디렉터리 범위 교차 차단: 새 aiDir2를 지정하더라도 outPath가 이미 마커가 존재하는 aiDir1을 가리키면 거부하고 aiDir2에는 마커를 쓰지 않음
    const aiDir2 = join(tmp, 'ai-dir-2');
    assert.throws(
      () =>
        acquireHoldoutOnceMarker(aiDir2, {
          fromIso: '2025-10-13',
          toIso: '2025-11-01',
          outPath: join(aiDir1, 'bypass-output.json'),
        }),
      /HOLDOUT_ALREADY_EVALUATED/,
    );
    assert.equal(existsSync(join(aiDir2, HOLDOUT_ONCE_MARKER_FILENAME)), false);

    // POSIX EINVAL: 부모 디렉터리 fsync 미지원 파일시스템 시뮬레이션 -> 정상 통과 및 fd 정리
    const aiDirEinval = join(tmp, 'ai-dir-einval');
    let dirFdClosedOnEinval = false;
    let openedDirFd: number | null = null;
    const einvalOps: HoldoutMarkerFsOps = {
      openSync: ((pathLike, flags, mode) => {
        const fd = openSync(pathLike, flags, mode);
        if (String(pathLike) === aiDirEinval) openedDirFd = fd;
        return fd;
      }) as typeof openSync,
      writeSync,
      fchmodSync,
      fstatSync,
      fsyncSync: ((fd) => {
        if (fd === openedDirFd) {
          const err = Object.assign(new Error('EINVAL: directory fsync unsupported'), {
            code: 'EINVAL',
          });
          throw err;
        }
        fsyncSync(fd);
      }) as typeof fsyncSync,
      closeSync: ((fd) => {
        if (fd === openedDirFd) dirFdClosedOnEinval = true;
        closeSync(fd);
      }) as typeof closeSync,
      lstatSync,
      realpathSync,
    };
    const einvalMarker = acquireHoldoutOnceMarker(
      aiDirEinval,
      {
        fromIso: '2025-10-13',
        toIso: '2025-11-01',
        outPath: join(aiDirEinval, 'head-to-head-latest.json'),
      },
      einvalOps,
    );
    assert.equal(existsSync(einvalMarker), true);
    assert.equal(dirFdClosedOnEinval, true);

    // POSIX ENOENT / ELOOP: 부모 디렉터리 증발 또는 심링크 스왑 시 Fail-Closed 거부
    for (const fatalCode of ['ENOENT', 'ELOOP'] as const) {
      const fatalDir = join(tmp, `ai-dir-${fatalCode.toLowerCase()}`);
      const fatalOps: HoldoutMarkerFsOps = {
        openSync: ((pathLike, flags, mode) => {
          if (String(pathLike) === fatalDir) {
            throw Object.assign(new Error(`${fatalCode}: parent dir failure`), { code: fatalCode });
          }
          return openSync(pathLike, flags, mode);
        }) as typeof openSync,
        writeSync,
        fchmodSync,
        fstatSync,
        fsyncSync,
        closeSync,
        lstatSync,
        realpathSync,
      };
      assert.throws(
        () =>
          acquireHoldoutOnceMarker(
            fatalDir,
            {
              fromIso: '2025-10-13',
              toIso: '2025-11-01',
              outPath: join(fatalDir, 'head-to-head-latest.json'),
            },
            fatalOps,
          ),
        /UNSAFE_AI_ALPHA_PATH/,
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('§2-8 (MN-6): validateAiAlphaLatestScoresSnapshot generatedAt ISO 8601 · ledgerRef 64hex · scores 비중 합계 · tracks[track] · trimmed 일관성', () => {
  const base = makeValidSnapshot('2026-07-24');
  assert.doesNotThrow(() => validateAiAlphaLatestScoresSnapshot(base));
  assert.doesNotThrow(() =>
    validateAiAlphaLatestScoresSnapshot({
      ...base,
      generatedAt: '2026-07-24T09:10:00.123Z',
      ledgerRef: {
        runId: 'run-512-ok',
        signalDate: '2026-07-24',
        targetExecDate: '2026-07-27',
        stepIndex: 0,
        intentSealSha256: 'a'.repeat(64),
        inputBarsSnapshotSha256: '0123456789abcdef'.repeat(4),
      },
    }),
  );

  // 1) generatedAt 부정 케이스
  for (const badGeneratedAt of [
    'not-a-timestamp',
    '2026-07-24',
    '2026-07-24T18:10:00', // 타임존 누락
    '2026-02-29T18:10:00Z', // 평년 2월 29일
    '2026-07-24T24:00:00Z', // 시 범위 초과
    '2026-07-24T18:60:00+09:00', // 분 범위 초과
    '2026-07-24T18:10:00+25:00', // 오프셋 범위 초과
    '2026-07-24T18:10:00-00:00', // 금지된 -00:00
    ' 2026-07-24T18:10:00Z ', // 앞뒤 공백
  ]) {
    assert.throws(
      () => validateAiAlphaLatestScoresSnapshot({ ...base, generatedAt: badGeneratedAt }),
      ArtifactValidationError,
      `generatedAt('${badGeneratedAt}') 거부 실패`,
    );
  }

  // 2) ledgerRef SHA-256 64hex 및 runId trimmed 검증
  const validLedgerRef = {
    runId: 'run-512-ok',
    signalDate: '2026-07-24',
    targetExecDate: '2026-07-27',
    stepIndex: 0,
    intentSealSha256: 'a'.repeat(64),
    inputBarsSnapshotSha256: 'b'.repeat(64),
  };
  for (const badRef of [
    { ...validLedgerRef, intentSealSha256: 'a'.repeat(63) },
    { ...validLedgerRef, intentSealSha256: 'A'.repeat(64) },
    { ...validLedgerRef, inputBarsSnapshotSha256: 'g'.repeat(64) },
    { ...validLedgerRef, runId: '   ' },
    { ...validLedgerRef, runId: ' run-512-ok ' },
  ]) {
    assert.throws(
      () => validateAiAlphaLatestScoresSnapshot({ ...base, ledgerRef: badRef }),
      ArtifactValidationError,
    );
  }

  // 3) scores[].targetWeight 합계 초과(> 1.0) 및 음수/비유한수 거부(상위 scores & 트랙 scores 모두)
  assert.throws(
    () =>
      validateAiAlphaLatestScoresSnapshot({
        ...base,
        scores: [
          { ...base.scores[0]!, targetWeight: 0.6 },
          { ...base.scores[1]!, targetWeight: 0.5 },
        ],
      }),
    ArtifactValidationError,
  );
  assert.throws(
    () =>
      validateAiAlphaLatestScoresSnapshot({
        ...base,
        tracks: {
          ...base.tracks,
          krx_stock_s: {
            ...base.tracks.krx_stock_s!,
            scores: [
              { ...base.tracks.krx_stock_s!.scores[0]!, targetWeight: 0.7 },
              { ...base.tracks.krx_stock_s!.scores[1]!, targetWeight: 0.4 },
            ],
          },
        },
      }),
    ArtifactValidationError,
  );

  // 4) tracks[raw.track] 누락 거부
  const { dual_ab: _omittedDual, ...tracksWithoutDual } = base.tracks;
  assert.throws(
    () => validateAiAlphaLatestScoresSnapshot({ ...base, track: 'dual_ab', tracks: tracksWithoutDual }),
    ArtifactValidationError,
  );

  // 5) 트랙 내부 문자열 공백/앞뒤 공백 불일치 거부
  for (const badTrackPatch of [
    { portfolioId: '   ' },
    { portfolioId: ' ai_alpha_krx_stock_s ' },
    { artifactId: '  ' },
    { artifactId: 'art-stock ' },
    { datasetDigest: '\t' },
    { status: ' research_only ' as 'research_only' },
  ]) {
    assert.throws(
      () =>
        validateAiAlphaLatestScoresSnapshot({
          ...base,
          tracks: {
            ...base.tracks,
            krx_stock_s: {
              ...base.tracks.krx_stock_s!,
              ...badTrackPatch,
            },
          },
        }),
      ArtifactValidationError,
    );
  }
  assert.throws(
    () =>
      validateAiAlphaLatestScoresSnapshot({
        ...base,
        scores: [{ ...base.scores[0]!, code: ' 005930 ' }],
      }),
    ArtifactValidationError,
  );
});

test('§2-9: readPromotedStudioCandidatesFromResearchDb 레거시 paper_probation 호환 및 빈 evidence_json/손상 genome_json 행 격리 검증(임시 SQLite)', () => {
  const tmp = makeTempDir('issue512-studio-guard-');
  try {
    const workspaceDbPath = join(tmp, 'workspace.sqlite');
    const researchDbPath = join(tmp, 'research.sqlite');
    writeFileSync(workspaceDbPath, '', 'utf8');

    const baseGenome = fromLegacyStrategy({
      code: '005930',
      rule: { kind: 'ma_crossover', maType: 'sma', fast: 5, slow: 20 },
    });
    const genomeJson = JSON.stringify(baseGenome);
    const genomeId = computeGenomeId(baseGenome);

    const db = new DatabaseSync(researchDbPath);
    try {
      db.exec(`
        CREATE TABLE research_genomes (
          genome_id TEXT PRIMARY KEY,
          stage TEXT NOT NULL,
          genome_json TEXT NOT NULL
        );
        CREATE TABLE research_runs (
          id TEXT PRIMARY KEY,
          dataset_sha TEXT
        );
        CREATE TABLE research_candidates (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          genome_id TEXT NOT NULL,
          artifact_hash TEXT NOT NULL,
          eligible INTEGER NOT NULL,
          recommended_stage TEXT NOT NULL,
          evidence_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      db.prepare('INSERT INTO research_genomes (genome_id, stage, genome_json) VALUES (?, ?, ?)').run(
        genomeId,
        'paper_probation',
        genomeJson,
      );
      db.prepare('INSERT INTO research_genomes (genome_id, stage, genome_json) VALUES (?, ?, ?)').run(
        'corrupt-genome-id',
        'paper_probation',
        '{broken-genome-json',
      );
      db.prepare('INSERT INTO research_runs (id, dataset_sha) VALUES (?, ?)').run(
        'run-1',
        '1'.repeat(64),
      );

      const insertCand = db.prepare(
        `INSERT INTO research_candidates
         (id, run_id, genome_id, artifact_hash, eligible, recommended_stage, evidence_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      // 1) PR #497 이전 레거시 paper_probation 행(armingEligible / forwardExecutionVerification 키 미존재, rawExecutionEvidence: null) -> 통과해야 함!
      insertCand.run(
        'cand-legacy-ok',
        'run-1',
        genomeId,
        'a'.repeat(64),
        1,
        'paper_probation',
        JSON.stringify({
          runId: 'run-1',
          datasetSha: '1'.repeat(64),
          rawExecutionEvidence: null,
          dsrCumulative: 0.97,
        }),
        '2026-12-10T10:00:00.000Z',
      );

      // 2) PR #497 이후 Stage 2 검증 통과 paper_probation 행 -> 통과해야 함!
      insertCand.run(
        'cand-stage2-ok',
        'run-1',
        genomeId,
        'b'.repeat(64),
        1,
        'paper_probation',
        JSON.stringify({
          runId: 'run-1',
          armingEligible: true,
          stage2RequiredForArming: false,
          forwardExecutionVerification: { passed: true, sampleCount: 15 },
          backtestDataIntegrity: { passed: true },
        }),
        '2026-12-18T10:00:00.000Z',
      );

      // 3) Stage 1 전용 candidate 행 -> 제외
      insertCand.run(
        'cand-stage1-only',
        'run-1',
        genomeId,
        'c'.repeat(64),
        1,
        'candidate',
        JSON.stringify({ armingEligible: false, stage2RequiredForArming: true }),
        '2026-12-18T10:01:00.000Z',
      );

      // 4) armingEligible: false 가 명시된 paper_probation 오염 행 -> 제외
      insertCand.run(
        'cand-arming-false',
        'run-1',
        genomeId,
        'd'.repeat(64),
        1,
        'paper_probation',
        JSON.stringify({ armingEligible: false }),
        '2026-12-18T10:02:00.000Z',
      );

      // 5) 빈 공백 evidence_json (과거 parsedEvidence === null Fail-Open 유발 케이스) -> Fail-Closed 제외
      insertCand.run(
        'cand-empty-evidence',
        'run-1',
        genomeId,
        'e'.repeat(64),
        1,
        'paper_probation',
        '   ',
        '2026-12-18T10:03:00.000Z',
      );

      // 6) 손상된 genome_json 행 -> 단일 행만 격리되고 1)·2) 정상 후보를 0건으로 붕괴시키지 않아야 함!
      insertCand.run(
        'cand-corrupt-genome',
        'run-1',
        'corrupt-genome-id',
        'f'.repeat(64),
        1,
        'paper_probation',
        JSON.stringify({ armingEligible: true }),
        '2026-12-18T10:04:00.000Z',
      );
    } finally {
      db.close();
    }

    const promoted = readPromotedStudioCandidatesFromResearchDb(workspaceDbPath, researchDbPath);
    assert.deepEqual(
      promoted.map((c) => c.candidateId),
      ['cand-stage2-ok', 'cand-legacy-ok'],
    );
    for (const item of promoted) {
      assert.equal(isAutopilotArmableStudioCandidate(item), true);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function makeTrackSOnlySnapshot(
  asOfDate: string,
  targetWeights: Readonly<Record<string, number>> | null = { '005930': 0.6, '000660': 0.4 },
): AiAlphaLatestScoresSnapshotV1 {
  const entries = targetWeights ? Object.entries(targetWeights).filter(([, w]) => w > 0) : [];
  const scores =
    entries.length > 0
      ? entries.map(([code, w], idx) => ({
          rank: idx + 1,
          code,
          name: `STOCK_${code}`,
          track: 'krx_stock_s' as const,
          alphaScore: 1.5 - idx * 0.2,
          metaWinProb: 0.6,
          targetWeight: w,
        }))
      : [
          {
            rank: 1,
            code: '005930',
            name: '삼성전자',
            track: 'krx_stock_s' as const,
            alphaScore: 1.2,
            metaWinProb: 0.6,
            targetWeight: 0,
          },
        ];

  return {
    schemaVersion: AI_ALPHA_LATEST_SCORES_SCHEMA,
    asOfDate,
    generatedAt: `${asOfDate}T18:10:00+09:00`,
    track: 'krx_stock_s',
    artifactId: 'art-stock-s-only-512',
    datasetDigest: 'digest-stock-s-only-512',
    holdoutSealed: true,
    shadowOnly: true,
    regimeProbs: [0.6, 0.3, 0.1],
    regimeLabels: ['상승/저변동', '중립', '방어'],
    scores,
    tracks: {
      krx_stock_s: {
        trackId: 'krx_stock_s',
        portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_stock_s,
        artifactId: 'art-stock-s-only-512',
        datasetDigest: 'digest-stock-s-only-512',
        horizonDays: 20,
        gate1Passed: false,
        status: 'research_only',
        shadowOnly: true,
        regimeProbs: [0.6, 0.3, 0.1],
        regimeLabels: ['상승/저변동', '중립', '방어'],
        targetWeights,
        scores,
      },
    },
  };
}

test('PR #514 후속 M1 (단위): collectExtraHeldSpecsFromState가 5bp 단독·10bp 단독·이월 트랙 E·당일 목표 종목을 누락 없이 수집·중복 제거하고 수량/비중 0 및 격리 상태에서 안전 동작', () => {
  const tmp = makeTempDir('issue512-m1-unit-');
  try {
    const u = createFixtureUniverse();
    const ledgerDir = join(tmp, 'ledger');
    bootstrapForwardPaperRun({
      ledgerDir,
      runId: 'run-m1-unit',
      startedDate: u.isoAt(0),
      recordedAtIso: `${u.isoAt(0)}T18:20:00+09:00`,
      configInput: {
        stock2022Top40Codes: ['005930', '000660'],
        etfFull1x110Codes: ['069500', '360750'],
        pensionEligibleSpot98Codes: ['069500', '360750'],
        slippageTiersBps: [5, 10],
      },
      initialSymbolsByCode: u.sliceUpTo(u.evalStartIdx),
    });
    const baseState = verifyForwardPaperChain(ledgerDir).state!;

    // 합성 상태:
    // - 기준 8/10종(sleeve_a_b5a_top4_fixed2022 5bp): 035420 보유(qty=5), 032830 청산 완료(qty=0)
    // - aiAlphaPortfolios5bp 단독(보류된 krx_etf_e 과거 이월 포지션 가정): 459580(ETF, qty=12), 035420(중복, qty=3), 015760(qty=0)
    // - aiAlphaPortfolios10bp 단독(krx_stock_s): 105560(보통주, qty=7), ' 055550 '(공백 포함 6자리, qty=4)
    // - 전일 미정산 AI 인텐트(latestUnsettledIntent): 012330(비중 0.25), 096770(비중 0)
    const syntheticState = {
      ...baseState,
      portfolios5bp: {
        ...baseState.portfolios5bp,
        sleeve_a_b5a_top4_fixed2022: {
          ...baseState.portfolios5bp.sleeve_a_b5a_top4_fixed2022,
          positions: {
            '035420': {
              code: '035420',
              qty: 5,
              unlistedLockedQty: 0,
              avgCostWon: 200_000,
              totalCostBasisWon: 1_000_000,
              entryDate: u.isoAt(0),
              lastTradableRawClose: 200_000,
              isHaltedToday: false,
              instrumentKind: 'stock' as const,
              taxCategory: 'kr_equity_exempt' as const,
              unlistedLockedLots: [],
            },
            '032830': {
              code: '032830',
              qty: 0,
              unlistedLockedQty: 0,
              avgCostWon: 100_000,
              totalCostBasisWon: 0,
              entryDate: u.isoAt(0),
              lastTradableRawClose: 100_000,
              isHaltedToday: false,
              instrumentKind: 'stock' as const,
              taxCategory: 'kr_equity_exempt' as const,
              unlistedLockedLots: [],
            },
          },
        },
      },
      aiAlphaPortfolios5bp: {
        krx_etf_e: {
          trackId: 'krx_etf_e' as const,
          portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_etf_e,
          slippageBps: 5 as const,
          initialCapitalWon: 50_000_000,
          cashWon: 40_000_000,
          marketValueWon: 10_000_000,
          equityWon: 50_000_000,
          peakEquityWon: 50_000_000,
          totalReturnPct: 0,
          drawdownPct: 0,
          maxDrawdownPct: 0,
          cumFeeWon: 0,
          cumSellTxTaxWon: 0,
          cumSlippageWon: 0,
          tradeCount: 1,
          positions: {
            '459580': {
              code: '459580',
              qty: 12,
              avgCostWon: 50_000,
              lastRawCloseWon: 50_000,
              marketValueWon: 600_000,
            },
            '035420': {
              code: '035420',
              qty: 3,
              avgCostWon: 200_000,
              lastRawCloseWon: 200_000,
              marketValueWon: 600_000,
            },
            '015760': {
              code: '015760',
              qty: 0,
              avgCostWon: 20_000,
              lastRawCloseWon: 20_000,
              marketValueWon: 0,
            },
          },
        },
      },
      aiAlphaPortfolios10bp: {
        krx_stock_s: {
          trackId: 'krx_stock_s' as const,
          portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_stock_s,
          slippageBps: 10 as const,
          initialCapitalWon: 50_000_000,
          cashWon: 45_000_000,
          marketValueWon: 5_000_000,
          equityWon: 50_000_000,
          peakEquityWon: 50_000_000,
          totalReturnPct: 0,
          drawdownPct: 0,
          maxDrawdownPct: 0,
          cumFeeWon: 0,
          cumSellTxTaxWon: 0,
          cumSlippageWon: 0,
          tradeCount: 2,
          positions: {
            '105560': {
              code: '105560',
              qty: 7,
              avgCostWon: 80_000,
              lastRawCloseWon: 80_000,
              marketValueWon: 560_000,
            },
            ' 055550 ': {
              code: ' 055550 ',
              qty: 4,
              avgCostWon: 50_000,
              lastRawCloseWon: 50_000,
              marketValueWon: 200_000,
            },
          },
        },
      },
      latestUnsettledIntent: baseState.latestUnsettledIntent
        ? {
            ...baseState.latestUnsettledIntent,
            payload: {
              ...baseState.latestUnsettledIntent.payload,
              aiAlphaIntents: {
                krx_stock_s: {
                  trackId: 'krx_stock_s' as const,
                  portfolioId: FORWARD_AI_ALPHA_PORTFOLIO_IDS.krx_stock_s,
                  artifactId: 'art-s',
                  datasetDigest: 'dig-s',
                  status: 'research_only' as const,
                  gate1Passed: false,
                  shadowOnly: true as const,
                  targetWeights: { '012330': 0.25, '096770': 0 },
                },
              },
            },
          }
        : null,
    };

    // 당일 AI 목표 종목: 086790(신규 보통주, 비중 0.35), 035420(중복, 비중 0.25), 018260(비중 0), 비정규 코드 무시
    const collected = collectExtraHeldSpecsFromState(syntheticState, {
      aiAlphaIntents: {
        krx_stock_s: {
          trackId: 'krx_stock_s',
          targetWeights: {
            '086790': 0.35,
            '035420': 0.25,
            '018260': 0,
            INVALID_CODE: 0.1,
          },
        },
      },
    });

    assert.deepEqual(
      collected.map((s) => s.code),
      ['012330', '035420', '055550', '086790', '105560', '459580'],
    );
    // 기준 8/10종과 중복된 035420은 기준 포지션의 instrumentKind('stock')를 유지하고, 이월 krx_etf_e 단독 보유 459580은 'etf'로 추론됨
    assert.equal(collected.find((s) => s.code === '035420')?.instrumentKind, 'stock');
    assert.equal(collected.find((s) => s.code === '459580')?.instrumentKind, 'etf');
    assert.equal(collected.find((s) => s.code === '086790')?.instrumentKind, 'stock');

    // 스냅샷 미제공(null) 및 격리(targetWeights: null) 상태에서도 오류 없이 기존 8/10종 + 5bp + 10bp + 미정산 보유분이 모두 유지됨
    const onQuarantined = collectExtraHeldSpecsFromState(syntheticState, {
      aiAlphaIntents: {
        krx_stock_s: { trackId: 'krx_stock_s', targetWeights: null },
      },
      aiAlphaSnapshot: null,
    });
    assert.deepEqual(
      onQuarantined.map((s) => s.code),
      ['012330', '035420', '055550', '105560', '459580'],
    );
    assert.deepEqual(collectExtraHeldSpecsFromState(null, null), []);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

const ISOLATED_AI_ALPHA_ENV_KEYS = [
  'FORWARD_AI_ALPHA_TRACKS',
  'FORWARD_AI_ALPHA_SCORES_FILE',
  'FORWARD_PAPER_LEDGER_DIR',
  'GON_AI_ALPHA_DIR',
  'GON_ALPHA_FORWARD_PAPER_DIR',
  'HOME',
] as const;

async function withIsolatedForwardAiAlphaEnv<T>(
  overrides: Readonly<Partial<Record<(typeof ISOLATED_AI_ALPHA_ENV_KEYS)[number], string | undefined>>>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of ISOLATED_AI_ALPHA_ENV_KEYS) {
    saved.set(key, process.env[key]);
  }
  try {
    for (const key of ISOLATED_AI_ALPHA_ENV_KEYS) {
      if (key !== 'HOME') {
        delete process.env[key];
      }
    }
    for (const [key, val] of Object.entries(overrides)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
    return await fn();
  } finally {
    for (const [key, val] of saved.entries()) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  }
}

function listenEphemeralServer(server: Server): Promise<number> {
  return new Promise((resolvePort, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolvePort(addr.port);
    });
  });
}

function closeEphemeralServer(server: Server): Promise<void> {
  return new Promise((resolveClose) => {
    server.close(() => resolveClose());
  });
}

test('PR #514 후속 M1 + MN-4 (배치 통합): 동결 유니버스 외 AI 단독 보유(5bp/10bp) 및 당일 AI 단독 목표 종목에 미검증 기업행위 발생 시 CORP_ACTION_PENDING 보류', async () =>
  withIsolatedForwardAiAlphaEnv({}, async () => {
  const all2026Dates = krxTradingDates('2026-01-02', '2026-12-30');
  // T_0=2026-12-07, T_1=2026-12-08, T_2=2026-12-09
  const createSplitAwareMockTransport = (splitRule: {
    readonly code: string;
    readonly splitYmd: string;
    readonly ratioDen: number;
  }): { readonly transport: typeof fetch; readonly requestedCodes: Set<string> } => {
    const requestedCodes = new Set<string>();
    const transport: typeof fetch = async (input, init) => {
      const rawUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const parsed = new URL(rawUrl);

      if (method === 'POST' && parsed.pathname === '/oauth2/tokenP') {
        return new Response(
          JSON.stringify({
            access_token: 'mock_vts_token_m1_mn4',
            token_type: 'Bearer',
            expires_in: 86400,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'GET' &&
        parsed.pathname === '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice'
      ) {
        const code = parsed.searchParams.get('FID_INPUT_ISCD') ?? '005930';
        const orgAdj = parsed.searchParams.get('FID_ORG_ADJ_PRC') ?? '0'; // '1'=raw, '0'=adjusted
        const from = parsed.searchParams.get('FID_INPUT_DATE_1') ?? '';
        const to = parsed.searchParams.get('FID_INPUT_DATE_2') ?? '';
        requestedCodes.add(code);
        const base = 100_000 + (Number(code.slice(-3)) || 100) * 10;
        const windowDates = all2026Dates.filter((d) => d >= from && d <= to);
        const splitOccurredInView =
          code === splitRule.code && to >= splitRule.splitYmd;
        const output2 = windowDates
          .slice(-100)
          .reverse()
          .map((d) => {
            const idx = all2026Dates.indexOf(d);
            const preSplitRaw = Math.max(5_000, Math.round((base * (1 + 0.001 * idx)) / 500) * 500);
            let close = preSplitRaw;
            if (code === splitRule.code) {
              if (orgAdj === '1') {
                // raw: 분할일 이후에만 1/ratioDen 급락
                close = d >= splitRule.splitYmd ? Math.round(preSplitRaw / splitRule.ratioDen) : preSplitRaw;
              } else {
                // adjusted: 분할 발생 시 과거 일봉까지 소급 조정되어 연속성 유지(raw/adj 괴리 발생!)
                close = splitOccurredInView ? Math.round(preSplitRaw / splitRule.ratioDen) : preSplitRaw;
              }
            }
            const vol = 1_500_000;
            return {
              stck_bsop_date: d,
              stck_oprc: String(close),
              stck_hgpr: String(close + 100),
              stck_lwpr: String(close - 100),
              stck_clpr: String(close),
              acml_vol: String(vol),
              acml_tr_pbmn: String(close * vol),
            };
          });
        return new Response(
          JSON.stringify({ rt_cd: '0', msg_cd: 'MCA00000', msg1: '정상', output2 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response('NOT_FOUND', { status: 404 });
    };
    return { transport, requestedCodes };
  };

  // (A) 5bp 단독 원장 및 10bp 단독 원장 각각에서 동결 유니버스 외 AI 단독 보유 종목('105560')에
  //     T_2 미검증 5:1 액면분할이 발생하고 당일 AI 스냅샷이 미제공(격리)된 경우에도 시세 수집 + CORP_ACTION_PENDING 보류가 동작함
  for (const tierBps of [5, 10] as const) {
    const tmp = makeTempDir(`issue512-m1-held-${tierBps}bp-`);
    try {
      const ledgerDir = join(tmp, 'paper-forward');
      const aiAlphaDir = join(tmp, 'ai-alpha');
      const lockFile = join(tmp, 'kis.lock');
      const mock = createSplitAwareMockTransport({
        code: '105560',
        splitYmd: '20261209',
        ratioDen: 5,
      });
      const baseDeps = {
        resolveKisCredentials: async () => ({
          key: 'FAKE_KIS_KEY_M1',
          secret: 'FAKE_KIS_SECRET_M1',
          account: '50123456',
          product: '01',
        }),
        baseKisTransport: mock.transport,
        kisSpacingMs: 0,
        minWarmupBars: 140,
        fullLookbackCalendarDays: 260,
        resolveGitCommitSha: () => '3802148d403614871726873e6500869b3dc4331e',
        onAiAlphaIsolationWarning: () => {},
      };

      // T_0: 기준 유니버스(005930, 000660, 069500, 360750) 외 종목 105560을 트랙 S 단독 목표로 부트스트랩
      const bootRes = await runAlphaForwardPaperDailyBatch(
        {
          mode: 'bootstrap',
          t0Date: '2026-12-07',
          ledgerDir,
          aiAlphaDir,
          kisLockFile: lockFile,
          witnessMode: 'disabled',
          configInput: {
            stock2022Top40Codes: ['005930', '000660'],
            etfFull1x110Codes: ['069500', '360750'],
            pensionEligibleSpot98Codes: ['069500', '360750'],
            slippageTiersBps: [tierBps],
          },
          aiAlphaScoresSnapshot: makeTrackSOnlySnapshot('2026-12-07', { '105560': 0.8 }),
        },
        { ...baseDeps, nowKstFn: () => '2026-12-07T18:20:00+09:00' },
      );
      assert.equal(bootRes.ok, true);
      assert.equal(mock.requestedCodes.has('105560'), true, 'T_0 부트스트랩에서 동결 유니버스 외 당일 목표 종목 105560이 수집되어야 합니다.');

      // T_1: 105560 매수 체결 완료(aiAlphaPortfolios5bp 또는 10bp에만 단독 보유!) 후 보유 유지(null) 봉인
      const t1Res = await runAlphaForwardPaperDailyBatch(
        {
          mode: 'run',
          ledgerDir,
          aiAlphaDir,
          kisLockFile: lockFile,
          witnessMode: 'disabled',
          aiAlphaScoresSnapshot: makeTrackSOnlySnapshot('2026-12-08', null),
        },
        { ...baseDeps, nowKstFn: () => '2026-12-08T18:20:00+09:00' },
      );
      assert.equal(t1Res.ok, true);
      const stateAfterT1 = verifyForwardPaperChain(ledgerDir).state!;
      if (tierBps === 5) {
        assert.ok((stateAfterT1.aiAlphaPortfolios5bp?.krx_stock_s?.positions['105560']?.qty ?? 0) > 0);
        assert.equal(stateAfterT1.aiAlphaPortfolios10bp, undefined);
      } else {
        assert.ok((stateAfterT1.aiAlphaPortfolios10bp?.krx_stock_s?.positions['105560']?.qty ?? 0) > 0);
        assert.equal(stateAfterT1.aiAlphaPortfolios5bp, undefined);
      }

      // T_2: 스냅샷 미제공(격리) 상태 + 105560에 미검증 5:1 액면분할 발생 -> KIS 시세 조회에 105560이 포함되고 CORP_ACTION_PENDING 보류!
      mock.requestedCodes.clear();
      const t2Res = await runAlphaForwardPaperDailyBatch(
        {
          mode: 'run',
          ledgerDir,
          aiAlphaDir,
          kisLockFile: lockFile,
          witnessMode: 'disabled',
        },
        { ...baseDeps, nowKstFn: () => '2026-12-09T18:20:00+09:00' },
      );
      assert.equal(mock.requestedCodes.has('105560'), true, `${tierBps}bp 단독 보유 종목 105560이 KIS 수집에 포함되어야 합니다.`);
      assert.equal(t2Res.ok, false);
      assert.equal(t2Res.exitCode, 1);
      assert.equal(t2Res.code, 'CORP_ACTION_PENDING');
      assert.ok(t2Res.detail.includes('105560'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // (B) 기존 미보유이나 T_1 당일 AI 목표 종목에만 있는 동결 유니버스 외 신규 종목('086790')에 당일 미검증 5:1 분할이 발생한 경우 -> CORP_ACTION_PENDING 차단!
  const tmpTargetOnly = makeTempDir('issue512-m1-target-only-');
  try {
    const ledgerDir = join(tmpTargetOnly, 'paper-forward');
    const aiAlphaDir = join(tmpTargetOnly, 'ai-alpha');
    const lockFile = join(tmpTargetOnly, 'kis.lock');
    const mock = createSplitAwareMockTransport({
      code: '086790',
      splitYmd: '20261208',
      ratioDen: 5,
    });
    const baseDeps = {
      resolveKisCredentials: async () => ({
        key: 'FAKE_KIS_KEY_TARGET',
        secret: 'FAKE_KIS_SECRET_TARGET',
        account: '50123456',
        product: '01',
      }),
      baseKisTransport: mock.transport,
      kisSpacingMs: 0,
      minWarmupBars: 140,
      fullLookbackCalendarDays: 260,
      resolveGitCommitSha: () => '3802148d403614871726873e6500869b3dc4331e',
      onAiAlphaIsolationWarning: () => {},
    };

    const bootRes = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'bootstrap',
        t0Date: '2026-12-07',
        ledgerDir,
        aiAlphaDir,
        kisLockFile: lockFile,
        witnessMode: 'disabled',
        configInput: {
          stock2022Top40Codes: ['005930', '000660'],
          etfFull1x110Codes: ['069500', '360750'],
          pensionEligibleSpot98Codes: ['069500', '360750'],
          slippageTiersBps: [10],
        },
        aiAlphaScoresSnapshot: makeTrackSOnlySnapshot('2026-12-07', { '005930': 0.5 }),
      },
      { ...baseDeps, nowKstFn: () => '2026-12-07T18:20:00+09:00' },
    );
    assert.equal(bootRes.ok, true);
    assert.equal(mock.requestedCodes.has('086790'), false);

    mock.requestedCodes.clear();
    const t1TargetSplitRes = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'run',
        ledgerDir,
        aiAlphaDir,
        kisLockFile: lockFile,
        witnessMode: 'disabled',
        aiAlphaScoresSnapshot: makeTrackSOnlySnapshot('2026-12-08', { '086790': 0.7, '032830': 0 }),
      },
      { ...baseDeps, nowKstFn: () => '2026-12-08T18:20:00+09:00' },
    );
    assert.equal(mock.requestedCodes.has('086790'), true, '당일 AI 목표 종목(비중 > 0) 086790이 시세 수집에 포함되어야 합니다.');
    assert.equal(mock.requestedCodes.has('032830'), false, '비중 0인 종목 032830은 불필요하게 수집하지 않아야 합니다.');
    assert.equal(t1TargetSplitRes.ok, false);
    assert.equal(t1TargetSplitRes.code, 'CORP_ACTION_PENDING');
    assert.ok(t1TargetSplitRes.detail.includes('086790'));
  } finally {
    rmSync(tmpTargetOnly, { recursive: true, force: true });
  }
  }));

test('소유자 결정 item:783: 18:15 전진검증 기본 구성이 트랙 S 단독(krx_stock_s)으로 동작하며 krx_etf_e 스냅샷 없이도 정상 부트스트랩·정산·봉인되고 M2 디스크 재해시 검증이 변조를 차단', async () =>
  withIsolatedForwardAiAlphaEnv({}, async () => {
  // 1) 상수 · 파서 · systemd 유닛 기본값 정합 검증
  assert.deepEqual(DEFAULT_AI_ALPHA_ACTIVE_FORWARD_TRACKS, ['krx_stock_s']);
  assert.deepEqual(DEFAULT_FORWARD_AI_ALPHA_ACTIVE_TRACK_IDS, ['krx_stock_s']);
  assert.deepEqual(parseForwardAiAlphaTrackIds(undefined), ['krx_stock_s']);
  assert.deepEqual(parseForwardAiAlphaTrackIds('krx_stock_s, krx_stock_s'), ['krx_stock_s']);
  assert.deepEqual(
    parseAlphaForwardPaperDailyCliArgs(['--run', '--ai-alpha-tracks', 'krx_stock_s']).options
      .aiAlphaActiveTracks,
    ['krx_stock_s'],
  );
  assert.throws(() => parseForwardAiAlphaTrackIds('invalid_track'), /허용되지 않은 AI Alpha/);
  assert.throws(() => parseForwardAiAlphaTrackIds(''), /비어 있거나/);

  const systemdServiceRaw = readFileSync(
    join(import.meta.dirname, '..', 'deploy', 'systemd', 'gon-stock03-alpha-forward-paper.service'),
    'utf8',
  );
  assert.ok(systemdServiceRaw.includes('Environment=FORWARD_AI_ALPHA_TRACKS=krx_stock_s'));

  // 스냅샷에 3트랙이 모두 포함되어 있어도 기본 deriveForwardAiAlphaTracksFromSnapshot은 krx_stock_s 단독만 도출
  const full3TrackSnap = makeValidSnapshot('2026-12-07');
  const derivedDefault = deriveForwardAiAlphaTracksFromSnapshot(full3TrackSnap);
  assert.deepEqual(
    derivedDefault.map((t) => t.trackId),
    ['krx_stock_s'],
  );

  // 2) krx_etf_e 및 dual_ab 엔트리가 아예 없는 트랙 S 단독 스냅샷으로 부트스트랩 -> 익일 정산·봉인 + M2 디스크 재해시 검증
  const tmp = makeTempDir('issue512-track-s-default-');
  clearAiAlphaStoreCache();
  try {
    const ledgerDir = join(tmp, 'paper-forward');
    const aiAlphaDir = join(tmp, 'ai-alpha');
    const lockFile = join(tmp, 'kis.lock');
    const all2026Dates = krxTradingDates('2026-01-02', '2026-12-30');
    const mockTransport = createMockKisTransportForDates(all2026Dates);
    const warnings: AiAlphaIsolationLogEvent[] = [];

    const baseDeps = {
      resolveKisCredentials: async () => ({
        key: 'FAKE_KIS_KEY_TRACK_S',
        secret: 'FAKE_KIS_SECRET_TRACK_S',
        account: '50123456',
        product: '01',
      }),
      baseKisTransport: mockTransport,
      kisSpacingMs: 0,
      minWarmupBars: 140,
      fullLookbackCalendarDays: 260,
      resolveGitCommitSha: () => '3802148d403614871726873e6500869b3dc4331e',
      onAiAlphaIsolationWarning: (ev: AiAlphaIsolationLogEvent) => {
        warnings.push(ev);
      },
    };

    // configInput.aiAlphaTracks 미지정 기본 부트스트랩 + 트랙 S 단독 스냅샷(krx_etf_e 없음)
    const t0StockOnly = makeTrackSOnlySnapshot('2026-12-07', { '005930': 0.6, '000660': 0.4 });
    assert.equal(t0StockOnly.tracks.krx_etf_e, undefined);
    assert.equal(t0StockOnly.tracks.dual_ab, undefined);

    const bootRes = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'bootstrap',
        t0Date: '2026-12-07',
        ledgerDir,
        aiAlphaDir,
        kisLockFile: lockFile,
        witnessMode: 'local-only',
        configInput: {
          stock2022Top40Codes: ['005930', '000660'],
          etfFull1x110Codes: ['069500', '360750'],
          pensionEligibleSpot98Codes: ['069500', '360750'],
          slippageTiersBps: [10],
        },
        aiAlphaScoresSnapshot: t0StockOnly,
      },
      { ...baseDeps, nowKstFn: () => '2026-12-07T18:20:00+09:00' },
    );
    assert.equal(bootRes.ok, true);
    assert.equal(bootRes.code, 'BOOTSTRAPPED_AND_SEALED');
    assert.equal(bootRes.aiAlphaIsolation?.status, 'sealed');
    assert.equal(warnings.length, 0);

    // T_1 실행: krx_etf_e 없는 트랙 S 단독 스냅샷으로 전일 트랙 S 주문서 체결·정산 및 당일 봉인
    const t1StockOnly = makeTrackSOnlySnapshot('2026-12-08', { '005930': 0.5, '000660': 0.5 });
    const runRes = await runAlphaForwardPaperDailyBatch(
      {
        mode: 'run',
        ledgerDir,
        aiAlphaDir,
        kisLockFile: lockFile,
        witnessMode: 'local-only',
        aiAlphaScoresSnapshot: t1StockOnly,
      },
      { ...baseDeps, nowKstFn: () => '2026-12-08T18:20:00+09:00' },
    );
    assert.equal(runRes.ok, true);
    assert.equal(runRes.code, 'SETTLED_AND_SEALED');
    assert.equal(runRes.aiAlphaIsolation?.status, 'sealed');
    assert.equal(warnings.length, 0);

    const verified = verifyForwardPaperChain(ledgerDir);
    assert.equal(verified.valid, true);
    assert.deepEqual(
      verified.state?.frozenConfig.aiAlphaTracks?.map((t) => t.trackId),
      ['krx_stock_s'],
    );
    assert.ok((verified.state?.aiAlphaPortfolios10bp?.krx_stock_s?.tradeCount ?? 0) > 0);
    assert.equal(verified.state?.aiAlphaPortfolios10bp?.krx_etf_e, undefined);

    // 3) M2 디스크 latest-scores.json 재해시(snapshotSha256) 교차 검증 소비자 확인(정상 통과 -> 1필드 변조 시 차단)
    const scoresFilePath = join(aiAlphaDir, AI_ALPHA_LATEST_SCORES_FILENAME);
    const okCheck = verifyAiAlphaLatestScoresAgainstForwardChain({
      ledgerDir,
      latestScoresFilePath: scoresFilePath,
    });
    assert.equal(okCheck.valid, true);
    assert.equal(okCheck.linked, true);

    const cliLinesOk: string[] = [];
    const cliOk = runForwardPaperCli(
      ['verify-chain', '--ledger-dir', ledgerDir, '--ai-alpha-dir', aiAlphaDir, '--json'],
      (line) => cliLinesOk.push(line),
    );
    assert.equal(cliOk.exitCode, 0);
    assert.equal((JSON.parse(cliLinesOk[0]!) as { valid: boolean }).valid, true);

    clearAiAlphaStoreCache();
    const storeViewOk = readAiAlphaLatestScoresView(aiAlphaDir, ledgerDir);
    assert.equal(storeViewOk.available, true);

    // 디스크 latest-scores.json의 alphaScore만 사후 변조(JSON 스키마는 유효하나 snapshotSha256 불일치!)
    const tamperedSnap = JSON.parse(readFileSync(scoresFilePath, 'utf8')) as {
      scores: Array<{ alphaScore: number }>;
    };
    tamperedSnap.scores[0]!.alphaScore = 9.99;
    writeFileSync(scoresFilePath, `${JSON.stringify(tamperedSnap, null, 2)}\n`, 'utf8');

    const badCheck = verifyAiAlphaLatestScoresAgainstForwardChain({
      ledgerDir,
      latestScoresFilePath: scoresFilePath,
    });
    assert.equal(badCheck.valid, false);
    assert.equal(badCheck.errorCode, 'LATEST_SCORES_SNAPSHOT_SHA256_MISMATCH');

    const cliLinesBad: string[] = [];
    const cliBad = runForwardPaperCli(
      ['verify-chain', '--ledger-dir', ledgerDir, '--ai-alpha-dir', aiAlphaDir, '--json'],
      (line) => cliLinesBad.push(line),
    );
    assert.equal(cliBad.exitCode, 1);
    const cliBadJson = JSON.parse(cliLinesBad[0]!) as { valid: boolean; errorCode: string };
    assert.equal(cliBadJson.valid, false);
    assert.equal(cliBadJson.errorCode, 'LATEST_SCORES_SNAPSHOT_SHA256_MISMATCH');

    clearAiAlphaStoreCache();
    const storeViewBad = readAiAlphaLatestScoresView(aiAlphaDir, ledgerDir);
    assert.equal(storeViewBad.available, false);
    assert.ok(storeViewBad.reason?.includes('snapshotSha256'));
  } finally {
    clearAiAlphaStoreCache();
    rmSync(tmp, { recursive: true, force: true });
  }
  }));

test('PR #518 R2 감사 회귀 (M-1 · m1 · m2 · m3): HTTP latest-scores 기본 원장 경로 대체·우회 3종(ledgerRef 삭제·비-V1 schemaVersion·체인 부재) Fail-Closed 차단 및 환경변수/단일 판독 격리 검증', async () => {
  const tmp = makeTempDir('issue518-r2-m1-');
  const prevSnapshotEnv = new Map<string, string | undefined>();
  for (const key of ISOLATED_AI_ALPHA_ENV_KEYS) {
    prevSnapshotEnv.set(key, process.env[key]);
  }
  try {
    const fakeHome = join(tmp, 'fake-home');
    mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
    const defaultLedgerDir = join(fakeHome, '.local', 'share', 'gon-stock03', 'paper-forward');
    const defaultAiAlphaDir = join(fakeHome, '.local', 'share', 'gon-stock03', 'ai-alpha');
    const lockFile = join(tmp, 'kis.lock');
    const all2026Dates = krxTradingDates('2026-01-02', '2026-12-30');
    const mockTransport = createMockKisTransportForDates(all2026Dates);
    const baseDeps = {
      resolveKisCredentials: async () => ({
        key: 'FAKE_KIS_KEY_R2',
        secret: 'FAKE_KIS_SECRET_R2',
        account: '50123456',
        product: '01',
      }),
      baseKisTransport: mockTransport,
      kisSpacingMs: 0,
      minWarmupBars: 140,
      fullLookbackCalendarDays: 260,
      resolveGitCommitSha: () => 'f852b8d7903ca9b1973a4289026b982f1b7e1495',
      onAiAlphaIsolationWarning: () => {},
    };

    // =========================================================================
    // 1) [M-1] forwardPaperDir 미지정(undefined / "") 시 HOME 기반 기본 원장 경로 대체 및 우회 차단 검증
    // =========================================================================
    await withIsolatedForwardAiAlphaEnv({ HOME: fakeHome }, async () => {
      clearAiAlphaStoreCache();

      // (1-a) 체인 파일도 없고 ledgerRef도 없는 초기 V1 파일 -> available: true 유지
      mkdirSync(defaultAiAlphaDir, { recursive: true, mode: 0o700 });
      const scoresPath = join(defaultAiAlphaDir, AI_ALPHA_LATEST_SCORES_FILENAME);
      const unsealedInitialSnap = makeTrackSOnlySnapshot('2026-12-07', { '005930': 0.5 });
      writeFileSync(scoresPath, `${JSON.stringify(unsealedInitialSnap, null, 2)}\n`, 'utf8');
      assert.equal(readAiAlphaLatestScoresView(undefined, undefined).available, true);

      // (1-b) ledgerRef가 존재하는데 기본 원장에 체인 파일이 부재 -> Fail-Closed(available: false)!
      clearAiAlphaStoreCache();
      const orphanRefSnap: AiAlphaLatestScoresSnapshotV1 = {
        ...unsealedInitialSnap,
        ledgerRef: {
          runId: 'orphan-run',
          signalDate: '2026-12-07',
          targetExecDate: '2026-12-08',
          stepIndex: 0,
          intentSealSha256: 'a'.repeat(64),
          inputBarsSnapshotSha256: 'b'.repeat(64),
        },
      };
      writeFileSync(scoresPath, `${JSON.stringify(orphanRefSnap, null, 2)}\n`, 'utf8');
      const noChainWithRefView = readAiAlphaLatestScoresView(undefined, undefined);
      assert.equal(noChainWithRefView.available, false);
      assert.ok(noChainWithRefView.reason?.includes('해시체인 파일을 찾을 수 없습니다'));

      // (1-c) 실제 기본 원장(fakeHome/.local/share/gon-stock03/paper-forward) 부트스트랩 + 정본 봉인 latest-scores.json 생성
      const bootRes = await runAlphaForwardPaperDailyBatch(
        {
          mode: 'bootstrap',
          t0Date: '2026-12-07',
          kisLockFile: lockFile,
          witnessMode: 'local-only',
          configInput: {
            stock2022Top40Codes: ['005930', '000660'],
            etfFull1x110Codes: ['069500', '360750'],
            pensionEligibleSpot98Codes: ['069500', '360750'],
            slippageTiersBps: [10],
          },
          aiAlphaScoresSnapshot: unsealedInitialSnap,
        },
        { ...baseDeps, nowKstFn: () => '2026-12-07T18:20:00+09:00' },
      );
      assert.equal(bootRes.ok, true);
      assert.equal(bootRes.ledgerDir, defaultLedgerDir);
      const validSealedRaw = readFileSync(scoresPath, 'utf8');

      // forwardPaperDir가 undefined인 HTTP createResearchMount(server/http.ts 기본 상태 재현) 기동
      const wsDbPath = join(tmp, 'ws.sqlite');
      const resDbPath = join(tmp, 'res.sqlite');
      const mount = createResearchMount(
        { getRiskHalted: () => false, getWorkspaceDbPath: () => wsDbPath },
        {
          workspaceDbPath: wsDbPath,
          researchDbPath: resDbPath,
          // aiAlphaDir 및 forwardPaperDir를 생략해 기본 경로 대체(resolveDefaultForwardPaperLedgerDir) 실증
          forwardPaperDir: undefined,
        },
      );
      const server = createServer((req, res) => {
        const url = req.url ?? '/';
        if (url.startsWith('/api/research')) {
          void mount.handle(req, res, url.slice('/api/research'.length) || '/');
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      const port = await listenEphemeralServer(server);
      const endpoint = `http://127.0.0.1:${port}/api/research/ai-alpha/latest-scores`;

      try {
        // 정본 봉인 파일 -> HTTP 200 & available: true
        clearAiAlphaStoreCache();
        const okHttp = await fetch(endpoint);
        assert.equal(okHttp.status, 200);
        const okBody = (await okHttp.json()) as { available: boolean };
        assert.equal(okBody.available, true);
        // 빈 문자열("") forwardPaperDir 전달 시에도 동일하게 기본 원장 경로로 대체되어 검증 통과
        assert.equal(readAiAlphaLatestScoresView(undefined, '   ').available, true);

        // 우회 시도 1: 체인이 존재하는 상태에서 ledgerRef 키만 삭제(본문 변조 포함) -> LATEST_SCORES_LEDGER_REF_MISSING 차단!
        const strippedRefObj = JSON.parse(validSealedRaw) as Record<string, unknown>;
        delete strippedRefObj.ledgerRef;
        writeFileSync(scoresPath, `${JSON.stringify(strippedRefObj, null, 2)}\n`, 'utf8');
        clearAiAlphaStoreCache();
        const strippedRes = await fetch(endpoint);
        const strippedJson = (await strippedRes.json()) as { available: boolean; reason?: string };
        assert.equal(strippedJson.available, false);
        assert.ok(strippedJson.reason?.includes('LATEST_SCORES_LEDGER_REF_MISSING'));

        // 우회 시도 2: schemaVersion을 비-V1('ai-alpha-latest-scores/2')로 변조 -> Fail-Closed 차단!
        const nonV1Obj = JSON.parse(validSealedRaw) as Record<string, unknown>;
        nonV1Obj.schemaVersion = 'ai-alpha-latest-scores/2';
        writeFileSync(scoresPath, `${JSON.stringify(nonV1Obj, null, 2)}\n`, 'utf8');
        clearAiAlphaStoreCache();
        const nonV1Res = await fetch(endpoint);
        const nonV1Json = (await nonV1Res.json()) as { available: boolean; reason?: string };
        assert.equal(nonV1Json.available, false);
        assert.ok(nonV1Json.reason?.includes('schemaVersion'));

        // 우회 시도 3: 체인이 존재하는 상태에서 schemaVersion 키와 ledgerRef 키를 모두 삭제해 레거시로 위장 -> Fail-Closed 차단!
        const unversionedDisguise = JSON.parse(validSealedRaw) as Record<string, unknown>;
        delete unversionedDisguise.schemaVersion;
        delete unversionedDisguise.ledgerRef;
        writeFileSync(scoresPath, `${JSON.stringify(unversionedDisguise, null, 2)}\n`, 'utf8');
        clearAiAlphaStoreCache();
        const disguiseRes = await fetch(endpoint);
        const disguiseJson = (await disguiseRes.json()) as { available: boolean; reason?: string };
        assert.equal(disguiseJson.available, false);
        assert.ok(disguiseJson.reason?.includes('정본 스키마 검증이 필수'));

        // 정본 복원 시 다시 available: true 복구 확인
        writeFileSync(scoresPath, validSealedRaw, 'utf8');
        clearAiAlphaStoreCache();
        const restoredJson = (await (await fetch(endpoint)).json()) as { available: boolean };
        assert.equal(restoredJson.available, true);
      } finally {
        await closeEphemeralServer(server);
        await mount.close();
      }
    });

    // =========================================================================
    // 2) [m3] FORWARD_AI_ALPHA_TRACKS 오타가 있어도 AI 미사용 기준 8/10종 배치는 중단되지 않음
    // =========================================================================
    await withIsolatedForwardAiAlphaEnv(
      { FORWARD_AI_ALPHA_TRACKS: 'typo_nonexistent_track' },
      async () => {
        const baselineLedgerDir = join(tmp, 'baseline-only-ledger');
        const boot8 = await runAlphaForwardPaperDailyBatch(
          {
            mode: 'bootstrap',
            t0Date: '2026-12-07',
            ledgerDir: baselineLedgerDir,
            kisLockFile: lockFile,
            witnessMode: 'disabled',
            configInput: {
              stock2022Top40Codes: ['005930', '000660'],
              etfFull1x110Codes: ['069500', '360750'],
              pensionEligibleSpot98Codes: ['069500', '360750'],
              slippageTiersBps: [10],
            },
          },
          { ...baseDeps, nowKstFn: () => '2026-12-07T18:20:00+09:00' },
        );
        assert.equal(boot8.ok, true);
        assert.equal(boot8.code, 'BOOTSTRAPPED_AND_SEALED');

        const run8 = await runAlphaForwardPaperDailyBatch(
          {
            mode: 'run',
            ledgerDir: baselineLedgerDir,
            kisLockFile: lockFile,
            witnessMode: 'disabled',
          },
          { ...baseDeps, nowKstFn: () => '2026-12-08T18:20:00+09:00' },
        );
        assert.equal(run8.ok, true);
        assert.equal(run8.code, 'SETTLED_AND_SEALED');
      },
    );

    // =========================================================================
    // 3) [m2 & m1] 기동결 3트랙 원장의 --run은 FORWARD_AI_ALPHA_TRACKS=krx_stock_s env로 축소·격리되지 않으며,
    //    KIS 시세 수집 도중 디스크 스코어 파일이 덮어쓰여도 진입 시점 단일 판독 스냅샷으로 일관 봉인(TOCTOU 차단)
    // =========================================================================
    await withIsolatedForwardAiAlphaEnv(
      { FORWARD_AI_ALPHA_TRACKS: 'krx_stock_s' },
      async () => {
        const threeTrackLedger = join(tmp, 'three-track-ledger');
        const threeTrackAiDir = join(tmp, 'three-track-ai');
        mkdirSync(threeTrackAiDir, { recursive: true, mode: 0o700 });

        const boot3 = await runAlphaForwardPaperDailyBatch(
          {
            mode: 'bootstrap',
            t0Date: '2026-12-07',
            ledgerDir: threeTrackLedger,
            aiAlphaDir: threeTrackAiDir,
            kisLockFile: lockFile,
            witnessMode: 'disabled',
            configInput: {
              stock2022Top40Codes: ['005930', '000660'],
              etfFull1x110Codes: ['069500', '360750'],
              pensionEligibleSpot98Codes: ['069500', '360750'],
              slippageTiersBps: [10],
              aiAlphaTracks: makeSampleAiTracks(),
            },
            aiAlphaScoresSnapshot: makeValidSnapshot('2026-12-07'),
          },
          { ...baseDeps, nowKstFn: () => '2026-12-07T18:20:00+09:00' },
        );
        assert.equal(boot3.ok, true);
        assert.equal(boot3.aiAlphaIsolation?.status, 'sealed');

        const inputScoresFile = join(tmp, 't1-input-scores.json');
        const originalT1Snap = makeValidSnapshot('2026-12-08');
        const originalT1Sha = computeAiAlphaLatestScoresSnapshotSha256(originalT1Snap);
        writeFileSync(inputScoresFile, `${JSON.stringify(originalT1Snap, null, 2)}\n`, 'utf8');

        let mutatedMidCollection = false;
        const run3 = await runAlphaForwardPaperDailyBatch(
          {
            mode: 'run',
            ledgerDir: threeTrackLedger,
            aiAlphaDir: threeTrackAiDir,
            kisLockFile: lockFile,
            witnessMode: 'disabled',
            aiAlphaScoresFile: inputScoresFile,
          },
          {
            ...baseDeps,
            kisLockChunkSize: 1,
            onBetweenKisLockChunks: () => {
              if (!mutatedMidCollection) {
                mutatedMidCollection = true;
                // 시세 수집 도중 외부 프로세스가 디스크 파일을 다른 날짜/내용으로 덮어쓰는 TOCTOU 공격 모사
                writeFileSync(
                  inputScoresFile,
                  `${JSON.stringify(makeValidSnapshot('2026-12-01'), null, 2)}\n`,
                  'utf8',
                );
              }
            },
            nowKstFn: () => '2026-12-08T18:20:00+09:00',
          },
        );
        assert.equal(mutatedMidCollection, true);
        assert.equal(run3.ok, true);
        assert.equal(run3.code, 'SETTLED_AND_SEALED');
        // m2: FORWARD_AI_ALPHA_TRACKS=krx_stock_s env에도 불구하고 기동결 3트랙이 격리 없이 전부 정상 봉인됨
        // m1: 수집 도중 파일 변조에도 불구하고 진입 시 단일 판독한 originalT1Sha로 봉인됨
        assert.equal(run3.aiAlphaIsolation?.status, 'sealed');
        assert.equal(run3.aiAlphaIsolation?.snapshotSha256, originalT1Sha);
      },
    );
  } finally {
    clearAiAlphaStoreCache();
    for (const [key, val] of prevSnapshotEnv.entries()) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});
