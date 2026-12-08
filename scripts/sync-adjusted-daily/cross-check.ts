/**
 * 원주가·수정주가 일봉 읽기 전용 교차검증기 및 관측치 원자적 내보내기 (`scripts/sync-adjusted-daily/cross-check.ts`).
 * - 순환 유도 0건: KIS `adjusted / raw` 또는 `raw / adjusted` 비율 나눗셈으로 조정계수를 역산·저장·수정하지 않는다.
 * - `BigInt` 기약분수 누적 및 IEEE-754 변환은 `shared/quant/corporate-actions.ts` 단일 원천을 재사용한다.
 */
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { DailyPrice } from '../../shared/market-data.ts';
import {
  compareAsciiLex,
  gcdBigInt,
  normalizeToIsoDate,
  positiveBigIntFractionToNumber,
  type CorporateActionEventRecord,
  type CorporateActionMismatchCandidate,
} from '../../shared/quant/corporate-actions.ts';
import { assertCorporateActionSixDigitCodes } from './cli-args.ts';
import { resolveActiveCrossCheckEvents } from './events-schema.ts';
import {
  DEFAULT_CROSS_CHECK_TOLERANCE,
  EX_USAGE,
  MAX_CROSS_CHECK_TOLERANCE,
  SYNC_CROSS_CHECK_RULE_VERSION,
  SyncDailyCliError,
  type CrossCheckDailyBarsInput,
  type CrossCheckDailyBarsSeriesInput,
  type ExportedCrossCheckPayload,
  type SyncDailyCrossCheckFailureReason,
  type SyncDailyCrossCheckReport,
  type SyncDailySymbolCrossCheckSummary,
} from './types.ts';

function normalizeCrossCheckDate(raw: string, fieldName: string): string {
  try {
    return normalizeToIsoDate(raw, fieldName);
  } catch (err) {
    throw new SyncDailyCliError(
      'INVALID_CROSS_CHECK_INPUT',
      err instanceof Error ? err.message : `${fieldName} 필드가 유효한 달력일이 아닙니다.`,
      EX_USAGE,
    );
  }
}

/**
 * 동반 수집한 원주가(`rawBars`)·수정주가(`adjustedBars`) 일봉을 독립 공시 이벤트(`events`)와
 * 읽기 전용으로 교차검증하여 누락·불일치 이벤트 후보 리포트를 생성한다.
 * - 순환 유도 금지: `adjusted / raw` 또는 `raw / adjusted` 비율로 조정계수를 역산하거나
 *   `corporate_action_factors`를 자동 생성·수정하는 로직이 단 1줄도 존재하지 않는다.
 * - 현금배당(`cash_dividend`)은 가격 조정계수(`1n / 1n`)에서 분리한다.
 */
export function crossCheckDailyBars(input: CrossCheckDailyBarsInput): SyncDailyCrossCheckReport {
  const asOfIso = normalizeCrossCheckDate(input.asOf, 'asOf');
  const tolerance = input.tolerance ?? DEFAULT_CROSS_CHECK_TOLERANCE;
  if (!Number.isFinite(tolerance) || tolerance <= 0 || tolerance > MAX_CROSS_CHECK_TOLERANCE) {
    throw new SyncDailyCliError(
      'INVALID_CROSS_CHECK_TOLERANCE',
      `교차검증 허용 상대오차는 (0, ${MAX_CROSS_CHECK_TOLERANCE}] 범위의 양수여야 합니다(입력: ${String(tolerance)}).`,
      EX_USAGE,
    );
  }

  const events = input.events ?? [];
  const activeEvents = resolveActiveCrossCheckEvents(events, asOfIso);
  const activeByCode = new Map<string, CorporateActionEventRecord[]>();
  for (const ev of activeEvents) {
    const bucket = activeByCode.get(ev.code);
    if (bucket) {
      bucket.push(ev);
    } else {
      activeByCode.set(ev.code, [ev]);
    }
  }

  const sortedSeries = [...input.series].sort((a, b) =>
    compareAsciiLex(a.code.trim().toUpperCase(), b.code.trim().toUpperCase()),
  );
  const symbolSummaries: SyncDailySymbolCrossCheckSummary[] = [];
  const mismatchCandidates: CorporateActionMismatchCandidate[] = [];
  let totalCheckedDays = 0;
  let totalMismatchDays = 0;
  let totalUnmatchedDates = 0;

  for (const entry of sortedSeries) {
    const code = entry.code.trim().toUpperCase();
    assertCorporateActionSixDigitCodes([code], 'crossCheckDailyBars');
    const adjByDate = new Map<string, DailyPrice>();
    const rawByDate = new Map<string, DailyPrice>();

    for (const bar of entry.adjustedBars) {
      const dateIso = normalizeCrossCheckDate(bar.date, `${code}.adjustedBars.date`);
      if (adjByDate.has(dateIso)) {
        throw new SyncDailyCliError(
          'INVALID_CROSS_CHECK_INPUT',
          `종목(${code}) 수정주가 일봉에 중복 거래일('${dateIso}')이 존재합니다.`,
        );
      }
      if (!Number.isFinite(bar.close) || bar.close <= 0) {
        throw new SyncDailyCliError(
          'INVALID_CROSS_CHECK_INPUT',
          `종목(${code}) ${dateIso} 수정주가 종가가 양의 유한 실수가 아닙니다.`,
        );
      }
      adjByDate.set(dateIso, bar);
    }

    for (const bar of entry.rawBars) {
      const dateIso = normalizeCrossCheckDate(bar.date, `${code}.rawBars.date`);
      if (rawByDate.has(dateIso)) {
        throw new SyncDailyCliError(
          'INVALID_CROSS_CHECK_INPUT',
          `종목(${code}) 원주가 일봉에 중복 거래일('${dateIso}')이 존재합니다.`,
        );
      }
      if (!Number.isFinite(bar.close) || bar.close <= 0) {
        throw new SyncDailyCliError(
          'INVALID_CROSS_CHECK_INPUT',
          `종목(${code}) ${dateIso} 원주가 종가가 양의 유한 실수가 아닙니다.`,
        );
      }
      rawByDate.set(dateIso, bar);
    }

    const allDates = Array.from(new Set([...adjByDate.keys(), ...rawByDate.keys()])).sort(compareAsciiLex);
    const missingRawDates: string[] = [];
    const missingAdjustedDates: string[] = [];
    const codeEvents = activeByCode.get(code) ?? [];

    let checkedDays = 0;
    let matchedDays = 0;
    let mismatchDays = 0;
    let maxRelativeError = 0;
    let firstMismatchDate: string | null = null;
    let lastMismatchDate: string | null = null;

    for (const dateIso of allDates) {
      if (compareAsciiLex(dateIso, asOfIso) > 0) {
        throw new SyncDailyCliError(
          'INVALID_CROSS_CHECK_INPUT',
          `종목(${code}) 관측일(${dateIso})은 기준 시점 asOf(${asOfIso}) 이전이거나 같아야 합니다.`,
        );
      }
      const adjBar = adjByDate.get(dateIso);
      const rawBar = rawByDate.get(dateIso);
      if (!adjBar) {
        missingAdjustedDates.push(dateIso);
        continue;
      }
      if (!rawBar) {
        missingRawDates.push(dateIso);
        continue;
      }

      checkedDays += 1;
      let accNum = 1n;
      let accDen = 1n;
      const appliedEventIds: string[] = [];
      for (const ev of codeEvents) {
        if (compareAsciiLex(dateIso, ev.exDate) < 0 && compareAsciiLex(ev.exDate, asOfIso) <= 0) {
          if (ev.eventType === 'cash_dividend') {
            continue;
          }
          const nextNum = accNum * BigInt(ev.ratioNum);
          const nextDen = accDen * BigInt(ev.ratioDen);
          const g = gcdBigInt(nextNum, nextDen);
          accNum = nextNum / g;
          accDen = nextDen / g;
          appliedEventIds.push(ev.eventId);
        }
      }

      let derivedFactor: number;
      try {
        derivedFactor = positiveBigIntFractionToNumber(accNum, accDen);
      } catch (err) {
        throw new SyncDailyCliError(
          'INVALID_CROSS_CHECK_INPUT',
          err instanceof Error ? err.message : '유효하지 않은 조정계수 산출값입니다.',
          EX_USAGE,
        );
      }
      const expectedAdjustedClose = rawBar.close * derivedFactor;
      const relativeError =
        Math.abs(expectedAdjustedClose - adjBar.close) / Math.max(1, adjBar.close);

      if (relativeError > maxRelativeError) {
        maxRelativeError = relativeError;
      }

      if (relativeError <= tolerance) {
        matchedDays += 1;
      } else {
        mismatchDays += 1;
        if (firstMismatchDate === null) firstMismatchDate = dateIso;
        lastMismatchDate = dateIso;
        mismatchCandidates.push({
          code,
          date: dateIso,
          rawClose: rawBar.close,
          adjustedClose: adjBar.close,
          derivedFactor,
          expectedAdjustedClose,
          relativeError,
          appliedEventIds,
          candidateHint: 'MISSING_OR_MISMATCHED_CORPORATE_ACTION_EVENT',
        });
      }
    }

    const unmatchedDateCount = missingRawDates.length + missingAdjustedDates.length;
    totalCheckedDays += checkedDays;
    totalMismatchDays += mismatchDays;
    totalUnmatchedDates += unmatchedDateCount;

    symbolSummaries.push({
      code,
      checkedDays,
      matchedDays,
      mismatchDays,
      unmatchedDateCount,
      missingRawDates,
      missingAdjustedDates,
      maxRelativeError,
      firstMismatchDate,
      lastMismatchDate,
      passed: checkedDays > 0 && mismatchDays === 0 && unmatchedDateCount === 0,
    });
  }

  const passed =
    totalCheckedDays > 0 &&
    totalMismatchDays === 0 &&
    totalUnmatchedDates === 0 &&
    symbolSummaries.every((s) => s.passed);

  const hasAnyMismatchOrUnmatched = totalMismatchDays > 0 || totalUnmatchedDates > 0;
  const failureReason: SyncDailyCrossCheckFailureReason | null = passed
    ? null
    : hasAnyMismatchOrUnmatched
      ? 'PRICE_OR_DATE_MISMATCH'
      : 'EMPTY_SERIES';

  return {
    ruleVersion: SYNC_CROSS_CHECK_RULE_VERSION,
    asOf: asOfIso,
    tolerance,
    eventsSource: input.eventsFile ? 'events_file' : 'empty_baseline',
    eventsFile: input.eventsFile ?? null,
    eventsCount: events.length,
    passed,
    totalCheckedDays,
    totalMismatchDays,
    totalUnmatchedDates,
    skippedIncompleteSymbols: [],
    failureReason,
    symbolSummaries,
    mismatchCandidates,
  };
}

/** 동반 수집 결과에서 `scripts/import-corporate-actions.ts`의 `crossCheck` 블록과 호환되는 관측치 페이로드를 구성한다. */
export function buildExportedCrossCheckPayload(
  asOf: string,
  tolerance: number,
  series: readonly CrossCheckDailyBarsSeriesInput[],
): ExportedCrossCheckPayload {
  const asOfIso = normalizeCrossCheckDate(asOf, 'asOf');
  const sortedSeries = [...series].sort((a, b) =>
    compareAsciiLex(a.code.trim().toUpperCase(), b.code.trim().toUpperCase()),
  );
  const symbols: ExportedCrossCheckPayload['symbols'] = [];

  for (const entry of sortedSeries) {
    const code = entry.code.trim().toUpperCase();
    assertCorporateActionSixDigitCodes([code], 'buildExportedCrossCheckPayload');
    const adjByDate = new Map<string, DailyPrice>();
    for (const bar of entry.adjustedBars) {
      adjByDate.set(normalizeCrossCheckDate(bar.date, `${code}.adjustedBars.date`), bar);
    }
    const observations: Array<{ date: string; rawClose: number; adjustedClose: number }> = [];
    const sortedRaw = [...entry.rawBars].sort((a, b) => compareAsciiLex(a.date, b.date));
    for (const rawBar of sortedRaw) {
      const dateIso = normalizeCrossCheckDate(rawBar.date, `${code}.rawBars.date`);
      if (compareAsciiLex(dateIso, asOfIso) > 0) continue;
      const adjBar = adjByDate.get(dateIso);
      if (!adjBar) continue;
      observations.push({
        date: dateIso,
        rawClose: rawBar.close,
        adjustedClose: adjBar.close,
      });
    }
    symbols.push({ code, observations });
  }

  return {
    asOf: asOfIso,
    tolerance,
    symbols,
  };
}

/** 교차검증 관측치 페이로드를 TOCTOU `lstat` 재검증 + `0o600` 임시 파일 동기화 후 원자적으로 교체한다. */
export async function writeCrossCheckPayloadAtomic(
  outPath: string,
  payload: ExportedCrossCheckPayload,
): Promise<void> {
  const dir = path.dirname(outPath);
  await mkdir(dir, { recursive: true });
  try {
    const st = await lstat(outPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new SyncDailyCliError(
        'FORBIDDEN_FILE_TYPE',
        `--cross-check-out 대상이 심볼릭 링크이거나 일반 파일이 아닙니다: ${outPath}`,
        EX_USAGE,
      );
    }
  } catch (err) {
    if (err instanceof SyncDailyCliError) throw err;
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
    if (code !== 'ENOENT') throw err;
  }

  const tmpPath = path.join(dir, `.sync-daily-crosscheck-${process.pid}-${randomUUID()}.tmp`);
  try {
    const handle = await open(tmpPath, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmpPath, outPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}
