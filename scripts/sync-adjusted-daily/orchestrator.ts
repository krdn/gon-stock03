/**
 * 장기 수정주가·원주가 일봉 수집 오케스트레이터 핵심 실행 흐름 (`scripts/sync-adjusted-daily/orchestrator.ts`).
 * - 자정 가드 → 드라이런 → 2중 커널 락 획득 → 장후 동기화 충돌 확인 → `069500` 양방향 캘린더 선검증 →
 *   비기준 종목 순차 수집 → `--adjustment both` 읽기 전용 교차검증 → 데이터셋 재조회 순으로 실행한다.
 */
import {
  KRX_HISTORICAL_CALENDAR_SHA256,
  KRX_HISTORICAL_CALENDAR_VERSION,
  calendarSource,
  verifyHistoricalCalendar,
} from '../../shared/krx-calendar.ts';
import type { DailyPrice } from '../../shared/market-data.ts';
import type { CorporateActionEventRecord } from '../../shared/quant/corporate-actions.ts';
import {
  assertCorporateActionSixDigitCodes,
  assertSafeCrossCheckOutPath,
  assertSafeEventsFilePath,
  buildDeterministicUuid,
  checkMidnightSafety,
  getKstClockParts,
  parseAndNormalizeCodes,
  parseSyncAdjustment,
  validateLoopbackDailyBaseUrl,
} from './cli-args.ts';
import {
  buildExportedCrossCheckPayload,
  crossCheckDailyBars,
  writeCrossCheckPayloadAtomic,
} from './cross-check.ts';
import { loadIndependentCorporateActionEvents } from './events-schema.ts';
import {
  collectSingleSymbol,
  dailyApiRequest,
  isSyncConflictApiError,
  isSyncInventoryRunning,
  parseAndExtractObservedDataset,
  type DatasetsResponse,
  type SyncInventoryResponse,
} from './kis-client.ts';
import {
  acquireKernelFileLock,
  assertSafeLockPath,
  type AcquiredLockHandle,
} from './lock.ts';
import {
  ADJUSTED_SYNC_DRY_RUN_NOTE,
  ADJUSTED_SYNC_PROMOTION_NOTICE,
  AbortSyncLoopError,
  DEFAULT_CROSS_CHECK_TOLERANCE,
  DEFAULT_REFERENCE_CODE,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DailyApiClientError,
  EX_FAIL,
  EX_OK,
  EX_TEMPFAIL,
  EX_USAGE,
  MAX_CROSS_CHECK_TOLERANCE,
  MIN_PROMOTION_ASSET_COUNT,
  MIN_PROMOTION_TRADING_DAYS,
  SyncDailyCliError,
  type CrossCheckDailyBarsSeriesInput,
  type ObservedDatasetSnapshot,
  type ReferenceCalendarCheckResult,
  type SingleDailyAdjustment,
  type SymbolSyncResult,
  type SyncDailyCliOptions,
  type SyncDailyCrossCheckFailureReason,
  type SyncDailyCrossCheckReport,
  type SyncDailyIncompleteCollectionSymbol,
  type SyncDailyReport,
  type SyncDailyStatus,
} from './types.ts';

/**
 * 장기 수정주가 일봉 수집 오케스트레이터 핵심 실행 함수(CLI 및 통합 테스트 공용).
 */
export async function runSyncAdjustedDaily(opts: SyncDailyCliOptions): Promise<SyncDailyReport> {
  const baseUrl = validateLoopbackDailyBaseUrl(opts.baseUrl);
  const codes = parseAndNormalizeCodes(opts.codes.join(','));
  const adjustment = parseSyncAdjustment(opts.adjustment ?? 'adjusted');
  if (adjustment === 'both') {
    assertCorporateActionSixDigitCodes(codes, '--adjustment both');
  }
  const crossCheckTolerance = opts.crossCheckTolerance ?? DEFAULT_CROSS_CHECK_TOLERANCE;
  if (
    !Number.isFinite(crossCheckTolerance) ||
    crossCheckTolerance <= 0 ||
    crossCheckTolerance > MAX_CROSS_CHECK_TOLERANCE
  ) {
    throw new SyncDailyCliError(
      'INVALID_CROSS_CHECK_TOLERANCE',
      `--cross-check-tolerance는 (0, ${MAX_CROSS_CHECK_TOLERANCE}] 범위의 양수여야 합니다.`,
      EX_USAGE,
    );
  }
  const eventsFile =
    opts.eventsFile !== null && opts.eventsFile !== undefined
      ? assertSafeEventsFilePath(opts.eventsFile, opts.cwd)
      : null;
  const crossCheckOutTarget =
    opts.crossCheckOutPath !== null && opts.crossCheckOutPath !== undefined
      ? assertSafeCrossCheckOutPath(opts.crossCheckOutPath, opts.cwd)
      : null;
  if (adjustment !== 'both') {
    if (eventsFile !== null) {
      throw new SyncDailyCliError(
        'INVALID_EVENTS_FILE_MODE',
        '--events-file 옵션은 --adjustment both 모드에서만 사용할 수 있습니다.',
      );
    }
    if (crossCheckOutTarget !== null) {
      throw new SyncDailyCliError(
        'INVALID_CROSS_CHECK_OUT_MODE',
        '--cross-check-out 옵션은 --adjustment both 모드에서만 사용할 수 있습니다.',
      );
    }
  }

  const kisLockPath = assertSafeLockPath(opts.kisLockPath, opts.cwd, '--kis-lock-path', true);
  const autopilotLockPath = assertSafeLockPath(
    opts.autopilotLockPath,
    opts.cwd,
    '--autopilot-lock-path',
    false,
  );
  if (kisLockPath === autopilotLockPath) {
    throw new SyncDailyCliError(
      'SAME_LOCK_PATHS',
      '--kis-lock-path와 --autopilot-lock-path는 서로 다른 파일 경로여야 합니다.',
    );
  }

  // 독립 공시 이벤트 파일은 락 획득·네트워크 호출 전에 읽기 전용으로 사전 검증한다(Fail-Closed).
  const loadedEvents: CorporateActionEventRecord[] =
    eventsFile !== null ? await loadIndependentCorporateActionEvents(eventsFile) : [];

  const targetAdjustments: readonly SingleDailyAdjustment[] =
    adjustment === 'both' ? ['adjusted', 'raw'] : [adjustment];

  const nowFn = opts.now ?? (() => new Date());
  const runCaptureDate = getKstClockParts(nowFn()).ymd;
  const reqTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const notes: string[] = [];
  if (opts.allowShort && opts.expectedDates.length < MIN_PROMOTION_TRADING_DAYS) {
    notes.push(
      `--allow-short 활성화: 기대 거래일(${opts.expectedDates.length}일)이 승격 최소 기준(${MIN_PROMOTION_TRADING_DAYS}일) 미만입니다.`,
    );
  }
  if (adjustment === 'raw') {
    notes.push(
      '--adjustment raw: 원주가 일봉 동반 수집 전용 모드입니다(KIS adjusted/raw 순환 유도 미수행, 독립 공시 원장과 별도 교차검증 필요).',
    );
  } else if (adjustment === 'both') {
    notes.push(
      eventsFile !== null
        ? `--adjustment both: 수정주가·원주가 동반 수집 후 독립 공시 이벤트(${loadedEvents.length}건)와 읽기 전용 교차검증을 수행합니다(순환 유도 0건).`
        : '--adjustment both: 수정주가·원주가 동반 수집 후 기준선(factor=1) 읽기 전용 교차검증으로 누락 기업행위 후보를 탐지합니다(순환 유도 0건).',
    );
  }

  let syncRunning: boolean | null = null;
  let observedBefore: ObservedDatasetSnapshot | null = null;
  let observedAfter: ObservedDatasetSnapshot | null = null;
  let referenceCalendarCheck: ReferenceCalendarCheckResult | null = null;
  let referenceRawCalendarCheck: ReferenceCalendarCheckResult | null = null;
  let crossCheck: SyncDailyCrossCheckReport | null = null;
  let writtenCrossCheckOutPath: string | null = null;
  const symbols: SymbolSyncResult[] = [];
  const collectedBarsByCode = new Map<
    string,
    { adjusted?: DailyPrice[]; raw?: DailyPrice[] }
  >();

  const recordCollectedBars = (
    code: string,
    adj: SingleDailyAdjustment,
    bars: DailyPrice[],
  ): void => {
    if (adjustment !== 'both') return;
    const entry = collectedBarsByCode.get(code) ?? {};
    entry[adj] = bars;
    collectedBarsByCode.set(code, entry);
  };

  const buildReport = (patch: {
    status: SyncDailyStatus;
    detail: string;
    exitCode: number;
    promotionReady?: boolean;
    errorCode?: string | null;
    errorMessage?: string | null;
  }): SyncDailyReport => ({
    schemaVersion: 'sync-adjusted-daily-report/1',
    generatedAt: nowFn().toISOString(),
    baseUrl,
    adjustment,
    status: patch.status,
    promotionReady: patch.promotionReady ?? false,
    detail: patch.detail,
    promotionNotice: ADJUSTED_SYNC_PROMOTION_NOTICE,
    dryRun: opts.dryRun,
    from: opts.from,
    to: opts.to,
    captureDate: runCaptureDate,
    years: opts.years,
    calendarSource,
    calendarVersion: KRX_HISTORICAL_CALENDAR_VERSION,
    calendarSha256: KRX_HISTORICAL_CALENDAR_SHA256,
    expectedTradingDays: opts.expectedDates.length,
    referenceCode: DEFAULT_REFERENCE_CODE,
    codes: [...codes],
    syncRunning,
    referenceCalendarCheck,
    referenceRawCalendarCheck,
    symbols,
    crossCheck,
    crossCheckOutPath: writtenCrossCheckOutPath,
    observedBefore,
    observedAfter,
    notes,
    errorCode: patch.errorCode ?? null,
    errorMessage: patch.errorMessage ?? null,
    exitCode: patch.exitCode,
  });

  const callApi = <T>(method: 'GET' | 'POST', apiPath: string, body?: Record<string, unknown>) =>
    dailyApiRequest<T>(baseUrl, method, apiPath, { body, requestTimeoutMs: reqTimeoutMs });

  // 1) KST 자정 경계 가드(23:55 KST 이상이면 쓰기 없이 즉시 종료, --dry-run 제외)
  if (!opts.dryRun) {
    const initialMidnight = checkMidnightSafety(nowFn, runCaptureDate);
    if (!initialMidnight.ok) {
      return buildReport({
        status: initialMidnight.status,
        detail: initialMidnight.reason,
        exitCode: initialMidnight.exitCode,
      });
    }
  }

  // 2) --dry-run 경로: 순수 readOnly GET /api/research/datasets만 조회 (서버·클라이언트 쓰기 0건)
  if (opts.dryRun) {
    notes.push(ADJUSTED_SYNC_DRY_RUN_NOTE);
    try {
      const dsRes = await callApi<DatasetsResponse>('GET', '/api/research/datasets');
      observedBefore = parseAndExtractObservedDataset(dsRes.data);
      return buildReport({
        status: 'DRY_RUN_OK',
        detail: `드라이런 확인 완료: 대상 ${codes.length}종목 (adjustment=${adjustment}, ${opts.from}~${opts.to}, 기대 ${opts.expectedDates.length}거래일). ${ADJUSTED_SYNC_DRY_RUN_NOTE}`,
        exitCode: EX_OK,
      });
    } catch (err) {
      if (err instanceof DailyApiClientError && err.isConnectionError) {
        return buildReport({
          status: 'SKIPPED_SERVER_UNAVAILABLE',
          detail: `${err.message} (자동 기동 금지, 종료 코드 ${EX_TEMPFAIL})`,
          errorCode: err.code,
          errorMessage: err.message,
          exitCode: EX_TEMPFAIL,
        });
      }
      const errCode = err instanceof DailyApiClientError ? err.code : 'DRY_RUN_ERROR';
      const errMsg = err instanceof Error ? err.message : String(err);
      return buildReport({
        status: 'FAILED',
        detail: `드라이런 조회 실패(${errCode}): ${errMsg}`,
        errorCode: errCode,
        errorMessage: errMsg,
        exitCode: EX_FAIL,
      });
    }
  }

  // 3) 2중 커널 소켓 뮤텍스 락 고정 순서 획득 (kisLockPath -> autopilotLockPath)
  const lockNowMs = nowFn().getTime();
  const kisLockRes = await acquireKernelFileLock(kisLockPath, 'gon-stock03-kis-lock', lockNowMs);
  if (!kisLockRes.acquired) {
    return buildReport({
      status: 'SKIPPED_LOCK_HELD',
      detail: `KIS 직렬화 락 점유/외부 락 감지로 수집을 스킵합니다: ${kisLockRes.reason}`,
      errorCode: kisLockRes.code === 'FOREIGN_LOCK_FILE' ? 'FOREIGN_LOCK_FILE' : null,
      errorMessage: kisLockRes.code === 'FOREIGN_LOCK_FILE' ? kisLockRes.reason : null,
      exitCode: EX_OK,
    });
  }
  const kisLock = kisLockRes.handle;

  let autopilotLock: AcquiredLockHandle | null = null;
  try {
    const autopilotLockRes = await acquireKernelFileLock(
      autopilotLockPath,
      'gon-stock03-research-autopilot',
      lockNowMs,
    );
    if (!autopilotLockRes.acquired) {
      return buildReport({
        status: 'SKIPPED_LOCK_HELD',
        detail: `연구 자동화 상호 배제 락 점유/외부 락 감지로 수집을 스킵합니다: ${autopilotLockRes.reason}`,
        errorCode: autopilotLockRes.code === 'FOREIGN_LOCK_FILE' ? 'FOREIGN_LOCK_FILE' : null,
        errorMessage: autopilotLockRes.code === 'FOREIGN_LOCK_FILE' ? autopilotLockRes.reason : null,
        exitCode: EX_OK,
      });
    }
    autopilotLock = autopilotLockRes.handle;

    // 4) 장후 동기화 충돌 확인 및 수집 전 데이터셋 요약 조회
    const syncRes = await callApi<SyncInventoryResponse>('GET', '/api/data/sync');
    syncRunning = isSyncInventoryRunning(syncRes.data);
    if (syncRunning) {
      return buildReport({
        status: 'SKIPPED_SYNC_RUNNING',
        detail: `장후 시세 동기화가 실행 중이므로 충돌 방지를 위해 쓰기 없이 종료합니다(종료 코드 ${EX_TEMPFAIL}).`,
        exitCode: EX_TEMPFAIL,
      });
    }

    const dsBeforeRes = await callApi<DatasetsResponse>('GET', '/api/research/datasets');
    observedBefore = parseAndExtractObservedDataset(dsBeforeRes.data);

    // 5) 1단계: 기준 종목(069500) 수집 및 양방향 과거 캘린더 선검증 (Fail-Closed)
    const refCode = codes[0]!;
    for (const adj of targetAdjustments) {
      const refRunId = buildDeterministicUuid(
        'sync-adjusted-daily',
        refCode,
        opts.from,
        opts.to,
        adj,
        runCaptureDate,
      );
      const refOutcome = await collectSingleSymbol(callApi, {
        code: refCode,
        adjustment: adj,
        runId: refRunId,
        from: opts.from,
        to: opts.to,
        expectedDates: opts.expectedDates,
        stepDelayMs: opts.stepDelayMs,
        maxStepsPerSymbol: opts.maxStepsPerSymbol,
        nowFn,
        runCaptureDate,
      });

      if (refOutcome.error || !refOutcome.run || !refOutcome.run.coverageComplete) {
        const refQuality = refOutcome.run?.quality?.state ?? 'failed';
        symbols.push({
          code: refCode,
          adjustment: adj,
          runId: refRunId,
          isReference: true,
          status: 'failed',
          qualityState: refQuality,
          coverageComplete: Boolean(refOutcome.run?.coverageComplete),
          barsCount: refOutcome.bars.length,
          pages: refOutcome.pages,
          error: refOutcome.error ?? '기준 종목 수집이 완료되지 않았습니다.',
        });
        return buildReport({
          status: 'FAILED_REFERENCE_COLLECTION',
          detail: `기준 종목(${refCode}, adjustment=${adj}) 수집 실패로 나머지 종목을 호출하지 않고 중단합니다: ${refOutcome.error ?? '미완료'}`,
          errorCode: 'REFERENCE_COLLECTION_FAILED',
          errorMessage: refOutcome.error ?? '기준 종목 수집이 완료되지 않았습니다.',
          exitCode: EX_FAIL,
        });
      }

      const verification = verifyHistoricalCalendar(opts.from, opts.to, refOutcome.bars);
      const refQualityState = refOutcome.run.quality?.state ?? 'unverified';
      const checkResult: ReferenceCalendarCheckResult = {
        code: refCode,
        adjustment: adj,
        runId: refRunId,
        verified: verification.verified,
        qualityState: refQualityState,
        expectedCount: verification.dates.length,
        barsCount: refOutcome.bars.length,
        mismatch: verification.mismatch,
        source: verification.source,
      };
      if (adjustment === 'both' && adj === 'raw') {
        referenceRawCalendarCheck = checkResult;
      } else {
        referenceCalendarCheck = checkResult;
      }

      const refCalendarOk =
        verification.verified && verification.mismatch.length === 0 && refQualityState === 'passed';
      if (!refCalendarOk) {
        const mismatchPreview = verification.mismatch.slice(0, 10).join(', ');
        const reason =
          `기준 종목(${refCode}, adjustment=${adj}) 캘린더 양방향 검증 실패 ` +
          `(quality=${refQualityState}, mismatch=${verification.mismatch.length}건` +
          `${mismatchPreview ? `: ${mismatchPreview}` : ''})`;
        symbols.push({
          code: refCode,
          adjustment: adj,
          runId: refRunId,
          isReference: true,
          status: 'failed',
          qualityState: refQualityState,
          coverageComplete: true,
          barsCount: refOutcome.bars.length,
          pages: refOutcome.pages,
          error: reason,
        });
        return buildReport({
          status: 'FAILED_REFERENCE_CALENDAR_MISMATCH',
          detail: `${reason} — Fail-Closed 정책에 따라 나머지 종목을 일절 수집하지 않고 즉시 중단합니다.`,
          errorCode: 'REFERENCE_CALENDAR_MISMATCH',
          errorMessage: reason,
          exitCode: EX_FAIL,
        });
      }

      symbols.push({
        code: refCode,
        adjustment: adj,
        runId: refRunId,
        isReference: true,
        status: 'passed',
        qualityState: refQualityState,
        coverageComplete: true,
        barsCount: refOutcome.bars.length,
        pages: refOutcome.pages,
        error: null,
      });
      recordCollectedBars(refCode, adj, refOutcome.bars);
    }

    // 6) 2단계: 나머지 종목 순차 수집
    for (const code of codes.slice(1)) {
      for (const adj of targetAdjustments) {
        const midnightCheck = checkMidnightSafety(nowFn, runCaptureDate);
        if (!midnightCheck.ok) {
          throw new AbortSyncLoopError(
            midnightCheck.status,
            midnightCheck.reason,
            midnightCheck.exitCode,
          );
        }

        const runId = buildDeterministicUuid(
          'sync-adjusted-daily',
          code,
          opts.from,
          opts.to,
          adj,
          runCaptureDate,
        );
        try {
          const outcome = await collectSingleSymbol(callApi, {
            code,
            adjustment: adj,
            runId,
            from: opts.from,
            to: opts.to,
            expectedDates: opts.expectedDates,
            stepDelayMs: opts.stepDelayMs,
            maxStepsPerSymbol: opts.maxStepsPerSymbol,
            nowFn,
            runCaptureDate,
          });
          const qState = outcome.run?.quality?.state ?? 'failed';
          const passed =
            outcome.error === null &&
            Boolean(outcome.run?.coverageComplete) &&
            qState === 'passed';
          symbols.push({
            code,
            adjustment: adj,
            runId,
            isReference: false,
            status: passed ? 'passed' : 'failed',
            qualityState: qState,
            coverageComplete: Boolean(outcome.run?.coverageComplete),
            barsCount: outcome.bars.length,
            pages: outcome.pages,
            error:
              outcome.error ??
              (passed ? null : `수집 품질 상태가 passed가 아닙니다(현재: ${qState}).`),
          });
          if (passed) {
            recordCollectedBars(code, adj, outcome.bars);
          }
        } catch (err) {
          // 자정 롤오버/근접 중단, 409 장후 동기화 충돌, 연결 단절은 즉시 전체 루프를 중단한다.
          if (
            err instanceof AbortSyncLoopError ||
            isSyncConflictApiError(err) ||
            (err instanceof DailyApiClientError && err.isConnectionError)
          ) {
            throw err;
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          symbols.push({
            code,
            adjustment: adj,
            runId,
            isReference: false,
            status: 'failed',
            qualityState: 'failed',
            coverageComplete: false,
            barsCount: 0,
            pages: 0,
            error: errMsg,
          });
        }
      }
    }

    const expectedSymbolRuns = codes.length * targetAdjustments.length;
    const allSymbolsPassed =
      symbols.length === expectedSymbolRuns &&
      symbols.every((s) => s.status === 'passed' && s.qualityState === 'passed');

    // 7) --adjustment both 전용 읽기 전용 교차검증(순환 유도 0건 · 원장 자동 수정 금지)
    if (adjustment === 'both') {
      const completeSeriesInput: CrossCheckDailyBarsSeriesInput[] = [];
      const skippedIncompleteSymbols: SyncDailyIncompleteCollectionSymbol[] = [];
      for (const code of codes) {
        const pair = collectedBarsByCode.get(code);
        const adjBars = pair?.adjusted;
        const rawBars = pair?.raw;
        const missingAdjustments: SingleDailyAdjustment[] = [];
        if (!adjBars) missingAdjustments.push('adjusted');
        if (!rawBars) missingAdjustments.push('raw');
        if (missingAdjustments.length > 0 || !adjBars || !rawBars) {
          skippedIncompleteSymbols.push({ code, missingAdjustments });
        } else {
          completeSeriesInput.push({
            code,
            adjustedBars: adjBars,
            rawBars,
          });
        }
      }
      const baseCrossCheck = crossCheckDailyBars({
        asOf: opts.to,
        tolerance: crossCheckTolerance,
        events: loadedEvents,
        eventsFile,
        series: completeSeriesInput,
      });
      const hasCollectionIncomplete = skippedIncompleteSymbols.length > 0;
      const hasDataMismatch = completeSeriesInput.length > 0 && !baseCrossCheck.passed;
      const failureReason: SyncDailyCrossCheckFailureReason | null =
        hasCollectionIncomplete && hasDataMismatch
          ? 'BOTH'
          : hasCollectionIncomplete
            ? 'COLLECTION_INCOMPLETE'
            : hasDataMismatch
              ? (baseCrossCheck.failureReason ?? 'PRICE_OR_DATE_MISMATCH')
              : completeSeriesInput.length === 0
                ? 'EMPTY_SERIES'
                : null;
      crossCheck = {
        ...baseCrossCheck,
        passed: baseCrossCheck.passed && !hasCollectionIncomplete,
        skippedIncompleteSymbols,
        failureReason,
      };
      if (crossCheckOutTarget !== null) {
        if (allSymbolsPassed) {
          const exported = buildExportedCrossCheckPayload(opts.to, crossCheckTolerance, completeSeriesInput);
          await writeCrossCheckPayloadAtomic(crossCheckOutTarget, exported);
          writtenCrossCheckOutPath = crossCheckOutTarget;
        } else {
          notes.push('일부 종목 수집 실패로 불완전한 --cross-check-out 파일을 기록하지 않았습니다.');
        }
      }
      if (hasCollectionIncomplete) {
        const skippedDesc = skippedIncompleteSymbols
          .map((item) => `${item.code}(${item.missingAdjustments.join('+')})`)
          .join(', ');
        notes.push(
          `부분 수집 실패로 교차검증 대상에서 제외된 종목 ${skippedIncompleteSymbols.length}건(${skippedDesc}): ` +
            '정상 데이터 간 공시 불일치가 아닌 일봉 수집 실패이므로 해당 종목을 재수집한 뒤 교차검증을 재실행하세요.',
        );
      }
      if (hasDataMismatch) {
        notes.push(
          `교차검증 불일치 후보 ${crossCheck.totalMismatchDays}건(미대응 거래일 ${crossCheck.totalUnmatchedDates}건) 탐지: ` +
            '원장을 자동 수정하지 않았습니다. DART/KRX KIND 공시 원문을 대조해 scripts/import-corporate-actions.ts로 독립 원장을 큐레이션하세요.',
        );
      }
    }

    // 8) 수집 완료 후 observed-daily-local 데이터셋 재조회 및 완료 판정
    const dsAfterRes = await callApi<DatasetsResponse>('GET', '/api/research/datasets');
    observedAfter = parseAndExtractObservedDataset(dsAfterRes.data);

    const isStandardPromotionScope =
      !opts.allowShort && codes.length >= MIN_PROMOTION_ASSET_COUNT;
    const passedCount = symbols.filter((s) => s.status === 'passed').length;

    if (adjustment === 'raw') {
      const observedRawOrAdjustedReady =
        observedAfter !== null &&
        (observedAfter.datasetKind === 'observed_daily_raw' ||
          observedAfter.datasetKind === 'observed_daily_adjusted');
      if (allSymbolsPassed && observedAfter !== null && observedRawOrAdjustedReady) {
        if (isStandardPromotionScope) {
          return buildReport({
            status: 'COMPLETED',
            promotionReady: false,
            detail:
              `장기 원주가 일봉 수집 완료: ${passedCount}/${expectedSymbolRuns}건 passed, ` +
              `observed-daily-local=${observedAfter.datasetKind} (${observedAfter.tradingDays}거래일 × ${observedAfter.assetCount}종목, promotionReady=false).`,
            exitCode: EX_OK,
          });
        }
        return buildReport({
          status: 'COMPLETED_PARTIAL_SCOPE',
          promotionReady: false,
          detail:
            `부분/단기 범위 원주가 일봉 수집 완료: ${passedCount}/${expectedSymbolRuns}건 passed, ` +
            `observed-daily-local=${observedAfter.datasetKind} (${observedAfter.tradingDays}거래일 × ${observedAfter.assetCount}종목, promotionReady=false).`,
          exitCode: EX_OK,
        });
      }
      return buildReport({
        status: 'PARTIAL',
        promotionReady: false,
        detail:
          `원주가 일봉 수집 일부 실패: ${passedCount}/${expectedSymbolRuns}건 passed, ` +
          `observed-daily-local=${observedAfter ? `${observedAfter.datasetKind}(${observedAfter.tradingDays}일/${observedAfter.assetCount}종목)` : '없음'}.`,
        exitCode: EX_FAIL,
      });
    }

    if (adjustment === 'both' && allSymbolsPassed && eventsFile !== null && crossCheck !== null && !crossCheck.passed) {
      const reason =
        `수정주가·원주가 교차검증 불일치: 검사 ${crossCheck.totalCheckedDays}일 중 ` +
        `불일치 후보 ${crossCheck.totalMismatchDays}건, 미대응 거래일 ${crossCheck.totalUnmatchedDates}건 (허용 상대오차 ${crossCheck.tolerance}).`;
      return buildReport({
        status: 'CROSS_CHECK_MISMATCH',
        promotionReady: false,
        detail: `${reason} DART/KRX KIND 공시를 대조하여 누락 이벤트를 보완하세요.`,
        errorCode: 'CROSS_CHECK_MISMATCH',
        errorMessage: reason,
        exitCode: EX_FAIL,
      });
    }

    const scopeLabel = adjustment === 'both' ? '수정주가·원주가 동반' : '수정주가';
    const crossCheckStateLabel =
      crossCheck === null
        ? null
        : crossCheck.passed
          ? 'passed'
          : crossCheck.failureReason === 'COLLECTION_INCOMPLETE'
            ? 'incomplete'
            : crossCheck.failureReason === 'EMPTY_SERIES'
              ? 'empty'
              : 'mismatch';
    const crossCheckSuffix =
      crossCheck !== null
        ? `, crossCheck=${crossCheckStateLabel}(checked=${crossCheck.totalCheckedDays}, mismatch=${crossCheck.totalMismatchDays}${crossCheck.skippedIncompleteSymbols.length > 0 ? `, skipped=${crossCheck.skippedIncompleteSymbols.length}` : ''})`
        : '';

    if (isStandardPromotionScope) {
      const observedPromotionReady =
        observedAfter !== null &&
        observedAfter.datasetKind === 'observed_daily_adjusted' &&
        observedAfter.tradingDays >= MIN_PROMOTION_TRADING_DAYS &&
        observedAfter.assetCount >= MIN_PROMOTION_ASSET_COUNT &&
        observedAfter.promotable === true;

      if (allSymbolsPassed && observedAfter !== null && observedPromotionReady) {
        const finalPromotionReady = adjustment === 'both' ? Boolean(crossCheck?.passed) : true;
        return buildReport({
          status: 'COMPLETED',
          promotionReady: finalPromotionReady,
          detail:
            `장기 ${scopeLabel} 수집 완료: ${passedCount}/${expectedSymbolRuns}건 passed, ` +
            `observed-daily-local=${observedAfter.datasetKind} (${observedAfter.tradingDays}거래일 × ${observedAfter.assetCount}종목, promotable=true${crossCheckSuffix}).`,
          exitCode: EX_OK,
        });
      }

      return buildReport({
        status: 'PARTIAL',
        promotionReady: false,
        detail:
          `장기 ${scopeLabel} 부분 완료/승격 준비 기준 미충족: ${passedCount}/${expectedSymbolRuns}건 passed, ` +
          `observed-daily-local=${observedAfter ? `${observedAfter.datasetKind}(${observedAfter.tradingDays}일/${observedAfter.assetCount}종목/promotable=${String(observedAfter.promotable)})` : '없음'}${crossCheckSuffix}.`,
        exitCode: EX_FAIL,
      });
    }

    const observedAdjustedReady =
      observedAfter !== null && observedAfter.datasetKind === 'observed_daily_adjusted';
    if (allSymbolsPassed && observedAfter !== null && observedAdjustedReady) {
      return buildReport({
        status: 'COMPLETED_PARTIAL_SCOPE',
        promotionReady: false,
        detail:
          `부분/단기 범위 ${scopeLabel} 수집 완료: ${passedCount}/${expectedSymbolRuns}건 passed, ` +
          `observed-daily-local=${observedAfter.datasetKind} (${observedAfter.tradingDays}거래일 × ${observedAfter.assetCount}종목, promotionReady=false${crossCheckSuffix}).`,
        exitCode: EX_OK,
      });
    }

    return buildReport({
      status: 'PARTIAL',
      promotionReady: false,
      detail:
        `부분/단기 범위 ${scopeLabel} 수집 일부 실패: ${passedCount}/${expectedSymbolRuns}건 passed, ` +
        `observed-daily-local=${observedAfter ? `${observedAfter.datasetKind}(${observedAfter.tradingDays}일/${observedAfter.assetCount}종목)` : '없음'}${crossCheckSuffix}.`,
      exitCode: EX_FAIL,
    });
  } catch (err) {
    if (err instanceof AbortSyncLoopError) {
      return buildReport({
        status: err.status,
        detail: err.message,
        errorCode: err.status,
        errorMessage: err.message,
        exitCode: err.exitCode,
      });
    }
    if (isSyncConflictApiError(err)) {
      syncRunning = true;
      return buildReport({
        status: 'SKIPPED_SYNC_RUNNING',
        detail: `수집 도중 장후 시세 동기화 충돌(${err.code})이 감지되어 나머지 종목 호출 없이 즉시 중단합니다(종료 코드 ${EX_TEMPFAIL}): ${err.message}`,
        errorCode: err.code,
        errorMessage: err.message,
        exitCode: EX_TEMPFAIL,
      });
    }
    if (err instanceof DailyApiClientError && err.isConnectionError) {
      return buildReport({
        status: 'SKIPPED_SERVER_UNAVAILABLE',
        detail: `${err.message} (자동 기동 금지, 종료 코드 ${EX_TEMPFAIL})`,
        errorCode: err.code,
        errorMessage: err.message,
        exitCode: EX_TEMPFAIL,
      });
    }
    const errCode =
      err instanceof DailyApiClientError
        ? err.code
        : err instanceof SyncDailyCliError
          ? err.code
          : 'SYNC_DAILY_RUNTIME_ERROR';
    const errMsg = err instanceof Error ? err.message : String(err);
    const exitCode = err instanceof SyncDailyCliError ? err.exitCode : EX_FAIL;
    return buildReport({
      status: 'FAILED',
      detail: `장기 수정주가 수집 실행 오류(${errCode}): ${errMsg}`,
      errorCode: errCode,
      errorMessage: errMsg,
      exitCode,
    });
  } finally {
    if (autopilotLock) {
      await autopilotLock.release();
    }
    await kisLock.release();
  }
}
