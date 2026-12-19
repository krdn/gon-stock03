/**
 * AI Alpha Lab 시각화·도움말·종목명 읽기 전용 보강 단위 테스트.
 *
 * - 백엔드 `latest-scores` 종목명 보강(인프로세스 Store 마스터 · 정적 폴백 · 미확인 코드 안전 폴백 · 디스크 무훼손 · SQLite 미생성) 검증.
 * - 프론트엔드 시각화 4종 순수 모델 헬퍼 및 M2 레짐 인덱스 보존·용어 사전 10종 계약 검증.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  enrichLatestScoresSnapshotNames,
  readAiAlphaLatestScoresView,
} from '../server/research/ai-alpha-store.ts';
import { createResearchMount } from '../server/research/routes.ts';
import { Store } from '../server/store.ts';
import {
  buildHeadToHeadChartModel,
  buildPhaseDispersionChartModel,
  buildPortfolioAllocationModel,
  buildWfoFoldChartModel,
  formatScoreInstrumentLabel,
  normalizeLatestScores,
  summarizeRegimeInsight,
} from '../src/components/research/ai-alpha-helpers.ts';
import { AI_ALPHA_GLOSSARY_ITEMS } from '../src/components/research/AiAlphaHelpWidgets.tsx';

test('종목명 읽기 전용 보강: 외부 마스터 리졸버·정적 폴백·기존 이름 보존·미확인 코드 안전 폴백(가상명 금지)', () => {
  const inputSnapshot = {
    asOfDate: '2026-12-18',
    scores: [
      { rank: 1, code: '043260', name: null, alphaScore: 0.91, targetWeight: 0.1 },
      { rank: 2, code: '005930', name: null, alphaScore: 0.85, targetWeight: 0.08 },
      { rank: 3, code: '000660', name: '기존명유지', alphaScore: 0.8, targetWeight: 0.06 },
      { rank: 4, code: '999999', name: null, alphaScore: 0.5, targetWeight: 0 },
    ],
    tracks: {
      krx_stock_s: {
        trackId: 'krx_stock_s',
        scores: [
          { rank: 1, code: '043260', name: '', alphaScore: 0.91, targetWeight: 0.1 },
          { rank: 2, code: '069500', name: null, alphaScore: 0.7, targetWeight: 0.05 },
        ],
      },
    },
  };

  const enriched = enrichLatestScoresSnapshotNames(inputSnapshot, codes => {
    const map = new Map<string, string>();
    if (codes.includes('043260')) map.set('043260', '성호전자');
    return map;
  });

  // 원본 입력 객체는 절대 변경되지 않아야 한다.
  assert.equal(inputSnapshot.scores[0]?.name, null);

  const scores = enriched.scores as Array<{ code: string; name: string | null }>;
  assert.equal(scores[0]?.name, '성호전자');
  assert.equal(scores[1]?.name, '삼성전자'); // 정적 KRX 폴백
  assert.equal(scores[2]?.name, '기존명유지'); // 기존 유효 이름 보존
  assert.equal(scores[3]?.name, null); // 조회 불가 코드는 가상 이름 생성 금지

  const trackScores = (
    enriched.tracks as { krx_stock_s: { scores: Array<{ code: string; name: string | null }> } }
  ).krx_stock_s.scores;
  assert.equal(trackScores[0]?.name, '성호전자');
  assert.equal(trackScores[1]?.name, 'KODEX 200');

  // 외부 리졸버가 예외를 던져도 정적 폴백으로 안전 강등한다.
  const degraded = enrichLatestScoresSnapshotNames(inputSnapshot, () => {
    throw new Error('store closed');
  });
  const degradedScores = degraded.scores as Array<{ code: string; name: string | null }>;
  assert.equal(degradedScores[0]?.name, null);
  assert.equal(degradedScores[1]?.name, '삼성전자');
  assert.equal(degradedScores[3]?.name, null);
});

test('Store.lookupMasterNamesReadOnly 및 GET /api/research/ai-alpha/latest-scores 통합 보강(디스크 무훼손·SQLite 미생성)', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'ai-alpha-names-'));
  const aiDir = join(rootDir, 'ai-alpha');
  const forwardDir = join(rootDir, 'forward-paper');
  const researchDbPath = join(rootDir, 'research.sqlite');
  const workspaceDbPath = join(rootDir, 'workspace.sqlite');
  mkdirSync(aiDir, { recursive: true });

  const rawJson = JSON.stringify({
    asOfDate: '2026-12-18',
    track: 'krx_stock_s',
    regimeProbs: [0.2, 0.55, 0.25],
    regimeLabels: ['상승/저변동', '횡보', '하락/고변동'],
    scores: [
      { rank: 1, code: '043260', name: null, alphaScore: 0.88, targetWeight: 0.1 },
      { rank: 2, code: '005930', name: null, alphaScore: 0.72, targetWeight: 0.08 },
      { rank: 3, code: '888888', name: null, alphaScore: 0.41, targetWeight: 0 },
    ],
  });
  const scoresPath = join(aiDir, 'latest-scores.json');
  writeFileSync(scoresPath, rawJson, 'utf8');

  // 인메모리 Store에 마스터 종목 1건(043260 성호전자) 등록 후 읽기 전용 조회 검증
  const memStore = new Store(':memory:');
  let mount: ReturnType<typeof createResearchMount> | null = null;
  let server: Server | null = null;
  try {
    memStore.saveMasters([
      {
        exchange: 'KOSDAQ',
        source: 'https://new.real.download.dws.co.kr/common/master/kosdaq_code.mst.zip',
        sha256: 'a'.repeat(64),
        collectedAt: '2026-12-18T06:00:00.000Z',
        rows: [
          {
            code: '043260',
            isin: 'KR7043260008',
            name: '성호전자',
            exchange: 'KOSDAQ',
            kind: 'stock',
            group: 'ST',
          },
        ],
      },
    ]);

    const directMap = memStore.lookupMasterNamesReadOnly(['043260', '999999']);
    assert.equal(directMap.get('043260'), '성호전자');
    assert.equal(directMap.has('999999'), false);

    // 1) 리졸버 주입 HTTP 조회: 043260(인메모리 마스터) + 005930(정적 폴백) + 888888(null 유지)
    mount = createResearchMount(
      { getRiskHalted: () => false, getWorkspaceDbPath: () => workspaceDbPath },
      {
        researchDbPath,
        workspaceDbPath,
        aiAlphaDir: aiDir,
        forwardPaperDir: forwardDir,
        resolveSymbolNames: codes => memStore.lookupMasterNamesReadOnly(codes),
      },
    );
    const activeMount = mount;
    server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      void activeMount.handle(req, res, pathname);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    const res = await fetch(`http://127.0.0.1:${addr.port}/api/research/ai-alpha/latest-scores`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      available: boolean;
      snapshot: { scores: Array<{ code: string; name: string | null }> };
    };
    assert.equal(body.available, true);
    assert.equal(body.snapshot.scores[0]?.name, '성호전자');
    assert.equal(body.snapshot.scores[1]?.name, '삼성전자');
    assert.equal(body.snapshot.scores[2]?.name, null);

    // 디스크 파일 무훼손 및 research.sqlite / workspace.sqlite 미생성 확인
    assert.equal(readFileSync(scoresPath, 'utf8'), rawJson);
    assert.equal(existsSync(researchDbPath), false);
    assert.equal(existsSync(workspaceDbPath), false);

    // 2) 리졸버 미주입 직접 호출 시에도 정적 폴백만 동작하고 043260은 null 안전 폴백
    const directView = readAiAlphaLatestScoresView(aiDir, forwardDir);
    assert.equal(directView.available, true);
    const directScores = (directView.snapshot?.scores ?? []) as Array<{ code: string; name: string | null }>;
    assert.equal(directScores[0]?.name, null);
    assert.equal(directScores[1]?.name, '삼성전자');
    assert.equal(directScores[2]?.name, null);
  } finally {
    if (server) {
      server.close();
      await once(server, 'close').catch(() => {});
    }
    if (mount) await mount.close();
    memStore.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('시각화 1 헬퍼: AI vs 인간 정면 승부 차트 및 5요일 위상 분산 차트 모델 계산', () => {
  const h2h = buildHeadToHeadChartModel([
    {
      strategyId: 'ai_s',
      label: 'AI Alpha (5일 분할)',
      category: 'ai',
      track: 'krx_stock_s',
      costMultiplier: 1,
      totalReturnPct: 36.0,
      maxDrawdownPct: -9.0,
      sharpe: 1.5,
    },
    {
      strategyId: 'human_b5a',
      label: '인간 전략 B-5a',
      category: 'human',
      track: 'krx_stock_s',
      costMultiplier: 1,
      totalReturnPct: -12.0,
      maxDrawdownPct: -18.0,
      sharpe: -0.5,
    },
  ]);

  assert.equal(h2h.rows.length, 2);
  // min=-12, max=36 => span=48, zeroPct=25%
  assert.equal(Math.round(h2h.returnZeroPct), 25);
  assert.equal(h2h.rows[0]?.returnDirection, 'pos');
  assert.equal(Math.round(h2h.rows[0]?.returnWidthPct ?? 0), 75);
  assert.equal(h2h.rows[1]?.returnDirection, 'neg');
  assert.equal(Math.round(h2h.rows[1]?.returnOffsetPct ?? 0), 0);
  assert.equal(Math.round(h2h.rows[1]?.returnWidthPct ?? 0), 25);
  // MDD: -9 vs -18 => 50% vs 100%
  assert.equal(Math.round(h2h.rows[0]?.mddWidthPct ?? 0), 50);
  assert.equal(Math.round(h2h.rows[1]?.mddWidthPct ?? 0), 100);

  const phase = buildPhaseDispersionChartModel([
    {
      strategyId: 'human_b5a',
      label: '인간 전략 B-5a (주간)',
      totalReturnsByOffsetPct: [14.0, 26.5, 19.2, 31.0, 17.5],
      medianTotalReturnPct: 19.2,
      stdTotalReturnPct: 6.2,
      rangeTotalReturnPct: 17.0,
    },
    {
      strategyId: 'main_daily_rebal',
      label: 'Main Daily Strategy (domain sustain)',
      totalReturnsByOffsetPct: [12.0, 22.0, 18.0, 24.0, 15.0],
      medianTotalReturnPct: 18.0,
      stdTotalReturnPct: 4.5,
      rangeTotalReturnPct: 12.0,
    },
    {
      strategyId: 'ai_tranche',
      label: 'AI Alpha 5일 분할',
      totalReturnsByOffsetPct: [34.2, 34.2, 34.2, 34.2, 34.2],
      medianTotalReturnPct: 34.2,
      stdTotalReturnPct: 0,
      rangeTotalReturnPct: 0,
    },
  ]);

  assert.equal(phase.hasValidData, true);
  assert.equal(phase.rows[0]?.isZeroDispersion, false);
  assert.equal(phase.rows[0]?.isAiLike, false);
  assert.equal(phase.rows[0]?.rangePct, 17.0);
  // 부분 문자열 'ai'를 포함한 main / daily / domain / sustain은 AI 전략으로 오탐되지 않아야 한다.
  assert.equal(phase.rows[1]?.isAiLike, false);
  assert.equal(phase.rows[2]?.isZeroDispersion, true);
  assert.equal(phase.rows[2]?.isAiLike, true);
  assert.equal(phase.rows[2]?.rangePct, 0);
});

test('시각화 2 헬퍼: 포트폴리오 주식·현금 배분 클램핑, 12% 상한선, 전량 현금 및 종목명 포맷', () => {
  const normalized = normalizeLatestScores({
    asOfDate: '2026-12-18',
    scores: [
      { rank: 1, code: '043260', name: '성호전자', alphaScore: 0.9, targetWeight: 0.12 },
      { rank: 2, code: '005930', name: '삼성전자', alphaScore: 0.85, targetWeight: 0.14 },
      { rank: 3, code: '999999', name: null, alphaScore: 0.7, targetWeight: 0 },
    ],
  });
  assert.ok(normalized);

  const alloc = buildPortfolioAllocationModel(normalized.rows, null, 12);
  assert.equal(alloc.hasExplicitWeights, true);
  assert.equal(alloc.isExplicitAllCash, false);
  assert.ok(Math.abs((alloc.equityPct ?? 0) - 26) < 1e-6);
  assert.ok(Math.abs((alloc.cashPct ?? 0) - 74) < 1e-6);
  assert.equal(alloc.holdings.length, 2);
  assert.equal(alloc.holdings[0]?.displayLabel, '삼성전자 (005930)');
  assert.equal(alloc.holdings[0]?.exceedsCap, true);
  assert.equal(alloc.holdings[1]?.displayLabel, '성호전자 (043260)');
  assert.equal(alloc.holdings[1]?.exceedsCap, false);
  assert.equal(alloc.zeroWeightRankedCount, 1);

  // 전량 현금({}) 명시 계약
  const allCash = buildPortfolioAllocationModel(normalized.rows, {}, 12);
  assert.equal(allCash.hasExplicitWeights, true);
  assert.equal(allCash.isExplicitAllCash, true);
  assert.equal(allCash.equityPct, 0);
  assert.equal(allCash.cashPct, 100);

  // 합계 100% 초과 입력 시 안전 클램핑(현금 0%, 음수 방지)
  const clamped = buildPortfolioAllocationModel(normalized.rows, { '005930': 0.7, '000660': 0.5 }, 12);
  assert.equal(clamped.equityPct, 100);
  assert.equal(clamped.cashPct, 0);

  // dual_ab 병합 보기/복수 트랙 혼재 상태에서 통합 targetWeights 맵이 없으면 임의 합산을 차단한다(Fail-Closed).
  const dualMergedRows = normalizeLatestScores({
    asOfDate: '2026-12-18',
    track: 'dual_ab',
    scores: [
      { rank: 1, code: '005930', name: '삼성전자', track: 'krx_stock_s', alphaScore: 0.9, targetWeight: 0.5 },
      { rank: 2, code: '069500', name: 'KODEX 200', track: 'krx_etf_e', alphaScore: 0.8, targetWeight: 0.6 },
    ],
  });
  assert.ok(dualMergedRows);
  const dualNoMap = buildPortfolioAllocationModel(dualMergedRows.rows, null, 12, { isMergedDualView: true });
  assert.equal(dualNoMap.hasExplicitWeights, false);
  assert.equal(dualNoMap.mixedTracksWithoutUnifiedWeights, true);
  assert.equal(dualNoMap.equityPct, null);
  assert.equal(dualNoMap.cashPct, null);

  // dual_ab 통합 targetWeights 맵이 명시되면 정확히 계산한다.
  const dualWithMap = buildPortfolioAllocationModel(
    dualMergedRows.rows,
    { '005930': 0.25, '069500': 0.35 },
    12,
    { isMergedDualView: true },
  );
  assert.equal(dualWithMap.hasExplicitWeights, true);
  assert.equal(dualWithMap.mixedTracksWithoutUnifiedWeights, false);
  assert.ok(Math.abs((dualWithMap.equityPct ?? 0) - 60) < 1e-6);
  assert.ok(Math.abs((dualWithMap.cashPct ?? 0) - 40) < 1e-6);

  assert.equal(formatScoreInstrumentLabel('043260', '성호전자'), '성호전자 (043260)');
  assert.equal(formatScoreInstrumentLabel('999999', null), '999999');
});

test('시각화 3·4 헬퍼: 레짐 M2 인덱스 보존 해석 · WFO 10구간 수익률 막대 · 용어 사전 10종', () => {
  // M2: 인덱스 1이 null이어도 인덱스 2('하락/고변동')가 밀리지 않고 우세 판정되어야 한다.
  const insight = summarizeRegimeInsight([0.15, null, 0.7], ['상승/저변동', '횡보', '하락/고변동']);
  assert.equal(insight.dominantIndex, 2);
  assert.equal(insight.dominantLabel, '하락/고변동');
  assert.equal(insight.missingCount, 1);
  assert.match(insight.summaryText, /현금 방어/);
  assert.match(insight.summaryText, /미확인/);

  const allMissing = summarizeRegimeInsight([null, null, null], ['상승', '횡보', '하락']);
  assert.equal(allMissing.dominantIndex, null);
  assert.match(allMissing.summaryText, /미확인/);

  const folds = Array.from({ length: 10 }, (_, idx) => ({
    foldId: idx + 1,
    testStart: `2024-01-0${(idx % 9) + 1}`,
    testEnd: `2024-02-0${(idx % 9) + 1}`,
    totalReturn: idx < 8 ? 0.05 + idx * 0.01 : -0.04,
    sharpe: idx < 8 ? 1.2 : -0.3,
  }));
  const wfo = buildWfoFoldChartModel(folds);
  assert.equal(wfo.totalCount, 10);
  assert.equal(wfo.validCount, 10);
  assert.equal(wfo.positiveCount, 8);
  assert.equal(wfo.bars[0]?.direction, 'pos');
  assert.equal(wfo.bars[8]?.direction, 'neg');

  // 용어 사전 10종 필수 용어 포함 확인
  const terms = AI_ALPHA_GLOSSARY_ITEMS.map(item => item.term);
  for (const required of [
    'Shadow 전용',
    'Holdout 봉인',
    'Gate 1A-1D',
    'DSR',
    'ICIR',
    'Sharpe / MDD',
    '1× vs 2× 비용 스트레스',
    '5일 트랜치',
    'No-Trade Buffer (bp)',
    '메타 승률(metaWinProb)',
  ]) {
    assert.ok(terms.includes(required), `용어 사전에 필수 항목 누락: ${required}`);
  }
});
