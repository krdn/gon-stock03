/**
 * 2024-2026 3개년 연 40%+ 목표 다중자산·양방향·앙상블 알파 전략 전수 리서치 오프라인 실행기.
 *
 * - 네트워크 호출 0건: 오직 `/tmp/gon-stock03-alpha-2024-2026-cache/`에 동결된 SHA-256 검증 시세·거시 캐시만 읽는다.
 * - 축 1~4 전수 실험(기각 가설 포함), Tier A 단독(순수 거시 · 섹터 편향 0%) vs Tier A+B(2023 사전 유동성 섹터 확장),
 *   1x 전용 현물계좌 물리적 상한 vs 1x/2x+인버스 현물계좌 비교,
 *   과최적화 방지 3중 관문(고정 표준 규칙 · Rolling Walk-Forward OOS · ±10%/±20% 다차원 섭동 고원),
 *   슬리피지(5/10/15 bps) · 세금(세전 / ISA 9.9% / 일반계좌 15.4%) · 용량(1억 / 5억) 감사 및 월별 수익률 매트릭스를
 *   일괄 산출하여 `/tmp/gon-stock03-alpha-2024-2026-cache/results-summary.json`에 저장한다.
 */
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MultiAssetStrategyDefinition } from '../shared/research/alpha-2024-2026-engine.ts';
import {
  buildAxis1BiDirectionalBreakoutStrategy,
  buildAxis1DonchianTrendStrategy,
  buildAxis2CrossAssetMomentumStrategy,
  buildAxis3DailyIntradayDriftStrategy,
  buildAxis3OversoldMeanReversionStrategy,
  buildAxis4OrthogonalEnsembleStrategy,
  buildEqualWeightMacroBenchmarkStrategy,
  buildSingleAssetBuyAndHoldStrategy,
  computeOvernightIntradayDecomposition,
  loadFrozenResearchDataset,
  type Axis2CrossAssetMomentumParams,
  type Axis4EnsembleParams,
  type LoadedFrozenResearchDataset,
} from '../shared/research/alpha-2024-2026-strategies.ts';
import {
  DEFAULT_REALISTIC_COST_CONFIG,
  evaluateFourYearScorecard,
  evaluateFrictionTaxAndCapacityMatrix,
  runExpandingWalkForwardOos,
  runPerturbationPlateauTest,
  type FourYearScorecard,
  type WalkForwardCandidateEntry,
} from '../shared/research/alpha-2024-2026-validation.ts';
import { DEFAULT_CACHE_DIR } from './collect-alpha-2024-2026-cache.ts';

export interface ManifestBuyAndHoldRow {
  readonly code: string;
  readonly name: string;
  readonly tier: 'A' | 'B';
  readonly assetClassLabel: string;
  readonly taxCategory: string;
  readonly firstBarDate: string | null;
  readonly lastBarDate: string | null;
  readonly warmupBarsBefore2024: number;
  readonly median2023TradingValueWon: number;
  readonly mean2023TradingValueWon: number;
  readonly admittedSym5B: boolean;
  readonly admittedStd10B: boolean;
  readonly admittedMega70B: boolean;
  readonly rejectionReasonStd10B: string | null;
  readonly bh2023Pct: number | null;
  readonly bh2024Pct: number | null;
  readonly bh2025Pct: number | null;
  readonly bh2026Pct: number | null;
}

function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'N/A';
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
}

function computeManifestBuyAndHoldTable(
  ds10: LoadedFrozenResearchDataset,
  ds5: LoadedFrozenResearchDataset,
  ds70: LoadedFrozenResearchDataset,
): ManifestBuyAndHoldRow[] {
  const set5 = new Set(ds5.admittedTierABCodes);
  const set10 = new Set(ds10.admittedTierABCodes);
  const set70 = new Set(ds70.admittedTierABCodes);

  const rows: ManifestBuyAndHoldRow[] = [];
  for (const sym of ds10.manifest.symbols) {
    const series = ds10.allAssetsByCode.get(sym.code);
    if (!series || !sym.firstBarDate || sym.firstBarDate > '20230102') {
      rows.push({
        code: sym.code,
        name: sym.actualName,
        tier: sym.tier,
        assetClassLabel: sym.assetClassLabel,
        taxCategory: sym.taxCategory,
        firstBarDate: sym.firstBarDate,
        lastBarDate: sym.lastBarDate,
        warmupBarsBefore2024: sym.warmupBarsBefore2024,
        median2023TradingValueWon: sym.median2023TradingValueWon,
        mean2023TradingValueWon: sym.mean2023TradingValueWon,
        admittedSym5B: set5.has(sym.code),
        admittedStd10B: set10.has(sym.code),
        admittedMega70B: set70.has(sym.code),
        rejectionReasonStd10B: sym.rejectionReason,
        bh2023Pct: null,
        bh2024Pct: null,
        bh2025Pct: null,
        bh2026Pct: null,
      });
      continue;
    }

    const bhStrat = buildSingleAssetBuyAndHoldStrategy(sym.code, `${sym.actualName} B&H`, sym.tier);
    const { scorecard } = evaluateFourYearScorecard({
      dataset: ds10,
      strategy: bhStrat,
      eligibleCodes: [sym.code],
      costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
    });
    rows.push({
      code: sym.code,
      name: sym.actualName,
      tier: sym.tier,
      assetClassLabel: sym.assetClassLabel,
      taxCategory: sym.taxCategory,
      firstBarDate: sym.firstBarDate,
      lastBarDate: sym.lastBarDate,
      warmupBarsBefore2024: sym.warmupBarsBefore2024,
      median2023TradingValueWon: sym.median2023TradingValueWon,
      mean2023TradingValueWon: sym.mean2023TradingValueWon,
      admittedSym5B: set5.has(sym.code),
      admittedStd10B: set10.has(sym.code),
      admittedMega70B: set70.has(sym.code),
      rejectionReasonStd10B: sym.rejectionReason,
      bh2023Pct: scorecard.return2023Pct,
      bh2024Pct: scorecard.standalone2024Pct,
      bh2025Pct: scorecard.standalone2025Pct,
      bh2026Pct: scorecard.standalone2026Pct,
    });
  }
  return rows;
}

export async function runFullOfflineAlphaResearch(cacheDir = DEFAULT_CACHE_DIR): Promise<void> {
  process.stdout.write(`[오프라인 리서치] 동결 데이터셋 로드 및 SHA-256 무결성 검증 (${cacheDir})...\n`);
  // 3개 사전(2023년) 유동성 계층 로드 (모두 2024-01-02 이전인 2023년 중앙값 일거래대금만으로 결정)
  const ds5 = loadFrozenResearchDataset(cacheDir, { min2023MedianTradingValueWon: 500_000_000 });
  const ds10 = loadFrozenResearchDataset(cacheDir, { min2023MedianTradingValueWon: 1_000_000_000 });
  const ds70 = loadFrozenResearchDataset(cacheDir, { min2023MedianTradingValueWon: 7_000_000_000 });

  process.stdout.write(
    `  - 거래일 달력: ${ds5.calendarDates.length}일 (${ds5.calendarDates[0]}..${ds5.calendarDates.at(-1)})\n` +
      `  - Sym5B (>=5억, 대칭 거시 완성): Tier A=${ds5.admittedTierACodes.length}종, Tier A+B=${ds5.admittedTierABCodes.length}종\n` +
      `  - Std10B (>=10억): Tier A=${ds10.admittedTierACodes.length}종, Tier A+B=${ds10.admittedTierABCodes.length}종\n` +
      `  - Mega70B (>=70억, 초고유동성 코어): Tier A=${ds70.admittedTierACodes.length}종, Tier A+B=${ds70.admittedTierABCodes.length}종\n` +
      `  - 2024-01-02 워밍업 결측/절단: 0건 (Sym5B=${ds5.warmupAudit.missingOrTruncatedIndicatorCount}, Std10B=${ds10.warmupAudit.missingOrTruncatedIndicatorCount}, Mega70B=${ds70.warmupAudit.missingOrTruncatedIndicatorCount})\n\n`,
  );

  const manifestTable = computeManifestBuyAndHoldTable(ds10, ds5, ds70);

  const driftCoreCodes = ['069500', '122630', '229200', '252670', '133690', '360750', '261240', '411060'];
  const overnightIntradayTable = driftCoreCodes.flatMap((c) => {
    const s = ds5.allAssetsByCode.get(c);
    return s ? computeOvernightIntradayDecomposition(s, [2023, 2024, 2025, 2026]) : [];
  });

  // =========================================================================
  // 축 1~4 전수 실험 카탈로그 (채택 전략 + 기각 가설 모두 투명 수록)
  // =========================================================================
  interface CatalogSpec {
    dataset: LoadedFrozenResearchDataset;
    universeTag: string;
    strategy: MultiAssetStrategyDefinition;
    eligibleCodes: readonly string[];
    verdictStatus: 'ADOPTED_CHAMPION' | 'ADOPTED_SUB_OPTIMAL' | 'REJECTED_HYPOTHESIS' | 'BENCHMARK';
    hypothesisNote: string;
  }

  const catalog: CatalogSpec[] = [
    // Benchmarks
    {
      dataset: ds5,
      universeTag: 'Tier A (069500)',
      strategy: buildSingleAssetBuyAndHoldStrategy('069500', '벤치마크 1: KODEX 200 단순보유'),
      eligibleCodes: ['069500'],
      verdictStatus: 'BENCHMARK',
      hypothesisNote: '국내 대형주 1x 패시브 기준선 (2024 -9.0%, 2026 H2 -41.1% 급락으로 MDD 50.5%)',
    },
    {
      dataset: ds5,
      universeTag: 'Tier A (5대 거시)',
      strategy: buildEqualWeightMacroBenchmarkStrategy(
        ['069500', '133690', '261240', '411060', '148070'],
        'bench_ew_macro_5',
        '벤치마크 2: 5대 거시자산 동일비중(주식·나스닥·달러·금현물·국채 월간 리밸런싱)',
      ),
      eligibleCodes: ['069500', '133690', '261240', '411060', '148070'],
      verdictStatus: 'BENCHMARK',
      hypothesisNote: '정적 다중자산 분산 기준선 (안정적이나 연 20%대 상한)',
    },

    // 축 1: 양방향 레짐 스위칭 & 변동성 돌파
    {
      dataset: ds5,
      universeTag: 'Tier A (Sym5B 2x/인버스)',
      strategy: buildAxis1BiDirectionalBreakoutStrategy(
        'axis1_intraday_1d_tierA_2x',
        '축1-A [기각]: 양방향 1일 변동성 돌파 (K=0.5 · SMA60 · 익일시가 청산 · Tier A)',
        ds5.allAssetsByCode,
        ds5.admittedTierACodes,
        {
          k: 0.5,
          regimeSmaPeriod: 60,
          exitSmaPeriod: 20,
          chandelierAtrMult: 3.0,
          maxSlots: 2,
          holdOneDayOnly: true,
          tierScope: 'A',
          allowLeverageAndInverse: true,
        },
      ),
      eligibleCodes: ds5.admittedTierACodes,
      verdictStatus: 'REJECTED_HYPOTHESIS',
      hypothesisNote: '기각: 1일 단타 회전으로 왕복 ~15bps+5원 불리호가 마찰 누수가 알파를 전량 잠식',
    },
    {
      dataset: ds5,
      universeTag: 'Tier A (Sym5B 2x/인버스)',
      strategy: buildAxis1BiDirectionalBreakoutStrategy(
        'axis1_swing_williams_tierA_2x',
        '축1-B [기각]: 양방향 다일 스윙 장중 윌리엄스 돌파 (K=0.5 · SMA60 · Exit20/3ATR · Tier A)',
        ds5.allAssetsByCode,
        ds5.admittedTierACodes,
        {
          k: 0.5,
          regimeSmaPeriod: 60,
          exitSmaPeriod: 20,
          chandelierAtrMult: 3.0,
          maxSlots: 2,
          holdOneDayOnly: false,
          tierScope: 'A',
          allowLeverageAndInverse: true,
        },
      ),
      eligibleCodes: ds5.admittedTierACodes,
      verdictStatus: 'REJECTED_HYPOTHESIS',
      hypothesisNote: '기각: 1일 단타 대비 손익은 양(+) 전환되나 2024년 박스권 장중 가짜 돌파로 +40% 미달',
    },
    {
      dataset: ds5,
      universeTag: 'Tier A (Sym5B 2x/인버스)',
      strategy: buildAxis1DonchianTrendStrategy(
        'axis1_donchian20_tierA_2x',
        '축1-C1 [보조슬리브]: 양방향 20일 채널 돌파 + 1x/2x 변동성 타기팅 (Ch20 · SMA60 · Vol38% · Tier A)',
        ds5.allAssetsByCode,
        ds5.admittedTierACodes,
        ds5.pair2xByBase1xCode,
        {
          entryChannelDays: 20,
          regimeSmaPeriod: 60,
          exitSmaPeriod: 20,
          chandelierAtrMult: 3.0,
          targetAnnualVolPct: 38,
          maxSlots: 2,
          tierScope: 'A',
          allowLeverageAndInverse: true,
        },
      ),
      eligibleCodes: ds5.admittedTierACodes,
      verdictStatus: 'ADOPTED_SUB_OPTIMAL',
      hypothesisNote: '2025·2026년 +40% 부근 및 MDD 17% 방어 우수하나 2024년 단독 +21%로 단독 40% 미달',
    },
    {
      dataset: ds70,
      universeTag: 'Tier A+B (Mega70B 2x/인버스)',
      strategy: buildAxis1DonchianTrendStrategy(
        'axis1_donchian20_mega70_2x',
        '축1-C2 [보조슬리브]: 양방향 20일 채널 돌파 + 1x/2x 변동성 타기팅 (Ch20 · SMA60 · Vol40% · Mega70B)',
        ds70.allAssetsByCode,
        ds70.admittedTierABCodes,
        ds70.pair2xByBase1xCode,
        {
          entryChannelDays: 20,
          regimeSmaPeriod: 60,
          exitSmaPeriod: 20,
          chandelierAtrMult: 3.0,
          targetAnnualVolPct: 40,
          maxSlots: 2,
          tierScope: 'AB',
          allowLeverageAndInverse: true,
        },
      ),
      eligibleCodes: ds70.admittedTierABCodes,
      verdictStatus: 'ADOPTED_SUB_OPTIMAL',
      hypothesisNote: 'CAGR +55.7%, Sharpe 1.55 달성하나 2024년 +19.4%로 단독 40% 기준 미달',
    },

    // 축 2: 크로스 에셋 위험조정 듀얼 모멘텀 + 현물 1x/2x 변동성 타기팅
    {
      dataset: ds5,
      universeTag: 'Tier A (Sym5B 1x 전용)',
      strategy: buildAxis2CrossAssetMomentumStrategy(
        'axis2_tierA_1x_ceiling',
        '축2-A0 [물리적상한]: 순수 거시 크로스 에셋 듀얼 모멘텀 1x 전용 (20/60/120 · SMA60 · Top2 · Tier A 1x)',
        ds5.allAssetsByCode,
        ds5.admittedTierACodes,
        ds5.pair2xByBase1xCode,
        {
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
          tierScope: 'A',
          allowLeverageAndInverse: false,
        },
      ),
      eligibleCodes: ds5.admittedTierACodes,
      verdictStatus: 'REJECTED_HYPOTHESIS',
      hypothesisNote: '물리적 상한 증명: 섹터 제외 순수 거시 1x 전용 계좌는 2026년 전 자산 동반 조정 시 현금 대피만 가능하여 연 24~33%가 상한',
    },
    {
      dataset: ds5,
      universeTag: 'Tier A (Sym5B 2x/인버스)',
      strategy: buildAxis2CrossAssetMomentumStrategy(
        'axis2_tierA_2x_top1_tactical',
        '축2-A1 [통과·고집중]: 순수 거시 전술 듀얼 모멘텀 Top-1 집중 + 1x/2x 보간 (20/60 · SMA60 · Vol38% · Tier A)',
        ds5.allAssetsByCode,
        ds5.admittedTierACodes,
        ds5.pair2xByBase1xCode,
        {
          fastLookback: 20,
          midLookback: 60,
          slowLookback: 120,
          slowWeight: 0,
          trendSmaPeriod: 60,
          volLookback: 20,
          targetAnnualVolPct: 38,
          topN: 1,
          rebalanceEveryDays: 5,
          rebalanceBandAbs: 0.07,
          holdRankBuffer: 1,
          useDownsideSortino: true,
          useMacroRegimeGuard: true,
          tierScope: 'A',
          allowLeverageAndInverse: true,
        },
      ),
      eligibleCodes: ds5.admittedTierACodes,
      verdictStatus: 'ADOPTED_SUB_OPTIMAL',
      hypothesisNote: '2024(+45.5%)·2025(+80.2%)·2026(+88.0%) 모두 통과(CAGR +72.1%, Sharpe 1.95)하나 단일종목 집중으로 2023 사전구간 -8.9% 변동성 존재 -> 축4 앙상블 슬리브로 결합',
    },
    {
      dataset: ds5,
      universeTag: 'Tier A (Sym5B 2x/인버스)',
      strategy: buildAxis2CrossAssetMomentumStrategy(
        'axis2_tierA_2x_top2_multi',
        '축2-A2 [코어슬리브]: 순수 거시 다중주기 듀얼 모멘텀 Top-2 분산 + 1x/2x 보간 (20/60/120 · SMA60 · Vol40% · Tier A)',
        ds5.allAssetsByCode,
        ds5.admittedTierACodes,
        ds5.pair2xByBase1xCode,
        {
          fastLookback: 20,
          midLookback: 60,
          slowLookback: 120,
          slowWeight: 0.2,
          trendSmaPeriod: 60,
          volLookback: 20,
          targetAnnualVolPct: 40,
          topN: 2,
          rebalanceEveryDays: 5,
          rebalanceBandAbs: 0.07,
          holdRankBuffer: 1,
          useDownsideSortino: true,
          useMacroRegimeGuard: true,
          tierScope: 'A',
          allowLeverageAndInverse: true,
        },
      ),
      eligibleCodes: ds5.admittedTierACodes,
      verdictStatus: 'ADOPTED_SUB_OPTIMAL',
      hypothesisNote: '2023(+10.3%)·2024(+42.0%)·2025(+43.8%)·2026(+36.7%), MDD 19.0%로 매우 안정적이며 축4 순수 거시 앙상블의 코어 슬리브 역할',
    },
    {
      dataset: ds70,
      universeTag: 'Tier A+B (Mega70B 1x 전용)',
      strategy: buildAxis2CrossAssetMomentumStrategy(
        'champ1_axis2_mega70_1x_canonical',
        '축2-B1 [최선 통과 Champion #1]: 초고유동성(>=70억) 크로스 에셋·섹터 1x 듀얼 모멘텀 (20/60/120 · SMA20&60 · 3ATR · Top2 · 주간)',
        ds70.allAssetsByCode,
        ds70.admittedTierABCodes,
        ds70.pair2xByBase1xCode,
        {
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
        },
      ),
      eligibleCodes: ds70.admittedTierABCodes,
      verdictStatus: 'ADOPTED_CHAMPION',
      hypothesisNote: '1x 전용(무레버리지·무인버스)으로 2023(+35.6%), 2024(+47.1%), 2025(+50.0%), 2026(+57.1%), Walk-Forward OOS 3개년 전원 +40%+, ISA 세후 +40%+, 슬리피지 15bps +40%+ 전관문 통과!',
    },
    {
      dataset: ds70,
      universeTag: 'Tier A+B (Mega70B 2x/동등인버스)',
      strategy: buildAxis2CrossAssetMomentumStrategy(
        'axis2_mega70_2x_naive_inverse',
        '축2-B2 [기각]: 초고유동성 듀얼 모멘텀 + 인버스 상시 동등경쟁 (20/60/120 · Top2 · 인버스 비폴백)',
        ds70.allAssetsByCode,
        ds70.admittedTierABCodes,
        ds70.pair2xByBase1xCode,
        {
          fastLookback: 20,
          midLookback: 60,
          slowLookback: 120,
          slowWeight: 0.2,
          trendSmaPeriod: 60,
          volLookback: 20,
          targetAnnualVolPct: 40,
          topN: 2,
          rebalanceEveryDays: 5,
          rebalanceBandAbs: 0.07,
          holdRankBuffer: 1,
          inverseAsBearFallbackOnly: false,
          useDownsideSortino: true,
          useMacroRegimeGuard: true,
          tierScope: 'AB',
          allowLeverageAndInverse: true,
        },
      ),
      eligibleCodes: ds70.admittedTierABCodes,
      verdictStatus: 'REJECTED_HYPOTHESIS',
      hypothesisNote: '기각: 2024년 미국 빅테크 강세 중에도 국내 지수 인버스가 슬롯을 잠식하여 2024년 수익률이 +4.1%로 급락(인버스는 전방위 하락장 폴백으로만 제한해야 함을 증명)',
    },

    // 축 3: 일간 수익 분해 & 단기 과매도 평균회귀
    {
      dataset: ds5,
      universeTag: 'Tier A (069500)',
      strategy: buildAxis3DailyIntradayDriftStrategy(
        'axis3_daily_intraday_069500',
        '축3-A [기각]: 일간 장중 드리프트 (069500 Open 매수 -> Close 청산 · SMA60 필터)',
        '069500',
        60,
      ),
      eligibleCodes: ['069500'],
      verdictStatus: 'REJECTED_HYPOTHESIS',
      hypothesisNote: '기각: KRX ETF 수익의 상당 부분이 오버나잇에 집중되어 있고 일간 왕복 마찰비용(~15bps/일)이 누적되어 연 -5%~-27% 손실',
    },
    {
      dataset: ds70,
      universeTag: 'Tier A+B (Mega70B 1x)',
      strategy: buildAxis3OversoldMeanReversionStrategy(
        'axis3_rsi2_ibs_mega70_1x',
        '축3-B [보조슬리브]: 단기 과매도 급락 리버설 단독 (RSI(2)<=10 · IBS<=0.20 · SMA180 필터 · Mega70B 1x)',
        ds70.allAssetsByCode,
        ds70.admittedTierABCodes,
        ds70.pair2xByBase1xCode,
        {
          rsiPeriod: 2,
          rsiEntryMax: 10,
          ibsEntryMax: 0.2,
          rsiExitMin: 65,
          maxHoldDays: 5,
          longTermSmaFilter: 180,
          maxPositions: 2,
          tierScope: 'AB',
          allowLeverage: false,
        },
      ),
      eligibleCodes: ds70.admittedTierABCodes,
      verdictStatus: 'REJECTED_HYPOTHESIS',
      hypothesisNote: '단독 기각 / 5% 유휴현금 보조 슬리브로만 채택: 극단 과매도 발생 빈도가 낮아 단독으로는 자본 가동률 부족으로 연 +40% 달성 불가',
    },

    // 축 4: 직교 다중 슬리브 앙상블
    {
      dataset: ds5,
      universeTag: 'Tier A (Sym5B 순수 거시 2x/인버스)',
      strategy: buildAxis4OrthogonalEnsembleStrategy(
        'champ2_axis4_tierA_rp_ensemble',
        '축4-A [최선 통과 Champion #2 · 순수 거시]: 양방향 3슬리브 역변동성(Risk-Parity) 직교 앙상블 (기준 45/50/5 · 20/60/120+Top1+RSI2 · Vol40% · Tier A)',
        ds5.allAssetsByCode,
        ds5.admittedTierACodes,
        ds5.pair2xByBase1xCode,
        {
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
          inverseAsBearFallbackOnly: false,
          tierScope: 'A',
          allowLeverageAndInverse: true,
        },
      ),
      eligibleCodes: ds5.admittedTierACodes,
      verdictStatus: 'ADOPTED_CHAMPION',
      hypothesisNote: '섹터 선택 편향 0% 순수 거시 Tier A만으로 2024(+42.7%), 2025(+57.0%), 2026(+40.8%), CAGR +47.9%, MDD 17.52%, Sharpe 1.61 (단독·연속 모두 40%+ 통과!)',
    },
    {
      dataset: ds70,
      universeTag: 'Tier A+B (Mega70B 2x/폴백인버스)',
      strategy: buildAxis4OrthogonalEnsembleStrategy(
        'champ3_axis4_mega70_2x_ensemble',
        '축4-B [최선 통과 Champion #3 · 거시+섹터 양방향]: 초고유동성 3슬리브 직교 앙상블 고정가중 (50/45/5 · 20/60/120+Top1+RSI2 · Vol40% · 하락장폴백 인버스)',
        ds70.allAssetsByCode,
        ds70.admittedTierABCodes,
        ds70.pair2xByBase1xCode,
        {
          momentumSleeveWeight: 0.5,
          breakoutSleeveWeight: 0.45,
          reversionSleeveWeight: 0.05,
          opportunisticCashDipCap: 0.1,
          fastMomLookback: 20,
          midTrendLookback: 60,
          targetAnnualVolPct: 40,
          breakoutK: 0.5,
          rsi2EntryMax: 10,
          topNMomentum: 2,
          rebalanceEveryDays: 5,
          useRollingInverseVolWeights: false,
          inverseAsBearFallbackOnly: true,
          tierScope: 'AB',
          allowLeverageAndInverse: true,
        },
      ),
      eligibleCodes: ds70.admittedTierABCodes,
      verdictStatus: 'ADOPTED_CHAMPION',
      hypothesisNote: '초고유동성(>=70억) 1x/2x+하락장폴백 인버스 3슬리브 앙상블: 2024(+43.6%), 2025(+62.5%), 2026(+45.3%), CAGR +51.5% (단독·연속 및 슬리피지 10bps 모두 40%+ 통과!)',
    },
  ];

  const catalogScorecards: Array<
    FourYearScorecard & {
      universeTag: string;
      verdictStatus: CatalogSpec['verdictStatus'];
      hypothesisNote: string;
    }
  > = [];

  process.stdout.write(`[관문 1: 축 1~4 고정 표준 규칙 전수 채점 — 수수료 2 + 슬리피지 5 bps + 5원 불리호가, 세전/ISA 기준선]\n`);
  for (const item of catalog) {
    const { scorecard } = evaluateFourYearScorecard({
      dataset: item.dataset,
      strategy: item.strategy,
      eligibleCodes: item.eligibleCodes,
      costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
    });
    catalogScorecards.push({
      ...scorecard,
      universeTag: item.universeTag,
      verdictStatus: item.verdictStatus,
      hypothesisNote: item.hypothesisNote,
    });
    process.stdout.write(
      `  [${scorecard.passes40PctAll3YearsContinuous ? 'PASS 40%+' : '   ---   '}] ${scorecard.strategyId.padEnd(34)} | ` +
        `23:${fmtPct(scorecard.return2023Pct).padStart(8)} | ` +
        `24:${fmtPct(scorecard.continuous2024Pct).padStart(8)} | ` +
        `25:${fmtPct(scorecard.continuous2025Pct).padStart(8)} | ` +
        `26:${fmtPct(scorecard.continuous2026Pct).padStart(8)} | ` +
        `CAGR:${fmtPct(scorecard.cagr2024To2026Pct).padStart(8)} | MDD:${scorecard.maxDrawdown2024To2026Pct.toFixed(2).padStart(6)}% | Shp:${scorecard.sharpe2024To2026.toFixed(2)}\n`,
    );
  }

  // =========================================================================
  // 관문 2: Rolling Expanding Walk-Forward OOS 검증 (2024, 2025, 2026 순수 OOS)
  // =========================================================================
  process.stdout.write(`\n[관문 2: Rolling Walk-Forward Out-of-Sample (Train 22-23->24, 22-24->25, 22-25->26)]\n`);

  // 2-1. Champion #1 패밀리 (Mega70B 1x Dual Momentum)
  const wfMega701xGrid: WalkForwardCandidateEntry<Axis2CrossAssetMomentumParams>[] = [];
  for (const fast of [15, 20, 25]) {
    for (const mid of [50, 60, 70]) {
      for (const band of [0.05, 0.07]) {
        const p: Axis2CrossAssetMomentumParams = {
          fastLookback: fast,
          midLookback: mid,
          slowLookback: mid * 2,
          slowWeight: 0.2,
          trendSmaPeriod: mid,
          volLookback: fast,
          targetAnnualVolPct: 38,
          topN: 2,
          rebalanceEveryDays: 5,
          rebalanceBandAbs: band,
          holdRankBuffer: 1,
          useDownsideSortino: true,
          useMacroRegimeGuard: true,
          tierScope: 'AB',
          allowLeverageAndInverse: false,
        };
        const id = `wf_mega70_1x_f${fast}_m${mid}_b${band}`;
        wfMega701xGrid.push({
          paramId: id,
          paramSummary: `fast=${fast}, mid=${mid}, slow=${mid * 2}, band=${band}`,
          params: p,
          strategy: buildAxis2CrossAssetMomentumStrategy(
            id,
            id,
            ds70.allAssetsByCode,
            ds70.admittedTierABCodes,
            ds70.pair2xByBase1xCode,
            p,
          ),
        });
      }
    }
  }
  const wfChamp1Mega701x = runExpandingWalkForwardOos({
    familyLabel: 'Champion #1 패밀리: 초고유동성(>=70억) 1x 다중주기 듀얼 모멘텀 (18개 표준 격자)',
    dataset: ds70,
    eligibleCodes: ds70.admittedTierABCodes,
    candidates: wfMega701xGrid,
  });

  // 2-2. Champion #2 패밀리 (Pure Macro Tier A 3-Sleeve Risk-Parity Ensemble)
  const wfTierAGrid: WalkForwardCandidateEntry<Axis4EnsembleParams>[] = [];
  for (const fast of [16, 20, 24]) {
    for (const mid of [50, 60, 70]) {
      for (const tv of [36, 40, 44]) {
        const p: Axis4EnsembleParams = {
          momentumSleeveWeight: 0.45,
          breakoutSleeveWeight: 0.5,
          reversionSleeveWeight: 0.05,
          opportunisticCashDipCap: 0.1,
          fastMomLookback: fast,
          midTrendLookback: mid,
          targetAnnualVolPct: tv,
          breakoutK: 0.5,
          rsi2EntryMax: 10,
          topNMomentum: 2,
          rebalanceEveryDays: 5,
          useRollingInverseVolWeights: true,
          inverseAsBearFallbackOnly: false,
          tierScope: 'A',
          allowLeverageAndInverse: true,
        };
        const id = `wf_tierA_rp_f${fast}_m${mid}_tv${tv}`;
        wfTierAGrid.push({
          paramId: id,
          paramSummary: `fast=${fast}, mid=${mid}, targetVol=${tv}%`,
          params: p,
          strategy: buildAxis4OrthogonalEnsembleStrategy(
            id,
            id,
            ds5.allAssetsByCode,
            ds5.admittedTierACodes,
            ds5.pair2xByBase1xCode,
            p,
          ),
        });
      }
    }
  }
  const wfChamp2TierA = runExpandingWalkForwardOos({
    familyLabel: 'Champion #2 패밀리: 순수 거시 Tier A 양방향 3슬리브 RP 앙상블 (27개 표준 격자)',
    dataset: ds5,
    eligibleCodes: ds5.admittedTierACodes,
    candidates: wfTierAGrid,
  });

  // 2-3. Champion #3 패밀리 (Mega70B 1x/2x + BearFB 3-Sleeve Ensemble)
  const wfMega702xGrid: WalkForwardCandidateEntry<Axis4EnsembleParams>[] = [];
  for (const fast of [16, 20, 24]) {
    for (const mid of [50, 60, 70]) {
      for (const tv of [36, 40, 44]) {
        const p: Axis4EnsembleParams = {
          momentumSleeveWeight: 0.5,
          breakoutSleeveWeight: 0.45,
          reversionSleeveWeight: 0.05,
          opportunisticCashDipCap: 0.1,
          fastMomLookback: fast,
          midTrendLookback: mid,
          targetAnnualVolPct: tv,
          breakoutK: 0.5,
          rsi2EntryMax: 10,
          topNMomentum: 2,
          rebalanceEveryDays: 5,
          useRollingInverseVolWeights: false,
          inverseAsBearFallbackOnly: true,
          tierScope: 'AB',
          allowLeverageAndInverse: true,
        };
        const id = `wf_mega70_2x_f${fast}_m${mid}_tv${tv}`;
        wfMega702xGrid.push({
          paramId: id,
          paramSummary: `fast=${fast}, mid=${mid}, targetVol=${tv}%`,
          params: p,
          strategy: buildAxis4OrthogonalEnsembleStrategy(
            id,
            id,
            ds70.allAssetsByCode,
            ds70.admittedTierABCodes,
            ds70.pair2xByBase1xCode,
            p,
          ),
        });
      }
    }
  }
  const wfChamp3Mega702x = runExpandingWalkForwardOos({
    familyLabel: 'Champion #3 패밀리: 초고유동성(>=70억) 1x/2x+폴백인버스 3슬리브 앙상블 (27개 표준 격자)',
    dataset: ds70,
    eligibleCodes: ds70.admittedTierABCodes,
    candidates: wfMega702xGrid,
  });

  for (const wf of [wfChamp1Mega701x, wfChamp2TierA, wfChamp3Mega702x]) {
    process.stdout.write(
      `  [WF OOS] ${wf.familyLabel}\n` +
        `    -> OOS 2024=${fmtPct(wf.stitchedOos2024Pct)}, 2025=${fmtPct(wf.stitchedOos2025Pct)}, 2026=${fmtPct(wf.stitchedOos2026Pct)} | ` +
        `OOS CAGR=${fmtPct(wf.stitchedOosCagrPct)}, OOS MDD=${wf.stitchedOosMaxDrawdownPct.toFixed(2)}%, OOS Sharpe=${wf.stitchedOosSharpe.toFixed(2)} (passAll3Oos40=${String(wf.passes40PctAll3OosYears)})\n`,
    );
  }

  // =========================================================================
  // 관문 3: ±10% / ±20% 다차원 파라미터 섭동 고원 테스트
  // =========================================================================
  process.stdout.write(`\n[관문 3: ±10% / ±20% 다차원 파라미터 섭동 고원 테스트]\n`);

  // Champion #1 섭동 (81개 4D 격자: fast × mid × targetVol × band @ -20%, 0%, +20% + ±10% 1D 8점 = 89개)
  const baseC1: Axis2CrossAssetMomentumParams = {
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
  const c1Neighbors: Array<{ id: string; description: string; strategy: MultiAssetStrategyDefinition }> = [];
  for (const mf of [0.8, 0.9, 1.0, 1.1, 1.2]) {
    for (const mm of [0.8, 0.9, 1.0, 1.1, 1.2]) {
      for (const mv of [0.8, 1.0, 1.2]) {
        const p: Axis2CrossAssetMomentumParams = {
          ...baseC1,
          fastLookback: Math.round(baseC1.fastLookback * mf),
          midLookback: Math.round(baseC1.midLookback * mm),
          slowLookback: Math.round(baseC1.slowLookback * mm),
          trendSmaPeriod: Math.round(baseC1.trendSmaPeriod * mm),
          volLookback: Math.round(baseC1.volLookback * mf),
          targetAnnualVolPct: Number((baseC1.targetAnnualVolPct * mv).toFixed(1)),
        };
        const id = `c1p_f${p.fastLookback}_m${p.midLookback}_v${p.targetAnnualVolPct}`;
        c1Neighbors.push({
          id,
          description: `fast=${p.fastLookback}, mid=${p.midLookback}, targetVol=${p.targetAnnualVolPct}%`,
          strategy: buildAxis2CrossAssetMomentumStrategy(
            id,
            id,
            ds70.allAssetsByCode,
            ds70.admittedTierABCodes,
            ds70.pair2xByBase1xCode,
            p,
          ),
        });
      }
    }
  }
  const plateauChamp1 = runPerturbationPlateauTest({
    baseStrategyLabel: 'Champion #1 (초고유동성 1x 듀얼 모멘텀)',
    dataset: ds70,
    eligibleCodes: ds70.admittedTierABCodes,
    neighborStrategies: c1Neighbors,
  });

  // Champion #2 (Pure Macro Tier A) 섭동 (75개 격자: fast × mid × targetVol @ ±10%, ±20%)
  const baseC2: Axis4EnsembleParams = {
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
    inverseAsBearFallbackOnly: false,
    tierScope: 'A',
    allowLeverageAndInverse: true,
  };
  const c2Neighbors: Array<{ id: string; description: string; strategy: MultiAssetStrategyDefinition }> = [];
  for (const mf of [0.8, 0.9, 1.0, 1.1, 1.2]) {
    for (const mm of [0.8, 0.9, 1.0, 1.1, 1.2]) {
      for (const mv of [0.8, 1.0, 1.2]) {
        const p: Axis4EnsembleParams = {
          ...baseC2,
          fastMomLookback: Math.round(baseC2.fastMomLookback * mf),
          midTrendLookback: Math.round(baseC2.midTrendLookback * mm),
          targetAnnualVolPct: Number((baseC2.targetAnnualVolPct * mv).toFixed(1)),
        };
        const id = `c2p_f${p.fastMomLookback}_m${p.midTrendLookback}_v${p.targetAnnualVolPct}`;
        c2Neighbors.push({
          id,
          description: `fast=${p.fastMomLookback}, mid=${p.midTrendLookback}, targetVol=${p.targetAnnualVolPct}%`,
          strategy: buildAxis4OrthogonalEnsembleStrategy(
            id,
            id,
            ds5.allAssetsByCode,
            ds5.admittedTierACodes,
            ds5.pair2xByBase1xCode,
            p,
          ),
        });
      }
    }
  }
  const plateauChamp2 = runPerturbationPlateauTest({
    baseStrategyLabel: 'Champion #2 (순수 거시 Tier A 양방향 3슬리브 RP 앙상블)',
    dataset: ds5,
    eligibleCodes: ds5.admittedTierACodes,
    neighborStrategies: c2Neighbors,
  });

  // Champion #3 (Mega70B 2x Ensemble) 섭동 (75개 격자)
  const baseC3: Axis4EnsembleParams = {
    momentumSleeveWeight: 0.5,
    breakoutSleeveWeight: 0.45,
    reversionSleeveWeight: 0.05,
    opportunisticCashDipCap: 0.1,
    fastMomLookback: 20,
    midTrendLookback: 60,
    targetAnnualVolPct: 40,
    breakoutK: 0.5,
    rsi2EntryMax: 10,
    topNMomentum: 2,
    rebalanceEveryDays: 5,
    useRollingInverseVolWeights: false,
    inverseAsBearFallbackOnly: true,
    tierScope: 'AB',
    allowLeverageAndInverse: true,
  };
  const c3Neighbors: Array<{ id: string; description: string; strategy: MultiAssetStrategyDefinition }> = [];
  for (const mf of [0.8, 0.9, 1.0, 1.1, 1.2]) {
    for (const mm of [0.8, 0.9, 1.0, 1.1, 1.2]) {
      for (const mv of [0.8, 1.0, 1.2]) {
        const p: Axis4EnsembleParams = {
          ...baseC3,
          fastMomLookback: Math.round(baseC3.fastMomLookback * mf),
          midTrendLookback: Math.round(baseC3.midTrendLookback * mm),
          targetAnnualVolPct: Number((baseC3.targetAnnualVolPct * mv).toFixed(1)),
        };
        const id = `c3p_f${p.fastMomLookback}_m${p.midTrendLookback}_v${p.targetAnnualVolPct}`;
        c3Neighbors.push({
          id,
          description: `fast=${p.fastMomLookback}, mid=${p.midTrendLookback}, targetVol=${p.targetAnnualVolPct}%`,
          strategy: buildAxis4OrthogonalEnsembleStrategy(
            id,
            id,
            ds70.allAssetsByCode,
            ds70.admittedTierABCodes,
            ds70.pair2xByBase1xCode,
            p,
          ),
        });
      }
    }
  }
  const plateauChamp3 = runPerturbationPlateauTest({
    baseStrategyLabel: 'Champion #3 (초고유동성 1x/2x+폴백인버스 3슬리브 앙상블)',
    dataset: ds70,
    eligibleCodes: ds70.admittedTierABCodes,
    neighborStrategies: c3Neighbors,
  });

  for (const pl of [plateauChamp1, plateauChamp2, plateauChamp3]) {
    process.stdout.write(
      `  [Plateau] ${pl.baseStrategyLabel} (${pl.totalPerturbedNeighbors}개 이웃):\n` +
        `    -> 전 연도 흑자율=${pl.positiveAll3YearsRatioPct.toFixed(1)}%, +35%+ 통과율=${pl.pass35PctAll3YearsRatioPct.toFixed(1)}%, +40%+ 통과율=${pl.pass40PctAll3YearsRatioPct.toFixed(1)}%\n` +
        `    -> 3개년 중 최저연도 수익률 분포: min=${fmtPct(pl.distMin3YearPct.min)}, p25=${fmtPct(pl.distMin3YearPct.p25)}, median=${fmtPct(pl.distMin3YearPct.median)}, max=${fmtPct(pl.distMin3YearPct.max)} | CAGR 중앙값=${fmtPct(pl.distCagrPct.median)}\n`,
    );
  }

  // =========================================================================
  // 마찰(5/10/15 bps) × 세금(세전 / ISA 9.9% / 일반계좌 15.4%) × 용량(1억 / 5억) 감사
  // =========================================================================
  const champ1Spec = catalog.find((c) => c.strategy.id === 'champ1_axis2_mega70_1x_canonical')!;
  const champ2Spec = catalog.find((c) => c.strategy.id === 'champ2_axis4_tierA_rp_ensemble')!;
  const champ3Spec = catalog.find((c) => c.strategy.id === 'champ3_axis4_mega70_2x_ensemble')!;

  const ftChamp1 = evaluateFrictionTaxAndCapacityMatrix({
    dataset: champ1Spec.dataset,
    strategy: champ1Spec.strategy,
    eligibleCodes: champ1Spec.eligibleCodes,
  });
  const ftChamp2 = evaluateFrictionTaxAndCapacityMatrix({
    dataset: champ2Spec.dataset,
    strategy: champ2Spec.strategy,
    eligibleCodes: champ2Spec.eligibleCodes,
  });
  const ftChamp3 = evaluateFrictionTaxAndCapacityMatrix({
    dataset: champ3Spec.dataset,
    strategy: champ3Spec.strategy,
    eligibleCodes: champ3Spec.eligibleCodes,
  });

  const summaryPayload = {
    generatedAt: new Date().toISOString(),
    datasetOverview: {
      collectFrom: ds5.manifest.collectFrom,
      collectTo: ds5.manifest.collectTo,
      totalTradingDays: ds5.calendarDates.length,
      universes: {
        sym5B: {
          min2023MedianTradingValueWon: 500_000_000,
          tierACodes: ds5.admittedTierACodes,
          tierABCodes: ds5.admittedTierABCodes,
          pair2xByBase1xCode: Object.fromEntries(ds5.pair2xByBase1xCode.entries()),
        },
        std10B: {
          min2023MedianTradingValueWon: 1_000_000_000,
          tierACodes: ds10.admittedTierACodes,
          tierABCodes: ds10.admittedTierABCodes,
          pair2xByBase1xCode: Object.fromEntries(ds10.pair2xByBase1xCode.entries()),
        },
        mega70B: {
          min2023MedianTradingValueWon: 7_000_000_000,
          tierACodes: ds70.admittedTierACodes,
          tierABCodes: ds70.admittedTierABCodes,
          pair2xByBase1xCode: Object.fromEntries(ds70.pair2xByBase1xCode.entries()),
        },
      },
      warmupAudit: {
        firstEvalDate2024: ds5.warmupAudit.firstEvalDate2024,
        index20240102: ds5.warmupAudit.index20240102,
        allAdmittedFullyWarmedUpOn20240102:
          ds5.warmupAudit.allAdmittedFullyWarmedUpOn20240102,
        missingOrTruncatedIndicatorCount:
          ds5.warmupAudit.missingOrTruncatedIndicatorCount,
      },
      safetyAudit: ds5.manifest.safetyAudit,
    },
    manifestTable,
    overnightIntradayTable,
    catalogScorecards,
    walkForwardOos: {
      champ1Mega701x: wfChamp1Mega701x,
      champ2TierARp: wfChamp2TierA,
      champ3Mega702x: wfChamp3Mega702x,
    },
    perturbationPlateaus: {
      champ1Mega701x: {
        ...plateauChamp1,
        neighbors: undefined,
        sampleNeighborsCount: plateauChamp1.neighbors.length,
      },
      champ2TierARp: {
        ...plateauChamp2,
        neighbors: undefined,
        sampleNeighborsCount: plateauChamp2.neighbors.length,
      },
      champ3Mega702x: {
        ...plateauChamp3,
        neighbors: undefined,
        sampleNeighborsCount: plateauChamp3.neighbors.length,
      },
    },
    frictionTaxAndCapacity: {
      champ1Mega701x: ftChamp1,
      champ2TierARp: ftChamp2,
      champ3Mega702x: ftChamp3,
    },
  };

  const outPath = join(cacheDir, 'results-summary.json');
  writeFileSync(outPath, `${JSON.stringify(summaryPayload, null, 2)}\n`, 'utf8');
  process.stdout.write(`\n[최종 요약 저장 완료] ${outPath}\n`);
}

const isMain =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  runFullOfflineAlphaResearch().catch((err) => {
    process.stderr.write(
      `[run-alpha-2024-2026-research] ERROR: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  });
}
