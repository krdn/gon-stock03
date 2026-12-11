import './AnalystChartWorkbench.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Database, Info } from 'lucide-react';
import { z } from 'zod';
import {
  buildPortfolioAnalystChart,
  buildStrategyAnalystChart,
  chartSymbolResponseSchema,
  chartSymbolsResponseSchema,
  getStrategyAnalystSummary,
  type ChartSymbolResponse,
  type ChartSymbolSummary,
  type MultiAssetAllocationAnalystChartModel,
  type SingleSymbolAnalystChartModel,
} from '../../../shared/analyst-chart';
import { isPortfolioRule, type PortfolioRule } from '../../../shared/portfolio-rules';
import type { RiskPolicyGenome, SignalSpec, SizingSpec } from '../../../shared/quant/types';
import type { ExitOverlay } from '../../../shared/strategy-rules';
import { AnalystChartWorkbench, type DailyChartMeta } from './AnalystChartWorkbench';
import { PortfolioAnalystChart } from './PortfolioAnalystChart';

export interface StrategyAnalystVisualizerProps {
  signal: SignalSpec;
  overlay?: ExitOverlay;
  risk?: RiskPolicyGenome;
  sizing?: SizingSpec;
  preferredCode?: string;
  compact?: boolean;
  paramWarning?: string;
  dataTestId?: string;
}

type VisualizerMode = 'textbook_synthetic' | 'local_preview';

const errorPayloadSchema = z.object({ error: z.string().min(1).max(500) });

/**
 * 전략 스튜디오(/strategies) 전용 20종 애널리스트 시각화 본체(동적 청크).
 * - `원리 도해` 모드: 네트워크 요청 0건으로 결정론 교과서 시나리오를 즉시 시뮬레이션·해설한다.
 * - `실제 KRX 종목 미리보기` 모드: 탭 전환 시에만 `GET /api/chart/symbols` 및 `GET /api/chart/symbol`을 조회한다(KIS API 0건).
 */
export default function StrategyAnalystVisualizerBody({
  signal,
  overlay,
  risk,
  sizing,
  preferredCode,
  compact = false,
  paramWarning,
  dataTestId = 'strategy-analyst-visualizer',
}: StrategyAnalystVisualizerProps) {
  const [mode, setMode] = useState<VisualizerMode>('textbook_synthetic');
  const [symbols, setSymbols] = useState<ChartSymbolSummary[]>([]);
  const [symbolsLoaded, setSymbolsLoaded] = useState(false);
  const [symbolsLoading, setSymbolsLoading] = useState(false);
  const [symbolsError, setSymbolsError] = useState<string | null>(null);

  const [selectedSingleCode, setSelectedSingleCode] = useState<string>('');
  const [selectedBasketCodes, setSelectedBasketCodes] = useState<string[]>([]);
  const [selectedSafeCode, setSelectedSafeCode] = useState<string>('');

  const [symbolCache, setSymbolCache] = useState<Record<string, ChartSymbolResponse>>({});
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const reloadNonceRef = useRef(0);
  reloadNonceRef.current = reloadNonce;
  const lastHandledReloadNonceRef = useRef(0);

  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const symbolsAbortRef = useRef<AbortController | null>(null);
  const cacheRef = useRef<Record<string, ChartSymbolResponse>>({});
  cacheRef.current = symbolCache;

  const portfolioMode = isPortfolioRule(signal);
  const summary = useMemo(
    () => getStrategyAnalystSummary(signal, overlay, risk, sizing),
    [signal, overlay, risk, sizing],
  );

  // 언마운트 시 진행 중 요청 정리
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      symbolsAbortRef.current?.abort();
    };
  }, []);

  // 로컬 종목 목록 1회 조회(실제 종목 미리보기 모드 진입 또는 새로고침 시)
  const loadLocalSymbols = useCallback(async (force = false) => {
    if (!force && symbolsLoaded) return;
    symbolsAbortRef.current?.abort();
    const controller = new AbortController();
    symbolsAbortRef.current = controller;
    setSymbolsLoading(true);
    setSymbolsError(null);
    try {
      const res = await fetch('/api/chart/symbols', {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      });
      const raw: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const parsedErr = errorPayloadSchema.safeParse(raw);
        throw new Error(
          parsedErr.success
            ? parsedErr.data.error
            : '로컬 저장 종목 목록을 조회하지 못했습니다.',
        );
      }
      const parsed = chartSymbolsResponseSchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error('로컬 저장 종목 목록 응답 형식이 올바르지 않습니다.');
      }
      if (!controller.signal.aborted) {
        setSymbols(parsed.data.symbols);
        setSymbolsLoaded(true);
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setSymbolsError(
          err instanceof Error && err.message
            ? err.message
            : '로컬 저장 종목 목록을 조회하지 못했습니다.',
        );
      }
    } finally {
      if (!controller.signal.aborted) {
        setSymbolsLoading(false);
      }
    }
  }, [symbolsLoaded]);

  useEffect(() => {
    if (mode === 'local_preview' && !symbolsLoaded && !symbolsLoading) {
      void loadLocalSymbols(false);
    }
  }, [mode, symbolsLoaded, symbolsLoading, loadLocalSymbols]);

  // 보유 종목 목록·선호 코드·규칙 변경 시 단일/바스켓 초기 선택 보정 (무한 리렌더 방지)
  useEffect(() => {
    if (symbols.length === 0) return;
    const availableCodes = new Set(symbols.map(s => s.code));

    if (!portfolioMode) {
      setSelectedSingleCode(prev => {
        if (prev && availableCodes.has(prev)) return prev;
        if (preferredCode && availableCodes.has(preferredCode)) return preferredCode;
        return symbols[0]!.code;
      });
      return;
    }

    let resolvedBasket: string[] = [];
    setSelectedBasketCodes(prev => {
      const validPrev = prev.filter(c => availableCodes.has(c));
      const next =
        validPrev.length >= 2
          ? validPrev.slice(0, 6)
          : (() => {
              const fromRule = signal.assets.filter(c => availableCodes.has(c));
              const list = [...fromRule];
              for (const s of symbols) {
                if (list.length >= Math.min(3, symbols.length)) break;
                if (!list.includes(s.code)) list.push(s.code);
              }
              return list.slice(0, 6);
            })();
      resolvedBasket = next;
      return next.length === prev.length && next.every((c, i) => c === prev[i]) ? prev : next;
    });

    setSelectedSafeCode(prev => {
      if (prev && availableCodes.has(prev) && !resolvedBasket.includes(prev)) return prev;
      if (
        signal.safeAsset &&
        availableCodes.has(signal.safeAsset) &&
        !resolvedBasket.includes(signal.safeAsset)
      ) {
        return signal.safeAsset;
      }
      return '';
    });
  }, [symbols, portfolioMode, preferredCode, signal]);

  // 실제 KRX 종목 일봉 온디맨드 조회 (캐시에 없는 종목만 1회 조회, KIS 호출 0건)
  useEffect(() => {
    if (mode !== 'local_preview' || symbols.length === 0) {
      abortRef.current?.abort();
      seqRef.current += 1;
      lastHandledReloadNonceRef.current = reloadNonce;
      setPreviewLoading(false);
      return;
    }

    const targetCodes = portfolioMode
      ? [
          ...selectedBasketCodes,
          ...(selectedSafeCode && !selectedBasketCodes.includes(selectedSafeCode)
            ? [selectedSafeCode]
            : []),
        ]
      : selectedSingleCode
        ? [selectedSingleCode]
        : [];

    if (targetCodes.length === 0) {
      abortRef.current?.abort();
      seqRef.current += 1;
      lastHandledReloadNonceRef.current = reloadNonce;
      setPreviewLoading(false);
      return;
    }

    const forceReload = reloadNonce > lastHandledReloadNonceRef.current;
    const missing = forceReload
      ? targetCodes
      : targetCodes.filter(c => !cacheRef.current[c]);

    if (missing.length === 0) {
      abortRef.current?.abort();
      seqRef.current += 1;
      lastHandledReloadNonceRef.current = reloadNonce;
      setPreviewLoading(false);
      setPreviewError(null);
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++seqRef.current;

    setPreviewLoading(true);
    setPreviewError(null);

    void (async () => {
      try {
        const fetched: Record<string, ChartSymbolResponse> = {};
        for (const code of missing) {
          const res = await fetch(
            `/api/chart/symbol?code=${encodeURIComponent(code)}&limit=250`,
            { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) },
          );
          const raw: unknown = await res.json().catch(() => null);
          if (!res.ok) {
            const parsedErr = errorPayloadSchema.safeParse(raw);
            throw new Error(
              parsedErr.success
                ? parsedErr.data.error
                : `종목(${code}) 로컬 확정 일봉을 조회하지 못했습니다.`,
            );
          }
          const parsed = chartSymbolResponseSchema.safeParse(raw);
          if (!parsed.success || parsed.data.code !== code) {
            throw new Error(`종목(${code}) 일봉 응답 형식이 올바르지 않습니다.`);
          }
          fetched[code] = parsed.data;
        }
        if (controller.signal.aborted || seq !== seqRef.current) return;
        setSymbolCache(prev => ({ ...prev, ...fetched }));
        setPreviewError(null);
      } catch (err) {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        setPreviewError(
          err instanceof Error && err.message
            ? err.message
            : '로컬 확정 일봉 데이터를 조회하지 못했습니다.',
        );
      } finally {
        if (!controller.signal.aborted && seq === seqRef.current) {
          lastHandledReloadNonceRef.current = reloadNonce;
          setPreviewLoading(false);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [
    mode,
    portfolioMode,
    symbols.length,
    selectedSingleCode,
    selectedBasketCodes,
    selectedSafeCode,
    reloadNonce,
  ]);

  const effectiveSingleResponse =
    !portfolioMode && selectedSingleCode ? (symbolCache[selectedSingleCode] ?? null) : null;

  const builtModelResult = useMemo<{
    model: SingleSymbolAnalystChartModel | MultiAssetAllocationAnalystChartModel | null;
    buildError: string | null;
  }>(() => {
    try {
      if (isPortfolioRule(signal)) {
        if (mode === 'textbook_synthetic') {
          return {
            model: buildPortfolioAnalystChart({
              rule: signal,
              risk,
              sourceMode: 'textbook_synthetic',
            }),
            buildError: null,
          };
        }
        const basket = selectedBasketCodes.length >= 2 ? selectedBasketCodes : signal.assets;
        const safeAsset =
          selectedSafeCode && !basket.includes(selectedSafeCode) ? selectedSafeCode : null;
        const previewRule: PortfolioRule = {
          ...signal,
          assets: basket,
          safeAsset,
        };
        const barsByCode: Record<string, ChartSymbolResponse['bars']> = {};
        const assetNames: Record<string, string> = {};
        for (const c of basket) {
          const resp = symbolCache[c];
          barsByCode[c] = resp?.bars ?? [];
          assetNames[c] = resp?.name ?? symbols.find(s => s.code === c)?.name ?? c;
        }
        if (safeAsset) {
          const resp = symbolCache[safeAsset];
          barsByCode[safeAsset] = resp?.bars ?? [];
          assetNames[safeAsset] =
            resp?.name ?? symbols.find(s => s.code === safeAsset)?.name ?? safeAsset;
        }
        return {
          model: buildPortfolioAnalystChart({
            rule: previewRule,
            risk,
            sourceMode: 'local_preview',
            barsByCode,
            assetNames,
          }),
          buildError: null,
        };
      }

      if (mode === 'textbook_synthetic') {
        return {
          model: buildStrategyAnalystChart({
            signal,
            overlay,
            risk,
            sizing,
            sourceMode: 'textbook_synthetic',
          }),
          buildError: null,
        };
      }

      const code = selectedSingleCode || preferredCode || '005930';
      const symName =
        effectiveSingleResponse?.name ??
        symbols.find(s => s.code === code)?.name ??
        code;
      return {
        model: buildStrategyAnalystChart({
          signal,
          overlay,
          risk,
          sizing,
          sourceMode: 'local_preview',
          code,
          name: symName,
          bars: effectiveSingleResponse?.bars ?? [],
        }),
        buildError: null,
      };
    } catch (err) {
      return {
        model: null,
        buildError:
          err instanceof Error && err.message
            ? err.message
            : '현재 설정으로 차트를 계산하는 중 일시적 오류가 발생했습니다.',
      };
    }
  }, [
    signal,
    overlay,
    risk,
    sizing,
    mode,
    selectedBasketCodes,
    selectedSafeCode,
    symbolCache,
    symbols,
    selectedSingleCode,
    preferredCode,
    effectiveSingleResponse,
  ]);

  const dailyMeta: DailyChartMeta | null = useMemo(() => {
    if (mode !== 'local_preview' || !effectiveSingleResponse) return null;
    return {
      source: effectiveSingleResponse.source,
      asOfDate: effectiveSingleResponse.asOfDate,
      barScope: effectiveSingleResponse.barScope,
      includesSessionDate: effectiveSingleResponse.includesSessionDate,
      signalBookAligned: effectiveSingleResponse.signalBookAligned,
      barCount: effectiveSingleResponse.barCount,
      truncated: effectiveSingleResponse.truncated,
      unadjustedSplitWarning: effectiveSingleResponse.unadjustedSplitWarning,
      reason: effectiveSingleResponse.reason,
    };
  }, [mode, effectiveSingleResponse]);

  const chartReadingSummary = useMemo(() => {
    const model = builtModelResult.model;
    if (!model) {
      return '차트 시뮬레이션 입력이 준비되면 신호 수와 핵심 판독 요약이 표시됩니다.';
    }
    if (model.kind === 'single_symbol') {
      const buyCount = model.markers.filter(m => m.side === 'buy').length;
      const sellCount = model.markers.filter(m => m.side === 'sell').length;
      const holdingZone = model.zones.find(
        z => z.tone === 'holding_profit' || z.tone === 'holding_loss',
      );
      return buyCount + sellCount > 0
        ? `총 ${model.candles.length}봉 시뮬레이션 · 매수 ${buyCount}회 / 매도 ${sellCount}회${holdingZone ? ` · ${holdingZone.label}` : ''}`
        : `총 ${model.candles.length}봉 시뮬레이션 · 현재 구간 조건 미충족(관망)`;
    }
    return `공통 거래일 ${model.dates.length}봉 · 리밸런싱 비중 전환 ${model.weightSteps.length}회 시뮬레이션 완료`;
  }, [builtModelResult.model]);

  const toggleBasketCode = (code: string) => {
    lastHandledReloadNonceRef.current = reloadNonceRef.current;
    setSelectedBasketCodes(prev => {
      if (prev.includes(code)) {
        if (prev.length <= 2) return prev;
        return prev.filter(c => c !== code);
      }
      if (prev.length >= 6) return prev;
      if (selectedSafeCode === code) setSelectedSafeCode('');
      return [...prev, code];
    });
  };

  return (
    <section
      className="ac-visualizer"
      aria-label={`${summary.title} 애널리스트 원리 도해`}
      data-testid={dataTestId}
    >
      {/* 1. 상단 모드 전환 바 + 애널리스트 원리 한눈 요약 */}
      <div className="ac-visualizer-bar">
        <div className="ac-visualizer-title">
          <strong>{summary.title} · 전략 원리 도해</strong>
          <span className="ac-visualizer-param">
            {mode === 'textbook_synthetic'
              ? '표준 패턴 기준 실제 수식 시뮬레이션'
              : '로컬 저장 확정 일봉 기준 실제 수식 미리보기'}
          </span>
        </div>

        <div className="ac-tablist" role="group" aria-label="전략 시각화 모드">
          <button
            type="button"
            aria-pressed={mode === 'textbook_synthetic'}
            className={`ac-tab-btn${mode === 'textbook_synthetic' ? ' is-active' : ''}`}
            data-testid="visualizer-mode-textbook"
            onClick={() => {
              lastHandledReloadNonceRef.current = reloadNonceRef.current;
              setMode('textbook_synthetic');
            }}
          >
            <BookOpen size={14} aria-hidden="true" />
            원리 도해 (교과서 패턴)
          </button>
          <button
            type="button"
            aria-pressed={mode === 'local_preview'}
            className={`ac-tab-btn${mode === 'local_preview' ? ' is-active' : ''}`}
            data-testid="visualizer-mode-preview"
            onClick={() => {
              lastHandledReloadNonceRef.current = reloadNonceRef.current;
              setMode('local_preview');
            }}
          >
            <Database size={14} aria-hidden="true" />
            실제 KRX 종목 미리보기
          </button>
        </div>
      </div>

      {/* 2. 파라미터 편집 중 일시 무효 안내 (role="status"로 폼 검증 role="alert"와 충돌 방지) */}
      {paramWarning && (
        <div className="ac-banner tone-warn" role="status" data-testid="visualizer-param-warning">
          <Info size={14} aria-hidden="true" />
          <span>{paramWarning} (이전 유효 설정으로 차트를 유지합니다.)</span>
        </div>
      )}

      {/* 3. 실제 KRX 종목 미리보기 선택 바 (네트워크는 preview 탭 클릭 시에만 발생) */}
      {mode === 'local_preview' && (
        <div className="ac-preview-picker" data-testid="visualizer-preview-picker">
          {symbolsLoading ? (
            <span className="ac-preview-note" role="status">
              로컬 저장 KRX 종목 목록을 불러오는 중…
            </span>
          ) : symbolsError ? (
            <div className="ac-banner tone-warn" role="status">
              <span>{symbolsError}</span>
              <button
                type="button"
                className="button secondary small-button"
                onClick={() => void loadLocalSymbols(true)}
              >
                다시 불러오기
              </button>
            </div>
          ) : symbols.length === 0 ? (
            <div className="ac-banner tone-info" role="status" data-testid="visualizer-preview-empty">
              <span>
                로컬 저장소에 수집된 KRX 일봉 종목이 아직 없습니다. 데이터 관리(/data)에서 일봉을 수집하면 실제 종목 타점을 바로 확인할 수 있습니다.
              </span>
            </div>
          ) : !portfolioMode ? (
            <div className="ac-preview-controls">
              <label className="ac-preview-field">
                <span>미리보기 KRX 종목</span>
                <select
                  aria-label="미리보기 KRX 종목"
                  value={selectedSingleCode}
                  onChange={e => {
                    lastHandledReloadNonceRef.current = reloadNonceRef.current;
                    setSelectedSingleCode(e.target.value);
                  }}
                  data-testid="visualizer-preview-symbol-select"
                >
                  {symbols.map(s => (
                    <option key={s.code} value={s.code}>
                      {s.name} ({s.code} · {s.barCount}봉)
                    </option>
                  ))}
                </select>
              </label>
              <span className="ac-preview-note">
                로컬 저장 일봉 기준 · KIS API 호출 0건
              </span>
            </div>
          ) : (
            <div className="ac-preview-portfolio-picker">
              <div className="ac-preview-basket-head">
                <span>로컬 저장 바스켓 선택 (2~6종 · 현재 {selectedBasketCodes.length}종)</span>
                <label className="ac-preview-field inline">
                  <span>안전자산</span>
                  <select
                    aria-label="미리보기 안전자산"
                    value={selectedSafeCode}
                    onChange={e => {
                      lastHandledReloadNonceRef.current = reloadNonceRef.current;
                      setSelectedSafeCode(e.target.value);
                    }}
                    data-testid="visualizer-preview-safe-select"
                  >
                    <option value="">현금 보유 (미선택)</option>
                    {symbols
                      .filter(s => !selectedBasketCodes.includes(s.code))
                      .map(s => (
                        <option key={s.code} value={s.code}>
                          {s.name} ({s.code})
                        </option>
                      ))}
                  </select>
                </label>
              </div>
              <div className="ac-preview-chip-list">
                {symbols.map(s => {
                  const active = selectedBasketCodes.includes(s.code);
                  return (
                    <button
                      key={s.code}
                      type="button"
                      className={`ac-preview-chip${active ? ' is-active' : ''}`}
                      aria-pressed={active}
                      onClick={() => toggleBasketCode(s.code)}
                    >
                      {s.name} ({s.code})
                    </button>
                  );
                })}
              </div>
              {symbols.length < 2 && (
                <p className="ac-preview-note" role="status">
                  다종목 비교를 위해 로컬 저장 일봉 종목이 2종 이상 필요합니다.
                </p>
              )}
            </div>
          )}

          {previewError && (
            <div className="ac-banner tone-warn" role="status">
              <span>{previewError}</span>
            </div>
          )}
        </div>
      )}

      {/* 4. 차트 본체 (단일 15종 vs 다종목 5종 자동 선택) */}
      {builtModelResult.buildError ? (
        <div className="ac-banner tone-warn" role="status">
          <span>{builtModelResult.buildError}</span>
        </div>
      ) : builtModelResult.model?.kind === 'multi_asset_allocation' ? (
        <PortfolioAnalystChart
          model={builtModelResult.model}
          compact={compact}
          modeBadgeText={
            mode === 'textbook_synthetic'
              ? '교과서 원리 도해 (결정론 바스켓)'
              : previewLoading
                ? '로컬 종목 정렬 중…'
                : `실제 KRX 바스켓 (${builtModelResult.model.dates.length} 공통 거래일)`
          }
        />
      ) : builtModelResult.model?.kind === 'single_symbol' ? (
        <AnalystChartWorkbench
          model={builtModelResult.model}
          timeframe="daily"
          dailyMeta={dailyMeta}
          dailyLoading={mode === 'local_preview' && previewLoading}
          dailyError={mode === 'local_preview' ? previewError : null}
          onRetryDaily={() => setReloadNonce(n => n + 1)}
          intradayLoading={false}
          intradayError={null}
          intradayCooldownActive={false}
          candidate={null}
          position={null}
          compact={compact}
          showTimeframeTabs={false}
          showRefreshButton={mode === 'local_preview'}
          hidePaperMeta={mode === 'textbook_synthetic'}
          modeBadgeText={
            mode === 'textbook_synthetic'
              ? '교과서 원리 도해 (실제 수식 시뮬레이션)'
              : '실제 KRX 종목 미리보기'
          }
        />
      ) : null}

      {/* 5. 애널리스트 차트 판독 요약 (파라미터·방어·시뮬레이션 결과, 상단 규칙 안내 원문 중복 방지) */}
      <dl className="ac-visualizer-summary" data-testid="visualizer-analyst-summary">
        <div>
          <dt>적용 파라미터</dt>
          <dd>{summary.paramImpact}</dd>
        </div>
        <div>
          <dt>방어·사이징</dt>
          <dd>{summary.guardrailSummary}</dd>
        </div>
        <div>
          <dt>시뮬레이션 판독</dt>
          <dd>{chartReadingSummary}</dd>
        </div>
      </dl>
    </section>
  );
}
