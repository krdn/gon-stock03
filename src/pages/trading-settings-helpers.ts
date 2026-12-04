import { DEFAULT_PAPER_MAX_QTY } from '../../shared/contracts';
import {
  KRX_OPERATIONAL_YEARS,
  hasConfirmedKrxSession,
  isCalendarSnapshotFresh,
  isKrxTradingDay,
  krxSessionNotice,
  needsSessionNotice,
  resolveSessionNotice,
} from '../../shared/krx-calendar';
import { won, type State, type Strategy } from '../../shared/model';
import { isPortfolioRule } from '../../shared/portfolio-rules';
import { assertRealtimeRule, isBasicRealtimeSma } from '../../shared/strategy-rules';
import {
  planLimits,
  planStem,
  type PlanKind,
  type PlanVersion,
  type TradingSettingsData,
  type TradingTerms,
} from '../../shared/trading-plan';
import {
  defaultOncePolicy,
  defaultStrategyPolicy,
  isKstWeekend,
  krxHours,
  sessionBounds,
  validOncePolicy,
  type OncePolicy,
} from '../../shared/trading-policy';

/** 한국 표준시(UTC+9) 밀리초 오프셋. */
export const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** ECMA Date 최대 유한 epoch ms(`±8.64e15`)에서 KST 오프셋을 뺀 안전 상한. */
export const MAX_VALID_SERVER_NOW_MS = 8.64e15 - KST_OFFSET_MS;

/** 전략 기간 교집합 탐색 시 순회할 최대 일수(장기 연휴를 포함해 후속 거래일 탐지). */
const MAX_STRATEGY_SCAN_DAYS = 31;

/** 운영 활성 KRX 거래일 달력 연도 범위 표시 문구(`2026~2027년`). */
const OPERATIONAL_YEARS_LABEL = `${KRX_OPERATIONAL_YEARS[0]}~${KRX_OPERATIONAL_YEARS[KRX_OPERATIONAL_YEARS.length - 1]}년`;

/**
 * `useWorkbench().serverNow`에서 유효한 양수 유한 epoch ms만 추출한다.
 * 기기 시계 폴백을 절대 수행하지 않으며, ECMA Date + KST 오프셋 상한 초과값도 차단한다.
 */
export function getValidServerNow(serverNow: unknown): number | null {
  return (
    typeof serverNow === 'number'
    && Number.isFinite(serverNow)
    && serverNow > 0
    && serverNow <= MAX_VALID_SERVER_NOW_MS
  )
    ? serverNow
    : null;
}

/** `YYYY-MM-DD` 문자열이 실제 존재하는 달력 날짜인지 왕복 검증한다(`2026-02-30` 등 불가능 날짜 차단). */
export function isValidCalendarDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split('-').map(Number);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  const probe = new Date(Date.UTC(y, m - 1, d));
  return (
    Number.isFinite(probe.getTime())
    && probe.getUTCFullYear() === y
    && probe.getUTCMonth() === m - 1
    && probe.getUTCDate() === d
  );
}

/** 유효 epoch ms를 KST `YYYY-MM-DDTHH:mm` 문자열로 변환한다(범위 초과·NaN 시 빈 문자열). */
export function kstFromMs(ms: number): string {
  if (!Number.isFinite(ms) || Math.abs(ms + KST_OFFSET_MS) > 8.64e15) return '';
  return new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 16);
}

/** 유효 epoch ms를 KST `YYYY-MM-DD` 날짜 문자열로 변환한다(범위 초과·NaN 시 빈 문자열). */
export function kstDateFromMs(ms: number): string {
  if (!Number.isFinite(ms) || Math.abs(ms + KST_OFFSET_MS) > 8.64e15) return '';
  return new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/** ISO 타임스탬프를 KST `YYYY-MM-DDTHH:mm` 문자열로 변환한다. */
export function kstFromIso(value: string): string {
  const parsed = parseStrictIsoMs(value);
  return Number.isFinite(parsed) ? kstFromMs(parsed) : '';
}

/** ISO 타임스탬프를 파싱하되 `YYYY-MM-DD` 불가능 달력 날짜와 ECMA+KST 범위 초과를 거부한다. */
function parseStrictIsoMs(value: string): number {
  if (!value || typeof value !== 'string') return NaN;
  const dateMatch = value.match(/^(\d{4}-\d{2}-\d{2})T/);
  if (dateMatch && !isValidCalendarDate(dateMatch[1])) return NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && Math.abs(parsed + KST_OFFSET_MS) <= 8.64e15 ? parsed : NaN;
}

/** KST `YYYY-MM-DDTHH:mm` 입력값을 UTC ISO 문자열로 변환한다. */
export function isoFromKstInput(value: string): string {
  const dateMatch = value.match(/^(\d{4}-\d{2}-\d{2})T/);
  if (dateMatch && !isValidCalendarDate(dateMatch[1])) return '';
  const time = Date.parse(value + '+09:00');
  return Number.isFinite(time) && Math.abs(time + KST_OFFSET_MS) <= 8.64e15 ? new Date(time).toISOString() : '';
}

/** ISO 타임스탬프를 표시용 `YYYY-MM-DD HH:mm KST`로 변환한다. */
export function formatLocalKstTime(value: string): string {
  const time = kstFromIso(value);
  return time ? time.replace('T', ' ') + ' KST' : '미입력';
}

/** 유효한 `serverNow`를 한국시간 로캘 문자열로, 무효 시 `'기준 시각 미확인'`으로 변환한다. */
export function formatServerNowKst(validServerNow: number | null): string {
  const safeNow = getValidServerNow(validServerNow);
  if (safeNow === null) return '기준 시각 미확인';
  return new Date(safeNow).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
}

/** 유효한 `serverNow`를 진단 파일명용 KST `YYYYMMDD-HHmmss`로, 무효 시 `'undated'`로 변환한다. */
export function formatServerFileStamp(validServerNow: number | null): string {
  const safeNow = getValidServerNow(validServerNow);
  if (safeNow === null) return 'undated';
  const iso = new Date(safeNow + KST_OFFSET_MS).toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

/** 양수 기간(ms)을 한국어 일·시간·분 문구로 요약한다. */
export function formatDurationKorean(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0분';
  const totalMinutes = Math.floor(ms / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}일`);
  if (hours > 0) parts.push(`${hours}시간`);
  if (minutes > 0 || parts.length === 0) parts.push(`${minutes}분`);
  return parts.join(' ');
}

/** KIS 모의 계약 차단 사유를 반환한다(`shared/strategy-rules` `assertRealtimeRule`과 동일 기준). */
export function kisContractBlockReason(strategy: Pick<Strategy, 'rule' | 'overlay' | 'slow'>): string {
  try {
    assertRealtimeRule(strategy.rule, strategy.overlay, strategy.slow);
    return '';
  } catch (error) {
    return error instanceof Error ? error.message : '선택한 전략은 KIS 모의 계약 대상이 아닙니다.';
  }
}

/** KIS 모의 계약(`assertRealtimeRule`) 지원 여부. */
export function isKisContractSupported(strategy: Pick<Strategy, 'rule' | 'overlay' | 'slow'>): boolean {
  return kisContractBlockReason(strategy) === '';
}

/** 확정 일봉 기반 KIS 모의 전략(종가 확정형 10종 + 선택 샹들리에) 여부. */
export function isKisConfirmedDaily(strategy: Pick<Strategy, 'rule' | 'overlay' | 'slow'>): boolean {
  return isKisContractSupported(strategy) && !isBasicRealtimeSma(strategy.rule, strategy.overlay, strategy.slow);
}

/** 저장 KIS 전략의 호환 분류. */
export type StrategyCompatKind = 'realtime-sma' | 'confirmed-daily' | 'blocked';

/** 단일 KIS 전략의 호환성 분류·배지 라벨·차단 사유를 반환한다. */
export function classifyKisStrategy(strategy: Pick<Strategy, 'rule' | 'overlay' | 'slow'>): {
  kind: StrategyCompatKind;
  label: string;
  tone: 'ok' | 'info' | 'danger';
  blockReason: string;
} {
  const blockReason = kisContractBlockReason(strategy);
  if (blockReason) {
    const isBacktestOnly =
      isPortfolioRule(strategy.rule)
      || strategy.rule?.kind === 'volatility_breakout'
      || Boolean(strategy.overlay?.volatilityParity);
    const label = isBacktestOnly ? 'KIS 계약 차단 · 백테스트 전용' : 'KIS 계약 차단 · 주기 초과';
    return { kind: 'blocked', label, tone: 'danger', blockReason };
  }
  if (isBasicRealtimeSma(strategy.rule, strategy.overlay, strategy.slow)) {
    return { kind: 'realtime-sma', label: '실시간 기본 SMA', tone: 'ok', blockReason: '' };
  }
  return { kind: 'confirmed-daily', label: '확정 일봉 기반', tone: 'info', blockReason: '' };
}

/** 저장된 KIS 전략 목록의 호환 분포를 집계한다. */
export function summarizeKisStrategies(strategies: readonly Strategy[]) {
  const kis = strategies.filter(s => s.environment === 'kis-paper');
  let realtimeSma = 0;
  let confirmedDaily = 0;
  let blocked = 0;
  let blockedPortfolio = 0;
  let blockedOther = 0;
  for (const s of kis) {
    const c = classifyKisStrategy(s);
    if (c.kind === 'realtime-sma') realtimeSma++;
    else if (c.kind === 'confirmed-daily') confirmedDaily++;
    else {
      blocked++;
      if (isPortfolioRule(s.rule)) blockedPortfolio++;
      else blockedOther++;
    }
  }
  return {
    total: kis.length,
    realtimeSma,
    confirmedDaily,
    blocked,
    blockedPortfolio,
    blockedOther,
  };
}

/** 일반 한도 논리 역전 주의 항목. */
export interface RiskLimitWarning {
  id: 'order-gt-position' | 'loss-gt-position';
  message: string;
}

/** `maxOrder > maxPosition`, `dailyLoss > maxPosition` 논리 역전을 판정한다. */
export function evaluateRiskLimitWarnings(limits: {
  maxOrder: number;
  maxPosition: number;
  dailyLoss: number;
}): RiskLimitWarning[] {
  const warnings: RiskLimitWarning[] = [];
  if (
    Number.isFinite(limits.maxOrder)
    && Number.isFinite(limits.maxPosition)
    && limits.maxOrder > 0
    && limits.maxPosition > 0
    && limits.maxOrder > limits.maxPosition
  ) {
    warnings.push({
      id: 'order-gt-position',
      message:
        '주의: 1회 주문 한도가 종목별 최대 투자금보다 큽니다. 매수 시 종목별 최대 투자금이 더 낮은 상한으로 작동해 1회 주문 한도 전액을 쓸 수 없습니다.',
    });
  }
  if (
    Number.isFinite(limits.dailyLoss)
    && Number.isFinite(limits.maxPosition)
    && limits.dailyLoss > 0
    && limits.maxPosition > 0
    && limits.dailyLoss > limits.maxPosition
  ) {
    warnings.push({
      id: 'loss-gt-position',
      message: '주의: 공통 손실 한도가 종목별 최대 투자금보다 큽니다. 종목 노출 대비 손실 방어 비율을 확인하세요.',
    });
  }
  return warnings;
}

/** 일반 한도 변경 시 기존 미고정 초안에 발생하는 연쇄 영향(`limitsChanged`)을 요약한다. */
export function evaluateGeneralLimitCascade(
  plans: TradingSettingsData['plans'] | undefined,
  state: State,
  available: boolean,
): {
  unfixedKinds: PlanKind[];
  driftedKinds: PlanKind[];
  hasUnfixedDraft: boolean;
} {
  const unfixedKinds: PlanKind[] = [];
  const driftedKinds: PlanKind[] = [];
  const currentLimits = available ? JSON.stringify(planLimits(state)) : null;

  for (const kind of ['once', 'strategy'] as const) {
    const draft = plans?.[kind]?.draft;
    if (draft && !draft.fixed) {
      unfixedKinds.push(kind);
      if (currentLimits !== null && JSON.stringify(draft.limits) !== currentLimits) {
        driftedKinds.push(kind);
      }
    }
  }
  return {
    unfixedKinds,
    driftedKinds,
    hasUnfixedDraft: unfixedKinds.length > 0,
  };
}

/** 사전 점검 항목 심각도. */
export type PreflightSeverity = 'ok' | 'info' | 'warn' | 'block' | 'unknown';

/** 실시간 Pre-flight 단일 점검 항목. */
export interface PreflightCheck {
  id: string;
  label: string;
  severity: PreflightSeverity;
  detail: string;
  /** 외부 데이터(마스터·거래정지·일봉 커버리지) 미확인 여부 — 준비 완료 집계에서 제외한다. */
  externalUnverified?: boolean;
  linkTo?: string;
  linkLabel?: string;
}

/** 실시간 Pre-flight 집계 결과. */
export interface PreflightSummary {
  items: PreflightCheck[];
  readyCount: number;
  evaluatedCount: number;
  blockCount: number;
  warnCount: number;
  unknownCount: number;
  externalUnverifiedCount: number;
  effectiveCaps: {
    label: string;
    value: string;
    note?: string;
  }[];
}

/** `cancelProbe` 5중 조건 중 미충족 사유를 반환한다(`shared/trading-policy` `validOncePolicy` 기준). */
export function diagnoseCancelProbeReasons(
  policy: OncePolicy,
  orderType: 'limit' | 'market',
  code: string,
  maxAmount: number,
): string[] {
  const reasons: string[] = [];
  if (policy.side !== 'buy') reasons.push('매수 주문만 가능');
  if (orderType !== 'limit') reasons.push('지정가 주문만 가능');
  if (policy.priceMode !== 'current' && policy.priceMode !== 'cappedCurrent') {
    reasons.push('현재가·단가 상한 현재가 기준만 가능');
  }
  if (!['005930', '069500'].includes(code)) reasons.push('기존 두 종목(005930·069500)만 가능');
  if (!(maxAmount <= 200000)) reasons.push('승인 주문대금 20만원 이내 필요');
  if (policy.allowPending) reasons.push('기존 미체결 차단 설정 필요');
  return reasons;
}

function summarizePreflight(
  items: PreflightCheck[],
  effectiveCaps: PreflightSummary['effectiveCaps'],
): PreflightSummary {
  let readyCount = 0;
  let evaluatedCount = 0;
  let blockCount = 0;
  let warnCount = 0;
  let unknownCount = 0;
  let externalUnverifiedCount = 0;
  for (const item of items) {
    if (item.externalUnverified) {
      externalUnverifiedCount++;
      continue;
    }
    evaluatedCount++;
    if (item.severity === 'ok') readyCount++;
    else if (item.severity === 'block') blockCount++;
    else if (item.severity === 'warn') warnCount++;
    else if (item.severity === 'unknown') unknownCount++;
  }
  return {
    items,
    readyCount,
    evaluatedCount,
    blockCount,
    warnCount,
    unknownCount,
    externalUnverifiedCount,
    effectiveCaps,
  };
}

/** 다음 한정 실행(`once`) 실시간 Pre-flight 점검 결과를 산출한다. */
export function evaluateOncePreflight(
  terms: Extract<TradingTerms, { kind: 'once' }>,
  state: State,
  available: boolean,
  validServerNow: number | null,
): PreflightSummary {
  const policy = terms.policy ?? defaultOncePolicy(terms.date);
  const items: PreflightCheck[] = [];
  const hasDateFormat = /^\d{4}-\d{2}-\d{2}$/.test(terms.date);
  const validDate = isValidCalendarDate(terms.date);
  const year = validDate ? Number(terms.date.slice(0, 4)) : NaN;

  // 1) 실행일 요일·KRX 달력·신선도·특별 개장일
  if (!hasDateFormat) {
    items.push({
      id: 'once-calendar',
      label: '실행일 · KRX 달력',
      severity: 'block',
      detail: '실행일(YYYY-MM-DD)을 입력하세요.',
    });
  } else if (!validDate) {
    items.push({
      id: 'once-calendar',
      label: '실행일 · KRX 달력',
      severity: 'block',
      detail: `유효하지 않은 날짜(${terms.date})입니다. 실제 존재하는 KRX 평일 거래일을 입력하세요.`,
    });
  } else if (isKstWeekend(terms.date)) {
    items.push({
      id: 'once-calendar',
      label: '실행일 · KRX 달력',
      severity: 'block',
      detail: `${terms.date}은 KST 주말입니다. KRX 평일 거래일을 선택하세요.`,
    });
  } else if (!isCalendarSnapshotFresh(year)) {
    items.push({
      id: 'once-calendar',
      label: '실행일 · KRX 달력',
      severity: 'block',
      detail: `달력 스냅샷 미확인(${OPERATIONAL_YEARS_LABEL} 외 — 휴장일 직접 확인 필요 · ${terms.date}) · 스냅샷 갱신 전까지 고정 차단(Fail-Closed)`,
    });
  } else if (!isKrxTradingDay(terms.date)) {
    items.push({
      id: 'once-calendar',
      label: '실행일 · KRX 달력',
      severity: 'block',
      detail: `${terms.date}은 ${year}년 KRX 휴장일(공휴일)입니다. 정규장이 열리지 않아 고정이 차단됩니다(Fail-Closed).`,
    });
  } else if (needsSessionNotice(terms.date)) {
    const applied = resolveSessionNotice(terms.date, policy.exchangeNotice);
    items.push({
      id: 'once-calendar',
      label: '실행일 · 특별 개장일',
      severity: applied ? 'info' : 'warn',
      detail: applied
        ? `특별 개장일(${terms.date}) — 공지 정규장 ${applied.open}~${applied.close} KST 적용`
        : `특별 개장일(${terms.date}) — 공식 정규장 공지를 확인해 입력하세요.`,
    });
  } else {
    items.push({
      id: 'once-calendar',
      label: '실행일 · KRX 달력',
      severity: 'ok',
      detail: `${year}년 KRX 정규 거래일 (${terms.date} · 정규장 09:00~15:30 KST)`,
    });
  }

  // 2) 실효 KRX 시간창 교집합 (`sessionBounds`) — 미공지 특수일·평일 공휴일·미확인 연도를 정확히 구분해 안내한다.
  const isWeekendDay = validDate && isKstWeekend(terms.date);
  const isUncoveredCalendarYear = validDate && !isWeekendDay && !isCalendarSnapshotFresh(year);
  const isWeekdayHoliday =
    validDate && !isWeekendDay && isCalendarSnapshotFresh(year) && !isKrxTradingDay(terms.date);
  const unconfirmedSpecialDay =
    validDate &&
    isCalendarSnapshotFresh(year) &&
    isKrxTradingDay(terms.date) &&
    !hasConfirmedKrxSession(terms.date, policy.exchangeNotice);
  const official = validDate ? krxHours(terms.date, policy.exchangeNotice) : { open: '09:00', close: '15:30' };
  const rawBounds =
    validDate && !unconfirmedSpecialDay
      ? sessionBounds(terms.date, policy.session, policy.exchangeNotice)
      : null;
  const bounds =
    rawBounds && Number.isFinite(rawBounds.start) && Number.isFinite(rawBounds.end) ? rawBounds : null;
  if (!validDate) {
    items.push({
      id: 'once-session',
      label: 'KRX 교집합 시간창',
      severity: 'block',
      detail: hasDateFormat
        ? `유효하지 않은 날짜(${terms.date})로 실효 KRX 시간창을 계산할 수 없습니다.`
        : '실행일을 입력하면 KRX 교집합 시간창을 계산합니다.',
    });
  } else if (unconfirmedSpecialDay) {
    items.push({
      id: 'once-session',
      label: 'KRX 교집합 시간창',
      severity: 'block',
      detail: `특별 개장일(${terms.date}) 공식 정규장 공지 미입력(Fail-Closed) — KRX 특별장 개장·폐장 시각을 입력하기 전까지 시간창 교집합을 확정할 수 없습니다.`,
    });
  } else if (isWeekdayHoliday) {
    items.push({
      id: 'once-session',
      label: 'KRX 교집합 시간창',
      severity: 'block',
      detail: `${terms.date}은 ${year}년 KRX 휴장일(공휴일)입니다. 정규장이 열리지 않아 실행 시간창이 차단됩니다(Fail-Closed).`,
    });
  } else if (isUncoveredCalendarYear) {
    items.push({
      id: 'once-session',
      label: 'KRX 교집합 시간창',
      severity: 'block',
      detail: `달력 스냅샷 미확인(${OPERATIONAL_YEARS_LABEL} 외 · Fail-Closed 차단) — ${terms.date}의 KRX 휴장일·정규장 여부를 확정할 수 없어 실행 시간창이 차단됩니다.`,
    });
  } else if (!bounds) {
    items.push({
      id: 'once-session',
      label: 'KRX 교집합 시간창',
      severity: 'block',
      detail: `실효 교집합 시간창 없음 — 설정(${policy.session.open}~${policy.session.close})과 공식 정규장(${official.open}~${official.close} KST)이 겹치지 않거나 주말입니다.`,
    });
  } else {
    const effOpen = kstFromMs(bounds.start).slice(11, 16);
    const effClose = kstFromMs(bounds.end).slice(11, 16);
    const duration = formatDurationKorean(bounds.end - bounds.start);
    items.push({
      id: 'once-session',
      label: 'KRX 교집합 시간창',
      severity: 'ok',
      detail: `실효 ${effOpen}~${effClose} KST (${duration} · 공식 ${official.open}~${official.close} KST)`,
    });
  }

  // 3) `serverNow` 기반 과거 실행일·만료 점검
  if (validServerNow === null) {
    items.push({
      id: 'once-clock',
      label: '과거일 · 세션 경과',
      severity: 'unknown',
      detail: '기준 시각 미확인 — 과거 실행일·마감 경과 여부를 확인 불가합니다.',
    });
  } else if (!validDate) {
    items.push({
      id: 'once-clock',
      label: '과거일 · 세션 경과',
      severity: hasDateFormat ? 'block' : 'warn',
      detail: hasDateFormat
        ? `유효하지 않은 날짜(${terms.date})로 과거일·세션 경과 여부를 판정할 수 없습니다.`
        : '실행일 미입력으로 과거일 여부를 판정할 수 없습니다.',
    });
  } else {
    const todayKst = kstDateFromMs(validServerNow);
    if (terms.date < todayKst) {
      items.push({
        id: 'once-clock',
        label: '과거일 · 세션 경과',
        severity: 'warn',
        detail: `과거 실행일 경고 — 서버 기준 오늘(${todayKst} KST)보다 이전 날짜입니다.`,
      });
    } else if (bounds && validServerNow >= bounds.end) {
      items.push({
        id: 'once-clock',
        label: '과거일 · 세션 경과',
        severity: 'warn',
        detail: `실효 실행 마감 경과 — 서버 기준 시각(${formatServerNowKst(validServerNow)})이 마감 시각을 지났습니다.`,
      });
    } else {
      items.push({
        id: 'once-clock',
        label: '과거일 · 세션 경과',
        severity: 'ok',
        detail: `서버 기준 시각(${todayKst} KST) 대비 실행 가능 일자입니다.`,
      });
    }
  }

  // 4) `validOncePolicy` 세부 위반 및 잔량 취소 5중 조건 점검
  const policyErrors: string[] = [];
  if (policy.priceMode === 'cappedCurrent' && policy.side !== 'buy') {
    policyErrors.push('단가 상한 지정 현재가는 매수 주문에만 사용할 수 있습니다.');
  }
  if (terms.orderType === 'market' && policy.priceMode !== 'current') {
    policyErrors.push('시장가 주문은 지정가 기준을 현재가로 유지해야 합니다.');
  }
  if (terms.orderType === 'limit' && policy.priceMode !== 'current') {
    if (!policy.limitPrice || policy.limitPrice <= 0) {
      policyErrors.push('선택한 지정가 기준에는 양수 고정 단가 또는 매수 단가 상한이 필요합니다.');
    } else if (policy.limitPrice > terms.maxAmount) {
      policyErrors.push(
        `고정/상한 단가(${won(policy.limitPrice)}원)가 승인 주문대금(${won(terms.maxAmount)}원)을 초과합니다.`,
      );
    }
  }
  if (policy.exchangeNotice && policy.exchangeNotice.date !== terms.date) {
    policyErrors.push(`특별 개장일 공지 날짜(${policy.exchangeNotice.date})가 실행일(${terms.date})과 다릅니다.`);
  }
  const policyValid = validOncePolicy(policy, terms.orderType, terms.code, terms.maxAmount, terms.cancelProbe);
  const cancelProbeEligible = validOncePolicy(policy, terms.orderType, terms.code, terms.maxAmount, true);
  const cancelMissing = diagnoseCancelProbeReasons(policy, terms.orderType, terms.code, terms.maxAmount);
  if (terms.cancelProbe && !cancelProbeEligible) {
    policyErrors.push(`잔량 취소 1회 허용 조건 미충족: ${cancelMissing.join(', ')}`);
  }
  if (!policyValid && policyErrors.length === 0) {
    policyErrors.push('주문 방식·지정가·취소 범위 조합이 정책 규칙에 어긋납니다.');
  }

  if (policyErrors.length > 0) {
    items.push({
      id: 'once-policy',
      label: '주문·지정가·취소 정책',
      severity: 'block',
      detail: policyErrors.join(' · '),
    });
  } else {
    const cancelNote = cancelProbeEligible
      ? (terms.cancelProbe ? 'API 잔량 취소 1회 허용 활성' : 'API 잔량 취소 1회 옵션 선택 가능')
      : `잔량 취소 API 비활성(${cancelMissing.join(', ')}) · 모의 앱 수동 대응`;
    items.push({
      id: 'once-policy',
      label: '주문·지정가·취소 정책',
      severity: 'ok',
      detail: `정책 조합 유효 · ${cancelNote}`,
    });
  }

  // 5) 공통 한도 대비 실효 적용 상한
  const effectiveCaps: PreflightSummary['effectiveCaps'] = [];
  if (!available) {
    effectiveCaps.push({
      label: '공통 한도 대비 실효 상한',
      value: '공통 한도 미확인',
      note: '로컬 서버 연결 후 실효 수량·금액 상한을 계산합니다.',
    });
    items.push({
      id: 'once-limits',
      label: '공통 한도 · 긴급정지',
      severity: 'unknown',
      detail: '공통 한도·긴급정지 상태 미확인 — 로컬 서버 상태를 확인하세요.',
    });
  } else {
    const manualQty = state.paperManualMaxQty ?? DEFAULT_PAPER_MAX_QTY;
    const effQty = Math.min(manualQty, terms.maxQty);
    const effAmount = Math.min(state.risk.maxOrder, terms.maxAmount);
    effectiveCaps.push(
      {
        label: '실효 수량 상한',
        value: `${effQty}주`,
        note: `min(공통 수동 ${manualQty}주, 승인 ${terms.maxQty}주)`,
      },
      {
        label: '실효 주문대금 상한',
        value: `${won(effAmount)}원`,
        note: `min(공통 1회 ${won(state.risk.maxOrder)}원, 승인 ${won(terms.maxAmount)}원)`,
      },
    );
    if (
      terms.orderType === 'limit'
      && policy.priceMode !== 'current'
      && policy.limitPrice
      && policy.limitPrice > 0
    ) {
      const estimatedMax = policy.limitPrice * effQty;
      effectiveCaps.push({
        label: '예상 최대 주문총액',
        value: `${won(estimatedMax)}원`,
        note: estimatedMax > effAmount
          ? `단가×실효수량이 실효 대금 상한(${won(effAmount)}원) 초과`
          : `단가 ${won(policy.limitPrice)}원 × ${effQty}주`,
      });
    }
    if (state.risk.halted) {
      items.push({
        id: 'once-limits',
        label: '공통 한도 · 긴급정지',
        severity: 'warn',
        detail: `긴급정지 켜짐 — 해제 전에는 신규 주문이 차단됩니다. 실효 상한 ${effQty}주 · ${won(effAmount)}원`,
      });
    } else {
      items.push({
        id: 'once-limits',
        label: '공통 한도 · 긴급정지',
        severity: 'ok',
        detail: `긴급정지 꺼짐 · 실효 적용 상한 ${effQty}주 · ${won(effAmount)}원 (종목별 ${won(state.risk.maxPosition)}원)`,
      });
    }
  }

  // 6) 외부 데이터 미확인 항목 (준비 완료 집계 제외)
  items.push({
    id: 'once-external-master',
    label: 'KRX 마스터 · 거래정지 여부',
    severity: 'unknown',
    externalUnverified: true,
    detail: '미확인 — 추가 조회 없이 /data에서 종목 마스터 등재·유효기간과 거래정지·정리매매 여부를 확인하세요.',
    linkTo: '/data',
    linkLabel: '데이터 상태(/data) 확인 ↗',
  });

  return summarizePreflight(items, effectiveCaps);
}

/** 다음 전략 계약(`strategy`) 실시간 Pre-flight 점검 결과를 산출한다. */
export function evaluateStrategyPreflight(
  terms: Extract<TradingTerms, { kind: 'strategy' }>,
  selected: Strategy | undefined,
  state: State,
  available: boolean,
  validServerNow: number | null,
): PreflightSummary {
  const policy = terms.policy ?? defaultStrategyPolicy();
  const items: PreflightCheck[] = [];

  // 1) 전략 호환성·revision 점검
  if (!available) {
    items.push({
      id: 'strategy-compat',
      label: '전략 호환성 · revision',
      severity: 'unknown',
      detail: '로컬 상태 미확인 — 저장 KIS 전략과 revision을 확인할 수 없습니다.',
    });
  } else if (!selected) {
    items.push({
      id: 'strategy-compat',
      label: '전략 호환성 · revision',
      severity: 'block',
      detail: '계약에 사용할 저장 KIS 전략을 선택하세요.',
    });
  } else {
    const compat = classifyKisStrategy(selected);
    if (compat.kind === 'blocked') {
      items.push({
        id: 'strategy-compat',
        label: '전략 호환성 · revision',
        severity: 'block',
        detail: `${compat.label} — ${compat.blockReason}`,
      });
    } else if (selected.revision !== terms.revision) {
      items.push({
        id: 'strategy-compat',
        label: '전략 호환성 · revision',
        severity: 'block',
        detail: `revision 불일치 (초안 ${terms.revision} vs 현재 ${selected.revision}) — 현재 revision으로 갱신하세요.`,
      });
    } else {
      items.push({
        id: 'strategy-compat',
        label: '전략 호환성 · revision',
        severity: 'ok',
        detail: `${compat.label} · ${selected.code} · revision ${selected.revision} 일치`,
      });
    }
  }

  // 2) 계약 기간 및 `serverNow` 기반 향후 평일 KRX 교집합 세션 존재 여부
  const startMs = parseStrictIsoMs(terms.startsAt);
  const endMs = parseStrictIsoMs(terms.endsAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    const hasInput = Boolean(terms.startsAt.trim() || terms.endsAt.trim());
    items.push({
      id: 'strategy-window',
      label: '계약 기간 · KRX 교집합 세션',
      severity: 'block',
      detail: hasInput
        ? '유효하지 않은 시작·종료 시각(KST)이 포함되어 있습니다. 실제 존재하는 달력 날짜와 시각을 입력하세요.'
        : '시작·종료 시각(KST)을 모두 입력하세요.',
    });
  } else if (!(startMs < endMs)) {
    items.push({
      id: 'strategy-window',
      label: '계약 기간 · KRX 교집합 세션',
      severity: 'block',
      detail: '종료 시각은 시작 시각보다 늦어야 합니다.',
    });
  } else {
    const durationText = formatDurationKorean(endMs - startMs);
    if (validServerNow === null) {
      items.push({
        id: 'strategy-window',
        label: '계약 기간 · KRX 교집합 세션',
        severity: 'unknown',
        detail: `기간 ${durationText} · 기준 시각 미확인으로 향후 평일 KRX 교집합 세션 여부를 확인 불가합니다.`,
      });
    } else if (endMs <= validServerNow) {
      items.push({
        id: 'strategy-window',
        label: '계약 기간 · KRX 교집합 세션',
        severity: 'block',
        detail: `계약 기간 만료 (${durationText}) — 종료 시각이 서버 기준 시각(${formatServerNowKst(validServerNow)})보다 과거입니다.`,
      });
    } else {
      const begin = Math.max(validServerNow, startMs);
      const baseDay = kstDateFromMs(begin);
      const endDay = kstDateFromMs(endMs);
      const noonBase = baseDay ? Date.parse(baseDay + 'T12:00:00+09:00') : NaN;
      const candidates = new Set<string>();
      if (Number.isFinite(noonBase)) {
        for (let offset = 0; offset < MAX_STRATEGY_SCAN_DAYS; offset++) {
          const d = kstDateFromMs(noonBase + offset * 86_400_000);
          if (!d) break;
          candidates.add(d);
          if (endDay && d >= endDay) break;
        }
      }
      if (policy.exchangeNotice?.date && isValidCalendarDate(policy.exchangeNotice.date)) {
        const noticeDate = policy.exchangeNotice.date;
        if ((!baseDay || noticeDate >= baseDay) && (!endDay || noticeDate <= endDay)) {
          candidates.add(noticeDate);
        }
      }
      const sortedDates = [...candidates].sort();

      type OverlapSlot = { date: string; start: number; end: number };
      let firstTradingDayOverlap: OverlapSlot | null = null;
      let firstUnconfirmedNoticeOverlap: OverlapSlot | null = null;
      let firstUnknownOverlap: OverlapSlot | null = null;
      let firstHolidayOverlap: OverlapSlot | null = null;
      const holidayYears = new Set<number>();

      const calcDisplayOverlap = (d: string): OverlapSlot | null => {
        const officialHours = krxHours(d, policy.exchangeNotice);
        const effOpen = policy.session.open > officialHours.open ? policy.session.open : officialHours.open;
        const effClose = policy.session.close < officialHours.close ? policy.session.close : officialHours.close;
        if (effOpen >= effClose) return null;
        const start = Date.parse(`${d}T${effOpen}:00+09:00`);
        const end = Date.parse(`${d}T${effClose}:00+09:00`);
        if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
        const overlapStart = Math.max(begin, start);
        const overlapEnd = Math.min(endMs, end);
        return overlapStart < overlapEnd ? { date: d, start: overlapStart, end: overlapEnd } : null;
      };

      for (const date of sortedDates) {
        if (!isValidCalendarDate(date) || isKstWeekend(date)) continue;
        const matchedYear = Number(date.slice(0, 4));
        if (!isCalendarSnapshotFresh(matchedYear)) {
          const slot = calcDisplayOverlap(date);
          if (slot && !firstUnknownOverlap) firstUnknownOverlap = slot;
          continue;
        }
        if (!isKrxTradingDay(date)) {
          const slot = calcDisplayOverlap(date);
          if (slot) {
            holidayYears.add(matchedYear);
            if (!firstHolidayOverlap) firstHolidayOverlap = slot;
          }
          continue;
        }
        if (!hasConfirmedKrxSession(date, policy.exchangeNotice)) {
          const dayWinStart = Date.parse(`${date}T${policy.session.open}:00+09:00`);
          const dayWinEnd = Date.parse(`${date}T${policy.session.close}:00+09:00`);
          const overlapStart = Math.max(begin, dayWinStart);
          const overlapEnd = Math.min(endMs, dayWinEnd);
          if (
            Number.isFinite(overlapStart) &&
            Number.isFinite(overlapEnd) &&
            overlapStart < overlapEnd &&
            !firstUnconfirmedNoticeOverlap
          ) {
            firstUnconfirmedNoticeOverlap = { date, start: overlapStart, end: overlapEnd };
          }
          continue;
        }
        const bounds = sessionBounds(date, policy.session, policy.exchangeNotice);
        if (!bounds || !Number.isFinite(bounds.start) || !Number.isFinite(bounds.end)) continue;
        const overlapStart = Math.max(begin, bounds.start);
        const overlapEnd = Math.min(endMs, bounds.end);
        if (overlapStart < overlapEnd) {
          firstTradingDayOverlap = { date, start: overlapStart, end: overlapEnd };
          break;
        }
      }

      if (firstTradingDayOverlap) {
        const slot = `${firstTradingDayOverlap.date} ${kstFromMs(firstTradingDayOverlap.start).slice(11, 16)}~${kstFromMs(firstTradingDayOverlap.end).slice(11, 16)} KST`;
        const specialNotice = resolveSessionNotice(
          firstTradingDayOverlap.date,
          policy.exchangeNotice,
        );
        const extraNote = firstHolidayOverlap
          ? ' · 연휴·공휴일 이후 거래일 포함'
          : specialNotice
            ? ` · 특별 개장일(${specialNotice.open}~${specialNotice.close})`
            : '';
        items.push({
          id: 'strategy-window',
          label: '계약 기간 · KRX 교집합 세션',
          severity: 'ok',
          detail: `기간 ${durationText} · 향후 평일 KRX 교집합 확인 (${slot}${extraNote})`,
        });
      } else if (firstUnconfirmedNoticeOverlap) {
        items.push({
          id: 'strategy-window',
          label: '계약 기간 · KRX 교집합 세션',
          severity: 'block',
          detail: `기간 ${durationText} · 특별 개장일(${firstUnconfirmedNoticeOverlap.date}) 공식 정규장 공지 미입력으로 유효 KRX 시간창이 없어 고정이 차단됩니다(Fail-Closed) — KRX 공지 시각을 확인해 직접 입력하세요.`,
        });
      } else if (firstUnknownOverlap) {
        const slot = `${firstUnknownOverlap.date} ${kstFromMs(firstUnknownOverlap.start).slice(11, 16)}~${kstFromMs(firstUnknownOverlap.end).slice(11, 16)} KST`;
        items.push({
          id: 'strategy-window',
          label: '계약 기간 · KRX 교집합 세션',
          severity: 'block',
          detail: `기간 ${durationText} · 교집합 ${slot} · 달력 스냅샷 미확인(${OPERATIONAL_YEARS_LABEL} 외 — 휴장일 직접 확인 필요) · 유효 KRX 시간창이 없어 고정이 차단됩니다(Fail-Closed).`,
        });
      } else if (firstHolidayOverlap) {
        const holidayYearLabel =
          holidayYears.size === 1 ? `${[...holidayYears][0]}년` : OPERATIONAL_YEARS_LABEL;
        items.push({
          id: 'strategy-window',
          label: '계약 기간 · KRX 교집합 세션',
          severity: 'block',
          detail: `기간 ${durationText} · 탐색 구간 내 교집합 일자(${firstHolidayOverlap.date} 등)가 모두 ${holidayYearLabel} KRX 공휴일입니다. 유효 KRX 시간창이 없어 고정이 차단됩니다(Fail-Closed). 실제 거래일을 확인하세요.`,
        });
      } else {
        items.push({
          id: 'strategy-window',
          label: '계약 기간 · KRX 교집합 세션',
          severity: 'block',
          detail: `기간 ${durationText} · 향후 평일 KRX 교집합 세션이 없습니다. 시간창(${policy.session.open}~${policy.session.close} KST)과 기간을 조정하세요.`,
        });
      }
    }
  }

  // 3) 주문당 금액 vs 누적 합산 한도 · 이론 최대치 비교
  if (terms.maxOrderAmount > terms.maxTotalAmount) {
    items.push({
      id: 'strategy-budget',
      label: '주문당 · 누적 합산 한도',
      severity: 'block',
      detail: `주문당 최대 금액(${won(terms.maxOrderAmount)}원)이 매수·매도 합산 한도(${won(terms.maxTotalAmount)}원)보다 큽니다.`,
    });
  } else {
    const maxTheoretical = terms.maxOrderAmount * terms.maxAttempts;
    if (maxTheoretical > terms.maxTotalAmount) {
      items.push({
        id: 'strategy-budget',
        label: '주문당 · 누적 합산 한도',
        severity: 'info',
        detail: `주문당×시도 최대 ${won(maxTheoretical)}원이나 누적 합산 한도(${won(terms.maxTotalAmount)}원)에서 먼저 제한됩니다.`,
      });
    } else {
      items.push({
        id: 'strategy-budget',
        label: '주문당 · 누적 합산 한도',
        severity: 'ok',
        detail: `주문당 ${won(terms.maxOrderAmount)}원 × ${terms.maxAttempts}회 = 최대 ${won(maxTheoretical)}원 (합산 ${won(terms.maxTotalAmount)}원 이내)`,
      });
    }
  }

  // 4) 공통 한도(`maxOrder`, `maxPosition`) 대비 실효 상한
  const effectiveCaps: PreflightSummary['effectiveCaps'] = [];
  if (!available) {
    effectiveCaps.push({
      label: '공통 한도 대비 실효 상한',
      value: '공통 한도 미확인',
      note: '로컬 서버 연결 후 실효 주문·종목 상한을 계산합니다.',
    });
    items.push({
      id: 'strategy-limits',
      label: '공통 한도 · 긴급정지',
      severity: 'unknown',
      detail: '공통 한도·긴급정지 상태 미확인 — 로컬 서버 상태를 확인하세요.',
    });
  } else {
    const effOrder = Math.min(state.risk.maxOrder, terms.maxOrderAmount);
    effectiveCaps.push(
      {
        label: '실효 1회 주문 상한',
        value: `${won(effOrder)}원`,
        note: `min(공통 1회 ${won(state.risk.maxOrder)}원, 계약 ${won(terms.maxOrderAmount)}원)`,
      },
      {
        label: '계약 누적 vs 종목별 한도',
        value: `${won(terms.maxTotalAmount)}원 / ${won(state.risk.maxPosition)}원`,
        note: terms.maxTotalAmount > state.risk.maxPosition
          ? '매수 누적 시 종목별 투자금 상한에서 먼저 제한될 수 있음'
          : '종목별 최대 투자금 범위 이내',
      },
    );
    if (state.risk.halted) {
      items.push({
        id: 'strategy-limits',
        label: '공통 한도 · 긴급정지',
        severity: 'warn',
        detail: `긴급정지 켜짐 — 해제 전에는 전략 주문이 차단됩니다. 실효 1회 ${won(effOrder)}원`,
      });
    } else {
      items.push({
        id: 'strategy-limits',
        label: '공통 한도 · 긴급정지',
        severity: 'ok',
        detail: `긴급정지 꺼짐 · 실효 1회 주문 ${won(effOrder)}원 · 종목별 ${won(state.risk.maxPosition)}원`,
      });
    }
  }

  // 5) 외부 데이터 미확인 항목 (준비 완료 집계 제외)
  items.push(
    {
      id: 'strategy-external-master',
      label: 'KRX 마스터 · 거래정지 여부',
      severity: 'unknown',
      externalUnverified: true,
      detail: '미확인 — 추가 조회 없이 /data에서 대상 종목 마스터 신선도와 거래정지·정리매매 여부를 확인하세요.',
      linkTo: '/data',
      linkLabel: '데이터 상태(/data) 확인 ↗',
    },
    {
      id: 'strategy-external-daily',
      label: '확정 일봉 커버리지',
      severity: 'unknown',
      externalUnverified: true,
      detail: '미확인 — 추가 조회 없이 /data에서 검증 완료 일봉 구간과 직전 개장일 봉 보유 여부를 확인하세요.',
      linkTo: '/data',
      linkLabel: '일봉 현황(/data) 확인 ↗',
    },
  );

  return summarizePreflight(items, effectiveCaps);
}

/** 고정 완료된 실행 파일의 일반 원장 기준 상대 경로를 생성한다. */
export function buildFixedFilePath(kind: PlanKind, draftId: string, runId: string): string {
  return `trading-runs/${planStem(kind, draftId)}/${planStem(kind, runId)}.json`;
}

/** 별도 터미널·포트에서 watch·개발 서버 없이 `npm start`로 실행하기 위한 시크릿 0바이트 예시 명령을 생성한다. */
export function buildFixedLaunchCommand(kind: PlanKind, draftId: string, runId: string): string {
  const envVar = kind === 'once' ? 'KIS_PAPER_APPROVAL_FILE' : 'KIS_STRATEGY_CONTRACT_FILE';
  const relPath = buildFixedFilePath(kind, draftId, runId);
  return `${envVar}=".local/${relPath}" infisical secrets-manager run --env dev --path /kis -- npm start`;
}

/** 비교 표 행의 변경 상태. */
export type DiffStatus = 'same' | 'changed' | 'added' | 'removed' | 'custom';

/** 비교 표 단일 행의 변경 상태를 판정한다. */
export function classifyDiffRow(
  key: string,
  hasPrevious: boolean,
  beforeVal: string | undefined,
  nextVal: string | undefined,
  standardVal: string | undefined,
  hasNextPolicy: boolean,
): DiffStatus {
  if (hasPrevious) {
    if (beforeVal !== undefined && nextVal === undefined) return 'removed';
    if (beforeVal === undefined && nextVal !== undefined) return 'added';
    if (beforeVal !== nextVal) return 'changed';
    return 'same';
  }
  if (hasNextPolicy && standardVal !== undefined && nextVal !== undefined && standardVal !== nextVal) {
    return 'custom';
  }
  return 'same';
}

/** 진단 백업 입력 스냅샷. */
export interface TradingDiagnosticInput {
  available: boolean;
  hasObservedSnapshot: boolean;
  validServerNow: number | null;
  state: State;
  data: TradingSettingsData | null;
  dataLoadFailed: boolean;
  server?: { instanceId: string; startedAt: string };
  view: 'menu' | 'general' | 'once' | 'strategy' | 'active';
}

function summarizePlanForDiagnostic(
  draft: PlanVersion | undefined,
  available: boolean,
  currentLimitsJson: string | null,
) {
  if (!draft) {
    return { status: 'none' as const, fixed: null, limitsChanged: null };
  }
  const limitsChanged = available && currentLimitsJson !== null
    ? !draft.fixed && JSON.stringify(draft.limits) !== currentLimitsJson
    : null;
  if (draft.terms.kind === 'once') {
    return {
      status: draft.fixed ? ('fixed' as const) : ('draft' as const),
      fixed: draft.fixed,
      limitsChanged,
      date: draft.terms.date,
      code: draft.terms.code,
      orderType: draft.terms.orderType,
      side: draft.terms.policy?.side ?? 'buy',
      maxQty: draft.terms.maxQty,
      maxAmount: draft.terms.maxAmount,
      priceMode: draft.terms.policy?.priceMode ?? 'current',
    };
  }
  return {
    status: draft.fixed ? ('fixed' as const) : ('draft' as const),
    fixed: draft.fixed,
    limitsChanged,
    revision: draft.terms.revision,
    symbol: draft.symbol ?? null,
    maxOrderAmount: draft.terms.maxOrderAmount,
    maxAttempts: draft.terms.maxAttempts,
    maxTotalAmount: draft.terms.maxTotalAmount,
    sellPolicy: draft.terms.sellPolicy,
  };
}

/**
 * 화이트리스트 필드만 직렬화하는 비밀값 0바이트 매매 설정 진단 JSON 페이로드를 생성한다.
 * raw `state`/`data`/`plans` 스프레드나 비화이트리스트 문자열(일지·주문·이벤트·시크릿)을 절대 포함하지 않는다.
 */
export function buildTradingDiagnosticPayload(input: TradingDiagnosticInput) {
  const { available, hasObservedSnapshot, validServerNow, state, data, dataLoadFailed, server, view } = input;
  const snapshotState: 'live' | 'stale-offline' | 'unobserved' = available
    ? 'live'
    : hasObservedSnapshot
      ? 'stale-offline'
      : 'unobserved';
  const dataState: 'ready' | 'failed' | 'loading' = data ? 'ready' : dataLoadFailed ? 'failed' : 'loading';
  const ledgerMode: 'active-readonly' | 'disk-fixable' | 'memory-no-fix' | 'unknown' = !data
    ? 'unknown'
    : data.active
      ? 'active-readonly'
      : data.canFix
        ? 'disk-fixable'
        : 'memory-no-fix';

  const currentLimitsJson = available ? JSON.stringify(planLimits(state)) : null;
  const stratSummary = available ? summarizeKisStrategies(state.strategies) : null;
  const inversions = available ? evaluateRiskLimitWarnings(state.risk).map(w => w.id) : null;

  const plansSection = !data || data.active !== null
    ? { once: null, strategy: null }
    : {
        once: summarizePlanForDiagnostic(data.plans.once?.draft, available, currentLimitsJson),
        strategy: summarizePlanForDiagnostic(data.plans.strategy?.draft, available, currentLimitsJson),
      };

  const activeSection = !data
    ? { mode: 'unknown' as const, kind: null, usage: null }
    : !data.active
      ? { mode: 'none' as const, kind: null, usage: null }
      : data.active.kind === 'once'
        ? {
            mode: 'active-readonly' as const,
            kind: 'once' as const,
            date: data.active.date,
            code: data.active.code,
            orderType: data.active.orderType,
            maxQty: data.active.maxQty,
            maxAmount: data.active.maxAmount,
            usage: data.usage ? { attempts: data.usage.attempts, amount: data.usage.amount } : null,
          }
        : {
            mode: 'active-readonly' as const,
            kind: 'strategy' as const,
            revision: data.active.revision,
            maxOrderAmount: data.active.maxOrderAmount,
            maxAttempts: data.active.maxAttempts,
            maxTotalAmount: data.active.maxTotalAmount,
            sellPolicy: data.active.sellPolicy,
            usage: data.usage ? { attempts: data.usage.attempts, amount: data.usage.amount } : null,
          };

  return {
    schema: 'gon-stock03.trading-settings-diagnostic.v1',
    snapshotState,
    dataState,
    view,
    exportedAtKst: formatServerNowKst(validServerNow),
    clockValid: validServerNow !== null,
    available,
    server: {
      instancePrefix: server?.instanceId ? server.instanceId.slice(0, 8) : null,
      stateRevision: available ? state.revision : null,
    },
    ledger: {
      mode: ledgerMode,
      canFix: data ? data.canFix : null,
    },
    commonLimits: {
      halted: available ? state.risk.halted : null,
      maxOrder: available ? state.risk.maxOrder : null,
      maxPosition: available ? state.risk.maxPosition : null,
      dailyLoss: available ? state.risk.dailyLoss : null,
      paperManualMaxQty: available ? (state.paperManualMaxQty ?? DEFAULT_PAPER_MAX_QTY) : null,
      inversions,
    },
    kisStrategies: {
      total: stratSummary ? stratSummary.total : null,
      realtimeSma: stratSummary ? stratSummary.realtimeSma : null,
      confirmedDaily: stratSummary ? stratSummary.confirmedDaily : null,
      blocked: stratSummary ? stratSummary.blocked : null,
    },
    plans: plansSection,
    activeExecution: activeSection,
    externalDataVerification: {
      krxMasterAndHaltStatus: 'unknown' as const,
      confirmedDailyCoverage: 'unknown' as const,
      checkRoute: '/data',
    },
    securityBoundary: {
      secretBytesExported: 0,
      additionalApiCalls: 0,
      kisMode: 'paper-vts-only',
      secretSourcePath: 'Infisical dev /kis (server memory only)',
    },
  };
}

/** 화이트리스트 진단 페이로드를 비밀값 0바이트 한국어 Markdown 요약 문자열로 변환한다. */
export function buildTradingDiagnosticMarkdown(
  payload: ReturnType<typeof buildTradingDiagnosticPayload>,
): string {
  const snapshotLabel = payload.snapshotState === 'live'
    ? '정상 수신 (최신)'
    : payload.snapshotState === 'stale-offline'
      ? '이전 관측값 (최신 미확인)'
      : '최초 서버 응답 미수신';
  const ledgerLabel = payload.ledger.mode === 'active-readonly'
    ? '전용 실행 원장 · 읽기 전용'
    : payload.ledger.mode === 'disk-fixable'
      ? '일반 디스크 원장 (고정 가능)'
      : payload.ledger.mode === 'memory-no-fix'
        ? '인메모리 원장 (고정 제한)'
        : payload.dataState === 'failed'
          ? '미확인 (매매 설정 조회 실패)'
          : '미확인';

  const limitsLine = payload.commonLimits.halted === null
    ? '- 공통 한도·긴급정지: 미확인'
    : `- 공통 한도·긴급정지: ${payload.commonLimits.halted ? '긴급정지 켜짐' : '긴급정지 꺼짐'} · 수동 ${payload.commonLimits.paperManualMaxQty}주 · 1회 ${won(payload.commonLimits.maxOrder!)}원 · 종목별 ${won(payload.commonLimits.maxPosition!)}원 · 손실 ${won(payload.commonLimits.dailyLoss!)}원`;

  const strategiesLine = payload.kisStrategies.total === null
    ? '- 저장 KIS 전략 호환 분포: 미확인'
    : `- 저장 KIS 전략 호환 분포: 총 ${payload.kisStrategies.total}개 (실시간 기본 SMA ${payload.kisStrategies.realtimeSma} · 확정 일봉 ${payload.kisStrategies.confirmedDaily} · KIS 차단 ${payload.kisStrategies.blocked})`;

  const formatPlanSummary = (
    label: string,
    plan: ReturnType<typeof summarizePlanForDiagnostic> | null,
  ) => {
    if (plan === null) return `${label}=미확인`;
    if (plan.status === 'none') return `${label}=초안 없음`;
    const stateText = plan.fixed ? '고정 완료' : '초안 저장';
    const driftText = plan.limitsChanged === null
      ? '한도 변경 미확인'
      : plan.limitsChanged
        ? '한도 변경됨(재저장 필요)'
        : '한도 일치';
    return `${label}=${stateText} (${driftText})`;
  };

  const plansLine = payload.ledger.mode === 'active-readonly'
    ? `- 전용 실행 원장: ${payload.activeExecution.kind === 'once' ? '한정 실행' : '전략 계약'}${payload.activeExecution.usage ? ` · 사용 ${payload.activeExecution.usage.attempts}회 · ${won(payload.activeExecution.usage.amount)}원` : ''}`
    : `- 초안·고정본: ${formatPlanSummary('한정 실행', payload.plans.once)} / ${formatPlanSummary('전략 계약', payload.plans.strategy)}`;

  return [
    '# GON Stock 매매 설정 진단 요약 (KIS 모의 전용)',
    `- 스냅샷 상태: ${snapshotLabel}`,
    `- 생성 기준 시각 (KST): ${payload.exportedAtKst}`,
    `- 원장 모드: ${ledgerLabel}`,
    limitsLine,
    strategiesLine,
    plansLine,
    '- 외부 데이터(KRX 마스터·거래정지·확정 일봉 커버리지): 미확인 (/data에서 직접 확인)',
    '- 보안 경계: 비밀값 0바이트 포함 · 추가 API 호출 0건 · 브라우저 주문/기동 없음',
  ].join('\n');
}

/** 브라우저 내부에서만 로컬 진단 파일을 내려받는다(서버 쓰기 호출 0건). */
export function downloadLocalFile(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 클립보드 복사를 안전하게 수행하고 성공 여부를 반환한다. */
export async function copyTextSafely(text: string): Promise<boolean> {
  try {
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
      return false;
    }
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
