/**
 * Alpha AB v1 사전 등록형 모의 전진 검증(Slice 2) — 완전 읽기 전용 대시보드 조회 계약 및 뷰 투영 모듈.
 *
 * 안전·경계 불변식:
 * 1. `process`, `fetch`, 기기 시계(`Date`), 전역 객체, 운영 모듈(`server/*`) 접근 0건.
 * 2. 미초기화 디렉터리 조회 시 폴더·파일·SQLite를 단 1바이트도 생성하지 않고 `initialized: false`와 동결 규칙 요약을 반환한다.
 * 3. 초기화 원장 조회 시 정본 JSONL 체인을 완전 읽기 전용(`quarantineTruncatedTail: false`)으로 검증·투영하며,
 *    해시 변조가 감지되어도 HTTP 500 예외 대신 `chainValid: false` 경보 뷰를 안전하게 반환한다.
 */
import { compareAsciiLex } from '../quant/corporate-actions.ts';
import {
  hasForwardPaperLedgerArtifactsReadOnly,
  readForwardPaperLedgerStatSignatureReadOnly,
  reconstructForwardChainState,
  resolveDefaultForwardPaperLedgerDir,
  verifyForwardPaperChain,
  type ForwardChainVerificationReport,
  type ReconstructedForwardChainState,
} from './alpha-forward-paper-ledger.ts';
import {
  FROZEN_2022_TOP40_STOCK_SPECS,
  FROZEN_FULL_1X_110_ETF_SPECS,
  freezeAlphaForwardPaperConfig,
  type ForwardActualPortfolioId,
  type ForwardChainPayloadByType,
  type ForwardChainRecord,
  type ForwardChainRecordType,
  type ForwardFinalVerdictCode,
  type ForwardKillSwitchReason,
  type ForwardKillSwitchThresholds,
  type ForwardPaperErrorCode,
  type ForwardPortfolioLedgerState,
  type ForwardPortfolioSettlementSummary,
  type ForwardRunLifecycleStatus,
  type ForwardSlippageBps,
  type FrozenAlphaForwardPaperConfig,
  type PendingCorporateActionHold,
  type SettlementSealedPayload,
  type UnverifiedCorporateActionSuspect,
} from './alpha-forward-paper-types.ts';

export const ALPHA_FORWARD_PAPER_VIEW_SCHEMA = 'alpha-forward-paper-view/1' as const;

const SYMBOL_NAME_MAP: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const s of FROZEN_2022_TOP40_STOCK_SPECS) {
    map.set(s.code, s.name);
  }
  for (const s of FROZEN_FULL_1X_110_ETF_SPECS) {
    map.set(s.code, s.name);
  }
  if (!map.has('069500')) map.set('069500', 'KODEX 200');
  if (!map.has('360750')) map.set('360750', 'TIGER 미국S&P500');
  return map;
})();

/** 종목 코드로부터 사전 등록 명칭을 조회한다(미등록 시 코드 문자열 그대로 반환). */
export function resolveForwardPaperSymbolName(code: string): string {
  const norm = code.trim().toUpperCase();
  return SYMBOL_NAME_MAP.get(norm) ?? norm;
}

export interface AlphaForwardPaperFrozenRulesSummary {
  readonly versionId: string;
  readonly configFreezeSha256: string;
  readonly totalInitialCapitalWon: number;
  readonly rebalanceEveryTradingDays: number;
  readonly phaseOffset: number;
  readonly rebalanceBandPctPt: number;
  readonly maxDailyAdvPct: number;
  readonly minEntry60dMedianAdvWon: number;
  readonly feeBps: number;
  readonly stockSellTransactionTaxBps: number;
  readonly etfSellTransactionTaxBps: number;
  readonly generalDividendWithholdingPct: number;
  readonly comprehensiveMarginalTaxPct: number;
  readonly sleeveA: {
    readonly portfolioId: 'sleeve_a_b5a_top4_fixed2022';
    readonly title: string;
    readonly accountLabel: string;
    readonly universeLabel: string;
    readonly universeCount: number;
    readonly topN: number;
    readonly initialCapitalWon: number;
  };
  readonly sleeveB: {
    readonly portfolioId: 'sleeve_b_a1b_pension_spot98';
    readonly title: string;
    readonly accountLabel: string;
    readonly universeLabel: string;
    readonly universeCount: number;
    readonly topN: number;
    readonly initialCapitalWon: number;
  };
  readonly evaluationGates: {
    readonly interimTradingDays: number;
    readonly finalTradingDays: number;
    readonly interimP10ExcessPctPt: number;
    readonly interimMaxWorseMddVsBm3PctPt: number;
    readonly finalP10ExcessPctPt: number;
    readonly finalMedianExcessPctPt: number;
    readonly finalP90ExcessPctPt: number;
    readonly maxAnnualSleeveASellTxTaxWon: number;
    readonly predictionBandCaveatNote: string;
  };
  readonly killSwitchThresholds: ForwardKillSwitchThresholds;
  readonly startupProcedure: readonly string[];
}

export type AlphaForwardPaperLatestWitnessStatus =
  | 'external_anchored'
  | 'external_late_reanchored'
  | 'local_only'
  | 'missing'
  | 'pending'
  | 'none';

export type AlphaForwardPaperHoldingStatus = 'NORMAL' | 'HALTED' | 'CORP_ACTION_HOLD';
export type AlphaForwardPaperHoldingStatusLabel =
  | '정상'
  | '거래정지'
  | '기업행위 보류';

export interface AlphaForwardPaperHoldingRow {
  readonly code: string;
  readonly name: string;
  readonly instrumentKind: 'stock' | 'etf';
  readonly qty: number;
  readonly unlistedLockedQty: number;
  readonly sellableQty: number;
  readonly rawMarkPriceWon: number;
  readonly marketValueWon: number;
  readonly totalCostBasisWon: number;
  readonly unrealizedPnlWon: number;
  readonly unrealizedReturnPct: number;
  readonly weightPct: number;
  readonly status: AlphaForwardPaperHoldingStatus;
  readonly statusLabel: AlphaForwardPaperHoldingStatusLabel;
}

export interface AlphaForwardPaperSleeveView {
  readonly portfolioId: 'sleeve_a_b5a_top4_fixed2022' | 'sleeve_b_a1b_pension_spot98';
  readonly label: string;
  readonly accountLabel: string;
  readonly initialCapitalWon: number;
  readonly cashWon: number;
  readonly receivableDivWon: number;
  readonly marketValueWon: number;
  readonly equityWon: number;
  readonly totalReturnPct: number;
  readonly drawdownPct: number;
  readonly maxDrawdownPct: number;
  readonly mddKillLimitPct: number;
  readonly mddHeadroomPctPt: number;
  readonly cashWeightPct: number;
  readonly cumFeeWon: number;
  readonly cumSellTxTaxWon: number;
  readonly cumIncomeTaxWon: number;
  readonly holdings: readonly AlphaForwardPaperHoldingRow[];
}

export type AlphaForwardPaperBandPosition =
  | 'below_p10'
  | 'p10_to_zero'
  | 'zero_to_median'
  | 'median_to_p90'
  | 'above_p90';

export interface AlphaForwardPaperDailySeriesPoint {
  readonly date: string;
  readonly stepIndex: number;
  readonly combinedEquityWon: number;
  readonly combinedReturnPct: number;
  readonly bm3EquityWon: number;
  readonly bm3ReturnPct: number;
  readonly excessReturnPctPt: number;
  readonly sleeveAReturnPct: number;
  readonly sleeveBReturnPct: number;
}

export interface AlphaForwardPaperTierView {
  readonly slippageBps: ForwardSlippageBps;
  readonly isPrimaryJudgmentTier: boolean;
  readonly combined: {
    readonly initialCapitalWon: number;
    readonly cashWon: number;
    readonly receivableDivWon: number;
    readonly marketValueWon: number;
    readonly equityWon: number;
    readonly totalReturnPct: number;
    readonly drawdownPct: number;
    readonly maxDrawdownPct: number;
    readonly mddKillLimitPct: number;
    readonly mddHeadroomPctPt: number;
    readonly cumFeeWon: number;
    readonly cumSellTxTaxWon: number;
    readonly cumIncomeTaxWon: number;
  };
  readonly benchmarks: {
    readonly bm1Kodex200: {
      readonly code: string;
      readonly name: string;
      readonly equityWon: number;
      readonly totalReturnPct: number;
      readonly maxDrawdownPct: number;
      readonly excessReturnPctPt: number;
    };
    readonly bm2TigerSpx: {
      readonly code: string;
      readonly name: string;
      readonly equityWon: number;
      readonly totalReturnPct: number;
      readonly maxDrawdownPct: number;
      readonly excessReturnPctPt: number;
    };
    readonly bm3NoTransfer: {
      readonly label: string;
      readonly equityWon: number;
      readonly totalReturnPct: number;
      readonly maxDrawdownPct: number;
      readonly excessReturnPctPt: number;
    };
  };
  readonly predictionBand: {
    readonly deltaRPctPt: number;
    readonly p10PctPt: number;
    readonly medianPctPt: number;
    readonly p90PctPt: number;
    readonly position: AlphaForwardPaperBandPosition;
    readonly positionLabel: string;
  };
  readonly comparisons: {
    readonly singleGeneral385: {
      readonly equityWon: number;
      readonly totalReturnPct: number;
      readonly maxDrawdownPct: number;
      readonly cumIncomeTaxWon: number;
      readonly taxSavedWon: number;
    };
    readonly irp70Cap: {
      readonly equityWon: number;
      readonly totalReturnPct: number;
      readonly maxDrawdownPct: number;
      readonly capDragVsSleeveBWon: number;
      readonly capDragVsSleeveBPctPt: number;
    };
    readonly shadowBFull110: {
      readonly equityWon: number;
      readonly totalReturnPct: number;
      readonly maxDrawdownPct: number;
    };
  };
  readonly sleeveA: AlphaForwardPaperSleeveView;
  readonly sleeveB: AlphaForwardPaperSleeveView;
  readonly dailySeries: readonly AlphaForwardPaperDailySeriesPoint[];
}

export interface AlphaForwardPaperHoldAlertView extends PendingCorporateActionHold {
  readonly name: string;
}

export interface AlphaForwardPaperSuspectAlertView extends UnverifiedCorporateActionSuspect {
  readonly name: string;
}

export interface AlphaForwardPaperTimelineItem {
  readonly seq: number;
  readonly recordType: ForwardChainRecordType;
  readonly eventLabel: string;
  readonly asOfDate: string;
  readonly recordedAtIso: string;
  readonly stepIndex: number | null;
  readonly summary: string;
  readonly recordSha12: string;
  readonly inputSnapshotSha12: string | null;
}

export interface AlphaForwardPaperUninitializedView {
  readonly schemaVersion: typeof ALPHA_FORWARD_PAPER_VIEW_SCHEMA;
  readonly initialized: false;
  readonly frozenRules: AlphaForwardPaperFrozenRulesSummary;
}

export interface AlphaForwardPaperInitializedView {
  readonly schemaVersion: typeof ALPHA_FORWARD_PAPER_VIEW_SCHEMA;
  readonly initialized: true;
  readonly frozenRules: AlphaForwardPaperFrozenRulesSummary;
  readonly integrity: {
    readonly chainValid: boolean;
    readonly errorCode: ForwardPaperErrorCode | null;
    readonly tamperError: string | null;
    readonly tamperedSeq: number | null;
    readonly corruptTailFiles: readonly string[];
    readonly recordCount: number;
    readonly headSeq: number | null;
    readonly headSha256: string | null;
    readonly orphanWarnings: readonly string[];
  };
  readonly progress: {
    readonly runId: string | null;
    readonly lifecycleStatus: ForwardRunLifecycleStatus | 'corrupt_unreadable';
    readonly lifecycleStatusLabel: string;
    readonly haltReason: string | null;
    readonly startedDate: string | null;
    readonly lastSettledDate: string | null;
    readonly latestSignalDate: string | null;
    readonly nextTargetExecDate: string | null;
    readonly settledTradingDays: number;
    readonly targetTradingDays: number;
    readonly interimTradingDays: number;
    readonly progressPct: number;
    readonly latestStepIndex: number;
    readonly nextRebalanceStepIndex: number;
    readonly tradingDaysUntilNextRebalance: number;
    readonly pendingRebalanceTargetExecDate: string | null;
    readonly missedSealCount: number;
    readonly maxMissedSealCount: number;
    readonly consecutiveWitnessMissing: number;
    readonly latestWitnessStatus: AlphaForwardPaperLatestWitnessStatus;
    readonly latestWitnessStatusLabel: string;
    readonly latestWitnessLateReanchored: boolean;
    readonly latestWitnessReceiptId: string | null;
  };
  readonly tiers: {
    readonly bps10: AlphaForwardPaperTierView;
    readonly bps5: AlphaForwardPaperTierView;
  };
  readonly alerts: {
    readonly pendingCorporateActionHolds: readonly AlphaForwardPaperHoldAlertView[];
    readonly quarantinedUniverseSuspects: readonly AlphaForwardPaperSuspectAlertView[];
    readonly killSwitch: {
      readonly triggered: boolean;
      readonly reason: ForwardKillSwitchReason | null;
      readonly reasonLabel: string | null;
      readonly detail: string | null;
    };
    readonly verdict: ForwardFinalVerdictCode;
    readonly verdictLabel: string;
    readonly interim122dTriggered: boolean;
    readonly overheatedThemeP90Warning: boolean;
  };
  readonly recentTimeline: readonly AlphaForwardPaperTimelineItem[];
}

export type AlphaForwardPaperDashboardResponse =
  | AlphaForwardPaperUninitializedView
  | AlphaForwardPaperInitializedView;

function buildFrozenRulesSummary(
  cfg: FrozenAlphaForwardPaperConfig,
  configFreezeSha256: string,
): AlphaForwardPaperFrozenRulesSummary {
  const effectivePensionPoolCount =
    cfg.pensionEligibleWhitelist !== null
      ? cfg.pensionEligibleWhitelist.length
      : cfg.pensionEligibleSpot98Codes.length;
  return {
    versionId: cfg.versionId,
    configFreezeSha256,
    totalInitialCapitalWon: cfg.sleeveAInitialCapitalWon + cfg.sleeveBInitialCapitalWon,
    rebalanceEveryTradingDays: cfg.rebalanceEveryTradingDays,
    phaseOffset: cfg.phaseOffset,
    rebalanceBandPctPt: Math.round(cfg.rebalanceBandAbs * 10_000) / 100,
    maxDailyAdvPct: cfg.maxDailyOrderPctOf20dMedianAdv,
    minEntry60dMedianAdvWon: cfg.minEntry60dMedianAdvWon,
    feeBps: cfg.feeBps,
    stockSellTransactionTaxBps: cfg.stockSellTransactionTaxBps,
    etfSellTransactionTaxBps: cfg.etfSellTransactionTaxBps,
    generalDividendWithholdingPct: Math.round(cfg.generalDividendWithholdingRate * 1000) / 10,
    comprehensiveMarginalTaxPct: Math.round(cfg.comprehensiveMarginalTaxRate * 1000) / 10,
    sleeveA: {
      portfolioId: 'sleeve_a_b5a_top4_fixed2022',
      title: '슬리브 A 일반계좌 대형주',
      accountLabel: '일반 위탁계좌 (매매차익 비과세 · 매도세 20bp · 배당소득세 15.4%)',
      universeLabel: '2022년 거래대금 상위 40개 보통주 고정 풀',
      universeCount: cfg.stock2022Top40Codes.length,
      topN: cfg.sleeveATopN,
      initialCapitalWon: cfg.sleeveAInitialCapitalWon,
    },
    sleeveB: {
      portfolioId: 'sleeve_b_a1b_pension_spot98',
      title: '슬리브 B 연금저축 상장지수펀드',
      accountLabel: '연금저축펀드 (운용 중 과세이연 0% · 매도 증권거래세 면제)',
      universeLabel:
        cfg.pensionEligibleWhitelist !== null
          ? `사전 검증 연금 적격 실물 1x 상장지수펀드 ${effectivePensionPoolCount}종`
          : `비파생 실물 현물 1x 상장지수펀드 ${effectivePensionPoolCount}종 고정 풀`,
      universeCount: effectivePensionPoolCount,
      topN: cfg.sleeveBTopN,
      initialCapitalWon: cfg.sleeveBInitialCapitalWon,
    },
    evaluationGates: {
      interimTradingDays: cfg.evaluationGates.interimTradingDays,
      finalTradingDays: cfg.evaluationGates.finalTradingDays,
      interimP10ExcessPctPt: cfg.evaluationGates.interimP10ExcessPctPt,
      interimMaxWorseMddVsBm3PctPt: cfg.evaluationGates.interimMaxWorseMddVsBm3PctPt,
      finalP10ExcessPctPt: cfg.evaluationGates.finalP10ExcessPctPt,
      finalMedianExcessPctPt: cfg.evaluationGates.finalMedianExcessPctPt,
      finalP90ExcessPctPt: cfg.evaluationGates.finalP90ExcessPctPt,
      maxAnnualSleeveASellTxTaxWon: cfg.evaluationGates.maxAnnualSleeveASellTxTaxWon,
      predictionBandCaveatNote: cfg.predictionBandCaveatNote,
    },
    killSwitchThresholds: cfg.killSwitchThresholds,
    startupProcedure: Object.freeze([
      '장 마감 뒤 원시 일봉과 수정 일봉 스냅샷을 읽습니다.',
      '기준일에 동결 해시를 봉인하고 두 슬리브에 5,000만 원씩 배정합니다.',
      '매일 장후 전일 주문서를 정산하고 익일 목표 비중을 봉인합니다.',
      '주문 API 호출 없이 244거래일 최종 판정까지 추적합니다.',
    ]),
  };
}

/**
 * M-2: 비정수·음수·거대 정수 입력에도 무한 루프가 절대 발생하지 않는 O(1) 리밸런싱 예정 스텝 계산기.
 */
export function computeNextRebalanceSchedule(
  latestStepIndex: number,
  rebalanceEveryTradingDays: number,
  phaseOffset: number,
): { readonly nextRebalanceStepIndex: number; readonly tradingDaysUntilNextRebalance: number } {
  const rawReb = Number(rebalanceEveryTradingDays);
  const reb = Math.max(
    1,
    Math.min(244, Number.isFinite(rawReb) && Math.trunc(rawReb) > 0 ? Math.trunc(rawReb) : 5),
  );
  const rawPhase = Number(phaseOffset);
  const safePhaseInt = Number.isFinite(rawPhase) ? Math.trunc(rawPhase) : 0;
  const phase = ((safePhaseInt % reb) + reb) % reb;
  const safeLatest = Number.isFinite(latestStepIndex) ? Math.trunc(latestStepIndex) : -1;
  const startCandidate = safeLatest < 0 ? 0 : safeLatest + 1;
  const startMod = ((startCandidate % reb) + reb) % reb;
  const delta = (((phase - startMod) % reb) + reb) % reb;
  const candidate = startCandidate + delta;
  const remaining = safeLatest < 0 ? candidate : candidate - safeLatest;
  return {
    nextRebalanceStepIndex: candidate,
    tradingDaysUntilNextRebalance: remaining,
  };
}

export function formatCorporateActionTypeLabel(eventType: string): string {
  switch (eventType) {
    case 'split':
      return '액면분할';
    case 'reverse_split':
      return '액면병합';
    case 'bonus_issue':
      return '무상증자';
    case 'stock_dividend':
      return '주식배당';
    case 'capital_reduction':
      return '감자';
    case 'cash_dividend':
      return '현금배당';
    case 'etf_distribution':
      return '상장지수펀드 분배금';
    case 'merger_terms':
      return '흡수합병';
    case 'delisting:cleanup_start':
      return '정리매매 개시';
    case 'delisting:cleanup_final':
      return '정리매매 최종 정산';
    case 'delisting:immediate_zero':
      return '즉시 상장폐지';
    case 'delisting':
      return '상장폐지';
    case 'no_corporate_action_verified':
      return '기업행위 없음 확인';
    case 'data_anomaly_cleared':
      return '시세 오탐 해제';
    default:
      return '기업행위 조정';
  }
}

export function formatKillSwitchReasonLabel(
  reason: ForwardKillSwitchReason | null,
): string | null {
  switch (reason) {
    case 'MDD_BREACH':
      return '최대 낙폭 한도 초과';
    case 'LIQUIDITY_EXIT_STALL':
      return '유동성 청산 지연 한도 초과';
    case 'ENGINE_INVARIANT_BUG_OR_TAMPER':
      return '원장 불변식 또는 무결성 위반';
    case 'HASH_TAMPER_DETECTED':
      return '정본 해시 변조 감지';
    case null:
      return null;
  }
}

export function formatFinalVerdictLabel(verdict: ForwardFinalVerdictCode): string {
  switch (verdict) {
    case 'IN_PROGRESS':
      return '전진 검증 진행 중';
    case 'EARLY_REVIEW_REQUIRED_122D':
      return '122거래일 중간 점검 필요';
    case 'MODEL_FALSIFIED':
      return '모형 기각 판정';
    case 'MODEL_CONSISTENT_HOLD':
      return '모형 부합 · 보류 연장';
    case 'ELIGIBLE_FOR_SATELLITE_REVIEW':
      return '소액 위성 심의 상정 적격';
  }
}

export function formatLifecycleStatusLabel(
  status: ForwardRunLifecycleStatus | 'corrupt_unreadable',
): string {
  switch (status) {
    case 'active':
      return '정상 검증 진행 중';
    case 'paused_ops_inspection':
      return '운영 점검 보류';
    case 'paused_witness_outage':
      return '외부 증인 연속 누락 보류';
    case 'halted_kill_switch':
      return '자동 중단 킬스위치 정지';
    case 'completed_244d':
      return '244거래일 검증 완주';
    case 'corrupt_unreadable':
      return '정본 체인 손상 · 복구 필요';
  }
}

function formatHaltReasonKorean(rawReason: string | null): string | null {
  if (!rawReason) return null;
  const replacements: ReadonlyArray<readonly [string, string]> = [
    ['MISSED_SEAL_LIMIT_EXCEEDED:', '봉인 누락 상한 초과 ·'],
    ['MAX_MISSED_SEAL_EXCEEDED:', '봉인 누락 상한 초과 ·'],
    ['CONSECUTIVE_WITNESS_OUTAGE:', '외부 증인 연속 누락 ·'],
    ['MDD_BREACH:', '최대 낙폭 한도 초과 ·'],
    ['LIQUIDITY_EXIT_STALL:', '유동성 청산 지연 한도 초과 ·'],
    ['ENGINE_INVARIANT_BUG_OR_TAMPER:', '원장 무결성 위반 ·'],
    ['HASH_TAMPER_DETECTED:', '정본 해시 변조 감지 ·'],
  ];
  for (const [prefix, koPrefix] of replacements) {
    if (rawReason.startsWith(prefix)) {
      return `${koPrefix} ${rawReason.slice(prefix.length).trim()}`;
    }
  }
  return rawReason;
}

function classifyPredictionBandPosition(
  deltaRPctPt: number,
  p10PctPt: number,
  medianPctPt: number,
  p90PctPt: number,
): {
  readonly position: AlphaForwardPaperBandPosition;
  readonly positionLabel: string;
} {
  if (deltaRPctPt < p10PctPt) {
    return {
      position: 'below_p10',
      positionLabel: '예측 밴드 하단 이탈 (P10 미만)',
    };
  }
  if (deltaRPctPt < 0) {
    return {
      position: 'p10_to_zero',
      positionLabel: '예측 밴드 보류 구간 (P10 - 0%p)',
    };
  }
  if (deltaRPctPt <= medianPctPt) {
    return {
      position: 'zero_to_median',
      positionLabel: '예측 밴드 정상 (0%p - 중앙값)',
    };
  }
  if (deltaRPctPt <= p90PctPt) {
    return {
      position: 'median_to_p90',
      positionLabel: '예측 밴드 우수 (중앙값 - P90)',
    };
  }
  return {
    position: 'above_p90',
    positionLabel: '예측 밴드 상단 초과 (과열 편중 점검)',
  };
}

function buildSleeveView(params: {
  readonly portfolioId: 'sleeve_a_b5a_top4_fixed2022' | 'sleeve_b_a1b_pension_spot98';
  readonly label: string;
  readonly accountLabel: string;
  readonly mddKillLimitPct: number;
  readonly ledger: ForwardPortfolioLedgerState | null;
  readonly summary: ForwardPortfolioSettlementSummary | null;
  readonly initialCapitalFallbackWon: number;
  readonly holdsMap: ReadonlyMap<string, PendingCorporateActionHold>;
}): AlphaForwardPaperSleeveView {
  const initialCapitalWon = params.ledger?.initialCapitalWon ?? params.initialCapitalFallbackWon;
  const cashWon = params.summary?.cashWon ?? params.ledger?.cashWon ?? initialCapitalWon;
  const receivableDivWon =
    params.summary?.receivableDivWon ?? params.ledger?.receivableDivWon ?? 0;
  const marketValueWon =
    params.summary?.marketValueWon ?? params.ledger?.marketValueWon ?? 0;
  const equityWon = params.summary?.equityWon ?? params.ledger?.equityWon ?? initialCapitalWon;
  const totalReturnPct =
    params.summary?.totalReturnPct ??
    (initialCapitalWon > 0 ? (equityWon / initialCapitalWon - 1) * 100 : 0);
  const drawdownPct = params.summary?.drawdownPct ?? params.ledger?.drawdownPct ?? 0;
  const maxDrawdownPct = params.summary?.maxDrawdownPct ?? params.ledger?.maxDrawdownPct ?? 0;
  const cumFeeWon = params.summary?.cumFeeWon ?? params.ledger?.cumFeeWon ?? 0;
  const cumSellTxTaxWon =
    params.summary?.cumSellTxTaxWon ?? params.ledger?.cumSellTxTaxWon ?? 0;
  const cumIncomeTaxWon =
    params.summary?.cumIncomeTaxWon ?? params.ledger?.cumIncomeTaxWon ?? 0;

  const holdings: AlphaForwardPaperHoldingRow[] = [];
  if (params.ledger) {
    for (const [code, pos] of Object.entries(params.ledger.positions)) {
      if (pos.qty <= 0) continue;
      const hold = params.holdsMap.get(code);
      const rawMarkPriceWon = hold ? hold.frozenRawClose : pos.lastTradableRawClose;
      const posMarketValueWon = Math.round(pos.qty * rawMarkPriceWon);
      const sellableQty = Math.max(0, pos.qty - pos.unlistedLockedQty);
      const unrealizedPnlWon = posMarketValueWon - pos.totalCostBasisWon;
      const unrealizedReturnPct =
        pos.totalCostBasisWon > 0
          ? (posMarketValueWon / pos.totalCostBasisWon - 1) * 100
          : 0;
      const weightPct = equityWon > 0 ? (posMarketValueWon / equityWon) * 100 : 0;

      let status: AlphaForwardPaperHoldingStatus = 'NORMAL';
      let statusLabel: AlphaForwardPaperHoldingStatusLabel = '정상';
      if (hold) {
        status = 'CORP_ACTION_HOLD';
        statusLabel = '기업행위 보류';
      } else if (pos.isHaltedToday) {
        status = 'HALTED';
        statusLabel = '거래정지';
      }

      holdings.push({
        code,
        name: resolveForwardPaperSymbolName(code),
        instrumentKind: pos.instrumentKind,
        qty: pos.qty,
        unlistedLockedQty: pos.unlistedLockedQty,
        sellableQty,
        rawMarkPriceWon,
        marketValueWon: posMarketValueWon,
        totalCostBasisWon: pos.totalCostBasisWon,
        unrealizedPnlWon,
        unrealizedReturnPct,
        weightPct,
        status,
        statusLabel,
      });
    }
  }

  holdings.sort(
    (a, b) => b.marketValueWon - a.marketValueWon || compareAsciiLex(a.code, b.code),
  );

  return {
    portfolioId: params.portfolioId,
    label: params.label,
    accountLabel: params.accountLabel,
    initialCapitalWon,
    cashWon,
    receivableDivWon,
    marketValueWon,
    equityWon,
    totalReturnPct,
    drawdownPct,
    maxDrawdownPct,
    mddKillLimitPct: params.mddKillLimitPct,
    mddHeadroomPctPt: params.mddKillLimitPct - maxDrawdownPct,
    cashWeightPct: equityWon > 0 ? ((cashWon + receivableDivWon) / equityWon) * 100 : 100,
    cumFeeWon,
    cumSellTxTaxWon,
    cumIncomeTaxWon,
    holdings,
  };
}

function buildTierDashboardView(params: {
  readonly slippageBps: ForwardSlippageBps;
  readonly cfg: FrozenAlphaForwardPaperConfig;
  readonly state: ReconstructedForwardChainState | null;
  readonly settlementRecords: readonly ForwardChainRecord<'SETTLEMENT_SEALED'>[];
}): AlphaForwardPaperTierView {
  const { slippageBps, cfg, state, settlementRecords } = params;
  const latestSettlement =
    settlementRecords.length > 0
      ? settlementRecords[settlementRecords.length - 1]!.payload
      : null;

  const summaries = latestSettlement
    ? slippageBps === 5
      ? latestSettlement.summaries5bp
      : latestSettlement.summaries10bp
    : [];
  const summaryById = new Map<string, ForwardPortfolioSettlementSummary>(
    summaries.map((s) => [s.portfolioId, s]),
  );

  const ledgerMap: Readonly<Record<ForwardActualPortfolioId, ForwardPortfolioLedgerState>> | null =
    state ? (slippageBps === 5 ? state.portfolios5bp : state.portfolios10bp) : null;
  const holdsMap = state?.pendingCorporateActionHolds ?? new Map();

  const sleeveA = buildSleeveView({
    portfolioId: 'sleeve_a_b5a_top4_fixed2022',
    label: '슬리브 A · 일반계좌 비과세 대형주',
    accountLabel: '일반 위탁계좌 · Top 4',
    mddKillLimitPct: cfg.killSwitchThresholds.sleeveAMaxMdd10bpPct,
    ledger: ledgerMap?.sleeve_a_b5a_top4_fixed2022 ?? null,
    summary: summaryById.get('sleeve_a_b5a_top4_fixed2022') ?? null,
    initialCapitalFallbackWon: cfg.sleeveAInitialCapitalWon,
    holdsMap,
  });

  const sleeveB = buildSleeveView({
    portfolioId: 'sleeve_b_a1b_pension_spot98',
    label: '슬리브 B · 연금저축 실물 1x 상장지수펀드',
    accountLabel: '연금저축펀드 · Top 2',
    mddKillLimitPct: cfg.killSwitchThresholds.sleeveBPensionMaxMdd10bpPct,
    ledger: ledgerMap?.sleeve_b_a1b_pension_spot98 ?? null,
    summary: summaryById.get('sleeve_b_a1b_pension_spot98') ?? null,
    initialCapitalFallbackWon: cfg.sleeveBInitialCapitalWon,
    holdsMap,
  });

  const totalInitWon = cfg.sleeveAInitialCapitalWon + cfg.sleeveBInitialCapitalWon;
  const combSummary = summaryById.get('combined_ab_50_50_pension') ?? null;
  const combEquityWon = combSummary?.equityWon ?? sleeveA.equityWon + sleeveB.equityWon;
  const combTotalReturnPct =
    combSummary?.totalReturnPct ??
    (totalInitWon > 0 ? (combEquityWon / totalInitWon - 1) * 100 : 0);
  const combDrawdownPct = combSummary?.drawdownPct ?? 0;
  const combMaxDrawdownPct = combSummary?.maxDrawdownPct ?? 0;
  const combKillLimit = cfg.killSwitchThresholds.combinedAbMaxMdd10bpPct;

  const extractBenchmark = (
    pid: ForwardActualPortfolioId,
    fallbackInitWon: number,
  ): { equityWon: number; totalReturnPct: number; maxDrawdownPct: number; cumIncomeTaxWon: number } => {
    const sum = summaryById.get(pid);
    const led = ledgerMap?.[pid];
    const eq = sum?.equityWon ?? led?.equityWon ?? fallbackInitWon;
    const ret =
      sum?.totalReturnPct ?? (fallbackInitWon > 0 ? (eq / fallbackInitWon - 1) * 100 : 0);
    const mdd = sum?.maxDrawdownPct ?? led?.maxDrawdownPct ?? 0;
    const incTax = sum?.cumIncomeTaxWon ?? led?.cumIncomeTaxWon ?? 0;
    return { equityWon: eq, totalReturnPct: ret, maxDrawdownPct: mdd, cumIncomeTaxWon: incTax };
  };

  const bm1 = extractBenchmark('bm1_kodex200_bh', cfg.sleeveAInitialCapitalWon);
  const bm2 = extractBenchmark('bm2_tiger_spx_bh', cfg.sleeveBInitialCapitalWon);
  const bm3Sum = summaryById.get('bm3_two_account_no_transfer');
  const bm3EquityWon = bm3Sum?.equityWon ?? bm1.equityWon + bm2.equityWon;
  const bm3TotalReturnPct =
    bm3Sum?.totalReturnPct ??
    (totalInitWon > 0 ? (bm3EquityWon / totalInitWon - 1) * 100 : 0);
  const bm3MaxDrawdownPct = bm3Sum?.maxDrawdownPct ?? 0;

  const deltaRPctPt = combTotalReturnPct - bm3TotalReturnPct;
  const bandInfo = classifyPredictionBandPosition(
    deltaRPctPt,
    cfg.evaluationGates.finalP10ExcessPctPt,
    cfg.evaluationGates.finalMedianExcessPctPt,
    cfg.evaluationGates.finalP90ExcessPctPt,
  );

  const single385 = extractBenchmark('shadow_single_general_38_5', totalInitWon);
  const irp70 = extractBenchmark('shadow_irp_70pct', cfg.sleeveBInitialCapitalWon);
  const shadowBFull = extractBenchmark('shadow_b_a1b_full110', cfg.sleeveBInitialCapitalWon);

  const dailySeries: AlphaForwardPaperDailySeriesPoint[] = [];
  if (state?.startedDate) {
    dailySeries.push({
      date: state.startedDate,
      stepIndex: 0,
      combinedEquityWon: totalInitWon,
      combinedReturnPct: 0,
      bm3EquityWon: totalInitWon,
      bm3ReturnPct: 0,
      excessReturnPctPt: 0,
      sleeveAReturnPct: 0,
      sleeveBReturnPct: 0,
    });
  }
  for (const rec of settlementRecords) {
    const p = rec.payload;
    const arr = slippageBps === 5 ? p.summaries5bp : p.summaries10bp;
    if (arr.length === 0) continue;
    const cRow = arr.find((s) => s.portfolioId === 'combined_ab_50_50_pension');
    const bRow = arr.find((s) => s.portfolioId === 'bm3_two_account_no_transfer');
    const aRow = arr.find((s) => s.portfolioId === 'sleeve_a_b5a_top4_fixed2022');
    const penRow = arr.find((s) => s.portfolioId === 'sleeve_b_a1b_pension_spot98');
    if (!cRow || !bRow) continue;
    dailySeries.push({
      date: p.execDate,
      stepIndex: p.stepIndex,
      combinedEquityWon: cRow.equityWon,
      combinedReturnPct: cRow.totalReturnPct,
      bm3EquityWon: bRow.equityWon,
      bm3ReturnPct: bRow.totalReturnPct,
      excessReturnPctPt: cRow.totalReturnPct - bRow.totalReturnPct,
      sleeveAReturnPct: aRow?.totalReturnPct ?? 0,
      sleeveBReturnPct: penRow?.totalReturnPct ?? 0,
    });
  }

  return {
    slippageBps,
    isPrimaryJudgmentTier: slippageBps === 10,
    combined: {
      initialCapitalWon: totalInitWon,
      cashWon: combSummary?.cashWon ?? sleeveA.cashWon + sleeveB.cashWon,
      receivableDivWon:
        combSummary?.receivableDivWon ?? sleeveA.receivableDivWon + sleeveB.receivableDivWon,
      marketValueWon:
        combSummary?.marketValueWon ?? sleeveA.marketValueWon + sleeveB.marketValueWon,
      equityWon: combEquityWon,
      totalReturnPct: combTotalReturnPct,
      drawdownPct: combDrawdownPct,
      maxDrawdownPct: combMaxDrawdownPct,
      mddKillLimitPct: combKillLimit,
      mddHeadroomPctPt: combKillLimit - combMaxDrawdownPct,
      cumFeeWon: combSummary?.cumFeeWon ?? sleeveA.cumFeeWon + sleeveB.cumFeeWon,
      cumSellTxTaxWon:
        combSummary?.cumSellTxTaxWon ?? sleeveA.cumSellTxTaxWon + sleeveB.cumSellTxTaxWon,
      cumIncomeTaxWon:
        combSummary?.cumIncomeTaxWon ?? sleeveA.cumIncomeTaxWon + sleeveB.cumIncomeTaxWon,
    },
    benchmarks: {
      bm1Kodex200: {
        code: cfg.bm1Code,
        name: resolveForwardPaperSymbolName(cfg.bm1Code),
        equityWon: bm1.equityWon,
        totalReturnPct: bm1.totalReturnPct,
        maxDrawdownPct: bm1.maxDrawdownPct,
        excessReturnPctPt: combTotalReturnPct - bm1.totalReturnPct,
      },
      bm2TigerSpx: {
        code: cfg.bm2Code,
        name: resolveForwardPaperSymbolName(cfg.bm2Code),
        equityWon: bm2.equityWon,
        totalReturnPct: bm2.totalReturnPct,
        maxDrawdownPct: bm2.maxDrawdownPct,
        excessReturnPctPt: combTotalReturnPct - bm2.totalReturnPct,
      },
      bm3NoTransfer: {
        label: '무이체 합산 기준선 (BM-3)',
        equityWon: bm3EquityWon,
        totalReturnPct: bm3TotalReturnPct,
        maxDrawdownPct: bm3MaxDrawdownPct,
        excessReturnPctPt: deltaRPctPt,
      },
    },
    predictionBand: {
      deltaRPctPt,
      p10PctPt: cfg.evaluationGates.finalP10ExcessPctPt,
      medianPctPt: cfg.evaluationGates.finalMedianExcessPctPt,
      p90PctPt: cfg.evaluationGates.finalP90ExcessPctPt,
      position: bandInfo.position,
      positionLabel: bandInfo.positionLabel,
    },
    comparisons: {
      singleGeneral385: {
        equityWon: single385.equityWon,
        totalReturnPct: single385.totalReturnPct,
        maxDrawdownPct: single385.maxDrawdownPct,
        cumIncomeTaxWon: single385.cumIncomeTaxWon,
        taxSavedWon: combEquityWon - single385.equityWon,
      },
      irp70Cap: {
        equityWon: irp70.equityWon,
        totalReturnPct: irp70.totalReturnPct,
        maxDrawdownPct: irp70.maxDrawdownPct,
        capDragVsSleeveBWon: sleeveB.equityWon - irp70.equityWon,
        capDragVsSleeveBPctPt: sleeveB.totalReturnPct - irp70.totalReturnPct,
      },
      shadowBFull110: {
        equityWon: shadowBFull.equityWon,
        totalReturnPct: shadowBFull.totalReturnPct,
        maxDrawdownPct: shadowBFull.maxDrawdownPct,
      },
    },
    sleeveA,
    sleeveB,
    dailySeries,
  };
}

function formatSignedPct(val: number): string {
  const rounded = Math.round(val * 100) / 100;
  const clean = Object.is(rounded, -0) || Math.abs(rounded) === 0 ? 0 : rounded;
  return `${clean > 0 ? '+' : ''}${clean.toFixed(2)}%`;
}

function summarizeTimelineRecord(rec: ForwardChainRecord): AlphaForwardPaperTimelineItem {
  const sha12 = rec.recordSha256.slice(0, 12);
  switch (rec.recordType) {
    case 'RUN_BOOTSTRAPPED': {
      const p = rec.payload as ForwardChainPayloadByType['RUN_BOOTSTRAPPED'];
      return {
        seq: rec.seq,
        recordType: rec.recordType,
        eventLabel: '원장 초기화',
        asOfDate: p.startedDate,
        recordedAtIso: rec.recordedAtIso,
        stepIndex: 0,
        summary: `초기 자본 1억 원(슬리브 A·B 각 5,000만 원) 동결 시작`,
        recordSha12: sha12,
        inputSnapshotSha12: null,
      };
    }
    case 'SETTLEMENT_SEALED': {
      const p = rec.payload as ForwardChainPayloadByType['SETTLEMENT_SEALED'];
      const comb10 = p.summaries10bp.find(
        (s) => s.portfolioId === 'combined_ab_50_50_pension',
      );
      const primaryTradesCount = p.trades.filter(
        (t) =>
          t.slippageBps === 10 &&
          t.qty > 0 &&
          (t.portfolioId === 'sleeve_a_b5a_top4_fixed2022' ||
            t.portfolioId === 'sleeve_b_a1b_pension_spot98'),
      ).length;
      const modeText =
        p.settlementMode === 'missed_seal_hold' ? '누락 무거래 유지' : `체결 ${primaryTradesCount}건`;
      const retText = comb10 ? formatSignedPct(comb10.totalReturnPct) : '0.00%';
      const deltaText = `${formatSignedPct(p.gateSummary.excessReturn10bpVsBm3PctPt)}p`;
      return {
        seq: rec.seq,
        recordType: rec.recordType,
        eventLabel: '일일 정산 봉인',
        asOfDate: p.execDate,
        recordedAtIso: rec.recordedAtIso,
        stepIndex: p.stepIndex,
        summary: `10bp 합산 ${retText} (BM-3 대비 ${deltaText}) · ${modeText}`,
        recordSha12: sha12,
        inputSnapshotSha12: p.inputBarsSnapshotSha256.slice(0, 12),
      };
    }
    case 'INTENT_SEALED': {
      const p = rec.payload as ForwardChainPayloadByType['INTENT_SEALED'];
      const rebText = p.isRebalanceDay ? '정기 리밸런싱 주문서' : '보유 유지 확인서';
      const gateText = p.kospiBullGate ? '시장 게이트 통과' : '시장 게이트 현금 방어';
      return {
        seq: rec.seq,
        recordType: rec.recordType,
        eventLabel: '익일 주문서 봉인',
        asOfDate: p.signalDate,
        recordedAtIso: rec.recordedAtIso,
        stepIndex: p.stepIndex,
        summary: `체결 예정일 ${p.targetExecDate} · ${rebText} · ${gateText}`,
        recordSha12: sha12,
        inputSnapshotSha12: p.inputBarsSnapshotSha256.slice(0, 12),
      };
    }
    case 'MISSED_SEAL_HOLD': {
      const p = rec.payload as ForwardChainPayloadByType['MISSED_SEAL_HOLD'];
      return {
        seq: rec.seq,
        recordType: rec.recordType,
        eventLabel: '누락 무거래 이월',
        asOfDate: p.missedTargetExecDate,
        recordedAtIso: rec.recordedAtIso,
        stepIndex: p.stepIndex,
        summary: `사전 주문서 미봉인으로 무거래 보유 유지 (누적 ${p.missedSealCount}회)`,
        recordSha12: sha12,
        inputSnapshotSha12: null,
      };
    }
    case 'CORP_ACTION_APPLIED': {
      const p = rec.payload as ForwardChainPayloadByType['CORP_ACTION_APPLIED'];
      const symName = resolveForwardPaperSymbolName(p.code);
      const actionLabel = formatCorporateActionTypeLabel(p.eventType);
      const detail = p.clearanceAudit
        ? `${actionLabel} (승인 ${p.clearanceAudit.approvedBy})`
        : `${actionLabel} (${p.ratioNum}:${p.ratioDen})`;
      return {
        seq: rec.seq,
        recordType: rec.recordType,
        eventLabel: '기업행위 반영',
        asOfDate: p.execDate,
        recordedAtIso: rec.recordedAtIso,
        stepIndex: null,
        summary: `${p.code} ${symName} · ${detail}`,
        recordSha12: sha12,
        inputSnapshotSha12: null,
      };
    }
    case 'DIVIDEND_ACCRUED': {
      const p = rec.payload as ForwardChainPayloadByType['DIVIDEND_ACCRUED'];
      return {
        seq: rec.seq,
        recordType: rec.recordType,
        eventLabel: '배당 권리 확정',
        asOfDate: p.exDate,
        recordedAtIso: rec.recordedAtIso,
        stepIndex: null,
        summary: `${p.code} ${resolveForwardPaperSymbolName(p.code)} · 주당 ${p.dpsWon.toLocaleString('ko-KR')}원 (지급 예정 ${p.payDate})`,
        recordSha12: sha12,
        inputSnapshotSha12: null,
      };
    }
    case 'DIVIDEND_PAID': {
      const p = rec.payload as ForwardChainPayloadByType['DIVIDEND_PAID'];
      return {
        seq: rec.seq,
        recordType: rec.recordType,
        eventLabel: '배당 현금 입금',
        asOfDate: p.payExecDate,
        recordedAtIso: rec.recordedAtIso,
        stepIndex: null,
        summary: `${p.code} ${resolveForwardPaperSymbolName(p.code)} · 미수배당금 현금 입금 완료`,
        recordSha12: sha12,
        inputSnapshotSha12: null,
      };
    }
    case 'WITNESS_ANCHORED': {
      const p = rec.payload as ForwardChainPayloadByType['WITNESS_ANCHORED'];
      const isLocalOnly =
        p.witnessKind === 'local_only' || p.witnessReceiptId.startsWith('local-');
      if (isLocalOnly) {
        return {
          seq: rec.seq,
          recordType: rec.recordType,
          eventLabel: '로컬 기록 저장',
          asOfDate: p.signalDate,
          recordedAtIso: rec.recordedAtIso,
          stepIndex: null,
          summary: `주문서(#${p.intentSeq}) 로컬 전용 기록(외부 증인 미연결 · ${p.witnessReceiptId})`,
          recordSha12: sha12,
          inputSnapshotSha12: null,
        };
      }
      if (p.lateReanchored === true) {
        return {
          seq: rec.seq,
          recordType: rec.recordType,
          eventLabel: '외부 증인 지연 고정',
          asOfDate: p.signalDate,
          recordedAtIso: rec.recordedAtIso,
          stepIndex: null,
          summary: `주문서(#${p.intentSeq}) 마감 후 지연 재고정 외부 증인 확인 (${p.witnessReceiptId})`,
          recordSha12: sha12,
          inputSnapshotSha12: null,
        };
      }
      return {
        seq: rec.seq,
        recordType: rec.recordType,
        eventLabel: '외부 증인 게시',
        asOfDate: p.signalDate,
        recordedAtIso: rec.recordedAtIso,
        stepIndex: null,
        summary: `주문서(#${p.intentSeq}) 외부 증인 영수증 확인 (${p.witnessReceiptId})`,
        recordSha12: sha12,
        inputSnapshotSha12: null,
      };
    }
    case 'WITNESS_MISSING': {
      const p = rec.payload as ForwardChainPayloadByType['WITNESS_MISSING'];
      return {
        seq: rec.seq,
        recordType: rec.recordType,
        eventLabel: '외부 증인 누락',
        asOfDate: p.signalDate,
        recordedAtIso: rec.recordedAtIso,
        stepIndex: null,
        summary: `주문서(#${p.intentSeq}) 증인 게시 지연 (연속 ${p.consecutiveWitnessMissing}회)`,
        recordSha12: sha12,
        inputSnapshotSha12: null,
      };
    }
    case 'PAUSED_OPS_INSPECTION': {
      const p = rec.payload as ForwardChainPayloadByType['PAUSED_OPS_INSPECTION'];
      return {
        seq: rec.seq,
        recordType: rec.recordType,
        eventLabel: '운영 점검 보류',
        asOfDate: p.asOfDate,
        recordedAtIso: rec.recordedAtIso,
        stepIndex: null,
        summary: p.detail,
        recordSha12: sha12,
        inputSnapshotSha12: null,
      };
    }
    case 'HALTED_KILL_SWITCH': {
      const p = rec.payload as ForwardChainPayloadByType['HALTED_KILL_SWITCH'];
      const reasonKo = formatKillSwitchReasonLabel(p.reason) ?? '한도 초과 정지';
      return {
        seq: rec.seq,
        recordType: rec.recordType,
        eventLabel: '킬스위치 정지',
        asOfDate: p.asOfDate,
        recordedAtIso: rec.recordedAtIso,
        stepIndex: null,
        summary: `${reasonKo} · ${p.detail}`,
        recordSha12: sha12,
        inputSnapshotSha12: null,
      };
    }
    case 'COMPLETED_244D': {
      const p = rec.payload as ForwardChainPayloadByType['COMPLETED_244D'];
      const verdictKo = formatFinalVerdictLabel(p.gateSummary.verdict);
      return {
        seq: rec.seq,
        recordType: rec.recordType,
        eventLabel: '244일 검증 완주',
        asOfDate: p.completedDate,
        recordedAtIso: rec.recordedAtIso,
        stepIndex: p.gateSummary.latestStepIndex,
        summary: `최종 판정 ${verdictKo} · 10bp 초과수익 ${formatSignedPct(p.gateSummary.excessReturn10bpVsBm3PctPt)}p`,
        recordSha12: sha12,
        inputSnapshotSha12: null,
      };
    }
  }
}

/**
 * 검증 리포트(`ForwardChainVerificationReport`)를 프론트엔드 읽기 전용 대시보드 응답 뷰로 변환한다.
 */
export function projectForwardPaperVerificationToView(
  report: ForwardChainVerificationReport,
  hasArtifactsOnDisk: boolean,
): AlphaForwardPaperDashboardResponse {
  const defaultFrozen = freezeAlphaForwardPaperConfig();

  if (!hasArtifactsOnDisk && report.valid && report.recordCount === 0) {
    return {
      schemaVersion: ALPHA_FORWARD_PAPER_VIEW_SCHEMA,
      initialized: false,
      frozenRules: buildFrozenRulesSummary(
        defaultFrozen.config,
        defaultFrozen.configFreezeSha256,
      ),
    };
  }

  let effectiveState: ReconstructedForwardChainState | null = report.state;
  if (
    report.valid &&
    !effectiveState &&
    report.records.length > 0 &&
    report.records[0]?.recordType === 'RUN_BOOTSTRAPPED'
  ) {
    try {
      effectiveState = reconstructForwardChainState(report.records);
    } catch {
      effectiveState = null;
    }
  }

  const activeCfg = effectiveState?.frozenConfig ?? defaultFrozen.config;
  const activeCfgSha =
    effectiveState?.configFreezeSha256 ??
    report.configFreezeSha256 ??
    defaultFrozen.configFreezeSha256;
  const frozenRules = buildFrozenRulesSummary(activeCfg, activeCfgSha);

  const settlementRecords = report.records.filter(
    (r): r is ForwardChainRecord<'SETTLEMENT_SEALED'> => r.recordType === 'SETTLEMENT_SEALED',
  );
  const latestSettlementPayload: SettlementSealedPayload | null =
    settlementRecords.length > 0
      ? settlementRecords[settlementRecords.length - 1]!.payload
      : null;

  const intentRecords = report.records.filter(
    (r): r is ForwardChainRecord<'INTENT_SEALED'> => r.recordType === 'INTENT_SEALED',
  );
  const latestIntent =
    intentRecords.length > 0 ? intentRecords[intentRecords.length - 1]! : null;

  const latestStepIndex = effectiveState?.latestStepIndex ?? -1;
  const rebSchedule = computeNextRebalanceSchedule(
    latestStepIndex,
    activeCfg.rebalanceEveryTradingDays,
    activeCfg.phaseOffset,
  );
  const pendingRebalanceTargetExecDate =
    effectiveState?.latestUnsettledIntent?.payload.isRebalanceDay === true
      ? effectiveState.latestUnsettledIntent.payload.targetExecDate
      : null;

  let latestWitnessStatus: AlphaForwardPaperLatestWitnessStatus = 'none';
  let latestWitnessLateReanchored = false;
  let latestWitnessReceiptId: string | null = null;
  if (latestIntent && effectiveState) {
    const w = effectiveState.witnessByIntentSeq.get(latestIntent.seq);
    if (w) {
      latestWitnessStatus = w.status;
      latestWitnessReceiptId = w.receiptId;
      latestWitnessLateReanchored = w.lateReanchored;
    } else {
      latestWitnessStatus = 'pending';
    }
  }
  const latestWitnessStatusLabel =
    latestWitnessStatus === 'external_anchored'
      ? '외부 증인 확인 완료'
      : latestWitnessStatus === 'external_late_reanchored'
        ? '외부 증인 지연 재고정(마감 초과)'
        : latestWitnessStatus === 'local_only'
          ? '로컬 전용 기록(외부 증인 미연결)'
          : latestWitnessStatus === 'missing'
            ? '외부 증인 마감 초과 누락'
            : latestWitnessStatus === 'pending'
              ? '외부 증인 게시 대기'
              : '증인 기록 없음';

  const settledTradingDays = effectiveState?.settledTradingDays ?? 0;
  const targetTradingDays = activeCfg.evaluationGates.finalTradingDays;
  const progressPct =
    targetTradingDays > 0
      ? Math.min(100, Math.round((settledTradingDays / targetTradingDays) * 10_000) / 100)
      : 0;

  const bps10 = buildTierDashboardView({
    slippageBps: 10,
    cfg: activeCfg,
    state: effectiveState,
    settlementRecords,
  });
  const bps5 = buildTierDashboardView({
    slippageBps: 5,
    cfg: activeCfg,
    state: effectiveState,
    settlementRecords,
  });

  const pendingHolds: AlphaForwardPaperHoldAlertView[] = effectiveState
    ? Array.from(effectiveState.pendingCorporateActionHolds.values())
        .sort((a, b) => compareAsciiLex(a.code, b.code))
        .map((h) => ({
          ...h,
          name: resolveForwardPaperSymbolName(h.code),
        }))
    : [];

  const quarantinedSuspects: AlphaForwardPaperSuspectAlertView[] = (
    latestSettlementPayload?.quarantinedUniverseSuspects ?? []
  ).map((s) => ({
    ...s,
    name: resolveForwardPaperSymbolName(s.code),
  }));

  const gate = effectiveState?.latestGateSummary ?? null;
  const haltedRecord = [...report.records]
    .reverse()
    .find(
      (r): r is ForwardChainRecord<'HALTED_KILL_SWITCH'> =>
        r.recordType === 'HALTED_KILL_SWITCH',
    );
  const killSwitchTriggered =
    Boolean(gate?.killSwitchTriggered) ||
    effectiveState?.status === 'halted_kill_switch' ||
    Boolean(haltedRecord);
  const killSwitchReason: ForwardKillSwitchReason | null =
    haltedRecord?.payload.reason ?? gate?.killSwitchReason ?? null;
  const killSwitchReasonLabel = formatKillSwitchReasonLabel(killSwitchReason);
  const rawKillSwitchDetail: string | null =
    haltedRecord?.payload.detail ?? gate?.killSwitchDetail ?? effectiveState?.haltReason ?? null;
  const killSwitchDetail = formatHaltReasonKorean(rawKillSwitchDetail);
  const lifecycleStatus: ForwardRunLifecycleStatus | 'corrupt_unreadable' = report.valid
    ? (effectiveState?.status ?? 'active')
    : 'corrupt_unreadable';
  const verdict: ForwardFinalVerdictCode = gate?.verdict ?? 'IN_PROGRESS';

  const recentTimeline = report.records
    .slice(Math.max(0, report.records.length - 20))
    .reverse()
    .map((rec) => summarizeTimelineRecord(rec));

  return {
    schemaVersion: ALPHA_FORWARD_PAPER_VIEW_SCHEMA,
    initialized: true,
    frozenRules,
    integrity: {
      chainValid: report.valid,
      errorCode: report.errorCode,
      tamperError: report.valid ? null : report.detail,
      tamperedSeq: report.tamperedSeq,
      corruptTailFiles: report.corruptTailFiles,
      recordCount: report.recordCount,
      headSeq: effectiveState?.headSeq ?? (report.records.at(-1)?.seq ?? null),
      headSha256: report.headSha256,
      orphanWarnings: effectiveState?.orphanPreSettlementWarnings ?? [],
    },
    progress: {
      runId: effectiveState?.runId ?? null,
      lifecycleStatus,
      lifecycleStatusLabel: formatLifecycleStatusLabel(lifecycleStatus),
      haltReason: formatHaltReasonKorean(
        effectiveState?.haltReason ?? (!report.valid ? report.detail : null),
      ),
      startedDate: effectiveState?.startedDate ?? null,
      lastSettledDate: effectiveState?.lastSettledExecDate ?? null,
      latestSignalDate: latestIntent?.payload.signalDate ?? null,
      nextTargetExecDate:
        effectiveState?.latestUnsettledIntent?.payload.targetExecDate ?? null,
      settledTradingDays,
      targetTradingDays,
      interimTradingDays: activeCfg.evaluationGates.interimTradingDays,
      progressPct,
      latestStepIndex,
      nextRebalanceStepIndex: rebSchedule.nextRebalanceStepIndex,
      tradingDaysUntilNextRebalance: rebSchedule.tradingDaysUntilNextRebalance,
      pendingRebalanceTargetExecDate,
      missedSealCount: effectiveState?.missedSealCount ?? 0,
      maxMissedSealCount: activeCfg.killSwitchThresholds.maxMissedSealCount,
      consecutiveWitnessMissing: effectiveState?.consecutiveWitnessMissing ?? 0,
      latestWitnessStatus,
      latestWitnessStatusLabel,
      latestWitnessLateReanchored,
      latestWitnessReceiptId,
    },
    tiers: {
      bps10,
      bps5,
    },
    alerts: {
      pendingCorporateActionHolds: pendingHolds,
      quarantinedUniverseSuspects: quarantinedSuspects,
      killSwitch: {
        triggered: killSwitchTriggered,
        reason: killSwitchReason,
        reasonLabel: killSwitchReasonLabel,
        detail: killSwitchDetail,
      },
      verdict,
      verdictLabel: formatFinalVerdictLabel(verdict),
      interim122dTriggered: gate?.interim122dTriggered ?? false,
      overheatedThemeP90Warning: gate?.overheatedThemeP90Warning ?? false,
    },
    recentTimeline,
  };
}

const MAX_DASHBOARD_VIEW_MEMO_ENTRIES = 16;
const dashboardViewMemoByDir = new Map<
  string,
  {
    readonly cacheKey: string;
    readonly response: AlphaForwardPaperDashboardResponse;
  }
>();
let dashboardViewCacheHits = 0;
let dashboardViewCacheMisses = 0;

/** S2-n1: 대시보드 뷰 메모이제이션 히트/미스 통계를 반환한다(테스트·진단용). */
export function getAlphaForwardPaperViewCacheStats(): {
  readonly hits: number;
  readonly misses: number;
  readonly entries: number;
} {
  return {
    hits: dashboardViewCacheHits,
    misses: dashboardViewCacheMisses,
    entries: dashboardViewMemoByDir.size,
  };
}

/** S2-n1: 대시보드 뷰 메모이제이션 캐시를 비운다. */
export function clearAlphaForwardPaperViewCache(): void {
  dashboardViewMemoByDir.clear();
  dashboardViewCacheHits = 0;
  dashboardViewCacheMisses = 0;
}

/**
 * 지정된(또는 기본 `~/.local/share/gon-stock03/paper-forward`) 원장 디렉터리를 완전 읽기 전용으로 조회해
 * 대시보드 응답 뷰를 반환한다(폴더·파일·SQLite 생성 0건).
 * - S2-n1: 체인·스냅샷 파일의 `(dev, ino, size, mtimeMs)` 서명이 직전 조회와 완전히 동일하면 검증 완료된 불변 응답을 즉시 반환한다.
 */
export function readAlphaForwardPaperDashboardView(
  customLedgerDir?: string,
): AlphaForwardPaperDashboardResponse {
  const targetDir =
    typeof customLedgerDir === 'string' && customLedgerDir.trim().length > 0
      ? customLedgerDir.trim()
      : resolveDefaultForwardPaperLedgerDir();

  const statSig = readForwardPaperLedgerStatSignatureReadOnly(targetDir);
  if (statSig.cacheKey !== null) {
    const existing = dashboardViewMemoByDir.get(statSig.ledgerDir);
    if (existing && existing.cacheKey === statSig.cacheKey) {
      dashboardViewCacheHits += 1;
      dashboardViewMemoByDir.delete(statSig.ledgerDir);
      dashboardViewMemoByDir.set(statSig.ledgerDir, existing);
      return existing.response;
    }
  }

  dashboardViewCacheMisses += 1;
  const hasArtifacts = hasForwardPaperLedgerArtifactsReadOnly(targetDir);
  let response: AlphaForwardPaperDashboardResponse;
  if (!hasArtifacts) {
    const defaultFrozen = freezeAlphaForwardPaperConfig();
    response = Object.freeze({
      schemaVersion: ALPHA_FORWARD_PAPER_VIEW_SCHEMA,
      initialized: false as const,
      frozenRules: buildFrozenRulesSummary(
        defaultFrozen.config,
        defaultFrozen.configFreezeSha256,
      ),
    });
  } else {
    const report = verifyForwardPaperChain(targetDir, {
      quarantineTruncatedTail: false,
    });
    response = Object.freeze(projectForwardPaperVerificationToView(report, true));
  }

  if (statSig.cacheKey !== null) {
    if (dashboardViewMemoByDir.size >= MAX_DASHBOARD_VIEW_MEMO_ENTRIES) {
      const oldestKey = dashboardViewMemoByDir.keys().next().value;
      if (oldestKey !== undefined) {
        dashboardViewMemoByDir.delete(oldestKey);
      }
    }
    dashboardViewMemoByDir.set(statSig.ledgerDir, {
      cacheKey: statSig.cacheKey,
      response,
    });
  }

  return response;
}
