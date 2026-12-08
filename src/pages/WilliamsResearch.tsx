import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MutableRefObject,
} from 'react';
import { Link } from 'react-router-dom';
import { Play, RefreshCw, Square } from 'lucide-react';
import { dailyDetailSchema, dailyRunsSchema } from '../../shared/data-inventory';
import {
  masterDataSchema,
  type DailyRun,
  type MasterInstrument,
  type StoredBar,
} from '../../shared/market-data';
import { useServerNow, useWorkbench } from '../context';
import {
  DEFAULT_WILLIAMS_CONFIG,
  SENSITIVITY_MAX_TREND_MA,
  WILLIAMS_COST_PRESETS,
  buildCollectionWindow,
  computePostEvalCalendarDays,
  computeRequiredWarmupCalendarDays,
  formatYmdIso,
  normalizeYmd,
  resolveMaxCollectableYmd,
  runWilliamsResearch,
  selectBestStoredRun,
  type WilliamsCostPreset,
  type WilliamsResearchConfig,
  type WilliamsResearchReport,
  type WilliamsStrategyId,
  type WilliamsStrategyResult,
  type WilliamsTickMode,
} from './williams-research-engine';
import './WilliamsResearch.css';

const DEFAULT_SYMBOL_CODE = '069500';
const DEFAULT_EVAL_FROM_ISO = '2026-01-01';
const DEFAULT_EVAL_TO_ISO = '2026-11-30';
/** 서버 최대 3,660일(회당 90일 = 41스텝) 전체를 여유 있게 포괄하는 분할 수집 상한. */
const MAX_COLLECTION_STEPS = 45;
const START_REQUEST_TIMEOUT_MS = 15_000;
const STEP_REQUEST_TIMEOUT_MS = 25_000;

const FALLBACK_INSTRUMENT_NAMES: Readonly<
  Record<string, { name: string; kind: 'etf' | 'stock'; exchange: string }>
> = {
  '069500': { name: 'KODEX 200', kind: 'etf', exchange: 'KOSPI' },
  '229200': { name: 'KODEX 코스닥150', kind: 'etf', exchange: 'KOSPI' },
  '122630': { name: 'KODEX 레버리지', kind: 'etf', exchange: 'KOSPI' },
  '005930': { name: '삼성전자', kind: 'stock', exchange: 'KOSPI' },
};

const STRATEGY_COLORS: Readonly<
  Record<WilliamsStrategyId, { stroke: string; dashed?: boolean; width: number }>
> = {
  buy_and_hold: { stroke: '#526571', dashed: true, width: 2 },
  williams_raw: { stroke: '#c05621', width: 2.1 },
  williams_filtered: { stroke: '#087d72', width: 2.6 },
  williams_fullstack: { stroke: '#2f62ad', width: 2.2 },
};

/** 종목 마스터 맵과 내장 주요 종목 폴백에서 표시용 종목 메타데이터를 해석한다. */
function resolveInstrumentMeta(
  masterMap: ReadonlyMap<string, MasterInstrument>,
  symbolCode: string,
): { name: string; kindLabel: string; exchange: string } {
  const norm = symbolCode.trim().toUpperCase();
  const hit = masterMap.get(norm);
  if (hit) {
    return {
      name: hit.name,
      kindLabel: hit.kind === 'etf' ? 'ETF' : '주식',
      exchange: hit.exchange,
    };
  }
  const fallback = FALLBACK_INSTRUMENT_NAMES[norm];
  if (fallback) {
    return {
      name: fallback.name,
      kindLabel: fallback.kind === 'etf' ? 'ETF' : '주식',
      exchange: fallback.exchange,
    };
  }
  return { name: '종목명 미확인', kindLabel: '국내 상장', exchange: 'KRX' };
}

/** 부호 포함 수익률 문자열 (`+12.34%` / `-1.23%` / `0.00%`, `-0.00%` 방지). */
function fmtPct(value: number, digits = 2): string {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  const clean = Object.is(rounded, -0) || Math.abs(rounded) === 0 ? 0 : rounded;
  return `${clean > 0 ? '+' : ''}${clean.toFixed(digits)}%`;
}

/** 수익률·손익의 양수/음수/중립(0) CSS 클래스를 반환한다. */
function toneClass(value: number): 'wr-pos' | 'wr-neg' | 'wr-neutral' {
  if (value > 1e-9) return 'wr-pos';
  if (value < -1e-9) return 'wr-neg';
  return 'wr-neutral';
}

/** 낙폭(MDD) 포맷터 (`0`일 때 `-0.00%` 대신 `0.00%` 표기). */
function fmtMdd(drawdownPct: number): string {
  const rounded = Math.round(Math.max(0, drawdownPct) * 100) / 100;
  return rounded === 0 ? '0.00%' : `-${rounded.toFixed(2)}%`;
}

/** 원화 정수 포맷 (`10,234,500원`). */
function fmtWon(value: number): string {
  const rounded = Math.round(value);
  const clean = Object.is(rounded, -0) ? 0 : rounded;
  return `${clean.toLocaleString('ko-KR')}원`;
}

/** 소수 1자리 체결 단가 천 단위 포맷 (`60,805.4원`). */
function fmtExecPrice(value: number): string {
  return `${value.toLocaleString('ko-KR', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })}원`;
}

/** 부호 포함 원화 손익 포맷 (`+234,500원` / `-12,000원` / `0원`). */
function fmtSignedWon(value: number): string {
  const rounded = Math.round(value);
  const clean = Object.is(rounded, -0) ? 0 : rounded;
  return `${clean > 0 ? '+' : ''}${clean.toLocaleString('ko-KR')}원`;
}

/** 손익비·수익팩터 등 비율 표시 (`null`은 손실 거래 0건 무한대). */
function fmtRatio(value: number | null): string {
  if (value === null) return '∞ (손실 0건)';
  return value.toFixed(2);
}

/** 일봉 런의 품질 상태 드롭다운 요약 문구를 반환한다. */
function formatRunQualityTag(run: DailyRun): string {
  switch (run.quality.state) {
    case 'passed':
      return '달력검증 통과';
    case 'failed':
      return '⚠ 달력검증 실패';
    case 'pending':
      return '검증 대기';
    default:
      return '달력 미대조';
  }
}

/**
 * 1초 주기 `ClockContext` 구독을 말단에 격리하여 페이지 전체의 1Hz 불필요 리렌더를 차단한다.
 */
function ServerClockRefSync({ targetRef }: { targetRef: MutableRefObject<number> }) {
  const serverNow = useServerNow();
  targetRef.current = serverNow;
  return null;
}

/** 4개 전략의 누적 자산곡선 및 하단 낙폭(%) 비교 인라인 SVG 차트. */
const WilliamsEquitySvgChart = memo(function WilliamsEquitySvgChart({
  report,
}: {
  report: WilliamsResearchReport;
}) {
  const { chartDates, strategyList, config } = report;
  const width = 860;
  const height = 390;
  const padLeft = 68;
  const padRight = 22;
  const eqTop = 18;
  const eqBottom = 228;
  const ddTop = 258;
  const ddBottom = 360;
  const plotW = width - padLeft - padRight;
  const eqH = eqBottom - eqTop;
  const ddH = ddBottom - ddTop;

  const aligned = useMemo(() => {
    return strategyList.map(strat => {
      const byDate = new Map(strat.equityCurve.map(pt => [pt.date, pt]));
      let lastEq = config.capital;
      let lastDd = 0;
      const points = chartDates.map(d => {
        const hit = byDate.get(d);
        if (hit) {
          lastEq = hit.equity;
          lastDd = hit.drawdownPct;
        }
        return { date: d, equity: lastEq, drawdownPct: lastDd };
      });
      return { strat, points };
    });
  }, [chartDates, strategyList, config.capital]);

  const allEquities = aligned.flatMap(s => s.points.map(p => p.equity));
  allEquities.push(config.capital);
  const minEq = Math.min(...allEquities);
  const maxEq = Math.max(...allEquities);
  const eqSpan = Math.max(1, maxEq - minEq);

  const maxDd = Math.max(1, ...aligned.flatMap(s => s.points.map(p => p.drawdownPct)));

  const xOf = (idx: number) =>
    chartDates.length <= 1 ? padLeft + plotW / 2 : padLeft + (idx / (chartDates.length - 1)) * plotW;
  const yOfEq = (eq: number) => eqBottom - ((eq - minEq) / eqSpan) * eqH;
  const yOfDd = (dd: number) => ddTop + (Math.min(maxDd, Math.max(0, dd)) / maxDd) * ddH;

  const baselineY = yOfEq(config.capital);
  const eqTicks = [maxEq, (maxEq + minEq) / 2, minEq];
  const ddTicks = [0, maxDd / 2, maxDd];

  const firstLabel = chartDates.length > 0 ? formatYmdIso(chartDates[0]) : '';
  const midLabel =
    chartDates.length > 2 ? formatYmdIso(chartDates[Math.floor(chartDates.length / 2)]) : '';
  const lastLabel = chartDates.length > 0 ? formatYmdIso(chartDates[chartDates.length - 1]) : '';
  const singlePoint = chartDates.length === 1;

  return (
    <div>
      <div className="wr-chart-legend" aria-label="차트 전략 범례">
        {strategyList.map(strat => {
          const style = STRATEGY_COLORS[strat.id];
          return (
            <span key={strat.id} className="wr-legend-item">
              <span
                className={style.dashed ? 'wr-legend-swatch dashed' : 'wr-legend-swatch'}
                style={style.dashed ? undefined : { background: style.stroke }}
                aria-hidden="true"
              />
              <span>
                {strat.shortLabel}: <strong>{fmtPct(strat.returnPct)}</strong> (MDD{' '}
                {fmtMdd(strat.maxDrawdownPct)})
              </span>
            </span>
          );
        })}
      </div>
      <div className="wr-svg-wrap">
        <svg
          className="wr-svg"
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={`4자 전략 누적 자산곡선 및 낙폭 비교 차트 (${firstLabel} ~ ${lastLabel})`}
        >
          <title>
            {firstLabel} ~ {lastLabel} 4자 전략 일별 누적 자산 및 낙폭(Drawdown) 비교
          </title>

          {eqTicks.map((val, idx) => {
            const y = yOfEq(val);
            return (
              <g key={`eq-grid-${idx}`}>
                <line
                  x1={padLeft}
                  x2={width - padRight}
                  y1={y}
                  y2={y}
                  stroke="#e6edf1"
                  strokeDasharray="3 4"
                />
                <text x={padLeft - 8} y={y + 4} textAnchor="end" fontSize="10" fill="#5b6e79">
                  {(val / 10_000).toFixed(0)}만
                </text>
              </g>
            );
          })}

          <line
            x1={padLeft}
            x2={width - padRight}
            y1={baselineY}
            y2={baselineY}
            stroke="#94a5af"
            strokeWidth="1"
            strokeDasharray="5 4"
          />

          {aligned.map(({ strat, points }) => {
            const style = STRATEGY_COLORS[strat.id];
            if (singlePoint && points.length === 1) {
              return (
                <circle
                  key={`eq-pt-${strat.id}`}
                  cx={xOf(0)}
                  cy={yOfEq(points[0].equity)}
                  r={4}
                  fill={style.stroke}
                />
              );
            }
            const poly = points
              .map((pt, i) => `${xOf(i).toFixed(1)},${yOfEq(pt.equity).toFixed(1)}`)
              .join(' ');
            return (
              <polyline
                key={`eq-${strat.id}`}
                points={poly}
                fill="none"
                stroke={style.stroke}
                strokeWidth={style.width}
                strokeDasharray={style.dashed ? '6 4' : undefined}
              />
            );
          })}

          <text x={padLeft} y={ddTop - 10} fontSize="10" fontWeight="600" fill="#4e626e">
            고점 대비 낙폭 (Drawdown %)
          </text>

          {ddTicks.map((ddVal, idx) => {
            const y = yOfDd(ddVal);
            return (
              <g key={`dd-grid-${idx}`}>
                <line
                  x1={padLeft}
                  x2={width - padRight}
                  y1={y}
                  y2={y}
                  stroke="#e6edf1"
                  strokeDasharray={idx === 0 ? undefined : '3 4'}
                />
                <text x={padLeft - 8} y={y + 4} textAnchor="end" fontSize="10" fill="#5b6e79">
                  {ddVal === 0 ? '0%' : `-${ddVal.toFixed(1)}%`}
                </text>
              </g>
            );
          })}

          {aligned.map(({ strat, points }) => {
            const style = STRATEGY_COLORS[strat.id];
            if (singlePoint && points.length === 1) {
              return (
                <circle
                  key={`dd-pt-${strat.id}`}
                  cx={xOf(0)}
                  cy={yOfDd(points[0].drawdownPct)}
                  r={3.5}
                  fill={style.stroke}
                />
              );
            }
            const poly = points
              .map((pt, i) => `${xOf(i).toFixed(1)},${yOfDd(pt.drawdownPct).toFixed(1)}`)
              .join(' ');
            return (
              <polyline
                key={`dd-${strat.id}`}
                points={poly}
                fill="none"
                stroke={style.stroke}
                strokeWidth={Math.max(1.6, style.width - 0.4)}
                strokeDasharray={style.dashed ? '6 4' : undefined}
              />
            );
          })}

          <text x={padLeft} y={height - 8} textAnchor="start" fontSize="10" fill="#5b6e79">
            {firstLabel}
          </text>
          {midLabel && (
            <text
              x={padLeft + plotW / 2}
              y={height - 8}
              textAnchor="middle"
              fontSize="10"
              fill="#5b6e79"
            >
              {midLabel}
            </text>
          )}
          {!singlePoint && (
            <text x={width - padRight} y={height - 8} textAnchor="end" fontSize="10" fill="#5b6e79">
              {lastLabel}
            </text>
          )}
        </svg>
      </div>
    </div>
  );
});

/** `/backtest/williams` 윌리엄스 변동성 돌파 전용 리서치 페이지. */
export function WilliamsResearch() {
  const { status, available } = useWorkbench();
  const serverNowRef = useRef<number>(Number.NaN);

  // 대상 종목 및 기간 (명시적 상수 — 브라우저 시계 호출 0건)
  const [code, setCode] = useState(DEFAULT_SYMBOL_CODE);
  const [evalFromIso, setEvalFromIso] = useState(DEFAULT_EVAL_FROM_ISO);
  const [evalToIso, setEvalToIso] = useState(DEFAULT_EVAL_TO_ISO);

  // 마찰비용 및 전략 세부 파라미터
  const [capital, setCapital] = useState(DEFAULT_WILLIAMS_CONFIG.capital);
  const [feeBps, setFeeBps] = useState(DEFAULT_WILLIAMS_CONFIG.feeBps);
  const [slippageBps, setSlippageBps] = useState(DEFAULT_WILLIAMS_CONFIG.slippageBps);
  const [taxBps, setTaxBps] = useState(DEFAULT_WILLIAMS_CONFIG.taxBps);
  const [tickMode, setTickMode] = useState<WilliamsTickMode>(DEFAULT_WILLIAMS_CONFIG.tickMode);
  const [useAdaptiveNoise, setUseAdaptiveNoise] = useState(DEFAULT_WILLIAMS_CONFIG.useAdaptiveNoise);
  const [fixedK, setFixedK] = useState(DEFAULT_WILLIAMS_CONFIG.fixedK);
  const [trendSmaInput, setTrendSmaInput] = useState<number>(
    DEFAULT_WILLIAMS_CONFIG.trendMaPeriod ?? 20,
  );
  const [noiseLookback, setNoiseLookback] = useState(DEFAULT_WILLIAMS_CONFIG.noiseLookback);
  const [holdDays, setHoldDays] = useState(DEFAULT_WILLIAMS_CONFIG.holdDays);
  const [targetAnnualVolPct, setTargetAnnualVolPct] = useState(
    DEFAULT_WILLIAMS_CONFIG.targetAnnualVolPct,
  );

  // 저장 일봉·마스터 목록 및 선택된 일봉 상세 상태
  const [runs, setRuns] = useState<DailyRun[]>([]);
  const [masterMap, setMasterMap] = useState<Map<string, MasterInstrument>>(() => new Map());
  const [inventoryLoading, setInventoryLoading] = useState(true);
  const [inventoryError, setInventoryError] = useState('');

  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [manualRunPinnedCode, setManualRunPinnedCode] = useState<string | null>(null);
  const [userClearedForCode, setUserClearedForCode] = useState<string | null>(null);
  const [loadedDetail, setLoadedDetail] = useState<{ run: DailyRun; bars: StoredBar[] } | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');

  // 원클릭 KIS 일봉 수집 진행 상태
  const [collecting, setCollecting] = useState(false);
  const [collectStatusText, setCollectStatusText] = useState('');
  const [collectError, setCollectError] = useState('');
  const collectAbortRef = useRef<AbortController | null>(null);
  const inventoryAbortRef = useRef<AbortController | null>(null);
  const inventorySeqRef = useRef(0);
  const detailSeqRef = useRef(0);

  // 섹션 7: 전수 체결 로그 활성 탭
  const [activeLogTab, setActiveLogTab] = useState<
    'williams_raw' | 'williams_filtered' | 'williams_fullstack'
  >('williams_filtered');

  const normalizedCode = code.trim().toUpperCase();
  const isValidCode = /^[0-9A-Z]{6}$/.test(normalizedCode);

  const resolvedInputInstrument = useMemo(
    () => resolveInstrumentMeta(masterMap, normalizedCode),
    [masterMap, normalizedCode],
  );

  const desiredWarmupBars = useMemo(
    () =>
      Math.max(
        SENSITIVITY_MAX_TREND_MA,
        trendSmaInput > 0 ? Math.trunc(trendSmaInput) : 0,
        Math.trunc(noiseLookback) || 20,
        21,
      ),
    [trendSmaInput, noiseLookback],
  );

  /** 저장 일봉 목록과 종목 마스터를 시퀀스·취소 가드 하에서 병렬 조회한다. */
  const loadInventory = useCallback(async (externalSignal?: AbortSignal): Promise<DailyRun[] | null> => {
    inventoryAbortRef.current?.abort();
    const internalController = new AbortController();
    inventoryAbortRef.current = internalController;
    const seq = ++inventorySeqRef.current;

    setInventoryLoading(true);
    setInventoryError('');
    try {
      const timeout = AbortSignal.timeout(10_000);
      const signals = externalSignal
        ? [internalController.signal, externalSignal, timeout]
        : [internalController.signal, timeout];
      const merged = AbortSignal.any(signals);

      const [dailyRes, masterRes] = await Promise.allSettled([
        fetch('/api/data/daily', { signal: merged }),
        fetch('/api/data/master', { signal: merged }),
      ]);

      if (seq !== inventorySeqRef.current || internalController.signal.aborted || externalSignal?.aborted) {
        return null;
      }

      if (masterRes.status === 'fulfilled' && masterRes.value.ok) {
        const rawMaster = await masterRes.value.json().catch(() => null);
        const parsedMaster = rawMaster ? masterDataSchema.safeParse(rawMaster) : null;
        if (parsedMaster?.success) {
          setMasterMap(new Map(parsedMaster.data.instruments.map(item => [item.code, item])));
        }
      }

      if (dailyRes.status !== 'fulfilled' || !dailyRes.value.ok) {
        throw new Error('저장된 일봉 수집 목록을 조회하지 못했습니다.');
      }
      const parsedDaily = dailyRunsSchema.parse(await dailyRes.value.json());
      if (seq !== inventorySeqRef.current || internalController.signal.aborted || externalSignal?.aborted) {
        return null;
      }
      setRuns(parsedDaily.runs);
      return parsedDaily.runs;
    } catch (err) {
      if (seq !== inventorySeqRef.current || internalController.signal.aborted || externalSignal?.aborted) {
        return null;
      }
      setInventoryError(
        err instanceof Error ? err.message : '저장된 일봉 목록 조회 중 오류가 발생했습니다.',
      );
      return null;
    } finally {
      if (
        seq === inventorySeqRef.current &&
        !internalController.signal.aborted &&
        !externalSignal?.aborted
      ) {
        setInventoryLoading(false);
      }
    }
  }, []);

  /** 특정 수집 런(`runId`)의 전체 OHLCV 일봉을 불러온다. 실패 시 이전 상세를 즉시 비워 오귀속을 차단한다. */
  const loadRunDetail = useCallback(
    async (
      runId: string,
      signal?: AbortSignal,
    ): Promise<{ run: DailyRun; bars: StoredBar[] } | null> => {
      if (!runId) {
        detailSeqRef.current += 1;
        setLoadedDetail(null);
        setDetailError('');
        setDetailLoading(false);
        return null;
      }
      const seq = ++detailSeqRef.current;
      setDetailLoading(true);
      setDetailError('');
      try {
        const timeout = AbortSignal.timeout(10_000);
        const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const res = await fetch(`/api/data/daily/${encodeURIComponent(runId)}`, { signal: merged });
        if (!res.ok) {
          throw new Error('선택한 수집 기록의 일봉 데이터를 불러오지 못했습니다.');
        }
        const detail = dailyDetailSchema.parse(await res.json());
        if (seq !== detailSeqRef.current || signal?.aborted) return null;
        setLoadedDetail(detail);
        return detail;
      } catch (err) {
        if (seq !== detailSeqRef.current || signal?.aborted) return null;
        setLoadedDetail(null);
        setDetailError(
          err instanceof Error ? err.message : '일봉 상세 조회 중 오류가 발생했습니다.',
        );
        return null;
      } finally {
        if (seq === detailSeqRef.current && !signal?.aborted) {
          setDetailLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadInventory(controller.signal);
    return () => {
      controller.abort();
      inventoryAbortRef.current?.abort();
      collectAbortRef.current?.abort();
    };
  }, [loadInventory]);

  // 현재 종목·평가 구간·요구 워밍업에 대한 후보 런 및 자동 최적 런 계산
  const selectionInfo = useMemo(
    () =>
      selectBestStoredRun(runs, normalizedCode, evalFromIso, evalToIso, {
        requiredWarmupBars: desiredWarmupBars,
      }),
    [runs, normalizedCode, evalFromIso, evalToIso, desiredWarmupBars],
  );

  // 종목이나 목록이 갱신되었을 때 수동 고정·명시적 선택 해제가 아니면 최적 수정주가 런을 자동 선택
  useEffect(() => {
    if (!isValidCode) {
      if (selectedRunId !== '') setSelectedRunId('');
      if (loadedDetail !== null) setLoadedDetail(null);
      return;
    }
    // 사용자가 현재 종목에서 드롭다운을 명시적으로 빈 옵션("")으로 해제한 경우 보존
    if (userClearedForCode === normalizedCode) {
      return;
    }
    if (manualRunPinnedCode === normalizedCode && selectedRunId) {
      const stillExists = runs.some(
        r => r.id === selectedRunId && r.code.toUpperCase() === normalizedCode,
      );
      if (stillExists) return;
    }
    if (selectionInfo.autoSelectedRun) {
      if (selectedRunId !== selectionInfo.autoSelectedRun.id) {
        setSelectedRunId(selectionInfo.autoSelectedRun.id);
      }
    } else if (manualRunPinnedCode !== normalizedCode) {
      if (selectedRunId !== '') setSelectedRunId('');
      if (loadedDetail !== null) setLoadedDetail(null);
    }
  }, [
    isValidCode,
    normalizedCode,
    runs,
    selectionInfo.autoSelectedRun,
    userClearedForCode,
    manualRunPinnedCode,
    selectedRunId,
    loadedDetail,
  ]);

  // 선택된 runId가 바뀌면 단일 소유자로서 상세 일봉을 정확히 1회 조회
  useEffect(() => {
    if (!selectedRunId) {
      setLoadedDetail(null);
      return;
    }
    const controller = new AbortController();
    void loadRunDetail(selectedRunId, controller.signal);
    return () => controller.abort();
  }, [selectedRunId, loadRunDetail]);

  /**
   * 현재 선택된 `selectedRunId` 및 입력 종목(`normalizedCode`)과 100% 일치하는 상세만 활성화하여
   * 종목 전환 중이거나 조회 실패·선택 해제 시 이전 종목 데이터가 타 종목명으로 오표시되는 현상을 원천 차단한다.
   */
  const activeDetail = useMemo(
    () =>
      isValidCode &&
      selectedRunId !== '' &&
      loadedDetail !== null &&
      loadedDetail.run.id === selectedRunId &&
      loadedDetail.run.code.toUpperCase() === normalizedCode
        ? loadedDetail
        : null,
    [isValidCode, selectedRunId, loadedDetail, normalizedCode],
  );

  const activeReportInstrument = useMemo(
    () =>
      activeDetail
        ? resolveInstrumentMeta(masterMap, activeDetail.run.code)
        : resolvedInputInstrument,
    [activeDetail, masterMap, resolvedInputInstrument],
  );

  /** 원클릭 KIS 수정주가 일봉 수집 및 완료 즉시 단일 상세 로드. */
  async function handleOneClickCollect() {
    if (collecting) return;
    if (!isValidCode) {
      setCollectError('종목코드는 6자리 영문 대문자·숫자(예: 069500)로 입력하세요.');
      return;
    }
    const normFrom = normalizeYmd(evalFromIso);
    const normTo = normalizeYmd(evalToIso);
    if (!normFrom || !normTo || normFrom > normTo) {
      setCollectError('평가 시작일과 종료일을 올바르게 입력하세요 (시작일 <= 종료일).');
      return;
    }

    const liveServerNow = serverNowRef.current;
    const observedMs = available ? Date.parse(status.observedAt ?? '') : Number.NaN;
    const effectiveServerMs =
      typeof liveServerNow === 'number' && Number.isFinite(liveServerNow) && liveServerNow > 0
        ? liveServerNow
        : Number.isFinite(observedMs) && observedMs > 0
          ? observedMs
          : null;

    let collectWindow: { from: string; to: string };
    try {
      const maxYmd = resolveMaxCollectableYmd(effectiveServerMs, runs);
      const warmupCalDays = computeRequiredWarmupCalendarDays(desiredWarmupBars);
      const postEvalCalDays = computePostEvalCalendarDays(holdDays);
      collectWindow = buildCollectionWindow(
        normFrom,
        normTo,
        maxYmd,
        warmupCalDays,
        postEvalCalDays,
      );
    } catch (err) {
      setCollectError(err instanceof Error ? err.message : '수집 기간을 계산할 수 없습니다.');
      return;
    }

    const controller = new AbortController();
    collectAbortRef.current = controller;
    setCollecting(true);
    setCollectError('');
    setCollectStatusText(
      `${normalizedCode} (${resolvedInputInstrument.name}) 수정주가 일봉 수집 세션을 생성합니다 (${formatYmdIso(collectWindow.from)} ~ ${formatYmdIso(collectWindow.to)})...`,
    );

    try {
      const runId = crypto.randomUUID();
      const startRes = await fetch('/api/data/daily', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
        body: JSON.stringify({
          id: runId,
          code: normalizedCode,
          from: collectWindow.from,
          to: collectWindow.to,
          adjustment: 'adjusted',
        }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(START_REQUEST_TIMEOUT_MS)]),
      });

      const startJson = (await startRes.json().catch(() => null)) as
        | { run?: unknown; error?: string }
        | null;
      if (!startRes.ok || !startJson?.run) {
        throw new Error(
          startJson?.error ??
            `일봉 수집 시작 요청이 거부되었습니다 (HTTP ${startRes.status}). 로컬 서버 상태와 KIS 모의 연결을 확인하세요.`,
        );
      }

      let currentRun = dailyRunsSchema.shape.runs.element.parse(startJson.run);
      let steps = 0;

      while (
        !currentRun.coverageComplete &&
        currentRun.nextDate !== null &&
        steps < MAX_COLLECTION_STEPS
      ) {
        steps += 1;
        setCollectStatusText(
          `KIS 수정주가 일봉 수집 진행 중 (${steps}/${MAX_COLLECTION_STEPS}단계 · ${formatYmdIso(currentRun.nextDate)} ~ ${formatYmdIso(collectWindow.to)})...`,
        );
        const stepRes = await fetch('/api/data/daily/step', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
          body: JSON.stringify({ id: currentRun.id }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(STEP_REQUEST_TIMEOUT_MS)]),
        });
        const stepJson = (await stepRes.json().catch(() => null)) as
          | { run?: unknown; error?: string }
          | null;
        if (!stepRes.ok || !stepJson?.run) {
          throw new Error(
            stepJson?.error ??
              `일봉 구간 수집 중 서버 오류가 발생했습니다 (HTTP ${stepRes.status}).`,
          );
        }
        currentRun = dailyRunsSchema.shape.runs.element.parse(stepJson.run);
        if (currentRun.status.error) {
          throw new Error(currentRun.status.error);
        }
      }

      if (!currentRun.coverageComplete) {
        throw new Error(
          `최대 ${MAX_COLLECTION_STEPS}회 분할 조회 상한 내에 전체 구간 수집이 완료되지 않았습니다. 기간을 좁히거나 데이터 상태 화면에서 재개하세요.`,
        );
      }

      setCollectStatusText('일봉 수집 완료 · 저장 목록 갱신 및 4자 리서치를 계산합니다...');
      const refreshedRuns = await loadInventory(controller.signal);
      if (controller.signal.aborted || refreshedRuns === null) {
        if (controller.signal.aborted) {
          setCollectStatusText('사용자가 KIS 일봉 수집을 중단했습니다.');
        }
        return;
      }
      setUserClearedForCode(null);
      setManualRunPinnedCode(normalizedCode);
      setSelectedRunId(currentRun.id);
      setCollectStatusText('');
    } catch (err) {
      if (controller.signal.aborted) {
        setCollectStatusText('사용자가 KIS 일봉 수집을 중단했습니다.');
      } else {
        setCollectStatusText('');
        setCollectError(
          err instanceof Error
            ? err.message
            : 'KIS 일봉 수집 중 알 수 없는 오류가 발생했습니다. KIS 모의 인증 및 서버 연결을 확인하세요.',
        );
      }
    } finally {
      if (collectAbortRef.current === controller) {
        collectAbortRef.current = null;
      }
      setCollecting(false);
    }
  }

  function applyCostPreset(preset: WilliamsCostPreset) {
    setFeeBps(preset.feeBps);
    setSlippageBps(preset.slippageBps);
    setTaxBps(preset.taxBps);
    setTickMode(preset.tickMode);
  }

  const activePresetId = useMemo(() => {
    const matched = WILLIAMS_COST_PRESETS.find(
      p =>
        p.feeBps === feeBps &&
        p.slippageBps === slippageBps &&
        p.taxBps === taxBps &&
        p.tickMode === tickMode,
    );
    return matched?.id ?? null;
  }, [feeBps, slippageBps, taxBps, tickMode]);

  const researchConfig = useMemo<WilliamsResearchConfig>(
    () => ({
      evalFrom: evalFromIso,
      evalTo: evalToIso,
      capital,
      feeBps,
      slippageBps,
      taxBps,
      tickMode,
      useAdaptiveNoise,
      fixedK,
      noiseLookback,
      trendMaPeriod: trendSmaInput <= 0 ? null : trendSmaInput,
      holdDays,
      volLookback: 20,
      targetAnnualVolPct,
      maxAllocationPct: 100,
      allowSameDayReentry: false,
    }),
    [
      evalFromIso,
      evalToIso,
      capital,
      feeBps,
      slippageBps,
      taxBps,
      tickMode,
      useAdaptiveNoise,
      fixedK,
      noiseLookback,
      trendSmaInput,
      holdDays,
      targetAnnualVolPct,
    ],
  );

  // 일치 검증된 activeDetail이 있을 때만 서버 재호출 없이 즉시 리서치 결과 재계산
  const computed = useMemo<{
    report: WilliamsResearchReport | null;
    error: string | null;
  }>(() => {
    if (!activeDetail) return { report: null, error: null };
    try {
      return {
        report: runWilliamsResearch(activeDetail.bars, researchConfig),
        error: null,
      };
    } catch (err) {
      return {
        report: null,
        error: err instanceof Error ? err.message : '리서치 파라미터 검증 오류가 발생했습니다.',
      };
    }
  }, [activeDetail, researchConfig]);

  const logTabOrder = ['williams_raw', 'williams_filtered', 'williams_fullstack'] as const;
  function handleLogTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, idx: number) {
    let nextIdx = idx;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % logTabOrder.length;
    else if (event.key === 'ArrowLeft')
      nextIdx = (idx - 1 + logTabOrder.length) % logTabOrder.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = logTabOrder.length - 1;
    else return;
    event.preventDefault();
    const nextTab = logTabOrder[nextIdx];
    setActiveLogTab(nextTab);
    document.getElementById(`wr-tab-${nextTab}`)?.focus();
  }

  const report = computed.report;
  const activeLogStrategy: WilliamsStrategyResult | null = report
    ? activeLogTab === 'williams_raw'
      ? report.strategies.williamsRaw
      : activeLogTab === 'williams_filtered'
        ? report.strategies.williamsFiltered
        : report.strategies.williamsFullstack
    : null;

  return (
    <div className="wr-page" aria-busy={collecting || detailLoading}>
      <ServerClockRefSync targetRef={serverNowRef} />

      {/* 섹션 1 — 리서치 대상 & 마찰비용·파라미터 제어판 */}
      <section className="wr-panel" aria-labelledby="wr-sec-controls">
        <div className="wr-panel-head">
          <div>
            <span className="wr-eyebrow">SECTION 01 · RESEARCH CONTROLS &amp; FRICTION MODEL</span>
            <h2 id="wr-sec-controls">리서치 대상 &amp; 마찰비용·파라미터 제어판</h2>
            <p>
              저장된 KIS 수정주가 일봉을 자동 연결하거나 원클릭으로 수집합니다. 비용·파라미터 변경 시 서버 재호출 없이 즉시 재계산됩니다.
            </p>
          </div>
          <span className="wr-symbol-badge">
            <strong>{normalizedCode || '------'}</strong>
            <span>·</span>
            <span>{resolvedInputInstrument.name}</span>
            <span>
              ({resolvedInputInstrument.kindLabel} · {resolvedInputInstrument.exchange})
            </span>
          </span>
        </div>

        <div className="wr-target-grid">
          <div className="wr-field">
            <label htmlFor="wr-code">종목코드 (6자리)</label>
            <input
              id="wr-code"
              type="text"
              maxLength={6}
              value={code}
              disabled={collecting}
              onChange={e => {
                setCode(e.target.value.toUpperCase());
                setManualRunPinnedCode(null);
                setUserClearedForCode(null);
                setDetailError('');
              }}
            />
          </div>

          <div className="wr-field">
            <label htmlFor="wr-eval-from">평가 시작일</label>
            <input
              id="wr-eval-from"
              type="date"
              value={evalFromIso}
              disabled={collecting}
              onChange={e => setEvalFromIso(e.target.value)}
            />
          </div>

          <div className="wr-field">
            <label htmlFor="wr-eval-to">평가 종료일</label>
            <input
              id="wr-eval-to"
              type="date"
              value={evalToIso}
              disabled={collecting}
              onChange={e => setEvalToIso(e.target.value)}
            />
          </div>

          <div className="wr-field">
            <label htmlFor="wr-run-select">저장된 수집 데이터 선택</label>
            <select
              id="wr-run-select"
              value={selectedRunId}
              disabled={collecting || inventoryLoading}
              onChange={e => {
                const nextId = e.target.value;
                if (!nextId) {
                  detailSeqRef.current += 1;
                  setDetailLoading(false);
                  setDetailError('');
                  setUserClearedForCode(normalizedCode);
                  setManualRunPinnedCode(normalizedCode);
                  setSelectedRunId('');
                  setLoadedDetail(null);
                  return;
                }
                setUserClearedForCode(null);
                setManualRunPinnedCode(normalizedCode);
                setSelectedRunId(nextId);
              }}
            >
              <option value="">
                {inventoryLoading
                  ? '저장 일봉 목록 확인 중...'
                  : selectionInfo.candidateRuns.length === 0
                    ? `${normalizedCode || '선택 종목'} 저장 일봉 없음 (원클릭 수집 실행)`
                    : '분석할 저장 일봉 수집 기록을 선택하세요'}
              </option>
              {selectionInfo.candidateRuns.map(run => (
                <option key={run.id} value={run.id}>
                  {run.code} · {run.adjustment === 'adjusted' ? '수정주가' : '원주가(참고)'} ·{' '}
                  {formatYmdIso(run.from)} ~ {formatYmdIso(run.to)}{' '}
                  {run.coverageComplete ? '(수집완료' : '(부분수집'} · {formatRunQualityTag(run)})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="wr-action-bar">
          <button
            type="button"
            className="button primary"
            disabled={collecting || !available}
            onClick={() => void handleOneClickCollect()}
          >
            <Play size={15} aria-hidden="true" />
            KIS 수정주가 일봉 원클릭 수집 및 리서치 실행
          </button>

          {collecting && (
            <button
              type="button"
              className="button danger"
              onClick={() => collectAbortRef.current?.abort()}
            >
              <Square size={14} aria-hidden="true" />
              수집 중단
            </button>
          )}

          <button
            type="button"
            className="button secondary"
            disabled={collecting || inventoryLoading}
            onClick={() => void loadInventory()}
          >
            <RefreshCw size={14} aria-hidden="true" />
            저장 목록 새로고침
          </button>

          <Link className="text-link" to="/data#inventory-daily">
            데이터 상태에서 품질 상세 보기 ↗
          </Link>
        </div>

        {(collecting || collectStatusText) && (
          <div className="wr-progress-box" role="status" aria-live="polite">
            <span>{collectStatusText || 'KIS 일봉 수집 진행 중...'}</span>
          </div>
        )}

        {(collectError || inventoryError || detailError) && (
          <div className="wr-alert-box" role="alert">
            <strong>데이터 수집·조회 안내</strong>
            <p>{collectError || detailError || inventoryError}</p>
            <p>
              해결 방법: 로컬 서버 및 KIS 모의 계좌 인증 토큰 상태를 확인하거나, Infisical 자동 주입(
              <code>npm run dev</code>) 환경에서 다시 실행하세요.
            </p>
            <div className="wr-alert-links">
              <Link className="text-link" to="/settings">
                연결·설정 화면에서 KIS 상태 확인 →
              </Link>
              <Link className="text-link" to="/data">
                데이터 상태 화면 열기 →
              </Link>
            </div>
          </div>
        )}

        <div className="wr-preset-strip" role="group" aria-label="마찰비용 프리셋">
          <span className="wr-preset-title">
            마찰비용 원클릭 프리셋 (클릭 즉시 전 전략·30조합 재계산)
          </span>
          <div className="wr-preset-buttons">
            {WILLIAMS_COST_PRESETS.map(preset => {
              const isActive = activePresetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={isActive ? 'wr-preset-btn active' : 'wr-preset-btn'}
                  aria-pressed={isActive}
                  onClick={() => applyCostPreset(preset)}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="wr-param-grid">
          <div className="wr-field">
            <label htmlFor="wr-capital">초기 자본금 (원)</label>
            <input
              id="wr-capital"
              type="number"
              min={100000}
              step={1000000}
              value={capital}
              onChange={e => setCapital(Number(e.target.value))}
            />
          </div>

          <div className="wr-field">
            <label htmlFor="wr-fee-bps">편도 수수료 (bps)</label>
            <input
              id="wr-fee-bps"
              type="number"
              min={0}
              max={500}
              step={0.5}
              value={feeBps}
              onChange={e => setFeeBps(Number(e.target.value))}
            />
          </div>

          <div className="wr-field">
            <label htmlFor="wr-slippage-bps">편도 슬리피지 (bps)</label>
            <input
              id="wr-slippage-bps"
              type="number"
              min={0}
              max={1000}
              step={1}
              value={slippageBps}
              onChange={e => setSlippageBps(Number(e.target.value))}
            />
          </div>

          <div className="wr-field">
            <label htmlFor="wr-tax-bps">매도 거래세 (bps)</label>
            <input
              id="wr-tax-bps"
              type="number"
              min={0}
              max={500}
              step={1}
              value={taxBps}
              onChange={e => setTaxBps(Number(e.target.value))}
            />
          </div>

          <div className="wr-field">
            <label htmlFor="wr-tick-mode">호가 보정 방식</label>
            <select
              id="wr-tick-mode"
              value={tickMode}
              onChange={e => setTickMode(e.target.value as WilliamsTickMode)}
            >
              <option value="etf">국내 ETF 호가 (2천원↑ 5원 올림)</option>
              <option value="none">무보정 원시 목표가</option>
              <option value="krx_stock">KRX 개별주 가격대별 호가 올림</option>
            </select>
          </div>

          <div className="wr-field">
            <label htmlFor="wr-k-mode">개량형 K 산출 방식</label>
            <select
              id="wr-k-mode"
              value={useAdaptiveNoise ? 'adaptive' : 'fixed'}
              onChange={e => setUseAdaptiveNoise(e.target.value === 'adaptive')}
            >
              <option value="adaptive">적응형 평균 노이즈 비율 K</option>
              <option value="fixed">고정 돌파 계수 K</option>
            </select>
          </div>

          {!useAdaptiveNoise && (
            <div className="wr-field">
              <label htmlFor="wr-fixed-k">개량형 고정 K</label>
              <input
                id="wr-fixed-k"
                type="number"
                min={0.1}
                max={1.2}
                step={0.05}
                value={fixedK}
                onChange={e => setFixedK(Number(e.target.value))}
              />
            </div>
          )}

          <div className="wr-field">
            <label htmlFor="wr-trend-sma">개량형 추세 SMA 기간 (일, 0=없음)</label>
            <input
              id="wr-trend-sma"
              type="number"
              min={0}
              max={240}
              step={5}
              value={trendSmaInput}
              onChange={e => setTrendSmaInput(Number(e.target.value))}
            />
          </div>

          <div className="wr-field">
            <label htmlFor="wr-noise-lookback">노이즈 룩백 (일)</label>
            <input
              id="wr-noise-lookback"
              type="number"
              min={2}
              max={120}
              step={1}
              value={noiseLookback}
              onChange={e => setNoiseLookback(Number(e.target.value))}
            />
          </div>

          <div className="wr-field">
            <label htmlFor="wr-hold-days">보유 거래일 (일)</label>
            <input
              id="wr-hold-days"
              type="number"
              min={1}
              max={20}
              step={1}
              value={holdDays}
              onChange={e => setHoldDays(Number(e.target.value))}
            />
          </div>

          <div className="wr-field">
            <label htmlFor="wr-target-vol">목표 연간 변동성 (%)</label>
            <input
              id="wr-target-vol"
              type="number"
              min={2}
              max={100}
              step={1}
              value={targetAnnualVolPct}
              onChange={e => setTargetAnnualVolPct(Number(e.target.value))}
            />
          </div>
        </div>

        {computed.error && (
          <div className="wr-alert-box" role="alert">
            <strong>파라미터·구간 확인 필요</strong>
            <p>{computed.error}</p>
          </div>
        )}
      </section>

      {detailLoading && !report && (
        <section className="wr-panel" role="status">
          <p>선택한 일봉 데이터를 불러와 4자 전략 및 30조합 민감도를 계산하고 있습니다...</p>
        </section>
      )}

      {!detailLoading && !report && !computed.error && (
        <section className="wr-panel">
          <div className="wr-empty-box">
            <h3>
              {normalizedCode || '종목 미지정'} ({resolvedInputInstrument.name}) 분석 대기 중
            </h3>
            <p>
              {!isValidCode
                ? '6자리 종목코드(예: 069500)를 입력하면 저장된 일봉을 자동으로 연결합니다.'
                : userClearedForCode === normalizedCode
                  ? '수집 데이터 선택이 해제되었습니다. 드롭다운에서 저장된 수집 기록을 고르거나 원클릭 수집을 실행하세요.'
                  : `선택한 종목·평가 구간(${evalFromIso} ~ ${evalToIso})과 SMA 120 워밍업을 완전히 포괄하는 적격 수정주가 일봉이 아직 없습니다. 상단의 [KIS 수정주가 일봉 원클릭 수집 및 리서치 실행] 버튼을 누르거나 드롭다운에서 기존 수집 기록을 선택하세요.`}
            </p>
          </div>
        </section>
      )}

      {report && activeDetail && (
        <>
          {/* 섹션 2 — 수익성 종합 판정 배너 */}
          <section
            className={`wr-verdict-banner tone-${report.verdict.tone}`}
            role="status"
            aria-label="수익성 종합 판정"
          >
            <div className="wr-verdict-top">
              <div className="wr-verdict-badges">
                <span
                  className={`wr-chip ${
                    report.verdict.tone === 'robust_edge'
                      ? 'teal'
                      : report.verdict.tone === 'defensive_edge'
                        ? 'blue'
                        : report.verdict.tone === 'fragile_overfit'
                          ? 'amber'
                          : report.verdict.tone === 'neutral_no_trades'
                            ? ''
                            : 'red'
                  }`}
                >
                  {report.verdict.badgeLabel}
                </span>
                <span className="wr-chip">
                  평가 거래일 {report.dataSummary.evalBarCount}일 (
                  {formatYmdIso(report.dataSummary.firstEvalDate)} ~{' '}
                  {formatYmdIso(report.dataSummary.lastEvalDate)})
                </span>
                <span className={report.dataSummary.warmupSufficient ? 'wr-chip' : 'wr-chip amber'}>
                  사전 워밍업 {report.dataSummary.warmupBarCount}봉{' '}
                  {report.dataSummary.warmupSufficient
                    ? `(30조합 ${report.dataSummary.requiredWarmupBars}봉 기준 충분)`
                    : `(히트맵 ${report.dataSummary.requiredWarmupBars}봉 기준 미달 · 일부 열 초반 대기)`}
                </span>
                <span className="wr-chip">
                  후속 청산 여유 {report.dataSummary.postEvalBarCount}봉
                </span>
                {activeDetail.run.quality.state === 'passed' && (
                  <span className="wr-chip teal">달력 검증 통과 (passed)</span>
                )}
                {activeDetail.run.quality.state === 'unverified' && (
                  <span className="wr-chip">달력 미대조 (unverified)</span>
                )}
                {activeDetail.run.quality.state === 'pending' && (
                  <span className="wr-chip">달력 검증 대기 (pending)</span>
                )}
                {activeDetail.run.quality.state === 'failed' && (
                  <span className="wr-chip red">
                    경고: 달력 검증 실패 (failed · 누락{' '}
                    {activeDetail.run.quality.missingDates.length}일 주의)
                  </span>
                )}
                {!activeDetail.run.coverageComplete && (
                  <span className="wr-chip amber">주의: 부분 수집 런 수동 분석 중</span>
                )}
                {activeDetail.run.adjustment === 'raw' && (
                  <span className="wr-chip amber">원주가(배당락 미보정 참고용)</span>
                )}
                {(report.dataSummary.excludedInvalidCount > 0 ||
                  report.dataSummary.duplicateRemovedCount > 0) && (
                  <span className="wr-chip">
                    전처리 제외 {report.dataSummary.excludedInvalidCount}건 · 중복 제거{' '}
                    {report.dataSummary.duplicateRemovedCount}건
                  </span>
                )}
              </div>
            </div>

            <p className="wr-verdict-headline">{report.verdict.headline}</p>

            <div className="wr-verdict-overfit">
              <strong>{report.verdict.overfitLabel}:</strong> {report.verdict.overfitDetail}
            </div>

            <ul className="wr-verdict-points">
              {report.verdict.summaryPoints.map((pt, i) => (
                <li key={i}>{pt}</li>
              ))}
            </ul>
          </section>

          {/* 섹션 3 — 4자 전략 핵심 성과 비교 카드 & 비교표 */}
          <section className="wr-panel" aria-labelledby="wr-sec-4way">
            <div className="wr-panel-head">
              <div>
                <span className="wr-eyebrow">SECTION 03 · 4-WAY STRATEGY BENCHMARK</span>
                <h2 id="wr-sec-4way">4자 전략 핵심 성과 비교 카드 &amp; 상세 비교표</h2>
                <p>
                  {activeDetail.run.code} ({activeReportInstrument.name}) · 동일 평가 구간(
                  {formatYmdIso(report.dataSummary.firstEvalDate)} ~{' '}
                  {formatYmdIso(report.dataSummary.lastEvalDate)})과 동일 마찰비용(편도 수수료{' '}
                  {report.config.feeBps}bps · 슬리피지 {report.config.slippageBps}bps · 세금{' '}
                  {report.config.taxBps}bps) 하에서 산출한 순성과입니다.
                </p>
              </div>
            </div>

            <div className="wr-cards-grid">
              {report.strategyList.map((strat, idx) => {
                const displayTitle =
                  strat.id === 'buy_and_hold'
                    ? `① ${activeReportInstrument.name} 단순 보유 (Buy & Hold)`
                    : strat.id === 'williams_raw'
                      ? '② 순수 윌리엄스 원형 (K=0.5 · 무필터)'
                      : strat.id === 'williams_filtered'
                        ? '③ 노이즈·추세 개량형'
                        : '④ 변동성 패리티 풀스택';
                return (
                  <article
                    key={strat.id}
                    className={
                      strat.id === 'williams_filtered'
                        ? 'wr-strat-card highlight'
                        : 'wr-strat-card'
                    }
                    aria-label={displayTitle}
                  >
                    <div className="wr-strat-card-head">
                      <h3>{displayTitle}</h3>
                      {strat.openPositionAtEnd && (
                        <span className="wr-chip amber">기말 미청산</span>
                      )}
                    </div>
                    <div>
                      <div className={`wr-strat-return ${toneClass(strat.returnPct)}`}>
                        {fmtPct(strat.returnPct)}
                      </div>
                      <div className="wr-strat-sub">
                        순손익 {fmtSignedWon(strat.netProfitWon)} · 최종 {fmtWon(strat.finalEquity)}
                      </div>
                      {strat.openPositionAtEnd && (
                        <div className="wr-strat-sub">
                          예상 매도비용 반영 순청산 추정:{' '}
                          {fmtWon(strat.estimatedNetLiquidationEquity)}
                        </div>
                      )}
                    </div>
                    <dl className="wr-strat-kpis">
                      <div>
                        <dt>최대 낙폭 (MDD)</dt>
                        <dd>{fmtMdd(strat.maxDrawdownPct)}</dd>
                      </div>
                      <div>
                        <dt>연환산 샤프</dt>
                        <dd>{strat.sharpeRatio.toFixed(2)}</dd>
                      </div>
                      <div>
                        <dt>매매 횟수 · 승률</dt>
                        <dd>
                          {strat.tradeCount}회 ({strat.winRatePct.toFixed(1)}%)
                        </dd>
                      </div>
                      <div>
                        <dt>노출 비중 · 총비용</dt>
                        <dd>
                          {strat.exposureDaysPct.toFixed(1)}% · {fmtWon(strat.totalFrictionWon)}
                        </dd>
                      </div>
                    </dl>
                    {idx > 0 && <small className="muted">{strat.description}</small>}
                  </article>
                );
              })}
            </div>

            <div className="wr-table-scroll">
              <table className="wr-table" aria-label="4자 전략 상세 성과 비교표">
                <thead>
                  <tr>
                    <th>전략 구분</th>
                    <th>총수익률</th>
                    <th>순손익(원)</th>
                    <th>최종 자산(원)</th>
                    <th>최대 낙폭(MDD)</th>
                    <th>연환산 샤프</th>
                    <th>매매 횟수(승/패)</th>
                    <th>승률</th>
                    <th>손익비(Payoff)</th>
                    <th>수익팩터(PF)</th>
                    <th>시장 노출 비중</th>
                    <th>총 지불 비용</th>
                  </tr>
                </thead>
                <tbody>
                  {report.strategyList.map(strat => (
                    <tr key={strat.id}>
                      <td>
                        <strong>{strat.shortLabel}</strong>
                        {strat.openPositionAtEnd && (
                          <span className="cell-small">
                            기말 종가 평가 (청산 추정 {fmtWon(strat.estimatedNetLiquidationEquity)})
                          </span>
                        )}
                        {strat.warmupWaitEvalDays > 0 && (
                          <span className="cell-small">
                            초반 {strat.warmupWaitEvalDays}거래일 워밍업 대기
                          </span>
                        )}
                      </td>
                      <td className={toneClass(strat.returnPct)}>{fmtPct(strat.returnPct)}</td>
                      <td className={toneClass(strat.netProfitWon)}>
                        {fmtSignedWon(strat.netProfitWon)}
                      </td>
                      <td>{fmtWon(strat.finalEquity)}</td>
                      <td>{fmtMdd(strat.maxDrawdownPct)}</td>
                      <td>{strat.sharpeRatio.toFixed(2)}</td>
                      <td>
                        {strat.tradeCount}회 ({strat.winCount}승 {strat.lossCount}패
                        {strat.flatCount > 0 ? ` ${strat.flatCount}무` : ''})
                      </td>
                      <td>{strat.winRatePct.toFixed(1)}%</td>
                      <td>{fmtRatio(strat.payoffRatio)}</td>
                      <td>{fmtRatio(strat.profitFactor)}</td>
                      <td>{strat.exposureDaysPct.toFixed(1)}%</td>
                      <td>
                        {fmtWon(strat.totalFrictionWon)}
                        <span className="cell-small">
                          수수료 {fmtWon(strat.totalFeeWon)} · 슬리피지{' '}
                          {fmtWon(strat.totalSlippageWon)}
                          {strat.totalTaxWon > 0 ? ` · 세금 ${fmtWon(strat.totalTaxWon)}` : ''}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* 섹션 4 — 누적 자산곡선 & 낙폭 비교 SVG 차트 */}
          <section className="wr-panel" aria-labelledby="wr-sec-chart">
            <div className="wr-panel-head">
              <div>
                <span className="wr-eyebrow">SECTION 04 · EQUITY &amp; DRAWDOWN TRAJECTORY</span>
                <h2 id="wr-sec-chart">누적 자산곡선 &amp; 낙폭(Drawdown) 비교 차트</h2>
                <p>
                  상단은 초기 자본({fmtWon(report.config.capital)}) 기준 일별 총자산 추이, 하단은 직전 최고점 대비 낙폭(%)입니다.
                </p>
              </div>
            </div>
            <WilliamsEquitySvgChart report={report} />
          </section>

          {/* 섹션 5 — 월별 수익률 분해 표 */}
          <section className="wr-panel" aria-labelledby="wr-sec-monthly">
            <div className="wr-panel-head">
              <div>
                <span className="wr-eyebrow">SECTION 05 · MONTHLY RETURN ATTRIBUTION</span>
                <h2 id="wr-sec-monthly">
                  월별 수익률 분해 표 ({report.months[0]} ~{' '}
                  {report.months[report.months.length - 1]})
                </h2>
                <p>
                  각 월의 장세별로 4개 전략의 수익률(%)과 돌파 진입 횟수를 대조합니다. 기간 말(
                  {formatYmdIso(report.dataSummary.lastEvalDate)}) 진입 후 익일 시가에 완결된 청산 손익은 회계 정합을 위해 마지막 평가 월에 귀속됩니다.
                </p>
              </div>
            </div>

            <div className="wr-table-scroll">
              <table className="wr-table" aria-label="월별 4자 전략 수익률 분해 표">
                <thead>
                  <tr>
                    <th>대상 월</th>
                    <th>단순 보유 (%)</th>
                    <th>순수 원형 (% · 횟수)</th>
                    <th>노이즈·추세 개량형 (% · 횟수)</th>
                    <th>변동성 패리티 (% · 횟수)</th>
                  </tr>
                </thead>
                <tbody>
                  {report.months.map((month, mIdx) => {
                    const bh = report.strategies.buyAndHold.monthlyReturns[mIdx];
                    const raw = report.strategies.williamsRaw.monthlyReturns[mIdx];
                    const filt = report.strategies.williamsFiltered.monthlyReturns[mIdx];
                    const full = report.strategies.williamsFullstack.monthlyReturns[mIdx];
                    return (
                      <tr key={month}>
                        <td>
                          <strong>{month}</strong>
                        </td>
                        <td className={toneClass(bh.returnPct)}>{fmtPct(bh.returnPct)}</td>
                        <td>
                          <span className={toneClass(raw.returnPct)}>{fmtPct(raw.returnPct)}</span>{' '}
                          <small className="muted">({raw.tradeCount}회)</small>
                        </td>
                        <td>
                          <span className={toneClass(filt.returnPct)}>
                            {fmtPct(filt.returnPct)}
                          </span>{' '}
                          <small className="muted">({filt.tradeCount}회)</small>
                        </td>
                        <td>
                          <span className={toneClass(full.returnPct)}>
                            {fmtPct(full.returnPct)}
                          </span>{' '}
                          <small className="muted">({full.tradeCount}회)</small>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr>
                    <td>누적 합계</td>
                    <td className={toneClass(report.strategies.buyAndHold.returnPct)}>
                      {fmtPct(report.strategies.buyAndHold.returnPct)}
                    </td>
                    <td>
                      <span className={toneClass(report.strategies.williamsRaw.returnPct)}>
                        {fmtPct(report.strategies.williamsRaw.returnPct)}
                      </span>{' '}
                      ({report.strategies.williamsRaw.tradeCount}회)
                    </td>
                    <td>
                      <span className={toneClass(report.strategies.williamsFiltered.returnPct)}>
                        {fmtPct(report.strategies.williamsFiltered.returnPct)}
                      </span>{' '}
                      ({report.strategies.williamsFiltered.tradeCount}회)
                    </td>
                    <td>
                      <span className={toneClass(report.strategies.williamsFullstack.returnPct)}>
                        {fmtPct(report.strategies.williamsFullstack.returnPct)}
                      </span>{' '}
                      ({report.strategies.williamsFullstack.tradeCount}회)
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </section>

          {/* 섹션 6 — K × 추세 이평 30개 조합 민감도 히트맵 */}
          <section className="wr-panel" aria-labelledby="wr-sec-heatmap">
            <div className="wr-panel-head">
              <div>
                <span className="wr-eyebrow">SECTION 06 · 6×5 PARAMETER SENSITIVITY HEATMAP</span>
                <h2 id="wr-sec-heatmap">K × 추세 이평 30개 조합 민감도 히트맵 (과최적화 검증)</h2>
                <p>
                  돌파 계수 K 6종(0.3 ~ 0.7 및 적응형 Noise) × 추세 필터 5종(없음 ~ SMA 120) 전체 30개 격자의 비용 차감 후 수익률·MDD·매매 횟수입니다.
                </p>
              </div>
            </div>

            <div className="wr-sens-summary">
              <div className="wr-sens-kpi">
                <span>비용 차감 후 흑자(&gt;0%) 조합</span>
                <strong>
                  {report.sensitivity.positiveCount} / {report.sensitivity.totalCombinations}개 (
                  {report.sensitivity.positiveRatioPct.toFixed(1)}%)
                </strong>
                <small>{report.verdict.overfitLabel}</small>
              </div>
              <div className="wr-sens-kpi">
                <span>단순 보유({fmtPct(report.strategies.buyAndHold.returnPct)}) 상회 조합</span>
                <strong>
                  {report.sensitivity.beatsBuyHoldCount} / {report.sensitivity.totalCombinations}개 (
                  {report.sensitivity.beatsBuyHoldRatioPct.toFixed(1)}%)
                </strong>
                <small>절대수익률 기준 Buy &amp; Hold 초과</small>
              </div>
              <div className="wr-sens-kpi">
                <span>30개 조합 중앙값 수익률</span>
                <strong className={toneClass(report.sensitivity.medianReturnPct)}>
                  {fmtPct(report.sensitivity.medianReturnPct)}
                </strong>
                <small>극단치 영향을 배제한 중심 성과</small>
              </div>
              <div className="wr-sens-kpi">
                <span>최고 / 최저 조합</span>
                <strong>
                  {fmtPct(report.sensitivity.bestCell.returnPct)} /{' '}
                  {fmtPct(report.sensitivity.worstCell.returnPct)}
                </strong>
                <small>
                  최고: {report.sensitivity.bestCell.rowLabel} ×{' '}
                  {report.sensitivity.bestCell.colLabel}
                </small>
              </div>
            </div>

            <div className="wr-table-scroll">
              <table
                className="wr-heatmap-table"
                aria-label="K 곱하기 추세 이평 30개 조합 민감도 히트맵"
              >
                <thead>
                  <tr>
                    <th className="wr-row-th">돌파 계수 K \ 추세 필터</th>
                    {report.sensitivity.colHeaders.map(col => (
                      <th key={col.id}>
                        <span>{col.label}</span>
                        {col.warmupWaitEvalDays > 0 && (
                          <span className="wr-col-warn">
                            초반 {col.warmupWaitEvalDays}거래일 워밍업 대기
                            {col.effectiveStartDate
                              ? ` (유효 ${formatYmdIso(col.effectiveStartDate)}~)`
                              : ' (전 구간 미달)'}
                          </span>
                        )}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {report.sensitivity.grid.map((rowCells, rIdx) => {
                    const rowMeta = report.sensitivity.rowHeaders[rIdx];
                    return (
                      <tr key={rowMeta.id}>
                        <th scope="row" className="wr-row-th">
                          {rowMeta.label}
                        </th>
                        {rowCells.map(cell => {
                          const cellTone = cell.isNeutral
                            ? 'cell-neutral'
                            : cell.beatsZero && cell.beatsBuyHold
                              ? 'cell-beats-bh'
                              : cell.beatsZero
                                ? 'cell-positive'
                                : 'cell-negative';
                          return (
                            <td
                              key={`${cell.rowId}-${cell.colId}`}
                              className={`wr-heat-cell ${cellTone}`}
                            >
                              <div className="wr-heat-ret">
                                <span className={toneClass(cell.returnPct)}>
                                  {fmtPct(cell.returnPct)}
                                </span>
                                {cell.tradeCount > 0 && cell.beatsBuyHold && (
                                  <span className="wr-heat-tag">B&amp;H 상회</span>
                                )}
                              </div>
                              <span className="wr-heat-meta">
                                MDD {fmtMdd(cell.maxDrawdownPct)} · {cell.tradeCount}회 · 샤프{' '}
                                {cell.sharpeRatio.toFixed(2)}
                              </span>
                              {cell.warmupWaitEvalDays > 0 && (
                                <span className="wr-heat-warn">
                                  초반 {cell.warmupWaitEvalDays}일 워밍업 대기
                                </span>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* 섹션 7 — 전략별 전수 매매 체결 로그 */}
          <section className="wr-panel" aria-labelledby="wr-sec-trades">
            <div className="wr-panel-head">
              <div>
                <span className="wr-eyebrow">SECTION 07 · FULL EXECUTION LEDGER</span>
                <h2 id="wr-sec-trades">전략별 전수 매매 체결 로그</h2>
                <p>
                  모든 돌파 진입의 전일 변동폭, 실효 K, 호가단위 올림 목표가, 슬리피지 반영 체결단가, 청산 시가 및 왕복 마찰비용을 전수 공개합니다.
                </p>
              </div>
            </div>

            <div className="wr-tabs" role="tablist" aria-label="체결 로그 전략 선택">
              {(
                [
                  ['williams_raw', `원형 (${report.strategies.williamsRaw.tradeCount}건)`],
                  [
                    'williams_filtered',
                    `개량형 (${report.strategies.williamsFiltered.tradeCount}건)`,
                  ],
                  [
                    'williams_fullstack',
                    `변동성 패리티 (${report.strategies.williamsFullstack.tradeCount}건)`,
                  ],
                ] as const
              ).map(([tabId, tabLabel], idx) => {
                const selected = activeLogTab === tabId;
                return (
                  <button
                    key={tabId}
                    id={`wr-tab-${tabId}`}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    aria-controls="wr-tabpanel-trades"
                    tabIndex={selected ? 0 : -1}
                    className={selected ? 'wr-tab-btn active' : 'wr-tab-btn'}
                    onClick={() => setActiveLogTab(tabId)}
                    onKeyDown={e => handleLogTabKeyDown(e, idx)}
                  >
                    {tabLabel}
                  </button>
                );
              })}
            </div>

            <div
              id="wr-tabpanel-trades"
              role="tabpanel"
              aria-labelledby={`wr-tab-${activeLogTab}`}
            >
              {activeLogStrategy && activeLogStrategy.trades.length === 0 ? (
                <div className="wr-empty-box">
                  <h3>체결된 매매가 없습니다</h3>
                  <p>선택한 기간과 필터 조건에서 목표가 돌파 체결이 발생하지 않았습니다.</p>
                </div>
              ) : (
                activeLogStrategy && (
                  <div className="wr-table-scroll">
                    <table
                      className="wr-table"
                      aria-label={`${activeLogStrategy.shortLabel} 전수 매매 체결 로그`}
                    >
                      <thead>
                        <tr>
                          <th>#</th>
                          <th>진입일</th>
                          <th>전일 변동폭</th>
                          <th>실효 K</th>
                          <th>호가보정 목표가</th>
                          <th>매수 체결단가</th>
                          <th>청산일</th>
                          <th>청산 시가(실행단가)</th>
                          <th>수량 (배정비중)</th>
                          <th>왕복 비용</th>
                          <th>순손익 (원 / %)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activeLogStrategy.trades.map((trade, tIdx) => (
                          <tr key={`${trade.entryDate}-${tIdx}`}>
                            <td>{tIdx + 1}</td>
                            <td>{formatYmdIso(trade.entryDate)}</td>
                            <td>{trade.prevRange.toLocaleString('ko-KR')}원</td>
                            <td>{trade.effectiveK.toFixed(3)}</td>
                            <td>{trade.triggerPrice.toLocaleString('ko-KR')}원</td>
                            <td>{fmtExecPrice(trade.buyExecPrice)}</td>
                            <td>
                              {formatYmdIso(trade.exitDate)}
                              {trade.isOpen && (
                                <span className="cell-small">
                                  기말 종가 평가 (예상 매도비용 {fmtWon(trade.estimatedExitFrictionWon)})
                                </span>
                              )}
                            </td>
                            <td>
                              {trade.exitRefPrice.toLocaleString('ko-KR')}원 (
                              {fmtExecPrice(trade.sellExecPrice)})
                            </td>
                            <td>
                              {trade.qty.toLocaleString('ko-KR')}주 (
                              {trade.allocationWeightPct.toFixed(0)}%)
                            </td>
                            <td>{fmtWon(trade.roundTripCostWon)}</td>
                            <td className={toneClass(trade.netProfitWon)}>
                              {fmtSignedWon(trade.netProfitWon)} ({fmtPct(trade.returnPct)})
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )
              )}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
