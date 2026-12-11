import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  chartSymbolResponseSchema,
  type AnalystChartTimeframe,
  type ChartSymbolResponse,
} from '../../../shared/analyst-chart/contract';
import { kisIntradaySchema } from '../../../shared/contracts';
import type { KisIntraday } from '../../../shared/model';
import type {
  PaperAutopilotCandidate,
  PaperAutopilotPolicy,
  PaperAutopilotPositionState,
  PaperAutopilotSignalBook,
} from '../../../shared/paper-autopilot';
import { z } from 'zod';
import type { DailyChartMeta } from './AnalystChartWorkbench';

const LazyAnalystChartWorkbench = lazy(() => import('./AnalystChartWorkbench'));

const INTRADAY_COOLDOWN_MS = 3_000;
const DAILY_BAR_LIMIT = 250;

export interface PaperAnalystChartSectionProps {
  selectedCode: string | null;
  signalBook: PaperAutopilotSignalBook | null;
  positions: readonly PaperAutopilotPositionState[];
  policy: PaperAutopilotPolicy;
}

const errorPayloadSchema = z.object({ error: z.string().min(1).max(500) });

/**
 * `/paper` 관제판(`PaperAutopilotCockpit`) 내부 상시 애널리스트 차트 섹션.
 * - `React.lazy`로 `lightweight-charts` 본체를 별도 동적 청크로 분리한다.
 * - 기본 `일봉` 모드에서는 로컬 `GET /api/chart/symbol`만 1회 호출하며 KIS API·추가 주기 폴링을 0건으로 유지한다.
 * - `장중 분봉` 탭은 명시적 클릭 시에만 single-flight(`AbortController` + 시퀀스 토큰 + 3초 쿨다운)로 호출하고 오류를 내부에 격리한다.
 */
export function PaperAnalystChartSection({
  selectedCode,
  signalBook,
  positions,
  policy,
}: PaperAnalystChartSectionProps) {
  const [timeframe, setTimeframe] = useState<AnalystChartTimeframe>('daily');
  const [dailyReloadNonce, setDailyReloadNonce] = useState(0);
  const [dailyResponse, setDailyResponse] = useState<ChartSymbolResponse | null>(null);
  const [dailyLoading, setDailyLoading] = useState(false);
  const [dailyError, setDailyError] = useState<string | null>(null);

  const [intradayData, setIntradayData] = useState<KisIntraday | null>(null);
  const [intradayLoading, setIntradayLoading] = useState(false);
  const [intradayError, setIntradayError] = useState<string | null>(null);
  const [intradayCooldownActive, setIntradayCooldownActive] = useState(false);

  const dailySeqRef = useRef(0);
  const dailyAbortRef = useRef<AbortController | null>(null);
  const intradaySeqRef = useRef(0);
  const intradayAbortRef = useRef<AbortController | null>(null);
  const intradayInFlightRef = useRef(false);
  const intradayLastFetchByCodeRef = useRef<Map<string, number>>(new Map());
  const cooldownTimerRef = useRef<number | null>(null);
  const currentCodeRef = useRef<string | null>(selectedCode);
  currentCodeRef.current = selectedCode;

  const candidate: PaperAutopilotCandidate | null = useMemo(
    () =>
      selectedCode
        ? (signalBook?.candidates.find(c => c.code === selectedCode) ?? null)
        : null,
    [signalBook, selectedCode],
  );

  const position: PaperAutopilotPositionState | null = useMemo(
    () =>
      selectedCode ? (positions.find(p => p.code === selectedCode) ?? null) : null,
    [positions, selectedCode],
  );

  const symbolName = useMemo(() => {
    if (!selectedCode) return '';
    if (dailyResponse && dailyResponse.code === selectedCode && dailyResponse.name !== selectedCode) {
      return dailyResponse.name;
    }
    return position?.name ?? candidate?.name ?? dailyResponse?.name ?? selectedCode;
  }, [selectedCode, dailyResponse, position?.name, candidate?.name]);

  const cancelIntradayWork = useCallback(() => {
    intradaySeqRef.current += 1;
    intradayInFlightRef.current = false;
    if (intradayAbortRef.current) {
      intradayAbortRef.current.abort();
      intradayAbortRef.current = null;
    }
    if (cooldownTimerRef.current !== null) {
      window.clearTimeout(cooldownTimerRef.current);
      cooldownTimerRef.current = null;
    }
    setIntradayLoading(false);
    setIntradayData(null);
    setIntradayError(null);
    setIntradayCooldownActive(false);
  }, []);

  // 종목 변경 시 즉시 일봉 탭 복귀 + 진행 중 분봉 요청 취소 + 로컬 확정 일봉 1회 조회
  useEffect(() => {
    setTimeframe('daily');
    cancelIntradayWork();

    if (dailyAbortRef.current) {
      dailyAbortRef.current.abort();
      dailyAbortRef.current = null;
    }

    if (!selectedCode) {
      dailySeqRef.current += 1;
      setDailyResponse(null);
      setDailyLoading(false);
      setDailyError(null);
      return;
    }

    const seq = ++dailySeqRef.current;
    const controller = new AbortController();
    dailyAbortRef.current = controller;
    setDailyLoading(true);
    setDailyError(null);

    void (async () => {
      try {
        const timeoutSignal = AbortSignal.timeout(10_000);
        const signal = AbortSignal.any([controller.signal, timeoutSignal]);
        const res = await fetch(
          `/api/chart/symbol?code=${encodeURIComponent(selectedCode)}&limit=${DAILY_BAR_LIMIT}`,
          { signal },
        );
        const raw: unknown = await res.json().catch(() => null);
        if (!res.ok) {
          const parsedErr = errorPayloadSchema.safeParse(raw);
          throw new Error(
            parsedErr.success
              ? parsedErr.data.error
              : '로컬 확정 일봉 데이터를 조회하지 못했습니다.',
          );
        }
        const parsed = chartSymbolResponseSchema.safeParse(raw);
        if (!parsed.success || parsed.data.code !== selectedCode) {
          throw new Error('차트 일봉 응답 형식이 올바르지 않습니다.');
        }
        if (
          controller.signal.aborted ||
          seq !== dailySeqRef.current ||
          currentCodeRef.current !== selectedCode
        ) {
          return;
        }
        setDailyResponse(parsed.data);
        setDailyError(null);
      } catch (err) {
        if (
          controller.signal.aborted ||
          seq !== dailySeqRef.current ||
          currentCodeRef.current !== selectedCode
        ) {
          return;
        }
        setDailyResponse(null);
        setDailyError(
          err instanceof Error && err.message
            ? err.message
            : '로컬 확정 일봉 데이터를 조회하지 못했습니다.',
        );
      } finally {
        if (
          !controller.signal.aborted &&
          seq === dailySeqRef.current &&
          currentCodeRef.current === selectedCode
        ) {
          setDailyLoading(false);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [selectedCode, dailyReloadNonce, cancelIntradayWork]);

  useEffect(() => {
    return () => {
      dailyAbortRef.current?.abort();
      intradayAbortRef.current?.abort();
      if (cooldownTimerRef.current !== null) {
        window.clearTimeout(cooldownTimerRef.current);
      }
    };
  }, []);

  const triggerIntradayFetch = useCallback(
    (forceRefresh = false) => {
      if (!selectedCode) return;
      if (intradayInFlightRef.current) return;
      if (!forceRefresh && intradayData && intradayData.code === selectedCode) {
        return;
      }
      const lastMono = intradayLastFetchByCodeRef.current.get(selectedCode) ?? -Infinity;
      const elapsed = performance.now() - lastMono;
      if (elapsed < INTRADAY_COOLDOWN_MS) {
        setIntradayCooldownActive(true);
        if (cooldownTimerRef.current !== null) {
          window.clearTimeout(cooldownTimerRef.current);
        }
        cooldownTimerRef.current = window.setTimeout(() => {
          cooldownTimerRef.current = null;
          setIntradayCooldownActive(false);
        }, Math.max(1, INTRADAY_COOLDOWN_MS - elapsed));
        return;
      }

      const targetCode = selectedCode;
      const seq = ++intradaySeqRef.current;
      const controller = new AbortController();
      intradayAbortRef.current = controller;
      intradayInFlightRef.current = true;
      intradayLastFetchByCodeRef.current.set(targetCode, performance.now());

      setIntradayLoading(true);
      setIntradayError(null);
      setIntradayCooldownActive(true);
      if (cooldownTimerRef.current !== null) {
        window.clearTimeout(cooldownTimerRef.current);
      }
      cooldownTimerRef.current = window.setTimeout(() => {
        cooldownTimerRef.current = null;
        setIntradayCooldownActive(false);
      }, INTRADAY_COOLDOWN_MS);

      void (async () => {
        try {
          const timeoutSignal = AbortSignal.timeout(15_000);
          const signal = AbortSignal.any([controller.signal, timeoutSignal]);
          const res = await fetch('/api/kis/intraday', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Workbench': 'local',
            },
            body: JSON.stringify({ code: targetCode }),
            signal,
          });
          const raw: unknown = await res.json().catch(() => null);
          if (!res.ok) {
            const parsedErr = errorPayloadSchema.safeParse(raw);
            throw new Error(
              parsedErr.success
                ? parsedErr.data.error
                : 'KIS 당일 체결 분봉을 조회하지 못했습니다. 잠시 후 다시 확인하세요.',
            );
          }
          const parsed = kisIntradaySchema.safeParse(raw);
          if (!parsed.success || parsed.data.code !== targetCode) {
            throw new Error('당일 분봉 응답 계약을 확인하지 못했습니다.');
          }
          if (
            controller.signal.aborted ||
            seq !== intradaySeqRef.current ||
            currentCodeRef.current !== targetCode
          ) {
            return;
          }
          setIntradayData(parsed.data);
          setIntradayError(null);
        } catch (err) {
          if (
            controller.signal.aborted ||
            seq !== intradaySeqRef.current ||
            currentCodeRef.current !== targetCode
          ) {
            return;
          }
          setIntradayData(null);
          setIntradayError(
            err instanceof Error && err.message
              ? err.message
              : 'KIS 당일 체결 분봉을 조회하지 못했습니다.',
          );
        } finally {
          if (seq === intradaySeqRef.current) {
            intradayInFlightRef.current = false;
            setIntradayLoading(false);
          }
        }
      })();
    },
    [selectedCode, intradayData],
  );

  const handleSelectTimeframe = useCallback(
    (next: AnalystChartTimeframe) => {
      setTimeframe(next);
      if (next === 'intraday') {
        triggerIntradayFetch(false);
      }
    },
    [triggerIntradayFetch],
  );

  const dailyMeta: DailyChartMeta | null = useMemo(() => {
    if (!dailyResponse || dailyResponse.code !== selectedCode) return null;
    return {
      source: dailyResponse.source,
      asOfDate: dailyResponse.asOfDate,
      barScope: dailyResponse.barScope,
      includesSessionDate: dailyResponse.includesSessionDate,
      signalBookAligned: dailyResponse.signalBookAligned,
      barCount: dailyResponse.barCount,
      truncated: dailyResponse.truncated,
      unadjustedSplitWarning: dailyResponse.unadjustedSplitWarning,
      reason: dailyResponse.reason,
    };
  }, [dailyResponse, selectedCode]);

  if (!selectedCode) {
    return (
      <section
        className="ac-section-card"
        aria-label="애널리스트 통합 차트"
        data-testid="paper-analyst-chart-section"
      >
        <div className="ac-section-empty" role="status">
          <strong>애널리스트 차트 대기 중</strong>
          <span>
            보유 포지션 또는 SignalBook 포착 후보가 생성되면 자동 선택되며, 표에서 종목을 클릭하면 차트·지표·체결 마커·손익비 진단이 즉시 표시됩니다.
          </span>
        </div>
      </section>
    );
  }

  return (
    <section
      className="ac-section-card"
      aria-label="애널리스트 통합 차트"
      data-testid="paper-analyst-chart-section"
    >
      <Suspense
        fallback={
          <div className="ac-loading-box" role="status">
            애널리스트 차트 모듈을 불러오는 중…
          </div>
        }
      >
        <LazyAnalystChartWorkbench
          selectedCode={selectedCode}
          symbolName={symbolName}
          timeframe={timeframe}
          onSelectTimeframe={handleSelectTimeframe}
          dailyResponse={dailyResponse}
          dailyMeta={dailyMeta}
          dailyLoading={dailyLoading}
          dailyError={dailyError}
          onRetryDaily={() => setDailyReloadNonce(n => n + 1)}
          intradayData={intradayData}
          intradayLoading={intradayLoading}
          intradayError={intradayError}
          intradayCooldownActive={intradayCooldownActive}
          onRetryIntraday={() => triggerIntradayFetch(true)}
          candidate={candidate}
          position={position}
          policy={policy}
        />
      </Suspense>
    </section>
  );
}
