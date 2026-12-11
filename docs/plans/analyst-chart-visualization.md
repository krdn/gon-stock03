# 애널리스트형 통합 차트 시각화 Phase 1·2·3 설계 스펙

- **대상 저장소**: `krdn/gon-stock03`
- **선행 의도 문서**: [`docs/intent/analyst-chart-visualization.md`](../intent/analyst-chart-visualization.md)
- **추적 항목**: `Orchestrator-Item: #558` · `decision-arbiter` `gon-stock03-item558-analyst-charts-v1` (`UNANIMOUS_2`, `opt1`)

---

## 1. 3-Phase PR 로드맵

| 단계 | 범위 | 핵심 산출물 | 상태 |
| --- | --- | --- | --- |
| **Phase 1 (PR #445)** | 공용 코어 + 읽기 API + `/paper` | `shared/analyst-chart/`(`contract.ts`, `indicators.ts`, `layout.ts`, `builder.ts`, `fixtures.ts`) · `server/confirmed-bars.ts` · `server/chart-data.ts` (`GET /api/chart/symbol`, `/api/chart/symbols`) · `src/components/charts/`(`AnalystChartWorkbench.tsx`, `AnalystChartCanvas.tsx`, `AnalystChartModal.tsx`, `ChartErrorBoundary.tsx`, `PaperAnalystChartSection.tsx`) · `tests/analyst-chart-core.test.ts`, `tests/chart-data-api.test.ts`, `tests/browser/paper-analyst-chart.spec.ts` | **완료** |
| **Phase 2 (PR #446)** | `/strategies` · 연구 게놈 · 다종목 비중 | `shared/analyst-chart/strategy-scenarios.ts` · `strategy-builder.ts` (단일 15종 + 다종목 5종 총 20종) · `src/components/charts/StrategyAnalystVisualizer.tsx`, `StrategyAnalystVisualizerBody.tsx`, `PortfolioAnalystChart.tsx` · `RuleConfigSection.tsx` / `StrategyCard.tsx` / `GenomesTab.tsx` 통합 · `tests/browser/strategies-analyst-chart.spec.ts` | **완료** |
| **Phase 3 (본 PR)** | `/backtest` 결과 시각화 + Phase 2 이월 정리 | `shared/analyst-chart/backtest-builder.ts` (`buildSingleBacktestAnalystChart` · `buildPortfolioBacktestAnalystChart` · `buildDemoBacktestAnalystChart` · 메타 연동 번들) · `src/components/charts/BacktestAnalystChartSection.tsx`, `BacktestAnalystChartBody.tsx` · `StoredBacktest.tsx` / `DemoBacktest.tsx` / `BacktestShared.tsx` (`<Trades>`·`<Rebalances>` 양방향 복기) · `tests/analyst-chart-backtest.test.ts`, `tests/browser/backtest-analyst-chart.spec.ts` | **완료** |

---

## 2. `shared/analyst-chart/` 순수 결정론 코어 & 계약 `v1`

- **의존성 경계**: React · DOM · `lightweight-charts` import **0건**. 브라우저와 Node `tsx --test` 양쪽에서 동일하게 실행된다.
- **수식 단일 진실 원천**: `shared/indicators.ts`(`sma`, `ema`, `bollinger`, `rollingHighest`, `rollingLowest`, `rsi`, `macd`, `dmi`, `atr`, `averageVolume`), `shared/strategy-rules.ts`(`STRATEGY_CATALOG`, `evaluateClose`, `warmup`), `shared/portfolio-rules.ts`(`PORTFOLIO_CATALOG`, `portfolioWarmup`, `targetWeights`)를 직접 재사용한다.

### 2.1 판별 유니온 스키마 (`schemaVersion: 'analyst-chart/v1'`)

1. **`SingleSymbolAnalystChartModel` (`kind: 'single_symbol'`)**:
   - 메타: `schemaVersion`, `kind: 'single_symbol'`, `code`, `name`, `timeframe: 'daily' | 'intraday'`, `sourceMode` (`'live_paper' | 'textbook_synthetic' | 'local_preview' | 'backtest_experiment'`)
   - 시계열: `candles` (일봉 `YYYY-MM-DD` / 분봉 KST ISO 타임스탬프), `lineSeries` (`pane: 'price' | 'volume' | 'oscillator'`, `kind?: 'line' | 'histogram'`, `lineStyle?: 'solid' | 'dashed' | 'dotted'`)
   - 주석: `markers` (`arrowUp` / `arrowDown` / `circle`), `priceLines` (`entry`, `avg_cost`, `stop_loss`, `chandelier_stop`, `take_profit`, `current`, `reference`), `zones` (`squeeze`, `oversold`, `holding_profit`, `holding_loss`, `breakout`, `caution`), `callouts` (`step: 1..N`, `anchor: 'above' | 'below'`), `briefingSteps`
   - 진단: `positionDiagnosis` (`stageLabel`, `headline`, `currentPrice`, `entryTriggerPrice`, `avgEntryPrice`, `stopPrice`, `chandelierStopPrice`, `effectiveStopPrice`, `takeProfitPrice`, `distanceToEntryPct`, `distanceToStopPct`, `distanceToTakeProfitPct`, `riskRewardRatio`, `strategyTags`)
2. **`MultiAssetAllocationAnalystChartModel` (`kind: 'multi_asset_allocation'`)**:
   - 메타: `schemaVersion`, `kind: 'multi_asset_allocation'`, `sourceMode`, `title`, `dates`
   - 다중 자산·비중: `multiLegSeries` (정규화 지수 100 기준 시계열), `weightSteps` (`date`, `signalDate?`, `reason`, `weights`), `callouts`, `briefingSteps`

### 2.2 SignalBook 사유 파서 및 말풍선 겹침 회피 (`resolveCalloutLayout`)

- `SignalBook` 후보의 `reasons` 문자열(`[돌파:donchian_breakout]`, `[수축:bollinger_squeeze]`, `[추세:ma_crossover]`, `[추세:macd_momentum]`, `[추세:adx_dmi_trend]`, `[수축:ttm_squeeze]`, `[회귀:rsi2_pullback]`, `[수축:bollinger_percent_b]`, `[회귀:bollinger_percent_b]`, `[회귀:disparity_reversion]`, `[돌파:morning_20d]`, `[돌파:low_volume_pullback]`, `[회귀:low_volume_pullback]` 등)을 결정론적으로 파싱해 실제 작용한 지표선·보조지표 패널·`①②③` 말풍선·브리핑 단계를 생성한다.
- `resolveCalloutLayout(items, bounds)`는 픽셀 좌표 `(x, y)`와 박스 `(width, height)`, 차트 플롯 영역 `(plotWidth, plotHeight)`을 받아:
  - `x === null || y === null` 또는 플롯 범위 밖 좌표는 `visible: false`로 필터링하고,
  - 가시 말풍선 간 AABB 겹침을 수직 레인 전환 및 수평 클램프로 결정론적으로 해소한다.

---

## 3. 읽기 전용 일봉 & 체결 마커 API 명세

### 3.1 엔드포인트 & 입력 검증 (`Zod strict`)

| 경로 | 메서드 | 쿼리 검증 | 응답 헤더 | 비고 |
| --- | --- | --- | --- | --- |
| `GET /api/chart/symbol` | `GET` 전용 (타 메서드 `405`) | `code`: `/^[0-9A-Z]{6}$/`, `limit`: 생략 시 `250`, 정수 `1..1000` (`>1000`은 `400`). 알 수 없는 키·빈 세그먼트·중복 키 `400` | `Cache-Control: no-store`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` | SQLite 쓰기 0건, KIS REST 0건 |
| `GET /api/chart/symbols` | `GET` 전용 (타 메서드 `405`) | 쿼리 키 일절 불가(`strict`, 알 수 없는 키 `400`) | 동일 | 로컬 확정 일봉 보유 종목 요약 |

### 3.2 공용 일봉 선택 규칙 (`server/confirmed-bars.ts`) & KST 기준일 정책

- `server/autopilot/signal-book.ts`의 `loadConfirmedPriorBars` 내부 날짜 정규화(`normalizeCanonicalBarDate`), OHLCV 검증 및 동일 날짜 상이 OHLCV 충돌 Fail-Closed 거부(`sanitizeConfirmedBars`), 최신 확정일 → 장기 시계열 우선 선택 규칙(`shouldReplaceConfirmedSeries`)을 `server/confirmed-bars.ts`로 추출해 `SignalBook`과 `/api/chart/symbol`이 동일 구현을 공유한다.
- **KST 기준일 정책**:
  - 정규장 개장 전 또는 진행 중(`now < close`): 직전 확정봉(`bar.date < kstToday`, `barScope: 'prior_confirmed'`, `includesSessionDate: false`).
  - 장 마감 이후 또는 휴장일이며, `daily_runs`에 당일(`to >= kstToday`, `adjustment === 'raw'`, `quality.state === 'passed'`, `coverageComplete`, `status.complete`) 확정봉이 존재할 때: 당일 확정봉까지 포함(`barScope: 'confirmed_latest'`, `includesSessionDate: true`).
  - 미수집·충돌 시 합성 데이터로 절대 대체하지 않으며(`synthetic-regime-benchmark` 혼입 금지) `bars: []`, `reason: 'not_collected' | 'conflict'`를 반환한다.
  - `unadjustedSplitWarning`: `barCount >= 200` 또는 `bars`가 복수 연도에 걸칠 경우 `true`.
  - `signalBookAligned`: 현재 `SignalBook` 대상 종목의 `asOfDate`와 마지막 봉이 일치하거나, `confirmed_latest`에서 장후 추가 확정봉 1일만 앞선 경우 `true`.

### 3.3 체결 마커(`fills`) 계좌 스코핑 · 민감 정보 차단

- 서버 현재 활성 모의 계좌(`configured === true && mode === 'paper' && accountFingerprint`)로만 스코핑하며, 클라이언트 쿼리에서 계좌 식별 파라미터를 받지 않는다.
- **`store.brokerExecutions()` 무인자 호출 금지**: 미연결·비모의·`accountFingerprint` 부재 시 즉시 `fills: []` Fail-Closed 반환.
- **단가 정합성**: 누적 `derived_avg_price` 미사용, 체결 델타 `delta_filled_amt_won / delta_filled_qty` 산출(`delta_filled_qty <= 0` 행 제외).
- **화이트리스트 DTO (7필드)**: `{ tradeDate, side, price, qty, strategyId, signalSource, observedAt }` (`observedAt`은 KST `+09:00` ISO 문자열). `accountFingerprint`, `requestId`, `brokerId`, `originalBrokerId`, `organization`, `orderPrice`, `derivedAvgPrice` 등은 절대 직렬화하지 않는다.

---

## 4. `lightweight-charts@5.4.0` 동적 청크 & 어노테이션 오버레이

- **번들 분리**: `PaperAnalystChartSection`이 `React.lazy(() => import('./AnalystChartWorkbench'))`를 사용해 `lightweight-charts` 본체를 별도 동적 청크로 분리한다(`src/App.tsx` 및 타 라우트 초기 청크 오염 차단).
- **차트 설정**: v5 API(`createChart`, `CandlestickSeries`, `LineSeries`, `HistogramSeries`, `createSeriesMarkers`, `createPriceLine`, 멀티페인), `layout: { attributionLogo: false }`, 양봉 `#dc2626` / 음봉 `#2563eb`, 일봉 `YYYY-MM-DD` 비즈니스데이 문자열, 분봉 KST `HH:mm` 포매터, React 19 `StrictMode` cleanup 완전 해제.
- **라이선스 고지 (`Apache-2.0 NOTICE`)**: 차트 하단/도움말 영역에 `TradingView Lightweight Charts™ · Copyright 2023 TradingView, Inc. · Licensed under Apache-2.0` 고지를 상시 표기한다.
- **어노테이션 오버레이 & DOM 미러링**: `subscribeVisibleLogicalRangeChange` + `ResizeObserver` + rAF 스로틀로 좌표를 동기화해 `zones`·`callouts`(`resolveCalloutLayout` 겹침 회피, 화면 밖 `null` 미렌더)를 표시하고, `data-testid`와 `role="region"` DOM 미러링을 통해 차트 말풍선 ↔ 브리핑 카드 양방향 클릭·호버 하이라이트를 제공한다.

---

## 5. `/paper` 관제판 통합 & 비간섭 불변식

- `PaperAutopilotCockpit` 내부에 `ChartErrorBoundary`로 감싼 `PaperAnalystChartSection`을 상시 배치한다.
- 기본 선택 종목: `positions[0]?.code ?? candidates[0]?.code ?? null`. `candidates`·`positions` 테이블 행 클릭 및 `Enter`/`Space` 키 선택 시 스크롤 점프 없이 즉시 전환된다.
- **시간축 전환**: `일봉` 탭(기본)은 `GET /api/chart/symbol`만 1회 호출(KIS API 0건, 주기 폴링 0건). `장중 분봉` 탭 클릭 시에만 `POST /api/kis/intraday`를 single-flight(`AbortController` + 시퀀스 토큰 + 3초 쿨다운)로 호출하며 오류는 차트 패널 내부 배너로만 격리한다. 종목 전환 시 즉시 `일봉` 복귀 및 진행 중 요청을 취소한다.

---

## 6. Phase 2(`/strategies`) & Phase 3(`/backtest`) 통합 명세

- **`/strategies` (Phase 2)**:
  - `StrategyAnalystVisualizer` (`React.lazy` → `StrategyAnalystVisualizerBody`)가 `원리 도해 (교과서 패턴)`(네트워크 0건)과 `실제 KRX 종목 미리보기`(`GET /api/chart/symbols`, `GET /api/chart/symbol`) 전환을 제공한다.
  - 운영 단일 11종 + P1 알파 3종 + 앙상블 1종 + 다종목 5종(총 20종)을 단일 진실 원천(`shared/strategy-rules.ts`, `shared/quant/signals.ts`, `shared/portfolio-rules.ts`)으로 시뮬레이션하고, 변동성 돌파 다음 봉 시가 청산 및 가드레일(`stop_pct`·`trailing_chandelier`·`stop_atr`·`time_stop`) 독립 평가를 일치시켰다.
- **`/backtest` (Phase 3)**:
  - `shared/analyst-chart/backtest-builder.ts`가 저장 일봉(`v1` SMA · `v2` 11종 + 오버레이 · `v3` 다종목 자산배분)과 `DEMO 합성` 종가 백테스트 결과를 `analyst-chart/v1`로 변환한다(3개년 1,000봉+ O(N) Wilder ATR 샹들리에 대응, `v3` `weightSteps`는 저장 `rebalances` 1:1 일치).
  - `BacktestAnalystChartSection` (`ChartErrorBoundary` + `React.lazy` → `BacktestAnalystChartBody`)이 기존 자산 곡선·재현 검증(`replay`)·거래/리밸런싱 표를 보존한 채 상단에 통합 차트를 렌더링하며, `<Trades>`·`<Rebalances>` 행 클릭/키보드(`Enter`/`Space`)와 차트 말풍선·브리핑·비중 막대가 양방향 동기화된다.
  - **검증 테스트**: 단위(`tests/analyst-chart-core.test.ts`, `tests/analyst-chart-backtest.test.ts`, `tests/chart-data-api.test.ts`) 및 격리 E2E(`tests/browser/paper-analyst-chart.spec.ts`, `tests/browser/strategies-analyst-chart.spec.ts`, `tests/browser/backtest-analyst-chart.spec.ts`).
