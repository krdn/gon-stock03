# 미체결 주문 수명주기 및 취소·재호가 안전 설계 (`Refs #344`)

본 문서는 Phase 1-A(PR 1A-1a)에서 구축한 정규화 체결 원장(`broker_executions`)·연속조회 완전성(`VTTC0081R`)·판단 시점 호가 영속화를 토대로, KIS 모의투자(VTS) 환경의 미체결 주문 취소·재호가 수명주기와 경합 안전 규칙을 정의한다.

---

## 1. KIS 모의투자 정정·취소 API 물리 경계

| 구분 | KIS 엔드포인트 / TR ID | 모의투자(VTS) 지원 여부 | 시스템 처리 원칙 |
| :--- | :--- | :--- | :--- |
| 정정·취소 가능 주문 조회 | `/uapi/domestic-stock/v1/trading/inquire-psbl-rvsecncl` (`TTTC8036R`) | **미지원** (실전 전용 TR, 모의 대응 TR 없음) | 호출 금지. 미체결 잔량 확인의 단일 진실원은 `VTTC0081R` 전 페이지 완주 대조로 대체한다. |
| 주식일별주문체결조회 | `/uapi/domestic-stock/v1/trading/inquire-daily-ccld` (`VTTC0081R`) | **지원** (`ctx_area_fk100`/`nk100`, `tr_cont`) | `tr_cont` `'M'`/`'F'` 연속조회를 끝까지 순회하며, 50페이지 초과·중간 페이지 오류·커서 누락/반복 시 예외로 차단해 불완전 대조가 원장에 반영되지 않게 한다. `orgn_odno`(`originalBrokerId`)를 함께 파싱한다. |
| 주식주문(정정·취소) | `/uapi/domestic-stock/v1/trading/order-rvsecncl` (`VTTC0013U`) | **전량취소 한시 검증 지원** (`RVSE_CNCL_DVSN_CD='02'`, `QTY_ALL_ORD_YN='Y'`) | 가격·수량 부분정정(`'01'`)은 사용하지 않고 **전량취소 확정 후 재발주(Cancel-then-Replace)** 원칙으로 일원화한다(`server/paper.ts` `PaperBroker.cancellation()` · `PaperBroker.cancelProbe()`). |

> [!IMPORTANT]
> 모의투자에는 `inquire-psbl-rvsecncl`이 없으므로 취소 가능 수량을 별도 사전 조회할 수 없다. 따라서 모든 취소 판단과 취소 완료 확정은 반드시 `server/paper.ts`의 `hasConfirmedCancellation(qty, row)` 및 `evaluateManualResolutionEligibility(local, row)`가 검증하는 **`VTTC0081R` 완주 스냅샷의 수량 보존식(`filled + confirmedCancelQty + rejectedQty + remaining === qty`)**에 근거해야 한다.

---

## 2. `server/http.ts:780` `/api/kis/cancel` · `/api/kis/revise` 영구 409 해제 선행 조건

현재 `server/http.ts:780`(구 `:775`)은 `/api/kis/cancel` 및 `/api/kis/revise` 요청을 `409 (code: 'vts-change-blocked', paperCapabilities.changeOrders)`로 일괄 차단하고, 승인된 단발 검증만 `/api/kis/cancel-probe`(`server/paper.ts` `PaperBroker.cancellation()` · `PaperBroker.cancelProbe()`)로 허용하고 있다. 일반 취소 경로 개방 여부는 정정과 취소를 분리하여 다음과 같이 통제한다.

### 2.1 `/api/kis/revise` (주문 정정): **영구 409 차단 유지**
- KIS 모의투자에서 정정 주문(`RVSE_CNCL_DVSN_CD: '01'`)은 원주문 부분체결분과 정정 후 신규 주문번호(`ODNO` / `orgn_odno`) 간 누적 체결금액(`tot_ccld_amt`) 귀속이 불투명해질 위험이 있다.
- 가격 변경이 필요한 경우에도 정정 TR을 쓰지 않고 **전량취소 확정 → 잔여 미체결 수량 신규 발주(Cancel-then-Replace)**로만 처리하므로 `/api/kis/revise`의 `409` 차단은 유지한다.

### 2.2 `/api/kis/cancel` (전량취소): **6대 선행 게이트 충족 시 단계적 개방**
1. **`VTTC0081R` 연속조회 완주 보장 (PR 1A-1a 완료)**: 다중 페이지 주문장에서도 누락 페이지 없이 원주문을 대조하고, 순회 미완료 시 취소를 종결 확정하지 않는다.
2. **정규화 체결 원장 `broker_executions` 및 단일 트랜잭션 원자성 (PR 1A-1a 완료)**: 취소 전후 관측된 부분체결 차분(`delta_filled_qty`, `delta_filled_amt_won`)이 `paper_orders`·`autopilot_positions`와 함께 단일 `BEGIN IMMEDIATE` 트랜잭션으로 먼저 확정되어야 한다.
3. **`orgn_odno`(`originalBrokerId`) 사슬 식별 (PR 1A-1a 파싱 완료 · 취소 레코드 연결 후속)**: `VTTC0081R`에 나타나는 취소 접수 행(`orgn_odno = 원주문 ODNO`)이 원주문 매칭을 모호 후보로 오염시키지 않고 원주문의 취소 증거로 귀속되어야 한다.
4. **포지션·주문 소유권 격리 (`position_owner` / `foreign_order`, PR 1A-1b/1A-2 선행)**: 수동 주문·장전 주문·외부(HTS/MTS) 주문을 자율운용기가 취소하지 못하고, 반대로 수동 취소가 자율운용 진행 중 주문과 충돌할 때 소유권 경계가 검증되어야 한다.
5. **취소 전용 멱등 잠금 (`cancel_inflight` 영속 상태)**: 동일 `requestId`에 대한 중복 취소 POST와 취소 대기 중 중복 재발주를 DB 트랜잭션 수준에서 차단해야 한다.
6. **장중 VTS 실증 및 사용자 승인**: 정규장 모의계좌에서 미체결·부분체결 주문의 전량취소 응답과 후속 `VTTC0081R` 보존식 수렴을 실증한 뒤 `paperCapabilities.changeOrders` 플래그를 전환한다.

---

## 3. `marketable_limit` 미체결 타임아웃 취소/재호가 상태머신

자율운용(`PaperAutopilot`)의 `marketable_limit` 주문이 호가 급변으로 즉시 체결되지 않고 미체결 잔량(`remaining > 0`)을 남겼을 때의 표준 상태머신은 다음과 같다.

```mermaid
stateDiagram-v2
  [*] --> ACCEPTED_OPEN: 주문 접수 (remaining == qty)
  ACCEPTED_OPEN --> PARTIALLY_FILLED: VTTC0081R 부분체결 차분 반영 (0 < filled < qty)
  ACCEPTED_OPEN --> FILLED: 전량 체결 확인 (remaining == 0, filled == qty)
  PARTIALLY_FILLED --> FILLED: 잔량 전량 체결 확인 (remaining == 0, filled == qty)

  ACCEPTED_OPEN --> PRE_CANCEL_RECONCILE: 타임아웃(T_cancel) 도래
  PARTIALLY_FILLED --> PRE_CANCEL_RECONCILE: 타임아웃(T_cancel) 도래

  PRE_CANCEL_RECONCILE --> FILLED: 선행 대조에서 이미 전량 체결 확인
  PRE_CANCEL_RECONCILE --> CANCEL_REQUESTED: 잔량(remaining > 0) 확인 후 VTTC0013U 전량취소 전송

  CANCEL_REQUESTED --> CANCEL_UNKNOWN: 네트워크 타임아웃 / 응답 불명 (재발주 전면 금지)
  CANCEL_UNKNOWN --> FILLED: 후속 대조에서 전량 체결 확정
  CANCEL_UNKNOWN --> CANCELLED_CONFIRMED: 후속 대조에서 취소 종결 보존식 확정

  CANCEL_REQUESTED --> FILLED: 취소-체결 경합 중 전량 체결 선행 완료
  CANCEL_REQUESTED --> CANCELLED_CONFIRMED: 후속 VTTC0081R에서 remaining == 0 & confirmedCancelQty > 0 확정

  CANCELLED_CONFIRMED --> DROPPED_NO_CHASE: 매수 진입(entry) 기본 정책 또는 게이트 미통과
  CANCELLED_CONFIRMED --> REPLACED_NEW_ORDER: 청산(exit) 잔량 재호가 (새 requestId · 신선 호가 재검증)
```

### 주문 의도별 타임아웃 후속 정책
- **신규 매수 진입 (`entry`)**:
  - 취소 확정(`CANCELLED_CONFIRMED`) 시 경합 중 부분체결된 수량(`filled > 0`)만 포지션으로 인수하고, 미체결 취소 잔량은 **추격 재발주 없이 종료(`DROPPED_NO_CHASE`)**하는 것을 기본값으로 한다(슬리피지 폭주 방지).
  - 향후 재호가 옵션을 허용하더라도 최대 1회로 제한하며, 신선 `ask1`(2초 이내), 슬리피지 예산, 손실 래치, `broker_execution_buy_halt` 잠금, 일일 발주 상한을 전수 재검증해야 한다.
- **일반 청산 (`take_profit_exit` / `rule_exit`)**:
  - 반드시 원주문이 `CANCELLED_CONFIRMED`로 종결되어 `remaining === 0`이 확정된 **직후에만**, 확정 취소된 잔여 보유 수량(`min(confirmedCancelQty, currentManagedQty)`)에 한해 최신 신선 `bid1` 기준 새 `requestId`로 재호가한다.
  - 지정 횟수(예: 최대 2회) 재호가 후에도 미체결이 남고 손절선·장마감 임계 시각에 도달하면 보호청산 정책으로 전환한다.
- **보호손절 (`protective_exit`)**:
  - 가격보다 청산 확실성이 우선이므로 초기 발주부터 시장가(`market`)를 기본 유지하며, 어떠한 경우에도 원주문 미종결(`remaining > 0` 또는 `unknown`) 상태에서 중복 매도 주문을 발주하지 않는다.

---

## 4. 취소-체결 경합(Cancel-Fill Race) 5대 안전 불변식

1. **취소 접수 응답 ≠ 취소 확정 (No Premature Replace)**
   - `VTTC0013U`가 `rt_cd: '0'`과 취소 주문번호(`ODNO`)를 반환했더라도 거래소 원장에서 체결이 먼저 일어났을 수 있다.
   - 후속 `VTTC0081R` 완주 대조에서 원주문의 `remaining === 0` 종결(`filled === qty` 또는 `confirmedCancelQty > 0`)이 확인되기 전까지는 **재호가 주문을 절대 전송하지 않는다**(이중 매수 및 보유 초과 매도 차단).
2. **경합 부분체결 차분의 선행 원자 반영**
   - 취소 요청 도중 일부 수량이 추가 체결되고 나머지만 취소(`filled > prevFilled && confirmedCancelQty > 0 && remaining === 0`)된 경우, 단일 `BEGIN IMMEDIATE` 트랜잭션 안에서 `broker_executions` 누적·차분 기록과 `autopilot_positions` 반영을 먼저 완료한 뒤 오직 미체결로 확정 취소된 잔량만 후속 계산에 사용한다.
3. **주문 식별자 격리 (`requestId` 재사용 금지)**
   - 재호가 주문은 항상 새로운 `requestId`를 발급받고 별도 `brokerId`로 `broker_executions`에 기록되며, 원주문 참조(`parentRequestId`)만 메타데이터로 연결한다. 원주문의 체결 원장 행과 재호가 주문의 체결 원장 행을 합산·혼합하여 덮어쓰지 않는다.
4. **불명·모순 감지 시 즉시 동결 (Fail-Closed)**
   - 취소 응답 불명(`CANCEL_UNKNOWN`), 브로커 수량 보존식 위반(`quantityInconsistent`), 또는 `broker_executions` 누적·차분 모순(`reconcile_contradiction`)이 감지되면 재호가를 즉시 중단하고 계좌 신규 매수 차단 래치(`broker_execution_buy_halt`)를 유지한다.
5. **기준 호가의 정직한 분리 기록**
   - 재호가 발주 시 원주문의 `decisionQuotePrice`·`decisionMidPrice`를 변조하지 않는다. 재호가 주문에는 재발주 시점의 신선 터치 호가(`ask1`/`bid1`, `decisionQuotePrice`)와 양방향 중간가(`(ask1 + bid1) / 2`, `decisionMidPrice`)를 독립 저장하며, 동시호가·장전·호가 공백 상태에서는 억지 추정가를 넣지 않고 발주를 보류하거나 `decisionQuoteUnavailableReason`을 명시한다.
