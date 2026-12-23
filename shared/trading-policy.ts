import { z } from 'zod';

import {
  isoDay,
  isOfficialKrxNoticeUrl,
  OFFICIAL_KRX_NOTICE_HOST_PATTERN,
  resolveConfirmedKrxHours,
  resolveSessionNotice,
} from './krx-calendar.ts';
import { addDays, type DailyCaptureWindow, type DailyRun } from './market-data.ts';

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, '시각은 HH:MM으로 입력하세요.');
export const sessionWindow = z
  .object({ open: clock, close: clock })
  .strict()
  .refine((s) => s.open < s.close, '시작 시각은 종료보다 빨라야 합니다.');
const seconds = z.int().min(1).max(600);
export const exchangeNotice = sessionWindow
  .safeExtend({
    date: z.iso.date(),
    source: z
      .url({
        protocol: /^https$/,
        hostname: OFFICIAL_KRX_NOTICE_HOST_PATTERN,
      })
      .refine(isOfficialKrxNoticeUrl, '공식 KRX·한국투자증권 HTTPS 공지 URL만 허용됩니다.'),
  })
  .refine(
    (s) => s.date !== '2026-11-19' || (s.open === '10:00' && s.close === '16:30'),
    '11월 19일 KRX 공식 정규장은 10:00~16:30입니다.',
  );
export type ExchangeNotice = z.infer<typeof exchangeNotice>;
const connectionTiming = {
  exchangeNotice: exchangeNotice.optional(),
  requestSeconds: z.int().min(1).max(120),
  balanceSeconds: z.int().min(1).max(600),
  extraSpacingMs: z.int().min(0).max(30000),
  masterDays: z.int().min(1).max(30),
  reconnects: z.int().min(0).max(20),
  silenceSeconds: z.int().min(1).max(600),
  recoverySeconds: z.int().min(1).max(3600),
};
export const strategyPolicy = z
  .object({
    ...connectionTiming,
    orderType: z.enum(['limit', 'market']),
    quoteSeconds: seconds,
    signalSeconds: seconds,
    session: sessionWindow,
  })
  .strict();
export const oncePolicy = z
  .object({
    ...connectionTiming,
    session: sessionWindow,
    side: z.enum(['buy', 'sell']),
    priceMode: z.enum(['current', 'fixed', 'lower', 'cappedCurrent']),
    limitPrice: z.int().positive().max(10000000).optional(),
    quoteSeconds: seconds,
    observationSeconds: z.int().min(1).max(86400),
    allowPending: z.boolean(),
    cashReserve: z.int().min(0).max(100000000),
    consumeAt: z.enum(['preflight', 'validated']),
  })
  .strict()
  .refine(
    (p) => (p.priceMode === 'current' ? p.limitPrice === undefined : p.limitPrice !== undefined),
    '선택한 지정가 기준에 맞는 고정 단가 또는 매수 단가 상한을 확인하세요.',
  );
export type OncePolicy = z.infer<typeof oncePolicy>;
export type StrategyPolicy = z.infer<typeof strategyPolicy>;

// Normal session unless an exchange notice specifies a different session for that date.
// Display/default helper; operational runtime gates must use resolveConfirmedKrxHours / sessionBounds / afterCloseBuffer.
export function krxHours(date: string, notice?: ExchangeNotice) {
  const session = resolveSessionNotice(date, notice);
  return session ? { open: session.open, close: session.close } : { open: '09:00', close: '15:30' };
}
/** 정규장 폐장 후 확정 일봉 수집 시작 오프셋 (`close + 10분`, 평일 `15:40 KST`). */
export const REGULAR_POST_CLOSE_START_OFFSET_MS = 10 * 60_000;
/** 정규장 폐장 후 확정 일봉 수집 종료 오프셋 (`close + 25분`, 평일 `15:55 KST` · 애프터마켓 16:00 전 안전 마진). */
export const REGULAR_POST_CLOSE_END_OFFSET_MS = 25 * 60_000;
/** 무표기 레거시 당일 수집본을 정규장 확정본으로 보수 인정하는 최대 오프셋 (`close + 30분`, 평일 `16:00 KST`). */
export const LEGACY_REGULAR_POST_CLOSE_END_OFFSET_MS = 30 * 60_000;

export type EffectiveDailyCaptureWindow = DailyCaptureWindow | 'legacy_confirmed' | 'morning';

export function afterCloseBuffer(day: string, now: number, notice?: ExchangeNotice) {
  const confirmed = resolveConfirmedKrxHours(day, notice);
  if (!confirmed) return false;
  const iso = isoDay(day.trim());
  return now >= Date.parse(iso + 'T' + confirmed.close + ':00+09:00') + REGULAR_POST_CLOSE_START_OFFSET_MS;
}

/**
 * 지정 거래일의 동적 정규장 확정 수집창(`[close + 10분, close + 25분)`) 내부인지 판정한다.
 * - 평일(`15:30` 폐장): `15:40:00 <= now < 15:55:00 KST`
 * - 수능일 등 특별 개장일(`16:30` 폐장): `16:40:00 <= now < 16:55:00 KST`
 */
export function isWithinRegularPostCloseWindow(day: string, now: number, notice?: ExchangeNotice): boolean {
  const confirmed = resolveConfirmedKrxHours(day, notice);
  if (!confirmed) return false;
  const iso = isoDay(day.trim());
  const closeMs = Date.parse(iso + 'T' + confirmed.close + ':00+09:00');
  if (!Number.isFinite(closeMs)) return false;
  return (
    now >= closeMs + REGULAR_POST_CLOSE_START_OFFSET_MS &&
    now < closeMs + REGULAR_POST_CLOSE_END_OFFSET_MS
  );
}

/**
 * 지정 거래일의 정규장 확정 수집창 종료 경계(`now >= close + 25분`)를 경과했는지 판정한다.
 */
export function isAfterRegularPostCloseWindow(day: string, now: number, notice?: ExchangeNotice): boolean {
  const confirmed = resolveConfirmedKrxHours(day, notice);
  if (!confirmed) return false;
  const iso = isoDay(day.trim());
  const closeMs = Date.parse(iso + 'T' + confirmed.close + ':00+09:00');
  if (!Number.isFinite(closeMs)) return false;
  return now >= closeMs + REGULAR_POST_CLOSE_END_OFFSET_MS;
}

/**
 * 일봉 수집 완료 시점을 기준으로 `captureWindow` 등급을 결정론적으로 분류한다.
 * - `captureDate > addDays(targetDate, 1)` 또는 `D+1 08:00:00 KST` 이후 완료 → `next_day_confirmed`
 * - `captureDate === targetDate`이고 `[close + 10분, close + 25분)` 이내 완료 → `regular_post_close`
 * - 그 외(당일 `close + 25분` 이후 애프터마켓 구간·경계 초과 완료·`D+1 00:00~07:59` 야간 배치 미확정 구간) → `after_market_provisional`
 */
export function classifyDailyCaptureWindow(params: {
  targetDate: string;
  captureDate: string;
  completedAtMs: number;
  notice?: ExchangeNotice;
}): DailyCaptureWindow {
  const targetCompact = params.targetDate.trim().replaceAll('-', '');
  const captureCompact = params.captureDate.trim().replaceAll('-', '');
  if (!/^\d{8}$/.test(targetCompact) || !/^\d{8}$/.test(captureCompact) || !Number.isFinite(params.completedAtMs)) {
    return 'after_market_provisional';
  }
  const nextCalendarDay = addDays(targetCompact, 1);
  if (captureCompact > nextCalendarDay) {
    return 'next_day_confirmed';
  }
  if (captureCompact === nextCalendarDay) {
    const nextDay0800Ms = Date.parse(`${isoDay(nextCalendarDay)}T08:00:00+09:00`);
    return Number.isFinite(nextDay0800Ms) && params.completedAtMs >= nextDay0800Ms
      ? 'next_day_confirmed'
      : 'after_market_provisional';
  }
  if (captureCompact === targetCompact) {
    return isWithinRegularPostCloseWindow(targetCompact, params.completedAtMs, params.notice)
      ? 'regular_post_close'
      : 'after_market_provisional';
  }
  return 'after_market_provisional';
}

/**
 * 일봉 수집창 등급별 저장·조회 우선순위 점수를 반환한다.
 * `next_day_confirmed(3) > regular_post_close(2) > legacy/morning(1) > after_market_provisional(0)`.
 */
export function captureWindowPriority(window: EffectiveDailyCaptureWindow): number {
  switch (window) {
    case 'next_day_confirmed':
      return 3;
    case 'regular_post_close':
      return 2;
    case 'legacy_confirmed':
    case 'morning':
      return 1;
    case 'after_market_provisional':
      return 0;
  }
}

/**
 * `DailyRun`의 명시 `captureWindow` 또는 무표기 레거시 필드를 보수적으로 분류한다.
 * - 무표기 레거시: `captureDate > to`면 `legacy_confirmed`, `captureDate === to`면 완료 시각이 `< confirmed.close + 30분`일 때만 `legacy_confirmed`, 그 외는 `after_market_provisional`.
 */
export function resolveEffectiveDailyRunCaptureWindow(
  run: Pick<DailyRun, 'to' | 'captureDate' | 'captureWindow' | 'startedAt' | 'status'>,
  notice?: ExchangeNotice,
): DailyCaptureWindow | 'legacy_confirmed' {
  if (run.captureWindow) return run.captureWindow;
  const targetCompact = run.to.trim().replaceAll('-', '');
  const captureCompact = run.captureDate.trim().replaceAll('-', '');
  if (captureCompact > targetCompact) {
    return 'legacy_confirmed';
  }
  if (captureCompact === targetCompact) {
    const completedIso = run.status?.observedAt ?? run.status?.lastSuccessAt ?? run.startedAt;
    const completedMs = completedIso ? Date.parse(completedIso) : Number.NaN;
    const confirmed = resolveConfirmedKrxHours(targetCompact, notice);
    if (confirmed && Number.isFinite(completedMs)) {
      const legacyCutoffMs =
        Date.parse(`${isoDay(targetCompact)}T${confirmed.close}:00+09:00`) +
        LEGACY_REGULAR_POST_CLOSE_END_OFFSET_MS;
      if (Number.isFinite(legacyCutoffMs) && completedMs < legacyCutoffMs) {
        return 'legacy_confirmed';
      }
    }
  }
  return 'after_market_provisional';
}

/**
 * 특정 `DailyRun`에서 추출한 기준 봉(`barDate`)의 실질 확정 등급을 반환한다.
 * `barDate < run.to`인 과거 봉은 최소 익일 이후 재수집된 확정 봉이므로 `next_day_confirmed`로 간주한다.
 */
export function resolveBarCaptureWindowFromRun(
  run: Pick<DailyRun, 'to' | 'captureDate' | 'captureWindow' | 'startedAt' | 'status'>,
  barDate: string,
  notice?: ExchangeNotice,
): DailyCaptureWindow | 'legacy_confirmed' {
  const canonicalBarDate = barDate.trim().replaceAll('-', '');
  const canonicalTo = run.to.trim().replaceAll('-', '');
  if (canonicalBarDate < canonicalTo) {
    return 'next_day_confirmed';
  }
  return resolveEffectiveDailyRunCaptureWindow(run, notice);
}

/**
 * `morning_daily_bars` 투영 사본의 실질 확정 등급을 보수적으로 판정한다.
 * - `source === 'morning_scan'`(장전 스캔)은 기존 `'morning'`(1)을 유지한다.
 * - `source`가 `'post_close_sync'`/`'manual_sync'`(장후·수동 동기화 투영 사본)인 경우:
 *   1) 동일 날짜의 `daily_runs` 중 확정본이 없고 임시본(`after_market_provisional`)만 존재하면 `'after_market_provisional'`(0)을 승계한다.
 *   2) 마지막 봉의 수집 시각(`collectedAt`/`checkedAt`)이 당일 `confirmed.close + 30분` 이후이거나 `D+1 00:00~07:59 KST`이면 `'after_market_provisional'`(0)으로 강등한다.
 */
export function resolveMorningBarsCaptureWindow(params: {
  bars: readonly { date: string; collectedAt?: string }[];
  meta?: { toDate: string; checkedAt: string; source: 'morning_scan' | 'post_close_sync' | 'manual_sync' };
  matchingDailyRuns?: readonly Pick<DailyRun, 'to' | 'captureDate' | 'captureWindow' | 'startedAt' | 'status'>[];
  notice?: ExchangeNotice;
}): EffectiveDailyCaptureWindow {
  const lastBar = params.bars.at(-1);
  if (!lastBar) return 'after_market_provisional';
  const lastDate = lastBar.date.trim().replaceAll('-', '');
  if (!/^\d{8}$/.test(lastDate)) return 'after_market_provisional';

  const source = params.meta?.source;
  if (source === 'morning_scan') {
    return 'morning';
  }

  // `post_close_sync` / `manual_sync` 투영 사본(또는 메타 미제공 동기화 사본) 검증
  if (source === 'post_close_sync' || source === 'manual_sync') {
    const runsForLastDate = (params.matchingDailyRuns ?? []).filter(
      (r) => r.to.trim().replaceAll('-', '') >= lastDate,
    );
    if (runsForLastDate.length > 0) {
      const hasConfirmedRun = runsForLastDate.some(
        (r) => resolveBarCaptureWindowFromRun(r, lastDate, params.notice) !== 'after_market_provisional',
      );
      if (!hasConfirmedRun) {
        return 'after_market_provisional';
      }
    }

    const observedIso = lastBar.collectedAt ?? params.meta?.checkedAt;
    const observedMs = observedIso ? Date.parse(observedIso) : Number.NaN;
    if (!Number.isFinite(observedMs)) {
      return 'after_market_provisional';
    }
    const observedKstDate = new Date(observedMs + 9 * 60 * 60 * 1_000)
      .toISOString()
      .slice(0, 10)
      .replaceAll('-', '');
    if (observedKstDate === lastDate) {
      const confirmed = resolveConfirmedKrxHours(lastDate, params.notice);
      if (!confirmed) return 'after_market_provisional';
      const legacyCutoffMs =
        Date.parse(`${isoDay(lastDate)}T${confirmed.close}:00+09:00`) +
        LEGACY_REGULAR_POST_CLOSE_END_OFFSET_MS;
      if (!Number.isFinite(legacyCutoffMs) || observedMs >= legacyCutoffMs) {
        return 'after_market_provisional';
      }
      return 'morning';
    }
    const nextCalendarDay = addDays(lastDate, 1);
    if (observedKstDate === nextCalendarDay) {
      const nextDay0800Ms = Date.parse(`${isoDay(nextCalendarDay)}T08:00:00+09:00`);
      if (!Number.isFinite(nextDay0800Ms) || observedMs < nextDay0800Ms) {
        return 'after_market_provisional';
      }
      return 'morning';
    }
    if (observedKstDate > nextCalendarDay) {
      return 'morning';
    }
    return 'after_market_provisional';
  }

  return 'morning';
}
/**
 * 지정 일자(`YYYY-MM-DD`)가 한국 표준시(KST) 기준 주말(토·일)인지 판정한다.
 * @param date `YYYY-MM-DD` 날짜 문자열
 */
export function isKstWeekend(date: string) {
  const day = new Date(date + 'T12:00:00+09:00').getUTCDay();
  return day === 0 || day === 6;
}

/**
 * 지정 일자의 확정된 KRX 정규장 시각(`resolveConfirmedKrxHours`)과 설정 실행 시간창의 교집합(KST epoch ms)을 반환한다.
 * - 주말, 평일 KRX 휴장일(설·추석·공휴일·연말휴장일), 공식 공지 미확정 특수 개장일, 달력 스냅샷 미검증 연도(2026~2027 외),
 *   비정상 날짜 및 교집합이 비어 있는 경우 모두 Fail-Closed로 `null`을 반환한다.
 * @param date `YYYY-MM-DD` 또는 `YYYYMMDD` 날짜 문자열
 * @param window 사용자 설정 실행 시간창(`{ open, close }`, `HH:MM`)
 * @param notice 선택적 KRX 특별 개장일 공식 공지
 */
export function sessionBounds(date: string, window: { open: string; close: string }, notice?: ExchangeNotice) {
  const iso = isoDay(date.trim());
  const official = resolveConfirmedKrxHours(iso, notice);
  if (!official) return null;
  const open = window.open > official.open ? window.open : official.open;
  const close = window.close < official.close ? window.close : official.close;
  if (open >= close) return null;
  return { start: Date.parse(iso + 'T' + open + ':00+09:00'), end: Date.parse(iso + 'T' + close + ':00+09:00') };
}
export function defaultOncePolicy(date: string): OncePolicy {
  return {
    requestSeconds: 15,
    balanceSeconds: 120,
    extraSpacingMs: 0,
    masterDays: 1,
    reconnects: 3,
    silenceSeconds: 45,
    recoverySeconds: 300,
    session: krxHours(date),
    side: 'buy',
    priceMode: 'current',
    quoteSeconds: 5,
    observationSeconds: 120,
    allowPending: false,
    cashReserve: 1,
    consumeAt: 'preflight',
  };
}
export function defaultStrategyPolicy(): StrategyPolicy {
  return {
    orderType: 'limit',
    requestSeconds: 15,
    balanceSeconds: 120,
    extraSpacingMs: 0,
    masterDays: 1,
    reconnects: 3,
    silenceSeconds: 45,
    recoverySeconds: 300,
    session: { open: '00:00', close: '23:59' },
    quoteSeconds: 5,
    signalSeconds: 5,
  };
}
export function validOncePolicy(
  p: OncePolicy,
  type: 'limit' | 'market',
  code: string,
  amount: number,
  cancel: boolean,
) {
  if (p.priceMode === 'cappedCurrent' && p.side !== 'buy') return false;
  if (type === 'market' && p.priceMode !== 'current') return false;
  if (p.limitPrice !== undefined && p.limitPrice > amount) return false;
  // Preserve the observed scoped cancel exception. General VTS cancel eligibility cannot be queried.
  return (
    !cancel ||
    (p.side === 'buy' &&
      type === 'limit' &&
      (p.priceMode === 'current' || p.priceMode === 'cappedCurrent') &&
      ['005930', '069500'].includes(code) &&
      amount <= 200000 &&
      !p.allowPending)
  );
}

export function sameExchangeNotice(a?: ExchangeNotice, b?: ExchangeNotice): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.date === b.date &&
    a.open === b.open &&
    a.close === b.close &&
    a.source === b.source
  );
}

export type ExchangeNoticeOrigin = 'policy' | 'env';

export function approvalBinding(a: {
  ledgerPath?: string;
  accountFingerprint?: string;
  cancelProbe?: true;
  policy?: OncePolicy;
  exchangeNoticeOrigin?: ExchangeNoticeOrigin;
  assetKind?: 'stock' | 'etf';
  lowerLimitPrice?: number;
  krxSession?: { date: string; open: string; close: string };
}) {
  if (!a.ledgerPath) return null;
  if (a.exchangeNoticeOrigin && !a.policy?.exchangeNotice) {
    throw new Error('고정된 특별 개장일 공지 없이 출처를 지정할 수 없습니다.');
  }
  const parts: unknown[] = [a.ledgerPath, a.accountFingerprint, !!a.cancelProbe];
  if (a.policy) {
    parts.push('settings-v2', a.assetKind, oncePolicy.parse(a.policy));
    if (a.exchangeNoticeOrigin === 'env') {
      parts.push({ exchangeNoticeOrigin: 'env' });
    }
  }
  if (a.lowerLimitPrice !== undefined) {
    if (!a.krxSession) throw new Error('하한가 후보의 KRX 세션이 필요합니다.');
    parts.push('lower-limit-v1', a.lowerLimitPrice, a.krxSession.date, a.krxSession.open, a.krxSession.close);
  }
  return JSON.stringify(parts);
}
