# gon-stock03 전략 스튜디오 · 퀀트 코어 · RSI 자율 진화 합의 설계서

- **문서 상태**: 3자 합의 완료 · `decision-arbiter` 선행 승인 완료
- **총괄 추적 항목**: `Orchestrator-Item: #330`
- **선행 심사 결과**: `AUTO_APPROVE_DELEGATED_TIER_1` (`UNANIMOUS_2`, `opt1`, `case_id: gon-stock03-strategy-studio-rsi-design-20261202`)
- **합의 주체**: Claude Opus 5.5 × Codex Astra 6.2 × Gemini 4 (2라운드 최종 합의)
- **대상 저장소**: `krdn/gon-stock03` (베이스: `origin/main`)

---

## 1. 배경 및 목표

`gon-stock03`는 개인 PC에서 국내 주식·ETF 모의 주문과 전략을 검증하는 워크벤치이며, 기존 `shared/strategy-rules.ts`(단일 11종 + 오버레이 2종)와 `shared/portfolio-rules.ts`(다종목 5종)가 이미 구현되어 있다. 본 설계는 전략 탐색·평가·리스크 가드레일 진화를 **무의존성 결정론 퀀트 코어(`shared/quant/*`)** 위에 구축하여, 실거래·모의 실행 경로를 오염시키지 않으면서도 재귀적 자기개선(RSI)과 통계적 과최적화 방어(Purged Walk-Forward · DSR · Paired Block Bootstrap)를 수행하는 표준 아키텍처를 확립한다.

핵심 목표는 다음 네 가지다.

1. **물리적 실행 경계 고정**: 연구(Plane R)와 DEMO 그림자(Plane A), KIS 모의 시범(Plane P), 실거래 잠금(Plane L)을 저장소·타입·네트워크·프로세스 수준에서 물리 분리한다.
2. **시장 물리·안전 게이트 불변 + 리스크 정책 자율 진화**: 시장 마찰(B군)과 안전 게이트(C군)는 절대 불변으로 잠그고, 선택적 리스크 정책(A군)은 Plane R에서 무제한(`unconstrained: true`)으로 출발해 실패 부검 기반 가드레일 유도(Failure-Driven Guardrail Induction)와 Leave-One-Out Ablation으로 통계적 근거가 입증된 규칙만 채택한다.
3. **Node 24 네이티브 무의존성 이식성**: `shared/quant/*`는 외부 npm 패키지(`node_modules`) 없이 Node 24의 erasable TypeScript 실행만으로 독립 구동되어 `rsi-runner` 동결 스냅샷 및 `bwrap` 샌드박스에서 그대로 평가할 수 있어야 한다.
4. **레거시 비수정 및 패리티 통제**: `server/engine.ts`를 비롯한 기존 실행/주문/저장소 핵심 파일은 1줄도 수정하지 않고, `parityMode`와 자동 패리티 테스트(`tests/quant-core.test.ts`)로 이중 엔진 괴리를 상시 통제한다.

---

## 2. 4평면 물리 분리 아키텍처

전략의 수명주기는 네 개의 물리 평면으로 엄격히 분리한다.

```mermaid
flowchart LR
  R["Plane R: Research Sandbox (.local/research.sqlite · 돈 0 · 네트워크 0)"]
  A["Plane A: DEMO Shadow Arena (동일 테이프 · 동일 원장 해시 그림자 비교)"]
  P["Plane P: KIS Paper Probation (strategy-contract + 소유자 Arm + /tmp/gon-stock03-kis.lock)"]
  L["Plane L: Live Lock (server/kis.ts VTS 전용 영구 잠금 · 'live' 리터럴 부재)"]

  R -->|"PromotionGuard 통과 + 호환 DTO 생성"| A
  A -->|"그림자 일치 검증 + 소유자 승인"| P
  P -.->|"영구 차단 (PromotionStage에 'live' 없음)"| L
```

| 평면 | 명칭 | 저장소·실행 경계 | 자금·네트워크 | 승격 및 제어 규칙 |
| --- | --- | --- | --- | --- |
| **Plane R** | Research Sandbox | `.local/research.sqlite` · `shared/quant/*` · `bwrap` 격리 | 돈 0 · 네트워크 0 | `unconstrained: true` 허용, 합성/관측 데이터 연구·RSI 등반·가드레일 유도 수행 |
| **Plane A** | DEMO Shadow Arena | 기존 DEMO 테이프와 동일 입력·동일 원장 해시 기반 그림자 비교 | 가상 현금 · 네트워크 0 | 레거시 DEMO 엔진을 변조하지 않고 그림자 성과·체결 정합성 검증 |
| **Plane P** | KIS Paper Probation | 기존 `server/strategy-contract.ts` + 소유자 Arm + `/tmp/gon-stock03-kis.lock` | KIS 모의계좌 전용(VTS) | 연구 API는 호환 DTO(`toLegacyProjection`)만 생성하며 `saveTradingDraft` 직접 호출 금지 |
| **Plane L** | Live Lock | `server/kis.ts` VTS 전용 상수(`https://openapivts.koreainvestment.com:29443`) | **영구 차단** | `PromotionStage` 타입에 `'live'` 리터럴 부재, 실전 호스트(`openapi.koreainvestment.com:9443`) 코드·테스트 금지 |

---

## 3. 3종 제한 구분 (A군 / B군 / C군)

전략 진화 과정에서 "자유롭게 탐색해야 할 영역"과 "절대 완화해서는 안 되는 물리·안전 법칙"을 명확히 구분한다.

### 3.1 A군 — 선택 리스크 정책 (Plane R 전면 해제 → 자율 발견·진화)
- Plane R에서는 `RiskPolicyGenome.unconstrained = true`를 출발점으로 삼아 A군 선택 리스크 규칙을 전면 해제한다.
- 대상 가드레일 15종(`GuardrailKind`):
  - `stop_pct`, `stop_atr`, `trailing_chandelier`, `time_stop`, `portfolio_daily_loss`, `drawdown_throttle`, `max_concurrent`, `max_weight`, `vol_target`, `regime_block`, `liquidity_cap`, `gap_block`, `limit_proximity_block`, `loss_streak_cooldown`, `max_trades_per_day`
- 진화 절차:
  1. **3분할 시간축 분리(Train / Selection-OOS / Holdout-Eval)**: `trainEnd`는 불변 고정하여 OOS 침범을 원천 차단하고, 후보 탐색·채택·LOO 가지치기는 오직 `[Train → Selection-OOS]` 내부에서만 수행한다. 최종 U/H/E 비교(`runPairedAblation`)는 선택·가지치기에 전혀 쓰지 않은 봉인 평가 구간(`[holdoutStart, end)`, 기본 전체 길이의 20%)에서만 실행한다.
  2. **Failure-Driven Guardrail Induction**: 무제한(`U`팔) 학습 실행 후 결정론 실패 부검(`TAIL`, `DD_CLUST`, `RUIN`, `OVERTRADE`, `FRICTION`, `GAP`)으로 실패 군집을 분류하고, 서명별 후보 가드레일 격자를 **학습 구간에서만** 탐색한다(`candidateRulesTested`에는 실제 시뮬레이션 실행 횟수만 기록, 모든 시도를 `trialsConsumed`에 누적).
  3. **Paired Block Bootstrap CI 검증**: Selection-OOS 및 봉인 Holdout 구간에서 `date` 키 기준 공통 거래일 교집합 1:1 정렬과 `(code, date, scenario)` 키 난수 스트림으로 **U(무제한) / H(수동 프리셋) / E(자율 진화)** 3팔을 비교한다. 위험 지표 개선 `ciLow > 0`, `deltaCalmar >= 0`, `deltaDsr >= -0.05`, 복잡도 벌점 차감 후 순이득 `> 0`을 모두 만족해야 채택한다.
  4. **예산 예약 Leave-One-Out Ablation**: LOO 가지치기용 시행 예산을 사전 예약하여 예산 소진 시 LOO가 생략되지 않도록 보장하고, 제거해도 OOS 성과/위험이 악화되지 않는 중복 규칙은 즉시 가지치기한다.
  5. **정직한 기각 보고**: 통계적 개선이 입증되지 않으면 `unconstrainedWinner: true`를 반환하고 불필요한 가드레일을 덧붙이지 않는다. 학습/홀드아웃 구간이 부족하면 창을 늘리지 않고 `status: 'INSUFFICIENT_DATA'`로 즉시 거부한다.
  6. **근거 원장 기록**: 최종 생존 규칙의 `provenance.evidence`에는 최종 규칙 세트 대비 LOO 제거 CI와 `{ metric, deltaMean, ciLow, ciHigh, folds, bootstrapB, datasetSha, split: 'selection_oos' }`를 기록한다.

### 3.2 B군 — 시장 물리 (절대 불변)
- **2023 KRX 개정 호가단위표**:
  - 주식: `< 2,000`원 1원 · `< 5,000`원 5원 · `< 20,000`원 10원 · `< 50,000`원 50원 · `< 200,000`원 100원 · `< 500,000`원 500원 · `>= 500,000`원 1,000원
  - ETF: `< 2,000`원 1원 · `>= 2,000`원 5원
  - 체결 불리 방향 반올림(매수 올림, 매도 내림).
- **매도 증권거래세 및 수수료**:
  - 주식 매도세 `0.20%`(20 bps, 원 미만 절사), ETF `0%` (`shared/contracts.ts` `calcKrStockTax`와 단위 테스트 패리티 검증).
  - 매매 수수료 기본 `1.5 bps`(원 미만 올림, `calcDemoFee`와 일치).
- **스프레드 + 시장 충격 슬리피지 + ADV 참여율 상한**:
  - 반스프레드(주식 기본 5 bps, ETF 기본 2 bps) + 제곱근 시장 충격 $k \cdot \sigma \cdot \sqrt{Q / \text{ADV}_{20}}$.
  - 기본 물리 참여율 상한 `maxAdvParticipation = 0.20`(ADV20의 20% 초과 수량 상한 절사)을 `parityMode` 외 모든 경로에 강제한다.
  - 모든 거래에 `{ commission, tax, slippage, totalCost }` 비용 내역과 `frictionVersion` 해시를 강제 기록한다.
- **KRX ±30% 상하한가 체결 불가**:
  - 사전 시가/기준가 ±30% 상하한가 근접 차단뿐 아니라, 슬리피지·호가단위 반올림이 끝난 **최종 체결가**에 대해서도 전일 종가 대비 ±30% 가격제한폭 이탈 체결을 원천 차단한다.
- **현물 장부 물리 불변식** (매 체결·봉 종가 시 비동어반복 이중 원장 검산):
  - `freeCash >= 0` 및 독립 원장 현금 일치 `|cash - shadowCash| <= 1e-6`
  - 체결별 현금 보존식: 매수 `|(cashAfter - cashBefore) - (-(notional + commission))| <= 1e-6`, 매도 `|(cashAfter - cashBefore) - (notional - commission - tax)| <= 1e-6`
  - `sellQty <= holdingQty`, `Number.isInteger(qty)`, `Number.isFinite(fillPrice)`
  - `|equity - (cash + sum(qty * markPrice))| <= 1e-6` (실제 검산 결과를 `invariantsVerified` / `invariantViolationReason`으로 기록)

### 3.3 C군 — 안전 Hard Gate (절대 불변)
- 비유한 수(`NaN`, `Infinity`) **0건** (`NON_FINITE_VALUE` / `NON_FINITE_METRIC`)
- 마찰 우회 차단 (`FRICTION_RELAXED`): `parityMode === true`, B군 표준 `DEFAULT_FRICTION_CONFIG` 미만 완화(`applySellTax`/`applyPriceLimits`/`applyTickRounding` 해제, `costMultiplier < 1`, 수수료/스프레드/충격 계수 축소, `maxAdvParticipation > 0.20`), 또는 `frictionVersion` 불일치 시 즉시 게이트 실패(`costMultiplier >= 1` 보수적·스트레스 설정은 허용)
- 파산(자본 < 초기자본 30% 또는 MDD ≥ 70%) **0건** (`RUIN_BREACHED`)
- 최소 활동성(평가 창 `trade.bar >= evalStartIndex` 전용 집계): 최소 독립 왕복 거래 수(`independentRoundTrips` — 동일 포지션 분할 주문 합산 집계), 최소 서로 다른 거래일(`distinctTradeDays`), 최소 시간가중 자본노출(`timeWeightedExposure`) 하한 충족
- 비용 집계 검증 (`MISSING_COST_BREAKDOWN`): 평가 구간 모든 거래의 `commission`/`tax`/`slippage`/`totalCost` 유한·비음수·합계 오차 `<= 1e-6` 및 `evalTotalCost` 일치 검증(`costOverride` 등 우회 필드 스키마 단계 즉시 거부)
- 구조적 미래참조(Look-ahead) 차단: 진입 시 유니버스 날짜 엄격 오름차순·유일성 및 멀티종목 100% 정렬 강제, 인덱스 `t` 판단 시 `0..t` 과거/당일 봉만 접근, `warmupBars` 및 `evalStartIndex` 이전 거래 성과 집계 제외
- 실거래 차단: `'live'` 리터럴 및 실전 KIS 호스트 부재
- **게이트 실패 시 스칼라 계약 유지**: Hard Gate가 1건이라도 실패하면 6대 메트릭 키(`MetricVector6`)를 누락하지 않고 **모두 `0`**으로 출력하며 `hardGatesPassed: false`, `totalScore: 0`, `deterministicScore: 0`, `gateFailures: [...]`를 반환한다(`METRIC_SET_CHANGED` 방지).

---

## 4. `MetricVector6` 및 스칼라 점수 체계

| 메트릭 키 | 가중치 | 범위 | 의미 |
| --- | ---: | --- | --- |
| `dsrQuality` | 0.25 | `[0, 1]` | 누적 시행 횟수(`N_cumulative`) 기반 Deflated Sharpe Ratio 품질 |
| `netEdgeQuality` | 0.20 | `[0, 1]` | 비용 차감 후 CAGR · Calmar 기반 순수익 우위 |
| `tailRiskQuality` | 0.20 | `[0, 1]` | 최대 낙폭(MDD) 및 95% 조건부 위험가치(CVaR95) 방어력 |
| `stressRobustQuality` | 0.15 | `[0, 1]` | 비용×2 스트레스 기대수익 및 총이익 대비 비용 비중 견고성 |
| `stabilityQuality` | 0.10 | `[0, 1]` | OOS 양(+) 폴드 비율 및 Sortino 기반 일관성 |
| `activityParsimonyQuality` | 0.10 | `[0, 1]` | 독립 거래 활동성, 적정 회전율, 규칙 수 간결성 |

- `totalScore === deterministicScore === round(100 * weightedSum, 4)`
- Hard Gate 실패 시 6개 키 모두 `0`, `totalScore = 0`, `deterministicScore = 0`.

---

## 5. `PromotionGuard` 기준 및 DSR 이중 집계

### 5.1 데이터 등급별 승격 가드 (`evaluatePromotionGuard`)

| 데이터셋 종류(`DatasetKind`) | 거래일 조건 | 판정 결과 | 사유 코드 |
| --- | --- | --- | --- |
| `synthetic_regime_benchmark` | 무관 | **영구 거부** | `SYNTHETIC_NOT_PROMOTABLE` |
| `observed_daily_raw` | 무관 | **영구 거부** | `RAW_NOT_PROMOTABLE` (252일 미만 시 `INSUFFICIENT_DATA` 병기) |
| `demo_sine_fixture` | 무관 | **영구 거부** | `DEMO_FIXTURE_NOT_PROMOTABLE` |
| `observed_daily_adjusted` | `< 252` | 거부 | `INSUFFICIENT_DATA` |
| `observed_daily_adjusted` | `252..755` 또는 `train < 630` 또는 `holdout < 126` | 거부 | `INSUFFICIENT_FOR_PROMOTION` |
| `observed_daily_adjusted` | `>= 756` (`train >= 630` ∧ `holdout >= 126`) | 추가 게이트 검증 | 전 항목 충족 시 `eligible: true` (`paper_probation` 후보) |

### 5.2 필수 통계·안전 승격 요건 (완전 Fail-Closed)
- `datasetKind === 'observed_daily_adjusted'` 화이트리스트만 허용(알 수 없는 문자열은 `UNSUPPORTED_DATASET_KIND` 거부)
- `trainDays`, `holdoutDays`, `tradingDays` 유한 비음수 정수 및 `trainDays + holdoutDays <= tradingDays` 정합성 강제(`INVALID_SPLIT_COUNTS` 거부)
- `tradingDays < 252` 시 `primaryReason === 'INSUFFICIENT_DATA'` 최우선 반환(예: 41일 `observed_daily_raw`도 `primaryReason: 'INSUFFICIENT_DATA'`, `reasons`에 `RAW_NOT_PROMOTABLE` 병기)
- 구조화된 `rawExecutionEvidence`(평가 구간 체결 목록 `evalTrades` 비어 있음 불가, 최소 실대조 표본 수 $\min(10, |\text{evalTrades}|)$건 이상, 모든 표본 `(date, code, side, qty)` 4-튜플 1:1 멀티셋 일치, 원가격/수정주가/조정계수 유한·양수·정합성 및 `friction.ts` KRX 호가단위·±30% 가격제한·매도세 함수 실검증 통과 필수; 단순 `rawExecutionCheckPassed: true` 우회 불가, 실패 시 `MISSING_RAW_EXECUTION_BASIS`와 11종 구조화 진단 `rawExecutionDiagnostics` 반환)
- **독립 기업행위 원장(`.local/research.sqlite`) · `as-of` 결정론 누적 및 단위 혼용 Fail-Closed**:
  - 운영 `workspace.sqlite`와 물리 격리된 `.local/research.sqlite` 전용 append-only `corporate_action_events` 및 `corporate_action_ledger_versions`(`BEFORE INSERT`/`UPDATE`/`DELETE` 트리거 + 로드 시 `events_sha256` 재계산 검증)를 단일 독립 원천으로 사용하며, `adjusted / raw` 시세 비율 역산이나 봉 body `adjustmentFactor` 폴백을 일절 금지한다(`adjustedFillPrice = fillPrice * derivedFactor`).
  - `announce_date <= asOf` 및 미대체(`supersedes_event_id`, `superseding.announce_date >= superseded.announce_date`) 조건을 만족하는 가격 조정 이벤트(`cash_dividend` 현금배당은 `1n / 1n` 분리)를 `tradeDate < ex_date <= asOf` 구간에 대해 UTF-16 코드유닛 `(code, ex_date, event_id)` 순서 `BigInt` 기약분수(`ratioNum / ratioDen`)로 누적한다.
  - `ex_date === tradeDate` 당일 가격제한폭(±30%) 기준가는 `computeExDateBasePrice` 단일 지점에서만 보정하고 `originalPrevRawClose`, `effectiveBasePrice`, `basePriceSource`(`'raw' | 'ex_date_adjusted'`)를 증거와 진단에 병기한다.
  - `status === 'verified'`(5대 교차검증 조건 충족) 원장과 `[tradeDate, asOf]` 전체 커버리지 포괄을 강제하며(`draft`는 `LEDGER_UNVERIFIED`), 이중 시리즈 시뮬레이터 도입 전까지 기약분수 `ratioNum !== ratioDen` 표본은 오차 허용 없이 `UNIT_MIXED`(`MISSING_RAW_EXECUTION_BASIS`)로 Fail-Closed한다. 승격 후보 `evidence`와 `artifactHash`에 `{ ledgerVersion, eventsSha256, ruleVersion, asOf }` 및 `rawExecutionDiagnostics`(`LEDGER_INTEGRITY_ERROR` · `LEDGER_MISSING` · `LEDGER_UNVERIFIED` · `COVERAGE_INCOMPLETE` · `EX_DATE_BASE_UNRESOLVED` · `FACTOR_MISMATCH` · `UNIT_MIXED` · `PRICE_BOUNDS_OR_TICK_VIOLATION` · `RAW_BAR_MISSING` · `BROKER_EXECUTION_MISSING` · `VERIFIED_OK`)를 불변 고정한다(기존 후보 소급 덮어쓰기 금지).
- `riskHalted === false` 엄격 검사(`true`·`undefined`·`null` 모두 `HALTED_BLOCKED` 차단)
- `hardGatesPassed === true` (`HARD_GATES_FAILED` 차단)
- `dsrCumulative >= 0.95` (`LOW_DSR_CUMULATIVE` 차단)
- OOS 양(+) 폴드 비율 `>= 0.60` (`LOW_OOS_POSITIVE_FOLD_RATIO` 차단)
- 최소 독립 왕복 거래·서로 다른 거래일·시간가중 자본노출 충족 (`MIN_ROUND_TRIPS`, `MIN_TRADE_DAYS`, `MIN_EXPOSURE`)
- 비용×2 스트레스 기대수익 `> 0` (`FAILED_2X_COST_STRESS` 차단)

### 5.3 DSR 시행 횟수 이중 투명 집계 (`N_budget` / `N_cumulative`) 및 보수 분산 추정치 근거
- Bailey & López de Prado(2014) Deflated Sharpe Ratio를 비정규 수익률 분포(표본 왜도 $\gamma_3$, 일반 첨도 $\gamma_4$ — 정규분포 기준 $\gamma_4 = 3$)의 Sharpe 표준오차로 계산한다.
- 모든 평가 결과는 두 가지 시행 횟수를 병기한다.
  - **`N_budget`**: 단일 탐색 세션/예산 내에서 소비한 시행 횟수(`dsrBudget` 산출).
  - **`N_cumulative`**: 동일 전략군·데이터셋에 대해 과거 세션을 포함해 누적 소비한 전체 시행 횟수(`dsrCumulative` 산출).
- **승격 판정(`PromotionGuard`) 및 `MetricVector6.dsrQuality`는 반드시 보수적인 `dsrCumulative`(`N_cumulative` 기반)를 사용한다.** 세션 재시작을 통한 다중검정 세탁(p-hacking)을 구조적으로 차단한다.
- **시행 간 분산(`trialsVarianceDaily`) Fail-Closed 및 보수 추정치 선택 근거**:
  - `numTrials`가 1 이상의 유한 정수가 아니거나, 호출자가 전달한 `trialsVarianceDaily`가 `NaN`·비유한·음수(또는 `numTrials > 1`에서 0 이하)이면 조용히 0으로 폴백하지 않고 즉시 예외 또는 `NON_FINITE_METRIC` Hard Gate 실패로 거부한다.
  - 다중 전략 탐색 원장에서 실측된 시행 간 일간 샤프 분산이 제공되면 `trialsVarianceSource: 'empirical'`로 기록한다.
  - 아직 실측 분산이 없는 단일 전략 평가·초기 탐색 시에는 **보수적 기본 추정치** $V_{\text{default}} = \max\!\left(\frac{1}{T - 1},\; \frac{0.8^2}{252}\right)$를 적용하고 결과 메타에 `trialsVarianceSource: 'default_conservative'`를 명시한다.
    1. **$\frac{0.8^2}{252} \approx 0.00254$ 항목**: 다양한 전략군(추세·회귀·자산배분) 탐색 공간에서 연율화 샤프 비율의 횡단면 표준편차가 약 0.8 수준임을 가정한 보수적 사전분포로, 탐색 초기 실측 분산이 과소 추정되어 $SR^*$가 지나치게 낮아지는 낙관 편향을 방지한다.
    2. **$\frac{1}{T - 1}$ 하한 항목**: 귀무가설($SR = 0$) 하 표본 크기 $T$에서 관측 일간 샤프 추정치의 점근 분산 하한을 반영해, 짧은 표본($T < 252$)에서 기대 최대 샤프 $SR^*$가 과소 산출되지 않도록 방어한다.

---

## 6. 레거시 `server/engine.ts` 비수정 및 이중 엔진 패리티 통제

- PR-1 ~ PR-3 범위에서 기존 실행·주문·저장소 파일(`server/engine.ts`, `server/kis.ts`, `server/paper.ts`, `server/realtime.ts`, `server/store.ts`, `server/http.ts`)과 `package.json`/`package-lock.json`은 **1줄도 수정하지 않는다**.
- 기존 `shared/strategy-rules.ts` 11종 + `shared/portfolio-rules.ts` 5종 + 오버레이 2종(`volatilityParity` → `sizing.vol_target`, `chandelier` → `risk.rules[trailing_chandelier]`)은 `shared/quant/genome.ts`의 양방향 어댑터(`fromLegacyStrategy`, `toLegacyProjection`)로 무손실 매핑하며, P1 신규 신호나 다중 가드레일 전략은 `{ compatible: false, reason: 'research_only' }`로 명시 차단한다.
- 이중 엔진 괴리는 `shared/quant/simulator.ts`의 `parityMode`(세금 0 · 호가 미반올림 · flat bps 비교)와 `tests/quant-core.test.ts` 패리티 스위트로 통제한다. 기본 연구/평가 경로(`parityMode: false`)는 항상 B군 전체 시장 마찰을 강제 활성화하며, 주식 0.20% 매도세 vs ETF 0% 세율 차이가 테스트로 명시 검증된다.
- KIS 모의 실행 브리지 통합은 별도 위험 심사가 필요한 후속 **`TIER_2` PR-4**로 분리한다.

---

## 7. Node 24 무의존성 기술 불변식 (`shared/quant/*`)

`rsi-runner` 동결 스냅샷 및 `bwrap` 샌드박스에서 `node_modules` 없이 직접 실행할 수 있도록 `shared/quant/*` 13개 모듈은 다음 기술 불변식을 강제한다.

1. **bare import 0건 및 내장 모듈 최소 허용**: npm 패키지 import 금지(`zod` 포함). Node 내장 모듈은 **`node:crypto`만 허용**(`node:module`, `node:https`, `node:fs` 등 전부 차단)하며 `fetch`, `require`, `createRequire`, `process`, `globalThis`, `eval`, `Function`, `WebSocket`, `XMLHttpRequest`, `import.meta.resolve` 접근을 AST에서 전면 차단한다.
2. **상대 import/export `.ts` 확장자 명시**: 모든 상대 경로는 `./types.ts` 등 문자열 리터럴 `.ts` 확장자를 명시.
3. **정적 최상단 import 전용**: 동적 `import()` 및 JSON import(`with { type: 'json' }`) 금지.
4. **erasable TypeScript 문법 전용**: `enum`, 값 있는 `namespace`, 생성자 매개변수 속성, `import x = require()`, 데코레이터 전부 금지.
5. **독립 타입 검사**: `shared/quant/tsconfig.json`에서 `"erasableSyntaxOnly": true`, `"verbatimModuleSyntax": true`, `"strict": true`, `"noEmit": true`를 통과한다.
6. **경계 테스트 강제**: `tests/research-boundary.test.ts`가 정적 import 그래프 검사, 금지 호스트/`'live'` 리터럴 부재 검사, 임시 디렉터리 무 `node_modules` Node 24 격리 실행을 매 CI에서 검증한다.

### 모듈 구성 (13개)

| 파일 | 역할 |
| --- | --- |
| `shared/quant/types.ts` | 4등급 데이터셋, `PromotionStage`(live 부재), `StrategyGenomeV1`, 15종 `GuardrailKind`, `MetricVector6` 등 핵심 계약 타입 |
| `shared/quant/indicators.ts` | O(n) 순수 지표 15종(`sma`, `ema`, `rsi`, `atr`, `bollinger`, `donchian`, `macd`, `adxDmi`, `keltner`, `zscore`, `ibs`, `rollingVolatility`, `rollingAdv`, `disparity`, `tsMomentum`) |
| `shared/quant/genome.ts` | 무의존성 엄격 검증기, 비허용 필드 차단, 재귀 정규화·SHA-256 내용 주소, 레거시 양방향 어댑터 |
| `shared/quant/signals.ts` | 레거시 단일 11종 + 신규 P1 4종(`ts_momentum`, `zscore_reversion`, `ibs_reversion`, `ensemble`) + 다종목 5종, 구조적 미래참조 차단 |
| `shared/quant/friction.ts` | B군 시장 물리(2023 KRX 호가단위, 주식 0.20%/ETF 0% 매도세, ±30% 상하한가, 반스프레드+제곱근 충격 슬리피지, `frictionVersion`) |
| `shared/quant/corporate-actions.ts` | 독립 기업행위 `as-of` `BigInt` 조정계수 도출, `ex_date` 기준가 보정, KIS `raw`/`adjusted` 교차검증 리포트, 구조화 진단 타입(순환 유도 0건) |
| `shared/quant/simulator.ts` | 현물 장부 물리 불변식 단언 시뮬레이터, 5종 사이징, `unconstrained` 우회 및 15종 가드레일 실행·텔레메트리, `parityMode` |
| `shared/quant/metrics.ts` | 성과/위험 지표, 독립 왕복 거래 집계, Bailey & López de Prado PSR/DSR, `MetricVector6` 6키 점수, C군 Hard Gate |
| `shared/quant/splits.ts` | Expanding Purged Walk-Forward, CPCV 진단(`diagnostic_cpcv`), 단일 `PromotionGuard` |
| `shared/quant/bootstrap.ts` | 결정론 PRNG, Politis–Romano 정상 블록 부트스트랩(Paired Multi-Asset), U/H/E 3팔 Paired Ablation |
| `shared/quant/guardrail-induction.ts` | 실패 부검(`TAIL`/`DD_CLUST`/`RUIN`/`OVERTRADE`/`FRICTION`/`GAP`), 학습 폴드 격자 탐색, OOS Paired CI 채택, Leave-One-Out 가지치기 |
| `shared/quant/benchmark-data.ts` | 결정론 멀티레짐 합성 벤치마크 생성기(train 10종×1,000일 / holdout 500일+미노출 종목, KIS 데이터 0) |
| `shared/quant/index.ts` | 전 모듈 배럴 export |

---

## 8. 4단계 스택 Draft PR 계획 및 PUBLIC 저장소 보호

### 8.1 스택 Draft PR 로드맵
1. **PR-1 (`feat/strategy-studio-quant-core` — 본 PR)**:
   - 합의 설계서(`docs/plans/strategy-evolution.md`)
   - 무의존성 Node 24 퀀트 코어(`shared/quant/*` 12모듈 + `shared/quant/tsconfig.json`)
   - 경계·격리 실행 테스트(`tests/research-boundary.test.ts`) 및 패리티·수학·승격 가드 테스트(`tests/quant-core.test.ts`)
2. **PR-2a (`rsi/` 하네스 · 실전 `bwrap` 등반)**:
   - `shared/quant/*`를 무 `node_modules` `bwrap` 격리 컨테이너에서 호출하는 RSI 등반 하네스, 시행 횟수 원장(`N_budget` / `N_cumulative`) 및 합성 벤치마크 회귀 검증
3. **PR-2b (`server/research/*` · `/api/research/*`)**:
   - `.local/research.sqlite` 전용 저장소, 비동기 연구 실행기, 호환 DTO 프로젝션 API(`saveTradingDraft` 직접 호출 금지, 기존 `server/store.ts`·`server/kis.ts`·`server/paper.ts` 비접촉)
4. **PR-3 (`/strategies` UI v2 · E2E)**:
   - 전략 스튜디오 연구/아레나/승격 가드 시각화, U/H/E Ablation 비교 패널, Playwright E2E 검증
5. **후속 `TIER_2` PR-4 (별도 승인)**:
   - `PromotionGuard` 통과 및 소유자 Arm 이후 KIS 모의(`strategy-contract`) 실행 브리지 연결

### 8.2 PUBLIC 저장소 보안 및 개인 실전 RSI 격리 원칙
- `krdn/gon-stock03`는 공개(PUBLIC) 저장소이므로 **KIS 시세 원천 데이터, 실제 원장 파일, 비밀 키·계좌 정보, 개인 실전 전략 파라미터를 절대 커밋하지 않는다**.
- 공개 저장소 내 테스트와 벤치마크는 결정론 합성 벤치마크(`synthetic_regime_benchmark`)만 사용한다.
- **개인 실전 RSI 등반 격리**: 소유자의 실제 KIS 관측 일봉을 활용한 실전 RSI 등반은 **원격(`remote`)이 제거된 독립 로컬 clone 아래 linked child worktree**에서만 수행하여, 개인 전략·시세·원장이 실수로 공개 저장소에 푸시되거나 유출될 경로를 물리적으로 차단한다.
