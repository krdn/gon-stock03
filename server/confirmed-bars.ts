import type { DailyRun, StoredBar } from '../shared/market-data.ts';
import {
  captureWindowPriority,
  resolveBarCaptureWindowFromRun,
  resolveEffectiveDailyRunCaptureWindow,
  resolveMorningBarsCaptureWindow,
  type EffectiveDailyCaptureWindow,
  type ExchangeNotice,
} from '../shared/trading-policy.ts';

export {
  captureWindowPriority,
  resolveBarCaptureWindowFromRun,
  resolveEffectiveDailyRunCaptureWindow,
  resolveMorningBarsCaptureWindow,
  type EffectiveDailyCaptureWindow,
};

/** 확정 일봉 정규화 결과 타입. */
export type SanitizedConfirmedBarsResult =
  | { ok: true; bars: StoredBar[] }
  | { ok: false; conflictDate: string };

/**
 * 봉 날짜 문자열(`YYYYMMDD` 또는 `YYYY-MM-DD`)을 엄격히 검증해 실존 달력 날짜의
 * 정규 8자리(`YYYYMMDD`)로 변환한다. 비정상·허구 날짜(예: `20260230`)는 `null`을 반환한다.
 */
export function normalizeCanonicalBarDate(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  let iso: string;
  let compact: string;
  if (/^\d{8}$/.test(trimmed)) {
    compact = trimmed;
    iso = `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`;
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    iso = trimmed;
    compact = trimmed.replaceAll('-', '');
  } else {
    return null;
  }
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso) {
    return null;
  }
  return compact;
}

/**
 * 확정 일봉 시계열의 날짜를 canonical `YYYYMMDD`로 정규화·검증하고,
 * 기준일(`beforeDayCompact` 미만 또는 `throughDayCompact` 이하) 이후 미래 봉 배제,
 * 동일 날짜 완전 중복 제거, 동일 날짜 상이 OHLCV 충돌 시 Fail-Closed 전체 거부 후 시간순 정렬한다.
 */
export function sanitizeConfirmedBars(
  bars: readonly StoredBar[],
  options?: { beforeDayCompact?: string; throughDayCompact?: string },
): SanitizedConfirmedBarsResult {
  const beforeCutoff = options?.beforeDayCompact
    ? normalizeCanonicalBarDate(options.beforeDayCompact)
    : null;
  const throughCutoff = options?.throughDayCompact
    ? normalizeCanonicalBarDate(options.throughDayCompact)
    : null;

  const byDate = new Map<string, StoredBar>();
  for (const bar of bars) {
    const canonicalDate = normalizeCanonicalBarDate(bar.date);
    if (!canonicalDate) continue;
    if (beforeCutoff !== null && canonicalDate >= beforeCutoff) continue;
    if (throughCutoff !== null && canonicalDate > throughCutoff) continue;
    if (
      !Number.isFinite(bar.open) ||
      !Number.isFinite(bar.high) ||
      !Number.isFinite(bar.low) ||
      !Number.isFinite(bar.close) ||
      !Number.isFinite(bar.volume) ||
      bar.close <= 0 ||
      bar.high < bar.low ||
      bar.low <= 0 ||
      bar.volume < 0
    ) {
      continue;
    }
    const existing = byDate.get(canonicalDate);
    if (existing) {
      const sameOhlcv =
        existing.open === bar.open &&
        existing.high === bar.high &&
        existing.low === bar.low &&
        existing.close === bar.close &&
        existing.volume === bar.volume;
      if (!sameOhlcv) {
        return { ok: false, conflictDate: canonicalDate };
      }
      continue;
    }
    byDate.set(canonicalDate, bar.date === canonicalDate ? bar : { ...bar, date: canonicalDate });
  }
  const sorted = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  return { ok: true, bars: sorted };
}

/**
 * 서로 다른 저장원의 확정 일봉 시계열을 비교할 때,
 * 마지막 확정 거래일이 더 최신인 시계열을 우선 선택하며
 * 동일 최신일에서는 `captureWindow` 우선순위(`next_day_confirmed(3) > regular_post_close(2) > legacy/morning(1) > after_market_provisional(0)`)를 우선하고,
 * 우선순위까지 같을 때만 더 긴 시계열을 선택한다.
 */
export function shouldReplaceConfirmedSeries(
  existing: readonly StoredBar[] | undefined,
  candidate: readonly StoredBar[],
  options?: { existingPriority?: number; candidatePriority?: number },
): boolean {
  if (candidate.length === 0) return false;
  if (!existing || existing.length === 0) return true;
  const existingLastDate = existing.at(-1)!.date;
  const candidateLastDate = candidate.at(-1)!.date;
  if (candidateLastDate !== existingLastDate) {
    return candidateLastDate > existingLastDate;
  }
  const existingPriority = options?.existingPriority ?? 1;
  const candidatePriority = options?.candidatePriority ?? 1;
  if (candidatePriority !== existingPriority) {
    return candidatePriority > existingPriority;
  }
  return candidate.length > existing.length;
}

/** `daily_run` 레코드가 원시(`raw`) 검증 통과·완전 수집 상태인지 판정한다. */
export function isQualifiedRawDailyRun(run: DailyRun): boolean {
  return (
    run.adjustment === 'raw' &&
    run.quality.state === 'passed' &&
    run.coverageComplete &&
    run.status.complete
  );
}

/** 검증 통과 `daily_run` 목록을 최신 종료일(`to`) · 확정창 우선순위(`captureWindowPriority`) · 최신 시작시각(`startedAt`) 순으로 정렬한다. */
export function compareQualifiedDailyRuns(a: DailyRun, b: DailyRun, notice?: ExchangeNotice): number {
  const toCmp = b.to.localeCompare(a.to);
  if (toCmp !== 0) return toCmp;
  const priCmp =
    captureWindowPriority(resolveEffectiveDailyRunCaptureWindow(b, notice)) -
    captureWindowPriority(resolveEffectiveDailyRunCaptureWindow(a, notice));
  if (priCmp !== 0) return priCmp;
  return b.startedAt.localeCompare(a.startedAt);
}
