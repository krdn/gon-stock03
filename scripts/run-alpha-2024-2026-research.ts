/**
 * Stage 3: 무스누핑(Zero-Snooping) 전수 유니버스 확장 · Opus 감사 6대 지적 전면 수리 검증 ·
 * 실험 A(KRX ETF 마스터 493종 전수 + T-1 롤링 유동성 & 기초지수 중복 제거) ·
 * 실험 B(2022년 거래대금 기계적 상위 국내 대형 보통주 양도세·종합과세 0% + 거시 방어 하이브리드) ·
 * 구조적 Walk-Forward OOS · 1일 신호 지연 · ±20% 섭동 · 5대 세제 효율적 투자선(Efficient Frontier) 오프라인 실행기.
 *
 * - 네트워크 호출 0건: 오직 `/tmp/gon-stock03-alpha-2024-2026-cache/`의 동결 캐시(`manifest.json`, `manifest-stage3.json`)만 읽는다.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runPortfolioSimulation,
  type MorningDecisionContext,
  type MorningExecutionPlan,
  type MultiAssetStrategyDefinition,
} from '../shared/research/alpha-2024-2026-engine.ts';
import {
  buildAxis2CrossAssetMomentumStrategy,
  buildAxis4OrthogonalEnsembleStrategy,
  buildEqualWeightMacroBenchmarkStrategy,
  buildSingleAssetBuyAndHoldStrategy,
  buildZeroSnoopingLargeCapDonchianStrategy,
  buildZeroSnoopingLargeCapStockHybridStrategy,
  buildZeroSnoopingMasterEtfMomentumStrategy,
  computeOvernightIntradayDecomposition,
  loadFrozenResearchDataset,
  loadStage3ExtendedResearchDataset,
  type Axis2CrossAssetMomentumParams,
  type Axis4EnsembleParams,
  type LoadedStage3ResearchDataset,
  type ZeroSnoopingLargeCapStockHybridParams,
  type ZeroSnoopingMasterEtfMomentumParams,
} from '../shared/research/alpha-2024-2026-strategies.ts';
import type { BacktestCostAndTaxConfig } from '../shared/research/alpha-2024-2026-types.ts';
import {
  DEFAULT_REALISTIC_COST_CONFIG,
  evaluateFourYearScorecard,
  evaluateFrictionTaxAndCapacityMatrix,
  evaluateRebalancePhaseSensitivity,
  evaluateSignalLagAudit,
  runExpandingWalkForwardOos,
  runPerturbationPlateauTest,
  type FourYearScorecard,
  type WalkForwardCandidateEntry,
} from '../shared/research/alpha-2024-2026-validation.ts';
import { DEFAULT_CACHE_DIR } from './collect-alpha-2024-2026-cache.ts';

function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'N/A';
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
}

/**
 * 두 개의 독립 슬리브를 튜닝 없는 고정 가중치(기본 50:50 균등)로 결합하고 슬리브별 보유 뷰를 완전 격리하는 결합기.
 */
function buildFixedIsolatedTwoSleeveStrategy(params: {
  id: string;
  label: string;
  axis: MultiAssetStrategyDefinition['axis'];
  tierScope: MultiAssetStrategyDefinition['tierScope'];
  allowsLeverageAndInverse: boolean;
  sleeveA: MultiAssetStrategyDefinition;
  sleeveB: MultiAssetStrategyDefinition;
  weightA?: number;
  weightB?: number;
}): MultiAssetStrategyDefinition {
  const wA = params.weightA ?? 0.5;
  const wB = params.weightB ?? 0.5;
  return {
    id: params.id,
    label: params.label,
    axis: params.axis,
    tierScope: params.tierScope,
    allowsLeverageAndInverse: params.allowsLeverageAndInverse,
    createRunner: () => {
      const runA = params.sleeveA.createRunner();
      const runB = params.sleeveB.createRunner();
      let latestA: Record<string, number> = {};
      let latestB: Record<string, number> = {};

      return (ctx: MorningDecisionContext): MorningExecutionPlan => {
        const isolateCtx = (ownW: Readonly<Record<string, number>>): MorningDecisionContext => ({
          ...ctx,
          holdings: new Map(
            [...ctx.holdings.entries()].filter(([code]) => (ownW[code] ?? 0) > 1e-6),
          ),
        });

        const pA = runA(isolateCtx(latestA));
        const pB = runB(isolateCtx(latestB));
        let updated = false;
        if (pA.openTargetWeights !== null) {
          latestA = { ...pA.openTargetWeights };
          updated = true;
        }
        if (pB.openTargetWeights !== null) {
          latestB = { ...pB.openTargetWeights };
          updated = true;
        }
        if (!updated) return { openTargetWeights: null };

        const combined: Record<string, number> = {};
        for (const [c, w] of Object.entries(latestA)) {
          if (w > 1e-6) combined[c] = (combined[c] ?? 0) + wA * w;
        }
        for (const [c, w] of Object.entries(latestB)) {
          if (w > 1e-6) combined[c] = (combined[c] ?? 0) + wB * w;
        }
        return {
          openTargetWeights: combined,
          rebalanceBandAbs: 0.05,
        };
      };
    },
  };
}

export function runStage3ComprehensiveResearch(cacheDir = DEFAULT_CACHE_DIR): void {
  process.stdout.write(
    `[Stage 3 오프라인 전수 검증] 동결 캐시 로드 및 SHA-256 무결성 확인 (${cacheDir})...\n`,
  );
  const s3 = loadStage3ExtendedResearchDataset(cacheDir);

  const etfCensus = JSON.parse(
    readFileSync(join(cacheDir, 'etf-master-census.json'), 'utf8'),
  ) as {
    totalPre202206Etfs: number;
    selectedForFullBarsCount: number;
    rows: ReadonlyArray<{
      code: string;
      name: string;
      listedAt: string;
      approxAum100M: number;
      inStage1List: boolean;
      median2023H2TradingValueWon: number;
      median2025H2TradingValueWon: number;
      selectedForFullBars: boolean;
      selectionReason: string;
    }>;
  };

  const stockCensus = JSON.parse(
    readFileSync(join(cacheDir, 'stock-2022-census.json'), 'utf8'),
  ) as {
    totalProbedCandidates: number;
    eligiblePre202202Count: number;
    selectedTop40UnionCount: number;
    rows: ReadonlyArray<{
      code: string;
      name: string;
      exchangeLabel: string;
      note: string;
      in2026Master: boolean;
      firstBar2022: string | null;
      bars2022Count: number;
      median2022TradingValueWon: number;
      mean2022TradingValueWon: number;
      rank2022MedianTv: number | null;
      rank2022MeanTv: number | null;
      selectedTop40Union: boolean;
    }>;
  };

  process.stdout.write(
    `  - KRX 거래일 달력: ${s3.calendarDates.length}일 (${s3.calendarDates[0]}..${s3.calendarDates.at(-1)})\n` +
      `  - KRX 마스터 전수 점검 ETF: ${etfCensus.totalPre202206Etfs}종 -> 고유동성 전 기간 동결 ETF(머니마켓 제외): ${s3.allMasterEtfCodes.length}종 (거시 Tier A=${s3.tierAMasterEtfCodes.length}종)\n` +
      `  - 2022년 거래대금 점검 대형주: ${stockCensus.totalProbedCandidates}종 -> 2022년 중앙값 Top 30=${s3.top30Stock2022MedianCodes.length}종, Top 40=${s3.top40Stock2022MedianCodes.length}종 (중도 합병·상폐 포함: ${s3.mergedOrDelistedStockEntries.map((x) => `${x.code}(${x.actualName})`).join(', ') || '없음'})\n`,
  );

  // ===========================================================================
  // 1. Stage 1 사후 감사 투명 재현 (유동성 컷 스윕 · 구조적 WF · 1% 용량 캡 전/후 · 슬리브 오염 수리 전/후)
  // ===========================================================================
  process.stdout.write(
    `\n[1/5] Stage 1 구 챔피언(C1, C2) 감사 반증 투명 재현 및 1% 용량 하드 캡·세제 수리 후 실측...\n`,
  );

  const stage1UncappedCost: BacktestCostAndTaxConfig = {
    ...DEFAULT_REALISTIC_COST_CONFIG,
    enforceAdvCapacityCap: false,
    minEntry60dMedianAdvWon: 0,
  };

  const stage1C1Params: Axis2CrossAssetMomentumParams = {
    fastLookback: 20,
    midLookback: 60,
    slowLookback: 120,
    slowWeight: 0.2,
    trendSmaPeriod: 60,
    volLookback: 20,
    targetAnnualVolPct: 35,
    topN: 2,
    rebalanceEveryDays: 5,
    rebalanceBandAbs: 0.07,
    holdRankBuffer: 1,
    useDownsideSortino: true,
    useMacroRegimeGuard: true,
    tierScope: 'AB',
    allowLeverageAndInverse: false,
  };

  const stage1C2Params: Axis4EnsembleParams = {
    momentumSleeveWeight: 0.45,
    breakoutSleeveWeight: 0.5,
    reversionSleeveWeight: 0.05,
    opportunisticCashDipCap: 0.1,
    fastMomLookback: 20,
    midTrendLookback: 60,
    targetAnnualVolPct: 40,
    breakoutK: 0.5,
    rsi2EntryMax: 10,
    topNMomentum: 2,
    rebalanceEveryDays: 5,
    useRollingInverseVolWeights: true,
    tierScope: 'A',
    allowLeverageAndInverse: true,
  };

  // 1-A) Stage 1 정적 2023 중앙값 컷 민감도 스윕 (10억 / 30억 / 50억 / 70억 / 80억 / 90억 / 100억 / 150억)
  const static2023CutoffsWon = [
    1_000_000_000,
    3_000_000_000,
    5_000_000_000,
    7_000_000_000,
    8_000_000_000,
    9_000_000_000,
    10_000_000_000,
    15_000_000_000,
  ] as const;

  const stage1C1StaticCutSweep = static2023CutoffsWon.map((cutWon) => {
    const dsCut = loadFrozenResearchDataset(cacheDir, {
      min2023MedianTradingValueWon: cutWon,
    });
    const strat = buildAxis2CrossAssetMomentumStrategy(
      `s1_c1_cut_${Math.round(cutWon / 1e8)}B`,
      `Stage1 C1 (2023 정적 컷 >=${Math.round(cutWon / 1e8)}억)`,
      dsCut.allAssetsByCode,
      dsCut.admittedTierAB1xOnlyCodes,
      new Map(),
      stage1C1Params,
    );
    const uncapped = evaluateFourYearScorecard({
      dataset: dsCut,
      strategy: strat,
      eligibleCodes: dsCut.admittedTierAB1xOnlyCodes,
      costAndTax: stage1UncappedCost,
    }).scorecard;
    const capped = evaluateFourYearScorecard({
      dataset: dsCut,
      strategy: strat,
      eligibleCodes: dsCut.admittedTierAB1xOnlyCodes,
      costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
    }).scorecard;
    return {
      cutoff100MWon: Math.round(cutWon / 1e8),
      eligible1xCount: dsCut.admittedTierAB1xOnlyCodes.length,
      uncapped2023Pct: uncapped.return2023Pct,
      uncapped2024Pct: uncapped.continuous2024Pct,
      uncapped2025Pct: uncapped.continuous2025Pct,
      uncapped2026Pct: uncapped.continuous2026Pct,
      uncappedCagrPct: uncapped.cagr2024To2026Pct,
      uncappedMddPct: uncapped.maxDrawdown2024To2026Pct,
      uncappedPasses40All3: uncapped.passes40PctAll3YearsContinuous,
      capped1PctAdv2024Pct: capped.continuous2024Pct,
      capped1PctAdv2025Pct: capped.continuous2025Pct,
      capped1PctAdv2026Pct: capped.continuous2026Pct,
      capped1PctAdvCagrPct: capped.cagr2024To2026Pct,
      capped1PctAdvPasses40All3: capped.passes40PctAll3YearsContinuous,
    };
  });

  // 1-B) Stage 1 C1 macroGuard 효과 0 증명 & C2 슬리브 격리 + 1% ADV 하드 캡 적용 전/후 대조
  const ds70 = loadFrozenResearchDataset(cacheDir, {
    min2023MedianTradingValueWon: 7_000_000_000,
  });
  const ds5 = loadFrozenResearchDataset(cacheDir, {
    min2023MedianTradingValueWon: 500_000_000,
  });

  const c1MacroOn = buildAxis2CrossAssetMomentumStrategy(
    's1_c1_macro_on',
    'Stage1 C1 (macroGuard=true)',
    ds70.allAssetsByCode,
    ds70.admittedTierAB1xOnlyCodes,
    new Map(),
    stage1C1Params,
  );
  const c1MacroOff = buildAxis2CrossAssetMomentumStrategy(
    's1_c1_macro_off',
    'Stage1 C1 (macroGuard=false)',
    ds70.allAssetsByCode,
    ds70.admittedTierAB1xOnlyCodes,
    new Map(),
    { ...stage1C1Params, useMacroRegimeGuard: false },
  );
  const scC1MacroOn = evaluateFourYearScorecard({
    dataset: ds70,
    strategy: c1MacroOn,
    eligibleCodes: ds70.admittedTierAB1xOnlyCodes,
    costAndTax: stage1UncappedCost,
  }).scorecard;
  const scC1MacroOff = evaluateFourYearScorecard({
    dataset: ds70,
    strategy: c1MacroOff,
    eligibleCodes: ds70.admittedTierAB1xOnlyCodes,
    costAndTax: stage1UncappedCost,
  }).scorecard;
  const c1LagAudit = evaluateSignalLagAudit({
    dataset: ds70,
    strategy: c1MacroOff,
    eligibleCodes: ds70.admittedTierAB1xOnlyCodes,
    baseCostAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  });
  const c1TaxMatrix = evaluateFrictionTaxAndCapacityMatrix({
    dataset: ds70,
    strategy: c1MacroOff,
    eligibleCodes: ds70.admittedTierAB1xOnlyCodes,
    minEntry60dMedianAdvWon: 2_000_000_000,
    enforceAdvCapacityCap: true,
  });

  const c2IsolatedStrat = buildAxis4OrthogonalEnsembleStrategy(
    's1_c2_sleeve_isolated',
    'Stage1 C2 (슬리브 오염 수리 완료)',
    ds5.allAssetsByCode,
    ds5.admittedTierACodes,
    ds5.pair2xByBase1xCode,
    stage1C2Params,
  );
  const scC2UncappedIsolated = evaluateFourYearScorecard({
    dataset: ds5,
    strategy: c2IsolatedStrat,
    eligibleCodes: ds5.admittedTierACodes,
    costAndTax: stage1UncappedCost,
  }).scorecard;
  const scC2HardCapped = evaluateFourYearScorecard({
    dataset: ds5,
    strategy: c2IsolatedStrat,
    eligibleCodes: ds5.admittedTierACodes,
    costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  }).scorecard;

  // Stage 1 C1 유동성 컷까지 Train 내부에서 고르는 구조적 WF 재현
  const s1StructuralWfCands: WalkForwardCandidateEntry<{ cut100M: number }>[] =
    static2023CutoffsWon.map((cutWon) => {
      const dsCut = loadFrozenResearchDataset(cacheDir, {
        min2023MedianTradingValueWon: cutWon,
      });
      const b = Math.round(cutWon / 1e8);
      return {
        paramId: `s1_cut_${b}B`,
        paramSummary: `2023StaticCut>=${b}억`,
        params: { cut100M: b },
        strategy: buildAxis2CrossAssetMomentumStrategy(
          `s1_wf_cut_${b}B`,
          `Stage1 C1 Cut ${b}B`,
          dsCut.allAssetsByCode,
          dsCut.admittedTierAB1xOnlyCodes,
          new Map(),
          { ...stage1C1Params, useMacroRegimeGuard: false },
        ),
        candidateEligibleCodes: dsCut.admittedTierAB1xOnlyCodes,
        minEntry60dMedianAdvWonOverride: 0,
      };
    });
  const stage1C1StructuralWf = runExpandingWalkForwardOos({
    familyLabel: 'Stage1 C1 유동성 컷 구조적 Walk-Forward (감사 반증 재현)',
    dataset: ds5,
    eligibleCodes: ds5.admittedTierAB1xOnlyCodes,
    candidates: s1StructuralWfCands,
    costAndTax: stage1UncappedCost,
  });

  process.stdout.write(
    `  - Stage1 C1 macroGuard ON vs OFF 차이: ${(scC1MacroOn.cagr2024To2026Pct - scC1MacroOff.cagr2024To2026Pct).toFixed(6)}%p (효과 0 확인)\n` +
      `  - Stage1 C1 정적 컷 구조적 WF OOS: 2024=${fmtPct(stage1C1StructuralWf.stitchedOos2024Pct)}, 2025=${fmtPct(stage1C1StructuralWf.stitchedOos2025Pct)}, 2026=${fmtPct(stage1C1StructuralWf.stitchedOos2026Pct)}\n` +
      `  - Stage1 C2 2023 MDD 실측=${scC2UncappedIsolated.mdd2023Pct.toFixed(2)}% | 1% ADV 하드캡+60일>=20억 적용 시: 2024=${fmtPct(scC2HardCapped.continuous2024Pct)}, 2025=${fmtPct(scC2HardCapped.continuous2025Pct)}, 2026=${fmtPct(scC2HardCapped.continuous2026Pct)} (1% 사전ADV 초과=${scC2HardCapped.capacity100M.exceeds1PctExAnte20dAdvCount}건)\n`,
  );

  // ===========================================================================
  // 2. 실험 A: KRX ETF 마스터 전수(493종 점검) + T-1 롤링 60일 유동성 + 동적 기초지수 중복 제거
  //    (표준 파라미터 <= 4개, 수작업 상수 0개)
  // ===========================================================================
  process.stdout.write(
    `\n[2/5] 실험 A — KRX ETF 마스터 전수 기반 T-1 롤링 유동성(10/20/30/50/100억) + 동적 클러스터 중복 제거 검증...\n`,
  );

  const rollingCutoffsWon = [
    1_000_000_000,
    2_000_000_000,
    3_000_000_000,
    5_000_000_000,
    10_000_000_000,
  ] as const;

  const evalExpAConfig = (
    id: string,
    label: string,
    cfg: ZeroSnoopingMasterEtfMomentumParams,
    etfPoolCodes: readonly string[] = s3.allMasterEtfCodes,
  ) => {
    const strat = buildZeroSnoopingMasterEtfMomentumStrategy(
      id,
      label,
      s3.allAssetsByCode,
      etfPoolCodes,
      cfg,
    );
    const minAdvCost: BacktestCostAndTaxConfig = {
      ...DEFAULT_REALISTIC_COST_CONFIG,
      minEntry60dMedianAdvWon: cfg.rolling60dMinAdvWon,
    };
    const { scorecard } = evaluateFourYearScorecard({
      dataset: s3,
      strategy: strat,
      eligibleCodes: etfPoolCodes,
      costAndTax: minAdvCost,
    });
    const lag = evaluateSignalLagAudit({
      dataset: s3,
      strategy: strat,
      eligibleCodes: etfPoolCodes,
      baseCostAndTax: minAdvCost,
    });
    return { strat, scorecard, lag };
  };

  // 실험 A-1 (1x 현물 전용 표준 20/60/120, SMA 60, topN=2, reb=5) 롤링 유동성 10/20/30/50/100억 연속 스윕
  const expA1Sweep1xFixedSlot = rollingCutoffsWon.map((minAdvWon) => {
    const b = Math.round(minAdvWon / 1e8);
    const res = evalExpAConfig(
      `expA1_master_1x_fixed_adv${b}B`,
      `실험A-1 (KRX마스터 1x · 20/60/120 · SMA60 · Top2고정슬롯 · T-1 60일>=${b}억)`,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 2,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: minAdvWon,
        tierScope: 'AB',
        allowLeverageAndInverse: false,
        concentrateAvailableWinners: false,
      },
    );
    process.stdout.write(
      `  [ExpA-1 1x 고정슬롯 >=${String(b).padStart(3)}억] 23:${fmtPct(res.scorecard.return2023Pct)} | 24:${fmtPct(res.scorecard.continuous2024Pct)} | 25:${fmtPct(res.scorecard.continuous2025Pct)} | 26:${fmtPct(res.scorecard.continuous2026Pct)} | CAGR:${fmtPct(res.scorecard.cagr2024To2026Pct)} | MDD:${res.scorecard.maxDrawdown2024To2026Pct.toFixed(2)}% | 1일지연Min:${fmtPct(res.lag.lag1Day.min3Year)}\n`,
    );
    return { rollingMinAdv100MWon: b, ...res };
  });

  // 실험 A-1B (1x 현물 전용 · 1/selected 집중 슬롯) 롤링 유동성 스윕
  const expA1Sweep1xConcSlot = rollingCutoffsWon.map((minAdvWon) => {
    const b = Math.round(minAdvWon / 1e8);
    const res = evalExpAConfig(
      `expA1b_master_1x_conc_adv${b}B`,
      `실험A-1B (KRX마스터 1x · 20/60/120 · SMA60 · Top2활성집중 · T-1 60일>=${b}억)`,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 2,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: minAdvWon,
        tierScope: 'AB',
        allowLeverageAndInverse: false,
        concentrateAvailableWinners: true,
      },
    );
    process.stdout.write(
      `  [ExpA-1B 1x 활성집중 >=${String(b).padStart(3)}억] 23:${fmtPct(res.scorecard.return2023Pct)} | 24:${fmtPct(res.scorecard.continuous2024Pct)} | 25:${fmtPct(res.scorecard.continuous2025Pct)} | 26:${fmtPct(res.scorecard.continuous2026Pct)} | CAGR:${fmtPct(res.scorecard.cagr2024To2026Pct)} | MDD:${res.scorecard.maxDrawdown2024To2026Pct.toFixed(2)}% | 1일지연Min:${fmtPct(res.lag.lag1Day.min3Year)}\n`,
    );
    return { rollingMinAdv100MWon: b, ...res };
  });

  // 실험 A-1B-Pension (연금저축펀드 실물 적격 비파생 1x ETF 98종 · 선물/합성 12종 완전 배제 · B4-c 해결) 롤링 유동성 스윕
  const expA1BPensionSweep = rollingCutoffsWon.map((minAdvWon) => {
    const b = Math.round(minAdvWon / 1e8);
    const res = evalExpAConfig(
      `expA1b_pension_spot1x_conc_adv${b}B`,
      `실험A-1B-Pension (연금저축적격 실물현물1x 98종 · 20/60/120 · SMA60 · Top2활성집중 · T-1 60일>=${b}억)`,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 2,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: minAdvWon,
        tierScope: 'AB',
        allowLeverageAndInverse: false,
        concentrateAvailableWinners: true,
      },
      s3.pensionEligibleMasterEtfCodes,
    );
    process.stdout.write(
      `  [ExpA-1B-Pension 실물1x >=${String(b).padStart(3)}억] 23:${fmtPct(res.scorecard.return2023Pct)} | 24:${fmtPct(res.scorecard.continuous2024Pct)} | 25:${fmtPct(res.scorecard.continuous2025Pct)} | 26:${fmtPct(res.scorecard.continuous2026Pct)} | CAGR:${fmtPct(res.scorecard.cagr2024To2026Pct)} | MDD:${res.scorecard.maxDrawdown2024To2026Pct.toFixed(2)}% | 1일지연Min:${fmtPct(res.lag.lag1Day.min3Year)}\n`,
    );
    return { rollingMinAdv100MWon: b, ...res };
  });

  // 실험 A-1C (1x 현물 전용 · 표준 Dual-SMA(20 & 60) 정렬 + 비리밸런싱일 Close < SMA(20) 현금 보호 청산, 추가 파라미터 0개)
  const expA1Sweep1xDualSma = rollingCutoffsWon.map((minAdvWon) => {
    const b = Math.round(minAdvWon / 1e8);
    const res = evalExpAConfig(
      `expA1c_master_1x_dualsma_adv${b}B`,
      `실험A-1C (KRX마스터 1x · 20/60/120 · DualSMA(20&60)보호청산 · Top2 · T-1 60일>=${b}억)`,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 2,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: minAdvWon,
        tierScope: 'AB',
        allowLeverageAndInverse: false,
        concentrateAvailableWinners: true,
        useFastSmaProtectiveExit: true,
      },
    );
    process.stdout.write(
      `  [ExpA-1C 1x DualSMA >=${String(b).padStart(3)}억] 23:${fmtPct(res.scorecard.return2023Pct)} | 24:${fmtPct(res.scorecard.continuous2024Pct)} | 25:${fmtPct(res.scorecard.continuous2025Pct)} | 26:${fmtPct(res.scorecard.continuous2026Pct)} | CAGR:${fmtPct(res.scorecard.cagr2024To2026Pct)} | MDD:${res.scorecard.maxDrawdown2024To2026Pct.toFixed(2)}% | 1일지연Min:${fmtPct(res.lag.lag1Day.min3Year)}\n`,
    );
    return { rollingMinAdv100MWon: b, ...res };
  });

  // 실험 A-2 (KRX 마스터 전수 1x/2x 변동성 타기팅 Vol35% + 하락장 폴백 인버스) 롤링 유동성 스윕
  const expA2Sweep2x = rollingCutoffsWon.map((minAdvWon) => {
    const b = Math.round(minAdvWon / 1e8);
    const res = evalExpAConfig(
      `expA2_master_2x_vol35_adv${b}B`,
      `실험A-2 (KRX마스터 1x/2x Vol35%+폴백인버스 · SMA60 · Top2 · T-1 60일>=${b}억)`,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 2,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: minAdvWon,
        tierScope: 'AB',
        allowLeverageAndInverse: true,
        targetAnnualVolPct: 35,
        concentrateAvailableWinners: true,
      },
    );
    process.stdout.write(
      `  [ExpA-2 1x/2x Vol35 >=${String(b).padStart(3)}억] 23:${fmtPct(res.scorecard.return2023Pct)} | 24:${fmtPct(res.scorecard.continuous2024Pct)} | 25:${fmtPct(res.scorecard.continuous2025Pct)} | 26:${fmtPct(res.scorecard.continuous2026Pct)} | CAGR:${fmtPct(res.scorecard.cagr2024To2026Pct)} | MDD:${res.scorecard.maxDrawdown2024To2026Pct.toFixed(2)}% | 1일지연Min:${fmtPct(res.lag.lag1Day.min3Year)}\n`,
    );
    return { rollingMinAdv100MWon: b, ...res };
  });

  // 실험 A-3 (순수 거시 Tier A 1x/2x Vol35% + 폴백 인버스, 1% ADV 하드 캡 하 실측)
  const expA3SweepMacro2x = rollingCutoffsWon.map((minAdvWon) => {
    const b = Math.round(minAdvWon / 1e8);
    const res = evalExpAConfig(
      `expA3_macro_2x_vol35_adv${b}B`,
      `실험A-3 (순수거시 TierA 1x/2x Vol35% · SMA60 · Top2 · T-1 60일>=${b}억)`,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 2,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: minAdvWon,
        tierScope: 'A',
        allowLeverageAndInverse: true,
        targetAnnualVolPct: 35,
        concentrateAvailableWinners: true,
      },
    );
    process.stdout.write(
      `  [ExpA-3 순수거시2x >=${String(b).padStart(3)}억] 23:${fmtPct(res.scorecard.return2023Pct)} | 24:${fmtPct(res.scorecard.continuous2024Pct)} | 25:${fmtPct(res.scorecard.continuous2025Pct)} | 26:${fmtPct(res.scorecard.continuous2026Pct)} | CAGR:${fmtPct(res.scorecard.cagr2024To2026Pct)} | MDD:${res.scorecard.maxDrawdown2024To2026Pct.toFixed(2)}%\n`,
    );
    return { rollingMinAdv100MWon: b, ...res };
  });

  // 실험 A 진정한 구조적 Walk-Forward OOS (유동성 컷 20/30/50/100억 × SMA 60/120 × topN 2/3 × reb 5/10 = 32개 순수 표준 격자 전체를 Train 안에서만 선택!)
  const expAStructuralGrid1x: WalkForwardCandidateEntry<ZeroSnoopingMasterEtfMomentumParams>[] = [];
  const expAStructuralGrid1xPension: WalkForwardCandidateEntry<ZeroSnoopingMasterEtfMomentumParams>[] = [];
  const expAStructuralGrid2x: WalkForwardCandidateEntry<ZeroSnoopingMasterEtfMomentumParams>[] = [];
  for (const minAdvWon of [2_000_000_000, 3_000_000_000, 5_000_000_000, 10_000_000_000]) {
    const b = Math.round(minAdvWon / 1e8);
    for (const sma of [60, 120]) {
      for (const topN of [2, 3]) {
        for (const reb of [5, 10]) {
          for (const fastExit of [false, true]) {
            const p1x: ZeroSnoopingMasterEtfMomentumParams = {
              baseLookbackDays: 20,
              trendSmaDays: sma,
              topN,
              rebalanceEveryDays: reb,
              rolling60dMinAdvWon: minAdvWon,
              tierScope: 'AB',
              allowLeverageAndInverse: false,
              concentrateAvailableWinners: true,
              useFastSmaProtectiveExit: fastExit,
            };
            expAStructuralGrid1x.push({
              paramId: `expA1x_adv${b}B_sma${sma}_top${topN}_reb${reb}_fx${fastExit ? 1 : 0}`,
              paramSummary: `adv>=${b}억, SMA=${sma}, topN=${topN}, reb=${reb}d, fastExit=${fastExit}`,
              params: p1x,
              strategy: buildZeroSnoopingMasterEtfMomentumStrategy(
                `wf_expA1x_${b}_${sma}_${topN}_${reb}_${fastExit ? 1 : 0}`,
                `WF ExpA 1x`,
                s3.allAssetsByCode,
                s3.allMasterEtfCodes,
                p1x,
              ),
              minEntry60dMedianAdvWonOverride: minAdvWon,
            });
            expAStructuralGrid1xPension.push({
              paramId: `expA1xPen_adv${b}B_sma${sma}_top${topN}_reb${reb}_fx${fastExit ? 1 : 0}`,
              paramSummary: `pensionSpot1x, adv>=${b}억, SMA=${sma}, topN=${topN}, reb=${reb}d, fastExit=${fastExit}`,
              params: p1x,
              strategy: buildZeroSnoopingMasterEtfMomentumStrategy(
                `wf_expA1xPen_${b}_${sma}_${topN}_${reb}_${fastExit ? 1 : 0}`,
                `WF ExpA 1x Pension`,
                s3.allAssetsByCode,
                s3.pensionEligibleMasterEtfCodes,
                p1x,
              ),
              minEntry60dMedianAdvWonOverride: minAdvWon,
            });

            const p2x: ZeroSnoopingMasterEtfMomentumParams = {
              baseLookbackDays: 20,
              trendSmaDays: sma,
              topN,
              rebalanceEveryDays: reb,
              rolling60dMinAdvWon: minAdvWon,
              tierScope: 'AB',
              concentrateAvailableWinners: true,
              allowLeverageAndInverse: true,
              targetAnnualVolPct: 35,
              useFastSmaProtectiveExit: fastExit,
            };
            expAStructuralGrid2x.push({
              paramId: `expA2x_adv${b}B_sma${sma}_top${topN}_reb${reb}_fx${fastExit ? 1 : 0}`,
              paramSummary: `adv>=${b}억, SMA=${sma}, topN=${topN}, reb=${reb}d, Vol35%, fastExit=${fastExit}`,
              params: p2x,
              strategy: buildZeroSnoopingMasterEtfMomentumStrategy(
                `wf_expA2x_${b}_${sma}_${topN}_${reb}_${fastExit ? 1 : 0}`,
                `WF ExpA 2x`,
                s3.allAssetsByCode,
                s3.allMasterEtfCodes,
                p2x,
              ),
              minEntry60dMedianAdvWonOverride: minAdvWon,
            });
          }
        }
      }
    }
  }

  const wfExpA1x = runExpandingWalkForwardOos({
    familyLabel: '실험 A-1 (KRX ETF 마스터 전수 1x · 유동성컷+SMA+topN+주기 32격자 구조적 WF OOS)',
    dataset: s3,
    eligibleCodes: s3.allMasterEtfCodes,
    candidates: expAStructuralGrid1x,
    costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  });
  const wfExpA2x = runExpandingWalkForwardOos({
    familyLabel: '실험 A-2 (KRX ETF 마스터 전수 1x/2x Vol35% · 유동성컷+SMA+topN+주기 32격자 구조적 WF OOS)',
    dataset: s3,
    eligibleCodes: s3.allMasterEtfCodes,
    candidates: expAStructuralGrid2x,
    costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  });

  const wfExpA1xPension = runExpandingWalkForwardOos({
    familyLabel:
      '실험 A-1B-Pension (연금저축 적격 실물 현물 1x 98종 · 유동성컷+SMA+topN+주기 32격자 구조적 WF OOS)',
    dataset: s3,
    eligibleCodes: s3.pensionEligibleMasterEtfCodes,
    candidates: expAStructuralGrid1xPension,
    costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  });

  process.stdout.write(
    `  -> [구조적 WF OOS] ExpA-1 (1x Full): 2024=${fmtPct(wfExpA1x.stitchedOos2024Pct)}, 2025=${fmtPct(wfExpA1x.stitchedOos2025Pct)}, 2026=${fmtPct(wfExpA1x.stitchedOos2026Pct)} | OOS CAGR=${fmtPct(wfExpA1x.stitchedOosCagrPct)}, MDD=${wfExpA1x.stitchedOosMaxDrawdownPct.toFixed(2)}% (pass40=${wfExpA1x.passes40PctAll3OosYears})\n` +
      `  -> [구조적 WF OOS] ExpA-1B-Pension (실물1x): 2024=${fmtPct(wfExpA1xPension.stitchedOos2024Pct)}, 2025=${fmtPct(wfExpA1xPension.stitchedOos2025Pct)}, 2026=${fmtPct(wfExpA1xPension.stitchedOos2026Pct)} | OOS CAGR=${fmtPct(wfExpA1xPension.stitchedOosCagrPct)}, MDD=${wfExpA1xPension.stitchedOosMaxDrawdownPct.toFixed(2)}% (pass40=${wfExpA1xPension.passes40PctAll3OosYears})\n` +
      `  -> [구조적 WF OOS] ExpA-2 (2x): 2024=${fmtPct(wfExpA2x.stitchedOos2024Pct)}, 2025=${fmtPct(wfExpA2x.stitchedOos2025Pct)}, 2026=${fmtPct(wfExpA2x.stitchedOos2026Pct)} | OOS CAGR=${fmtPct(wfExpA2x.stitchedOosCagrPct)}, MDD=${wfExpA2x.stitchedOosMaxDrawdownPct.toFixed(2)}% (pass40=${wfExpA2x.passes40PctAll3OosYears})\n`,
  );

  // ===========================================================================
  // 3. 실험 B: 양도세·금융소득종합과세 0% 국내 초유동성 대형 보통주(2022년 거래대금 기계적 상위 30/40종)
  //    + 거시 방어 ETF 하이브리드 및 Donchian 추세 돌파 전수 검증
  // ===========================================================================
  process.stdout.write(
    `\n[3/5] 실험 B — 2022년 거래대금 기계적 상위 국내 대형 보통주(양도세·종합과세 0%, 매도거래세 20bps, 주식호가표) 검증...\n`,
  );

  const evalExpBConfig = (
    id: string,
    label: string,
    stockPool: readonly string[],
    cfg: ZeroSnoopingLargeCapStockHybridParams,
  ) => {
    const eligible = [...new Set([...stockPool, ...s3.tierAMasterEtfCodes])];
    const strat = buildZeroSnoopingLargeCapStockHybridStrategy(
      id,
      label,
      s3.allAssetsByCode,
      stockPool,
      s3.tierAMasterEtfCodes,
      cfg,
    );
    const cost: BacktestCostAndTaxConfig = {
      ...DEFAULT_REALISTIC_COST_CONFIG,
      minEntry60dMedianAdvWon: cfg.rolling60dMinAdvWon,
    };
    const { scorecard } = evaluateFourYearScorecard({
      dataset: s3,
      strategy: strat,
      eligibleCodes: eligible,
      costAndTax: cost,
    });
    const lag = evaluateSignalLagAudit({
      dataset: s3,
      strategy: strat,
      eligibleCodes: eligible,
      baseCostAndTax: cost,
    });
    return { strat, eligible, scorecard, lag };
  };

  // 실험 B 표준 변형 카탈로그 (모두 수작업 상수 0개, 표준 파라미터 <= 4개)
  const expBVariants = [
    // B-1: 100% 국내 대형주 + 현금 (세금 0원!)
    evalExpBConfig(
      'expB1_top40med_cash_top3_sma60_reb5',
      '실험B-1a (2022중앙값 Top40 대형주+현금 · 20/60/120 · SMA60 · Top3 · 주간5일)',
      s3.top40Stock2022MedianCodes,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 3,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        defensiveMode: 'cash_only',
        concentrateAvailableWinners: false,
      },
    ),
    evalExpBConfig(
      'expB1b_top40med_cash_top4_sma60_reb5',
      '실험B-1b (2022중앙값 Top40 대형주+현금 · 20/60/120 · SMA60 · Top4 · 주간5일)',
      s3.top40Stock2022MedianCodes,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 4,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        defensiveMode: 'cash_only',
        concentrateAvailableWinners: false,
      },
    ),
    evalExpBConfig(
      'expB1c_top40med_cash_top5_sma60_reb10',
      '실험B-1c (2022중앙값 Top40 대형주+현금 · 20/60/120 · SMA60 · Top5 · 격주10일)',
      s3.top40Stock2022MedianCodes,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 5,
        rebalanceEveryDays: 10,
        rolling60dMinAdvWon: 2_000_000_000,
        defensiveMode: 'cash_only',
        concentrateAvailableWinners: false,
      },
    ),
    evalExpBConfig(
      'expB1d_top30med_cash_top3_sma60_reb5',
      '실험B-1d (2022중앙값 Top30 대형주+현금 · 20/60/120 · SMA60 · Top3 · 주간5일)',
      s3.top30Stock2022MedianCodes,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 3,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        defensiveMode: 'cash_only',
        concentrateAvailableWinners: false,
      },
    ),
    evalExpBConfig(
      'expB1e_top40mean_cash_top4_sma60_reb5',
      '실험B-1e (2022일평균 Top40 대형주+현금 · 20/60/120 · SMA60 · Top4 · 주간5일)',
      s3.top40Stock2022MeanCodes,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 4,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        defensiveMode: 'cash_only',
        concentrateAvailableWinners: false,
      },
    ),
    // B-2: 국내 대형주 우선 + 하락장 빈 슬롯 거시 방어 ETF 폴백
    evalExpBConfig(
      'expB2_top40med_defensive_etf_top4_sma60_reb5',
      '실험B-2 (2022 Top40 대형주 + 하락장 거시방어ETF 폴백 · SMA60 · Top4 · 주간5일)',
      s3.top40Stock2022MedianCodes,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 4,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        defensiveMode: 'defensive_etf_fallback',
        concentrateAvailableWinners: false,
      },
    ),
    // B-3: 국내 대형주 + 거시 1x ETF 동등 경쟁
    evalExpBConfig(
      'expB3_top40med_joint_macro_top4_sma60_reb5',
      '실험B-3 (2022 Top40 대형주 + 거시1x ETF 동등경쟁 · SMA60 · Top4 · 주간5일)',
      s3.top40Stock2022MedianCodes,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 4,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        defensiveMode: 'joint_competition',
        concentrateAvailableWinners: false,
      },
    ),
    // B-1f & B-3b: Dual-SMA(20 & 120) + Close < SMA(20) 현금 보호 청산 (추가 파라미터 0개)
    evalExpBConfig(
      'expB1f_top40med_cash_dualsma120_top4_reb5',
      '실험B-1f (2022 Top40 비과세대형주+현금 · DualSMA(20&120)보호청산 · Top4 · 주간5일)',
      s3.top40Stock2022MedianCodes,
      {
        baseLookbackDays: 20,
        trendSmaDays: 120,
        topN: 4,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        defensiveMode: 'cash_only',
        concentrateAvailableWinners: false,
        useFastSmaProtectiveExit: true,
      },
    ),
    evalExpBConfig(
      'expB3b_top40med_joint_dualsma120_top4_reb5',
      '실험B-3b (2022 Top40 대형주+거시1x 동등경쟁 · DualSMA(20&120)보호청산 · Top4 · 주간5일)',
      s3.top40Stock2022MedianCodes,
      {
        baseLookbackDays: 20,
        trendSmaDays: 120,
        topN: 4,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        defensiveMode: 'joint_competition',
        concentrateAvailableWinners: false,
        useFastSmaProtectiveExit: true,
      },
    ),
    // Clenow(2015) 표준 시장 레짐 게이트(069500 > SMA일 때만 국내 개별주 진입, 하락장 현금 vs 거시 방어 ETF 전환)
    evalExpBConfig(
      'expB5a_clenow_regime_top40_cash_sma60_top4',
      '실험B-5a (Clenow 시장게이트 069500>SMA60 · 2022 Top40 비과세대형주+하락장현금 · Top4 · 주간5일)',
      s3.top40Stock2022MedianCodes,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 4,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        defensiveMode: 'cash_only',
        concentrateAvailableWinners: false,
        requireDomesticIndexBullForStocks: true,
      },
    ),
    evalExpBConfig(
      'expB5b_clenow_regime_top40_macro_fallback_sma60_top3',
      '실험B-5b (Clenow 시장게이트 069500>SMA60 · 상승장 Top40대형주 / 하락장 거시방어ETF · Top3 · 주간5일)',
      s3.top40Stock2022MedianCodes,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 3,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        defensiveMode: 'defensive_etf_fallback',
        concentrateAvailableWinners: true,
        requireDomesticIndexBullForStocks: true,
      },
    ),
    evalExpBConfig(
      'expB5c_clenow_regime_top40_macro_fallback_sma60_top4',
      '실험B-5c (Clenow 시장게이트 069500>SMA60 · 상승장 Top40대형주 / 하락장 거시방어ETF · Top4 · 주간5일)',
      s3.top40Stock2022MedianCodes,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 4,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        defensiveMode: 'defensive_etf_fallback',
        concentrateAvailableWinners: true,
        requireDomesticIndexBullForStocks: true,
      },
    ),
    evalExpBConfig(
      'expB5d_clenow_regime_top40_macro_fallback_sma120_top3',
      '실험B-5d (Clenow 시장게이트 069500>SMA120 · 상승장 Top40대형주 / 하락장 거시방어ETF · Top3 · 주간5일)',
      s3.top40Stock2022MedianCodes,
      {
        baseLookbackDays: 20,
        trendSmaDays: 120,
        topN: 3,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        defensiveMode: 'defensive_etf_fallback',
        concentrateAvailableWinners: true,
        requireDomesticIndexBullForStocks: true,
      },
    ),
  ];

  for (const v of expBVariants) {
    process.stdout.write(
      `  [${v.scorecard.strategyId.padEnd(42)}] 23:${fmtPct(v.scorecard.return2023Pct)} | 24:${fmtPct(v.scorecard.continuous2024Pct)} | 25:${fmtPct(v.scorecard.continuous2025Pct)} | 26:${fmtPct(v.scorecard.continuous2026Pct)} | CAGR:${fmtPct(v.scorecard.cagr2024To2026Pct)} | MDD:${v.scorecard.maxDrawdown2024To2026Pct.toFixed(2)}% | 1일지연Min:${fmtPct(v.lag.lag1Day.min3Year)}\n`,
    );
  }

  // B-4: Donchian 20일 / 55일 신고가 채널 돌파
  const expBDonchian20Strat = buildZeroSnoopingLargeCapDonchianStrategy(
    'expB4_top40med_donchian20_top4',
    '실험B-4 (2022 Top40 대형주 20일 Donchian 돌파 + SMA20 청산 · Top4)',
    s3.top40Stock2022MedianCodes,
    {
      entryChannelDays: 20,
      exitSmaDays: 20,
      maxSlots: 4,
      rolling60dMinAdvWon: 2_000_000_000,
    },
  );
  const expBDonchian20Score = evaluateFourYearScorecard({
    dataset: s3,
    strategy: expBDonchian20Strat,
    eligibleCodes: s3.top40Stock2022MedianCodes,
    costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  }).scorecard;
  process.stdout.write(
    `  [${expBDonchian20Score.strategyId.padEnd(42)}] 23:${fmtPct(expBDonchian20Score.return2023Pct)} | 24:${fmtPct(expBDonchian20Score.continuous2024Pct)} | 25:${fmtPct(expBDonchian20Score.continuous2025Pct)} | 26:${fmtPct(expBDonchian20Score.continuous2026Pct)} | CAGR:${fmtPct(expBDonchian20Score.cagr2024To2026Pct)} | MDD:${expBDonchian20Score.maxDrawdown2024To2026Pct.toFixed(2)}%\n`,
  );

  // B-6: 50:50 고정 균등 직교 결합 (50% 실험 B-5a Clenow 시장게이트 비과세 대형주 + 50% 실험 A-1B KRX 마스터 롤링>=20억 ETF)
  const hybrid5050Strat = buildFixedIsolatedTwoSleeveStrategy({
    id: 'expAB_50_50_hybrid_canonical',
    label: '실험AB-50:50 (50% Clenow 비과세대형주 + 50% KRX마스터 롤링>=20억 ETF · 고정균등)',
    axis: 'expB_stock_hybrid',
    tierScope: 'STOCK_HYBRID',
    allowsLeverageAndInverse: false,
    sleeveA: expBVariants[9].strat, // expB5a_clenow_regime_top40_cash_sma60_top4 (100% 비과세!)
    sleeveB: expA1Sweep1xConcSlot[1].strat, // Master ETFs >=20억, SMA60, Top2, reb5
    weightA: 0.5,
    weightB: 0.5,
  });
  const hybrid5050Codes = [
    ...new Set([...s3.top40Stock2022MedianCodes, ...s3.allMasterEtfCodes]),
  ];
  const hybrid5050Score = evaluateFourYearScorecard({
    dataset: s3,
    strategy: hybrid5050Strat,
    eligibleCodes: hybrid5050Codes,
    costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  }).scorecard;
  const hybrid5050Lag = evaluateSignalLagAudit({
    dataset: s3,
    strategy: hybrid5050Strat,
    eligibleCodes: hybrid5050Codes,
    baseCostAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  });
  process.stdout.write(
    `  [${hybrid5050Score.strategyId.padEnd(42)}] 23:${fmtPct(hybrid5050Score.return2023Pct)} | 24:${fmtPct(hybrid5050Score.continuous2024Pct)} | 25:${fmtPct(hybrid5050Score.continuous2025Pct)} | 26:${fmtPct(hybrid5050Score.continuous2026Pct)} | CAGR:${fmtPct(hybrid5050Score.cagr2024To2026Pct)} | MDD:${hybrid5050Score.maxDrawdown2024To2026Pct.toFixed(2)}% | 1일지연Min:${fmtPct(hybrid5050Lag.lag1Day.min3Year)}\n`,
  );

  // B-6b: 50:50 고정 균등 직교 결합 (50% 실험 B-5a Clenow 비과세 대형주 + 50% 실험 A-1B-Pension 연금저축 적격 실물 1x ETF >=20억)
  const hybrid5050PensionStrat = buildFixedIsolatedTwoSleeveStrategy({
    id: 'expAB_50_50_hybrid_pension_spot1x',
    label: '실험AB-50:50-Pension (50% Clenow 비과세대형주 + 50% 연금적격 실물1x ETF >=20억 · 고정균등)',
    axis: 'expB_stock_hybrid',
    tierScope: 'STOCK_HYBRID',
    allowsLeverageAndInverse: false,
    sleeveA: expBVariants[9].strat, // expB5a_clenow_regime_top40_cash_sma60_top4
    sleeveB: expA1BPensionSweep[1].strat, // Pension-eligible Spot 1x ETFs >=20억, SMA60, Top2, reb5
    weightA: 0.5,
    weightB: 0.5,
  });
  const hybrid5050PensionCodes = [
    ...new Set([...s3.top40Stock2022MedianCodes, ...s3.pensionEligibleMasterEtfCodes]),
  ];
  const hybrid5050PensionScore = evaluateFourYearScorecard({
    dataset: s3,
    strategy: hybrid5050PensionStrat,
    eligibleCodes: hybrid5050PensionCodes,
    costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  }).scorecard;
  const hybrid5050PensionLag = evaluateSignalLagAudit({
    dataset: s3,
    strategy: hybrid5050PensionStrat,
    eligibleCodes: hybrid5050PensionCodes,
    baseCostAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  });
  process.stdout.write(
    `  [${hybrid5050PensionScore.strategyId.padEnd(42)}] 23:${fmtPct(hybrid5050PensionScore.return2023Pct)} | 24:${fmtPct(hybrid5050PensionScore.continuous2024Pct)} | 25:${fmtPct(hybrid5050PensionScore.continuous2025Pct)} | 26:${fmtPct(hybrid5050PensionScore.continuous2026Pct)} | CAGR:${fmtPct(hybrid5050PensionScore.cagr2024To2026Pct)} | MDD:${hybrid5050PensionScore.maxDrawdown2024To2026Pct.toFixed(2)}% | 1일지연Min:${fmtPct(hybrid5050PensionLag.lag1Day.min3Year)}\n`,
  );

  // 실험 B 구조적 Walk-Forward OOS (주식 유니버스 크기 Top30/Top40 × 방어모드 cash/fallback/joint × SMA 60/120 × topN 3/4/5 × reb 5/10 = 72개 표준 격자 전체를 Train 안에서만 선택!)
  const expBStructuralGrid: WalkForwardCandidateEntry<{
    poolSize: 30 | 40;
    mode: ZeroSnoopingLargeCapStockHybridParams['defensiveMode'];
    sma: number;
    topN: number;
    reb: number;
  }>[] = [];

  for (const poolSize of [30, 40] as const) {
    const stockPool =
      poolSize === 30 ? s3.top30Stock2022MedianCodes : s3.top40Stock2022MedianCodes;
    const elig = [...new Set([...stockPool, ...s3.tierAMasterEtfCodes])];
    for (const mode of [
      'cash_only',
      'defensive_etf_fallback',
      'joint_competition',
    ] as const) {
      for (const sma of [60, 120]) {
        for (const topN of [3, 4]) {
          for (const reb of [5, 10]) {
            for (const clenowGate of [false, true]) {
              expBStructuralGrid.push({
                paramId: `expB_p${poolSize}_${mode}_sma${sma}_top${topN}_reb${reb}_cg${clenowGate ? 1 : 0}`,
                paramSummary: `Top${poolSize}, ${mode}, SMA=${sma}, topN=${topN}, reb=${reb}d, clenowIndexGate=${clenowGate}`,
                params: { poolSize, mode, sma, topN, reb },
                strategy: buildZeroSnoopingLargeCapStockHybridStrategy(
                  `wf_expB_${poolSize}_${mode}_${sma}_${topN}_${reb}_${clenowGate ? 1 : 0}`,
                  `WF ExpB`,
                  s3.allAssetsByCode,
                  stockPool,
                  s3.tierAMasterEtfCodes,
                  {
                    baseLookbackDays: 20,
                    trendSmaDays: sma,
                    topN,
                    rebalanceEveryDays: reb,
                    rolling60dMinAdvWon: 2_000_000_000,
                    defensiveMode: mode,
                    concentrateAvailableWinners: mode === 'defensive_etf_fallback',
                    requireDomesticIndexBullForStocks: clenowGate,
                  },
                ),
                candidateEligibleCodes: elig,
                minEntry60dMedianAdvWonOverride: 2_000_000_000,
              });
            }
          }
        }
      }
    }
  }

  const wfExpB = runExpandingWalkForwardOos({
    familyLabel:
      '실험 B (2022 거래대금 상위 대형주+방어모드 · Top30/40×방어모드×SMA×topN×주기×Clenow게이트 96격자 연속 무리셋 구조적 WF OOS)',
    dataset: s3,
    eligibleCodes: hybrid5050Codes,
    candidates: expBStructuralGrid,
    costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  });
  const wfExpBComp38 = runExpandingWalkForwardOos({
    familyLabel:
      '실험 B (96격자 연속 무리셋 구조적 WF OOS · 일반계좌 종합과세 38.5% 기준)',
    dataset: s3,
    eligibleCodes: hybrid5050Codes,
    candidates: expBStructuralGrid,
    costAndTax: { ...DEFAULT_REALISTIC_COST_CONFIG, taxMode: 'general_comp_38_5' },
  });
  process.stdout.write(
    `  -> [구조적 연속 무리셋 WF OOS] ExpB (대형주+하이브리드): 2024=${fmtPct(wfExpB.stitchedOos2024Pct)}, 2025=${fmtPct(wfExpB.stitchedOos2025Pct)}, 2026=${fmtPct(wfExpB.stitchedOos2026Pct)} | 연속OOS CAGR=${fmtPct(wfExpB.stitchedOosCagrPct)} (38.5%세후=${fmtPct(wfExpBComp38.stitchedOosCagrPct)}, 연초리셋착시참고=${fmtPct(wfExpB.annualResetArtifactCagrPct)}), MDD=${wfExpB.stitchedOosMaxDrawdownPct.toFixed(2)}% (pass40=${wfExpB.passes40PctAll3OosYears})\n`,
  );

  // 2022 거래대금 유니버스 경계(Top 30 / Top 35 / Top 40 / Mean Top 40 / Top 45 #42 셀트리온헬스케어 포함 / All 46 메리츠 합병주 포함) 민감도
  const stock2022PoolBoundarySensitivity = (
    [
      ['Top30_Median', '2022 중앙값 Top 30', s3.top30Stock2022MedianCodes],
      ['Top35_Median', '2022 중앙값 Top 35', s3.top35Stock2022MedianCodes],
      ['Top40_Median', '2022 중앙값 Top 40 (기준 B-5a)', s3.top40Stock2022MedianCodes],
      ['Top40_Mean', '2022 일평균 Mean Top 40', s3.top40Stock2022MeanCodes],
      ['Top45_Median', '2022 중앙값 Top 45 (#42 셀트리온헬스케어 포함)', s3.top45Stock2022MedianCodes],
      ['All46_Frozen', '동결 46종 전체 (#85 메리츠화재·#86 메리츠증권 포함)', s3.allFrozenStock2022Codes],
    ] as const
  ).map(([poolId, poolLabel, poolCodes]) => {
    const res = evalExpBConfig(
      `expB5a_pool_${poolId}`,
      `실험B-5a 유니버스경계 (${poolLabel})`,
      poolCodes,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 4,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        defensiveMode: 'cash_only',
        concentrateAvailableWinners: false,
        requireDomesticIndexBullForStocks: true,
      },
    );
    return {
      poolId,
      poolLabel,
      stockCount: poolCodes.length,
      return2023Pct: res.scorecard.return2023Pct,
      return2024Pct: res.scorecard.continuous2024Pct,
      return2025Pct: res.scorecard.continuous2025Pct,
      return2026Pct: res.scorecard.continuous2026Pct,
      cagr2024To2026Pct: res.scorecard.cagr2024To2026Pct,
      mdd2024To2026Pct: res.scorecard.maxDrawdown2024To2026Pct,
    };
  });

  // 주간(5거래일 offset 0..4) 및 격주(10거래일 offset 0..9) 리밸런싱 요일·위상 민감도 검증
  const phaseExpA1B = evaluateRebalancePhaseSensitivity({
    label: '실험 A-1B (KRX 마스터 1x >=20억 · 주간 5요일 offset 0..4)',
    periodDays: 5,
    dataset: s3,
    eligibleCodes: s3.allMasterEtfCodes,
    buildStrategyAtOffset: (offset) =>
      buildZeroSnoopingMasterEtfMomentumStrategy(
        `phase_expA1b_off${offset}`,
        `ExpA-1B offset=${offset}`,
        s3.allAssetsByCode,
        s3.allMasterEtfCodes,
        {
          baseLookbackDays: 20,
          trendSmaDays: 60,
          topN: 2,
          rebalanceEveryDays: 5,
          rolling60dMinAdvWon: 2_000_000_000,
          tierScope: 'AB',
          allowLeverageAndInverse: false,
          concentrateAvailableWinners: true,
          rebalancePhaseOffset: offset,
        },
      ),
  });

  const phaseExpA2Adv30B = evaluateRebalancePhaseSensitivity({
    label: '실험 A-2 (KRX 마스터 1x/2x Vol35% >=30억 · 주간 5요일 offset 0..4)',
    periodDays: 5,
    dataset: s3,
    eligibleCodes: s3.allMasterEtfCodes,
    costAndTax: { ...DEFAULT_REALISTIC_COST_CONFIG, minEntry60dMedianAdvWon: 3_000_000_000 },
    buildStrategyAtOffset: (offset) =>
      buildZeroSnoopingMasterEtfMomentumStrategy(
        `phase_expA2_30B_off${offset}`,
        `ExpA-2 >=30억 offset=${offset}`,
        s3.allAssetsByCode,
        s3.allMasterEtfCodes,
        {
          baseLookbackDays: 20,
          trendSmaDays: 60,
          topN: 2,
          rebalanceEveryDays: 5,
          rolling60dMinAdvWon: 3_000_000_000,
          tierScope: 'AB',
          allowLeverageAndInverse: true,
          targetAnnualVolPct: 35,
          concentrateAvailableWinners: true,
          rebalancePhaseOffset: offset,
        },
      ),
  });

  const phaseExpB5a = evaluateRebalancePhaseSensitivity({
    label: '실험 B-5a (Clenow 069500>SMA60 · 2022 Top40 비과세 대형주 · 주간 5요일 offset 0..4)',
    periodDays: 5,
    dataset: s3,
    eligibleCodes: s3.top40Stock2022MedianCodes,
    buildStrategyAtOffset: (offset) =>
      buildZeroSnoopingLargeCapStockHybridStrategy(
        `phase_expB5a_off${offset}`,
        `ExpB-5a offset=${offset}`,
        s3.allAssetsByCode,
        s3.top40Stock2022MedianCodes,
        s3.tierAMasterEtfCodes,
        {
          baseLookbackDays: 20,
          trendSmaDays: 60,
          topN: 4,
          rebalanceEveryDays: 5,
          rolling60dMinAdvWon: 2_000_000_000,
          defensiveMode: 'cash_only',
          concentrateAvailableWinners: false,
          requireDomesticIndexBullForStocks: true,
          rebalancePhaseOffset: offset,
        },
      ),
  });

  const phaseExpAB5050 = evaluateRebalancePhaseSensitivity({
    label: '실험 AB-50:50 (50% B-5a 대형주 + 50% A-1B 마스터 ETF · 주간 5요일 offset 0..4)',
    periodDays: 5,
    dataset: s3,
    eligibleCodes: hybrid5050Codes,
    buildStrategyAtOffset: (offset) =>
      buildFixedIsolatedTwoSleeveStrategy({
        id: `phase_expAB_off${offset}`,
        label: `ExpAB-50:50 offset=${offset}`,
        axis: 'expB_stock_hybrid',
        tierScope: 'STOCK_HYBRID',
        allowsLeverageAndInverse: false,
        sleeveA: buildZeroSnoopingLargeCapStockHybridStrategy(
          `phase_ab_stk_${offset}`,
          `B5a off=${offset}`,
          s3.allAssetsByCode,
          s3.top40Stock2022MedianCodes,
          s3.tierAMasterEtfCodes,
          {
            baseLookbackDays: 20,
            trendSmaDays: 60,
            topN: 4,
            rebalanceEveryDays: 5,
            rolling60dMinAdvWon: 2_000_000_000,
            defensiveMode: 'cash_only',
            concentrateAvailableWinners: false,
            requireDomesticIndexBullForStocks: true,
            rebalancePhaseOffset: offset,
          },
        ),
        sleeveB: buildZeroSnoopingMasterEtfMomentumStrategy(
          `phase_ab_etf_${offset}`,
          `A1B off=${offset}`,
          s3.allAssetsByCode,
          s3.allMasterEtfCodes,
          {
            baseLookbackDays: 20,
            trendSmaDays: 60,
            topN: 2,
            rebalanceEveryDays: 5,
            rolling60dMinAdvWon: 2_000_000_000,
            tierScope: 'AB',
            allowLeverageAndInverse: false,
            concentrateAvailableWinners: true,
            rebalancePhaseOffset: offset,
          },
        ),
        weightA: 0.5,
        weightB: 0.5,
      }),
  });

  const phaseWfExpBSelected = evaluateRebalancePhaseSensitivity({
    label: '실험 B WF 선택 전략 (Top40, joint_competition, SMA=60, topN=3, 격주 10일 offset 0..9, clenowIndexGate=false)',
    periodDays: 10,
    dataset: s3,
    eligibleCodes: hybrid5050Codes,
    buildStrategyAtOffset: (offset) =>
      buildZeroSnoopingLargeCapStockHybridStrategy(
        `phase_wfExpB_off${offset}`,
        `WF ExpB Selected offset=${offset}`,
        s3.allAssetsByCode,
        s3.top40Stock2022MedianCodes,
        s3.tierAMasterEtfCodes,
        {
          baseLookbackDays: 20,
          trendSmaDays: 60,
          topN: 3,
          rebalanceEveryDays: 10,
          rolling60dMinAdvWon: 2_000_000_000,
          defensiveMode: 'joint_competition',
          concentrateAvailableWinners: false,
          requireDomesticIndexBullForStocks: false,
          rebalancePhaseOffset: offset,
        },
      ),
  });

  const phaseExpA1BPension = evaluateRebalancePhaseSensitivity({
    label: '실험 A-1B-Pension (연금적격 실물1x 98종 >=20억 · 주간 5요일 offset 0..4)',
    periodDays: 5,
    dataset: s3,
    eligibleCodes: s3.pensionEligibleMasterEtfCodes,
    buildStrategyAtOffset: (offset) =>
      buildZeroSnoopingMasterEtfMomentumStrategy(
        `phase_expA1bPen_off${offset}`,
        `ExpA-1B-Pension offset=${offset}`,
        s3.allAssetsByCode,
        s3.pensionEligibleMasterEtfCodes,
        {
          baseLookbackDays: 20,
          trendSmaDays: 60,
          topN: 2,
          rebalanceEveryDays: 5,
          rolling60dMinAdvWon: 2_000_000_000,
          tierScope: 'AB',
          allowLeverageAndInverse: false,
          concentrateAvailableWinners: true,
          rebalancePhaseOffset: offset,
        },
      ),
  });

  const phaseExpAB5050Pension = evaluateRebalancePhaseSensitivity({
    label: '실험 AB-50:50-Pension (50% B-5a 대형주 + 50% A-1B-Pension 실물1x ETF · 주간 5요일 offset 0..4)',
    periodDays: 5,
    dataset: s3,
    eligibleCodes: hybrid5050PensionCodes,
    buildStrategyAtOffset: (offset) =>
      buildFixedIsolatedTwoSleeveStrategy({
        id: `phase_expABPen_off${offset}`,
        label: `ExpAB-50:50-Pension offset=${offset}`,
        axis: 'expB_stock_hybrid',
        tierScope: 'STOCK_HYBRID',
        allowsLeverageAndInverse: false,
        sleeveA: buildZeroSnoopingLargeCapStockHybridStrategy(
          `phase_abp_stk_${offset}`,
          `B5a off=${offset}`,
          s3.allAssetsByCode,
          s3.top40Stock2022MedianCodes,
          s3.tierAMasterEtfCodes,
          {
            baseLookbackDays: 20,
            trendSmaDays: 60,
            topN: 4,
            rebalanceEveryDays: 5,
            rolling60dMinAdvWon: 2_000_000_000,
            defensiveMode: 'cash_only',
            concentrateAvailableWinners: false,
            requireDomesticIndexBullForStocks: true,
            rebalancePhaseOffset: offset,
          },
        ),
        sleeveB: buildZeroSnoopingMasterEtfMomentumStrategy(
          `phase_abp_etf_${offset}`,
          `A1BPen off=${offset}`,
          s3.allAssetsByCode,
          s3.pensionEligibleMasterEtfCodes,
          {
            baseLookbackDays: 20,
            trendSmaDays: 60,
            topN: 2,
            rebalanceEveryDays: 5,
            rolling60dMinAdvWon: 2_000_000_000,
            tierScope: 'AB',
            allowLeverageAndInverse: false,
            concentrateAvailableWinners: true,
            rebalancePhaseOffset: offset,
          },
        ),
        weightA: 0.5,
        weightB: 0.5,
      }),
  });

  process.stdout.write(
    `  -> [리밸런싱 요일/위상 중앙값] ExpB-5a=${fmtPct(phaseExpB5a.medianCagrPct)} (MDD max=${phaseExpB5a.maxMddPct.toFixed(2)}%) | ExpA-1B-Full=${fmtPct(phaseExpA1B.medianCagrPct)} (MDD max=${phaseExpA1B.maxMddPct.toFixed(2)}%) | ExpA-1B-Pension=${fmtPct(phaseExpA1BPension.medianCagrPct)} (MDD max=${phaseExpA1BPension.maxMddPct.toFixed(2)}%) | ExpAB-50:50-Full=${fmtPct(phaseExpAB5050.medianCagrPct)} (MDD max=${phaseExpAB5050.maxMddPct.toFixed(2)}%) | ExpAB-50:50-Pension=${fmtPct(phaseExpAB5050Pension.medianCagrPct)} (MDD max=${phaseExpAB5050Pension.maxMddPct.toFixed(2)}%)\n`,
  );

  // ===========================================================================
  // 4. ±20% 파라미터 섭동 고원 테스트 & 5대 세제(세전 / ISA 1회 200만 / 일반 15.4% / 종합 26.4% / 종합 38.5%) × 슬리피지 매트릭스
  // ===========================================================================
  process.stdout.write(
    `\n[4/5] ±20% 다차원 섭동 고원 분포 및 5대 세제(종합과세 26.4%·38.5% 포함) × 슬리피지(5/10/15bps) 매트릭스 산출...\n`,
  );

  const mults = [0.8, 0.9, 1.0, 1.1, 1.2] as const;

  // Exp A-1B (1x, 롤링>=20억, 표준 20/60/120) ±20% 섭동 (L 5 × SMA 5 × reb {4,5,6} = 75 이웃)
  const expAPerturbNeighbors: Array<{
    id: string;
    description: string;
    strategy: MultiAssetStrategyDefinition;
  }> = [];
  const expA2PerturbNeighbors: Array<{
    id: string;
    description: string;
    strategy: MultiAssetStrategyDefinition;
  }> = [];
  for (const mL of mults) {
    for (const mSma of mults) {
      for (const reb of [4, 5, 6]) {
        const L = Math.round(20 * mL);
        const sma = Math.round(60 * mSma);
        expAPerturbNeighbors.push({
          id: `pA_L${L}_sma${sma}_reb${reb}`,
          description: `L=${L}, SMA=${sma}, reb=${reb}d`,
          strategy: buildZeroSnoopingMasterEtfMomentumStrategy(
            `pA_${L}_${sma}_${reb}`,
            `ExpA-1B Perturb`,
            s3.allAssetsByCode,
            s3.allMasterEtfCodes,
            {
              baseLookbackDays: L,
              trendSmaDays: sma,
              topN: 2,
              rebalanceEveryDays: reb,
              rolling60dMinAdvWon: 2_000_000_000,
              tierScope: 'AB',
              allowLeverageAndInverse: false,
              concentrateAvailableWinners: true,
            },
          ),
        });
        expA2PerturbNeighbors.push({
          id: `pA2_L${L}_sma${sma}_reb${reb}`,
          description: `L=${L}, SMA=${sma}, reb=${reb}d, Vol35%`,
          strategy: buildZeroSnoopingMasterEtfMomentumStrategy(
            `pA2_${L}_${sma}_${reb}`,
            `ExpA-2 Perturb`,
            s3.allAssetsByCode,
            s3.allMasterEtfCodes,
            {
              baseLookbackDays: L,
              trendSmaDays: sma,
              topN: 2,
              rebalanceEveryDays: reb,
              rolling60dMinAdvWon: 2_000_000_000,
              tierScope: 'AB',
              allowLeverageAndInverse: true,
              targetAnnualVolPct: 35,
              concentrateAvailableWinners: true,
            },
          ),
        });
      }
    }
  }
  const plateauExpA = runPerturbationPlateauTest({
    baseStrategyLabel: '실험 A-1B (KRX 마스터 전수 1x · 롤링>=20억 · 표준 20/60/120)',
    dataset: s3,
    eligibleCodes: s3.allMasterEtfCodes,
    neighborStrategies: expAPerturbNeighbors,
    costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  });
  const plateauExpA2 = runPerturbationPlateauTest({
    baseStrategyLabel: '실험 A-2 (KRX 마스터 전수 1x/2x Vol35% · 롤링>=20억 · 표준 20/60/120)',
    dataset: s3,
    eligibleCodes: s3.allMasterEtfCodes,
    neighborStrategies: expA2PerturbNeighbors,
    costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  });

  // Exp B-1b (2022 Top40 비과세 대형주+현금, Top4) ±20% 섭동 (L 5 × SMA 5 × topN {3,4,5} = 75 이웃)
  const expBPerturbNeighbors: Array<{
    id: string;
    description: string;
    strategy: MultiAssetStrategyDefinition;
  }> = [];
  for (const mL of mults) {
    for (const mSma of mults) {
      for (const topN of [3, 4, 5]) {
        const L = Math.round(20 * mL);
        const sma = Math.round(60 * mSma);
        expBPerturbNeighbors.push({
          id: `pB_L${L}_sma${sma}_top${topN}`,
          description: `L=${L}, SMA=${sma}, topN=${topN}`,
          strategy: buildZeroSnoopingLargeCapStockHybridStrategy(
            `pB_${L}_${sma}_${topN}`,
            `ExpB Clenow Perturb`,
            s3.allAssetsByCode,
            s3.top40Stock2022MedianCodes,
            s3.tierAMasterEtfCodes,
            {
              baseLookbackDays: L,
              trendSmaDays: sma,
              topN,
              rebalanceEveryDays: 5,
              rolling60dMinAdvWon: 2_000_000_000,
              defensiveMode: 'defensive_etf_fallback',
              concentrateAvailableWinners: true,
              requireDomesticIndexBullForStocks: true,
            },
          ),
        });
      }
    }
  }
  const plateauExpB = runPerturbationPlateauTest({
    baseStrategyLabel: '실험 B-5c (Clenow 시장게이트 · 상승장 2022 Top40 대형주 / 하락장 거시방어 ETF)',
    dataset: s3,
    eligibleCodes: hybrid5050Codes,
    neighborStrategies: expBPerturbNeighbors,
    costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  });

  // Exp AB 50:50 하이브리드 ±20% 섭동
  const expABPerturbNeighbors: Array<{
    id: string;
    description: string;
    strategy: MultiAssetStrategyDefinition;
  }> = [];
  for (const mL of mults) {
    for (const mSma of mults) {
      for (const reb of [4, 5, 6]) {
        const L = Math.round(20 * mL);
        const smaEtf = Math.round(60 * mSma);
        const smaStk = Math.round(60 * mSma);
        const sStock = buildZeroSnoopingLargeCapStockHybridStrategy(
          `pAB_stk_${L}_${smaStk}_${reb}`,
          'Stock Sleeve',
          s3.allAssetsByCode,
          s3.top40Stock2022MedianCodes,
          s3.tierAMasterEtfCodes,
          {
            baseLookbackDays: L,
            trendSmaDays: smaStk,
            topN: 4,
            rebalanceEveryDays: reb,
            rolling60dMinAdvWon: 2_000_000_000,
            defensiveMode: 'cash_only',
            concentrateAvailableWinners: false,
            requireDomesticIndexBullForStocks: true,
          },
        );
        const sEtf = buildZeroSnoopingMasterEtfMomentumStrategy(
          `pAB_etf_${L}_${smaEtf}_${reb}`,
          'ETF Sleeve',
          s3.allAssetsByCode,
          s3.allMasterEtfCodes,
          {
            baseLookbackDays: L,
            trendSmaDays: smaEtf,
            topN: 2,
            rebalanceEveryDays: reb,
            rolling60dMinAdvWon: 2_000_000_000,
            tierScope: 'AB',
            allowLeverageAndInverse: false,
            concentrateAvailableWinners: true,
          },
        );
        expABPerturbNeighbors.push({
          id: `pAB_L${L}_sma${smaEtf}_reb${reb}`,
          description: `L=${L}, SMA=${smaEtf}/${smaStk}, reb=${reb}d`,
          strategy: buildFixedIsolatedTwoSleeveStrategy({
            id: `pAB_comb_${L}_${smaEtf}_${reb}`,
            label: 'ExpAB Perturb',
            axis: 'expB_stock_hybrid',
            tierScope: 'STOCK_HYBRID',
            allowsLeverageAndInverse: false,
            sleeveA: sStock,
            sleeveB: sEtf,
            weightA: 0.5,
            weightB: 0.5,
          }),
        });
      }
    }
  }
  const plateauExpAB = runPerturbationPlateauTest({
    baseStrategyLabel: '실험 AB-50:50 (50% 비과세 대형주 + 50% KRX마스터 ETF 고정균등)',
    dataset: s3,
    eligibleCodes: hybrid5050Codes,
    neighborStrategies: expABPerturbNeighbors,
    costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  });

  process.stdout.write(
    `  - [섭동 75격자] ExpA-1B: 흑자율=${plateauExpA.positiveAll3YearsRatioPct.toFixed(1)}%, >=40%비율=${plateauExpA.pass40PctAll3YearsRatioPct.toFixed(1)}%, 최저연도 중앙값=${fmtPct(plateauExpA.distMin3YearPct.median)} (min=${fmtPct(plateauExpA.distMin3YearPct.min)}, max=${fmtPct(plateauExpA.distMin3YearPct.max)}), CAGR 중앙값=${fmtPct(plateauExpA.distCagrPct.median)}\n` +
      `  - [섭동 75격자] ExpB-1b: 흑자율=${plateauExpB.positiveAll3YearsRatioPct.toFixed(1)}%, >=40%비율=${plateauExpB.pass40PctAll3YearsRatioPct.toFixed(1)}%, 최저연도 중앙값=${fmtPct(plateauExpB.distMin3YearPct.median)} (min=${fmtPct(plateauExpB.distMin3YearPct.min)}, max=${fmtPct(plateauExpB.distMin3YearPct.max)}), CAGR 중앙값=${fmtPct(plateauExpB.distCagrPct.median)}\n` +
      `  - [섭동 75격자] ExpAB-50:50: 흑자율=${plateauExpAB.positiveAll3YearsRatioPct.toFixed(1)}%, >=40%비율=${plateauExpAB.pass40PctAll3YearsRatioPct.toFixed(1)}%, 최저연도 중앙값=${fmtPct(plateauExpAB.distMin3YearPct.median)} (min=${fmtPct(plateauExpAB.distMin3YearPct.min)}, max=${fmtPct(plateauExpAB.distMin3YearPct.max)}), CAGR 중앙값=${fmtPct(plateauExpAB.distCagrPct.median)}\n`,
  );

  // 5대 세제 × 3슬리피지 × 1억/5억 용량 매트릭스
  const taxMatrixExpA1B = evaluateFrictionTaxAndCapacityMatrix({
    dataset: s3,
    strategy: expA1Sweep1xConcSlot[1].strat,
    eligibleCodes: s3.allMasterEtfCodes,
    minEntry60dMedianAdvWon: 2_000_000_000,
    enforceAdvCapacityCap: true,
  });
  const taxMatrixExpA2 = evaluateFrictionTaxAndCapacityMatrix({
    dataset: s3,
    strategy: expA2Sweep2x[1].strat,
    eligibleCodes: s3.allMasterEtfCodes,
    minEntry60dMedianAdvWon: 2_000_000_000,
    enforceAdvCapacityCap: true,
  });
  const taxMatrixExpA2Adv30B = evaluateFrictionTaxAndCapacityMatrix({
    dataset: s3,
    strategy: expA2Sweep2x[2].strat,
    eligibleCodes: s3.allMasterEtfCodes,
    minEntry60dMedianAdvWon: 3_000_000_000,
    enforceAdvCapacityCap: true,
  });
  const taxMatrixExpB1b = evaluateFrictionTaxAndCapacityMatrix({
    dataset: s3,
    strategy: expBVariants[9].strat, // expB5a_clenow_regime_top40_cash_sma60_top4 (100% 비과세 Clenow 대형주+현금)
    eligibleCodes: s3.top40Stock2022MedianCodes,
    minEntry60dMedianAdvWon: 2_000_000_000,
    enforceAdvCapacityCap: true,
  });
  const taxMatrixExpB5c = evaluateFrictionTaxAndCapacityMatrix({
    dataset: s3,
    strategy: expBVariants[11].strat, // expB5c_clenow_regime_top40_macro_fallback_sma60_top4
    eligibleCodes: hybrid5050Codes,
    minEntry60dMedianAdvWon: 2_000_000_000,
    enforceAdvCapacityCap: true,
  });
  const taxMatrixExpAB5050 = evaluateFrictionTaxAndCapacityMatrix({
    dataset: s3,
    strategy: hybrid5050Strat,
    eligibleCodes: hybrid5050Codes,
    minEntry60dMedianAdvWon: 2_000_000_000,
    enforceAdvCapacityCap: true,
  });
  const taxMatrixExpA1BPension = evaluateFrictionTaxAndCapacityMatrix({
    dataset: s3,
    strategy: expA1BPensionSweep[1].strat,
    eligibleCodes: s3.pensionEligibleMasterEtfCodes,
    minEntry60dMedianAdvWon: 2_000_000_000,
    enforceAdvCapacityCap: true,
  });
  const taxMatrixExpAB5050Pension = evaluateFrictionTaxAndCapacityMatrix({
    dataset: s3,
    strategy: hybrid5050PensionStrat,
    eligibleCodes: hybrid5050PensionCodes,
    minEntry60dMedianAdvWon: 2_000_000_000,
    enforceAdvCapacityCap: true,
  });

  // ===========================================================================
  // 4-B. 사전 등록 모의 전진 검증(R2) 정합성 실측:
  //      계좌 간 이체 0원(Zero-Transfer: 일반계좌 5,000만 B-5a Top4 + 연금저축 5,000만 A-1B-Pension)
  //      vs 무이체 BM-3(일반계좌 5,000만 069500 + 연금저축 5,000만 360750) + 244거래일/122거래일 예측 분포 밴드 [P10, P90]
  // ===========================================================================
  const calcSeriesMaxDrawdownPct = (equities: readonly number[]): number => {
    let peak = equities[0] ?? 0;
    let maxDd = 0;
    for (const eq of equities) {
      if (eq > peak) peak = eq;
      if (peak > 0) {
        const dd = ((peak - eq) / peak) * 100;
        if (dd > maxDd) maxDd = dd;
      }
    }
    return maxDd;
  };

  const calcEmpiricalQuantiles = (vals: readonly number[]) => {
    if (vals.length === 0) {
      return { count: 0, min: 0, p05: 0, p10: 0, p25: 0, median: 0, p75: 0, p90: 0, p95: 0, max: 0, mean: 0 };
    }
    const sorted = [...vals].sort((a, b) => a - b);
    const q = (p: number) => {
      const pos = (sorted.length - 1) * p;
      const lo = Math.floor(pos);
      const hi = Math.ceil(pos);
      return lo === hi ? sorted[lo] : sorted[lo] * (hi - pos) + sorted[hi] * (pos - lo);
    };
    const mean = sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
    return {
      count: sorted.length,
      min: sorted[0],
      p05: q(0.05),
      p10: q(0.10),
      p25: q(0.25),
      median: q(0.50),
      p75: q(0.75),
      p90: q(0.90),
      p95: q(0.95),
      max: sorted[sorted.length - 1],
      mean,
    };
  };

  const evalZeroTransferTwoAccount = (params: {
    slippageBps: 5 | 10;
    phaseOffset: number;
    sleeveBPool: readonly string[];
    evalFrom: string;
    evalTo: string;
  }) => {
    const stratA = buildZeroSnoopingLargeCapStockHybridStrategy(
      `zt_A_s${params.slippageBps}_off${params.phaseOffset}`,
      'Sleeve A (General B-5a Top4)',
      s3.allAssetsByCode,
      s3.top40Stock2022MedianCodes,
      s3.tierAMasterEtfCodes,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 4,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        defensiveMode: 'cash_only',
        concentrateAvailableWinners: false,
        requireDomesticIndexBullForStocks: true,
        rebalancePhaseOffset: params.phaseOffset,
      },
    );
    const stratB = buildZeroSnoopingMasterEtfMomentumStrategy(
      `zt_B_s${params.slippageBps}_off${params.phaseOffset}`,
      'Sleeve B (Pension 1x >=20B)',
      s3.allAssetsByCode,
      params.sleeveBPool,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 2,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        tierScope: 'AB',
        allowLeverageAndInverse: false,
        concentrateAvailableWinners: true,
        rebalancePhaseOffset: params.phaseOffset,
      },
    );

    // 일반계좌 5,000만 원: 소액주주 양도세 0%(매도 증권거래세 20bp 자동 차감, general_comp_38_5 모드에서도 국내 보통주 매매차익 세금 0원)
    const simA = runPortfolioSimulation({
      calendarDates: s3.calendarDates,
      assetsByCode: s3.allAssetsByCode,
      eligibleCodes: s3.top40Stock2022MedianCodes,
      macro: s3.macro,
      strategy: stratA,
      evalFrom: params.evalFrom,
      evalTo: params.evalTo,
      costAndTax: {
        ...DEFAULT_REALISTIC_COST_CONFIG,
        initialCapitalWon: 50_000_000,
        slippageBps: params.slippageBps,
        taxMode: 'general_comp_38_5',
        minEntry60dMedianAdvWon: 2_000_000_000,
      },
      liquidateAtEnd: false,
    });

    // 연금저축펀드 5,000만 원: 운용 중 과세이연(0% 원천징수 = pretax)
    const simB = runPortfolioSimulation({
      calendarDates: s3.calendarDates,
      assetsByCode: s3.allAssetsByCode,
      eligibleCodes: params.sleeveBPool,
      macro: s3.macro,
      strategy: stratB,
      evalFrom: params.evalFrom,
      evalTo: params.evalTo,
      costAndTax: {
        ...DEFAULT_REALISTIC_COST_CONFIG,
        initialCapitalWon: 50_000_000,
        slippageBps: params.slippageBps,
        taxMode: 'pretax',
        minEntry60dMedianAdvWon: 2_000_000_000,
      },
      liquidateAtEnd: false,
    });

    const combinedCurve = simA.equityCurve.map((pt, idx) => ({
      date: pt.date,
      equityA: pt.equityWon,
      equityB: simB.equityCurve[idx]?.equityWon ?? 50_000_000,
      totalEquityWon: pt.equityWon + (simB.equityCurve[idx]?.equityWon ?? 50_000_000),
    }));

    const yearRet = (yr: string): number => {
      const idxFirst = combinedCurve.findIndex((p) => p.date.startsWith(yr));
      if (idxFirst < 0) return 0;
      let idxLast = idxFirst;
      for (let i = idxFirst; i < combinedCurve.length; i++) {
        if (combinedCurve[i].date.startsWith(yr)) idxLast = i;
      }
      const startEq = idxFirst > 0 ? combinedCurve[idxFirst - 1].totalEquityWon : 100_000_000;
      const endEq = combinedCurve[idxLast].totalEquityWon;
      return ((endEq / startEq) - 1) * 100;
    };

    const totalEnd = combinedCurve.at(-1)?.totalEquityWon ?? 100_000_000;
    const yearsCount = Math.max(1 / 252, combinedCurve.length / 245);
    const cagrPct = (Math.pow(totalEnd / 100_000_000, 1 / yearsCount) - 1) * 100;
    const mddCombinedPct = calcSeriesMaxDrawdownPct(combinedCurve.map((c) => c.totalEquityWon));
    const mddAPct = calcSeriesMaxDrawdownPct(combinedCurve.map((c) => c.equityA));
    const mddBPct = calcSeriesMaxDrawdownPct(combinedCurve.map((c) => c.equityB));

    return {
      simA,
      simB,
      combinedCurve,
      r2023Pct: yearRet('2023'),
      r2024Pct: yearRet('2024'),
      r2025Pct: yearRet('2025'),
      r2026Pct: yearRet('2026'),
      cagrPct,
      mddCombinedPct,
      mddAPct,
      mddBPct,
    };
  };

  const evalZeroTransferBm3 = (slippageBps: 5 | 10, evalFrom: string, evalTo: string) => {
    const simBm1 = runPortfolioSimulation({
      calendarDates: s3.calendarDates,
      assetsByCode: s3.allAssetsByCode,
      eligibleCodes: ['069500'],
      macro: s3.macro,
      strategy: buildSingleAssetBuyAndHoldStrategy('069500', 'BM-1 KODEX 200', 'A'),
      evalFrom,
      evalTo,
      costAndTax: {
        ...DEFAULT_REALISTIC_COST_CONFIG,
        initialCapitalWon: 50_000_000,
        slippageBps,
        enforceAdvCapacityCap: false,
        minEntry60dMedianAdvWon: 0,
      },
      liquidateAtEnd: false,
    });
    const simBm2 = runPortfolioSimulation({
      calendarDates: s3.calendarDates,
      assetsByCode: s3.allAssetsByCode,
      eligibleCodes: ['360750'],
      macro: s3.macro,
      strategy: buildSingleAssetBuyAndHoldStrategy('360750', 'BM-2 TIGER S&P500', 'A'),
      evalFrom,
      evalTo,
      costAndTax: {
        ...DEFAULT_REALISTIC_COST_CONFIG,
        initialCapitalWon: 50_000_000,
        slippageBps,
        taxMode: 'pretax', // 연금저축 보유 중 과세이연
        enforceAdvCapacityCap: false,
        minEntry60dMedianAdvWon: 0,
      },
      liquidateAtEnd: false,
    });
    const combinedCurve = simBm1.equityCurve.map((pt, idx) => ({
      date: pt.date,
      equityBm1: pt.equityWon,
      equityBm2: simBm2.equityCurve[idx]?.equityWon ?? 50_000_000,
      totalEquityWon: pt.equityWon + (simBm2.equityCurve[idx]?.equityWon ?? 50_000_000),
    }));
    const yearRet = (yr: string): number => {
      const idxFirst = combinedCurve.findIndex((p) => p.date.startsWith(yr));
      if (idxFirst < 0) return 0;
      let idxLast = idxFirst;
      for (let i = idxFirst; i < combinedCurve.length; i++) {
        if (combinedCurve[i].date.startsWith(yr)) idxLast = i;
      }
      const startEq = idxFirst > 0 ? combinedCurve[idxFirst - 1].totalEquityWon : 100_000_000;
      return ((combinedCurve[idxLast].totalEquityWon / startEq) - 1) * 100;
    };
    const totalEnd = combinedCurve.at(-1)?.totalEquityWon ?? 100_000_000;
    const cagrPct = (Math.pow(totalEnd / 100_000_000, 1 / Math.max(1 / 252, combinedCurve.length / 245)) - 1) * 100;
    const mddCombinedPct = calcSeriesMaxDrawdownPct(combinedCurve.map((c) => c.totalEquityWon));
    return {
      combinedCurve,
      r2023Pct: yearRet('2023'),
      r2024Pct: yearRet('2024'),
      r2025Pct: yearRet('2025'),
      r2026Pct: yearRet('2026'),
      cagrPct,
      mddCombinedPct,
    };
  };

  // 2024-2026 3개년(offset 0..4) 무이체 2계좌 실측 & 2023-2026 4개년 연속(967거래일 × 5위상) 롤링 244일/122일 분포 산출
  const zt3yPhases10bpPension = [0, 1, 2, 3, 4].map((off) =>
    evalZeroTransferTwoAccount({
      slippageBps: 10,
      phaseOffset: off,
      sleeveBPool: s3.pensionEligibleMasterEtfCodes,
      evalFrom: '20240101',
      evalTo: '20261209',
    }),
  );
  const zt3yOff0_5bpPension = evalZeroTransferTwoAccount({
    slippageBps: 5,
    phaseOffset: 0,
    sleeveBPool: s3.pensionEligibleMasterEtfCodes,
    evalFrom: '20240101',
    evalTo: '20261209',
  });
  const zt3yOff0_10bpFull = evalZeroTransferTwoAccount({
    slippageBps: 10,
    phaseOffset: 0,
    sleeveBPool: s3.allMasterEtfCodes,
    evalFrom: '20240101',
    evalTo: '20261209',
  });
  const ztBm3_3y_5bp = evalZeroTransferBm3(5, '20240101', '20261209');
  const ztBm3_3y_10bp = evalZeroTransferBm3(10, '20240101', '20261209');

  const zt4yPhases10bpPension = [0, 1, 2, 3, 4].map((off) =>
    evalZeroTransferTwoAccount({
      slippageBps: 10,
      phaseOffset: off,
      sleeveBPool: s3.pensionEligibleMasterEtfCodes,
      evalFrom: '20230101',
      evalTo: '20261209',
    }),
  );
  const zt4yPhases10bpFull = [0, 1, 2, 3, 4].map((off) =>
    evalZeroTransferTwoAccount({
      slippageBps: 10,
      phaseOffset: off,
      sleeveBPool: s3.allMasterEtfCodes,
      evalFrom: '20230101',
      evalTo: '20261209',
    }),
  );
  const ztBm3_4y_10bp = evalZeroTransferBm3(10, '20230101', '20261209');

  const rolling244AbsRetPct: number[] = [];
  const rolling244ExcessVsBm3Pct: number[] = [];
  const rolling244CombinedMddPct: number[] = [];
  const rolling244SleeveAMddPct: number[] = [];
  const rolling244SleeveBPensionMddPct: number[] = [];
  const rolling244SleeveBFullMddPct: number[] = [];
  const rolling122ExcessVsBm3Pct: number[] = [];
  const rolling122CombinedMddPct: number[] = [];

  for (let off = 0; off < 5; off++) {
    const curvePen = zt4yPhases10bpPension[off].combinedCurve;
    const curveFull = zt4yPhases10bpFull[off].combinedCurve;
    const curveBm = ztBm3_4y_10bp.combinedCurve;
    for (let start = 0; start + 244 < curvePen.length; start++) {
      const end = start + 244;
      const retStrat = ((curvePen[end].totalEquityWon / curvePen[start].totalEquityWon) - 1) * 100;
      const retBm = ((curveBm[end].totalEquityWon / curveBm[start].totalEquityWon) - 1) * 100;
      rolling244AbsRetPct.push(retStrat);
      rolling244ExcessVsBm3Pct.push(retStrat - retBm);

      const slicePen = curvePen.slice(start, end + 1);
      const sliceFull = curveFull.slice(start, end + 1);
      rolling244CombinedMddPct.push(calcSeriesMaxDrawdownPct(slicePen.map((x) => x.totalEquityWon)));
      rolling244SleeveAMddPct.push(calcSeriesMaxDrawdownPct(slicePen.map((x) => x.equityA)));
      rolling244SleeveBPensionMddPct.push(calcSeriesMaxDrawdownPct(slicePen.map((x) => x.equityB)));
      rolling244SleeveBFullMddPct.push(calcSeriesMaxDrawdownPct(sliceFull.map((x) => x.equityB)));
    }
    for (let start = 0; start + 122 < curvePen.length; start++) {
      const end = start + 122;
      const retStrat = ((curvePen[end].totalEquityWon / curvePen[start].totalEquityWon) - 1) * 100;
      const retBm = ((curveBm[end].totalEquityWon / curveBm[start].totalEquityWon) - 1) * 100;
      rolling122ExcessVsBm3Pct.push(retStrat - retBm);
      const slicePen = curvePen.slice(start, end + 1);
      rolling122CombinedMddPct.push(calcSeriesMaxDrawdownPct(slicePen.map((x) => x.totalEquityWon)));
    }
  }

  const forwardPreRegistrationCalibration = {
    pensionUniverseCounts: {
      totalMasterEtfsExcludingCashParking: s3.allMasterEtfCodes.filter(
        (c) => s3.allAssetsByCode.get(c)?.spec.role !== 'cash_parking_1x',
      ).length,
      pensionEligibleSpot1xCount: s3.pensionEligibleMasterEtfCodes.length,
      excludedDerivative1xCount: s3.excludedDerivative1xEtfCodes.length,
      excludedDerivative1xList: s3.excludedDerivative1xEtfCodes.map((code) => ({
        code,
        name: s3.allAssetsByCode.get(code)?.actualName ?? code,
        cluster: s3.allAssetsByCode.get(code)?.spec.duplicateBenchmarkGroup ?? '',
      })),
    },
    zeroTransferTwoAccount2024To2026: {
      ab5050Pension5bpOff0: {
        r2024Pct: zt3yOff0_5bpPension.r2024Pct,
        r2025Pct: zt3yOff0_5bpPension.r2025Pct,
        r2026Pct: zt3yOff0_5bpPension.r2026Pct,
        cagrPct: zt3yOff0_5bpPension.cagrPct,
        mddCombinedPct: zt3yOff0_5bpPension.mddCombinedPct,
        mddSleeveAPct: zt3yOff0_5bpPension.mddAPct,
        mddSleeveBPct: zt3yOff0_5bpPension.mddBPct,
      },
      ab5050Pension10bpOff0: {
        r2023PrePct: zt4yPhases10bpPension[0].r2023Pct,
        r2024Pct: zt3yPhases10bpPension[0].r2024Pct,
        r2025Pct: zt3yPhases10bpPension[0].r2025Pct,
        r2026Pct: zt3yPhases10bpPension[0].r2026Pct,
        cagrPct: zt3yPhases10bpPension[0].cagrPct,
        mddCombinedPct: zt3yPhases10bpPension[0].mddCombinedPct,
        mddSleeveAPct: zt3yPhases10bpPension[0].mddAPct,
        mddSleeveBPct: zt3yPhases10bpPension[0].mddBPct,
      },
      ab5050Pension10bpAll5Phases: {
        cagrQuantiles: calcEmpiricalQuantiles(zt3yPhases10bpPension.map((x) => x.cagrPct)),
        mddCombinedQuantiles: calcEmpiricalQuantiles(zt3yPhases10bpPension.map((x) => x.mddCombinedPct)),
        mddSleeveAQuantiles: calcEmpiricalQuantiles(zt3yPhases10bpPension.map((x) => x.mddAPct)),
        mddSleeveBPensionQuantiles: calcEmpiricalQuantiles(zt3yPhases10bpPension.map((x) => x.mddBPct)),
        mdd4Year2023To2026CombinedMaxPct: Math.max(...zt4yPhases10bpPension.map((x) => x.mddCombinedPct)),
        mdd4Year2023To2026SleeveAMaxPct: Math.max(...zt4yPhases10bpPension.map((x) => x.mddAPct)),
        mdd4Year2023To2026SleeveBPensionMaxPct: Math.max(...zt4yPhases10bpPension.map((x) => x.mddBPct)),
        mdd4Year2023To2026SleeveBFullMaxPct: Math.max(...zt4yPhases10bpFull.map((x) => x.mddBPct)),
      },
      ab5050Full10bpOff0: {
        r2023PrePct: zt4yPhases10bpFull[0].r2023Pct,
        r2024Pct: zt3yOff0_10bpFull.r2024Pct,
        r2025Pct: zt3yOff0_10bpFull.r2025Pct,
        r2026Pct: zt3yOff0_10bpFull.r2026Pct,
        cagrPct: zt3yOff0_10bpFull.cagrPct,
        mddCombinedPct: zt3yOff0_10bpFull.mddCombinedPct,
        mddSleeveBPct: zt3yOff0_10bpFull.mddBPct,
      },
      bm3NoTransfer5bp: {
        r2024Pct: ztBm3_3y_5bp.r2024Pct,
        r2025Pct: ztBm3_3y_5bp.r2025Pct,
        r2026Pct: ztBm3_3y_5bp.r2026Pct,
        cagrPct: ztBm3_3y_5bp.cagrPct,
        mddCombinedPct: ztBm3_3y_5bp.mddCombinedPct,
      },
      bm3NoTransfer10bp: {
        r2023PrePct: ztBm3_4y_10bp.r2023Pct,
        r2024Pct: ztBm3_3y_10bp.r2024Pct,
        r2025Pct: ztBm3_3y_10bp.r2025Pct,
        r2026Pct: ztBm3_3y_10bp.r2026Pct,
        cagrPct: ztBm3_3y_10bp.cagrPct,
        mddCombinedPct: ztBm3_3y_10bp.mddCombinedPct,
      },
    },
    rolling244DayPredictionBands10bp5Phases2023To2026: {
      absReturn244dPct: calcEmpiricalQuantiles(rolling244AbsRetPct),
      excessReturnVsBm3_244dPctP: calcEmpiricalQuantiles(rolling244ExcessVsBm3Pct),
      positiveExcessVsBm3RatioPct:
        (rolling244ExcessVsBm3Pct.filter((v) => v > 0).length / Math.max(1, rolling244ExcessVsBm3Pct.length)) * 100,
      combinedMdd244dPct: calcEmpiricalQuantiles(rolling244CombinedMddPct),
      sleeveAMdd244dPct: calcEmpiricalQuantiles(rolling244SleeveAMddPct),
      sleeveBPensionMdd244dPct: calcEmpiricalQuantiles(rolling244SleeveBPensionMddPct),
      sleeveBFullMdd244dPct: calcEmpiricalQuantiles(rolling244SleeveBFullMddPct),
    },
    rolling122DayInterimBands10bp5Phases2023To2026: {
      excessReturnVsBm3_122dPctP: calcEmpiricalQuantiles(rolling122ExcessVsBm3Pct),
      combinedMdd122dPct: calcEmpiricalQuantiles(rolling122CombinedMddPct),
    },
  };

  process.stdout.write(
    `  -> [무이체 2계좌 10bp 실측 2024-2026] AB-50:50-Pension: 24=${fmtPct(zt3yPhases10bpPension[0].r2024Pct)}, 25=${fmtPct(zt3yPhases10bpPension[0].r2025Pct)}, 26=${fmtPct(zt3yPhases10bpPension[0].r2026Pct)}, CAGR=${fmtPct(zt3yPhases10bpPension[0].cagrPct)} (5위상 중앙값=${fmtPct(forwardPreRegistrationCalibration.zeroTransferTwoAccount2024To2026.ab5050Pension10bpAll5Phases.cagrQuantiles.median)}), MDD=${zt3yPhases10bpPension[0].mddCombinedPct.toFixed(2)}% | 무이체 BM-3(10bp): CAGR=${fmtPct(ztBm3_3y_10bp.cagrPct)}, MDD=${ztBm3_3y_10bp.mddCombinedPct.toFixed(2)}%\n` +
      `  -> [244일 예측 밴드 10bp (표본 ${rolling244ExcessVsBm3Pct.length}경로)] BM-3 대비 초과수익 P10=${fmtPct(forwardPreRegistrationCalibration.rolling244DayPredictionBands10bp5Phases2023To2026.excessReturnVsBm3_244dPctP.p10)}, 중앙값=${fmtPct(forwardPreRegistrationCalibration.rolling244DayPredictionBands10bp5Phases2023To2026.excessReturnVsBm3_244dPctP.median)}, P90=${fmtPct(forwardPreRegistrationCalibration.rolling244DayPredictionBands10bp5Phases2023To2026.excessReturnVsBm3_244dPctP.p90)} (양수비율=${forwardPreRegistrationCalibration.rolling244DayPredictionBands10bp5Phases2023To2026.positiveExcessVsBm3RatioPct.toFixed(1)}%)\n`,
  );

  // 2022 상위 40개 국내 대형주 및 신규 편입 KRX 마스터 ETF 연도별 단순보유(B&H) 수익률 표 생성
  process.stdout.write(`\n[5/5] 전 종목 B&H 매니페스트 및 results-summary.json 동결 저장...\n`);
  const stage3AssetManifestTable = s3.manifest.symbols.map((sym) => {
    const bhStrat = buildSingleAssetBuyAndHoldStrategy(
      sym.code,
      `${sym.actualName} B&H`,
      sym.tier,
    );
    const bhCost: BacktestCostAndTaxConfig = {
      ...DEFAULT_REALISTIC_COST_CONFIG,
      enforceAdvCapacityCap: false,
      minEntry60dMedianAdvWon: 0,
    };
    const safeYearRet = (from: string, to: string): number | null => {
      if (!sym.firstBarDate || sym.firstBarDate > from || !sym.lastBarDate || sym.lastBarDate < from) {
        return null;
      }
      try {
        const sc = evaluateFourYearScorecard({
          dataset: s3,
          strategy: bhStrat,
          eligibleCodes: [sym.code],
          costAndTax: bhCost,
        });
        if (from.startsWith('2023')) return sc.scorecard.return2023Pct;
        if (from.startsWith('2024')) return sc.scorecard.standalone2024Pct;
        if (from.startsWith('2025')) return sc.scorecard.standalone2025Pct;
        return sc.scorecard.standalone2026Pct;
      } catch {
        return null;
      }
    };

    let bh23: number | null = null;
    let bh24: number | null = null;
    let bh25: number | null = null;
    let bh26: number | null = null;
    if (
      sym.firstBarDate &&
      sym.firstBarDate <= '20230102' &&
      sym.lastBarDate === '20261209'
    ) {
      const sc = evaluateFourYearScorecard({
        dataset: s3,
        strategy: bhStrat,
        eligibleCodes: [sym.code],
        costAndTax: bhCost,
      }).scorecard;
      bh23 = sc.return2023Pct;
      bh24 = sc.standalone2024Pct;
      bh25 = sc.standalone2025Pct;
      bh26 = sc.standalone2026Pct;
    } else {
      bh23 = safeYearRet('20230101', '20231231');
    }

    return {
      code: sym.code,
      name: sym.actualName,
      instrumentKind: sym.instrumentKind ?? 'etf',
      tier: sym.tier,
      assetClassLabel: sym.assetClassLabel,
      duplicateBenchmarkGroup: sym.duplicateBenchmarkGroup,
      taxCategory: sym.taxCategory,
      sellTransactionTaxBps: sym.sellTransactionTaxBps ?? 0,
      firstBarDate: sym.firstBarDate,
      lastBarDate: sym.lastBarDate,
      delistedOrMergedBeforeEnd: sym.delistedOrMergedBeforeEnd,
      median2022TradingValueWon: sym.median2022TradingValueWon,
      rank2022StockMedianTv: sym.rank2022StockMedianTv,
      rank2022StockMeanTv: sym.rank2022StockMeanTv,
      median2023TradingValueWon: sym.median2023TradingValueWon,
      bh2023Pct: bh23,
      bh2024Pct: bh24,
      bh2025Pct: bh25,
      bh2026Pct: bh26,
    };
  });

  // 기준선 벤치마크
  const bh069500 = evaluateFourYearScorecard({
    dataset: s3,
    strategy: buildSingleAssetBuyAndHoldStrategy('069500', 'KODEX 200 단순보유', 'A'),
    eligibleCodes: ['069500'],
    costAndTax: { ...DEFAULT_REALISTIC_COST_CONFIG, enforceAdvCapacityCap: false },
  }).scorecard;
  const ewTop40Stocks = evaluateFourYearScorecard({
    dataset: s3,
    strategy: buildEqualWeightMacroBenchmarkStrategy(
      s3.top40Stock2022MedianCodes,
      'bench_ew_2022_top40_stocks',
      '2022 거래대금 Top40 국내 대형주 동일비중 벤치마크(월간 리밸런싱)',
    ),
    eligibleCodes: s3.top40Stock2022MedianCodes,
    costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  }).scorecard;

  const overnightDecomp = ['069500', '122630', '133690', '411060'].flatMap((code) => {
    const ser = s3.allAssetsByCode.get(code);
    return ser ? computeOvernightIntradayDecomposition(ser) : [];
  });

  const summary = {
    schemaVersion: 3,
    generatedFromManifestTimestamp: s3.manifest.generatedAt,
    evaluationPeriod: {
      prePeriod: '20230102..20231228',
      primaryOosPeriod: '20240102..20261209',
      totalCalendarTradingDays: s3.calendarDates.length,
    },
    censusSummaries: {
      etfMasterPre202206TotalProbed: etfCensus.totalPre202206Etfs,
      etfFullBarCachedCount: s3.allMasterEtfCodes.length,
      newlyAddedLiquidEtfsBeyondStage1: etfCensus.rows
        .filter((r) => r.selectedForFullBars && !r.inStage1List)
        .map((r) => ({
          code: r.code,
          name: r.name,
          listedAt: r.listedAt,
          median2023H2Tv100M: Number((r.median2023H2TradingValueWon / 1e8).toFixed(2)),
          median2025H2Tv100M: Number((r.median2025H2TradingValueWon / 1e8).toFixed(2)),
          reason: r.selectionReason,
        })),
      stock2022CandidatesProbed: stockCensus.totalProbedCandidates,
      stock2022Top40MedianList: stockCensus.rows
        .filter((r) => r.rank2022MedianTv !== null && r.rank2022MedianTv <= 45)
        .map((r) => ({
          rank2022Med: r.rank2022MedianTv,
          rank2022Mean: r.rank2022MeanTv,
          code: r.code,
          name: r.name,
          exchange: r.exchangeLabel,
          in2026Master: r.in2026Master,
          median2022Tv100M: Number((r.median2022TradingValueWon / 1e8).toFixed(2)),
          mean2022Tv100M: Number((r.mean2022TradingValueWon / 1e8).toFixed(2)),
          note: r.note,
        })),
      survivorshipAuditSpecialStocks: stockCensus.rows
        .filter((r) => !r.in2026Master || ['091990', '008560', '000060', '066970', '112040', '035720', '196170', '003230'].includes(r.code))
        .map((r) => ({
          code: r.code,
          name: r.name,
          in2026Master: r.in2026Master,
          rank2022Med: r.rank2022MedianTv,
          rank2022Mean: r.rank2022MeanTv,
          median2022Tv100M: Number((r.median2022TradingValueWon / 1e8).toFixed(2)),
          admittedTop40Med: r.rank2022MedianTv !== null && r.rank2022MedianTv <= 40,
          note: r.note,
        })),
    },
    stage1AuditPostMortem: {
      c1Static2023CutoffSweep: stage1C1StaticCutSweep,
      c1MacroGuardZeroEffectProof: {
        macroOn2024_25_26: [
          scC1MacroOn.continuous2024Pct,
          scC1MacroOn.continuous2025Pct,
          scC1MacroOn.continuous2026Pct,
        ],
        macroOff2024_25_26: [
          scC1MacroOff.continuous2024Pct,
          scC1MacroOff.continuous2025Pct,
          scC1MacroOff.continuous2026Pct,
        ],
      },
      c1StructuralWalkForwardOos: stage1C1StructuralWf,
      c1SignalLagAudit: c1LagAudit,
      c1CorrectedTaxAndAdvCapMatrix: c1TaxMatrix,
      c2AuditFixesComparison: {
        c2True2023MddPct: scC2UncappedIsolated.mdd2023Pct,
        uncappedSleeveIsolated: scC2UncappedIsolated,
        hardCapped1Pct20dAdvAnd20B60dGate: scC2HardCapped,
      },
    },
    experimentA_KrxMasterRollingEtfs: {
      sweep1xFixedSlot: expA1Sweep1xFixedSlot.map((r) => ({
        rollingMinAdv100MWon: r.rollingMinAdv100MWon,
        scorecard: r.scorecard,
        signalLag: r.lag,
      })),
      sweep1xConcentratedSlot: expA1Sweep1xConcSlot.map((r) => ({
        rollingMinAdv100MWon: r.rollingMinAdv100MWon,
        scorecard: r.scorecard,
        signalLag: r.lag,
      })),
      sweep1xPensionEligibleSpot98: expA1BPensionSweep.map((r) => ({
        rollingMinAdv100MWon: r.rollingMinAdv100MWon,
        scorecard: r.scorecard,
        signalLag: r.lag,
      })),
      sweep1xDualSmaProtective: expA1Sweep1xDualSma.map((r) => ({
        rollingMinAdv100MWon: r.rollingMinAdv100MWon,
        scorecard: r.scorecard,
        signalLag: r.lag,
      })),
      sweep2xVol35AllMaster: expA2Sweep2x.map((r) => ({
        rollingMinAdv100MWon: r.rollingMinAdv100MWon,
        scorecard: r.scorecard,
        signalLag: r.lag,
      })),
      sweep2xVol35PureMacro: expA3SweepMacro2x.map((r) => ({
        rollingMinAdv100MWon: r.rollingMinAdv100MWon,
        scorecard: r.scorecard,
        signalLag: r.lag,
      })),
      structuralWalkForward1x: wfExpA1x,
      structuralWalkForward1xPensionSpot98: wfExpA1xPension,
      structuralWalkForward2x: wfExpA2x,
      perturbationPlateau1xAdv20B: plateauExpA,
      perturbationPlateau2xAdv20B: plateauExpA2,
      rebalancePhase5Day1xAdv20B: phaseExpA1B,
      rebalancePhase5Day1xPensionAdv20B: phaseExpA1BPension,
      rebalancePhase5Day2xAdv30B: phaseExpA2Adv30B,
      frictionAnd5TaxMatrix1xAdv20B: taxMatrixExpA1B,
      frictionAnd5TaxMatrix1xPensionAdv20B: taxMatrixExpA1BPension,
      frictionAnd5TaxMatrix2xAdv20B: taxMatrixExpA2,
      frictionAnd5TaxMatrix2xAdv30B: taxMatrixExpA2Adv30B,
    },
    experimentB_ZeroTax2022LargeCapStocksAndHybrid: {
      benchmarks: {
        kodex200BuyAndHold: bh069500,
        top40Stocks2022EqualWeightMonthly: ewTop40Stocks,
      },
      stock2022PoolBoundarySensitivity,
      variants: expBVariants.map((v) => ({
        scorecard: v.scorecard,
        signalLag: v.lag,
      })),
      donchian20Top4: expBDonchian20Score,
      fixed5050StockPlusMasterEtfHybrid: {
        scorecard: hybrid5050Score,
        signalLag: hybrid5050Lag,
      },
      fixed5050StockPlusPensionSpot1xHybrid: {
        scorecard: hybrid5050PensionScore,
        signalLag: hybrid5050PensionLag,
      },
      structuralWalkForward72Grid: wfExpB,
      structuralWalkForward96GridComp38_5: wfExpBComp38,
      rebalancePhase5DayExpB5a: phaseExpB5a,
      rebalancePhase5DayExpAB5050: phaseExpAB5050,
      rebalancePhase5DayExpAB5050Pension: phaseExpAB5050Pension,
      rebalancePhase10DayWfExpBSelected: phaseWfExpBSelected,
      perturbationPlateauPureStockTop4: plateauExpB,
      perturbationPlateauHybrid5050: plateauExpAB,
      frictionAnd5TaxMatrixPureStockTop4: taxMatrixExpB1b,
      frictionAnd5TaxMatrixClenowMacroFallback: taxMatrixExpB5c,
      frictionAnd5TaxMatrixHybrid5050: taxMatrixExpAB5050,
      frictionAnd5TaxMatrixHybrid5050Pension: taxMatrixExpAB5050Pension,
    },
    forwardPreRegistrationCalibration,
    overnightVsIntradayDecomposition: overnightDecomp,
    assetManifestTable: stage3AssetManifestTable,
  };

  const outPath = join(cacheDir, 'results-summary.json');
  writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  process.stdout.write(`\n[Stage 3 완료] 전수 결과 JSON 동결 저장: ${outPath}\n`);
}

const isMain =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  runStage3ComprehensiveResearch();
}
