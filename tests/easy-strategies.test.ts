/**
 * 쉬운 전략(`/strategies-easy`) 순수 모델·번역기·계약 호환성 단위 테스트.
 * - 균형형 100점 점수·신호등·원금 시뮬레이터 경계값(NaN/음수/0/데이터 없음/긴급정지)
 * - 20종 연구 신호 + 16종 운영 규칙 + 15종 가드레일 번역기 100% 커버리지 및 앞면 전문용어 금지
 * - 초보용 추천 프리셋 5종의 `strategyInput` + `assertCloseOnly` 계약 호환성 검증
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strategyInput } from '../shared/contracts.ts';
import { initialState } from '../shared/fixtures.ts';
import { PORTFOLIO_CATALOG } from '../shared/portfolio-rules.ts';
import { GUARDRAIL_KINDS, type SignalSpec, type StrategyGenomeV1 } from '../shared/quant/types.ts';
import { STRATEGY_CATALOG, assertCloseOnly } from '../shared/strategy-rules.ts';
import {
  SIGNAL_KIND_LABELS,
  buildDefaultSignal,
} from '../src/components/research/research-helpers.ts';
import type {
  AiAlphaHeadToHeadView,
  CompatibleContractDto,
  PaperFeedbackResponse,
  ResearchCandidateRecord,
  ResearchGenomeRecord,
} from '../src/components/research/research-api.ts';
import {
  DEFAULT_PRINCIPAL_MANWON,
  EASY_BEGINNER_PRESETS,
  MAX_PRINCIPAL_MANWON,
  MIN_PRINCIPAL_MANWON,
  NO_SAMPLE_HONEST_MESSAGE,
  buildCandidateCreatePayload,
  buildEasyCandidateCardModels,
  buildMyStrategyCardModels,
  buildPresetStrategyPayload,
  checkCandidateRegistrationEligibility,
  checkKisMasterStrategyEligibility,
  clampPrincipalManwon,
  classifyStrategyStyle,
  computeBalancedScore,
  computeOverallDashboardStatus,
  computeSafeOrderQty,
  evaluateSafeOrderQty,
  formatKoreanMoney,
  normalizeDrawdownPct,
  parseLiveStateSnapshot,
  resolvePostToggleBanner,
  simulatePrincipalTranslation,
  summarizeHeadToHeadEasy,
  validateToggleSnapshotFreshness,
} from '../src/components/research/easy-strategy-model.ts';
import type { MasterDataSnapshot } from '../shared/market-data.ts';
import { snapshot as buildFullSnapshot } from './snapshot.ts';
import {
  ALL_SIGNAL_KINDS,
  EASY_EXPERT_GLOSSARY,
  FORBIDDEN_CARD_FRONT_JARGON,
  OPERATIONAL_RULE_KINDS,
  SIGNAL_EASY_TRANSLATIONS,
  buildPaperFeedbackTimeline,
  buildStrategyEvaluationTimeline,
  describeOperationalStrategyEasy,
  translateGuardrailPlain,
  translateRuleOrSignalToThreeLines,
} from '../src/components/research/easy-strategy-translator.ts';
import { easyStrategiesScreenSpec, screens } from '../src/specs.ts';

test('원금 시뮬레이터 클램핑·금액 포맷·번역은 NaN/음수/극단값/표본 없음을 안전하게 처리한다', () => {
  assert.equal(clampPrincipalManwon(undefined), DEFAULT_PRINCIPAL_MANWON);
  assert.equal(clampPrincipalManwon(null), DEFAULT_PRINCIPAL_MANWON);
  assert.equal(clampPrincipalManwon(Number.NaN), DEFAULT_PRINCIPAL_MANWON);
  assert.equal(clampPrincipalManwon(Number.POSITIVE_INFINITY), DEFAULT_PRINCIPAL_MANWON);
  assert.equal(clampPrincipalManwon('abc'), DEFAULT_PRINCIPAL_MANWON);
  assert.equal(clampPrincipalManwon(-500), MIN_PRINCIPAL_MANWON);
  assert.equal(clampPrincipalManwon(0), MIN_PRINCIPAL_MANWON);
  assert.equal(clampPrincipalManwon(999_999), MAX_PRINCIPAL_MANWON);
  assert.equal(clampPrincipalManwon('1,500'), 1500);

  assert.equal(formatKoreanMoney(0), '0원');
  assert.equal(formatKoreanMoney(10_000_000), '1,000만 원');
  assert.equal(formatKoreanMoney(1_200_000, { signed: true }), '+120만 원');
  assert.equal(formatKoreanMoney(-450_000, { signed: true }), '-45만 원');
  assert.equal(formatKoreanMoney(120_000_000), '1억 2,000만 원');
  assert.equal(formatKoreanMoney(Number.NaN), '계산 불가');

  const normal = simulatePrincipalTranslation(1000, 12, 4.5);
  assert.equal(normal.hasMetrics, true);
  assert.equal(normal.projectedProfitWon, 1_200_000);
  assert.equal(normal.worstDrawdownWon, -450_000);
  assert.match(normal.sentence, /1,000만 원 넣었다면 예상 \+120만 원 · 가장 크게 빠졌을 때 -45만 원/);

  // 원금 변경 시 즉시 비례 재계산
  const tripled = simulatePrincipalTranslation(3000, 12, 4.5);
  assert.equal(tripled.projectedProfitWon, 3_600_000);
  assert.equal(tripled.worstDrawdownWon, -1_350_000);

  // 지표 누락/NaN 시 수치 날조 금지
  const missing = simulatePrincipalTranslation(1000, null, Number.NaN);
  assert.equal(missing.hasMetrics, false);
  assert.equal(missing.projectedProfitWon, null);
  assert.equal(missing.worstDrawdownWon, null);
  assert.equal(missing.sentence, NO_SAMPLE_HONEST_MESSAGE);
});

test('균형형 100점 점수와 신호등은 수익·낙폭·건전성·긴급정지·표본없음 경계값을 결정적으로 판정한다', () => {
  assert.equal(normalizeDrawdownPct(0.15, 'ratio'), 15);
  assert.equal(normalizeDrawdownPct(-0.12, 'ratio'), 12);
  assert.equal(normalizeDrawdownPct(25, 'percent'), 25);
  assert.equal(normalizeDrawdownPct(Number.NaN, 'ratio'), null);

  // 우수 전략: 좋음 + 높은 점수
  const strong = computeBalancedScore({
    returnPct: 24,
    maxDrawdownPct: 7,
    sharpe: 1.6,
    hardGatesPassed: true,
    eligible: true,
    oosPositiveFoldRatio: 0.85,
    roundTrips: 22,
  });
  assert.equal(strong.hasMetrics, true);
  assert.equal(strong.light, 'good');
  assert.ok(strong.score !== null && strong.score >= 80 && strong.score <= 100);

  // 동일 입력은 항상 같은 점수(결정적)
  const strongRepeat = computeBalancedScore({
    returnPct: 24,
    maxDrawdownPct: 7,
    sharpe: 1.6,
    hardGatesPassed: true,
    eligible: true,
    oosPositiveFoldRatio: 0.85,
    roundTrips: 22,
  });
  assert.deepEqual(strongRepeat, strong);

  // 큰 낙폭(-30%): 위험
  const risky = computeBalancedScore({
    returnPct: 18,
    maxDrawdownPct: 30,
    hardGatesPassed: true,
  });
  assert.equal(risky.light, 'danger');

  // 긴급정지 활성 시 우수 전략도 위험으로 강등
  const halted = computeBalancedScore({
    returnPct: 24,
    maxDrawdownPct: 7,
    hardGatesPassed: true,
    eligible: true,
    riskHalted: true,
  });
  assert.equal(halted.light, 'danger');
  assert.match(halted.conclusion, /긴급정지/);

  // 표본 없는 운영 전략: 점수 null, 날조 없음
  const noSampleActive = computeBalancedScore({
    returnPct: null,
    maxDrawdownPct: null,
    isActive: true,
  });
  assert.equal(noSampleActive.score, null);
  assert.equal(noSampleActive.hasMetrics, false);
  assert.equal(noSampleActive.light, 'good');
  assert.match(noSampleActive.conclusion, /표본이 쌓이는 중/);

  const noSampleBlocked = computeBalancedScore({
    returnPct: Number.NaN,
    maxDrawdownPct: undefined,
    hasExecutionProblem: true,
  });
  assert.equal(noSampleBlocked.score, null);
  assert.equal(noSampleBlocked.light, 'danger');

  // [Minor-4] 수익률·최대 낙폭 중 한쪽만 누락 시 기본값(0/20) 대체 금지 -> null + 표본 부족 안내
  const onlyReturn = computeBalancedScore({
    returnPct: 18,
    maxDrawdownPct: null,
    hardGatesPassed: true,
  });
  assert.equal(onlyReturn.score, null);
  assert.equal(onlyReturn.hasMetrics, false);
  assert.equal(onlyReturn.breakdown, null);
  assert.equal(onlyReturn.light, 'caution');
  assert.match(onlyReturn.conclusion, /일부 표본이 부족/);

  const onlyMdd = computeBalancedScore({
    returnPct: Number.NaN,
    maxDrawdownPct: 6,
    hardGatesPassed: true,
  });
  assert.equal(onlyMdd.score, null);
  assert.equal(onlyMdd.hasMetrics, false);
  assert.equal(onlyMdd.breakdown, null);
  assert.equal(onlyMdd.light, 'caution');
  assert.match(onlyMdd.conclusion, /일부 표본이 부족/);

  const onlyReturnHalted = computeBalancedScore({
    returnPct: 18,
    maxDrawdownPct: null,
    riskHalted: true,
  });
  assert.equal(onlyReturnHalted.score, null);
  assert.equal(onlyReturnHalted.light, 'danger');

  // 성격 분류
  assert.equal(classifyStrategyStyle('balanced', 6), 'stable');
  assert.equal(classifyStrategyStyle('stable', 22), 'aggressive');
  assert.equal(classifyStrategyStyle('aggressive', null), 'aggressive');
});

test('상단 전체 상태 신호등 요약은 긴급정지·미연결·가동중·대기중 상태를 정확히 구분한다', () => {
  const halted = computeOverallDashboardStatus({
    riskHalted: true,
    available: true,
    environment: 'demo',
    activeCount: 2,
    totalMyCount: 2,
    verifiedCandidateCount: 3,
  });
  assert.equal(halted.light, 'danger');
  assert.match(halted.headline, /긴급정지/);

  const offline = computeOverallDashboardStatus({
    riskHalted: false,
    available: false,
    environment: 'demo',
    activeCount: 0,
    totalMyCount: 0,
    verifiedCandidateCount: 0,
  });
  assert.equal(offline.light, 'caution');

  const running = computeOverallDashboardStatus({
    riskHalted: false,
    available: true,
    environment: 'kis-paper',
    activeCount: 1,
    totalMyCount: 2,
    verifiedCandidateCount: 4,
  });
  assert.equal(running.light, 'good');
  assert.match(running.headline, /KIS 모의계좌/);
  assert.match(running.headline, /1개/);
  assert.match(running.headline, /4개/);
});

test('20종 연구 신호·16종 운영 규칙·15종 가드레일 번역기가 100% 매핑되며 카드 앞면 전문용어가 0건이다', () => {
  const allSignalKindsFromStudio = Object.keys(SIGNAL_KIND_LABELS).sort();
  const translatedKinds = Object.keys(SIGNAL_EASY_TRANSLATIONS).sort();
  assert.equal(allSignalKindsFromStudio.length, 20);
  assert.deepEqual(translatedKinds, allSignalKindsFromStudio);
  assert.deepEqual([...ALL_SIGNAL_KINDS].sort(), allSignalKindsFromStudio);

  const allOperationalKinds = [
    ...Object.keys(STRATEGY_CATALOG),
    ...Object.keys(PORTFOLIO_CATALOG),
  ].sort();
  assert.equal(allOperationalKinds.length, 16);
  assert.deepEqual([...OPERATIONAL_RULE_KINDS].sort(), allOperationalKinds);

  for (const kind of allSignalKindsFromStudio as SignalSpec['kind'][]) {
    const meta = SIGNAL_EASY_TRANSLATIONS[kind];
    assert.ok(meta.easyTitle.length >= 4, `${kind}: easyTitle 누락`);
    assert.ok(meta.oneLiner.length >= 10, `${kind}: oneLiner 누락`);

    const defaultSignal = buildDefaultSignal(kind, ['069500', '005930', '000660']);
    const three = translateRuleOrSignalToThreeLines(defaultSignal);
    assert.ok(three.coreIdea.length >= 10, `${kind}: coreIdea 누락`);
    assert.ok(three.buyCondition.length >= 10, `${kind}: buyCondition 누락`);
    assert.ok(three.sellAndSafety.length >= 10, `${kind}: sellAndSafety 누락`);
    assert.ok(three.caution.length >= 10, `${kind}: caution 누락`);

    // 카드 앞면 노출 금지 퀀트 원문 용어가 포함되지 않아야 함
    const combinedFront = `${meta.easyTitle} ${meta.oneLiner} ${three.coreIdea}`;
    for (const jargon of FORBIDDEN_CARD_FRONT_JARGON) {
      assert.equal(
        combinedFront.includes(jargon),
        false,
        `${kind} 앞면 문구에 금지 전문용어(${jargon})가 포함되었습니다: ${combinedFront}`,
      );
    }
  }

  // 15종 가드레일 전수 번역
  assert.equal(GUARDRAIL_KINDS.length, 15);
  for (const gKind of GUARDRAIL_KINDS) {
    const text = translateGuardrailPlain({
      kind: gKind,
      params: {},
      provenance: { origin: 'manual_preset' },
    });
    assert.ok(text.length >= 6, `${gKind}: 가드레일 번역 누락`);
  }

  // 전문가 접힘 영역 용어 사전 존재
  assert.ok(Object.keys(EASY_EXPERT_GLOSSARY).length >= 8);
});

test('초보용 추천 프리셋 5종은 DEMO·KIS 모의 모두 strategyInput 및 assertCloseOnly 계약을 100% 통과한다', () => {
  const state = initialState();
  assert.ok(EASY_BEGINNER_PRESETS.length >= 3 && EASY_BEGINNER_PRESETS.length <= 5);

  for (const preset of EASY_BEGINNER_PRESETS) {
    for (const env of ['demo', 'kis-paper'] as const) {
      const built = buildPresetStrategyPayload({
        preset,
        environment: env,
        principalManwon: 1000,
        instruments: state.instruments,
        maxOrderWon: state.risk.maxOrder,
      });
      const parsed = strategyInput.safeParse(built.payload);
      assert.equal(
        parsed.success,
        true,
        `${preset.id} (${env}) strategyInput 검증 실패: ${parsed.success ? '' : parsed.error.message}`,
      );
      if (env === 'demo') {
        assert.doesNotThrow(
          () => assertCloseOnly(built.payload.rule),
          `${preset.id} DEMO close-only 검증 실패`,
        );
      }
      assert.ok(built.payload.qty >= 1 && built.payload.qty <= 10_000);
    }
  }

  assert.equal(computeSafeOrderQty(1000, 0), 1);
  assert.equal(computeSafeOrderQty(1000, Number.NaN), 1);
  assert.equal(computeSafeOrderQty(1000, 50_000, 300_000), 6);

  // [Minor-1] 1주 가격이 원금 권장 한도(targetSliceWon)를 초과할 때 최소 1주 + 명시적 경고 반환
  const exceeds = evaluateSafeOrderQty(100, 192_500, 1_000_000);
  assert.equal(exceeds.qty, 1);
  assert.equal(exceeds.targetSliceWon, 100_000);
  assert.equal(exceeds.exceedsTargetSlice, true);
  assert.ok(exceeds.warningMessage && exceeds.warningMessage.includes('192,500원'));
  assert.match(exceeds.warningMessage ?? '', /최소 1주 기준/);

  // 1주 가격이 정확히 한도 이하일 때는 경고 없음
  const within = evaluateSafeOrderQty(100, 100_000, 1_000_000);
  assert.equal(within.qty, 1);
  assert.equal(within.exceedsTargetSlice, false);
  assert.equal(within.warningMessage, null);

  // [Major-1] DEMO 토글 스냅샷 신선도 검증 (배경 상태 반전·삭제 시 차단)
  const freshOk = validateToggleSnapshotFreshness(state.strategies, 'ma-01', false);
  assert.equal(freshOk.ok, true);
  const flipped = validateToggleSnapshotFreshness(state.strategies, 'ma-01', true);
  assert.equal(flipped.ok, false);
  if (!flipped.ok) assert.match(flipped.message, /이미 변경되어 요청을 취소/);
  const missingStrat = validateToggleSnapshotFreshness(state.strategies, 'deleted-id', false);
  assert.equal(missingStrat.ok, false);

  // [R2 Major-1 · Minor-1] 실시간 GET /api/state 파싱 및 토글 사후 배너 정합성
  const validLive = parseLiveStateSnapshot(buildFullSnapshot());
  assert.ok(validLive !== null && validLive.strategies.length >= 1 && validLive.halted === false);
  assert.equal(parseLiveStateSnapshot({ broken: true }), null);
  assert.equal(parseLiveStateSnapshot(null), null);

  const postFailedBanner = resolvePostToggleBanner({
    strategyId: 'ma-01',
    strategyName: '추세를 따라가는 5·20',
    postState: null,
  });
  assert.equal(postFailedBanner.tone, 'danger');
  assert.match(postFailedBanner.text, /최신 상태 확인에 실패/);
  assert.equal(postFailedBanner.text.includes('켰습니다'), false);
  assert.equal(postFailedBanner.text.includes('껐습니다'), false);

  const postOnBanner = resolvePostToggleBanner({
    strategyId: 'ma-01',
    strategyName: '추세를 따라가는 5·20',
    expectedActive: true,
    postState: {
      halted: false,
      strategies: state.strategies.map(s => (s.id === 'ma-01' ? { ...s, active: true } : s)),
    },
  });
  assert.equal(postOnBanner.tone, 'good');
  assert.match(postOnBanner.text, /켰습니다/);

  const postOffBanner = resolvePostToggleBanner({
    strategyId: 'ma-01',
    strategyName: '추세를 따라가는 5·20',
    expectedActive: false,
    postState: {
      halted: false,
      strategies: state.strategies.map(s => (s.id === 'ma-01' ? { ...s, active: false } : s)),
    },
  });
  assert.equal(postOffBanner.tone, 'good');
  assert.match(postOffBanner.text, /껐습니다/);

  // [R3 Minor-3] 토글 사후 관측 상태가 승인 목표 방향(!currentActive)과 불일치하면 경고 안내 반환
  const postMismatchBanner = resolvePostToggleBanner({
    strategyId: 'ma-01',
    strategyName: '추세를 따라가는 5·20',
    expectedActive: true,
    postState: {
      halted: false,
      strategies: state.strategies.map(s => (s.id === 'ma-01' ? { ...s, active: false } : s)),
    },
  });
  assert.equal(postMismatchBanner.tone, 'danger');
  assert.equal(
    postMismatchBanner.text,
    '요청 후 확인한 상태가 예상과 다릅니다. 현재 화면의 최신 상태를 확인해 주세요.',
  );

  const postDeletedBanner = resolvePostToggleBanner({
    strategyId: 'ma-01',
    strategyName: '추세를 따라가는 5·20',
    postState: { halted: false, strategies: [] },
  });
  assert.equal(postDeletedBanner.tone, 'danger');
  assert.match(postDeletedBanner.text, /확인되지 않았습니다/);
});

test('내 전략 카드·검증 후보 TOP 정렬·호환성 판정·타임라인·AI 참고 요약이 정확히 동작한다', () => {
  const state = initialState();
  const demoCodes = new Set(state.instruments.map(i => i.code));

  const myCards = buildMyStrategyCardModels({
    strategies: state.strategies,
    environment: 'demo',
    instruments: state.instruments,
    principalManwon: 1000,
    riskHalted: false,
  });
  assert.equal(myCards.length, 1);
  assert.equal(myCards[0]!.scoreResult.score, null);
  assert.equal(myCards[0]!.simulation.sentence, NO_SAMPLE_HONEST_MESSAGE);
  assert.ok(describeOperationalStrategyEasy(state.strategies[0]!).threeLines.buyCondition.length > 0);

  const compatibleDto: CompatibleContractDto = {
    readOnly: true,
    projectionKind: 'single',
    code: '069500',
    rule: { kind: 'ma_crossover', maType: 'sma', fast: 10, slow: 30 },
    strategyPayload: {
      name: '코스피200 검증 추세',
      code: '069500',
      fast: 10,
      slow: 30,
      qty: 2,
      environment: 'kis-paper',
      rule: { kind: 'ma_crossover', maType: 'sma', fast: 10, slow: 30 },
    },
    tradingSettingsDraftTemplate: {
      expectedId: null,
      terms: {
        kind: 'strategy',
        strategyId: '',
        revision: 1,
        startsAt: '',
        endsAt: '',
        maxOrderAmount: 1_000_000,
        maxAttempts: 3,
        maxTotalAmount: 3_000_000,
        sellPolicy: 'account',
      },
    },
  };

  const kisOnlyDto: CompatibleContractDto = {
    ...compatibleDto,
    rule: { kind: 'donchian_breakout', entryLookback: 20, exitLookback: 10, volumeMultiplier: 1.2 },
    strategyPayload: {
      ...compatibleDto.strategyPayload,
      name: '고점 돌파 전략',
      fast: 5,
      slow: 20,
      rule: { kind: 'donchian_breakout', entryLookback: 20, exitLookback: 10, volumeMultiplier: 1.2 },
    },
  };

  assert.equal(checkCandidateRegistrationEligibility(compatibleDto, 'demo', demoCodes).canRegister, true);
  assert.equal(checkCandidateRegistrationEligibility(kisOnlyDto, 'demo', demoCodes).canRegister, false);
  assert.equal(checkCandidateRegistrationEligibility(kisOnlyDto, 'demo', demoCodes).switchToKisSuggested, true);
  assert.equal(checkCandidateRegistrationEligibility(kisOnlyDto, 'kis-paper', demoCodes).canRegister, true);
  assert.equal(checkCandidateRegistrationEligibility(null, 'kis-paper', demoCodes).canRegister, false);

  // [Minor-3] KIS 모의 종목 마스터 적격성(제외·거래정지·정리매매·미등재·다종목) 반영 검증
  const masterSnapshot: MasterDataSnapshot = {
    instruments: [
      {
        code: '069500',
        isin: 'KR7069500007',
        name: 'KODEX 200',
        exchange: 'KOSPI',
        kind: 'etf',
        group: 'EF',
        sector: '지수',
        tradingHalted: false,
        liquidation: false,
      },
      {
        code: '999001',
        isin: 'KR7999001001',
        name: '거래정지종목',
        exchange: 'KOSPI',
        kind: 'stock',
        group: 'ST',
        sector: '기타',
        tradingHalted: true,
        liquidation: false,
      },
      {
        code: '999002',
        isin: 'KR7999002002',
        name: '정리매매종목',
        exchange: 'KOSDAQ',
        kind: 'stock',
        group: 'ST',
        sector: '기타',
        tradingHalted: false,
        liquidation: true,
      },
    ],
    removed: [
      {
        code: '999003',
        isin: 'KR7999003003',
        name: '상장폐지종목',
        exchange: 'KOSPI',
        kind: 'stock',
        group: 'ST',
        removedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    sources: [],
  };
  assert.equal(
    checkKisMasterStrategyEligibility(compatibleDto.strategyPayload, demoCodes, masterSnapshot).eligible,
    true,
  );
  assert.equal(
    checkCandidateRegistrationEligibility(
      { ...compatibleDto, code: '999001', strategyPayload: { ...compatibleDto.strategyPayload, code: '999001' } },
      'kis-paper',
      demoCodes,
      masterSnapshot,
    ).canRegister,
    false,
  );
  assert.equal(
    checkCandidateRegistrationEligibility(
      { ...compatibleDto, code: '999002', strategyPayload: { ...compatibleDto.strategyPayload, code: '999002' } },
      'kis-paper',
      demoCodes,
      masterSnapshot,
    ).canRegister,
    false,
  );
  assert.equal(
    checkCandidateRegistrationEligibility(
      { ...compatibleDto, code: '999003', strategyPayload: { ...compatibleDto.strategyPayload, code: '999003' } },
      'kis-paper',
      demoCodes,
      masterSnapshot,
    ).canRegister,
    false,
  );
  assert.equal(
    checkCandidateRegistrationEligibility(
      { ...compatibleDto, code: '888888', strategyPayload: { ...compatibleDto.strategyPayload, code: '888888' } },
      'kis-paper',
      demoCodes,
      masterSnapshot,
    ).canRegister,
    false,
  );

  // [R2 Minor-3] 마스터 로딩 중/실패 상태 차단 및 다종목 포트폴리오 구성종목 마스터 대조
  const masterErrorCheck = checkCandidateRegistrationEligibility(
    compatibleDto,
    'kis-paper',
    demoCodes,
    null,
    'error',
  );
  assert.equal(masterErrorCheck.canRegister, false);
  assert.equal(masterErrorCheck.reason, '종목 목록을 불러오지 못했습니다. 다시 시도해 주세요.');

  const masterLoadingCheck = checkCandidateRegistrationEligibility(
    compatibleDto,
    'kis-paper',
    demoCodes,
    null,
    'loading',
  );
  assert.equal(masterLoadingCheck.canRegister, false);
  assert.match(masterLoadingCheck.reason, /불러오는 중/);

  // [R3 Minor-1] masterStatus === 'idle'도 'loading'과 동일하게 KIS 모의 등록 차단
  const masterIdleCheck = checkCandidateRegistrationEligibility(
    compatibleDto,
    'kis-paper',
    demoCodes,
    null,
    'idle',
  );
  assert.equal(masterIdleCheck.canRegister, false);
  assert.match(masterIdleCheck.reason, /불러오는 중/);

  const masterWithSecondEligible: MasterDataSnapshot = {
    ...masterSnapshot,
    instruments: [
      ...masterSnapshot.instruments,
      {
        code: '005930',
        isin: 'KR7005930003',
        name: '삼성전자',
        exchange: 'KOSPI',
        kind: 'stock',
        group: 'ST',
        sector: '전기·전자',
        tradingHalted: false,
        liquidation: false,
      },
    ],
  };
  const validPortfolioPayload: CompatibleContractDto['strategyPayload'] = {
    name: '듀얼 모멘텀 포트폴리오',
    code: '069500',
    fast: 5,
    slow: 20,
    qty: 1,
    environment: 'kis-paper',
    rule: {
      kind: 'dual_momentum',
      assets: ['069500', '005930'],
      safeAsset: null,
      rebalanceDays: 20,
      lookbackDays: 60,
    },
  };
  assert.equal(
    checkKisMasterStrategyEligibility(validPortfolioPayload, demoCodes, masterWithSecondEligible, 'ready')
      .eligible,
    true,
  );
  const haltedConstituentPortfolio: CompatibleContractDto['strategyPayload'] = {
    ...validPortfolioPayload,
    rule: {
      kind: 'dual_momentum',
      assets: ['069500', '999001'],
      safeAsset: null,
      rebalanceDays: 20,
      lookbackDays: 60,
    },
  };
  assert.equal(
    checkKisMasterStrategyEligibility(haltedConstituentPortfolio, demoCodes, masterWithSecondEligible, 'ready')
      .eligible,
    false,
  );
  const removedSafeAssetPortfolio: CompatibleContractDto['strategyPayload'] = {
    ...validPortfolioPayload,
    rule: {
      kind: 'dual_momentum',
      assets: ['069500', '005930'],
      safeAsset: '999003',
      rebalanceDays: 20,
      lookbackDays: 60,
    },
  };
  assert.equal(
    checkKisMasterStrategyEligibility(removedSafeAssetPortfolio, demoCodes, masterWithSecondEligible, 'ready')
      .eligible,
    false,
  );

  const createPayload = buildCandidateCreatePayload(compatibleDto, 'demo', 1000, state.instruments, 1_000_000);
  assert.equal(strategyInput.safeParse(createPayload).success, true);

  const makeGenome = (id: string, retPct: number, mddRatio: number, signal: SignalSpec): ResearchGenomeRecord => ({
    genomeId: id,
    parentGenomeId: null,
    lineageId: `lin-${id}`,
    stage: 'paper_probation',
    family: 'single_rule',
    unconstrained: false,
    genome: {
      schemaVersion: 'strategy-genome/1',
      id,
      parentId: null,
      family: 'single_rule',
      signal,
      universe: { codes: ['069500'] },
      execution: { timing: 'next_open' },
      sizing: { kind: 'fixed_fraction', fraction: 0.5 },
      risk: {
        unconstrained: false,
        rules: [{ kind: 'stop_pct', params: { pct: 7 }, provenance: { origin: 'manual_preset' } }],
      },
      parents: [],
      provenance: { origin: 'test' },
    } as StrategyGenomeV1,
    latestMetrics: {
      metrics: {
        totalReturnPct: retPct,
        cagr: retPct / 100,
        sharpe: 1.4,
        sortino: 1.8,
        calmar: 2.0,
        maxDrawdown: mddRatio,
        cvar95: 0.02,
        turnover: 2,
        timeWeightedExposure: 0.6,
        independentRoundTrips: 18,
        distinctTradeDays: 40,
        totalCost: 10000,
        grossProfit: 200000,
        costRatioToGrossProfit: 0.05,
        skewness: 0.1,
        kurtosis: 3.1,
        sampleDays: 250,
        winRate: 0.58,
        profitFactor: 1.65,
        psr: 0.91,
        dsrBudget: 0.85,
        dsrCumulative: 0.82,
        expectedMaxSharpeBudget: 0.5,
        expectedMaxSharpeCumulative: 0.6,
        trialsVarianceSource: 'empirical',
        trialsVarianceUsed: 0.02,
      },
      metricVector: {
        dsrQuality: 0.8,
        netEdgeQuality: 0.8,
        tailRiskQuality: 0.8,
        stressRobustQuality: 0.8,
        stabilityQuality: 0.8,
        activityParsimonyQuality: 0.8,
      },
      hardGatesPassed: true,
      gateFailures: [],
      totalScore: 80,
      deterministicScore: 80,
      nBudget: 10,
      nCumulative: 10,
      trialsVarianceSource: 'empirical',
      oosPositiveFoldRatio: 0.8,
    },
    ablation: null,
    guardrailEvidence: null,
    wfo: null,
    cpcv: null,
    stress: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  });

  const candidates: ResearchCandidateRecord[] = [
    {
      id: 'cand-low',
      runId: 'run-1',
      genomeId: 'g-low',
      artifactHash: 'h1',
      eligible: true,
      recommendedStage: 'paper_probation',
      primaryReason: null,
      reasons: [],
      compatibleContractDto: null,
      evidence: {},
      createdAt: '2026-12-01T00:00:00Z',
    },
    {
      id: 'cand-high',
      runId: 'run-1',
      genomeId: 'g-high',
      artifactHash: 'h2',
      eligible: true,
      recommendedStage: 'paper_probation',
      primaryReason: null,
      reasons: [],
      compatibleContractDto: compatibleDto,
      evidence: {},
      createdAt: '2026-12-01T00:00:00Z',
    },
  ];
  const genomes = [
    makeGenome('g-low', 6, 0.14, buildDefaultSignal('rsi2_pullback', ['069500', '005930'])),
    makeGenome('g-high', 26, 0.06, buildDefaultSignal('ma_crossover', ['069500', '005930'])),
  ];

  const ranked = buildEasyCandidateCardModels({
    candidates,
    genomes,
    principalManwon: 1000,
    environment: 'demo',
    availableDemoCodes: demoCodes,
    riskHalted: false,
  });
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0]!.id, 'cand-high');
  assert.equal(ranked[1]!.id, 'cand-low');
  assert.ok((ranked[0]!.scoreResult.score ?? 0) > (ranked[1]!.scoreResult.score ?? 0));
  assert.equal(ranked[0]!.registration.canRegister, true);
  assert.equal(ranked[1]!.registration.canRegister, false);

  // 타임라인 변환
  const evalTimeline = buildStrategyEvaluationTimeline([
    {
      event: 'e1',
      at: '2026-12-20T01:00:00Z',
      revision: 1,
      signal: 'buy',
      status: 'accepted',
      reason: '단기선이 장기선을 상향 돌파',
    },
  ]);
  assert.equal(evalTimeline.length, 1);
  assert.equal(evalTimeline[0]!.badgeTone, 'good');

  const feedback: PaperFeedbackResponse = {
    state: 'ok',
    reason: null,
    accountCount: 1,
    summary: null,
    recentSessions: [
      {
        day: '2026-12-20',
        completeness: 'complete',
        closingEquity: 10_200_000,
        pnlAmount: 150_000,
        pnlPct: 1.5,
        ordersCount: 2,
        filledBuyCount: 1,
        filledSellCount: 1,
      },
    ],
  };
  const fbTimeline = buildPaperFeedbackTimeline(feedback);
  assert.equal(fbTimeline.length, 1);
  assert.match(fbTimeline[0]!.detail, /\+150,000원/);

  const h2h: AiAlphaHeadToHeadView = {
    schemaVersion: 'ai-alpha-head-to-head-view/1',
    available: true,
    snapshot: {
      benchmark069500TotalReturn1xPct: 8.5,
      headToHead: [
        {
          strategyId: 'ai-lgbm',
          label: 'AI 모델',
          category: 'ai',
          track: 'A',
          costMultiplier: 1,
          totalReturnPct: 19.2,
        },
      ],
    },
  };
  const h2hText = summarizeHeadToHeadEasy(h2h, 1000);
  assert.ok(h2hText && h2hText.includes('1,000만 원'));
});

test('신규 쉬운 전략 명세가 등록되면서 기존 screens 15개 설계실 계약은 무변경 유지된다', () => {
  assert.equal(screens.length, 15);
  assert.equal(easyStrategiesScreenSpec.id, 'strategies-easy');
  assert.equal(easyStrategiesScreenSpec.group, '전략 연구');
});
