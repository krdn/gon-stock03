/**
 * Alpha AB v1 사전 등록형 모의 전진 검증(Slice 1) — 결정론적 KRX 거래일 시계(B1) · 2단계 봉인/정산 상태 머신(B2) ·
 * 미검증 기업행위 Fail-Closed 가드(C1) · 무침습 기업행위/배당/상하한가/미상장잠금 정밀 회계(B3·C2·n2·n4) · 판정 게이트(M4·n3·n5) 엔진.
 *
 * 안전·무결성 불변식:
 * 1. 기기 시계(`Date.now`, `new Date`), `process`, `fetch`, 외부 네트워크·운영 원장 접근 `0건`.
 * 2. 백테스트 사후 상장폐지 휴리스틱(`lastBarDate < evalDate`) 호출 `0건` — 결측·거래량 0 일봉은 모두 `HALTED`로 보유 유지한다.
 * 3. 원시(`raw`) 시세로만 좌수·취득원가·시가체결·종가평가·사전 20/60일 ADV를 계산하고, 수정(`adjusted`) 시세는 신호 산출과 `C1` 계수 급변 감지에만 사용한다.
 */
import {
  isKrxHistoricalTradingDay,
  isKrxTradingDay,
  krxHistoricalTradingDates,
  krxTradingDates,
  resolveConfirmedKrxHours,
} from '../krx-calendar.ts';
import { addDays } from '../market-data.ts';
import {
  CORPORATE_ACTION_CROSS_CHECK_REL_TOL,
  compareAsciiLex,
  computeExDateBasePrice,
  normalizeToIsoDate,
  resolveActiveCorporateActionEvents,
  type CorporateActionEventRecord,
} from '../quant/corporate-actions.ts';
import { krxTickSize, roundToKrxTick } from '../quant/friction.ts';
import type { ExchangeNotice } from '../trading-policy.ts';
import {
  computeAdverseBuyExecPrice,
  computeAdverseSellExecPrice,
  computeSafeIntegerBuyQty,
  isTradableDailyBar,
} from './alpha-2024-2026-engine.ts';
import type { ResearchDailyBar } from './alpha-2024-2026-types.ts';
import {
  buildDomesticCommonStockSpec,
  classifyKrxEtfFromMaster,
  type AlphaUniverseCandidateSpec,
  type EtfTaxCategory,
  type ResearchInstrumentKind,
} from './alpha-2024-2026-universe.ts';
import {
  appendForwardBarSnapshotRecord,
  appendForwardChainRecord,
  buildSignedChainRecord,
  computePreSettlementOrphanIdentity,
  loadVerifiedForwardChainOrThrow,
  resolveSafeForwardLedgerPaths,
  type ForwardLedgerPaths,
  type ReconstructedForwardChainState,
} from './alpha-forward-paper-ledger.ts';
import {
  FORWARD_ACTUAL_PORTFOLIO_IDS,
  FORWARD_AI_ALPHA_TRACK_IDS,
  FORWARD_CHAIN_GENESIS_PREV_SHA256,
  ForwardPaperError,
  assertFrozenConfigMatches,
  buildDualAbTargetWeights,
  canonicalJsonSha256,
  freezeAlphaForwardPaperConfig,
  normalizeAiAlphaTargetWeights,
  type AlphaForwardPaperConfigInput,
  type CorpActionAppliedPayload,
  type DualAbHeldSleeveFallback,
  type DividendAccruedPayload,
  type DividendPaidPayload,
  type ForwardActualPortfolioId,
  type ForwardAiAlphaTrackId,
  type ForwardAiAlphaTrackIntent,
  type ForwardAiAlphaTrackLedgerState,
  type ForwardAiAlphaTrackPositionState,
  type ForwardAiAlphaTrackSettlement,
  type ForwardAiAlphaTrackTradeRecord,
  type ForwardBarSnapshotRecord,
  type ForwardChainPayloadByType,
  type ForwardChainRecord,
  type ForwardChainRecordType,
  type ForwardCorporateActionBundle,
  type ForwardDelistingAuxEvent,
  type ForwardEtfDistributionAuxEvent,
  type ForwardFinalVerdictCode,
  type ForwardGateEvaluationSummary,
  type ForwardHoldClearanceAuxEvent,
  type ForwardKillSwitchReason,
  type ForwardMergerTermsAuxEvent,
  type ForwardPaperAuxEvent,
  type ForwardPortfolioLedgerState,
  type ForwardPortfolioSettlementSummary,
  type ForwardPositionState,
  type ForwardShareScheduleAuxEvent,
  type ForwardSlippageBps,
  type ForwardSymbolBarBundle,
  type ForwardTradeDeferReason,
  type ForwardTradeRecord,
  type ForwardWitnessChannelKind,
  type FrozenAlphaForwardPaperConfig,
  type FrozenForwardAiAlphaTrackRegistration,
  type IntentPortfolioTargets,
  type IntentSealedPayload,
  type PendingCorporateActionHold,
  type ReceivableDividendItem,
  type SettlementSealedPayload,
  type UnlistedLockedShareLot,
  type UnverifiedCorporateActionSuspect,
} from './alpha-forward-paper-types.ts';

/** m2: 무상증자·주식배당에서 신주 상장일(listingDate) 보조 일정이 미등록일 때 Fail-Closed로 매도를 잠그는 센티넬 상장일. */
export const UNCONFIRMED_SHARE_LISTING_SENTINEL_DATE = '9999-12-31';

// ============================================================================
// 1. 날짜·KRX 거래일 시계(B1) 및 KRX 가격제한폭(±30% 호가 절사) 순수 함수
// ============================================================================

/** `YYYY-MM-DD` 또는 `YYYYMMDD`를 검증 후 `YYYYMMDD` 8자리로 변환한다. */
export function toCompactYmd(rawDate: string, fieldName = 'date'): string {
  const iso = normalizeToIsoDate(rawDate, fieldName);
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
}

/** `YYYY-MM-DD` 또는 `YYYYMMDD`를 검증 후 `YYYY-MM-DD`로 변환한다. */
export function toIsoCalendarDate(rawDate: string, fieldName = 'date'): string {
  return normalizeToIsoDate(rawDate, fieldName);
}

export interface ForwardKrxStepClockResult {
  readonly t0Date: string; // 'YYYY-MM-DD'
  readonly signalDate: string; // 'YYYY-MM-DD'
  readonly targetExecDate: string; // 'YYYY-MM-DD'
  readonly stepIndex: number;
  readonly isRebalanceDay: boolean;
  readonly confirmedCloseKst: string;
  readonly earliestPostCloseSealKst: string;
}

function addMinutesToHhMm(hhmm: string, addMins: number): string {
  const h = Number(hhmm.slice(0, 2));
  const m = Number(hhmm.slice(3, 5));
  const total = h * 60 + m + addMins;
  const nh = String(Math.floor(total / 60)).padStart(2, '0');
  const nm = String(total % 60).padStart(2, '0');
  return `${nh}:${nm}`;
}

/**
 * 기준 거래일(`signalDate`) 이후 첫 번째 유효 KRX 개장 거래일(`YYYY-MM-DD`)을 반환한다.
 */
export function resolveNextKrxTradingDate(
  signalDate: string,
  options?: { allowHistoricalReplayYears?: boolean },
): string {
  const allowHist = options?.allowHistoricalReplayYears === true;
  const checkFn = allowHist ? isKrxHistoricalTradingDay : isKrxTradingDay;
  let cursorYmd = toCompactYmd(signalDate, 'signalDate');
  for (let i = 0; i < 30; i++) {
    cursorYmd = addDays(cursorYmd, 1);
    if (checkFn(cursorYmd)) {
      return toIsoCalendarDate(cursorYmd);
    }
  }
  throw new ForwardPaperError(
    'INVALID_CALENDAR_DAY',
    `기준일(${signalDate}) 이후 30일 이내에 유효한 KRX 거래일을 찾을 수 없습니다(달력 커버리지 만료 확인 필요).`,
  );
}

/**
 * B1 결정론적 KRX 거래일 리밸런싱 시계:
 * - `stepIndex = krxTradingDates(t0Date, signalDate).length - 1`
 * - `isRebalanceDay <=> stepIndex % rebalanceEveryTradingDays === phaseOffset`
 * - 프로세스가 매일 재기동되거나 전일 배치가 누락되어도 `stepCounter=0` 리셋이 원천 불가능하다.
 */
export function computeForwardKrxStepClock(params: {
  readonly t0Date: string;
  readonly signalDate: string;
  readonly rebalanceEveryTradingDays?: number;
  readonly phaseOffset?: number;
  readonly exchangeNotice?: ExchangeNotice;
  readonly enforceConfirmedSessionNotice?: boolean;
  readonly allowHistoricalReplayYears?: boolean;
}): ForwardKrxStepClockResult {
  const t0Iso = toIsoCalendarDate(params.t0Date, 't0Date');
  const sigIso = toIsoCalendarDate(params.signalDate, 'signalDate');
  if (compareAsciiLex(t0Iso, sigIso) > 0) {
    throw new ForwardPaperError(
      'INVALID_CALENDAR_DAY',
      `신호 기준일(${sigIso})은 부트스트랩 시작일(${t0Iso}) 이전일 수 없습니다.`,
    );
  }

  const allowHist = params.allowHistoricalReplayYears === true;
  const checkFn = allowHist ? isKrxHistoricalTradingDay : isKrxTradingDay;
  if (!checkFn(t0Iso)) {
    throw new ForwardPaperError(
      'INVALID_CALENDAR_DAY',
      `부트스트랩 시작일 T_0(${t0Iso})가 유효한 KRX 개장 거래일이 아닙니다.`,
    );
  }
  if (!checkFn(sigIso)) {
    throw new ForwardPaperError(
      'INVALID_CALENDAR_DAY',
      `신호 기준일(${sigIso})이 유효한 KRX 개장 거래일이 아닙니다(주말·휴장일·미검증 연도).`,
    );
  }

  let confirmedCloseKst = '15:30';
  const enforceNotice = params.enforceConfirmedSessionNotice ?? !allowHist;
  if (enforceNotice && isKrxTradingDay(sigIso)) {
    const hours = resolveConfirmedKrxHours(sigIso, params.exchangeNotice);
    if (!hours) {
      throw new ForwardPaperError(
        'UNCONFIRMED_KRX_SESSION_NOTICE',
        `특수 개장일(${sigIso})의 KRX 공식 개장·폐장 시간 공지가 등록되지 않아 Fail-Closed 거부합니다.`,
      );
    }
    confirmedCloseKst = hours.close;
  }

  const dates = allowHist
    ? krxHistoricalTradingDates(t0Iso, sigIso)
    : krxTradingDates(t0Iso, sigIso);
  const t0Ymd = toCompactYmd(t0Iso);
  const sigYmd = toCompactYmd(sigIso);
  if (dates.length === 0 || dates[0] !== t0Ymd || dates[dates.length - 1] !== sigYmd) {
    throw new ForwardPaperError(
      'INVALID_CALENDAR_DAY',
      `KRX 거래일 시퀀스 조회 결과가 비정상입니다(${t0Iso}..${sigIso}, count=${dates.length}).`,
    );
  }

  const rebDays = Math.max(1, Math.round(params.rebalanceEveryTradingDays ?? 5));
  const rawPhase = Math.round(params.phaseOffset ?? 0);
  const phaseOffset = ((rawPhase % rebDays) + rebDays) % rebDays;
  const stepIndex = dates.length - 1;
  const isRebalanceDay = stepIndex % rebDays === phaseOffset;
  const targetExecDate = resolveNextKrxTradingDate(sigIso, {
    allowHistoricalReplayYears: allowHist,
  });

  const closePlus10 = addMinutesToHhMm(confirmedCloseKst, 10);
  const earliestPostCloseSealKst =
    compareAsciiLex(closePlus10, '18:15') > 0 ? closePlus10 : '18:15';

  return {
    t0Date: t0Iso,
    signalDate: sigIso,
    targetExecDate,
    stepIndex,
    isRebalanceDay,
    confirmedCloseKst,
    earliestPostCloseSealKst,
  };
}

/**
 * 기준가(`effectiveBasePrice`)와 증권 종류(`isEtf`)로부터 KRX 공식 `±30%` 가격제한폭(`lowerLimit`, `upperLimit`)을 계산한다.
 */
export function computeKrxPriceLimits(
  effectiveBasePrice: number,
  isEtf: boolean,
): { readonly lowerLimit: number; readonly upperLimit: number } {
  if (!Number.isFinite(effectiveBasePrice) || effectiveBasePrice <= 0) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      `유효하지 않은 KRX 기준가입니다(${String(effectiveBasePrice)}).`,
    );
  }
  const baseTick = krxTickSize(effectiveBasePrice, isEtf);
  const rawDelta = effectiveBasePrice * 0.3;
  const delta1 = Math.floor((rawDelta + 1e-9) / baseTick) * baseTick;
  const upperLimit = roundToKrxTick(effectiveBasePrice + delta1, isEtf, 'down');
  const lowerLimit = roundToKrxTick(Math.max(1, effectiveBasePrice - delta1), isEtf, 'up');
  return { lowerLimit, upperLimit };
}

// ============================================================================
// 2. 보조 이벤트(C2) 활성 필터링 및 C1 미검증 기업행위 Fail-Closed 가드
// ============================================================================

function isHoldClearanceAuxEvent(
  ev: ForwardPaperAuxEvent,
): ev is ForwardHoldClearanceAuxEvent {
  return (
    ev.eventType === 'no_corporate_action_verified' ||
    ev.eventType === 'data_anomaly_cleared'
  );
}

function validateHoldClearanceAuxEvent(
  ev: ForwardHoldClearanceAuxEvent,
):
  | {
      readonly valid: true;
      readonly detectedIso: string;
      readonly reason: string;
      readonly approvedBy: string;
    }
  | { readonly valid: false; readonly detail: string } {
  if (typeof ev.detectedDate !== 'string' || ev.detectedDate.trim().length === 0) {
    return {
      valid: false,
      detail: `오탐 해제 보조 이벤트(${ev.eventId})에 대상 detectedDate가 누락되었습니다.`,
    };
  }
  let detectedIso: string;
  try {
    detectedIso = toIsoCalendarDate(ev.detectedDate, 'detectedDate');
  } catch {
    return {
      valid: false,
      detail: `오탐 해제 보조 이벤트(${ev.eventId})의 detectedDate('${String(ev.detectedDate)}') 형식이 유효하지 않습니다.`,
    };
  }
  const reason = typeof ev.reason === 'string' ? ev.reason.trim() : '';
  if (reason.length === 0) {
    return {
      valid: false,
      detail: `오탐 해제 보조 이벤트(${ev.eventId})에 감사 사유(reason)가 누락되었습니다.`,
    };
  }
  const approvedBy = typeof ev.approvedBy === 'string' ? ev.approvedBy.trim() : '';
  if (approvedBy.length === 0) {
    return {
      valid: false,
      detail: `오탐 해제 보조 이벤트(${ev.eventId})에 승인자(approvedBy)가 누락되었습니다.`,
    };
  }
  const sourceUrl = typeof ev.sourceUrl === 'string' ? ev.sourceUrl.trim() : '';
  if (sourceUrl.length === 0) {
    return {
      valid: false,
      detail: `오탐 해제 보조 이벤트(${ev.eventId})에 출처 URL(sourceUrl)이 누락되었습니다.`,
    };
  }
  const sourceDocSha256 =
    typeof ev.sourceDocSha256 === 'string' ? ev.sourceDocSha256.trim() : '';
  if (!/^[0-9a-f]{64}$/i.test(sourceDocSha256)) {
    return {
      valid: false,
      detail: `오탐 해제 보조 이벤트(${ev.eventId})의 sourceDocSha256이 64자리 16진수 해시가 아닙니다.`,
    };
  }
  const ruleVersion = typeof ev.ruleVersion === 'string' ? ev.ruleVersion.trim() : '';
  if (ruleVersion.length === 0) {
    return {
      valid: false,
      detail: `오탐 해제 보조 이벤트(${ev.eventId})에 ruleVersion이 누락되었습니다.`,
    };
  }
  return { valid: true, detectedIso, reason, approvedBy };
}

/**
 * M-1: no_corporate_action_verified / data_anomaly_cleared 보류 해제 시 정량 시세·계수 교차검증.
 * 1) 보류 감지일 직전 정상 거래 가능 봉(preHoldRaw) 대비 당일(todayRaw) 및 보류 이후 거래 가능 봉들의
 *    adjusted / raw 비율 변동이 CORPORATE_ACTION_CROSS_CHECK_REL_TOL(1e-3) 이내여야 한다.
 * 2) 원시 시가·종가가 보류 기준가(frozenRawClose)로부터 KRX 일별 가격제한폭(±30%) 연속성을 충족해야 하며,
 *    미등록 실제 액면분할(예: 1:50)처럼 계수 점프나 가격 붕괴가 남아 있으면 즉시 Fail-Closed 거부한다.
 */
function verifyHoldClearanceQuantitativeIntegrity(params: {
  readonly eventId: string;
  readonly code: string;
  readonly evalIso: string;
  readonly detectedIso: string;
  readonly referenceRawClose: number;
  readonly bundle: ForwardSymbolBarBundle | undefined;
}):
  | {
      readonly ok: true;
      readonly latestValidPostHoldClose: number;
    }
  | {
      readonly ok: false;
      readonly lowerLimit: number | null;
      readonly upperLimit: number | null;
      readonly prevAdjOverRaw: number | null;
      readonly currAdjOverRaw: number | null;
      readonly detail: string;
    } {
  const evalYmd = toCompactYmd(params.evalIso);
  const detectedYmd = toCompactYmd(params.detectedIso);
  const bundle = params.bundle;
  const todayRaw = bundle ? findBarOnYmd(bundle.rawBars, evalYmd) : null;

  if (!bundle || !todayRaw || !isTradableDailyBar(todayRaw)) {
    return {
      ok: false,
      lowerLimit: null,
      upperLimit: null,
      prevAdjOverRaw: null,
      currAdjOverRaw: null,
      detail: `오탐 해제 보조 이벤트(${params.eventId}) 검증 실패: 당일(${params.evalIso}) 정상 거래 가능 원시 일봉이 없어 시세 복원을 확인할 수 없습니다.`,
    };
  }
  if (!Number.isFinite(params.referenceRawClose) || params.referenceRawClose <= 0) {
    return {
      ok: false,
      lowerLimit: null,
      upperLimit: null,
      prevAdjOverRaw: null,
      currAdjOverRaw: null,
      detail: `오탐 해제 보조 이벤트(${params.eventId}) 검증 실패: 보류 직전 기준 종가를 확인할 수 없습니다.`,
    };
  }

  const preHoldRaw = findLastTradableBarStrictlyBeforeYmd(bundle.rawBars, detectedYmd);
  const preHoldAdj = preHoldRaw ? findBarOnYmd(bundle.adjustedBars, preHoldRaw.date) : null;
  const todayAdj = findBarOnYmd(bundle.adjustedBars, evalYmd);
  if (
    !preHoldRaw ||
    preHoldRaw.close <= 0 ||
    !preHoldAdj ||
    preHoldAdj.close <= 0 ||
    !todayAdj ||
    todayAdj.close <= 0
  ) {
    return {
      ok: false,
      lowerLimit: null,
      upperLimit: null,
      prevAdjOverRaw: null,
      currAdjOverRaw: null,
      detail: `오탐 해제 보조 이벤트(${params.eventId}) 검증 실패: 보류 전후 수정주가·원시주가 대조 봉이 누락되었습니다.`,
    };
  }

  const prevFactor = preHoldAdj.close / preHoldRaw.close;
  const currCloseFactor = todayAdj.close / todayRaw.close;
  const currOpenFactor =
    todayRaw.open > 0 && todayAdj.open > 0 ? todayAdj.open / todayRaw.open : currCloseFactor;
  const maxFactorDrift = Math.max(
    Math.abs(currCloseFactor / prevFactor - 1),
    Math.abs(currOpenFactor / prevFactor - 1),
  );
  if (maxFactorDrift > CORPORATE_ACTION_CROSS_CHECK_REL_TOL) {
    return {
      ok: false,
      lowerLimit: null,
      upperLimit: null,
      prevAdjOverRaw: prevFactor,
      currAdjOverRaw: currCloseFactor,
      detail: `오탐 해제 보조 이벤트(${params.eventId}) 검증 실패: 보류 직전(${prevFactor.toFixed(6)}) 대비 당일(${currCloseFactor.toFixed(6)}) adjusted/raw 계수가 ${(maxFactorDrift * 100).toFixed(3)}% 변동하여 실제 기업행위 또는 미복구 시세 괴리가 존재합니다.`,
    };
  }

  const isEtf = bundle.instrumentKind === 'etf';
  if (compareAsciiLex(params.detectedIso, params.evalIso) === 0) {
    const { lowerLimit, upperLimit } = computeKrxPriceLimits(params.referenceRawClose, isEtf);
    if (
      todayRaw.open < lowerLimit - 1e-9 ||
      todayRaw.open > upperLimit + 1e-9 ||
      todayRaw.close < lowerLimit - 1e-9 ||
      todayRaw.close > upperLimit + 1e-9
    ) {
      return {
        ok: false,
        lowerLimit,
        upperLimit,
        prevAdjOverRaw: prevFactor,
        currAdjOverRaw: currCloseFactor,
        detail: `오탐 해제 보조 이벤트(${params.eventId}) 검증 실패: 당일 원시 시세(open=${todayRaw.open}, close=${todayRaw.close})가 직전 기준가(${params.referenceRawClose})의 KRX 가격제한폭[${lowerLimit}, ${upperLimit}]을 이탈한 상태이므로 해제할 수 없습니다.`,
      };
    }
    return { ok: true, latestValidPostHoldClose: params.referenceRawClose };
  }

  let runningRefClose = params.referenceRawClose;
  let lastCheckedBeforeTodayClose = params.referenceRawClose;
  for (const bar of bundle.rawBars) {
    if (bar.date <= detectedYmd || bar.date > evalYmd) continue;
    if (!isTradableDailyBar(bar)) continue;
    const { lowerLimit, upperLimit } = computeKrxPriceLimits(runningRefClose, isEtf);
    if (
      bar.open < lowerLimit - 1e-9 ||
      bar.open > upperLimit + 1e-9 ||
      bar.close < lowerLimit - 1e-9 ||
      bar.close > upperLimit + 1e-9
    ) {
      return {
        ok: false,
        lowerLimit,
        upperLimit,
        prevAdjOverRaw: prevFactor,
        currAdjOverRaw: currCloseFactor,
        detail: `오탐 해제 보조 이벤트(${params.eventId}) 검증 실패: ${bar.date} 원시 시세(open=${bar.open}, close=${bar.close})가 보류 기준가(${runningRefClose})의 KRX 가격제한폭[${lowerLimit}, ${upperLimit}]을 벗어나 미등록 기업행위 가격 낙폭이 지속 중입니다.`,
      };
    }
    const barAdj = findBarOnYmd(bundle.adjustedBars, bar.date);
    if (!barAdj || barAdj.close <= 0) {
      return {
        ok: false,
        lowerLimit,
        upperLimit,
        prevAdjOverRaw: prevFactor,
        currAdjOverRaw: currCloseFactor,
        detail: `오탐 해제 보조 이벤트(${params.eventId}) 검증 실패: ${bar.date} 수정주가 봉이 누락되었습니다.`,
      };
    }
    const barFactorDrift = Math.abs(barAdj.close / bar.close / prevFactor - 1);
    if (barFactorDrift > CORPORATE_ACTION_CROSS_CHECK_REL_TOL) {
      return {
        ok: false,
        lowerLimit,
        upperLimit,
        prevAdjOverRaw: prevFactor,
        currAdjOverRaw: barAdj.close / bar.close,
        detail: `오탐 해제 보조 이벤트(${params.eventId}) 검증 실패: ${bar.date} adjusted/raw 계수가 보류 직전 대비 ${(barFactorDrift * 100).toFixed(3)}% 변동했습니다.`,
      };
    }
    if (bar.date < evalYmd) {
      lastCheckedBeforeTodayClose = bar.close;
    }
    runningRefClose = bar.close;
  }

  return { ok: true, latestValidPostHoldClose: lastCheckedBeforeTodayClose };
}

/**
 * r1: 과거 권리락일(`exDateIso`) 아침 개장 시점(시가 체결 전)에 활성 슬리피지 티어 원장 중 하나라도
 * 해당 종목(`code`)을 실제 보유(`qty > 0`)하고 있었는지 정본 정산 이력으로 판정한다.
 */
function wasCodeHeldEnteringExDate(
  records: readonly ForwardChainRecord[],
  cfg: FrozenAlphaForwardPaperConfig,
  code: string,
  exDateIso: string,
): boolean {
  let priorSettlement: SettlementSealedPayload | null = null;
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i]!;
    if (rec.recordType === 'SETTLEMENT_SEALED') {
      const p = rec.payload as SettlementSealedPayload;
      if (compareAsciiLex(p.execDate, exDateIso) < 0) {
        priorSettlement = p;
        break;
      }
    }
  }
  // exDate 이전에 확정된 정산이 없으면 T_0 초기 100% 현금 상태이므로 보유 수량은 0주다.
  if (!priorSettlement) {
    return false;
  }
  for (const bps of cfg.slippageTiersBps) {
    const map =
      bps === 5 ? priorSettlement.portfolios5bp : priorSettlement.portfolios10bp;
    for (const pid of FORWARD_ACTUAL_PORTFOLIO_IDS) {
      const qty = map[pid]?.positions[code]?.qty ?? 0;
      if (qty > 0) {
        return true;
      }
    }
    if (priorSettlement.aiAlphaSettlements) {
      for (const tid of FORWARD_AI_ALPHA_TRACK_IDS) {
        const aiState =
          bps === 5
            ? priorSettlement.aiAlphaSettlements[tid]?.state5bp
            : priorSettlement.aiAlphaSettlements[tid]?.state10bp;
        if ((aiState?.positions[code]?.qty ?? 0) > 0) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * m-1: KRX 액면분할·병합 구주권 제출 매매거래정지(volume = 0) 구간 중 exDate가 무거래(HALTED)로 정산된 뒤
 * 신주 변경상장 거래 재개일(evalIso)에 공식 exDate 이벤트가 등록된 경우 회계 오염이 전혀 없음을 검증한다.
 * - [exDateIso .. throughSettledIso] 구간의 모든 SETTLEMENT_SEALED에서:
 *   1) 해당 종목을 보유한 모든 원장 포지션이 isHaltedToday === true이고 당일 거래 가능 원시 봉이 없으며,
 *   2) 해당 종목 체결(qty > 0 또는 corp_action_cash)이 0건이고,
 *   3) 동일 구간에 해당 종목 대상 CORP_ACTION_APPLIED / DIVIDEND_ACCRUED / DIVIDEND_PAID가 0건이어야만 true를 반환한다.
 */
function wasCodeContinuouslyHaltedWithoutActivitySinceExDate(params: {
  readonly records: readonly ForwardChainRecord[];
  readonly cfg: FrozenAlphaForwardPaperConfig;
  readonly code: string;
  readonly exDateIso: string;
  readonly throughSettledIso: string;
  readonly bundle: ForwardSymbolBarBundle | undefined;
}): boolean {
  const { records, cfg, code, exDateIso, throughSettledIso, bundle } = params;
  if (compareAsciiLex(exDateIso, throughSettledIso) > 0) {
    return false;
  }
  if (bundle) {
    const exYmd = toCompactYmd(exDateIso);
    const throughYmd = toCompactYmd(throughSettledIso);
    for (const bar of bundle.rawBars) {
      if (bar.date >= exYmd && bar.date <= throughYmd && isTradableDailyBar(bar)) {
        return false;
      }
    }
  }

  let matchedSettlements = 0;
  let heldInAnyMatchedSettlement = false;
  for (const rec of records) {
    if (rec.recordType === 'CORP_ACTION_APPLIED') {
      const p = rec.payload as CorpActionAppliedPayload;
      if (
        (p.code === code || p.survivingCode === code) &&
        compareAsciiLex(exDateIso, p.execDate) <= 0 &&
        compareAsciiLex(p.execDate, throughSettledIso) <= 0
      ) {
        return false;
      }
    } else if (rec.recordType === 'DIVIDEND_ACCRUED') {
      const p = rec.payload as DividendAccruedPayload;
      if (
        p.code === code &&
        compareAsciiLex(exDateIso, p.exDate) <= 0 &&
        compareAsciiLex(p.exDate, throughSettledIso) <= 0
      ) {
        return false;
      }
    } else if (rec.recordType === 'DIVIDEND_PAID') {
      const p = rec.payload as DividendPaidPayload;
      if (
        p.code === code &&
        compareAsciiLex(exDateIso, p.payExecDate) <= 0 &&
        compareAsciiLex(p.payExecDate, throughSettledIso) <= 0
      ) {
        return false;
      }
    } else if (rec.recordType === 'SETTLEMENT_SEALED') {
      const p = rec.payload as SettlementSealedPayload;
      if (
        compareAsciiLex(exDateIso, p.execDate) <= 0 &&
        compareAsciiLex(p.execDate, throughSettledIso) <= 0
      ) {
        matchedSettlements += 1;
        for (const t of p.trades) {
          if (t.code === code && (t.qty > 0 || t.side === 'corp_action_cash')) {
            return false;
          }
        }
        for (const bps of cfg.slippageTiersBps) {
          const map = bps === 5 ? p.portfolios5bp : p.portfolios10bp;
          for (const pid of FORWARD_ACTUAL_PORTFOLIO_IDS) {
            const pos = map[pid]?.positions[code];
            if (pos && pos.qty > 0) {
              heldInAnyMatchedSettlement = true;
              if (!pos.isHaltedToday) {
                return false;
              }
            }
          }
        }
        if (p.aiAlphaSettlements) {
          for (const tid of FORWARD_AI_ALPHA_TRACK_IDS) {
            const aiSett = p.aiAlphaSettlements[tid];
            if (!aiSett) continue;
            for (const aiTrade of aiSett.trades) {
              if (aiTrade.code === code && aiTrade.qty > 0) {
                return false;
              }
            }
            for (const bps of cfg.slippageTiersBps) {
              const aiState = bps === 5 ? aiSett.state5bp : aiSett.state10bp;
              const aiPos = aiState?.positions[code];
              if (aiPos && aiPos.qty > 0) {
                heldInAnyMatchedSettlement = true;
              }
            }
          }
        }
      }
    }
  }

  return matchedSettlements > 0 && heldInAnyMatchedSettlement;
}

function resolveActiveVerifiedAuxEvents(
  auxEvents: readonly ForwardPaperAuxEvent[] | undefined,
  asOfIso: string,
): ForwardPaperAuxEvent[] {
  if (!auxEvents || auxEvents.length === 0) return [];
  const verifiedVisible = auxEvents.filter(
    (ev) => ev.verified === true && compareAsciiLex(ev.announceDate, asOfIso) <= 0,
  );
  const supersededIds = new Set<string>();
  for (const ev of verifiedVisible) {
    if (ev.supersedesEventId) {
      supersededIds.add(ev.supersedesEventId);
    }
  }
  return verifiedVisible
    .filter((ev) => !supersededIds.has(ev.eventId))
    .sort(
      (a, b) =>
        compareAsciiLex(a.code, b.code) ||
        compareAsciiLex(a.exDate, b.exDate) ||
        compareAsciiLex(a.eventId, b.eventId),
    );
}

function findBarOnYmd(
  bars: readonly ResearchDailyBar[],
  targetYmd: string,
): ResearchDailyBar | null {
  for (let i = bars.length - 1; i >= 0; i--) {
    const b = bars[i]!;
    if (b.date === targetYmd) return b;
    if (b.date < targetYmd) break;
  }
  return null;
}

function findLastTradableBarStrictlyBeforeYmd(
  bars: readonly ResearchDailyBar[],
  targetYmd: string,
  skipExactYmd?: string | null,
): ResearchDailyBar | null {
  for (let i = bars.length - 1; i >= 0; i--) {
    const b = bars[i]!;
    if (b.date < targetYmd && b.date !== skipExactYmd && isTradableDailyBar(b)) {
      return b;
    }
  }
  return null;
}

/**
 * C1 미검증 기업행위 Fail-Closed 탐지기:
 * - 보유 중이거나 활성 유니버스에 속한 종목에서:
 *   ① `Open_raw[T]`가 당일 유효 기준가(verified 기업행위 반영 후) 대비 KRX `±30%` 가격제한폭을 이탈하거나
 *   ② `adjusted / raw` 비율 계수가 직전 거래 가능일 대비 `1e-3`을 초과해 변동했는데 해당 `ex_date === T`(또는 직전 거래 가능일 이후 정지 구간의 미적용 `ex_date`)에 `verified` 기업행위가 없거나
 *      등록된 `verified` 이벤트 비율과 불일치하면 `UnverifiedCorporateActionSuspect` 목록을 반환한다.
 * - 순환 유도 0건: `adjusted / raw`로 분할 비율을 자동 보정하지 않으며 오직 정산·봉인 보류(`CORP_ACTION_PENDING`) 판정에만 사용한다.
 */
export function detectUnverifiedCorporateActions(params: {
  readonly evalDate: string;
  readonly symbolsByCode: ReadonlyMap<string, ForwardSymbolBarBundle>;
  readonly trackedCodes: ReadonlySet<string>;
  readonly heldLastRawCloseByCode?: ReadonlyMap<string, number>;
  readonly appliedEventIds?: ReadonlySet<string>;
  readonly clearedAnomalyYmdByCode?: ReadonlyMap<string, string>;
  readonly corporateActions?: ForwardCorporateActionBundle;
  /** M-2: 오프라인 수정주가 단일 캐시 리플레이 시 역산 정수 호가 반올림 오차(1호가+2원) 허용 여부(기본 false = 엄격 모드). */
  readonly adjustedConflatedReplayTolerance?: boolean;
}): UnverifiedCorporateActionSuspect[] {
  const evalIso = toIsoCalendarDate(params.evalDate, 'evalDate');
  const evalYmd = toCompactYmd(evalIso);
  const appliedIds = params.appliedEventIds ?? new Set<string>();

  const activeStdEvents = resolveActiveCorporateActionEvents(
    params.corporateActions?.verifiedEvents ?? [],
    { asOf: evalIso, enforceAnnounceLeExDate: false },
  );
  const activeAuxEvents = resolveActiveVerifiedAuxEvents(
    params.corporateActions?.auxEvents,
    evalIso,
  );

  const suspects: UnverifiedCorporateActionSuspect[] = [];
  const sortedCodes = Array.from(params.trackedCodes).sort(compareAsciiLex);

  for (const code of sortedCodes) {
    const bundle = params.symbolsByCode.get(code);
    const todayRaw = bundle ? findBarOnYmd(bundle.rawBars, evalYmd) : null;
    const skipAnomalyYmd = params.clearedAnomalyYmdByCode?.get(code) ?? null;
    const prevRawBar = bundle
      ? findLastTradableBarStrictlyBeforeYmd(bundle.rawBars, evalYmd, skipAnomalyYmd)
      : null;
    const prevTradableIso = prevRawBar ? toIsoCalendarDate(prevRawBar.date) : null;
    // B-2: 보유 종목은 번들 직전 봉보다 원장에 봉인된 상태 기반 lastTradableRawClose를 최우선 기준가로 교차 대조한다.
    const heldStateClose = params.heldLastRawCloseByCode?.get(code) ?? null;
    const prevRawClose =
      heldStateClose !== null && heldStateClose > 0
        ? heldStateClose
        : (prevRawBar?.close ?? null);

    const isEffectiveWindowEvent = (exDate: string, eventId: string): boolean => {
      if (appliedIds.has(eventId)) return false;
      if (exDate === evalIso) return true;
      return (
        prevTradableIso !== null &&
        compareAsciiLex(prevTradableIso, exDate) < 0 &&
        compareAsciiLex(exDate, evalIso) <= 0
      );
    };

    const sameDayAux = activeAuxEvents.filter(
      (ev) =>
        ev.code === code &&
        isEffectiveWindowEvent(ev.exDate, ev.eventId) &&
        ev.eventType !== 'share_listing_or_pay_schedule' &&
        !isHoldClearanceAuxEvent(ev),
    );
    const sameDayMergers = sameDayAux.filter(
      (ev): ev is ForwardMergerTermsAuxEvent => ev.eventType === 'merger_terms',
    );

    // m9 & n2: 흡수합병 소멸 종목은 당일 원시 봉(todayRaw)이 없는 경우가 일반적이므로,
    // todayRaw 유무 검사 이전에 존속법인 기준가 존재 여부를 먼저 검증해 throw 대신 일관된 CORP_ACTION_PENDING으로 반환한다.
    let unresolvedMergerDetail: string | null = null;
    for (const mg of sameDayMergers) {
      const survBundle = params.symbolsByCode.get(mg.survivingCode);
      const survToday = survBundle
        ? (findBarOnYmd(survBundle.rawBars, toCompactYmd(mg.exDate)) ??
          findBarOnYmd(survBundle.rawBars, evalYmd))
        : null;
      const survBase =
        mg.survivingBasePriceWon ?? survToday?.open ?? survToday?.close ?? null;
      if (survBase === null || !Number.isFinite(survBase) || survBase <= 0) {
        unresolvedMergerDetail = `흡수합병(${code} -> ${mg.survivingCode}) 존속법인의 기준가(survivingBasePriceWon 및 당일 원시 시가·종가)가 누락되어 Fail-Closed 보류합니다.`;
        break;
      }
    }
    if (unresolvedMergerDetail !== null) {
      suspects.push({
        code,
        evalDate: evalIso,
        trigger: 'EX_DATE_BASE_PRICE_UNRESOLVED',
        prevRawClose: prevRawClose ?? 0,
        todayRawOpen: todayRaw?.open ?? 0,
        todayRawClose: todayRaw?.close ?? 0,
        effectiveBasePrice: null,
        lowerLimit: null,
        upperLimit: null,
        prevAdjOverRaw: null,
        currAdjOverRaw: null,
        detail: unresolvedMergerDetail,
      });
      continue;
    }

    if (!bundle || !todayRaw) continue;
    if (prevRawClose === null || prevRawClose <= 0) continue;

    const isEtf = bundle.instrumentKind === 'etf';
    const sameDayStd = activeStdEvents.filter(
      (ev) => ev.code === code && isEffectiveWindowEvent(ev.exDate, ev.eventId),
    );
    const sameDayPriceStd = sameDayStd.filter((ev) => ev.eventType !== 'cash_dividend');
    const sameDayCashDivs = sameDayStd.filter(
      (ev) => ev.eventType === 'cash_dividend' && ev.exDate === evalIso,
    );
    const sameDayEtfDists = sameDayAux.filter(
      (ev): ev is ForwardEtfDistributionAuxEvent =>
        ev.eventType === 'etf_distribution' && ev.exDate === evalIso,
    );
    const activeDelisting = activeAuxEvents.find(
      (ev): ev is ForwardDelistingAuxEvent =>
        ev.code === code &&
        ev.eventType === 'delisting' &&
        compareAsciiLex(ev.exDate, evalIso) <= 0,
    );

    // C2: 동일 종목·동일 배당락일에 현금배당/분배금이 중복 등록되면 이중 계상을 막기 위해 Fail-Closed 보류
    if (sameDayCashDivs.length + sameDayEtfDists.length > 1) {
      suspects.push({
        code,
        evalDate: evalIso,
        trigger: 'VERIFIED_EVENT_FACTOR_MISMATCH',
        prevRawClose,
        todayRawOpen: todayRaw.open,
        todayRawClose: todayRaw.close,
        effectiveBasePrice: null,
        lowerLimit: null,
        upperLimit: null,
        prevAdjOverRaw: null,
        currAdjOverRaw: null,
        detail: `동일 종목(${code})·동일 배당락일(${evalIso})에 현금배당/ETF 분배금 이벤트가 ${sameDayCashDivs.length + sameDayEtfDists.length}건 중복 등록되었습니다.`,
      });
      continue;
    }

    // 정리매매 기간(verified delisting)에는 KRX 가격제한폭(±30%)이 적용되지 않으므로 공시 검증 통과로 인정
    let effectiveBasePrice: number = prevRawClose;
    if (sameDayPriceStd.length > 0) {
      const distinctExDates = Array.from(
        new Set(sameDayPriceStd.map((e) => e.exDate)),
      ).sort(compareAsciiLex);
      let runningBase = prevRawClose;
      let unresolvedDetail: string | null = null;
      for (const exIso of distinctExDates) {
        const baseRes = computeExDateBasePrice({
          events: sameDayPriceStd,
          code,
          tradeDate: exIso,
          asOf: evalIso,
          prevRawClose: runningBase,
          isEtf,
        });
        if (!baseRes.ok) {
          unresolvedDetail = baseRes.detail;
          break;
        }
        runningBase = baseRes.effectiveBasePrice;
      }
      if (unresolvedDetail !== null) {
        suspects.push({
          code,
          evalDate: evalIso,
          trigger: 'EX_DATE_BASE_PRICE_UNRESOLVED',
          prevRawClose,
          todayRawOpen: todayRaw.open,
          todayRawClose: todayRaw.close,
          effectiveBasePrice: null,
          lowerLimit: null,
          upperLimit: null,
          prevAdjOverRaw: null,
          currAdjOverRaw: null,
          detail: unresolvedDetail,
        });
        continue;
      }
      effectiveBasePrice = runningBase;
    } else {
      const sameDayEtfDist = sameDayEtfDists[0] ?? null;
      const sameDayCashDiv = sameDayCashDivs[0] ?? null;
      if (sameDayEtfDist) {
        effectiveBasePrice =
          sameDayEtfDist.exBasePrice ??
          roundToKrxTick(Math.max(1, prevRawClose - sameDayEtfDist.cashAmount), true, 'nearest');
      } else if (sameDayCashDiv?.exBasePrice) {
        effectiveBasePrice = sameDayCashDiv.exBasePrice;
      }
    }

    // 조건 ①: Open_raw[T]가 당일 KRX ±30% 상·하한가를 벗어났는지 판정
    if (!activeDelisting && isTradableDailyBar(todayRaw)) {
      const { lowerLimit, upperLimit } = computeKrxPriceLimits(effectiveBasePrice, isEtf);
      const lowerSlack =
        params.adjustedConflatedReplayTolerance === true
          ? krxTickSize(lowerLimit, isEtf) + 2
          : 0;
      const upperSlack =
        params.adjustedConflatedReplayTolerance === true
          ? krxTickSize(upperLimit, isEtf) + 2
          : 0;
      if (
        todayRaw.open < lowerLimit - lowerSlack - 1e-9 ||
        todayRaw.open > upperLimit + upperSlack + 1e-9
      ) {
        suspects.push({
          code,
          evalDate: evalIso,
          trigger: 'OPEN_OUTSIDE_KRX_PRICE_LIMIT',
          prevRawClose,
          todayRawOpen: todayRaw.open,
          todayRawClose: todayRaw.close,
          effectiveBasePrice,
          lowerLimit,
          upperLimit,
          prevAdjOverRaw: null,
          currAdjOverRaw: null,
          detail: `Open_raw(${todayRaw.open})가 유효 기준가(${effectiveBasePrice})의 KRX 가격제한폭[${lowerLimit}, ${upperLimit}]을 이탈했으나 대응하는 verified 기업행위가 없습니다.`,
        });
        continue;
      }
    }

    // 조건 ② (m3 보강): adjusted / raw 비율 계수가 직전 거래일 대비 변동했는지 판정
    // 단순 보통주 현금배당(cash_dividend)이나 일정 보조 이벤트만 있다는 이유로 면제하지 않고,
    // 가격 조정형 verified 이벤트의 기대 비율과 정합할 때만 통과시킨다.
    if (prevRawBar && todayRaw.close > 0) {
      const todayAdj = findBarOnYmd(bundle.adjustedBars, evalYmd);
      const prevAdj = findBarOnYmd(bundle.adjustedBars, prevRawBar.date);
      if (todayAdj && todayAdj.close > 0 && prevAdj && prevAdj.close > 0) {
        const prevAdjOverRaw = prevAdj.close / prevRawBar.close;
        const currAdjOverRaw = todayAdj.close / todayRaw.close;
        const currOpenAdjOverRaw =
          todayRaw.open > 0 && todayAdj.open > 0
            ? todayAdj.open / todayRaw.open
            : currAdjOverRaw;
        const relDriftClose = Math.abs(currAdjOverRaw / prevAdjOverRaw - 1);
        const relDriftOpen = Math.abs(currOpenAdjOverRaw / prevAdjOverRaw - 1);
        const maxDrift = Math.max(relDriftClose, relDriftOpen);

        if (maxDrift > CORPORATE_ACTION_CROSS_CHECK_REL_TOL) {
          // C1 ②: prevRawBar는 직전 실제 거래 가능일(prevTradableIso)의 원시 봉이므로,
          // 정지일(d5)에 이미 원장 좌수에 선반영된 이벤트(appliedIds 포함)라도 (prevTradableIso, evalIso] 구간에 속하면
          // 원시 봉 시계열의 adjusted/raw 계수 점프를 설명하는 유효 verified 이벤트로 대조한다.
          const isInBarDriftWindow = (exDate: string): boolean =>
            exDate === evalIso ||
            (prevTradableIso !== null &&
              compareAsciiLex(prevTradableIso, exDate) < 0 &&
              compareAsciiLex(exDate, evalIso) <= 0);
          const barWindowPriceStd = activeStdEvents.filter(
            (ev) =>
              ev.code === code &&
              ev.eventType !== 'cash_dividend' &&
              isInBarDriftWindow(ev.exDate),
          );
          const barWindowMergers = activeAuxEvents.filter(
            (ev): ev is ForwardMergerTermsAuxEvent =>
              ev.code === code &&
              ev.eventType === 'merger_terms' &&
              isInBarDriftWindow(ev.exDate),
          );
          const barWindowEtfDists = activeAuxEvents.filter(
            (ev): ev is ForwardEtfDistributionAuxEvent =>
              ev.code === code &&
              ev.eventType === 'etf_distribution' &&
              isInBarDriftWindow(ev.exDate),
          );

          const hasPriceAdjustingStd = barWindowPriceStd.length > 0;
          const hasPriceAdjustingMerger = barWindowMergers.length > 0;
          const windowEtfDist = barWindowEtfDists[0] ?? null;

          if (!hasPriceAdjustingStd && !hasPriceAdjustingMerger && !windowEtfDist) {
            suspects.push({
              code,
              evalDate: evalIso,
              trigger: 'RAW_ADJ_FACTOR_DRIFT_WITHOUT_VERIFIED_EVENT',
              prevRawClose,
              todayRawOpen: todayRaw.open,
              todayRawClose: todayRaw.close,
              effectiveBasePrice,
              lowerLimit: null,
              upperLimit: null,
              prevAdjOverRaw,
              currAdjOverRaw,
              detail: `adjusted/raw 계수가 전일(${prevAdjOverRaw.toFixed(6)}) 대비 당일(${currAdjOverRaw.toFixed(6)}) ${(maxDrift * 100).toFixed(3)}% 변동했으나 가격 조정형 verified 기업행위 이벤트가 없습니다.`,
            });
            continue;
          }

          let expectedRatio = 1;
          for (const ev of barWindowPriceStd) {
            expectedRatio *= ev.ratioNum / ev.ratioDen;
          }
          if (!hasPriceAdjustingStd && hasPriceAdjustingMerger) {
            for (const mg of barWindowMergers) {
              expectedRatio *= mg.survivingSharesPerOldDen / mg.survivingSharesPerOldNum;
            }
          }
          if (!hasPriceAdjustingStd && !hasPriceAdjustingMerger && windowEtfDist) {
            expectedRatio =
              Math.max(1, prevRawBar.close - windowEtfDist.cashAmount) / prevRawBar.close;
          }

          const observedBackwardCloseRatio = prevAdjOverRaw / currAdjOverRaw;
          const observedBackwardOpenRatio = prevAdjOverRaw / currOpenAdjOverRaw;
          const relErrClose =
            Math.abs(observedBackwardCloseRatio - expectedRatio) / Math.max(1e-9, expectedRatio);
          const relErrOpen =
            Math.abs(observedBackwardOpenRatio - expectedRatio) / Math.max(1e-9, expectedRatio);
          if (Math.max(relErrClose, relErrOpen) > 0.02) {
            suspects.push({
              code,
              evalDate: evalIso,
              trigger: 'VERIFIED_EVENT_FACTOR_MISMATCH',
              prevRawClose,
              todayRawOpen: todayRaw.open,
              todayRawClose: todayRaw.close,
              effectiveBasePrice,
              lowerLimit: null,
              upperLimit: null,
              prevAdjOverRaw,
              currAdjOverRaw,
              detail: `등록된 가격 조정형 verified 이벤트 비율(${expectedRatio.toFixed(6)})과 관측 adjusted/raw 변동 비율(close=${observedBackwardCloseRatio.toFixed(6)}, open=${observedBackwardOpenRatio.toFixed(6)})이 불일치합니다.`,
            });
          }
        }
      }
    }
  }

  return suspects;
}

// ============================================================================
// 3. 입력 스냅샷 해싱(inputBarsSnapshotSha256) 및 시계열 지표 계산기
// ============================================================================

function computeMedianNumbers(vals: readonly number[]): number | null {
  if (vals.length === 0) return null;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/** `asOfYmd` 이하(포함)의 최근 `period`개 확정 봉으로 거래대금 중앙값(원)을 계산한다. */
function computeMedianRawTradingValueUpTo(
  rawBars: readonly ResearchDailyBar[],
  asOfYmd: string,
  period: number,
  allowAvailableFallback = false,
): number | null {
  const upto: number[] = [];
  for (let i = 0; i < rawBars.length; i++) {
    const b = rawBars[i]!;
    if (b.date <= asOfYmd) {
      upto.push(b.tradingValue);
    }
  }
  if (upto.length < period) {
    if (allowAvailableFallback && upto.length > 0) {
      return computeMedianNumbers(upto);
    }
    return null;
  }
  return computeMedianNumbers(upto.slice(upto.length - period));
}

/** `strictly < execYmd`인 직전 확정 원시 일봉들로 사전 20일/60일 중앙값 거래대금(원)을 계산한다. */
function computeExAnteRawAdvBeforeExec(
  rawBars: readonly ResearchDailyBar[],
  execYmd: string,
): { readonly adv20Won: number; readonly adv60Won: number } {
  const prior: number[] = [];
  for (let i = 0; i < rawBars.length; i++) {
    const b = rawBars[i]!;
    if (b.date < execYmd) {
      prior.push(b.tradingValue);
    }
  }
  if (prior.length === 0) return { adv20Won: 0, adv60Won: 0 };
  const slice20 = prior.length >= 20 ? prior.slice(prior.length - 20) : prior;
  const slice60 = prior.length >= 60 ? prior.slice(prior.length - 60) : prior;
  return {
    adv20Won: computeMedianNumbers(slice20) ?? 0,
    adv60Won: computeMedianNumbers(slice60) ?? 0,
  };
}

function computeAdjustedMomentumMetricsAtSignalDate(
  adjustedBars: readonly ResearchDailyBar[],
  signalYmd: string,
  baseLookback: number,
  trendSmaDays: number,
): {
  readonly latestClose: number;
  readonly smaTrend: number;
  readonly r1: number;
  readonly r3: number;
  readonly r6: number;
  readonly blendedReturnPct: number;
  readonly annualVolPct: number;
} | null {
  const upto: ResearchDailyBar[] = [];
  for (let i = 0; i < adjustedBars.length; i++) {
    const b = adjustedBars[i]!;
    if (b.date <= signalYmd) upto.push(b);
  }
  const n = upto.length;
  const L = baseLookback;
  const needBars = Math.max(trendSmaDays, 6 * L + 1, L + 1);
  if (n < needBars) return null;

  const latest = upto[n - 1]!;
  if (latest.date !== signalYmd || latest.close <= 0) return null;

  let smaSum = 0;
  for (let i = n - trendSmaDays; i < n; i++) {
    smaSum += upto[i]!.close;
  }
  const smaTrend = smaSum / trendSmaDays;

  const c1 = upto[n - 1 - L]!.close;
  const c3 = upto[n - 1 - 3 * L]!.close;
  const c6 = upto[n - 1 - 6 * L]!.close;
  if (c1 <= 0 || c3 <= 0 || c6 <= 0) return null;

  const r1 = (latest.close / c1 - 1) * 100;
  const r3 = (latest.close / c3 - 1) * 100;
  const r6 = (latest.close / c6 - 1) * 100;
  const blendedReturnPct = (r1 + r3 + r6) / 3;

  const rets: number[] = [];
  let sumRet = 0;
  for (let i = n - L; i < n; i++) {
    const prevC = upto[i - 1]!.close;
    const curC = upto[i]!.close;
    if (prevC <= 0) return null;
    const r = curC / prevC - 1;
    rets.push(r);
    sumRet += r;
  }
  const meanRet = sumRet / L;
  let sq = 0;
  for (const r of rets) {
    const d = r - meanRet;
    sq += d * d;
  }
  const annualVolPct = Math.sqrt(Math.max(0, sq / Math.max(1, L - 1))) * Math.sqrt(252) * 100;

  return {
    latestClose: latest.close,
    smaTrend,
    r1,
    r3,
    r6,
    blendedReturnPct,
    annualVolPct,
  };
}

function computeAdjustedSmaCheckAtSignalDate(
  adjustedBars: readonly ResearchDailyBar[],
  signalYmd: string,
  smaPeriod: number,
): { readonly close: number; readonly sma: number; readonly isBull: boolean } | null {
  const upto: ResearchDailyBar[] = [];
  for (const b of adjustedBars) {
    if (b.date <= signalYmd) upto.push(b);
  }
  if (upto.length < smaPeriod) return null;
  const latest = upto[upto.length - 1]!;
  if (latest.close <= 0) return null;
  let sum = 0;
  for (let i = upto.length - smaPeriod; i < upto.length; i++) {
    sum += upto[i]!.close;
  }
  const sma = sum / smaPeriod;
  return { close: latest.close, sma, isBull: latest.close > sma };
}

/**
 * 당일(`asOfDate`) 입력 원시 일봉·수정 일봉 윈도(최근 130봉) 및 verified 기업행위를 해싱해 `ForwardBarSnapshotRecord`를 생성한다.
 */
export function buildInputBarsSnapshotRecord(params: {
  readonly seq: number;
  readonly runId: string;
  readonly asOfDate: string;
  readonly recordedAtIso: string;
  readonly symbolsByCode: ReadonlyMap<string, ForwardSymbolBarBundle>;
  readonly trackedCodes: ReadonlySet<string>;
  readonly corporateActions?: ForwardCorporateActionBundle;
}): ForwardBarSnapshotRecord {
  const asOfIso = toIsoCalendarDate(params.asOfDate, 'asOfDate');
  const asOfYmd = toCompactYmd(asOfIso);
  const symbolDigests: Record<string, string> = {};

  for (const code of Array.from(params.trackedCodes).sort(compareAsciiLex)) {
    const bundle = params.symbolsByCode.get(code);
    if (!bundle) continue;
    const rawWindow = bundle.rawBars.filter((b) => b.date <= asOfYmd).slice(-65);
    const adjWindow = bundle.adjustedBars.filter((b) => b.date <= asOfYmd).slice(-130);
    symbolDigests[code] = canonicalJsonSha256({
      code,
      instrumentKind: bundle.instrumentKind,
      rawWindow,
      adjWindow,
    });
  }

  const activeStd = resolveActiveCorporateActionEvents(
    params.corporateActions?.verifiedEvents ?? [],
    { asOf: asOfIso, enforceAnnounceLeExDate: false },
  );
  const activeAux = resolveActiveVerifiedAuxEvents(
    params.corporateActions?.auxEvents,
    asOfIso,
  );
  const verifiedCorporateActionsSha256 = canonicalJsonSha256(activeStd);
  const verifiedAuxEventsSha256 = canonicalJsonSha256(activeAux);

  const inputBarsSnapshotSha256 = canonicalJsonSha256({
    asOfDate: asOfIso,
    symbolDigests,
    verifiedCorporateActionsSha256,
    verifiedAuxEventsSha256,
  });

  return {
    seq: params.seq,
    runId: params.runId,
    asOfDate: asOfIso,
    recordedAtIso: params.recordedAtIso,
    symbolDigests,
    verifiedCorporateActionsSha256,
    verifiedAuxEventsSha256,
    inputBarsSnapshotSha256,
  };
}

// ============================================================================
// 4. 부트스트랩 초기화 및 전략 신호(B-5a / A-1B-Pension / 대조군) 계산기
// ============================================================================

function buildInitialPortfolioLedger(
  portfolioId: ForwardActualPortfolioId,
  slippageBps: ForwardSlippageBps,
  cfg: FrozenAlphaForwardPaperConfig,
): ForwardPortfolioLedgerState {
  const isSingleGeneral385 = portfolioId === 'shadow_single_general_38_5';
  const isSleeveAOrBm1 =
    portfolioId === 'sleeve_a_b5a_top4_fixed2022' ||
    portfolioId === 'shadow_a_top3_exploratory' ||
    portfolioId === 'bm1_kodex200_bh';

  const initialCapitalWon = isSingleGeneral385
    ? cfg.sleeveAInitialCapitalWon + cfg.sleeveBInitialCapitalWon
    : isSleeveAOrBm1
      ? cfg.sleeveAInitialCapitalWon
      : cfg.sleeveBInitialCapitalWon;

  const accountTaxKind: ForwardPortfolioLedgerState['accountTaxKind'] = isSingleGeneral385
    ? 'general_comp_38_5'
    : isSleeveAOrBm1
      ? 'general_15_4'
      : 'pension_deferred';

  return {
    portfolioId,
    slippageBps,
    accountTaxKind,
    initialCapitalWon,
    cashWon: initialCapitalWon,
    ...(isSingleGeneral385
      ? {
          subCashAWon: cfg.sleeveAInitialCapitalWon,
          subCashBWon: cfg.sleeveBInitialCapitalWon,
        }
      : {}),
    receivableDivWon: 0,
    receivableDividends: [],
    marketValueWon: 0,
    equityWon: initialCapitalWon,
    peakEquityWon: initialCapitalWon,
    drawdownPct: 0,
    maxDrawdownPct: 0,
    cumFeeWon: 0,
    cumSellTxTaxWon: 0,
    cumIncomeTaxWon: 0,
    cumSlippageWon: 0,
    positions: {},
    pendingFullExitCodes: [],
    exitStallDaysByCode: {},
    deferredSellQtyByCode: {},
    annualFinancialIncomeWon: {},
    compTaxSettledYears: [],
    ...(portfolioId === 'bm1_kodex200_bh' || portfolioId === 'bm2_tiger_spx_bh'
      ? { benchmarkEntered: false }
      : {}),
  };
}

function buildInitialPortfolioMap(
  slippageBps: ForwardSlippageBps,
  cfg: FrozenAlphaForwardPaperConfig,
): Readonly<Record<ForwardActualPortfolioId, ForwardPortfolioLedgerState>> {
  const out = {} as Record<ForwardActualPortfolioId, ForwardPortfolioLedgerState>;
  for (const pid of FORWARD_ACTUAL_PORTFOLIO_IDS) {
    out[pid] = buildInitialPortfolioLedger(pid, slippageBps, cfg);
  }
  return out;
}

function resolveSymbolCandidateSpec(
  bundle: ForwardSymbolBarBundle,
): AlphaUniverseCandidateSpec {
  if (bundle.instrumentKind === 'stock') {
    return buildDomesticCommonStockSpec(bundle.code, bundle.name);
  }
  return classifyKrxEtfFromMaster(bundle.code, bundle.name);
}

/**
 * 신호 기준일(`signalDate`) 종가 확정 데이터만으로 익일(`targetExecDate`) 시가 체결용 슬리브별 목표 비중을 계산한다.
 */
export function computeForwardIntentTargetsAtSignalClose(params: {
  readonly signalDate: string;
  readonly isRebalanceDay: boolean;
  readonly cfg: FrozenAlphaForwardPaperConfig;
  readonly symbolsByCode: ReadonlyMap<string, ForwardSymbolBarBundle>;
  /** m8 / B-2: 비보유 미검증 시세 이상치 격리 종목 또는 기업행위 보류 동결 종목(신규 매수 후보 제외). */
  readonly excludedCandidateCodes?: ReadonlySet<string>;
}): {
  readonly kospiBullGate: boolean;
  readonly targets: IntentPortfolioTargets;
} {
  const sigYmd = toCompactYmd(params.signalDate, 'signalDate');
  const { cfg, symbolsByCode, excludedCandidateCodes } = params;

  const kospiBundle = symbolsByCode.get(cfg.bm1Code);
  const kospiSmaCheck = kospiBundle
    ? computeAdjustedSmaCheckAtSignalDate(
        kospiBundle.adjustedBars,
        sigYmd,
        cfg.trendSmaDays,
      )
    : null;
  const kospiBullGate = kospiSmaCheck?.isBull === true;

  if (!params.isRebalanceDay) {
    return {
      kospiBullGate,
      targets: {
        sleeveA: null,
        sleeveBPension: null,
        shadowBFull: null,
        shadowIrp70: null,
        shadowATop3: null,
      },
    };
  }

  // 1) 슬리브 A (일반계좌 B-5a: 069500 > SMA60 게이트 + 2022 Top 40 고정 + Top 4 1/4 슬롯) & 탐색 대조군(Top 3)
  const stockScored: Array<{ code: string; score: number }> = [];
  if (kospiBullGate) {
    for (const code of cfg.stock2022Top40Codes) {
      if (excludedCandidateCodes?.has(code)) continue;
      const bundle = symbolsByCode.get(code);
      if (!bundle || bundle.instrumentKind !== 'stock') continue;
      const latestRaw = findBarOnYmd(bundle.rawBars, sigYmd);
      if (!isTradableDailyBar(latestRaw)) continue;
      const adv60 = computeMedianRawTradingValueUpTo(bundle.rawBars, sigYmd, 60);
      if (adv60 === null || adv60 < cfg.minEntry60dMedianAdvWon) continue;

      const mom = computeAdjustedMomentumMetricsAtSignalDate(
        bundle.adjustedBars,
        sigYmd,
        cfg.baseLookbackDays,
        cfg.trendSmaDays,
      );
      if (!mom || mom.annualVolPct <= 1.0) continue;
      if (mom.latestClose <= mom.smaTrend || mom.blendedReturnPct <= 0) continue;

      stockScored.push({ code, score: mom.blendedReturnPct / mom.annualVolPct });
    }
    stockScored.sort(
      (a, b) => b.score - a.score || compareAsciiLex(a.code, b.code),
    );
  }

  const buildFixedSlotWeights = (
    winners: readonly { code: string }[],
    topN: number,
  ): Record<string, number> => {
    const chosen = winners.slice(0, topN);
    if (chosen.length === 0) return {};
    const slotW = 1 / topN;
    const out: Record<string, number> = {};
    for (const item of chosen) {
      out[item.code] = slotW;
    }
    return out;
  };

  const sleeveAWeights = buildFixedSlotWeights(stockScored, cfg.sleeveATopN);
  const shadowATop3Weights = buildFixedSlotWeights(stockScored, cfg.exploratoryTopN);

  // 2) 슬리브 B-Pension (m6: 동결 98종 또는 n1 화이트리스트 고정 풀, T_0 이후 미검증 신규 상장 자동 편입 없음) 및 참고 B-Full (동결 110종)
  const whitelistSet =
    cfg.pensionEligibleWhitelist !== null ? new Set(cfg.pensionEligibleWhitelist) : null;
  const frozenPensionSet = new Set(cfg.pensionEligibleSpot98Codes);

  const computeEtfMasterWeights = (pensionOnly: boolean): Record<string, number> => {
    const candidatePool = pensionOnly
      ? whitelistSet !== null
        ? Array.from(whitelistSet)
        : cfg.pensionEligibleSpot98Codes
      : cfg.etfFull1x110Codes;

    const bestByCluster = new Map<string, { code: string; adv60: number }>();
    for (const code of candidatePool) {
      if (excludedCandidateCodes?.has(code)) continue;
      const bundle = symbolsByCode.get(code);
      if (!bundle || bundle.instrumentKind !== 'etf') continue;
      const spec = resolveSymbolCandidateSpec(bundle);
      if (
        spec.role === 'cash_parking_1x' ||
        spec.leverageMultiple !== 1 ||
        spec.role.includes('inverse')
      ) {
        continue;
      }

      if (pensionOnly) {
        if (whitelistSet !== null) {
          if (!whitelistSet.has(code)) continue;
        } else if (!frozenPensionSet.has(code)) {
          continue;
        }
      }

      const adv60 = computeMedianRawTradingValueUpTo(bundle.rawBars, sigYmd, 60);
      if (adv60 === null || adv60 < cfg.minEntry60dMedianAdvWon) continue;

      const prev = bestByCluster.get(spec.duplicateBenchmarkGroup);
      if (
        !prev ||
        adv60 > prev.adv60 ||
        (adv60 === prev.adv60 && compareAsciiLex(code, prev.code) < 0)
      ) {
        bestByCluster.set(spec.duplicateBenchmarkGroup, { code, adv60 });
      }
    }

    const scored: Array<{ code: string; score: number }> = [];
    for (const { code } of bestByCluster.values()) {
      const bundle = symbolsByCode.get(code)!;
      const mom = computeAdjustedMomentumMetricsAtSignalDate(
        bundle.adjustedBars,
        sigYmd,
        cfg.baseLookbackDays,
        cfg.trendSmaDays,
      );
      if (!mom || mom.annualVolPct <= 0.5) continue;
      if (mom.latestClose <= mom.smaTrend || mom.blendedReturnPct <= 0) continue;
      scored.push({ code, score: mom.blendedReturnPct / mom.annualVolPct });
    }
    scored.sort((a, b) => b.score - a.score || compareAsciiLex(a.code, b.code));

    const selected = scored.slice(0, cfg.sleeveBTopN);
    if (selected.length === 0) return {};
    const concSlotW = 1 / selected.length; // 실험 A-1B 표준 concentrateAvailableWinners: true (1/K)
    const out: Record<string, number> = {};
    for (const item of selected) {
      out[item.code] = concSlotW;
    }
    return out;
  };

  const sleeveBPensionWeights = computeEtfMasterWeights(true);
  const shadowBFullWeights = computeEtfMasterWeights(false);

  const shadowIrp70Weights: Record<string, number> = {};
  for (const [code, w] of Object.entries(sleeveBPensionWeights)) {
    shadowIrp70Weights[code] = w * cfg.irpRiskyAssetCapRatio;
  }

  return {
    kospiBullGate,
    targets: {
      sleeveA: sleeveAWeights,
      sleeveBPension: sleeveBPensionWeights,
      shadowBFull: shadowBFullWeights,
      shadowIrp70: shadowIrp70Weights,
      shadowATop3: shadowATop3Weights,
    },
  };
}

// ============================================================================
// 5. 정산 회계(기업행위·배당·거래정지·상하한가·미상장신주·ADV 1%·세금) 및 판정 게이트(M4)
// ============================================================================

interface MutableLedger {
  portfolioId: ForwardActualPortfolioId;
  slippageBps: ForwardSlippageBps;
  accountTaxKind: 'general_15_4' | 'general_comp_38_5' | 'pension_deferred';
  initialCapitalWon: number;
  cashWon: number;
  subCashAWon?: number;
  subCashBWon?: number;
  receivableDivWon: number;
  receivableDividends: ReceivableDividendItem[];
  marketValueWon: number;
  equityWon: number;
  peakEquityWon: number;
  drawdownPct: number;
  maxDrawdownPct: number;
  cumFeeWon: number;
  cumSellTxTaxWon: number;
  cumIncomeTaxWon: number;
  cumSlippageWon: number;
  positions: Map<string, ForwardPositionState>;
  pendingFullExitCodes: Set<string>;
  exitStallDaysByCode: Map<string, number>;
  deferredSellQtyByCode: Map<string, number>;
  annualFinancialIncomeWon: Map<string, number>;
  compTaxSettledYears: Set<string>;
  benchmarkEntered?: boolean;
}

function cloneToMutableLedger(src: ForwardPortfolioLedgerState): MutableLedger {
  const positions = new Map<string, ForwardPositionState>();
  for (const [code, pos] of Object.entries(src.positions)) {
    positions.set(code, {
      ...pos,
      unlistedLockedLots: [...pos.unlistedLockedLots],
    });
  }
  return {
    portfolioId: src.portfolioId,
    slippageBps: src.slippageBps,
    accountTaxKind: src.accountTaxKind,
    initialCapitalWon: src.initialCapitalWon,
    cashWon: src.cashWon,
    subCashAWon: src.subCashAWon,
    subCashBWon: src.subCashBWon,
    receivableDivWon: src.receivableDivWon,
    receivableDividends: [...src.receivableDividends],
    marketValueWon: src.marketValueWon,
    equityWon: src.equityWon,
    peakEquityWon: src.peakEquityWon,
    drawdownPct: src.drawdownPct,
    maxDrawdownPct: src.maxDrawdownPct,
    cumFeeWon: src.cumFeeWon,
    cumSellTxTaxWon: src.cumSellTxTaxWon,
    cumIncomeTaxWon: src.cumIncomeTaxWon,
    cumSlippageWon: src.cumSlippageWon,
    positions,
    pendingFullExitCodes: new Set(src.pendingFullExitCodes),
    exitStallDaysByCode: new Map(Object.entries(src.exitStallDaysByCode)),
    deferredSellQtyByCode: new Map(Object.entries(src.deferredSellQtyByCode)),
    annualFinancialIncomeWon: new Map(Object.entries(src.annualFinancialIncomeWon)),
    compTaxSettledYears: new Set(src.compTaxSettledYears),
    benchmarkEntered: src.benchmarkEntered,
  };
}

function freezeMutableLedger(m: MutableLedger): ForwardPortfolioLedgerState {
  const positions: Record<string, ForwardPositionState> = {};
  for (const code of Array.from(m.positions.keys()).sort(compareAsciiLex)) {
    const p = m.positions.get(code)!;
    positions[code] = {
      ...p,
      unlistedLockedLots: [...p.unlistedLockedLots],
    };
  }
  const exitStallDaysByCode: Record<string, number> = {};
  for (const code of Array.from(m.exitStallDaysByCode.keys()).sort(compareAsciiLex)) {
    const v = m.exitStallDaysByCode.get(code)!;
    if (v > 0) exitStallDaysByCode[code] = v;
  }
  const deferredSellQtyByCode: Record<string, number> = {};
  for (const code of Array.from(m.deferredSellQtyByCode.keys()).sort(compareAsciiLex)) {
    const v = m.deferredSellQtyByCode.get(code)!;
    if (v > 0) deferredSellQtyByCode[code] = v;
  }
  const annualFinancialIncomeWon: Record<string, number> = {};
  for (const y of Array.from(m.annualFinancialIncomeWon.keys()).sort(compareAsciiLex)) {
    annualFinancialIncomeWon[y] = m.annualFinancialIncomeWon.get(y)!;
  }
  return {
    portfolioId: m.portfolioId,
    slippageBps: m.slippageBps,
    accountTaxKind: m.accountTaxKind,
    initialCapitalWon: m.initialCapitalWon,
    cashWon: m.cashWon,
    ...(m.subCashAWon !== undefined ? { subCashAWon: m.subCashAWon } : {}),
    ...(m.subCashBWon !== undefined ? { subCashBWon: m.subCashBWon } : {}),
    receivableDivWon: m.receivableDivWon,
    receivableDividends: [...m.receivableDividends],
    marketValueWon: m.marketValueWon,
    equityWon: m.equityWon,
    peakEquityWon: m.peakEquityWon,
    drawdownPct: m.drawdownPct,
    maxDrawdownPct: m.maxDrawdownPct,
    cumFeeWon: m.cumFeeWon,
    cumSellTxTaxWon: m.cumSellTxTaxWon,
    cumIncomeTaxWon: m.cumIncomeTaxWon,
    cumSlippageWon: m.cumSlippageWon,
    positions,
    pendingFullExitCodes: Array.from(m.pendingFullExitCodes).sort(compareAsciiLex),
    exitStallDaysByCode,
    deferredSellQtyByCode,
    annualFinancialIncomeWon,
    compTaxSettledYears: Array.from(m.compTaxSettledYears).sort(compareAsciiLex),
    ...(m.benchmarkEntered !== undefined ? { benchmarkEntered: m.benchmarkEntered } : {}),
  };
}

function addCashToLedger(m: MutableLedger, deltaWon: number, subSleeve?: 'A' | 'B'): void {
  m.cashWon += deltaWon;
  if (m.portfolioId === 'shadow_single_general_38_5') {
    if (subSleeve === 'B') {
      m.subCashBWon = (m.subCashBWon ?? 0) + deltaWon;
    } else {
      m.subCashAWon = (m.subCashAWon ?? 0) + deltaWon;
    }
  }
}

function getAvailableSubCash(m: MutableLedger, subSleeve?: 'A' | 'B'): number {
  if (m.portfolioId === 'shadow_single_general_38_5') {
    return subSleeve === 'B' ? Math.max(0, m.subCashBWon ?? 0) : Math.max(0, m.subCashAWon ?? 0);
  }
  return m.cashWon;
}

function unlockMaturedShareLots(
  m: MutableLedger,
  execIso: string,
  scheduleAuxEvents: readonly ForwardShareScheduleAuxEvent[],
): void {
  for (const [code, pos] of m.positions.entries()) {
    if (pos.unlistedLockedLots.length === 0 && pos.unlistedLockedQty === 0) continue;
    // m2: 센티넬('9999-12-31')로 잠긴 미상장 신주에 대해 뒤늦게 큐레이션된 listingDate 보조 일정을 먼저 반영한 뒤 해제 판정한다.
    const resolvedLots: UnlistedLockedShareLot[] = pos.unlistedLockedLots.map((lot) => {
      const matchedSchedule = scheduleAuxEvents.find(
        (s) =>
          Boolean(s.listingDate) &&
          (s.relatedEventId === lot.eventId ||
            (s.code === code && s.exDate === lot.exDate)),
      );
      if (matchedSchedule?.listingDate && matchedSchedule.listingDate !== lot.listingDate) {
        return {
          ...lot,
          listingDate: matchedSchedule.listingDate,
        };
      }
      return lot;
    });
    const stillLocked = resolvedLots.filter(
      (lot) => compareAsciiLex(lot.listingDate, execIso) > 0,
    );
    const nextLockedQty = stillLocked.reduce((acc, lot) => acc + lot.qty, 0);
    m.positions.set(code, {
      ...pos,
      unlistedLockedQty: nextLockedQty,
      unlistedLockedLots: stillLocked,
    });
  }
}

function collectTrackedUniverseCodes(
  cfg: FrozenAlphaForwardPaperConfig,
  state: ReconstructedForwardChainState | null,
  extraAiIntents?: Readonly<Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackIntent>>>,
): Set<string> {
  const codes = new Set<string>([
    ...cfg.stock2022Top40Codes,
    ...cfg.etfFull1x110Codes,
    ...cfg.pensionEligibleSpot98Codes,
    ...(cfg.pensionEligibleWhitelist ?? []),
    cfg.bm1Code,
    cfg.bm2Code,
  ]);
  if (state) {
    for (const map of [state.portfolios5bp, state.portfolios10bp]) {
      for (const pid of FORWARD_ACTUAL_PORTFOLIO_IDS) {
        for (const heldCode of Object.keys(map[pid].positions)) {
          codes.add(heldCode);
        }
      }
    }
    for (const aiMap of [state.aiAlphaPortfolios5bp, state.aiAlphaPortfolios10bp]) {
      if (!aiMap) continue;
      for (const aiLedger of Object.values(aiMap)) {
        if (!aiLedger) continue;
        for (const [heldCode, pos] of Object.entries(aiLedger.positions)) {
          if (pos && Number.isFinite(pos.qty) && pos.qty > 0) codes.add(heldCode);
        }
      }
    }
    const pendingAi = state.latestUnsettledIntent?.payload.aiAlphaIntents;
    if (pendingAi) {
      for (const intent of Object.values(pendingAi)) {
        const tw = intent?.targetWeights;
        if (!tw) continue;
        for (const [code, w] of Object.entries(tw)) {
          if (Number.isFinite(w) && w > 0) codes.add(code);
        }
      }
    }
  }
  if (extraAiIntents) {
    for (const intent of Object.values(extraAiIntents)) {
      const tw = intent?.targetWeights;
      if (!tw) continue;
      for (const [code, w] of Object.entries(tw)) {
        if (Number.isFinite(w) && w > 0) codes.add(code);
      }
    }
  }
  return codes;
}

function collectHeldLastRawCloses(
  state: ReconstructedForwardChainState | null,
): Map<string, number> {
  const out = new Map<string, number>();
  if (!state) return out;
  for (const map of [state.portfolios10bp, state.portfolios5bp]) {
    for (const pid of FORWARD_ACTUAL_PORTFOLIO_IDS) {
      for (const [code, pos] of Object.entries(map[pid].positions)) {
        if (pos.lastTradableRawClose > 0 && !out.has(code)) {
          out.set(code, pos.lastTradableRawClose);
        }
      }
    }
  }
  for (const aiMap of [state.aiAlphaPortfolios10bp, state.aiAlphaPortfolios5bp]) {
    if (!aiMap) continue;
    for (const aiLedger of Object.values(aiMap)) {
      if (!aiLedger) continue;
      for (const [code, pos] of Object.entries(aiLedger.positions)) {
        if (pos && pos.qty > 0 && pos.lastRawCloseWon > 0 && !out.has(code)) {
          out.set(code, pos.lastRawCloseWon);
        }
      }
    }
  }
  return out;
}

function extractCombinedPeakFromHistory(
  records: readonly ForwardChainRecord[],
  slippageBps: ForwardSlippageBps,
  combinedId: 'combined_ab_50_50_pension' | 'bm3_two_account_no_transfer',
  initialWon: number,
): { readonly prevPeakWon: number; readonly prevMaxMddPct: number } {
  let peak = initialWon;
  let maxMdd = 0;
  for (const rec of records) {
    if (rec.recordType !== 'SETTLEMENT_SEALED') continue;
    const p = rec.payload as SettlementSealedPayload;
    const arr = slippageBps === 5 ? p.summaries5bp : p.summaries10bp;
    const found = arr.find((s) => s.portfolioId === combinedId);
    if (found) {
      peak = Math.max(peak, found.peakEquityWon, found.equityWon);
      maxMdd = Math.max(maxMdd, found.maxDrawdownPct, found.drawdownPct);
    }
  }
  return { prevPeakWon: peak, prevMaxMddPct: maxMdd };
}

// ============================================================================
// 6. 공개 오케스트레이션 API: 부트스트랩 · 일별 2단계 정산/봉인 · 증인 영수증 기록
// ============================================================================

export interface BootstrapForwardPaperRunParams {
  readonly ledgerDir: string;
  readonly runId: string;
  readonly startedDate: string; // T_0 ('YYYY-MM-DD' 또는 'YYYYMMDD')
  readonly recordedAtIso: string;
  readonly configInput?: AlphaForwardPaperConfigInput;
  /** T_0 부트스트랩 직후 당일(stepIndex=0) T_1 주문서까지 즉시 봉인할 경우 일봉 데이터를 함께 전달한다. */
  readonly initialSymbolsByCode?: ReadonlyMap<string, ForwardSymbolBarBundle>;
  /** 사전 등록된 AI Alpha 3트랙(`krx_stock_s`, `krx_etf_e`, `dual_ab`)의 T_0 무주문 목표 비중(선택). */
  readonly aiAlphaIntents?: Readonly<
    Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackIntent>>
  >;
  /** PR #510 MJ-1 / PR #512 R2-2: 전달된 AI Alpha 스냅샷의 기준일(`YYYY-MM-DD`). `startedDate`와 일치해야 한다. */
  readonly aiAlphaAsOfDate?: string;
  /** PR #512 MN-1b: 봉인 원천 `latest-scores.json` 전체 내용(`ledgerRef` 제외 정본)의 Canonical JSON SHA-256(64hex). */
  readonly aiAlphaSnapshotSha256?: string;
  /** PR #512 §1-1: 상류 AI 스냅샷 격리/누락으로 당일 AI 인텐트를 보유 유지(`null`) 봉인하는 명시적 격리 사유. */
  readonly aiAlphaQuarantineReason?: string;
  readonly corporateActions?: ForwardCorporateActionBundle;
  readonly exchangeNotice?: ExchangeNotice;
  readonly allowHistoricalReplayYears?: boolean;
}

export interface BootstrapForwardPaperRunResult {
  readonly paths: ForwardLedgerPaths;
  readonly runId: string;
  readonly startedDate: string;
  readonly frozenConfig: FrozenAlphaForwardPaperConfig;
  readonly configFreezeSha256: string;
  readonly bootstrapRecord: ForwardChainRecord<'RUN_BOOTSTRAPPED'>;
  readonly initialIntentRecord: ForwardChainRecord<'INTENT_SEALED'> | null;
}

/**
 * 모의 전진 검증 신규 런을 부트스트랩(`RUN_BOOTSTRAPPED`)하고 설정을 `configFreezeSha256`으로 영구 동결한다.
 */
export function bootstrapForwardPaperRun(
  params: BootstrapForwardPaperRunParams,
): BootstrapForwardPaperRunResult {
  const paths = resolveSafeForwardLedgerPaths(params.ledgerDir, { ensureDir: true });
  const existing = loadVerifiedForwardChainOrThrow(params.ledgerDir);
  if (existing.recordCount > 0) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      `이미 초기화된 정본 체인(${existing.recordCount}건)이 존재합니다. 새 런은 별도 디렉터리에 생성하세요.`,
    );
  }

  const startedIso = toIsoCalendarDate(params.startedDate, 'startedDate');
  const { config: frozenConfig, configFreezeSha256 } = freezeAlphaForwardPaperConfig(
    params.configInput,
  );

  // T_0 KRX 거래일 유효성 선검증
  computeForwardKrxStepClock({
    t0Date: startedIso,
    signalDate: startedIso,
    rebalanceEveryTradingDays: frozenConfig.rebalanceEveryTradingDays,
    phaseOffset: frozenConfig.phaseOffset,
    exchangeNotice: params.exchangeNotice,
    allowHistoricalReplayYears: params.allowHistoricalReplayYears,
  });

  const initialPortfolios5bp = buildInitialPortfolioMap(5, frozenConfig);
  const initialPortfolios10bp = buildInitialPortfolioMap(10, frozenConfig);

  const bootstrapRecord = buildSignedChainRecord({
    seq: 1,
    runId: params.runId,
    recordType: 'RUN_BOOTSTRAPPED',
    recordedAtIso: params.recordedAtIso,
    configFreezeSha256,
    prevRecordSha256: FORWARD_CHAIN_GENESIS_PREV_SHA256,
    payload: {
      startedDate: startedIso,
      frozenConfig,
      initialPortfolios5bp,
      initialPortfolios10bp,
    },
  });
  appendForwardChainRecord(paths, bootstrapRecord);

  let initialIntentRecord: ForwardChainRecord<'INTENT_SEALED'> | null = null;
  if (params.initialSymbolsByCode) {
    const stepRes = stepForwardPaperDay({
      ledgerDir: params.ledgerDir,
      evalDate: startedIso,
      recordedAtIso: params.recordedAtIso,
      symbolsByCode: params.initialSymbolsByCode,
      corporateActions: params.corporateActions,
      expectedConfig: frozenConfig,
      exchangeNotice: params.exchangeNotice,
      allowHistoricalReplayYears: params.allowHistoricalReplayYears,
      ...(params.aiAlphaIntents ? { aiAlphaIntents: params.aiAlphaIntents } : {}),
      ...(params.aiAlphaAsOfDate !== undefined ? { aiAlphaAsOfDate: params.aiAlphaAsOfDate } : {}),
      ...(params.aiAlphaSnapshotSha256 !== undefined
        ? { aiAlphaSnapshotSha256: params.aiAlphaSnapshotSha256 }
        : {}),
      ...(params.aiAlphaQuarantineReason !== undefined
        ? { aiAlphaQuarantineReason: params.aiAlphaQuarantineReason }
        : {}),
    });
    if (stepRes.status === 'CORP_ACTION_PENDING') {
      throw new ForwardPaperError(
        'CORP_ACTION_PENDING',
        `부트스트랩 T_0(${startedIso}) 시점에 미검증 기업행위가 감지되었습니다.`,
        stepRes.pendingCorporateActions,
      );
    }
    initialIntentRecord = stepRes.intentRecord;
  }

  return {
    paths,
    runId: params.runId,
    startedDate: startedIso,
    frozenConfig,
    configFreezeSha256,
    bootstrapRecord,
    initialIntentRecord,
  };
}

export interface StepForwardPaperDayParams {
  readonly ledgerDir: string;
  readonly evalDate: string; // 'YYYY-MM-DD' 또는 'YYYYMMDD'
  readonly recordedAtIso: string;
  readonly symbolsByCode: ReadonlyMap<string, ForwardSymbolBarBundle>;
  readonly corporateActions?: ForwardCorporateActionBundle;
  /** 전달 시 원장의 `configFreezeSha256`과 1비트라도 다르면 즉시 `CONFIG_FREEZE_MISMATCH`로 거부한다. */
  readonly expectedConfig?: FrozenAlphaForwardPaperConfig | AlphaForwardPaperConfigInput;
  readonly expectedConfigFreezeSha256?: string;
  readonly exchangeNotice?: ExchangeNotice;
  readonly allowHistoricalReplayYears?: boolean;
  /**
   * `C1` 미검증 기업행위가 마감(`targetExecDate 08:00 KST`)을 넘겨서도 미큐레이션일 때
   * 해당 의심 종목을 직전 정상 종가로 영속 동결(`pendingCorporateActionHolds`)한 채 `MISSED_SEAL_HOLD` 경로로 전환할지 여부 (기본 `false` = 즉시 `CORP_ACTION_PENDING` 보류).
   */
  readonly forceMissedSealHoldOnPendingDeadlineExceeded?: boolean;
  /**
   * B-1: 다일 배치 누락 후 순차 catch-up 시 이미 봉인 마감(`nextTradingDay 08:00 KST`)이 지난 중간 누락 거래일에 대해
   * 사후 소급 신호 봉인(`INTENT_SEALED`)을 생략하고 당일 기업행위·배당·정산만 확정할지 여부.
   */
  readonly skipIntentSeal?: boolean;
  /**
   * M-2: 오프라인 수정주가 단일 캐시 리플레이 전용 호가 반올림 허용 오차(1호가+2원) 활성 여부 (기본 `false` = 실전 이중 시계열 엄격 모드).
   */
  readonly adjustedConflatedReplayTolerance?: boolean;
  /**
   * m5: 정본 JSONL 미완결 절단 꼬리 자동 검역 허용 여부 (기본 `false` = 읽기 전용 엄격 검사, 절단 꼬리 발견 시 `TRUNCATED_TAIL_DETECTED`).
   */
  readonly quarantineTruncatedTail?: boolean;
  /** 봉인 직후 외부 타임스탬프 증인 게시 결과 (선택). */
  readonly witnessOutcome?:
    | { readonly status: 'anchored'; readonly witnessReceiptId: string; readonly anchoredAtIso?: string }
    | { readonly status: 'missing'; readonly failureReason: string };
  /** 사전 등록된 AI Alpha 3트랙 무주문 전진검증 목표 비중(당일 종가 기준, 미등록 시 생략). */
  readonly aiAlphaIntents?: Readonly<
    Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackIntent>>
  >;
  /** PR #510 MJ-1 / PR #512 R2-2: 전달된 AI Alpha 스냅샷의 기준일(`YYYY-MM-DD`). AI 트랙 등록 시 필수이며 `evalDate`와 일치해야 한다. */
  readonly aiAlphaAsOfDate?: string;
  /** PR #512 MN-1b: 봉인 원천 `latest-scores.json` 전체 내용(`ledgerRef` 제외 정본)의 Canonical JSON SHA-256(64hex). */
  readonly aiAlphaSnapshotSha256?: string;
  /** PR #512 §1-1: 상류 AI 스냅샷 격리/누락으로 당일 AI 인텐트를 보유 유지(`null`) 봉인하는 명시적 격리 사유. */
  readonly aiAlphaQuarantineReason?: string;
}

export interface StepForwardPaperDayResult {
  readonly status:
    | 'IDEMPOTENT_NOOP'
    | 'CORP_ACTION_PENDING'
    | 'SEALED_T0_INTENT'
    | 'SETTLED_AND_SEALED'
    | 'SETTLED_AND_HALTED'
    | 'SETTLED_AND_PAUSED'
    | 'COMPLETED_244D';
  readonly evalDate: string;
  readonly stepIndex: number | null;
  readonly settlementMode: 'none' | 'normal' | 'missed_seal_hold';
  readonly pendingCorporateActions: readonly UnverifiedCorporateActionSuspect[];
  readonly pendingCorporateActionHolds?: readonly PendingCorporateActionHold[];
  readonly quarantinedUniverseSuspects?: readonly UnverifiedCorporateActionSuspect[];
  readonly inputBarsSnapshotSha256: string | null;
  readonly settlementRecord: ForwardChainRecord<'SETTLEMENT_SEALED'> | null;
  readonly intentRecord: ForwardChainRecord<'INTENT_SEALED'> | null;
  readonly gateSummary: ForwardGateEvaluationSummary | null;
}

function isFrozenConfigObject(
  val: FrozenAlphaForwardPaperConfig | AlphaForwardPaperConfigInput,
): val is FrozenAlphaForwardPaperConfig {
  return 'predictionBandCaveatNote' in val && 'configFreezeSha256' in val === false && Array.isArray(val.slippageTiersBps);
}

function collectBlockingCodesForDay(
  cfg: FrozenAlphaForwardPaperConfig,
  state: ReconstructedForwardChainState,
  evalIso: string,
  extraAiIntents?: Readonly<Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackIntent>>>,
): Set<string> {
  const blocking = new Set<string>([cfg.bm1Code, cfg.bm2Code]);
  for (const holdCode of state.pendingCorporateActionHolds.keys()) {
    blocking.add(holdCode);
  }
  const activeTierSet = new Set<ForwardSlippageBps>(cfg.slippageTiersBps);
  const tierMaps: Array<Readonly<Record<ForwardActualPortfolioId, ForwardPortfolioLedgerState>>> = [];
  if (activeTierSet.has(5)) tierMaps.push(state.portfolios5bp);
  if (activeTierSet.has(10)) tierMaps.push(state.portfolios10bp);

  for (const map of tierMaps) {
    for (const pid of FORWARD_ACTUAL_PORTFOLIO_IDS) {
      const ledger = map[pid];
      for (const [code, pos] of Object.entries(ledger.positions)) {
        if (pos.qty > 0) blocking.add(code);
      }
      for (const item of ledger.receivableDividends) {
        blocking.add(item.code);
      }
      for (const exitCode of ledger.pendingFullExitCodes) {
        blocking.add(exitCode);
      }
      for (const defCode of Object.keys(ledger.deferredSellQtyByCode)) {
        blocking.add(defCode);
      }
    }
  }

  // PR #512 M1 & MN-4: 트랙 E 보류·이월 여부나 활성 티어 구성과 무관하게 aiAlphaPortfolios5bp/10bp에 남아 있는 모든 활성 보유 종목(qty > 0)을 결속한다.
  for (const aiMap of [state.aiAlphaPortfolios5bp, state.aiAlphaPortfolios10bp]) {
    if (!aiMap) continue;
    for (const aiLedger of Object.values(aiMap)) {
      if (!aiLedger) continue;
      for (const [code, pos] of Object.entries(aiLedger.positions)) {
        if (pos && Number.isFinite(pos.qty) && pos.qty > 0) blocking.add(code);
      }
    }
  }

  if (
    state.latestUnsettledIntent &&
    state.latestUnsettledIntent.payload.targetExecDate === evalIso
  ) {
    const t = state.latestUnsettledIntent.payload.targets;
    for (const weightMap of [
      t.sleeveA,
      t.sleeveBPension,
      t.shadowBFull,
      t.shadowIrp70,
      t.shadowATop3,
    ]) {
      if (!weightMap) continue;
      for (const [code, w] of Object.entries(weightMap)) {
        if (Number.isFinite(w) && w > 1e-6) {
          blocking.add(code);
        }
      }
    }
    const aiTargets = state.latestUnsettledIntent.payload.aiAlphaIntents;
    if (aiTargets) {
      for (const intent of Object.values(aiTargets)) {
        const weightMap = intent?.targetWeights;
        if (!weightMap) continue;
        for (const [code, w] of Object.entries(weightMap)) {
          if (Number.isFinite(w) && w > 0) {
            blocking.add(code);
          }
        }
      }
    }
  }

  // 당일(evalIso) 신규 봉인 예정 AI 목표 종목(w > 0)은 외부 스냅샷 주입 비중이므로 미검증 기업행위 감지 시 오염된 주문서 봉인을 차단(CORP_ACTION_PENDING)한다.
  if (extraAiIntents) {
    for (const intent of Object.values(extraAiIntents)) {
      const weightMap = intent?.targetWeights;
      if (!weightMap) continue;
      for (const [code, w] of Object.entries(weightMap)) {
        if (Number.isFinite(w) && w > 0) {
          blocking.add(code);
        }
      }
    }
  }
  return blocking;
}

/**
 * 일별 장후(`>= 18:15 KST`) 2단계 정산·봉인 엔진 실행기:
 * - 0단계: 해시 체인·동결 설정 검증, `B-1` 평가일 단조 연속성 강제, 멱등성 확인, `B-2` 영속 보류 상태 복원·해소 판정, `C1`·`m8` 미검증 기업행위 Fail-Closed 가드
 * - 1단계 (`evalDate > T_0`): 미상장 신주 해제(`n4`·`m2`), 배당 발생·입금, verified 기업행위 적용(`CORP_ACTION_APPLIED`),
 *          전일 봉인 주문서 시가 정산(또는 누락 시 `MISSED_SEAL_HOLD`), 킬스위치·불변식 판정, `SETTLEMENT_SEALED` 봉인
 * - 2단계 (`active` 유지 및 `!skipIntentSeal` 시): `B1` KRX 달력 `stepIndex` 기반 익일 목표 비중 산출 및 `INTENT_SEALED` 봉인(+외부 증인 상태 기록)
 */
export function stepForwardPaperDay(
  params: StepForwardPaperDayParams,
): StepForwardPaperDayResult {
  const paths = resolveSafeForwardLedgerPaths(params.ledgerDir, { ensureDir: true });
  const evalIso = toIsoCalendarDate(params.evalDate, 'evalDate');
  const evalYmd = toCompactYmd(evalIso);

  let expectedSha = params.expectedConfigFreezeSha256;
  if (!expectedSha && params.expectedConfig) {
    expectedSha = isFrozenConfigObject(params.expectedConfig)
      ? canonicalJsonSha256(params.expectedConfig)
      : freezeAlphaForwardPaperConfig(params.expectedConfig).configFreezeSha256;
  }

  const verified = loadVerifiedForwardChainOrThrow(params.ledgerDir, {
    expectedConfigFreezeSha256: expectedSha,
    quarantineTruncatedTail: params.quarantineTruncatedTail ?? false,
  });
  const state = verified.state;
  if (!state) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      '부트스트랩되지 않은 빈 원장입니다. 먼저 bootstrapForwardPaperRun을 실행하세요.',
    );
  }
  if (expectedSha) {
    assertFrozenConfigMatches(state.configFreezeSha256, expectedSha);
  }

  if (state.status === 'halted_kill_switch') {
    throw new ForwardPaperError(
      'CHAIN_ALREADY_HALTED',
      `원장이 이미 킬스위치로 영구 정지되었습니다(${state.haltReason ?? 'HALTED'}).`,
    );
  }
  if (state.status === 'completed_244d') {
    return {
      status: 'COMPLETED_244D',
      evalDate: evalIso,
      stepIndex: state.latestStepIndex,
      settlementMode: 'none',
      pendingCorporateActions: [],
      pendingCorporateActionHolds: Array.from(state.pendingCorporateActionHolds.values()),
      quarantinedUniverseSuspects: [],
      inputBarsSnapshotSha256: null,
      settlementRecord: null,
      intentRecord: null,
      gateSummary: state.latestGateSummary,
    };
  }
  if (state.status === 'paused_ops_inspection' || state.status === 'paused_witness_outage') {
    throw new ForwardPaperError(
      'CHAIN_ALREADY_HALTED',
      `원장이 운영 점검 보류 상태입니다(${state.haltReason ?? state.status}).`,
    );
  }

  const cfg = state.frozenConfig;
  const prevAiSleeveWeights = extractLastActiveAiSleeveWeights(verified.records);
  // Phase 0 사전 검증: 잘못된 AI Alpha 인텐트가 정산 레코드(SETTLEMENT_SEALED) 기록 후 실패하지 않도록 먼저 검증한다.
  const prevalidatedAiAlphaSeal =
    params.skipIntentSeal === true
      ? undefined
      : validateAndNormalizeAiAlphaIntentsForSeal({
          registeredTracks: cfg.aiAlphaTracks,
          rawIntents: params.aiAlphaIntents,
          signalDateIso: evalIso,
          expectedAsOfDate: params.aiAlphaAsOfDate,
          snapshotSha256: params.aiAlphaSnapshotSha256,
          quarantineReason: params.aiAlphaQuarantineReason,
          prevSleeveWeights: prevAiSleeveWeights,
        });
  const prevalidatedAiAlphaIntents = prevalidatedAiAlphaSeal?.intents;
  const clock = computeForwardKrxStepClock({
    t0Date: state.startedDate,
    signalDate: evalIso,
    rebalanceEveryTradingDays: cfg.rebalanceEveryTradingDays,
    phaseOffset: cfg.phaseOffset,
    exchangeNotice: params.exchangeNotice,
    allowHistoricalReplayYears: params.allowHistoricalReplayYears,
  });

  // 0-a) B-1 평가일 단조 연속성 가드 + 멱등성 확인
  const needsSettlementToday = compareAsciiLex(evalIso, state.startedDate) > 0;
  const lastSettledIso = state.lastSettledExecDate;

  if (lastSettledIso === null) {
    if (evalIso === state.startedDate) {
      if (state.sealedSignalDates.has(evalIso) || params.skipIntentSeal === true) {
        return {
          status: 'IDEMPOTENT_NOOP',
          evalDate: evalIso,
          stepIndex: clock.stepIndex,
          settlementMode: 'none',
          pendingCorporateActions: [],
          pendingCorporateActionHolds: [],
          quarantinedUniverseSuspects: [],
          inputBarsSnapshotSha256: null,
          settlementRecord: null,
          intentRecord: null,
          gateSummary: state.latestGateSummary,
        };
      }
    } else {
      const expectedFirstExecIso = resolveNextKrxTradingDate(state.startedDate, {
        allowHistoricalReplayYears: params.allowHistoricalReplayYears,
      });
      if (evalIso !== expectedFirstExecIso) {
        throw new ForwardPaperError(
          'OUT_OF_ORDER_EVAL_DATE',
          `평가일 단조 연속성 위반: 시작일(${state.startedDate}) 다음 첫 정산 거래일(${expectedFirstExecIso}) 대신 '${evalIso}'가 호출되었습니다. 다일 누락 복구는 catchUpForwardPaperThroughDate를 사용하세요.`,
          {
            startedDate: state.startedDate,
            expectedNextDate: expectedFirstExecIso,
            actualEvalDate: evalIso,
          },
        );
      }
    }
  } else {
    const cmpWithLastSettled = compareAsciiLex(evalIso, lastSettledIso);
    if (cmpWithLastSettled < 0) {
      throw new ForwardPaperError(
        'OUT_OF_ORDER_EVAL_DATE',
        `평가일 역순 호출 거부: 이미 '${lastSettledIso}'까지 정산된 원장에 과거 날짜('${evalIso}')를 실행할 수 없습니다.`,
        { lastSettledDate: lastSettledIso, actualEvalDate: evalIso },
      );
    }
    if (cmpWithLastSettled === 0) {
      if (state.sealedSignalDates.has(evalIso) || params.skipIntentSeal === true) {
        return {
          status: 'IDEMPOTENT_NOOP',
          evalDate: evalIso,
          stepIndex: clock.stepIndex,
          settlementMode: 'none',
          pendingCorporateActions: [],
          pendingCorporateActionHolds: Array.from(state.pendingCorporateActionHolds.values()),
          quarantinedUniverseSuspects: [],
          inputBarsSnapshotSha256: null,
          settlementRecord: null,
          intentRecord: null,
          gateSummary: state.latestGateSummary,
        };
      }
    } else {
      const expectedNextIso = resolveNextKrxTradingDate(lastSettledIso, {
        allowHistoricalReplayYears: params.allowHistoricalReplayYears,
      });
      if (evalIso !== expectedNextIso) {
        throw new ForwardPaperError(
          'OUT_OF_ORDER_EVAL_DATE',
          `평가일 단조 연속성 위반: 마지막 정산일(${lastSettledIso}) 다음 KRX 거래일(${expectedNextIso}) 대신 '${evalIso}'가 호출되었습니다. 다일 누락 복구는 catchUpForwardPaperThroughDate를 사용하세요.`,
          {
            lastSettledDate: lastSettledIso,
            expectedNextDate: expectedNextIso,
            actualEvalDate: evalIso,
          },
        );
      }
    }
  }

  // 0-b) B-2 기존 영속 보류 종목(pendingCorporateActionHolds) 사후 큐레이션 해소 판정 + C1·m8 미검증 기업행위 가드
  const activeStdEvents = resolveActiveCorporateActionEvents(
    params.corporateActions?.verifiedEvents ?? [],
    { asOf: evalIso, enforceAnnounceLeExDate: false },
  );
  const activeAuxEvents = resolveActiveVerifiedAuxEvents(
    params.corporateActions?.auxEvents,
    evalIso,
  );

  const activeHolds = new Map<string, PendingCorporateActionHold>(
    state.pendingCorporateActionHolds,
  );
  const preStepAppliedEventIds = new Set<string>(state.appliedCorporateActionEventIds);
  const appliedEventIds = new Set<string>(state.appliedCorporateActionEventIds);
  const releasingHoldCodes = new Set<string>();
  const releasingMergerExtinguishedCodes = new Set<string>();
  const postReleaseRefRawCloseByCode = new Map<string, number>();
  const clearedAnomalyYmdByCode = new Map<string, string>();
  const holdReleaseMismatchSuspects: UnverifiedCorporateActionSuspect[] = [];
  const validatedClearancesByCode = new Map<
    string,
    {
      readonly event: ForwardHoldClearanceAuxEvent;
      readonly detectedDate: string;
      readonly reason: string;
      readonly approvedBy: string;
    }
  >();

  for (const [holdCode, hold] of Array.from(activeHolds.entries())) {
    const candidateClearances = activeAuxEvents.filter(
      (ev): ev is ForwardHoldClearanceAuxEvent =>
        isHoldClearanceAuxEvent(ev) &&
        ev.code === holdCode &&
        !appliedEventIds.has(ev.eventId) &&
        compareAsciiLex(ev.exDate, evalIso) <= 0,
    );
    const candidatePriceStd = activeStdEvents.filter(
      (ev) =>
        ev.code === holdCode &&
        ev.eventType !== 'cash_dividend' &&
        !appliedEventIds.has(ev.eventId) &&
        compareAsciiLex(hold.detectedDate, ev.exDate) <= 0 &&
        compareAsciiLex(ev.exDate, evalIso) <= 0,
    );
    const candidateAux = activeAuxEvents.filter(
      (ev) =>
        ev.code === holdCode &&
        ev.eventType !== 'share_listing_or_pay_schedule' &&
        !isHoldClearanceAuxEvent(ev) &&
        !appliedEventIds.has(ev.eventId) &&
        compareAsciiLex(hold.detectedDate, ev.exDate) <= 0 &&
        compareAsciiLex(ev.exDate, evalIso) <= 0,
    );

    const bundle = params.symbolsByCode.get(holdCode);
    const todayRaw = bundle ? findBarOnYmd(bundle.rawBars, evalYmd) : null;

    if (candidateClearances.length > 0) {
      let clearanceMatched = false;
      for (const cl of candidateClearances) {
        const val = validateHoldClearanceAuxEvent(cl);
        if (!val.valid) {
          holdReleaseMismatchSuspects.push({
            code: holdCode,
            evalDate: evalIso,
            trigger: 'VERIFIED_EVENT_FACTOR_MISMATCH',
            prevRawClose: hold.frozenRawClose,
            todayRawOpen: todayRaw?.open ?? 0,
            todayRawClose: todayRaw?.close ?? 0,
            effectiveBasePrice: null,
            lowerLimit: null,
            upperLimit: null,
            prevAdjOverRaw: null,
            currAdjOverRaw: null,
            detail: val.detail,
          });
          continue;
        }
        if (val.detectedIso !== hold.detectedDate) {
          holdReleaseMismatchSuspects.push({
            code: holdCode,
            evalDate: evalIso,
            trigger: 'VERIFIED_EVENT_FACTOR_MISMATCH',
            prevRawClose: hold.frozenRawClose,
            todayRawOpen: todayRaw?.open ?? 0,
            todayRawClose: todayRaw?.close ?? 0,
            effectiveBasePrice: null,
            lowerLimit: null,
            upperLimit: null,
            prevAdjOverRaw: null,
            currAdjOverRaw: null,
            detail: `오탐 해제 보조 이벤트(${cl.eventId})의 detectedDate('${val.detectedIso}')가 원장 동결 감지일('${hold.detectedDate}')과 불일치합니다.`,
          });
          continue;
        }
        // M-1: 정량 계수(adjusted/raw) 및 원시 가격제한폭 연속성 교차검증 (실제 분할 오해제 원천 차단)
        const quantCheck = verifyHoldClearanceQuantitativeIntegrity({
          eventId: cl.eventId,
          code: holdCode,
          evalIso,
          detectedIso: val.detectedIso,
          referenceRawClose: hold.frozenRawClose,
          bundle,
        });
        if (!quantCheck.ok) {
          holdReleaseMismatchSuspects.push({
            code: holdCode,
            evalDate: evalIso,
            trigger: 'VERIFIED_EVENT_FACTOR_MISMATCH',
            prevRawClose: hold.frozenRawClose,
            todayRawOpen: todayRaw?.open ?? 0,
            todayRawClose: todayRaw?.close ?? 0,
            effectiveBasePrice: hold.frozenRawClose,
            lowerLimit: quantCheck.lowerLimit,
            upperLimit: quantCheck.upperLimit,
            prevAdjOverRaw: quantCheck.prevAdjOverRaw,
            currAdjOverRaw: quantCheck.currAdjOverRaw,
            detail: quantCheck.detail,
          });
          continue;
        }
        validatedClearancesByCode.set(holdCode, {
          event: cl,
          detectedDate: val.detectedIso,
          reason: val.reason,
          approvedBy: val.approvedBy,
        });
        postReleaseRefRawCloseByCode.set(holdCode, quantCheck.latestValidPostHoldClose);
        clearedAnomalyYmdByCode.set(holdCode, toCompactYmd(val.detectedIso));
        releasingHoldCodes.add(holdCode);
        clearanceMatched = true;
      }
      if (clearanceMatched && candidatePriceStd.length === 0 && candidateAux.length === 0) {
        continue;
      }
    }

    if (candidatePriceStd.length === 0 && candidateAux.length === 0) {
      // 아직 사후 큐레이션이 등록되지 않았으므로 오늘도 매매 차단 + frozenRawClose 평가 동결을 그대로 유지한다.
      continue;
    }

    const isEtf = (bundle?.instrumentKind ?? 'stock') === 'etf';
    let releaseValid = true;
    let computedPostStdRefClose: number | null = null;

    if (candidatePriceStd.length > 0) {
      const distinctExDates = Array.from(
        new Set(candidatePriceStd.map((e) => e.exDate)),
      ).sort(compareAsciiLex);
      let runningBase = hold.frozenRawClose;

      for (const exIso of distinctExDates) {
        const baseRes = computeExDateBasePrice({
          events: candidatePriceStd,
          code: holdCode,
          tradeDate: exIso,
          asOf: evalIso,
          prevRawClose: runningBase,
          isEtf,
        });
        if (!baseRes.ok) {
          releaseValid = false;
          holdReleaseMismatchSuspects.push({
            code: holdCode,
            evalDate: evalIso,
            trigger: 'EX_DATE_BASE_PRICE_UNRESOLVED',
            prevRawClose: hold.frozenRawClose,
            todayRawOpen: todayRaw?.open ?? 0,
            todayRawClose: todayRaw?.close ?? 0,
            effectiveBasePrice: null,
            lowerLimit: null,
            upperLimit: null,
            prevAdjOverRaw: null,
            currAdjOverRaw: null,
            detail: baseRes.detail,
          });
          break;
        }
        runningBase = baseRes.effectiveBasePrice;
        const exBar = bundle ? findBarOnYmd(bundle.rawBars, toCompactYmd(exIso)) : null;
        if (exBar && isTradableDailyBar(exBar)) {
          const { lowerLimit, upperLimit } = computeKrxPriceLimits(runningBase, isEtf);
          const lowerSlack =
            params.adjustedConflatedReplayTolerance === true
              ? krxTickSize(lowerLimit, isEtf) + 2
              : 0;
          const upperSlack =
            params.adjustedConflatedReplayTolerance === true
              ? krxTickSize(upperLimit, isEtf) + 2
              : 0;
          if (
            exBar.open < lowerLimit - lowerSlack - 1e-9 ||
            exBar.open > upperLimit + upperSlack + 1e-9
          ) {
            releaseValid = false;
            holdReleaseMismatchSuspects.push({
              code: holdCode,
              evalDate: evalIso,
              trigger: 'VERIFIED_EVENT_FACTOR_MISMATCH',
              prevRawClose: hold.frozenRawClose,
              todayRawOpen: exBar.open,
              todayRawClose: exBar.close,
              effectiveBasePrice: runningBase,
              lowerLimit,
              upperLimit,
              prevAdjOverRaw: null,
              currAdjOverRaw: null,
              detail: `사후 큐레이션된 이벤트 기준가(${runningBase})의 KRX 가격제한폭[${lowerLimit}, ${upperLimit}]과 권리락일(${exIso}) Open_raw(${exBar.open})가 불일치합니다.`,
            });
            break;
          }
        }
      }

      if (releaseValid && bundle) {
        const lastExYmd = toCompactYmd(distinctExDates[distinctExDates.length - 1]!);
        const lastPostExPrevBar = findLastTradableBarStrictlyBeforeYmd(
          bundle.rawBars,
          evalYmd,
        );
        if (lastPostExPrevBar && lastPostExPrevBar.date >= lastExYmd) {
          computedPostStdRefClose = lastPostExPrevBar.close;
        }
      }

      if (releaseValid && bundle && todayRaw && todayRaw.close > 0) {
        const preHoldRaw = findLastTradableBarStrictlyBeforeYmd(
          bundle.rawBars,
          toCompactYmd(hold.detectedDate),
        );
        const preHoldAdj = preHoldRaw
          ? findBarOnYmd(bundle.adjustedBars, preHoldRaw.date)
          : null;
        const todayAdj = findBarOnYmd(bundle.adjustedBars, evalYmd);
        if (preHoldRaw && preHoldAdj && preHoldAdj.close > 0 && todayAdj && todayAdj.close > 0) {
          const prevFactor = preHoldAdj.close / preHoldRaw.close;
          const currFactor = todayAdj.close / todayRaw.close;
          const observedBackwardRatio = prevFactor / currFactor;
          let expectedRatio = 1;
          for (const ev of candidatePriceStd) {
            expectedRatio *= ev.ratioNum / ev.ratioDen;
          }
          const relErr =
            Math.abs(observedBackwardRatio - expectedRatio) / Math.max(1e-9, expectedRatio);
          if (Math.abs(currFactor / prevFactor - 1) > CORPORATE_ACTION_CROSS_CHECK_REL_TOL && relErr > 0.02) {
            releaseValid = false;
            holdReleaseMismatchSuspects.push({
              code: holdCode,
              evalDate: evalIso,
              trigger: 'VERIFIED_EVENT_FACTOR_MISMATCH',
              prevRawClose: hold.frozenRawClose,
              todayRawOpen: todayRaw.open,
              todayRawClose: todayRaw.close,
              effectiveBasePrice: runningBase,
              lowerLimit: null,
              upperLimit: null,
              prevAdjOverRaw: prevFactor,
              currAdjOverRaw: currFactor,
              detail: `사후 큐레이션 이벤트 비율(${expectedRatio.toFixed(6)})과 누적 adjusted/raw 비율(${observedBackwardRatio.toFixed(6)})이 불일치합니다.`,
            });
          }
        }
      }
    }

    for (const aux of candidateAux) {
      if (aux.eventType === 'merger_terms') {
        const survBundle = params.symbolsByCode.get(aux.survivingCode);
        const survExBar = survBundle
          ? (findBarOnYmd(survBundle.rawBars, toCompactYmd(aux.exDate)) ??
            findBarOnYmd(survBundle.rawBars, evalYmd))
          : null;
        const survBase =
          aux.survivingBasePriceWon ?? survExBar?.open ?? survExBar?.close ?? null;
        if (survBase === null || !Number.isFinite(survBase) || survBase <= 0) {
          releaseValid = false;
          holdReleaseMismatchSuspects.push({
            code: holdCode,
            evalDate: evalIso,
            trigger: 'EX_DATE_BASE_PRICE_UNRESOLVED',
            prevRawClose: hold.frozenRawClose,
            todayRawOpen: todayRaw?.open ?? 0,
            todayRawClose: todayRaw?.close ?? 0,
            effectiveBasePrice: null,
            lowerLimit: null,
            upperLimit: null,
            prevAdjOverRaw: null,
            currAdjOverRaw: null,
            detail: `사후 큐레이션 합병(${holdCode} -> ${aux.survivingCode}) 존속법인의 기준가가 누락되었습니다.`,
          });
        } else if (compareAsciiLex(aux.exDate, evalIso) < 0) {
          releasingMergerExtinguishedCodes.add(holdCode);
        }
      }
    }

    if (releaseValid) {
      releasingHoldCodes.add(holdCode);
      if (computedPostStdRefClose !== null && computedPostStdRefClose > 0) {
        postReleaseRefRawCloseByCode.set(holdCode, computedPostStdRefClose);
      }
    }
  }

  const trackedCodes = collectTrackedUniverseCodes(cfg, state, prevalidatedAiAlphaIntents);
  const c1InspectCodes = new Set<string>();
  for (const c of trackedCodes) {
    if (
      (!activeHolds.has(c) || releasingHoldCodes.has(c)) &&
      !releasingMergerExtinguishedCodes.has(c)
    ) {
      c1InspectCodes.add(c);
    }
  }
  const heldLastRawCloseByCode = collectHeldLastRawCloses(state);
  for (const [releasedCode, postRefClose] of postReleaseRefRawCloseByCode.entries()) {
    heldLastRawCloseByCode.set(releasedCode, postRefClose);
  }
  const rawDetectedTodaySuspects = detectUnverifiedCorporateActions({
    evalDate: evalIso,
    symbolsByCode: params.symbolsByCode,
    trackedCodes: c1InspectCodes,
    heldLastRawCloseByCode,
    appliedEventIds,
    clearedAnomalyYmdByCode,
    corporateActions: params.corporateActions,
    adjustedConflatedReplayTolerance: params.adjustedConflatedReplayTolerance,
  });

  // r1 & M-1: 당일(evalIso) C1 오탐에 대해 동일 detectedDate === evalIso의 유효한 오탐 해제 보조 이벤트가 등록된 경우에도
  // 필수 메타데이터 + 정량 계수·시세 교차검증을 통과할 때만 해제를 허용한다.
  const detectedTodaySuspects: UnverifiedCorporateActionSuspect[] = [];
  for (const s of rawDetectedTodaySuspects) {
    const sameDayClearances = activeAuxEvents.filter(
      (ev): ev is ForwardHoldClearanceAuxEvent =>
        isHoldClearanceAuxEvent(ev) &&
        ev.code === s.code &&
        !appliedEventIds.has(ev.eventId) &&
        compareAsciiLex(ev.exDate, evalIso) <= 0,
    );
    if (sameDayClearances.length === 0) {
      detectedTodaySuspects.push(s);
      continue;
    }
    let clearedToday = false;
    let invalidDetail: string | null = null;
    for (const cl of sameDayClearances) {
      const val = validateHoldClearanceAuxEvent(cl);
      if (!val.valid) {
        invalidDetail = val.detail;
        continue;
      }
      if (val.detectedIso === evalIso) {
        const quantCheck = verifyHoldClearanceQuantitativeIntegrity({
          eventId: cl.eventId,
          code: s.code,
          evalIso,
          detectedIso: val.detectedIso,
          referenceRawClose: s.prevRawClose,
          bundle: params.symbolsByCode.get(s.code),
        });
        if (!quantCheck.ok) {
          invalidDetail = quantCheck.detail;
          continue;
        }
        validatedClearancesByCode.set(s.code, {
          event: cl,
          detectedDate: val.detectedIso,
          reason: val.reason,
          approvedBy: val.approvedBy,
        });
        clearedToday = true;
      }
    }
    if (!clearedToday) {
      detectedTodaySuspects.push(
        invalidDetail ? { ...s, detail: `${s.detail} (${invalidDetail})` } : s,
      );
    }
  }

  // B-1 & r1 & m-1 정밀 방어:
  // - 실제 exDate 시점(시가 체결 전)에 미보유였던 과거 이벤트 백필은 오차단하지 않는다(r1).
  // - KRX 액면분할·병합 매매거래정지(volume = 0) 구간에 exDate가 위치하여 [exDate .. prevSettledAnchorIso] 동안
  //   연속 HALTED·무체결·무배당이었던 경우, 거래 재개일(evalIso) 1단계에서 정상 소급 적용되도록 허용한다(m-1).
  const prevSettledAnchorIso = lastSettledIso ?? state.startedDate;
  const lateUnappliedSuspects: UnverifiedCorporateActionSuspect[] = [];
  const deferredHaltedEligibleEventIds = new Set<string>();
  const blockingCodes = collectBlockingCodesForDay(cfg, state, evalIso, prevalidatedAiAlphaIntents);
  if (needsSettlementToday) {
    for (const ev of activeStdEvents) {
      if (
        !appliedEventIds.has(ev.eventId) &&
        !activeHolds.has(ev.code) &&
        compareAsciiLex(state.startedDate, ev.exDate) < 0 &&
        compareAsciiLex(ev.exDate, prevSettledAnchorIso) <= 0 &&
        wasCodeHeldEnteringExDate(verified.records, cfg, ev.code, ev.exDate)
      ) {
        const b = params.symbolsByCode.get(ev.code);
        if (
          wasCodeContinuouslyHaltedWithoutActivitySinceExDate({
            records: verified.records,
            cfg,
            code: ev.code,
            exDateIso: ev.exDate,
            throughSettledIso: prevSettledAnchorIso,
            bundle: b,
          })
        ) {
          deferredHaltedEligibleEventIds.add(ev.eventId);
          continue;
        }
        blockingCodes.add(ev.code);
        const tr = b ? findBarOnYmd(b.rawBars, evalYmd) : null;
        lateUnappliedSuspects.push({
          code: ev.code,
          evalDate: evalIso,
          trigger: 'VERIFIED_EVENT_FACTOR_MISMATCH',
          prevRawClose: heldLastRawCloseByCode.get(ev.code) ?? 0,
          todayRawOpen: tr?.open ?? 0,
          todayRawClose: tr?.close ?? 0,
          effectiveBasePrice: null,
          lowerLimit: null,
          upperLimit: null,
          prevAdjOverRaw: null,
          currAdjOverRaw: null,
          detail: `이미 정산 완료된 과거 구간(${ev.exDate} <= ${prevSettledAnchorIso})에 실제 보유 중이던 종목(${ev.code})의 미적용 verified 이벤트(${ev.eventId})가 발견되어 Fail-Closed 보류합니다.`,
        });
      }
    }
    for (const auxEv of activeAuxEvents) {
      if (
        auxEv.eventType !== 'share_listing_or_pay_schedule' &&
        !isHoldClearanceAuxEvent(auxEv) &&
        !appliedEventIds.has(auxEv.eventId) &&
        !activeHolds.has(auxEv.code) &&
        compareAsciiLex(state.startedDate, auxEv.exDate) < 0 &&
        compareAsciiLex(auxEv.exDate, prevSettledAnchorIso) <= 0 &&
        wasCodeHeldEnteringExDate(verified.records, cfg, auxEv.code, auxEv.exDate)
      ) {
        const b = params.symbolsByCode.get(auxEv.code);
        if (
          wasCodeContinuouslyHaltedWithoutActivitySinceExDate({
            records: verified.records,
            cfg,
            code: auxEv.code,
            exDateIso: auxEv.exDate,
            throughSettledIso: prevSettledAnchorIso,
            bundle: b,
          })
        ) {
          deferredHaltedEligibleEventIds.add(auxEv.eventId);
          continue;
        }
        blockingCodes.add(auxEv.code);
        const tr = b ? findBarOnYmd(b.rawBars, evalYmd) : null;
        lateUnappliedSuspects.push({
          code: auxEv.code,
          evalDate: evalIso,
          trigger: 'VERIFIED_EVENT_FACTOR_MISMATCH',
          prevRawClose: heldLastRawCloseByCode.get(auxEv.code) ?? 0,
          todayRawOpen: tr?.open ?? 0,
          todayRawClose: tr?.close ?? 0,
          effectiveBasePrice: null,
          lowerLimit: null,
          upperLimit: null,
          prevAdjOverRaw: null,
          currAdjOverRaw: null,
          detail: `이미 정산 완료된 과거 구간(${auxEv.exDate} <= ${prevSettledAnchorIso})에 실제 보유 중이던 종목(${auxEv.code})의 미적용 verified 보조 이벤트(${auxEv.eventId})가 발견되어 Fail-Closed 보류합니다.`,
        });
      }
    }
  }

  const allNewSuspects = [
    ...holdReleaseMismatchSuspects,
    ...lateUnappliedSuspects,
    ...detectedTodaySuspects,
  ];
  const blockingSuspects = allNewSuspects.filter((s) => blockingCodes.has(s.code));
  const quarantinedUniverseSuspects = detectedTodaySuspects.filter(
    (s) => !blockingCodes.has(s.code),
  );

  const forceHoldOnPending = params.forceMissedSealHoldOnPendingDeadlineExceeded === true;
  if (blockingSuspects.length > 0 && !forceHoldOnPending) {
    return {
      status: 'CORP_ACTION_PENDING',
      evalDate: evalIso,
      stepIndex: null,
      settlementMode: 'none',
      pendingCorporateActions: blockingSuspects,
      pendingCorporateActionHolds: Array.from(activeHolds.values()),
      quarantinedUniverseSuspects,
      inputBarsSnapshotSha256: null,
      settlementRecord: null,
      intentRecord: null,
      gateSummary: state.latestGateSummary,
    };
  }

  if (blockingSuspects.length > 0 && forceHoldOnPending) {
    for (const s of blockingSuspects) {
      if (!activeHolds.has(s.code)) {
        const frozenRawClose = heldLastRawCloseByCode.get(s.code) ?? s.prevRawClose;
        activeHolds.set(s.code, {
          code: s.code,
          detectedDate: evalIso,
          frozenRawClose,
          trigger: s.trigger,
          reason: s.detail,
        });
      }
      releasingHoldCodes.delete(s.code);
    }
  }

  // 체인 쓰기 커서 및 입력 일봉 스냅샷 지연 봉인 초기화
  let nextSeq = state.headSeq + 1;
  let prevSha = state.headSha256;
  const allRecords: ForwardChainRecord[] = [...verified.records];
  const barSnapshot = buildInputBarsSnapshotRecord({
    seq: nextSeq,
    runId: state.runId,
    asOfDate: evalIso,
    recordedAtIso: params.recordedAtIso,
    symbolsByCode: params.symbolsByCode,
    trackedCodes,
    corporateActions: params.corporateActions,
  });
  let barSnapshotAppended = false;

  const emitRecord = <T extends ForwardChainRecordType>(
    recordType: T,
    payload: ForwardChainPayloadByType[T],
  ): ForwardChainRecord<T> => {
    if (!barSnapshotAppended) {
      appendForwardBarSnapshotRecord(paths, barSnapshot);
      barSnapshotAppended = true;
    }
    const signed = buildSignedChainRecord({
      seq: nextSeq,
      runId: state.runId,
      recordType,
      recordedAtIso: params.recordedAtIso,
      configFreezeSha256: state.configFreezeSha256,
      prevRecordSha256: prevSha,
      payload,
    });
    appendForwardChainRecord(paths, signed);
    allRecords.push(signed);
    nextSeq += 1;
    prevSha = signed.recordSha256;
    return signed;
  };

  // m4 & r2: 마지막 SETTLEMENT_SEALED 이후 미완결 크래시로 남은 고아 사전 레코드는
  // 키뿐 아니라 정규화 payload 해시까지 재실행 결과와 일치하는지 대조(불일치 시 Fail-Closed)한다.
  const stagedPhase1Records: Array<{
    orphanKey: string;
    normalizedPayloadSha256: string;
    recordType: 'MISSED_SEAL_HOLD' | 'CORP_ACTION_APPLIED' | 'DIVIDEND_ACCRUED' | 'DIVIDEND_PAID';
    payload: ForwardChainPayloadByType['MISSED_SEAL_HOLD' | 'CORP_ACTION_APPLIED' | 'DIVIDEND_ACCRUED' | 'DIVIDEND_PAID'];
  }> = [];

  const stagePhase1Record = <
    T extends 'MISSED_SEAL_HOLD' | 'CORP_ACTION_APPLIED' | 'DIVIDEND_ACCRUED' | 'DIVIDEND_PAID',
  >(
    orphanKey: string,
    recordType: T,
    payload: ForwardChainPayloadByType[T],
  ): void => {
    const ident = computePreSettlementOrphanIdentity({ recordType, payload });
    stagedPhase1Records.push({
      orphanKey: ident?.orphanKey ?? orphanKey,
      normalizedPayloadSha256: ident?.normalizedPayloadSha256 ?? canonicalJsonSha256(payload),
      recordType,
      payload,
    });
  };

  // m7: 동결 설정의 cfg.slippageTiersBps 티어만 실제 가변 원장으로 실행
  const activeTiers = cfg.slippageTiersBps;
  const activeTierSet = new Set<ForwardSlippageBps>(activeTiers);
  const ledgers5bp = new Map<ForwardActualPortfolioId, MutableLedger>();
  const ledgers10bp = new Map<ForwardActualPortfolioId, MutableLedger>();
  for (const pid of FORWARD_ACTUAL_PORTFOLIO_IDS) {
    ledgers5bp.set(pid, cloneToMutableLedger(state.portfolios5bp[pid]));
    ledgers10bp.set(pid, cloneToMutableLedger(state.portfolios10bp[pid]));
  }
  const allMutableLedgers = (): MutableLedger[] => [
    ...activeTiers.flatMap((bps) =>
      FORWARD_ACTUAL_PORTFOLIO_IDS.map((pid) =>
        bps === 5 ? ledgers5bp.get(pid)! : ledgers10bp.get(pid)!,
      ),
    ),
  ];

  let settlementRecord: ForwardChainRecord<'SETTLEMENT_SEALED'> | null = null;
  let settlementMode: 'none' | 'normal' | 'missed_seal_hold' = 'none';
  let missedSealCount = state.missedSealCount;
  let latestGateSummary: ForwardGateEvaluationSummary | null = state.latestGateSummary;

  // =========================================================================
  // 1단계: 당일(`evalDate > T_0`) 기업행위·배당 적용 및 시가 정산
  // =========================================================================
  if (needsSettlementToday && !state.settledExecDates.has(evalIso)) {
    const scheduleAuxEvents = activeAuxEvents.filter(
      (ev): ev is ForwardShareScheduleAuxEvent =>
        ev.eventType === 'share_listing_or_pay_schedule',
    );

    const isEventEligibleToday = (code: string, exDate: string, eventId: string): boolean => {
      if (appliedEventIds.has(eventId)) return false;
      if (compareAsciiLex(exDate, evalIso) > 0) return false;
      if (deferredHaltedEligibleEventIds.has(eventId)) {
        return true;
      }
      if (releasingHoldCodes.has(code)) {
        const origHold = state.pendingCorporateActionHolds.get(code);
        if (origHold && compareAsciiLex(origHold.detectedDate, exDate) <= 0) {
          return true;
        }
      }
      if (activeHolds.has(code) && !releasingHoldCodes.has(code)) {
        return false;
      }
      return compareAsciiLex(prevSettledAnchorIso, exDate) < 0;
    };

    // 1-a) n4 & m2 신주 상장일(`listingDate <= evalIso`) 도래분 매도 잠금 자동 해제
    for (const m of allMutableLedgers()) {
      unlockMaturedShareLots(m, evalIso, scheduleAuxEvents);
    }

    // 1-b) 현금배당(`cash_dividend`) 및 ETF 분배금(`etf_distribution` -> `cash_dividend` 과세 매핑) 배당락일 미수 계상
    interface UnifiedDividendEvent {
      readonly eventId: string;
      readonly eventType: 'cash_dividend' | 'etf_distribution';
      readonly code: string;
      readonly exDate: string;
      readonly payDate: string;
      readonly dpsWon: number;
    }
    const unifiedDividends: UnifiedDividendEvent[] = [];
    for (const ev of activeStdEvents) {
      if (
        ev.eventType === 'cash_dividend' &&
        (ev.cashAmount ?? 0) > 0 &&
        isEventEligibleToday(ev.code, ev.exDate, ev.eventId)
      ) {
        const sched = scheduleAuxEvents.find(
          (s) =>
            s.relatedEventId === ev.eventId ||
            (s.code === ev.code && s.exDate === ev.exDate && Boolean(s.payDate)),
        );
        unifiedDividends.push({
          eventId: ev.eventId,
          eventType: 'cash_dividend',
          code: ev.code,
          exDate: ev.exDate,
          payDate: sched?.payDate ?? ev.exDate,
          dpsWon: ev.cashAmount!,
        });
      }
    }
    for (const ev of activeAuxEvents) {
      if (
        ev.eventType === 'etf_distribution' &&
        ev.cashAmount > 0 &&
        isEventEligibleToday(ev.code, ev.exDate, ev.eventId)
      ) {
        unifiedDividends.push({
          eventId: ev.eventId,
          eventType: 'etf_distribution',
          code: ev.code,
          exDate: ev.exDate,
          payDate: ev.payDate ?? ev.exDate,
          dpsWon: ev.cashAmount,
        });
      }
    }

    const yearKey = evalIso.slice(0, 4);
    for (const divEv of unifiedDividends) {
      const divYearKey = divEv.exDate.slice(0, 4);
      const accruedEntries: Array<DividendAccruedPayload['entries'][number]> = [];
      for (const m of allMutableLedgers()) {
        const pos = m.positions.get(divEv.code);
        if (!pos || pos.qty <= 0) continue;
        const grossDividendWon = Math.round(pos.qty * divEv.dpsWon);
        const isTaxableGeneral =
          m.accountTaxKind === 'general_15_4' || m.accountTaxKind === 'general_comp_38_5';
        const withheldTaxWon = isTaxableGeneral
          ? Math.round(grossDividendWon * cfg.generalDividendWithholdingRate)
          : 0;
        const netReceivableWon = grossDividendWon - withheldTaxWon;

        if (isTaxableGeneral && grossDividendWon > 0) {
          m.annualFinancialIncomeWon.set(
            divYearKey,
            (m.annualFinancialIncomeWon.get(divYearKey) ?? 0) + grossDividendWon,
          );
        }
        m.cumIncomeTaxWon += withheldTaxWon;
        m.receivableDivWon += netReceivableWon;
        m.receivableDividends.push({
          eventId: divEv.eventId,
          code: divEv.code,
          exDate: divEv.exDate,
          payDate: divEv.payDate,
          qtyAtExDate: pos.qty,
          dpsWon: divEv.dpsWon,
          grossDividendWon,
          withheldTaxWon,
          netReceivableWon,
          subSleeve: pos.subSleeve,
        });
        accruedEntries.push({
          portfolioId: m.portfolioId,
          slippageBps: m.slippageBps,
          qtyAtExDate: pos.qty,
          grossDividendWon,
          withheldTaxWon,
          netReceivableWon,
        });
      }
      // r2: 실제 보유 포지션에 배당/분배금이 반영된 경우에만 appliedEventIds 및 체인에 확정 기록한다.
      if (accruedEntries.length > 0) {
        appliedEventIds.add(divEv.eventId);
        stagePhase1Record(
          `DIVIDEND_ACCRUED:${divEv.exDate}:${divEv.eventId}`,
          'DIVIDEND_ACCRUED',
          {
            exDate: divEv.exDate,
            payDate: divEv.payDate,
            eventId: divEv.eventId,
            eventType: divEv.eventType,
            code: divEv.code,
            dpsWon: divEv.dpsWon,
            entries: accruedEntries,
          },
        );
      }
    }

    // 1-c) 배당 지급일(`payDate <= evalIso`) 도래 미수배당금 현금 입금
    const paidGroups = new Map<
      string,
      {
        eventId: string;
        code: string;
        entries: Array<DividendPaidPayload['entries'][number]>;
      }
    >();
    for (const m of allMutableLedgers()) {
      if (m.receivableDividends.length === 0) continue;
      const remaining: ReceivableDividendItem[] = [];
      for (const item of m.receivableDividends) {
        if (compareAsciiLex(item.payDate, evalIso) <= 0) {
          m.receivableDivWon = Math.max(0, m.receivableDivWon - item.netReceivableWon);
          addCashToLedger(m, item.netReceivableWon, item.subSleeve);
          const gKey = `${item.eventId}:${item.code}`;
          const grp = paidGroups.get(gKey) ?? {
            eventId: item.eventId,
            code: item.code,
            entries: [],
          };
          grp.entries.push({
            portfolioId: m.portfolioId,
            slippageBps: m.slippageBps,
            paidCashWon: item.netReceivableWon,
          });
          paidGroups.set(gKey, grp);
        } else {
          remaining.push(item);
        }
      }
      m.receivableDividends = remaining;
    }
    for (const grp of paidGroups.values()) {
      stagePhase1Record(
        `DIVIDEND_PAID:${evalIso}:${grp.eventId}:${grp.code}`,
        'DIVIDEND_PAID',
        {
          payExecDate: evalIso,
          eventId: grp.eventId,
          code: grp.code,
          entries: grp.entries,
        },
      );
    }

    // 1-d) 좌수 변경 기업행위(`split`, `reverse_split`, `bonus_issue`, `stock_dividend`, `capital_reduction`), 합병(`merger_terms`), 상장폐지(`delisting`) 적용
    const shareChangeTypes = new Set([
      'split',
      'reverse_split',
      'bonus_issue',
      'stock_dividend',
      'capital_reduction',
    ]);
    const eligibleShareEvents = activeStdEvents
      .filter(
        (ev) =>
          shareChangeTypes.has(ev.eventType) &&
          isEventEligibleToday(ev.code, ev.exDate, ev.eventId),
      )
      .sort(
        (a, b) =>
          compareAsciiLex(a.exDate, b.exDate) ||
          compareAsciiLex(a.code, b.code) ||
          compareAsciiLex(a.eventId, b.eventId),
      );
    const tradesToday: ForwardTradeRecord[] = [];

    for (const ev of eligibleShareEvents) {
      const bundle = params.symbolsByCode.get(ev.code);
      const isEtf = (bundle?.instrumentKind ?? 'stock') === 'etf';
      const exYmd = toCompactYmd(ev.exDate);
      const prevBar = bundle
        ? findLastTradableBarStrictlyBeforeYmd(bundle.rawBars, exYmd)
        : null;
      const origHold = state.pendingCorporateActionHolds.get(ev.code);
      const preEventRawClose = origHold?.frozenRawClose ?? prevBar?.close ?? null;
      const sched = scheduleAuxEvents.find(
        (s) =>
          s.relatedEventId === ev.eventId ||
          (s.code === ev.code && s.exDate === ev.exDate && Boolean(s.listingDate)),
      );
      const listingDate = sched?.listingDate ?? null;

      let resolvedBasePrice: number | null = ev.exBasePrice ?? null;
      if (resolvedBasePrice === null && preEventRawClose !== null && preEventRawClose > 0) {
        const baseRes = computeExDateBasePrice({
          events: [ev],
          code: ev.code,
          tradeDate: ev.exDate,
          asOf: evalIso,
          prevRawClose: preEventRawClose,
          isEtf,
        });
        if (baseRes.ok) resolvedBasePrice = baseRes.effectiveBasePrice;
      }

      const affected: Array<CorpActionAppliedPayload['affectedLedgers'][number]> = [];
      for (const m of allMutableLedgers()) {
        const pos = m.positions.get(ev.code);
        if (!pos || pos.qty <= 0) continue;

        const oldQty = pos.qty;
        const scaledNum = BigInt(oldQty) * BigInt(ev.ratioDen);
        const denBig = BigInt(ev.ratioNum);
        const newQty = Number(scaledNum / denBig);
        const remNum = Number(scaledNum % denBig);
        const unitExPrice =
          resolvedBasePrice ??
          Math.max(1, Math.round((pos.lastTradableRawClose * ev.ratioNum) / ev.ratioDen));
        const fractionalCashWon =
          remNum > 0 ? Math.floor((remNum * unitExPrice) / ev.ratioNum) : 0;

        if (fractionalCashWon > 0) {
          addCashToLedger(m, fractionalCashWon, pos.subSleeve);
          tradesToday.push({
            execDate: evalIso,
            portfolioId: m.portfolioId,
            slippageBps: m.slippageBps,
            code: ev.code,
            side: 'corp_action_cash',
            refOpenRaw: unitExPrice,
            execPriceRaw: unitExPrice,
            qty: 0,
            grossWon: fractionalCashWon,
            feeWon: 0,
            sellTxTaxWon: 0,
            withheldTaxWon: 0,
            realizedPreTaxPnlWon: 0,
            exAnte20dAdvWon: 0,
            exAnte20dAdvPct: 0,
            deferReason: null,
            subSleeve: pos.subSleeve,
          });
        }

        // 기존 미상장 로트가 있는 경우 동일 비율 스케일링 + n4/m2 신규 무상증자/주식배당 미상장 잠금 로트 추가
        const scaledLots: UnlistedLockedShareLot[] = pos.unlistedLockedLots
          .map((lot) => ({
            ...lot,
            qty: Number((BigInt(lot.qty) * BigInt(ev.ratioDen)) / denBig),
          }))
          .filter((lot) => lot.qty > 0);

        let addedUnlistedLockedQty = 0;
        const isNewShareIssue =
          ev.eventType === 'bonus_issue' || ev.eventType === 'stock_dividend';
        if (isNewShareIssue && newQty > oldQty) {
          // m2 Fail-Closed: listingDate 일정이 미등록이면 상장일 확정 전까지 센티넬('9999-12-31')로 잠근다.
          const effectiveListingDate =
            listingDate ?? UNCONFIRMED_SHARE_LISTING_SENTINEL_DATE;
          if (compareAsciiLex(effectiveListingDate, evalIso) > 0) {
            addedUnlistedLockedQty = newQty - oldQty;
            scaledLots.push({
              eventId: ev.eventId,
              qty: addedUnlistedLockedQty,
              exDate: ev.exDate,
              listingDate: effectiveListingDate,
            });
          }
        }
        const totalLockedQty = Math.min(
          newQty,
          scaledLots.reduce((acc, lot) => acc + lot.qty, 0),
        );

        // m1: 하한가 이월 매도 수량(deferredSellQtyByCode)도 분할·무상증자·병합 비율에 맞춰 동일하게 스케일한다.
        const oldDeferredQty = m.deferredSellQtyByCode.get(ev.code) ?? 0;
        if (oldDeferredQty > 0 && newQty > 0) {
          const scaledDeferred = Number(
            (BigInt(oldDeferredQty) * BigInt(ev.ratioDen)) / denBig,
          );
          const maxSellableAfter = Math.max(0, newQty - totalLockedQty);
          const clampedDeferred = Math.min(maxSellableAfter, scaledDeferred);
          if (clampedDeferred > 0) {
            m.deferredSellQtyByCode.set(ev.code, clampedDeferred);
          } else {
            m.deferredSellQtyByCode.delete(ev.code);
          }
        }

        if (newQty <= 0) {
          m.positions.delete(ev.code);
          m.pendingFullExitCodes.delete(ev.code);
          m.exitStallDaysByCode.delete(ev.code);
          m.deferredSellQtyByCode.delete(ev.code);
        } else {
          m.positions.set(ev.code, {
            ...pos,
            qty: newQty,
            unlistedLockedQty: totalLockedQty,
            unlistedLockedLots: scaledLots,
            totalCostBasisWon: pos.totalCostBasisWon, // 총 취득원가 100% 보존
            lastTradableRawClose: unitExPrice,
          });
        }

        affected.push({
          portfolioId: m.portfolioId,
          slippageBps: m.slippageBps,
          oldQty,
          newQty,
          addedUnlistedLockedQty,
          fractionalCashWon,
          preservedCostBasisWon: newQty > 0 ? pos.totalCostBasisWon : 0,
        });
      }

      if (affected.length > 0 || releasingHoldCodes.has(ev.code)) {
        appliedEventIds.add(ev.eventId);
        stagePhase1Record(
          `CORP_ACTION_APPLIED:${evalIso}:${ev.eventId}`,
          'CORP_ACTION_APPLIED',
          {
            execDate: evalIso,
            eventId: ev.eventId,
            eventType: ev.eventType,
            code: ev.code,
            ratioNum: ev.ratioNum,
            ratioDen: ev.ratioDen,
            effectiveBasePriceWon: resolvedBasePrice,
            listingDate,
            affectedLedgers: affected,
          },
        );
      }
    }

    // 1-e) 흡수합병(`merger_terms`) 승계 처리 (m9: ratioNum/ratioDen 정방향 기록 및 존속법인 기준가 누락 시 Fail-Closed)
    const eligibleMergers = activeAuxEvents
      .filter(
        (ev): ev is ForwardMergerTermsAuxEvent =>
          ev.eventType === 'merger_terms' &&
          isEventEligibleToday(ev.code, ev.exDate, ev.eventId),
      )
      .sort(
        (a, b) =>
          compareAsciiLex(a.exDate, b.exDate) ||
          compareAsciiLex(a.code, b.code) ||
          compareAsciiLex(a.eventId, b.eventId),
      );
    for (const mg of eligibleMergers) {
      const anyHeld = allMutableLedgers().some(
        (m) => (m.positions.get(mg.code)?.qty ?? 0) > 0,
      );
      if (!anyHeld && !releasingHoldCodes.has(mg.code)) {
        continue;
      }
      const survivorBundle = params.symbolsByCode.get(mg.survivingCode);
      const survivorExOrTodayRaw = survivorBundle
        ? (findBarOnYmd(survivorBundle.rawBars, toCompactYmd(mg.exDate)) ??
          findBarOnYmd(survivorBundle.rawBars, evalYmd))
        : null;
      const survivorBase =
        mg.survivingBasePriceWon ??
        survivorExOrTodayRaw?.open ??
        survivorExOrTodayRaw?.close ??
        null;
      if (survivorBase === null || !Number.isFinite(survivorBase) || survivorBase <= 0) {
        throw new ForwardPaperError(
          'CORP_ACTION_PENDING',
          `흡수합병(${mg.code} -> ${mg.survivingCode}) 존속법인의 기준가(survivingBasePriceWon 및 원시 시가·종가)를 확인할 수 없어 정산을 Fail-Closed 중단합니다.`,
          { eventId: mg.eventId, code: mg.code, survivingCode: mg.survivingCode },
        );
      }
      const affected: Array<CorpActionAppliedPayload['affectedLedgers'][number]> = [];

      for (const m of allMutableLedgers()) {
        const oldPos = m.positions.get(mg.code);
        if (!oldPos || oldPos.qty <= 0) continue;
        const oldQty = oldPos.qty;
        const numBig = BigInt(oldQty) * BigInt(mg.survivingSharesPerOldNum);
        const denBig = BigInt(mg.survivingSharesPerOldDen);
        const newQty = Number(numBig / denBig);
        const remNum = Number(numBig % denBig);
        const fractionalCashWon =
          (remNum > 0
            ? Math.floor((remNum * survivorBase) / mg.survivingSharesPerOldDen)
            : 0) + Math.floor(oldQty * (mg.cashPayoutPerOldShareWon ?? 0));

        if (fractionalCashWon > 0) {
          addCashToLedger(m, fractionalCashWon, oldPos.subSleeve);
        }

        let addedLocked = 0;
        const newLots: UnlistedLockedShareLot[] = [];
        if (
          newQty > 0 &&
          mg.listingDate &&
          compareAsciiLex(mg.listingDate, evalIso) > 0
        ) {
          addedLocked = newQty;
          newLots.push({
            eventId: mg.eventId,
            qty: newQty,
            exDate: mg.exDate,
            listingDate: mg.listingDate,
          });
        }

        // m1: 소멸법인에 남아 있던 하한가 이월 매도 수량도 합병 비율에 맞춰 존속법인으로 승계한다.
        const oldDeferredQty = m.deferredSellQtyByCode.get(mg.code) ?? 0;
        if (oldDeferredQty > 0 && newQty > 0) {
          const scaledDef = Number(
            (BigInt(oldDeferredQty) * BigInt(mg.survivingSharesPerOldNum)) / denBig,
          );
          const unlockedCarry = Math.min(Math.max(0, newQty - addedLocked), scaledDef);
          if (unlockedCarry > 0) {
            m.deferredSellQtyByCode.set(
              mg.survivingCode,
              (m.deferredSellQtyByCode.get(mg.survivingCode) ?? 0) + unlockedCarry,
            );
          }
        }
        const wasPendingFullExit = m.pendingFullExitCodes.has(mg.code);

        m.positions.delete(mg.code);
        m.pendingFullExitCodes.delete(mg.code);
        m.exitStallDaysByCode.delete(mg.code);
        m.deferredSellQtyByCode.delete(mg.code);

        if (newQty > 0) {
          if (wasPendingFullExit) {
            m.pendingFullExitCodes.add(mg.survivingCode);
          }
          const existingSurv = m.positions.get(mg.survivingCode);
          if (existingSurv) {
            const combinedLots = [...existingSurv.unlistedLockedLots, ...newLots];
            m.positions.set(mg.survivingCode, {
              ...existingSurv,
              qty: existingSurv.qty + newQty,
              unlistedLockedQty: existingSurv.unlistedLockedQty + addedLocked,
              unlistedLockedLots: combinedLots,
              totalCostBasisWon: existingSurv.totalCostBasisWon + oldPos.totalCostBasisWon,
            });
          } else {
            const survSpec = survivorBundle
              ? resolveSymbolCandidateSpec(survivorBundle)
              : null;
            m.positions.set(mg.survivingCode, {
              code: mg.survivingCode,
              instrumentKind: survivorBundle?.instrumentKind ?? oldPos.instrumentKind,
              taxCategory: survSpec?.taxCategory ?? oldPos.taxCategory,
              qty: newQty,
              unlistedLockedQty: addedLocked,
              unlistedLockedLots: newLots,
              totalCostBasisWon: oldPos.totalCostBasisWon,
              entryDate: oldPos.entryDate,
              lastTradableRawClose: survivorBase,
              isHaltedToday: false,
              subSleeve: oldPos.subSleeve,
            });
          }
        }

        affected.push({
          portfolioId: m.portfolioId,
          slippageBps: m.slippageBps,
          oldQty,
          newQty,
          addedUnlistedLockedQty: addedLocked,
          fractionalCashWon,
          preservedCostBasisWon: newQty > 0 ? oldPos.totalCostBasisWon : 0,
        });
      }

      if (affected.length > 0 || releasingHoldCodes.has(mg.code)) {
        appliedEventIds.add(mg.eventId);
        stagePhase1Record(
          `CORP_ACTION_APPLIED:${evalIso}:${mg.eventId}`,
          'CORP_ACTION_APPLIED',
          {
            execDate: evalIso,
            eventId: mg.eventId,
            eventType: 'merger_terms',
            code: mg.code,
            survivingCode: mg.survivingCode,
            ratioNum: mg.survivingSharesPerOldNum,
            ratioDen: mg.survivingSharesPerOldDen,
            effectiveBasePriceWon: survivorBase,
            listingDate: mg.listingDate ?? null,
            affectedLedgers: affected,
          },
        );
      }
    }

    // 1-f) 상장폐지(`delisting`) 이벤트 처리 (`cleanup_start` / `cleanup_final` / `immediate_zero`)
    const eligibleDelistings = activeAuxEvents
      .filter(
        (ev): ev is ForwardDelistingAuxEvent =>
          ev.eventType === 'delisting' &&
          isEventEligibleToday(ev.code, ev.exDate, ev.eventId),
      )
      .sort(
        (a, b) =>
          compareAsciiLex(a.exDate, b.exDate) ||
          compareAsciiLex(a.code, b.code) ||
          compareAsciiLex(a.eventId, b.eventId),
      );
    for (const dl of eligibleDelistings) {
      const affected: Array<CorpActionAppliedPayload['affectedLedgers'][number]> = [];
      const bundle = params.symbolsByCode.get(dl.code);
      const todayRaw = bundle
        ? (findBarOnYmd(bundle.rawBars, toCompactYmd(dl.exDate)) ??
          findBarOnYmd(bundle.rawBars, evalYmd))
        : null;

      for (const m of allMutableLedgers()) {
        const pos = m.positions.get(dl.code);
        if (!pos || pos.qty <= 0) continue;

        if (dl.delistingStage === 'cleanup_start') {
          m.pendingFullExitCodes.add(dl.code);
          affected.push({
            portfolioId: m.portfolioId,
            slippageBps: m.slippageBps,
            oldQty: pos.qty,
            newQty: pos.qty,
            addedUnlistedLockedQty: 0,
            fractionalCashWon: 0,
            preservedCostBasisWon: pos.totalCostBasisWon,
          });
        } else {
          const settlePrice =
            dl.delistingStage === 'immediate_zero'
              ? 0
              : Math.max(
                  0,
                  dl.finalSettlementPriceWon ??
                    todayRaw?.close ??
                    pos.lastTradableRawClose,
                );
          const grossWon = Math.round(pos.qty * settlePrice);
          const feeWon =
            grossWon > 0 ? Math.round((grossWon * cfg.feeBps) / 10_000) : 0;
          const txTaxBps =
            pos.instrumentKind === 'stock'
              ? cfg.stockSellTransactionTaxBps
              : cfg.etfSellTransactionTaxBps;
          const sellTxTaxWon =
            grossWon > 0 ? Math.round((grossWon * txTaxBps) / 10_000) : 0;
          const netBeforeTax = Math.max(0, grossWon - feeWon - sellTxTaxWon);
          const realizedPreTax = netBeforeTax - pos.totalCostBasisWon;
          const isTaxableEtfGain =
            pos.taxCategory === 'dividend_income_15_4' &&
            (m.accountTaxKind === 'general_15_4' ||
              m.accountTaxKind === 'general_comp_38_5') &&
            realizedPreTax > 0;
          const withheldTaxWon = isTaxableEtfGain
            ? Math.round(realizedPreTax * cfg.generalDividendWithholdingRate)
            : 0;
          if (isTaxableEtfGain) {
            m.annualFinancialIncomeWon.set(
              yearKey,
              (m.annualFinancialIncomeWon.get(yearKey) ?? 0) + realizedPreTax,
            );
          }
          const netCash = Math.max(0, netBeforeTax - withheldTaxWon);
          addCashToLedger(m, netCash, pos.subSleeve);
          m.cumFeeWon += feeWon;
          m.cumSellTxTaxWon += sellTxTaxWon;
          m.cumIncomeTaxWon += withheldTaxWon;

          tradesToday.push({
            execDate: evalIso,
            portfolioId: m.portfolioId,
            slippageBps: m.slippageBps,
            code: dl.code,
            side: 'corp_action_cash',
            refOpenRaw: settlePrice,
            execPriceRaw: settlePrice,
            qty: pos.qty,
            grossWon,
            feeWon,
            sellTxTaxWon,
            withheldTaxWon,
            realizedPreTaxPnlWon: realizedPreTax,
            exAnte20dAdvWon: 0,
            exAnte20dAdvPct: 0,
            deferReason: null,
            subSleeve: pos.subSleeve,
          });

          affected.push({
            portfolioId: m.portfolioId,
            slippageBps: m.slippageBps,
            oldQty: pos.qty,
            newQty: 0,
            addedUnlistedLockedQty: 0,
            fractionalCashWon: netCash,
            preservedCostBasisWon: 0,
          });

          m.positions.delete(dl.code);
          m.pendingFullExitCodes.delete(dl.code);
          m.exitStallDaysByCode.delete(dl.code);
          m.deferredSellQtyByCode.delete(dl.code);
        }
      }

      if (affected.length > 0 || releasingHoldCodes.has(dl.code)) {
        appliedEventIds.add(dl.eventId);
        stagePhase1Record(
          `CORP_ACTION_APPLIED:${evalIso}:${dl.eventId}`,
          'CORP_ACTION_APPLIED',
          {
            execDate: evalIso,
            eventId: dl.eventId,
            eventType: `delisting:${dl.delistingStage}`,
            code: dl.code,
            ratioNum: 1,
            ratioDen: 1,
            effectiveBasePriceWon: dl.finalSettlementPriceWon ?? 0,
            listingDate: null,
            affectedLedgers: affected,
          },
        );
      }
    }

    // 1-f-2) r1: 오탐 보류 감사 해제(no_corporate_action_verified / data_anomaly_cleared) 확정 및 감사 레코드 봉인
    for (const [clearCode, clr] of Array.from(validatedClearancesByCode.entries()).sort(
      ([a], [b]) => compareAsciiLex(a, b),
    )) {
      if (activeHolds.has(clearCode) && !releasingHoldCodes.has(clearCode)) {
        continue;
      }
      const bundle = params.symbolsByCode.get(clearCode);
      const todayRaw = bundle ? findBarOnYmd(bundle.rawBars, evalYmd) : null;
      const origHold = state.pendingCorporateActionHolds.get(clearCode);
      const effectiveBasePriceWon =
        todayRaw?.close ?? origHold?.frozenRawClose ?? null;
      const affected: Array<CorpActionAppliedPayload['affectedLedgers'][number]> = [];
      for (const m of allMutableLedgers()) {
        const pos = m.positions.get(clearCode);
        if (!pos || pos.qty <= 0) continue;
        affected.push({
          portfolioId: m.portfolioId,
          slippageBps: m.slippageBps,
          oldQty: pos.qty,
          newQty: pos.qty,
          addedUnlistedLockedQty: 0,
          fractionalCashWon: 0,
          preservedCostBasisWon: pos.totalCostBasisWon,
        });
      }
      appliedEventIds.add(clr.event.eventId);
      stagePhase1Record(
        `CORP_ACTION_APPLIED:${evalIso}:${clr.event.eventId}`,
        'CORP_ACTION_APPLIED',
        {
          execDate: evalIso,
          eventId: clr.event.eventId,
          eventType: clr.event.eventType,
          code: clearCode,
          ratioNum: 1,
          ratioDen: 1,
          effectiveBasePriceWon,
          listingDate: null,
          clearanceAudit: {
            detectedDate: clr.detectedDate,
            approvedBy: clr.approvedBy,
            reason: clr.reason,
          },
          affectedLedgers: affected,
        },
      );
    }

    // B-2: 사후 큐레이션 verified 기업행위 반영이 완료된 종목은 보류(activeHolds)에서 해제한다.
    for (const releasedCode of releasingHoldCodes) {
      activeHolds.delete(releasedCode);
    }

    // 1-g) 전일 봉인 주문서(`targetExecDate === evalIso`) 매칭 vs B2 누락 복구(`MISSED_SEAL_HOLD`) 판정
    const forceNewHoldToday = blockingSuspects.length > 0 && forceHoldOnPending;
    const matchedIntent =
      !forceNewHoldToday &&
      state.latestUnsettledIntent &&
      state.latestUnsettledIntent.payload.targetExecDate === evalIso
        ? state.latestUnsettledIntent
        : null;

    let settlementStepIndex: number;
    let intentSealSha256: string | null = null;
    const maxAdvPctByPortfolioSlippage = new Map<string, number>();

    if (!matchedIntent) {
      settlementMode = 'missed_seal_hold';
      missedSealCount += 1;
      settlementStepIndex = Math.max(0, clock.stepIndex - 1);
      const holdReason = forceNewHoldToday
        ? `미검증 기업행위(${blockingSuspects.map((s) => s.code).join(',')}) 마감 초과로 인한 안전 무거래 이월 및 종가 영속 동결(MISSED_SEAL_HOLD)`
        : `targetExecDate(${evalIso})에 대응하는 사전 봉인 주문서(INTENT_SEALED)가 누락되어 무거래 보유 유지(MISSED_SEAL_HOLD) 처리함`;
      stagePhase1Record(`MISSED_SEAL_HOLD:${evalIso}`, 'MISSED_SEAL_HOLD', {
        stepIndex: settlementStepIndex,
        missedTargetExecDate: evalIso,
        missedSealCount,
        reason: holdReason,
      });
    } else {
      settlementMode = 'normal';
      settlementStepIndex = matchedIntent.payload.stepIndex;
      intentSealSha256 = matchedIntent.sealSha256;

      // 종목별 당일 기준가·상하한가·사전 20/60일 ADV 캐시 계산
      interface DaySymbolMarketInfo {
        readonly bundle: ForwardSymbolBarBundle;
        readonly spec: AlphaUniverseCandidateSpec;
        readonly todayRaw: ResearchDailyBar | null;
        readonly isTradable: boolean;
        readonly isCleanupDelisting: boolean;
        readonly lowerLimit: number;
        readonly upperLimit: number;
        readonly isLowerLimitLocked: boolean;
        readonly isUpperLimitLocked: boolean;
        readonly adv20Won: number;
        readonly adv60Won: number;
      }
      const marketInfoByCode = new Map<string, DaySymbolMarketInfo>();
      const getMarketInfo = (code: string): DaySymbolMarketInfo | null => {
        if (marketInfoByCode.has(code)) return marketInfoByCode.get(code)!;
        const bundle = params.symbolsByCode.get(code);
        if (!bundle) return null;
        const spec = resolveSymbolCandidateSpec(bundle);
        const todayRaw = findBarOnYmd(bundle.rawBars, evalYmd);
        const isTradable =
          !activeHolds.has(code) && isTradableDailyBar(todayRaw);
        const skipAnomalyYmd = clearedAnomalyYmdByCode.get(code) ?? null;
        const prevRaw = findLastTradableBarStrictlyBeforeYmd(
          bundle.rawBars,
          evalYmd,
          skipAnomalyYmd,
        );
        const prevTradableIso = prevRaw ? toIsoCalendarDate(prevRaw.date) : null;
        const heldPrev = heldLastRawCloseByCode.get(code) ?? null;
        const prevRawClose =
          heldPrev !== null && heldPrev > 0
            ? heldPrev
            : (prevRaw?.close ?? todayRaw?.open ?? todayRaw?.close ?? null);
        const isEtf = bundle.instrumentKind === 'etf';

        const activeDelisting = activeAuxEvents.find(
          (ev): ev is ForwardDelistingAuxEvent =>
            ev.code === code &&
            ev.eventType === 'delisting' &&
            compareAsciiLex(ev.exDate, evalIso) <= 0,
        );
        const isCleanupDelisting = Boolean(activeDelisting);

        const isEffectiveMarketBaseEvent = (exDate: string, eventId: string): boolean => {
          if (preStepAppliedEventIds.has(eventId)) return false;
          if (deferredHaltedEligibleEventIds.has(eventId)) return true;
          if (exDate === evalIso) return true;
          return (
            prevTradableIso !== null &&
            compareAsciiLex(prevTradableIso, exDate) < 0 &&
            compareAsciiLex(exDate, evalIso) <= 0
          );
        };

        let effectiveBase = prevRawClose ?? 0;
        const effectivePriceStd = activeStdEvents.filter(
          (ev) =>
            ev.code === code &&
            ev.eventType !== 'cash_dividend' &&
            isEffectiveMarketBaseEvent(ev.exDate, ev.eventId),
        );
        if (effectivePriceStd.length > 0 && effectiveBase > 0) {
          const distinctExDates = Array.from(
            new Set(effectivePriceStd.map((e) => e.exDate)),
          ).sort(compareAsciiLex);
          let runningBase = effectiveBase;
          for (const exIso of distinctExDates) {
            const bRes = computeExDateBasePrice({
              events: effectivePriceStd,
              code,
              tradeDate: exIso,
              asOf: evalIso,
              prevRawClose: runningBase,
              isEtf,
            });
            if (bRes.ok) {
              runningBase = bRes.effectiveBasePrice;
            }
          }
          effectiveBase = runningBase;
        } else if (effectiveBase > 0) {
          const sameDayEtfDist = activeAuxEvents.find(
            (ev): ev is ForwardEtfDistributionAuxEvent =>
              ev.code === code &&
              ev.eventType === 'etf_distribution' &&
              ev.exDate === evalIso &&
              !preStepAppliedEventIds.has(ev.eventId),
          );
          const sameDayCashDiv = activeStdEvents.find(
            (ev) =>
              ev.code === code &&
              ev.eventType === 'cash_dividend' &&
              ev.exDate === evalIso &&
              !preStepAppliedEventIds.has(ev.eventId),
          );
          if (sameDayEtfDist) {
            effectiveBase =
              sameDayEtfDist.exBasePrice ??
              roundToKrxTick(
                Math.max(1, effectiveBase - sameDayEtfDist.cashAmount),
                true,
                'nearest',
              );
          } else if (sameDayCashDiv?.exBasePrice) {
            effectiveBase = sameDayCashDiv.exBasePrice;
          }
        }
        const { lowerLimit, upperLimit } =
          effectiveBase > 0
            ? computeKrxPriceLimits(effectiveBase, isEtf)
            : { lowerLimit: 0, upperLimit: Number.POSITIVE_INFINITY };
        const isLowerLimitLocked =
          isTradable &&
          !isCleanupDelisting &&
          effectiveBase > 0 &&
          todayRaw!.open <= lowerLimit + 1e-9;
        const isUpperLimitLocked =
          isTradable &&
          !isCleanupDelisting &&
          effectiveBase > 0 &&
          todayRaw!.open >= upperLimit - 1e-9;
        const { adv20Won, adv60Won } = computeExAnteRawAdvBeforeExec(
          bundle.rawBars,
          evalYmd,
        );

        const info: DaySymbolMarketInfo = {
          bundle,
          spec,
          todayRaw,
          isTradable,
          isCleanupDelisting,
          lowerLimit,
          upperLimit,
          isLowerLimitLocked,
          isUpperLimitLocked,
          adv20Won,
          adv60Won,
        };
        marketInfoByCode.set(code, info);
        return info;
      };

      // 단일 원장(또는 단일 일반계좌 내 A/B 서브슬리브)의 시가 체결 실행기
      const executePortfolioSliceAtOpen = (
        m: MutableLedger,
        targetWeights: Readonly<Record<string, number>> | null,
        options: {
          readonly subSleeve?: 'A' | 'B';
          readonly enforceAdvCap: boolean;
          readonly bandAbs: number;
          readonly isPassiveBenchmark?: boolean;
        },
      ): void => {
        const sub = options.subSleeve;
        const isOwnPosition = (pos: ForwardPositionState): boolean =>
          sub === undefined || pos.subSleeve === sub;

        const usedAdvByCode = new Map<string, number>();
        for (const tr of tradesToday) {
          if (
            tr.portfolioId === m.portfolioId &&
            tr.slippageBps === m.slippageBps &&
            tr.side !== 'corp_action_cash' &&
            tr.qty > 0
          ) {
            usedAdvByCode.set(tr.code, (usedAdvByCode.get(tr.code) ?? 0) + tr.grossWon);
          }
        }

        const getRemainingAdvWon = (code: string, adv20Won: number): number => {
          const maxAdvWon = Math.floor(
            adv20Won * (cfg.maxDailyOrderPctOf20dMedianAdv / 100),
          );
          const used = usedAdvByCode.get(code) ?? 0;
          return Math.max(0, maxAdvWon - used);
        };

        const recordAdvUsage = (code: string, grossWon: number, adv20Won: number): void => {
          if (grossWon <= 0) return;
          const nextUsed = (usedAdvByCode.get(code) ?? 0) + grossWon;
          usedAdvByCode.set(code, nextUsed);
          if (adv20Won > 0) {
            const pct = (nextUsed / adv20Won) * 100;
            const key = `${m.portfolioId}:${m.slippageBps}`;
            maxAdvPctByPortfolioSlippage.set(
              key,
              Math.max(maxAdvPctByPortfolioSlippage.get(key) ?? 0, pct),
            );
          }
        };

        const recordDeferral = (
          code: string,
          side: 'buy' | 'sell',
          refOpen: number,
          adv20Won: number,
          reason: ForwardTradeDeferReason,
        ): void => {
          tradesToday.push({
            execDate: evalIso,
            portfolioId: m.portfolioId,
            slippageBps: m.slippageBps,
            code,
            side,
            refOpenRaw: refOpen,
            execPriceRaw: refOpen,
            qty: 0,
            grossWon: 0,
            feeWon: 0,
            sellTxTaxWon: 0,
            withheldTaxWon: 0,
            realizedPreTaxPnlWon: 0,
            exAnte20dAdvWon: adv20Won,
            exAnte20dAdvPct: 0,
            deferReason: reason,
            subSleeve: sub,
          });
        };

        const runOpenSell = (
          code: string,
          desiredQty: number,
          isFullExitOrder: boolean,
        ): { soldQty: number; blockedByAdv: boolean } => {
          const pos = m.positions.get(code);
          if (!pos || !isOwnPosition(pos) || desiredQty <= 0) {
            return { soldQty: 0, blockedByAdv: false };
          }
          const info = getMarketInfo(code);
          if (!info || !info.isTradable || !info.todayRaw) {
            recordDeferral(
              code,
              'sell',
              pos.lastTradableRawClose,
              info?.adv20Won ?? 0,
              'HALTED_DEFERRED',
            );
            return { soldQty: 0, blockedByAdv: false };
          }
          if (info.isLowerLimitLocked) {
            recordDeferral(
              code,
              'sell',
              info.todayRaw.open,
              info.adv20Won,
              'LIMIT_LOCKED_SELL_DEFERRED',
            );
            if (!isFullExitOrder) {
              m.deferredSellQtyByCode.set(
                code,
                Math.max(m.deferredSellQtyByCode.get(code) ?? 0, desiredQty),
              );
            }
            return { soldQty: 0, blockedByAdv: false };
          }

          const sellableQty = Math.max(0, pos.qty - pos.unlistedLockedQty);
          if (sellableQty <= 0) {
            recordDeferral(
              code,
              'sell',
              info.todayRaw.open,
              info.adv20Won,
              'UNLISTED_NEW_SHARES_LOCKED',
            );
            return { soldQty: 0, blockedByAdv: false };
          }

          const refOpen = info.todayRaw.open;
          const execPrice = computeAdverseSellExecPrice(
            refOpen,
            m.slippageBps,
            true,
            pos.instrumentKind,
          );
          let qty = Math.min(sellableQty, Math.floor(desiredQty));
          let blockedByAdv = false;
          if (options.enforceAdvCap) {
            const remAdv = getRemainingAdvWon(code, info.adv20Won);
            const maxByAdv = execPrice > 0 ? Math.floor(remAdv / execPrice) : 0;
            if (qty > maxByAdv) {
              qty = Math.max(0, maxByAdv);
              blockedByAdv = true;
            }
          }

          if (qty <= 0) {
            if (blockedByAdv) {
              recordDeferral(
                code,
                'sell',
                refOpen,
                info.adv20Won,
                'ADV_CAP_PARTIAL_OR_DEFERRED',
              );
            }
            return { soldQty: 0, blockedByAdv };
          }

          const grossWon = qty * execPrice;
          const feeWon = Math.round((grossWon * cfg.feeBps) / 10_000);
          const txTaxBps =
            pos.instrumentKind === 'stock'
              ? cfg.stockSellTransactionTaxBps
              : cfg.etfSellTransactionTaxBps;
          const sellTxTaxWon = Math.round((grossWon * txTaxBps) / 10_000);
          const slippageWon = Math.max(0, Math.round((refOpen - execPrice) * qty));
          const netProceedsBeforeTax = grossWon - feeWon - sellTxTaxWon;
          const proportionalCost =
            qty === pos.qty
              ? pos.totalCostBasisWon
              : Math.round((pos.totalCostBasisWon * qty) / pos.qty);
          const realizedPreTax = netProceedsBeforeTax - proportionalCost;

          let withheldTaxWon = 0;
          if (pos.taxCategory === 'dividend_income_15_4' && realizedPreTax > 0) {
            if (
              m.accountTaxKind === 'general_15_4' ||
              m.accountTaxKind === 'general_comp_38_5'
            ) {
              withheldTaxWon = Math.round(
                realizedPreTax * cfg.generalDividendWithholdingRate,
              );
              m.annualFinancialIncomeWon.set(
                yearKey,
                (m.annualFinancialIncomeWon.get(yearKey) ?? 0) + realizedPreTax,
              );
            }
          }

          const netCashIn = netProceedsBeforeTax - withheldTaxWon;
          addCashToLedger(m, netCashIn, pos.subSleeve);
          m.cumFeeWon += feeWon;
          m.cumSellTxTaxWon += sellTxTaxWon;
          m.cumIncomeTaxWon += withheldTaxWon;
          m.cumSlippageWon += slippageWon;
          recordAdvUsage(code, grossWon, info.adv20Won);

          const advPct = info.adv20Won > 0 ? (grossWon / info.adv20Won) * 100 : 0;
          tradesToday.push({
            execDate: evalIso,
            portfolioId: m.portfolioId,
            slippageBps: m.slippageBps,
            code,
            side: 'sell',
            refOpenRaw: refOpen,
            execPriceRaw: execPrice,
            qty,
            grossWon,
            feeWon,
            sellTxTaxWon,
            withheldTaxWon,
            realizedPreTaxPnlWon: realizedPreTax,
            exAnte20dAdvWon: info.adv20Won,
            exAnte20dAdvPct: advPct,
            deferReason: blockedByAdv ? 'ADV_CAP_PARTIAL_OR_DEFERRED' : null,
            subSleeve: pos.subSleeve,
          });

          const nextQty = pos.qty - qty;
          if (nextQty <= 0) {
            m.positions.delete(code);
            m.pendingFullExitCodes.delete(code);
            m.exitStallDaysByCode.delete(code);
            m.deferredSellQtyByCode.delete(code);
          } else {
            m.positions.set(code, {
              ...pos,
              qty: nextQty,
              totalCostBasisWon: Math.max(0, pos.totalCostBasisWon - proportionalCost),
            });
          }

          return { soldQty: qty, blockedByAdv };
        };

        // (A) 목표 비중 갱신 시 전량 청산(`<= 1e-6`) 대상 등록/해제 (B-2 동결 종목 보호 + m1 구 이월 수량 초기화)
        if (targetWeights !== null) {
          for (const defKey of Array.from(m.deferredSellQtyByCode.keys())) {
            const p = m.positions.get(defKey);
            if (!p) {
              m.deferredSellQtyByCode.delete(defKey);
            }
          }
          for (const [heldCode, pos] of m.positions.entries()) {
            if (!isOwnPosition(pos)) continue;
            if (activeHolds.has(heldCode)) continue;
            const rawW = targetWeights[heldCode] ?? 0;
            if (!Number.isFinite(rawW) || rawW <= 1e-6) {
              m.pendingFullExitCodes.add(heldCode);
              m.deferredSellQtyByCode.delete(heldCode);
            } else {
              m.pendingFullExitCodes.delete(heldCode);
              m.exitStallDaysByCode.delete(heldCode);
              m.deferredSellQtyByCode.delete(heldCode);
            }
          }
        }

        // (B) 전량 청산(`pendingFullExitCodes`) 집행 및 킬스위치 #2 지연 일수(정지·하한가·미상장잠금·기업행위보류 제외) 집계
        for (const exitCode of Array.from(m.pendingFullExitCodes).sort(compareAsciiLex)) {
          if (activeHolds.has(exitCode)) continue;
          const pos = m.positions.get(exitCode);
          if (!pos) {
            m.pendingFullExitCodes.delete(exitCode);
            m.exitStallDaysByCode.delete(exitCode);
            continue;
          }
          if (!isOwnPosition(pos)) continue;

          const { blockedByAdv } = runOpenSell(exitCode, pos.qty, true);
          const afterPos = m.positions.get(exitCode);
          if (!afterPos) {
            m.exitStallDaysByCode.delete(exitCode);
          } else {
            const afterSellable = Math.max(0, afterPos.qty - afterPos.unlistedLockedQty);
            if (blockedByAdv && afterSellable > 0) {
              m.exitStallDaysByCode.set(
                exitCode,
                (m.exitStallDaysByCode.get(exitCode) ?? 0) + 1,
              );
            } else if (afterSellable === 0) {
              m.exitStallDaysByCode.delete(exitCode);
            }
          }
        }

        // (C) 비리밸런싱 날 전일 하한가 이월 부분 매도(`deferredSellQtyByCode`) 집행
        if (targetWeights === null && m.deferredSellQtyByCode.size > 0) {
          for (const [defCode, defQty] of Array.from(m.deferredSellQtyByCode.entries())) {
            if (activeHolds.has(defCode)) continue;
            const pos = m.positions.get(defCode);
            if (!pos || m.pendingFullExitCodes.has(defCode)) {
              m.deferredSellQtyByCode.delete(defCode);
              continue;
            }
            if (!isOwnPosition(pos)) continue;
            const { soldQty } = runOpenSell(defCode, defQty, false);
            if (soldQty > 0) {
              const rem = defQty - soldQty;
              if (rem <= 0) m.deferredSellQtyByCode.delete(defCode);
              else m.deferredSellQtyByCode.set(defCode, rem);
            }
          }
        }

        if (targetWeights === null) return;

        // (D) 리밸런싱(또는 벤치마크 최초 진입): cleanWeights 정규화 -> 2-A 부분 매도 -> 2-B 비례 매수
        const cleanWeights = new Map<string, number>();
        let weightSum = 0;
        for (const code of Object.keys(targetWeights).sort(compareAsciiLex)) {
          const rawW = targetWeights[code]!;
          if (!Number.isFinite(rawW) || rawW <= 1e-6) continue;
          if (activeHolds.has(code)) continue;
          const info = getMarketInfo(code);
          if (!info || !info.isTradable) continue;
          cleanWeights.set(code, rawW);
          weightSum += rawW;
        }
        if (weightSum > 1.0) {
          for (const [code, w] of cleanWeights.entries()) {
            cleanWeights.set(code, w / weightSum);
          }
        }

        const calcSliceOpenEquity = (): number => {
          let eq = getAvailableSubCash(m, sub);
          for (const item of m.receivableDividends) {
            if (sub === undefined || item.subSleeve === sub) {
              eq += item.netReceivableWon;
            }
          }
          for (const [code, pos] of m.positions.entries()) {
            if (!isOwnPosition(pos)) continue;
            const hold = activeHolds.get(code);
            const info = getMarketInfo(code);
            const markOpen = hold
              ? hold.frozenRawClose
              : info && info.isTradable && info.todayRaw
                ? info.todayRaw.open
                : pos.lastTradableRawClose;
            eq += pos.qty * markOpen;
          }
          return eq;
        };

        const openSliceEquity = calcSliceOpenEquity();

        // 2-A) 부분 비중 축소 매도
        for (const code of Array.from(m.positions.keys()).sort(compareAsciiLex)) {
          const pos = m.positions.get(code)!;
          if (!isOwnPosition(pos)) continue;
          if (activeHolds.has(code)) continue;
          const info = getMarketInfo(code);
          if (!info || !info.isTradable || !info.todayRaw) continue;
          if (!cleanWeights.has(code)) {
            if (!m.pendingFullExitCodes.has(code)) {
              throw new ForwardPaperError(
                'ENGINE_INVARIANT_BUG_OR_TAMPER',
                `불변식 위반: 전량 청산 대상(${code})이 선행 pendingFullExitCodes 등록에서 누락되었습니다.`,
              );
            }
            continue;
          }
          const targetW = cleanWeights.get(code)!;
          const currentVal = pos.qty * info.todayRaw.open;
          const currentW = openSliceEquity > 0 ? currentVal / openSliceEquity : 0;
          if (currentW - targetW > options.bandAbs) {
            const excessVal = currentVal - openSliceEquity * targetW;
            const trimQty = Math.floor(excessVal / info.todayRaw.open);
            if (trimQty > 0) {
              runOpenSell(code, trimQty, false);
            }
          }
        }

        // 2-B) 신규 진입 및 비중 확대 매수
        const postSellSliceEquity = calcSliceOpenEquity();
        const buyRequests: Array<{
          code: string;
          deficitWon: number;
          info: DaySymbolMarketInfo;
        }> = [];
        let totalDeficitWon = 0;

        for (const [code, targetW] of cleanWeights.entries()) {
          const info = getMarketInfo(code);
          if (!info || !info.isTradable || !info.todayRaw) continue;
          const pos = m.positions.get(code);
          const currentVal = pos && isOwnPosition(pos) ? pos.qty * info.todayRaw.open : 0;
          const currentW = postSellSliceEquity > 0 ? currentVal / postSellSliceEquity : 0;
          const isNewEntry = !pos || pos.qty === 0;
          if (isNewEntry || targetW - currentW > options.bandAbs) {
            const deficitWon = Math.max(0, postSellSliceEquity * targetW - currentVal);
            if (deficitWon > info.todayRaw.open) {
              buyRequests.push({ code, deficitWon, info });
              totalDeficitWon += deficitWon;
            }
          }
        }

        const morningSubCash = getAvailableSubCash(m, sub);
        const scale =
          totalDeficitWon > morningSubCash && totalDeficitWon > 0
            ? morningSubCash / totalDeficitWon
            : 1.0;

        for (const req of buyRequests) {
          const refOpen = req.info.todayRaw!.open;
          // n2: 상한가 잠금 매수는 스킵하고 현금 유지(다음 정기 리밸런싱까지 대기)
          if (req.info.isUpperLimitLocked) {
            recordDeferral(
              req.code,
              'buy',
              refOpen,
              req.info.adv20Won,
              'LIMIT_LOCKED_BUY_SKIPPED',
            );
            continue;
          }

          let effectiveBudget = Math.floor(req.deficitWon * scale);
          if (options.enforceAdvCap) {
            if (
              cfg.minEntry60dMedianAdvWon > 0 &&
              req.info.adv60Won < cfg.minEntry60dMedianAdvWon
            ) {
              recordDeferral(
                req.code,
                'buy',
                refOpen,
                req.info.adv20Won,
                'ENTRY_60D_ADV_GATE_BLOCKED',
              );
              continue;
            }
            const remAdv = getRemainingAdvWon(req.code, req.info.adv20Won);
            if (remAdv <= 0) {
              recordDeferral(
                req.code,
                'buy',
                refOpen,
                req.info.adv20Won,
                'ADV_CAP_PARTIAL_OR_DEFERRED',
              );
              continue;
            }
            if (effectiveBudget > remAdv) {
              effectiveBudget = remAdv;
            }
          }

          const availNow = getAvailableSubCash(m, sub);
          const execPrice = computeAdverseBuyExecPrice(
            refOpen,
            m.slippageBps,
            true,
            req.info.bundle.instrumentKind,
          );
          const { qty, feeWon, totalOutflowWon } = computeSafeIntegerBuyQty(
            Math.min(m.cashWon, availNow),
            effectiveBudget,
            execPrice,
            cfg.feeBps,
          );
          if (qty <= 0) continue;

          const grossWon = qty * execPrice;
          const slippageWon = Math.max(0, Math.round((execPrice - refOpen) * qty));
          addCashToLedger(m, -totalOutflowWon, sub);
          m.cumFeeWon += feeWon;
          m.cumSlippageWon += slippageWon;
          recordAdvUsage(req.code, grossWon, req.info.adv20Won);

          const advPct =
            req.info.adv20Won > 0 ? (grossWon / req.info.adv20Won) * 100 : 0;
          tradesToday.push({
            execDate: evalIso,
            portfolioId: m.portfolioId,
            slippageBps: m.slippageBps,
            code: req.code,
            side: 'buy',
            refOpenRaw: refOpen,
            execPriceRaw: execPrice,
            qty,
            grossWon,
            feeWon,
            sellTxTaxWon: 0,
            withheldTaxWon: 0,
            realizedPreTaxPnlWon: 0,
            exAnte20dAdvWon: req.info.adv20Won,
            exAnte20dAdvPct: advPct,
            deferReason: null,
            subSleeve: sub,
          });

          const existingPos = m.positions.get(req.code);
          if (existingPos) {
            m.positions.set(req.code, {
              ...existingPos,
              qty: existingPos.qty + qty,
              totalCostBasisWon: existingPos.totalCostBasisWon + totalOutflowWon,
            });
          } else {
            m.positions.set(req.code, {
              code: req.code,
              instrumentKind: req.info.bundle.instrumentKind,
              taxCategory: req.info.spec.taxCategory,
              qty,
              unlistedLockedQty: 0,
              unlistedLockedLots: [],
              totalCostBasisWon: totalOutflowWon,
              entryDate: evalIso,
              lastTradableRawClose: req.info.todayRaw!.close,
              isHaltedToday: false,
              ...(sub ? { subSleeve: sub } : {}),
            });
          }

          if (options.isPassiveBenchmark) {
            m.benchmarkEntered = true;
          }
        }
      };

      // m7: 동결 설정의 활성 슬리피지 티어(cfg.slippageTiersBps) × 8개 실제 원장 시가 체결 집행
      const sealedTargets = matchedIntent.payload.targets;
      const bandAbs = matchedIntent.payload.rebalanceBandAbs;
      for (const bps of activeTiers) {
        const map = bps === 5 ? ledgers5bp : ledgers10bp;
        executePortfolioSliceAtOpen(
          map.get('sleeve_a_b5a_top4_fixed2022')!,
          sealedTargets.sleeveA,
          { enforceAdvCap: true, bandAbs },
        );
        executePortfolioSliceAtOpen(
          map.get('sleeve_b_a1b_pension_spot98')!,
          sealedTargets.sleeveBPension,
          { enforceAdvCap: true, bandAbs },
        );
        executePortfolioSliceAtOpen(
          map.get('shadow_b_a1b_full110')!,
          sealedTargets.shadowBFull,
          { enforceAdvCap: true, bandAbs },
        );
        const singleGen = map.get('shadow_single_general_38_5')!;
        executePortfolioSliceAtOpen(singleGen, sealedTargets.sleeveA, {
          subSleeve: 'A',
          enforceAdvCap: true,
          bandAbs,
        });
        executePortfolioSliceAtOpen(singleGen, sealedTargets.sleeveBPension, {
          subSleeve: 'B',
          enforceAdvCap: true,
          bandAbs,
        });
        executePortfolioSliceAtOpen(
          map.get('shadow_irp_70pct')!,
          sealedTargets.shadowIrp70,
          { enforceAdvCap: true, bandAbs },
        );
        executePortfolioSliceAtOpen(
          map.get('shadow_a_top3_exploratory')!,
          sealedTargets.shadowATop3,
          { enforceAdvCap: true, bandAbs },
        );

        const bm1 = map.get('bm1_kodex200_bh')!;
        executePortfolioSliceAtOpen(
          bm1,
          bm1.benchmarkEntered ? null : { [cfg.bm1Code]: 1.0 },
          { enforceAdvCap: false, bandAbs: 0, isPassiveBenchmark: true },
        );
        const bm2 = map.get('bm2_tiger_spx_bh')!;
        executePortfolioSliceAtOpen(
          bm2,
          bm2.benchmarkEntered ? null : { [cfg.bm2Code]: 1.0 },
          { enforceAdvCap: false, bandAbs: 0, isPassiveBenchmark: true },
        );
      }
    }

    // 1-h) 연말 도달 시 금융소득종합과세(`38.5%`, `2,000만 원` 초과분 `+23.1%p`) 추가 과세 정산
    const isYearEndTradingDay = clock.targetExecDate.slice(0, 4) !== yearKey;
    if (isYearEndTradingDay) {
      const surtaxRate = Math.max(
        0,
        cfg.comprehensiveMarginalTaxRate - cfg.generalDividendWithholdingRate,
      );
      for (const m of allMutableLedgers()) {
        if (
          m.accountTaxKind !== 'general_comp_38_5' ||
          m.compTaxSettledYears.has(yearKey)
        ) {
          continue;
        }
        m.compTaxSettledYears.add(yearKey);
        const finIncome = m.annualFinancialIncomeWon.get(yearKey) ?? 0;
        const excess = Math.max(0, finIncome - cfg.comprehensiveTaxThresholdWon);
        const surtaxDue = Math.round(excess * surtaxRate);
        if (surtaxDue <= 0) continue;

        // 현금 부족 시 종가 기준 보유 주식/ETF 일부 청산으로 충당하여 cashWon >= 0 유지
        if (m.cashWon < surtaxDue) {
          for (const [code, pos] of Array.from(m.positions.entries())) {
            if (m.cashWon >= surtaxDue) break;
            const b = params.symbolsByCode.get(code);
            const rawB = b ? findBarOnYmd(b.rawBars, evalYmd) : null;
            if (!isTradableDailyBar(rawB)) continue;
            const sellable = Math.max(0, pos.qty - pos.unlistedLockedQty);
            if (sellable <= 0) continue;
            const deficit = surtaxDue - m.cashWon;
            const sellPrice = computeAdverseSellExecPrice(
              rawB.close,
              m.slippageBps,
              true,
              pos.instrumentKind,
            );
            const qty = Math.min(
              sellable,
              Math.max(1, Math.ceil(deficit / Math.max(1, sellPrice * 0.995))),
            );
            const gross = qty * sellPrice;
            const fee = Math.round((gross * cfg.feeBps) / 10_000);
            const txBps =
              pos.instrumentKind === 'stock'
                ? cfg.stockSellTransactionTaxBps
                : cfg.etfSellTransactionTaxBps;
            const txTax = Math.round((gross * txBps) / 10_000);
            const netIn = Math.max(0, gross - fee - txTax);
            addCashToLedger(m, netIn, pos.subSleeve);
            m.cumFeeWon += fee;
            m.cumSellTxTaxWon += txTax;
            const propCost =
              qty === pos.qty
                ? pos.totalCostBasisWon
                : Math.round((pos.totalCostBasisWon * qty) / pos.qty);
            if (qty === pos.qty) {
              m.positions.delete(code);
            } else {
              m.positions.set(code, {
                ...pos,
                qty: pos.qty - qty,
                totalCostBasisWon: Math.max(0, pos.totalCostBasisWon - propCost),
              });
            }
          }
        }

        const deducted = Math.min(m.cashWon, surtaxDue);
        if (m.portfolioId === 'shadow_single_general_38_5') {
          const fromB = Math.min(m.subCashBWon ?? 0, deducted);
          const fromA = deducted - fromB;
          m.subCashBWon = (m.subCashBWon ?? 0) - fromB;
          m.subCashAWon = (m.subCashAWon ?? 0) - fromA;
        }
        m.cashWon -= deducted;
        m.cumIncomeTaxWon += deducted;
      }
    }

    // 1-i) 장 마감 원시 종가(`Close_raw[T]`) 시가평가(HALTED 종목은 직전 정상 원시 종가 유지) 및 불변식 검사
    let invariantBugDetail: string | null = null;
    const buildSummariesForTier = (
      bps: ForwardSlippageBps,
    ): {
      frozenMap: Readonly<Record<ForwardActualPortfolioId, ForwardPortfolioLedgerState>>;
      summaries: readonly ForwardPortfolioSettlementSummary[];
    } => {
      const map = bps === 5 ? ledgers5bp : ledgers10bp;
      const frozenObj = {} as Record<
        ForwardActualPortfolioId,
        ForwardPortfolioLedgerState
      >;
      const byId = new Map<string, ForwardPortfolioSettlementSummary>();

      for (const pid of FORWARD_ACTUAL_PORTFOLIO_IDS) {
        const m = map.get(pid)!;
        let mv = 0;
        const haltedCodes: string[] = [];

        for (const [code, pos] of m.positions.entries()) {
          if (pos.qty < 0 || pos.unlistedLockedQty < 0 || pos.unlistedLockedQty > pos.qty) {
            invariantBugDetail = `포지션 수량 불변식 위반(${pid}, ${code}, qty=${pos.qty}, locked=${pos.unlistedLockedQty})`;
          }
          const bundle = params.symbolsByCode.get(code);
          const rawB = bundle ? findBarOnYmd(bundle.rawBars, evalYmd) : null;
          const hold = activeHolds.get(code);
          const tradableToday = !hold && isTradableDailyBar(rawB);
          const markClose = hold
            ? hold.frozenRawClose
            : tradableToday
              ? rawB!.close
              : pos.lastTradableRawClose;
          if (!tradableToday) {
            haltedCodes.push(code);
          }
          m.positions.set(code, {
            ...pos,
            lastTradableRawClose: markClose,
            isHaltedToday: !tradableToday,
          });
          mv += Math.round(pos.qty * markClose);
        }

        if (m.cashWon < 0) {
          invariantBugDetail = `현금 음수 불변식 위반(${pid}, ${bps}bp, cashWon=${m.cashWon})`;
        }

        m.marketValueWon = mv;
        m.equityWon = m.cashWon + m.receivableDivWon + mv;
        m.peakEquityWon = Math.max(m.peakEquityWon, m.equityWon);
        m.drawdownPct =
          m.peakEquityWon > 0
            ? ((m.peakEquityWon - m.equityWon) / m.peakEquityWon) * 100
            : 0;
        m.maxDrawdownPct = Math.max(m.maxDrawdownPct, m.drawdownPct);

        const maxAdvPct =
          maxAdvPctByPortfolioSlippage.get(`${pid}:${bps}`) ?? 0;
        const enforceCapOnPortfolio =
          pid !== 'bm1_kodex200_bh' && pid !== 'bm2_tiger_spx_bh';
        if (
          enforceCapOnPortfolio &&
          maxAdvPct > cfg.maxDailyOrderPctOf20dMedianAdv + 1e-6
        ) {
          invariantBugDetail = `일간 자발적 체결 ADV 하드 캡(${cfg.maxDailyOrderPctOf20dMedianAdv}%) 초과 위반(${pid}, ${bps}bp, actual=${maxAdvPct.toFixed(4)}%)`;
        }

        frozenObj[pid] = freezeMutableLedger(m);
        haltedCodes.sort(compareAsciiLex);
        byId.set(pid, {
          portfolioId: pid,
          slippageBps: bps,
          cashWon: m.cashWon,
          receivableDivWon: m.receivableDivWon,
          marketValueWon: m.marketValueWon,
          equityWon: m.equityWon,
          peakEquityWon: m.peakEquityWon,
          totalReturnPct:
            m.initialCapitalWon > 0
              ? (m.equityWon / m.initialCapitalWon - 1) * 100
              : 0,
          drawdownPct: m.drawdownPct,
          maxDrawdownPct: m.maxDrawdownPct,
          cumFeeWon: m.cumFeeWon,
          cumSellTxTaxWon: m.cumSellTxTaxWon,
          cumIncomeTaxWon: m.cumIncomeTaxWon,
          maxDailyAdvPct: maxAdvPct,
          haltedCodes,
        });
      }

      const buildZeroTransferSum = (
        sumId: 'combined_ab_50_50_pension' | 'bm3_two_account_no_transfer',
        leg1: ForwardPortfolioSettlementSummary,
        leg2: ForwardPortfolioSettlementSummary,
        initSumWon: number,
      ): ForwardPortfolioSettlementSummary => {
        const { prevPeakWon, prevMaxMddPct } = extractCombinedPeakFromHistory(
          allRecords,
          bps,
          sumId,
          initSumWon,
        );
        const eq = leg1.equityWon + leg2.equityWon;
        const peak = Math.max(prevPeakWon, eq);
        const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
        const maxDd = Math.max(prevMaxMddPct, dd);
        const halted = Array.from(
          new Set([...leg1.haltedCodes, ...leg2.haltedCodes]),
        ).sort(compareAsciiLex);
        return {
          portfolioId: sumId,
          slippageBps: bps,
          cashWon: leg1.cashWon + leg2.cashWon,
          receivableDivWon: leg1.receivableDivWon + leg2.receivableDivWon,
          marketValueWon: leg1.marketValueWon + leg2.marketValueWon,
          equityWon: eq,
          peakEquityWon: peak,
          totalReturnPct: initSumWon > 0 ? (eq / initSumWon - 1) * 100 : 0,
          drawdownPct: dd,
          maxDrawdownPct: maxDd,
          cumFeeWon: leg1.cumFeeWon + leg2.cumFeeWon,
          cumSellTxTaxWon: leg1.cumSellTxTaxWon + leg2.cumSellTxTaxWon,
          cumIncomeTaxWon: leg1.cumIncomeTaxWon + leg2.cumIncomeTaxWon,
          maxDailyAdvPct: Math.max(leg1.maxDailyAdvPct, leg2.maxDailyAdvPct),
          haltedCodes: halted,
        };
      };

      const totalInitWon =
        cfg.sleeveAInitialCapitalWon + cfg.sleeveBInitialCapitalWon;
      const combinedAb = buildZeroTransferSum(
        'combined_ab_50_50_pension',
        byId.get('sleeve_a_b5a_top4_fixed2022')!,
        byId.get('sleeve_b_a1b_pension_spot98')!,
        totalInitWon,
      );
      const bm3 = buildZeroTransferSum(
        'bm3_two_account_no_transfer',
        byId.get('bm1_kodex200_bh')!,
        byId.get('bm2_tiger_spx_bh')!,
        totalInitWon,
      );

      const orderedSummaries: ForwardPortfolioSettlementSummary[] = [
        byId.get('sleeve_a_b5a_top4_fixed2022')!,
        byId.get('sleeve_b_a1b_pension_spot98')!,
        combinedAb,
        byId.get('shadow_b_a1b_full110')!,
        byId.get('shadow_single_general_38_5')!,
        byId.get('shadow_irp_70pct')!,
        byId.get('shadow_a_top3_exploratory')!,
        byId.get('bm1_kodex200_bh')!,
        byId.get('bm2_tiger_spx_bh')!,
        bm3,
      ];

      return { frozenMap: frozenObj, summaries: orderedSummaries };
    };

    const tier5 = activeTierSet.has(5)
      ? buildSummariesForTier(5)
      : { frozenMap: state.portfolios5bp, summaries: [] as readonly ForwardPortfolioSettlementSummary[] };
    const tier10 = activeTierSet.has(10)
      ? buildSummariesForTier(10)
      : { frozenMap: state.portfolios10bp, summaries: [] as readonly ForwardPortfolioSettlementSummary[] };
    const judgeTier = activeTierSet.has(10) ? tier10 : tier5;

    // 1-j) M4 & n3 & n5 판정 게이트 상태 평가
    const settledDaysNow = state.settledTradingDays + 1;
    const s10ById = new Map(judgeTier.summaries.map((s) => [s.portfolioId, s]));
    const sA10 = s10ById.get('sleeve_a_b5a_top4_fixed2022')!;
    const sBPen10 = s10ById.get('sleeve_b_a1b_pension_spot98')!;
    const sBFull10 = s10ById.get('shadow_b_a1b_full110')!;
    const sComb10 = s10ById.get('combined_ab_50_50_pension')!;
    const sSingle385_10 = s10ById.get('shadow_single_general_38_5')!;
    const sIrp70_10 = s10ById.get('shadow_irp_70pct')!;
    const sBm3_10 = s10ById.get('bm3_two_account_no_transfer')!;

    // 주력 원장(슬리브 A / 슬리브 B-Pension) 최대 연속 청산 지연 일수 계산 (탐색 대조군은 제외!)
    let maxExitStallDays = 0;
    let stallOffender: string | null = null;
    for (const primaryPid of [
      'sleeve_a_b5a_top4_fixed2022',
      'sleeve_b_a1b_pension_spot98',
    ] as const) {
      for (const [code, days] of Object.entries(
        judgeTier.frozenMap[primaryPid].exitStallDaysByCode,
      )) {
        if (days > maxExitStallDays) {
          maxExitStallDays = days;
          stallOffender = `${primaryPid}:${code}(${days}일)`;
        }
      }
    }

    let killSwitchReason: ForwardKillSwitchReason | null = null;
    let killSwitchDetail: string | null = null;
    if (invariantBugDetail !== null) {
      killSwitchReason = 'ENGINE_INVARIANT_BUG_OR_TAMPER';
      killSwitchDetail = invariantBugDetail;
    } else if (
      sA10.maxDrawdownPct > cfg.killSwitchThresholds.sleeveAMaxMdd10bpPct
    ) {
      killSwitchReason = 'MDD_BREACH';
      killSwitchDetail = `주력 슬리브 A 10bp MDD(${sA10.maxDrawdownPct.toFixed(2)}%) > 상한(${cfg.killSwitchThresholds.sleeveAMaxMdd10bpPct}%)`;
    } else if (
      sBPen10.maxDrawdownPct > cfg.killSwitchThresholds.sleeveBPensionMaxMdd10bpPct
    ) {
      killSwitchReason = 'MDD_BREACH';
      killSwitchDetail = `주력 슬리브 B-Pension 10bp MDD(${sBPen10.maxDrawdownPct.toFixed(2)}%) > 상한(${cfg.killSwitchThresholds.sleeveBPensionMaxMdd10bpPct}%)`;
    } else if (
      sComb10.maxDrawdownPct > cfg.killSwitchThresholds.combinedAbMaxMdd10bpPct
    ) {
      killSwitchReason = 'MDD_BREACH';
      killSwitchDetail = `무이체 합산 AB-50:50-Pension 10bp MDD(${sComb10.maxDrawdownPct.toFixed(2)}%) > 상한(${cfg.killSwitchThresholds.combinedAbMaxMdd10bpPct}%)`;
    } else if (
      maxExitStallDays >= cfg.killSwitchThresholds.maxConsecutiveExitStallDays
    ) {
      killSwitchReason = 'LIQUIDITY_EXIT_STALL';
      killSwitchDetail = `거래 가능일 기준 연속 ${maxExitStallDays}거래일 전량 청산 미소진(${stallOffender ?? ''})`;
    }

    const excess10bpPctPt = sComb10.totalReturnPct - sBm3_10.totalReturnPct;
    const interim122dTriggered =
      settledDaysNow >= cfg.evaluationGates.interimTradingDays &&
      excess10bpPctPt < cfg.evaluationGates.interimP10ExcessPctPt &&
      sComb10.maxDrawdownPct - sBm3_10.maxDrawdownPct >=
        cfg.evaluationGates.interimMaxWorseMddVsBm3PctPt;

    const overheatedThemeP90Warning =
      settledDaysNow >= cfg.evaluationGates.finalTradingDays &&
      excess10bpPctPt > cfg.evaluationGates.finalP90ExcessPctPt;

    const annualizedSleeveASellTxTaxWon =
      settledDaysNow > 0
        ? Math.round(
            (sA10.cumSellTxTaxWon * cfg.evaluationGates.finalTradingDays) /
              settledDaysNow,
          )
        : 0;
    const sleeveASellTxTaxWithinBudget =
      annualizedSleeveASellTxTaxWon <=
      cfg.evaluationGates.maxAnnualSleeveASellTxTaxWon;

    let verdict: ForwardFinalVerdictCode = 'IN_PROGRESS';
    if (killSwitchReason !== null) {
      verdict = 'MODEL_FALSIFIED';
    } else if (settledDaysNow >= cfg.evaluationGates.finalTradingDays) {
      if (excess10bpPctPt < cfg.evaluationGates.finalP10ExcessPctPt) {
        verdict = 'MODEL_FALSIFIED';
      } else if (excess10bpPctPt <= 0) {
        verdict = 'MODEL_CONSISTENT_HOLD';
      } else if (
        missedSealCount <= cfg.killSwitchThresholds.maxMissedSealCount &&
        sleeveASellTxTaxWithinBudget
      ) {
        verdict = 'ELIGIBLE_FOR_SATELLITE_REVIEW';
      } else {
        verdict = 'MODEL_CONSISTENT_HOLD';
      }
    } else if (interim122dTriggered) {
      verdict = 'EARLY_REVIEW_REQUIRED_122D';
    }

    const maxDailyVoluntaryAdvPct = Math.max(
      state.latestGateSummary?.maxDailyVoluntaryAdvPct ?? 0,
      sA10.maxDailyAdvPct,
      sBPen10.maxDailyAdvPct,
    );

    latestGateSummary = {
      settledTradingDays: settledDaysNow,
      latestStepIndex: clock.stepIndex,
      missedSealCount,
      consecutiveWitnessMissing: state.consecutiveWitnessMissing,
      totalWitnessMissing: state.totalWitnessMissing,
      killSwitchTriggered: killSwitchReason !== null,
      killSwitchReason,
      killSwitchDetail,
      mdd10bpByPortfolioPct: {
        sleeveA: sA10.maxDrawdownPct,
        sleeveBPension: sBPen10.maxDrawdownPct,
        shadowBFull: sBFull10.maxDrawdownPct,
        combinedAbPension: sComb10.maxDrawdownPct,
        bm3NoTransfer: sBm3_10.maxDrawdownPct,
      },
      maxConsecutiveExitStallDays: maxExitStallDays,
      maxDailyVoluntaryAdvPct,
      excessReturn10bpVsBm3PctPt: excess10bpPctPt,
      absReturn10bpCombinedPct: sComb10.totalReturnPct,
      taxAlpha10bpSavedWon: sComb10.equityWon - sSingle385_10.equityWon,
      irp70CapDrag10bpWon: sBPen10.equityWon - sIrp70_10.equityWon,
      interim122dTriggered,
      overheatedThemeP90Warning,
      sleeveASellTxTaxWithinBudget,
      verdict,
      predictionBandCaveatNote: cfg.predictionBandCaveatNote,
    };

    // m4 & r2: 크래시 고아 레코드가 존재하는 경우 키뿐 아니라 정규화 payload 해시가 100% 일치하는지 검증한 뒤 미기록분만 append한다.
    const stagedByOrphanKey = new Map(
      stagedPhase1Records.map((item) => [item.orphanKey, item]),
    );
    const verifiedExistingOrphanKeys = new Set<string>();
    for (const orphanRec of state.uncommittedPreSettlementRecords) {
      const ident = computePreSettlementOrphanIdentity(orphanRec);
      const matched = ident ? stagedByOrphanKey.get(ident.orphanKey) : undefined;
      if (
        !ident ||
        !matched ||
        matched.normalizedPayloadSha256 !== ident.normalizedPayloadSha256
      ) {
        throw new ForwardPaperError(
          'ORPHAN_PAYLOAD_MISMATCH',
          `미완결 크래시 고아 레코드(seq=${orphanRec.seq}, key=${ident?.orphanKey ?? orphanRec.recordType})의 정규화 payload 해시가 재실행 계산 결과와 불일치합니다. 임의 대체·병합을 중단하므로 정본 감사 및 백업 복구를 수행하세요.`,
          {
            orphanSeq: orphanRec.seq,
            orphanRecordType: orphanRec.recordType,
            orphanKey: ident?.orphanKey ?? null,
            orphanPayloadSha256: ident?.normalizedPayloadSha256 ?? null,
            computedPayloadSha256: matched?.normalizedPayloadSha256 ?? null,
          },
        );
      }
      verifiedExistingOrphanKeys.add(ident.orphanKey);
    }

    for (const staged of stagedPhase1Records) {
      if (verifiedExistingOrphanKeys.has(staged.orphanKey)) {
        continue;
      }
      emitRecord(staged.recordType, staged.payload);
    }

    const sortedPendingHolds = Array.from(activeHolds.values()).sort((a, b) =>
      compareAsciiLex(a.code, b.code),
    );

    const frozenHoldsForAi = new Map<string, PendingCorporateActionHold>();
    for (const [holdCode, hold] of activeHolds.entries()) {
      if (!releasingHoldCodes.has(holdCode)) {
        frozenHoldsForAi.set(holdCode, hold);
      }
    }

    const aiAlphaSettlements = settleAllAiAlphaTracksForDay({
      cfg,
      state,
      evalIso,
      evalYmd,
      settlementMode,
      matchedIntent: matchedIntent?.payload ?? null,
      symbolsByCode: params.symbolsByCode,
      activeTiers,
      corporateActionContext: {
        unifiedDividends,
        eligibleShareEvents,
        eligibleMergers,
        eligibleDelistings,
        frozenHoldsByCode: frozenHoldsForAi,
        priorPendingHolds: state.pendingCorporateActionHolds,
        appliedEventIds,
      },
    });

    const sortedAppliedEventIds = Array.from(appliedEventIds).sort(compareAsciiLex);

    settlementRecord = emitRecord('SETTLEMENT_SEALED', {
      stepIndex: settlementStepIndex,
      execDate: evalIso,
      settlementMode,
      intentSealSha256,
      inputBarsSnapshotSha256: barSnapshot.inputBarsSnapshotSha256,
      missedSealCount,
      portfolios5bp: tier5.frozenMap,
      portfolios10bp: tier10.frozenMap,
      summaries5bp: tier5.summaries,
      summaries10bp: tier10.summaries,
      trades: tradesToday,
      gateSummary: latestGateSummary,
      pendingCorporateActionHolds: sortedPendingHolds,
      appliedCorporateActionEventIds: sortedAppliedEventIds,
      quarantinedUniverseSuspects,
      ...(aiAlphaSettlements ? { aiAlphaSettlements } : {}),
    });

    // 킬스위치 발동 시 즉시 영구 중단 레코드 봉인 후 반환
    if (killSwitchReason !== null) {
      emitRecord('HALTED_KILL_SWITCH', {
        asOfDate: evalIso,
        reason: killSwitchReason,
        detail: killSwitchDetail ?? killSwitchReason,
        gateSummary: latestGateSummary,
      });
      return {
        status: 'SETTLED_AND_HALTED',
        evalDate: evalIso,
        stepIndex: clock.stepIndex,
        settlementMode,
        pendingCorporateActions: [],
        pendingCorporateActionHolds: sortedPendingHolds,
        quarantinedUniverseSuspects,
        inputBarsSnapshotSha256: barSnapshot.inputBarsSnapshotSha256,
        settlementRecord,
        intentRecord: null,
        gateSummary: latestGateSummary,
      };
    }

    // 244거래일(또는 설정된 finalTradingDays) 완주 시 완료 레코드 봉인 후 반환
    if (settledDaysNow >= cfg.evaluationGates.finalTradingDays) {
      emitRecord('COMPLETED_244D', {
        completedDate: evalIso,
        gateSummary: latestGateSummary,
      });
      return {
        status: 'COMPLETED_244D',
        evalDate: evalIso,
        stepIndex: clock.stepIndex,
        settlementMode,
        pendingCorporateActions: [],
        pendingCorporateActionHolds: sortedPendingHolds,
        quarantinedUniverseSuspects,
        inputBarsSnapshotSha256: barSnapshot.inputBarsSnapshotSha256,
        settlementRecord,
        intentRecord: null,
        gateSummary: latestGateSummary,
      };
    }

    // B2: 누적 MISSED_SEAL_HOLD > 5회 초과 시 운영 환경 점검 보류 상태로 전환
    if (missedSealCount > cfg.killSwitchThresholds.maxMissedSealCount) {
      emitRecord('PAUSED_OPS_INSPECTION', {
        asOfDate: evalIso,
        pauseKind: 'MISSED_SEAL_LIMIT_EXCEEDED',
        missedSealCount,
        consecutiveWitnessMissing: state.consecutiveWitnessMissing,
        detail: `누적 봉인 누락 횟수(${missedSealCount}회)가 허용 상한(${cfg.killSwitchThresholds.maxMissedSealCount}회)을 초과하여 운영 점검 보류로 전환합니다.`,
      });
      return {
        status: 'SETTLED_AND_PAUSED',
        evalDate: evalIso,
        stepIndex: clock.stepIndex,
        settlementMode,
        pendingCorporateActions: [],
        pendingCorporateActionHolds: sortedPendingHolds,
        quarantinedUniverseSuspects,
        inputBarsSnapshotSha256: barSnapshot.inputBarsSnapshotSha256,
        settlementRecord,
        intentRecord: null,
        gateSummary: latestGateSummary,
      };
    }
  }

  const finalPendingHolds = Array.from(activeHolds.values()).sort((a, b) =>
    compareAsciiLex(a.code, b.code),
  );

  // B-1: 이미 봉인 마감(nextTradingDay 08:00 KST)을 넘긴 과거 누락 거래일 catch-up 시 사후 소급 INTENT 봉인을 생략한다.
  if (params.skipIntentSeal === true) {
    return {
      status: 'SETTLED_AND_SEALED',
      evalDate: evalIso,
      stepIndex: clock.stepIndex,
      settlementMode,
      pendingCorporateActions: [],
      pendingCorporateActionHolds: finalPendingHolds,
      quarantinedUniverseSuspects,
      inputBarsSnapshotSha256: barSnapshot.inputBarsSnapshotSha256,
      settlementRecord,
      intentRecord: null,
      gateSummary: latestGateSummary,
    };
  }

  // =========================================================================
  // 2단계: 당일(`evalDate`) 종가 신호 기반 익일(`targetExecDate`) 사전 주문서 봉인
  // =========================================================================
  const quarantinedUniverseCodes = Array.from(
    new Set(quarantinedUniverseSuspects.map((s) => s.code)),
  ).sort(compareAsciiLex);
  const excludedCandidateCodes = new Set<string>([
    ...quarantinedUniverseCodes,
    ...activeHolds.keys(),
  ]);

  const { kospiBullGate, targets } = computeForwardIntentTargetsAtSignalClose({
    signalDate: evalIso,
    isRebalanceDay: clock.isRebalanceDay,
    cfg,
    symbolsByCode: params.symbolsByCode,
    excludedCandidateCodes,
  });

  const pendingExits5bp = {} as Record<ForwardActualPortfolioId, readonly string[]>;
  const pendingExits10bp = {} as Record<ForwardActualPortfolioId, readonly string[]>;
  for (const pid of FORWARD_ACTUAL_PORTFOLIO_IDS) {
    pendingExits5bp[pid] = Array.from(
      ledgers5bp.get(pid)!.pendingFullExitCodes,
    ).sort(compareAsciiLex);
    pendingExits10bp[pid] = Array.from(
      ledgers10bp.get(pid)!.pendingFullExitCodes,
    ).sort(compareAsciiLex);
  }

  const intentRecord = emitRecord('INTENT_SEALED', {
    stepIndex: clock.stepIndex,
    signalDate: evalIso,
    targetExecDate: clock.targetExecDate,
    isRebalanceDay: clock.isRebalanceDay,
    kospiBullGate,
    inputBarsSnapshotSha256: barSnapshot.inputBarsSnapshotSha256,
    rebalanceBandAbs: cfg.rebalanceBandAbs,
    targets,
    pendingExits5bp,
    pendingExits10bp,
    ...(quarantinedUniverseCodes.length > 0 ? { quarantinedUniverseCodes } : {}),
    ...(prevalidatedAiAlphaIntents ? { aiAlphaIntents: prevalidatedAiAlphaIntents } : {}),
    ...(prevalidatedAiAlphaSeal?.snapshotSha256 !== undefined
      ? { aiAlphaSnapshotSha256: prevalidatedAiAlphaSeal.snapshotSha256 }
      : {}),
    ...(prevalidatedAiAlphaSeal?.quarantineReason !== undefined
      ? { aiAlphaQuarantineReason: prevalidatedAiAlphaSeal.quarantineReason }
      : {}),
  });

  // 외부 증인 게시 결과(`M3` · `n3`)가 함께 전달된 경우 기록 및 연속 장애 임계치 점검
  let pausedByWitness = false;
  if (params.witnessOutcome) {
    if (params.witnessOutcome.status === 'anchored') {
      emitRecord('WITNESS_ANCHORED', {
        intentSeq: intentRecord.seq,
        intentSealSha256: intentRecord.recordSha256,
        signalDate: evalIso,
        targetExecDate: clock.targetExecDate,
        witnessReceiptId: params.witnessOutcome.witnessReceiptId,
        anchoredAtIso:
          params.witnessOutcome.anchoredAtIso ?? params.recordedAtIso,
      });
    } else {
      const nextConsecutive = state.consecutiveWitnessMissing + 1;
      const nextTotal = state.totalWitnessMissing + 1;
      emitRecord('WITNESS_MISSING', {
        intentSeq: intentRecord.seq,
        intentSealSha256: intentRecord.recordSha256,
        signalDate: evalIso,
        targetExecDate: clock.targetExecDate,
        consecutiveWitnessMissing: nextConsecutive,
        totalWitnessMissing: nextTotal,
        failureReason: params.witnessOutcome.failureReason,
      });
      if (
        nextConsecutive >= cfg.killSwitchThresholds.maxConsecutiveWitnessMissing
      ) {
        pausedByWitness = true;
        emitRecord('PAUSED_OPS_INSPECTION', {
          asOfDate: evalIso,
          pauseKind: 'CONSECUTIVE_WITNESS_OUTAGE',
          missedSealCount,
          consecutiveWitnessMissing: nextConsecutive,
          detail: `외부 타임스탬프 증인 영수증이 연속 ${nextConsecutive}회 누락(임계치 ${cfg.killSwitchThresholds.maxConsecutiveWitnessMissing}회)되어 증인 채널 복구 전까지 전진 실행을 보류합니다.`,
        });
      }
    }
  }

  return {
    status: pausedByWitness
      ? 'SETTLED_AND_PAUSED'
      : needsSettlementToday
        ? 'SETTLED_AND_SEALED'
        : 'SEALED_T0_INTENT',
    evalDate: evalIso,
    stepIndex: clock.stepIndex,
    settlementMode,
    pendingCorporateActions: [],
    pendingCorporateActionHolds: finalPendingHolds,
    quarantinedUniverseSuspects,
    inputBarsSnapshotSha256: barSnapshot.inputBarsSnapshotSha256,
    settlementRecord,
    intentRecord,
    gateSummary: latestGateSummary,
  };
}

export interface CatchUpForwardPaperParams
  extends Omit<StepForwardPaperDayParams, 'evalDate' | 'skipIntentSeal'> {
  readonly targetEvalDate: string;
  /** S3-m2: 아침 복구 슬롯에서 수집 완료 시점이 이미 targetExecDate 08:00 KST 봉인 마감을 넘겼을 때 당일 사후 INTENT 봉인을 생략해 익일 MISSED_SEAL_HOLD로 전환한다. */
  readonly skipFinalIntentSeal?: boolean;
}

export interface CatchUpForwardPaperResult {
  readonly targetEvalDate: string;
  readonly steps: readonly StepForwardPaperDayResult[];
  readonly finalStep: StepForwardPaperDayResult;
  readonly caughtUpIntermediateDates: readonly string[];
}

function sliceSymbolMapStrictlyUpToYmd(
  symbolsByCode: ReadonlyMap<string, ForwardSymbolBarBundle>,
  maxYmd: string,
): Map<string, ForwardSymbolBarBundle> {
  const out = new Map<string, ForwardSymbolBarBundle>();
  for (const [code, b] of symbolsByCode.entries()) {
    const rawBars = b.rawBars.filter((bar) => bar.date <= maxYmd);
    const adjustedBars = b.adjustedBars.filter((bar) => bar.date <= maxYmd);
    if (rawBars.length === 0 && adjustedBars.length === 0) continue;
    out.set(code, {
      code: b.code,
      name: b.name,
      instrumentKind: b.instrumentKind,
      rawBars,
      adjustedBars,
    });
  }
  return out;
}

/**
 * B-1 순차 Catch-Up 실행기:
 * - 정전·장애로 하루 이상 장후 배치가 누락된 뒤 `targetEvalDate`에 재개될 때,
 *   `(lastSettledDate ?? startedDate, targetEvalDate]` 구간의 모든 KRX 개장 거래일을 하루씩 순서대로 진행한다.
 * - 이미 봉인 마감(`nextTradingDay 08:00 KST`)이 지난 중간 누락 거래일은 `skipIntentSeal: true`로 실행하여
 *   해당 날짜(`exDate === day`)의 verified 기업행위·배당·상폐/합병·연말 종합과세는 100% 정산하되 사후 소급 주문서 봉인은 금지하며,
 *   이로 인해 다음 거래일은 사전 주문서 부재로 `MISSED_SEAL_HOLD` 무거래 진행 후 `targetEvalDate`에서 익일 주문서 봉인을 정상 재개한다.
 */
export function catchUpForwardPaperThroughDate(
  params: CatchUpForwardPaperParams,
): CatchUpForwardPaperResult {
  const targetIso = toIsoCalendarDate(params.targetEvalDate, 'targetEvalDate');
  const verified = loadVerifiedForwardChainOrThrow(params.ledgerDir, {
    quarantineTruncatedTail: params.quarantineTruncatedTail ?? false,
  });
  const state = verified.state;
  if (!state) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      '부트스트랩되지 않은 빈 원장입니다.',
    );
  }

  const anchorIso = state.lastSettledExecDate ?? state.startedDate;
  if (compareAsciiLex(targetIso, anchorIso) <= 0) {
    const single = stepForwardPaperDay({
      ...params,
      evalDate: targetIso,
      skipIntentSeal: params.skipFinalIntentSeal === true,
    });
    return {
      targetEvalDate: targetIso,
      steps: [single],
      finalStep: single,
      caughtUpIntermediateDates: [],
    };
  }

  // targetIso 유효 KRX 거래일 선검증
  computeForwardKrxStepClock({
    t0Date: state.startedDate,
    signalDate: targetIso,
    rebalanceEveryTradingDays: state.frozenConfig.rebalanceEveryTradingDays,
    phaseOffset: state.frozenConfig.phaseOffset,
    exchangeNotice: params.exchangeNotice,
    allowHistoricalReplayYears: params.allowHistoricalReplayYears,
  });

  const allowHist = params.allowHistoricalReplayYears === true;
  const rawSeq = allowHist
    ? krxHistoricalTradingDates(anchorIso, targetIso)
    : krxTradingDates(anchorIso, targetIso);
  const pendingIsoDates = rawSeq.slice(1).map((ymd) => toIsoCalendarDate(ymd));
  if (pendingIsoDates.length === 0) {
    const single = stepForwardPaperDay({
      ...params,
      evalDate: targetIso,
      skipIntentSeal: params.skipFinalIntentSeal === true,
    });
    return {
      targetEvalDate: targetIso,
      steps: [single],
      finalStep: single,
      caughtUpIntermediateDates: [],
    };
  }

  const steps: StepForwardPaperDayResult[] = [];
  const caughtUpIntermediateDates: string[] = [];

  for (const dayIso of pendingIsoDates) {
    const isIntermediateMissedDay = compareAsciiLex(dayIso, targetIso) < 0;
    const daySymbols = isIntermediateMissedDay
      ? sliceSymbolMapStrictlyUpToYmd(params.symbolsByCode, toCompactYmd(dayIso))
      : params.symbolsByCode;
    const shouldSkipIntent =
      isIntermediateMissedDay || params.skipFinalIntentSeal === true;

    const stepRes = stepForwardPaperDay({
      ...params,
      evalDate: dayIso,
      symbolsByCode: daySymbols,
      skipIntentSeal: shouldSkipIntent,
      witnessOutcome: shouldSkipIntent ? undefined : params.witnessOutcome,
      // B-1: 누락 중간 거래일에는 사후 소급 AI 인텐트를 절대 주입하지 않는다.
      aiAlphaIntents: shouldSkipIntent ? undefined : params.aiAlphaIntents,
      aiAlphaAsOfDate: shouldSkipIntent ? undefined : params.aiAlphaAsOfDate,
      aiAlphaSnapshotSha256: shouldSkipIntent ? undefined : params.aiAlphaSnapshotSha256,
      aiAlphaQuarantineReason: shouldSkipIntent ? undefined : params.aiAlphaQuarantineReason,
    });
    steps.push(stepRes);
    if (isIntermediateMissedDay) {
      caughtUpIntermediateDates.push(dayIso);
    }

    if (
      stepRes.status === 'CORP_ACTION_PENDING' ||
      stepRes.status === 'SETTLED_AND_HALTED' ||
      stepRes.status === 'SETTLED_AND_PAUSED' ||
      stepRes.status === 'COMPLETED_244D'
    ) {
      break;
    }
  }

  return {
    targetEvalDate: targetIso,
    steps,
    finalStep: steps[steps.length - 1]!,
    caughtUpIntermediateDates,
  };
}

/**
 * 봉인된 최신(또는 지정 `intentSeq`) 주문서에 대해 외부 타임스탬프 증인 영수증 성공/누락 결과를 별도 기록한다(`M3` & `n3`).
 */
export function recordForwardWitnessResult(params: {
  readonly ledgerDir: string;
  readonly recordedAtIso: string;
  readonly intentSeq?: number;
  readonly outcome:
    | {
        readonly status: 'anchored';
        readonly witnessReceiptId: string;
        readonly witnessKind?: ForwardWitnessChannelKind;
        readonly lateReanchored?: boolean;
      }
    | { readonly status: 'missing'; readonly failureReason: string };
}): {
  readonly consecutiveWitnessMissing: number;
  readonly pausedByWitnessOutage: boolean;
} {
  const paths = resolveSafeForwardLedgerPaths(params.ledgerDir, { ensureDir: false });
  const verified = loadVerifiedForwardChainOrThrow(params.ledgerDir);
  const state = verified.state;
  if (!state) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      '부트스트랩되지 않은 원장에는 증인 영수증을 기록할 수 없습니다.',
    );
  }

  const targetIntentRec = [...verified.records]
    .reverse()
    .find(
      (r): r is ForwardChainRecord<'INTENT_SEALED'> =>
        r.recordType === 'INTENT_SEALED' &&
        (params.intentSeq === undefined || r.seq === params.intentSeq),
    );
  if (!targetIntentRec) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      `대상 INTENT_SEALED 레코드(seq=${String(params.intentSeq ?? 'latest')})를 찾을 수 없습니다.`,
    );
  }

  let nextSeq = state.headSeq + 1;
  let prevSha = state.headSha256;

  if (params.outcome.status === 'anchored') {
    const effectiveKind: ForwardWitnessChannelKind =
      params.outcome.witnessKind ??
      (params.outcome.witnessReceiptId.startsWith('local-')
        ? 'local_only'
        : 'external');
    const isLate = params.outcome.lateReanchored === true;
    const rec = buildSignedChainRecord({
      seq: nextSeq,
      runId: state.runId,
      recordType: 'WITNESS_ANCHORED',
      recordedAtIso: params.recordedAtIso,
      configFreezeSha256: state.configFreezeSha256,
      prevRecordSha256: prevSha,
      payload: {
        intentSeq: targetIntentRec.seq,
        intentSealSha256: targetIntentRec.recordSha256,
        signalDate: targetIntentRec.payload.signalDate,
        targetExecDate: targetIntentRec.payload.targetExecDate,
        witnessReceiptId: params.outcome.witnessReceiptId,
        anchoredAtIso: params.recordedAtIso,
        witnessKind: effectiveKind,
        ...(isLate ? { lateReanchored: true } : {}),
      },
    });
    appendForwardChainRecord(paths, rec);
    return {
      consecutiveWitnessMissing:
        effectiveKind === 'local_only' ? state.consecutiveWitnessMissing : 0,
      pausedByWitnessOutage: false,
    };
  }

  const nextConsecutive = state.consecutiveWitnessMissing + 1;
  const nextTotal = state.totalWitnessMissing + 1;
  const missRec = buildSignedChainRecord({
    seq: nextSeq,
    runId: state.runId,
    recordType: 'WITNESS_MISSING',
    recordedAtIso: params.recordedAtIso,
    configFreezeSha256: state.configFreezeSha256,
    prevRecordSha256: prevSha,
    payload: {
      intentSeq: targetIntentRec.seq,
      intentSealSha256: targetIntentRec.recordSha256,
      signalDate: targetIntentRec.payload.signalDate,
      targetExecDate: targetIntentRec.payload.targetExecDate,
      consecutiveWitnessMissing: nextConsecutive,
      totalWitnessMissing: nextTotal,
      failureReason: params.outcome.failureReason,
    },
  });
  appendForwardChainRecord(paths, missRec);
  nextSeq += 1;
  prevSha = missRec.recordSha256;

  let paused = false;
  if (
    nextConsecutive >=
    state.frozenConfig.killSwitchThresholds.maxConsecutiveWitnessMissing
  ) {
    paused = true;
    const pauseRec = buildSignedChainRecord({
      seq: nextSeq,
      runId: state.runId,
      recordType: 'PAUSED_OPS_INSPECTION',
      recordedAtIso: params.recordedAtIso,
      configFreezeSha256: state.configFreezeSha256,
      prevRecordSha256: prevSha,
      payload: {
        asOfDate: targetIntentRec.payload.signalDate,
        pauseKind: 'CONSECUTIVE_WITNESS_OUTAGE',
        missedSealCount: state.missedSealCount,
        consecutiveWitnessMissing: nextConsecutive,
        detail: `외부 증인 영수증 연속 ${nextConsecutive}회 누락으로 인해 전진 실행을 보류합니다.`,
      },
    });
    appendForwardChainRecord(paths, pauseRec);
  }

  return {
    consecutiveWitnessMissing: nextConsecutive,
    pausedByWitnessOutage: paused,
  };
}

// ============================================================================
// AI Alpha 3트랙 무주문 전진검증(Shadow/Paper-Forward) 인텐트 검증 및 raw 시가 정산
// ============================================================================

const AI_ALPHA_SNAPSHOT_SHA256_RE = /^[0-9a-f]{64}$/;

interface ValidatedAiAlphaSealBundle {
  readonly intents: Readonly<Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackIntent>>>;
  readonly snapshotSha256?: string;
  readonly quarantineReason?: string;
}

function extractLastActiveAiSleeveWeights(
  records: readonly ForwardChainRecord[],
): DualAbHeldSleeveFallback {
  let stockWeights: Readonly<Record<string, number>> | undefined;
  let etfWeights: Readonly<Record<string, number>> | undefined;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i]!;
    if (rec.recordType !== 'INTENT_SEALED') continue;
    const p = rec.payload as IntentSealedPayload;
    const ai = p.aiAlphaIntents;
    if (!ai) continue;
    if (stockWeights === undefined && ai.krx_stock_s && ai.krx_stock_s.targetWeights !== null) {
      stockWeights = ai.krx_stock_s.targetWeights;
    }
    if (etfWeights === undefined && ai.krx_etf_e && ai.krx_etf_e.targetWeights !== null) {
      etfWeights = ai.krx_etf_e.targetWeights;
    }
    if (stockWeights !== undefined && etfWeights !== undefined) break;
  }
  return {
    ...(stockWeights !== undefined ? { stockWeights } : {}),
    ...(etfWeights !== undefined ? { etfWeights } : {}),
  };
}

function assertSnapshotSha256Hex(value: string, label: string): string {
  if (typeof value !== 'string' || !AI_ALPHA_SNAPSHOT_SHA256_RE.test(value)) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      `${label}은(는) 64자리 소문자 SHA-256 hex여야 합니다: ${String(value)}`,
    );
  }
  return value;
}

function validateAndNormalizeAiAlphaIntentsForSeal(params: {
  readonly registeredTracks: readonly FrozenForwardAiAlphaTrackRegistration[] | undefined;
  readonly rawIntents:
    | Readonly<Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackIntent>>>
    | undefined;
  readonly signalDateIso: string;
  readonly expectedAsOfDate?: string;
  readonly snapshotSha256?: string;
  readonly quarantineReason?: string;
  readonly prevSleeveWeights?: DualAbHeldSleeveFallback;
}): ValidatedAiAlphaSealBundle | undefined {
  const {
    registeredTracks,
    rawIntents,
    signalDateIso,
    expectedAsOfDate,
    snapshotSha256,
    quarantineReason,
    prevSleeveWeights,
  } = params;

  const assertAsOfMatchesSignalDate = (rawDate: string, label: string): string => {
    const normalized = toIsoCalendarDate(rawDate, label);
    const cmp = compareAsciiLex(normalized, signalDateIso);
    if (cmp !== 0) {
      const relation = cmp < 0 ? '과거(stale)' : '미래(look-ahead)';
      throw new ForwardPaperError(
        'ENGINE_INVARIANT_BUG_OR_TAMPER',
        `AI_ALPHA_AS_OF_DATE_MISMATCH: ${label}(${normalized})이 봉인 signalDate(${signalDateIso})와 불일치합니다(${relation}).`,
      );
    }
    return normalized;
  };

  if (expectedAsOfDate !== undefined) {
    assertAsOfMatchesSignalDate(expectedAsOfDate, 'aiAlphaAsOfDate');
  }

  let normalizedTopSnapshotSha: string | undefined;
  if (snapshotSha256 !== undefined) {
    normalizedTopSnapshotSha = assertSnapshotSha256Hex(snapshotSha256, 'aiAlphaSnapshotSha256');
  }

  let normalizedQuarantineReason: string | undefined;
  if (quarantineReason !== undefined) {
    if (typeof quarantineReason !== 'string' || quarantineReason.trim().length === 0) {
      throw new ForwardPaperError(
        'ENGINE_INVARIANT_BUG_OR_TAMPER',
        'aiAlphaQuarantineReason은 비어 있지 않은 문자열이어야 합니다.',
      );
    }
    normalizedQuarantineReason = quarantineReason.trim();
  }

  const tracks: readonly FrozenForwardAiAlphaTrackRegistration[] = registeredTracks ?? [];
  const inputKeys = rawIntents
    ? (Object.keys(rawIntents).filter(
        (k) => rawIntents[k as ForwardAiAlphaTrackId] !== undefined,
      ) as ForwardAiAlphaTrackId[])
    : [];

  if (tracks.length === 0) {
    if (inputKeys.length > 0) {
      throw new ForwardPaperError(
        'ENGINE_INVARIANT_BUG_OR_TAMPER',
        `동결 설정에 AI Alpha 트랙이 등록되지 않았는데 인텐트(${inputKeys.join(', ')})가 전달되었습니다.`,
      );
    }
    return undefined;
  }

  if (normalizedQuarantineReason !== undefined && inputKeys.length > 0) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      '격리된 AI Alpha 스냅샷(aiAlphaQuarantineReason 지정)과 활성 aiAlphaIntents는 동시에 봉인할 수 없습니다.',
    );
  }

  const regById = new Map<ForwardAiAlphaTrackId, FrozenForwardAiAlphaTrackRegistration>();
  for (const reg of tracks) {
    regById.set(reg.trackId, reg);
  }

  for (const key of inputKeys) {
    if (!regById.has(key)) {
      throw new ForwardPaperError(
        'ENGINE_INVARIANT_BUG_OR_TAMPER',
        `사전 등록되지 않은 AI Alpha 트랙 인텐트입니다: ${key}`,
      );
    }
  }

  if (inputKeys.length === 0) {
    // PR #512 R2-2: AI 트랙 등록 원장에서 인텐트 미전달 보유 유지(null) 봉인 시에도
    // aiAlphaAsOfDate(=== signalDate) 또는 명시적 격리 사유(aiAlphaQuarantineReason) 생략을 차단한다.
    if (expectedAsOfDate === undefined && normalizedQuarantineReason === undefined) {
      throw new ForwardPaperError(
        'ENGINE_INVARIANT_BUG_OR_TAMPER',
        `AI_ALPHA_AS_OF_DATE_REQUIRED: AI Alpha 트랙이 등록된 원장에서 stepForwardPaperDay 호출 시 aiAlphaAsOfDate(${signalDateIso}) 또는 aiAlphaQuarantineReason 지정이 필수입니다.`,
      );
    }
    const holdAll: Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackIntent>> = {};
    for (const reg of tracks) {
      holdAll[reg.trackId] = Object.freeze({
        trackId: reg.trackId,
        portfolioId: reg.portfolioId,
        artifactId: reg.artifactId,
        datasetDigest: reg.datasetDigest,
        status: reg.status,
        gate1Passed: reg.gate1Passed,
        shadowOnly: true as const,
        ...(expectedAsOfDate !== undefined ? { asOfDate: signalDateIso } : {}),
        ...(normalizedQuarantineReason !== undefined
          ? { skipReason: normalizedQuarantineReason }
          : {}),
        targetWeights: null,
      });
    }
    return {
      intents: Object.freeze(holdAll),
      ...(normalizedQuarantineReason !== undefined
        ? { quarantineReason: normalizedQuarantineReason }
        : {}),
    };
  }

  let resolvedSnapshotSha = normalizedTopSnapshotSha;
  const out: Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackIntent>> = {};
  for (const trackId of FORWARD_AI_ALPHA_TRACK_IDS) {
    const reg = regById.get(trackId);
    if (!reg) continue;
    const supplied = rawIntents?.[trackId];
    if (supplied !== undefined) {
      if (supplied.shadowOnly !== true) {
        throw new ForwardPaperError(
          'ENGINE_INVARIANT_BUG_OR_TAMPER',
          `AI Alpha 트랙(${trackId}) 인텐트는 반드시 shadowOnly=true여야 합니다.`,
        );
      }
      if (supplied.trackId !== trackId) {
        throw new ForwardPaperError(
          'ENGINE_INVARIANT_BUG_OR_TAMPER',
          `AI Alpha 트랙 인텐트 키(${trackId})와 trackId(${supplied.trackId})가 불일치합니다.`,
        );
      }
      if (
        supplied.artifactId !== reg.artifactId ||
        supplied.datasetDigest !== reg.datasetDigest
      ) {
        throw new ForwardPaperError(
          'ENGINE_INVARIANT_BUG_OR_TAMPER',
          `AI Alpha 트랙(${trackId})의 artifactId/datasetDigest가 동결 등록 정보와 불일치합니다.`,
        );
      }
      // PR #512 R2-2: AI 트랙 인텐트 봉인 시 aiAlphaAsOfDate 또는 트랙 인텐트 asOfDate 생략 불가(Fail-Closed).
      if (supplied.asOfDate === undefined && expectedAsOfDate === undefined) {
        throw new ForwardPaperError(
          'ENGINE_INVARIANT_BUG_OR_TAMPER',
          `AI_ALPHA_AS_OF_DATE_REQUIRED: AI Alpha 트랙(${trackId}) 인텐트 봉인 시 aiAlphaAsOfDate 또는 인텐트 asOfDate(${signalDateIso}) 지정이 필수입니다.`,
        );
      }
      const normalizedAsOfDate =
        supplied.asOfDate !== undefined
          ? assertAsOfMatchesSignalDate(supplied.asOfDate, `aiAlphaIntents.${trackId}.asOfDate`)
          : signalDateIso;

      let trackSnapshotSha = normalizedTopSnapshotSha;
      if (supplied.snapshotSha256 !== undefined) {
        const verifiedTrackSha = assertSnapshotSha256Hex(
          supplied.snapshotSha256,
          `aiAlphaIntents.${trackId}.snapshotSha256`,
        );
        if (resolvedSnapshotSha !== undefined && resolvedSnapshotSha !== verifiedTrackSha) {
          throw new ForwardPaperError(
            'ENGINE_INVARIANT_BUG_OR_TAMPER',
            `AI Alpha 트랙(${trackId}) snapshotSha256이 다른 트랙/상위 해시와 불일치합니다.`,
          );
        }
        resolvedSnapshotSha = verifiedTrackSha;
        trackSnapshotSha = verifiedTrackSha;
      }

      if (supplied.regimeProbs !== undefined) {
        for (let i = 0; i < supplied.regimeProbs.length; i += 1) {
          const p = supplied.regimeProbs[i]!;
          if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) {
            throw new ForwardPaperError(
              'ENGINE_INVARIANT_BUG_OR_TAMPER',
              `AI Alpha 트랙(${trackId}) regimeProbs[${i}]가 [0, 1] 유한수가 아닙니다.`,
            );
          }
        }
      }
      const normWeights = normalizeAiAlphaTargetWeights(
        supplied.targetWeights,
        `aiAlphaIntents.${trackId}.targetWeights`,
      );
      out[trackId] = Object.freeze({
        trackId,
        portfolioId: reg.portfolioId,
        artifactId: reg.artifactId,
        datasetDigest: reg.datasetDigest,
        status: reg.status,
        gate1Passed: reg.gate1Passed,
        shadowOnly: true as const,
        asOfDate: normalizedAsOfDate,
        ...(trackSnapshotSha !== undefined ? { snapshotSha256: trackSnapshotSha } : {}),
        targetWeights: normWeights,
        ...(supplied.regimeProbs ? { regimeProbs: Object.freeze([...supplied.regimeProbs]) } : {}),
        ...(supplied.regimeLabels
          ? { regimeLabels: Object.freeze([...supplied.regimeLabels]) }
          : {}),
      });
    } else if (trackId === 'dual_ab') {
      const stockWeights = out.krx_stock_s?.targetWeights ?? null;
      const etfWeights = out.krx_etf_e?.targetWeights ?? null;
      const derived = buildDualAbTargetWeights(
        stockWeights,
        etfWeights,
        reg.weightShareA ?? 0.5,
        reg.weightShareB ?? 0.5,
        prevSleeveWeights,
      );
      const derivedAsOfDate =
        out.krx_stock_s?.asOfDate ?? out.krx_etf_e?.asOfDate ?? signalDateIso;
      out.dual_ab = Object.freeze({
        trackId: 'dual_ab',
        portfolioId: reg.portfolioId,
        artifactId: reg.artifactId,
        datasetDigest: reg.datasetDigest,
        status: reg.status,
        gate1Passed: reg.gate1Passed,
        shadowOnly: true as const,
        asOfDate: derivedAsOfDate,
        ...(resolvedSnapshotSha !== undefined ? { snapshotSha256: resolvedSnapshotSha } : {}),
        targetWeights: derived,
      });
    } else {
      out[trackId] = Object.freeze({
        trackId,
        portfolioId: reg.portfolioId,
        artifactId: reg.artifactId,
        datasetDigest: reg.datasetDigest,
        status: reg.status,
        gate1Passed: reg.gate1Passed,
        shadowOnly: true as const,
        asOfDate: signalDateIso,
        ...(resolvedSnapshotSha !== undefined ? { snapshotSha256: resolvedSnapshotSha } : {}),
        targetWeights: null,
      });
    }
  }

  // 상위 또는 인텐트 중 한 곳에서 확정된 snapshotSha256이 있으면 모든 등록 트랙에 일관되게 봉인한다.
  if (resolvedSnapshotSha !== undefined) {
    for (const trackId of FORWARD_AI_ALPHA_TRACK_IDS) {
      const existing = out[trackId];
      if (existing && existing.snapshotSha256 === undefined) {
        out[trackId] = Object.freeze({
          ...existing,
          snapshotSha256: resolvedSnapshotSha,
        });
      }
    }
  }

  return {
    intents: Object.freeze(out),
    ...(resolvedSnapshotSha !== undefined ? { snapshotSha256: resolvedSnapshotSha } : {}),
  };
}

function buildInitialAiAlphaTrackLedger(
  reg: FrozenForwardAiAlphaTrackRegistration,
  slippageBps: ForwardSlippageBps,
): ForwardAiAlphaTrackLedgerState {
  return Object.freeze({
    trackId: reg.trackId,
    portfolioId: reg.portfolioId,
    slippageBps,
    initialCapitalWon: reg.initialCapitalWon,
    cashWon: reg.initialCapitalWon,
    marketValueWon: 0,
    equityWon: reg.initialCapitalWon,
    peakEquityWon: reg.initialCapitalWon,
    totalReturnPct: 0,
    drawdownPct: 0,
    maxDrawdownPct: 0,
    cumFeeWon: 0,
    cumSellTxTaxWon: 0,
    cumSlippageWon: 0,
    positions: Object.freeze({}),
    tradeCount: 0,
  });
}

interface AiAlphaCorporateActionSettlementContext {
  readonly unifiedDividends: readonly {
    readonly eventId: string;
    readonly eventType: 'cash_dividend' | 'etf_distribution';
    readonly code: string;
    readonly exDate: string;
    readonly payDate: string;
    readonly dpsWon: number;
  }[];
  readonly eligibleShareEvents: readonly CorporateActionEventRecord[];
  readonly eligibleMergers: readonly ForwardMergerTermsAuxEvent[];
  readonly eligibleDelistings: readonly ForwardDelistingAuxEvent[];
  readonly frozenHoldsByCode: ReadonlyMap<string, PendingCorporateActionHold>;
  readonly priorPendingHolds: ReadonlyMap<string, PendingCorporateActionHold>;
  readonly appliedEventIds: Set<string>;
}

function settleAiAlphaTrackAtRawOpen(params: {
  readonly reg: FrozenForwardAiAlphaTrackRegistration;
  readonly prev: ForwardAiAlphaTrackLedgerState;
  readonly slippageBps: ForwardSlippageBps;
  readonly evalIso: string;
  readonly evalYmd: string;
  readonly targetWeights: Readonly<Record<string, number>> | null;
  readonly bandAbs: number;
  readonly cfg: FrozenAlphaForwardPaperConfig;
  readonly symbolsByCode: ReadonlyMap<string, ForwardSymbolBarBundle>;
  readonly corporateActionContext?: AiAlphaCorporateActionSettlementContext;
}): {
  readonly nextState: ForwardAiAlphaTrackLedgerState;
  readonly trades: readonly ForwardAiAlphaTrackTradeRecord[];
} {
  const {
    reg,
    prev,
    slippageBps,
    evalIso,
    evalYmd,
    targetWeights,
    bandAbs,
    cfg,
    symbolsByCode,
    corporateActionContext,
  } = params;

  let cashWon = prev.cashWon;
  let cumFeeWon = prev.cumFeeWon;
  let cumSellTxTaxWon = prev.cumSellTxTaxWon;
  let cumSlippageWon = prev.cumSlippageWon;
  const trades: ForwardAiAlphaTrackTradeRecord[] = [];
  const positions = new Map<string, { qty: number; avgCostWon: number; lastRawCloseWon: number }>();
  for (const [code, pos] of Object.entries(prev.positions)) {
    if (pos.qty > 0) {
      positions.set(code, {
        qty: pos.qty,
        avgCostWon: pos.avgCostWon,
        lastRawCloseWon: pos.lastRawCloseWon,
      });
    }
  }

  const frozenHoldsByCode = corporateActionContext?.frozenHoldsByCode;

  // PR #512 MN-4: 시가 리밸런싱 직전 verified 배당/분배금·액면분할/병합/무상증자·흡수합병·상장폐지를 반영해 허위 평가손실을 방지한다.
  if (corporateActionContext) {
    // 0-a) 현금배당·ETF 분배금(세전 무주문 그림자 원장 현금 가산)
    for (const divEv of corporateActionContext.unifiedDividends) {
      const pos = positions.get(divEv.code);
      if (!pos || pos.qty <= 0) continue;
      const grossDividendWon = Math.round(pos.qty * divEv.dpsWon);
      if (grossDividendWon > 0) {
        cashWon += grossDividendWon;
      }
      corporateActionContext.appliedEventIds.add(divEv.eventId);
    }

    // 0-b) 좌수 변경 기업행위(split, reverse_split, bonus_issue, stock_dividend, capital_reduction)
    for (const ev of corporateActionContext.eligibleShareEvents) {
      const pos = positions.get(ev.code);
      if (!pos || pos.qty <= 0) continue;
      const bundle = symbolsByCode.get(ev.code);
      const isEtf = (bundle?.instrumentKind ?? 'stock') === 'etf';
      const exYmd = toCompactYmd(ev.exDate);
      const prevBar = bundle ? findLastTradableBarStrictlyBeforeYmd(bundle.rawBars, exYmd) : null;
      const origHold = corporateActionContext.priorPendingHolds.get(ev.code);
      const preEventRawClose = origHold?.frozenRawClose ?? prevBar?.close ?? pos.lastRawCloseWon;

      let resolvedBasePrice: number | null = ev.exBasePrice ?? null;
      if (resolvedBasePrice === null && preEventRawClose > 0) {
        const baseRes = computeExDateBasePrice({
          events: [ev],
          code: ev.code,
          tradeDate: ev.exDate,
          asOf: evalIso,
          prevRawClose: preEventRawClose,
          isEtf,
        });
        if (baseRes.ok) resolvedBasePrice = baseRes.effectiveBasePrice;
      }

      const oldQty = pos.qty;
      const oldTotalCost = oldQty * pos.avgCostWon;
      const scaledNum = BigInt(oldQty) * BigInt(ev.ratioDen);
      const denBig = BigInt(ev.ratioNum);
      const newQty = Number(scaledNum / denBig);
      const remNum = Number(scaledNum % denBig);
      const unitExPrice =
        resolvedBasePrice ??
        Math.max(1, Math.round((pos.lastRawCloseWon * ev.ratioNum) / ev.ratioDen));
      const fractionalCashWon = remNum > 0 ? Math.floor((remNum * unitExPrice) / ev.ratioNum) : 0;
      if (fractionalCashWon > 0) {
        cashWon += fractionalCashWon;
      }
      if (newQty <= 0) {
        positions.delete(ev.code);
      } else {
        positions.set(ev.code, {
          qty: newQty,
          avgCostWon: oldTotalCost / newQty,
          lastRawCloseWon: unitExPrice,
        });
      }
      corporateActionContext.appliedEventIds.add(ev.eventId);
    }

    // 0-c) 흡수합병(merger_terms) 좌수·원가 존속법인 승계
    for (const mg of corporateActionContext.eligibleMergers) {
      const oldPos = positions.get(mg.code);
      if (!oldPos || oldPos.qty <= 0) continue;
      const survivorBundle = symbolsByCode.get(mg.survivingCode);
      const survivorExOrTodayRaw = survivorBundle
        ? (findBarOnYmd(survivorBundle.rawBars, toCompactYmd(mg.exDate)) ??
          findBarOnYmd(survivorBundle.rawBars, evalYmd))
        : null;
      const survivorBase =
        mg.survivingBasePriceWon ??
        survivorExOrTodayRaw?.open ??
        survivorExOrTodayRaw?.close ??
        null;
      if (survivorBase === null || !Number.isFinite(survivorBase) || survivorBase <= 0) {
        throw new ForwardPaperError(
          'CORP_ACTION_PENDING',
          `흡수합병(${mg.code} -> ${mg.survivingCode}) 존속법인의 기준가를 확인할 수 없어 AI 트랙 정산을 Fail-Closed 보류합니다.`,
          { eventId: mg.eventId, code: mg.code, survivingCode: mg.survivingCode },
        );
      }
      const oldQty = oldPos.qty;
      const oldTotalCost = oldQty * oldPos.avgCostWon;
      const numBig = BigInt(oldQty) * BigInt(mg.survivingSharesPerOldNum);
      const denBig = BigInt(mg.survivingSharesPerOldDen);
      const newQty = Number(numBig / denBig);
      const remNum = Number(numBig % denBig);
      const fractionalCashWon =
        (remNum > 0 ? Math.floor((remNum * survivorBase) / mg.survivingSharesPerOldDen) : 0) +
        Math.floor(oldQty * (mg.cashPayoutPerOldShareWon ?? 0));
      if (fractionalCashWon > 0) {
        cashWon += fractionalCashWon;
      }
      positions.delete(mg.code);
      if (newQty > 0) {
        const existingSurv = positions.get(mg.survivingCode);
        const prevSurvQty = existingSurv?.qty ?? 0;
        const prevSurvCost = prevSurvQty * (existingSurv?.avgCostWon ?? 0);
        const mergedQty = prevSurvQty + newQty;
        positions.set(mg.survivingCode, {
          qty: mergedQty,
          avgCostWon: (prevSurvCost + oldTotalCost) / mergedQty,
          lastRawCloseWon: existingSurv?.lastRawCloseWon ?? survivorBase,
        });
      }
      corporateActionContext.appliedEventIds.add(mg.eventId);
    }

    // 0-d) 상장폐지(delisting: cleanup_final / immediate_zero 현금 정산)
    for (const dl of corporateActionContext.eligibleDelistings) {
      const pos = positions.get(dl.code);
      if (!pos || pos.qty <= 0) continue;
      if (dl.delistingStage === 'cleanup_start') {
        corporateActionContext.appliedEventIds.add(dl.eventId);
        continue;
      }
      const bundle = symbolsByCode.get(dl.code);
      const todayRaw = bundle
        ? (findBarOnYmd(bundle.rawBars, toCompactYmd(dl.exDate)) ??
          findBarOnYmd(bundle.rawBars, evalYmd))
        : null;
      const settlePrice =
        dl.delistingStage === 'immediate_zero'
          ? 0
          : Math.max(0, dl.finalSettlementPriceWon ?? todayRaw?.close ?? pos.lastRawCloseWon);
      const grossWon = Math.round(pos.qty * settlePrice);
      const feeWon = grossWon > 0 ? Math.round((grossWon * cfg.feeBps) / 10_000) : 0;
      const txTaxBps =
        bundle?.instrumentKind === 'stock'
          ? cfg.stockSellTransactionTaxBps
          : cfg.etfSellTransactionTaxBps;
      const sellTxTaxWon = grossWon > 0 ? Math.round((grossWon * txTaxBps) / 10_000) : 0;
      const netCash = Math.max(0, grossWon - feeWon - sellTxTaxWon);
      cashWon += netCash;
      cumFeeWon += feeWon;
      cumSellTxTaxWon += sellTxTaxWon;
      positions.delete(dl.code);
      corporateActionContext.appliedEventIds.add(dl.eventId);
    }
  }

  const getRawBar = (code: string): ResearchDailyBar | null => {
    const bundle = symbolsByCode.get(code);
    if (!bundle) return null;
    const bar = findBarOnYmd(bundle.rawBars, evalYmd);
    if (!bar || !isTradableDailyBar(bar)) return null;
    return bar;
  };

  if (targetWeights !== null) {
    // 1) 시가 기준 평가 총자산 산출(전일 봉인 목표 비중 -> 익일 실제 raw 시가 기준; 동결 보류 종목은 frozenRawClose 고정)
    let openEquityWon = cashWon;
    for (const [code, pos] of positions.entries()) {
      const frozenHold = frozenHoldsByCode?.get(code);
      if (frozenHold) {
        openEquityWon += pos.qty * frozenHold.frozenRawClose;
        continue;
      }
      const bar = getRawBar(code);
      const refOpen = bar && bar.open > 0 ? bar.open : pos.lastRawCloseWon;
      openEquityWon += pos.qty * refOpen;
    }

    const allCodes = Array.from(
      new Set<string>([...positions.keys(), ...Object.keys(targetWeights)]),
    ).sort(compareAsciiLex);

    // 2) 매도 먼저 집행하여 현금 확보(미검증 기업행위 동결 보류 종목은 매매 금지)
    for (const code of allCodes) {
      if (frozenHoldsByCode?.has(code)) continue;
      const pos = positions.get(code);
      if (!pos || pos.qty <= 0) continue;
      const bar = getRawBar(code);
      if (!bar || bar.open <= 0) continue;
      const rawOpen = bar.open;
      const targetW = targetWeights[code] ?? 0;
      const curW = openEquityWon > 0 ? (pos.qty * rawOpen) / openEquityWon : 0;
      if (targetW > 0 && Math.abs(targetW - curW) < bandAbs) continue;
      const targetQty = Math.floor((openEquityWon * targetW) / rawOpen);
      const sellQty = Math.max(0, pos.qty - targetQty);
      if (sellQty <= 0) continue;

      const slipFactor = slippageBps / 10_000;
      const execPrice = rawOpen * (1 - slipFactor);
      const grossWon = Math.round(sellQty * execPrice);
      const slippageWon = Math.round(sellQty * rawOpen * slipFactor);
      const feeWon = Math.round(grossWon * (cfg.feeBps / 10_000));
      const bundle = symbolsByCode.get(code);
      const sellTaxBps =
        bundle?.instrumentKind === 'stock'
          ? cfg.stockSellTransactionTaxBps
          : cfg.etfSellTransactionTaxBps;
      const taxWon = Math.round(grossWon * (sellTaxBps / 10_000));
      const proceeds = grossWon - feeWon - taxWon;

      cashWon += proceeds;
      cumFeeWon += feeWon;
      cumSellTxTaxWon += taxWon;
      cumSlippageWon += slippageWon;
      pos.qty -= sellQty;
      if (pos.qty <= 0) {
        positions.delete(code);
      }
      trades.push(
        Object.freeze({
          trackId: reg.trackId,
          portfolioId: reg.portfolioId,
          execDate: evalIso,
          slippageBps,
          code,
          side: 'sell',
          qty: sellQty,
          rawOpenPrice: rawOpen,
          execPrice,
          grossWon,
          feeWon,
          taxWon,
          slippageWon,
        }),
      );
    }

    // 3) 매수 집행(현금 하한 >= 0 및 정수 주식 수 준수; 동결 보류 종목은 신규 매수 금지)
    for (const code of allCodes) {
      if (frozenHoldsByCode?.has(code)) continue;
      const targetW = targetWeights[code] ?? 0;
      if (targetW <= 0) continue;
      const bar = getRawBar(code);
      if (!bar || bar.open <= 0) continue;
      const rawOpen = bar.open;
      const pos = positions.get(code);
      const curQty = pos?.qty ?? 0;
      const curW = openEquityWon > 0 ? (curQty * rawOpen) / openEquityWon : 0;
      if (Math.abs(targetW - curW) < bandAbs) continue;
      const desiredQty = Math.floor((openEquityWon * targetW) / rawOpen);
      const deltaQty = desiredQty - curQty;
      if (deltaQty <= 0) continue;

      const slipFactor = slippageBps / 10_000;
      const feeFactor = cfg.feeBps / 10_000;
      const execPrice = rawOpen * (1 + slipFactor);
      const unitTotalCost = execPrice * (1 + feeFactor);
      if (!Number.isFinite(unitTotalCost) || unitTotalCost <= 0) continue;
      const maxAffordable = Math.floor(cashWon / unitTotalCost);
      let buyQty = Math.min(deltaQty, maxAffordable);
      while (buyQty > 0) {
        const g = Math.round(buyQty * execPrice);
        const f = Math.round(g * feeFactor);
        if (g + f <= cashWon) break;
        buyQty -= 1;
      }
      if (buyQty <= 0) continue;

      const grossWon = Math.round(buyQty * execPrice);
      const slippageWon = Math.round(buyQty * rawOpen * slipFactor);
      const feeWon = Math.round(grossWon * feeFactor);
      const totalCost = grossWon + feeWon;

      cashWon -= totalCost;
      cumFeeWon += feeWon;
      cumSlippageWon += slippageWon;
      const prevQty = pos?.qty ?? 0;
      const prevCost = prevQty * (pos?.avgCostWon ?? 0);
      const nextQty = prevQty + buyQty;
      positions.set(code, {
        qty: nextQty,
        avgCostWon: nextQty > 0 ? (prevCost + grossWon) / nextQty : 0,
        lastRawCloseWon: bar.close > 0 ? bar.close : rawOpen,
      });
      trades.push(
        Object.freeze({
          trackId: reg.trackId,
          portfolioId: reg.portfolioId,
          execDate: evalIso,
          slippageBps,
          code,
          side: 'buy',
          qty: buyQty,
          rawOpenPrice: rawOpen,
          execPrice,
          grossWon,
          feeWon,
          taxWon: 0,
          slippageWon,
        }),
      );
    }
  }

  // 4) 당일 raw 종가 기준 시가평가(동결 보류 종목은 frozenRawClose로 동결 평가)
  let marketValueWon = 0;
  const frozenPositions: Record<string, ForwardAiAlphaTrackPositionState> = {};
  for (const code of Array.from(positions.keys()).sort(compareAsciiLex)) {
    const pos = positions.get(code)!;
    const frozenHold = frozenHoldsByCode?.get(code);
    const bar = frozenHold ? null : getRawBar(code);
    const closePrice = frozenHold
      ? frozenHold.frozenRawClose
      : bar && bar.close > 0
        ? bar.close
        : bar && bar.open > 0
          ? bar.open
          : pos.lastRawCloseWon;
    const mv = Math.round(pos.qty * closePrice);
    marketValueWon += mv;
    frozenPositions[code] = Object.freeze({
      code,
      qty: pos.qty,
      avgCostWon: pos.avgCostWon,
      lastRawCloseWon: closePrice,
      marketValueWon: mv,
    });
  }

  const equityWon = cashWon + marketValueWon;
  const peakEquityWon = Math.max(prev.peakEquityWon, equityWon);
  const totalReturnPct =
    reg.initialCapitalWon > 0 ? (equityWon / reg.initialCapitalWon - 1) * 100 : 0;
  const drawdownPct = peakEquityWon > 0 ? (equityWon / peakEquityWon - 1) * 100 : 0;
  const maxDrawdownPct = Math.min(prev.maxDrawdownPct, drawdownPct);

  return {
    nextState: Object.freeze({
      trackId: reg.trackId,
      portfolioId: reg.portfolioId,
      slippageBps,
      initialCapitalWon: reg.initialCapitalWon,
      cashWon,
      marketValueWon,
      equityWon,
      peakEquityWon,
      totalReturnPct,
      drawdownPct,
      maxDrawdownPct,
      cumFeeWon,
      cumSellTxTaxWon,
      cumSlippageWon,
      positions: Object.freeze(frozenPositions),
      tradeCount: prev.tradeCount + trades.length,
    }),
    trades: Object.freeze(trades),
  };
}

function settleAllAiAlphaTracksForDay(params: {
  readonly cfg: FrozenAlphaForwardPaperConfig;
  readonly state: ReconstructedForwardChainState;
  readonly evalIso: string;
  readonly evalYmd: string;
  readonly settlementMode: 'normal' | 'missed_seal_hold';
  readonly matchedIntent: IntentSealedPayload | null;
  readonly symbolsByCode: ReadonlyMap<string, ForwardSymbolBarBundle>;
  readonly activeTiers: readonly ForwardSlippageBps[];
  readonly corporateActionContext?: AiAlphaCorporateActionSettlementContext;
}): Readonly<Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackSettlement>>> | undefined {
  const {
    cfg,
    state,
    evalIso,
    evalYmd,
    settlementMode,
    matchedIntent,
    symbolsByCode,
    activeTiers,
    corporateActionContext,
  } = params;
  if (!cfg.aiAlphaTracks || cfg.aiAlphaTracks.length === 0) return undefined;

  const bandAbs = matchedIntent?.rebalanceBandAbs ?? cfg.rebalanceBandAbs;
  const out: Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackSettlement>> = {};

  for (const reg of cfg.aiAlphaTracks) {
    const sealedIntent =
      settlementMode === 'normal' ? matchedIntent?.aiAlphaIntents?.[reg.trackId] : undefined;
    const targetWeights = sealedIntent?.targetWeights ?? null;
    const allTrades: ForwardAiAlphaTrackTradeRecord[] = [];
    let state5bp: ForwardAiAlphaTrackLedgerState | undefined;
    let state10bp: ForwardAiAlphaTrackLedgerState | undefined;

    for (const bps of activeTiers) {
      const prev =
        (bps === 5
          ? state.aiAlphaPortfolios5bp?.[reg.trackId]
          : state.aiAlphaPortfolios10bp?.[reg.trackId]) ??
        buildInitialAiAlphaTrackLedger(reg, bps);
      const settled = settleAiAlphaTrackAtRawOpen({
        reg,
        prev,
        slippageBps: bps,
        evalIso,
        evalYmd,
        targetWeights,
        bandAbs,
        cfg,
        symbolsByCode,
        corporateActionContext,
      });
      if (bps === 5) state5bp = settled.nextState;
      if (bps === 10) state10bp = settled.nextState;
      allTrades.push(...settled.trades);
    }

    out[reg.trackId] = Object.freeze({
      trackId: reg.trackId,
      portfolioId: reg.portfolioId,
      artifactId: reg.artifactId,
      datasetDigest: reg.datasetDigest,
      status: reg.status,
      gate1Passed: reg.gate1Passed,
      shadowOnly: true as const,
      ...(state5bp ? { state5bp } : {}),
      ...(state10bp ? { state10bp } : {}),
      trades: Object.freeze(allTrades),
    });
  }

  return Object.freeze(out);
}
