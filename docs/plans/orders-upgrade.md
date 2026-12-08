# `/orders` 주문·체결 업그레이드 상세 설계 및 스택 PR 분할 계획

- **대상 저장소**: `krdn/gon-stock03`
- **기준 GitHub 이슈**: [#317](https://github.com/krdn/gon-stock03/issues/317) (`Refs #317`)
- **PR-1 초안 PR**: [#318](https://github.com/krdn/gon-stock03/pull/318)
- **선행 의도 문서**: [`docs/intent/orders-upgrade.md`](../intent/orders-upgrade.md)
- **작업 추적 문서**: [`docs/tasks/317-orders-upgrade.md`](../tasks/317-orders-upgrade.md)
- **설계 협의 및 승인**: `Gemini 4 Neon × Claude Opus 5.5 × Codex Astra 6.2` 3자 설계 자문 통합 + `decision-arbiter` `TIER_1` 만장일치 승인(`optA`)

---

## 1. 2개 스택 PR 분할 구조 및 소유권 경계

위험 등급(`kis_order_ledger` 원장 읽기 경계 vs 프론트 화면/E2E)과 변경 규모(약 635줄 규모의 주문 화면 분리 포함)를 격리하기 위해 **파일 소유권이 100% 겹치지 않는 2개 스택 PR**로 분할한다.

| 구분 | PR-1 `dev-core` (**본 PR #318 — 구현 완료**) | PR-2 `dev-ui` (**후속 예정 — 미구현**, base: PR-1) |
| --- | --- | --- |
| **역할** | 로컬 읽기 전용 원장 보강 · 공유 계약 · 보안 투영 · Node 회귀/성능 검증 · 문서 | `Orders.tsx` 모듈 분리 · KIS 기본 2축 전환 · 클린 라이트 UI · DEMO 인라인 정정 · 감사 타임라인/내보내기 UI · 브라우저 E2E |
| **소유 파일** | `shared/contracts.ts`, `server/order-history.ts`, `server/http.ts`, `tests/*.test.ts`(`tests/browser/**` 제외), `docs/intent/orders-upgrade.md`, `docs/plans/orders-upgrade.md`, `docs/tasks/317-orders-upgrade.md` | `src/**`, `tests/browser/**` |
| **수정 금지** | `server/kis.ts`, `server/realtime.ts`, `server/paper.ts`, `server/store.ts`, `server/engine.ts`, `src/**`, `tests/browser/**` (**0줄**) | `server/**`, `shared/**` (**0줄** — 계약 보완이 필요하면 PR-1에 먼저 반영 후 리베이스) |

> [!WARNING]
> **배포 및 롤백 순서 불변식 (Deployment & Rollback Invariant)**
> - **배포 순서**: 반드시 **서버 PR-1(`view=timeline` 포함)을 먼저 반영·확인한 뒤 화면 PR-2를 활성화**한다(동시 무순서 반영 금지).
>   - 이유 1(하위 호환): PR-1은 기존 응답 필드를 보존하고 신규 표시 필드만 선택값으로 추가하므로 구버전 화면의 Zod 파서가 모르는 키를 안전하게 무시한다.
>   - 이유 2(보안): 구버전 서버는 `GET /api/kis/audit`의 `view=timeline` 파라미터를 알지 못해 raw 감사 배열을 반환한다. PR-2 화면이 strict 스키마로 파싱 거부하더라도 네트워크 응답 자체는 이미 브라우저에 도착한 뒤이므로, 응답 바이트 유출까지 원천 차단하려면 **서버 PR-1 반영·확인이 반드시 선행**되어야 한다.
> - **롤백 순서**: 장애 시 반드시 **화면 PR-2 선롤백 → 서버 PR-1 후롤백** 순서를 지킨다.

---

## 2. `decision-arbiter` `TIER_1` 승인 조건 12항 대조표

| # | 승인 조건 요약 | 담당 단계 | PR-1 반영 상태 및 구현 근거 |
| --- | --- | --- | --- |
| **1** | 핵심 5파일(`kis.ts`·`realtime.ts`·`paper.ts`·`store.ts`·`engine.ts`) 0줄 동결, DDL·인덱스·`schema_version` 무변경, VTS `409` 및 DEMO 취소 `400` 유지 | PR-1 | **구현·검증 완료** — `git diff --stat` 빈 출력 확인 및 `tests/orders.test.ts` 회귀 단언 통과 |
| **2** | PR-1(`dev-core`)과 PR-2(`dev-ui`) 파일 소유권 완전 분리(`src/**`·`tests/browser/**` 0줄) | PR-1 / PR-2 | **PR-1 준수 완료** — 허용 경로 외 변경 0줄 |
| **3** | `paperLedgerSchema` 선택 표시 필드 5종 `.optional().catch(undefined)` 격리, 기존 필수 필드·수량 `.refine` 불변식 보존, `evidence` 키 금지, 공유 `averageFillPrice(order)` 미반올림 순수 계산 | PR-1 | **구현·검증 완료** — `shared/contracts.ts` 및 파싱 전/후·위조 필드 제거 테스트 완료 |
| **4** | `displayOrders(db)` 유일 일치 체결·취소 근거 집계(`reconcile | recovery-confirm`, 4개 유효 상태, 거래일·시각 UTC ISO 정규화, KIS 기관번호 계약 기반 타 기관 제외, 동일 식별자 손상/모순 후보 시 감사 전체 기각, `filled + confirmedCancelQty + remaining === qty`, 차분 합성·혼용 금지, 정상 단일 근거에서 `dailyHolding().entryPrice` 일치) | PR-1 | **구현·검증 완료** — `server/order-history.ts` 및 경계 11종+개별 불일치 표+기관번호/모호성 양방향+`dailyHolding` 비교 테스트 완료 |
| **5** | 장전 출처(`origin`) 판정: 각 DB 내부 전용 조회, `sqlite_schema`·`PRAGMA table_info` 사전 확인, `strategy` → `morning_claim ∪ morning_signals(request IS NOT NULL)` 순 판정, **테이블·열 부재/근거 불완전 시 `'manual'` 오분류 금지(`undefined` 유지)**, 보고서 ID·계좌 지문·한도 비노출 | PR-1 | **구현·검증 완료** — `loadMorningState`·`resolveOrigin` 구현 및 claim 삭제 거부 주문·구형 스키마 3종 테스트 완료 |
| **6** | 마스터 한글 종목명(`instrumentName`) 요청당 최대 1회 조회(`instruments` → `removed`, 손상 행 개별 건너뛰기, 주문 0건 미조회, 장애 시 생략, 아카이브 마스터·근거 `name`·DEMO 종목명 미사용) 및 아카이브 무부작용: **새 sidecar 생성 0건, DB·WAL 바이트 불변 (`-journal` 및 `-shm` 없는 `-wal` 단독 차단, `-wal`+`-shm` 공존 시 일반 `readOnly`, sidecar 부재 시 `immutable=1`)** | PR-1 | **구현·검증 완료** — 3분기 sidecar 정책(`hasSidecarFile`·`immutableSqliteUri`) 및 `readPreparedRun`·강제종료 WAL·단독 `-wal`·hot `-journal` 5종 테스트 완료 |
| **7** | `/paper` 하위 호환 잠금: 실제 `GET /api/kis/ledger` 응답에 `organization`, `message`, `cancellation`(원본 행 전달, `expiresAt`·`reason` 포함), `strategyBudget`, `policy` 포함 전체 `minimumRun` 보존 및 `PaperCancellation` `organization` 대조 성립 | PR-1 | **구현·검증 완료** — `server/http.ts` 및 `paperCancellationSchema`·`policy` 승인 포함 하위 호환 잠금 테스트 완료 |
| **8** | `GET /api/kis/audit?requestId=...&view=timeline` 화이트리스트 투영(`auditTimelineResponseSchema` `z.strictObject`, 최신 20건 시간순 + `total`), 허용 쿼리 키(`requestId`·`view`) 외 변형 키·잘못된 값 전수 `400` 거부(`raw` 폴백 금지), `/ledger`·`/audit` 예기치 않은 오류 시 원문 비노출 고정 `500` 반환 | PR-1 | **구현·검증 완료** — `projectAuditTimeline`·`http.ts` 쿼리 키 화이트리스트 및 카나리·손상 JSON `500` 은닉 테스트 완료 |
| **9** | 2축 환경 전환(`KIS 모의` 기본 / `DEMO 연습` + `현재 원장` / `지난 KIS 실행 기록` 하위 세그먼트), `App.tsx` 공통 `view` 해석기, 외부 DEMO 링크(`Dashboard.tsx`, `Operations.tsx`, `Alerts.tsx`) `?view=demo` 명시 | PR-2 (예정) | **PR-2 예정** (현 PR-1 미구현) |
| **10** | 화면 0건·미확인·이전 스냅샷 분리, 세 시각(`로컬 원장 읽기`·`주문별 KIS 확인`·`체결금액 근거`) 출처 분리, 지난 실행 감사 API 미호출, 1초 시계 tick 재계산 0회 | PR-2 (예정) | **PR-2 예정** (현 PR-1 미구현) |
| **11** | DEMO 인라인 정정 안전성: 편집 시작 `expectedRevisedAt` 고정, 취소·정정 공유 `ref` 잠금, `404`/`409` 구분, 응답 유실/5xx 시 `"정정 결과 미확인"` 및 자동 재전송 0회 | PR-2 (예정) | **PR-2 예정** (현 PR-1 미구현; 서버 `POST /api/orders/revise`·`/cancel` 현행 계약은 PR-1에서 무변경 보존) |
| **12** | 서버 PR-1 선반영·확인 → 화면 PR-2 활성화 및 화면 PR-2 선롤백 → 서버 PR-1 후롤백 순서 명문화, `500×3×50` + `4,300`마스터 성능 실측(근거 부재 최악 조건 포함), 오프라인 격리 검증 및 타 모델 감사 통과 전 병합·운영 반영 금지 | PR-1 / PR-2 | **PR-1 실측·문서화·오프라인 검증 완료** (PR-2 UI/E2E 검증 후속) |

---

## 3. PR-1 백엔드·계약 상세 설계 (구현 완료 범위)

### 3.1 공유 계약 (`shared/contracts.ts`)

1. **`paperLedgerSchema` 선택 표시 필드 확장**:
   - 기존 필수 필드와 `.refine(order => order.filled + order.remaining <= order.qty && (order.orderType === 'market' ? order.price === 0 : order.price > 0))` 불변식은 그대로 유지한다.
   - 표시용 선택 필드 5종(`fillAmount`, `confirmedCancelQty`, `executionObservedAt`, `instrumentName`, `origin`)은 모두 `.optional().catch(undefined)`로 선언하여 개별 표시 필드의 이상치가 `/paper` 원장이나 아카이브 전체 파싱을 중단시키지 않도록 격리한다.
   - 최상위·중첩 어느 위치에도 `evidence` 필드명을 사용하지 않으며, `paper_orders.body` 원문에 위조된 표시 필드가 들어 있어도 서버가 파생 계산 전에 먼저 제거한다.
2. **`averageFillPrice(order)`**:
   - `order.filled`와 `order.fillAmount`가 모두 양의 안전 정수(`Number.isSafeInteger` 및 `> 0`)일 때만 `order.fillAmount / order.filled`를 반올림 없이 반환하고, 그 외에는 `undefined`를 반환한다.
3. **`auditTimelineEntrySchema` / `auditTimelineResponseSchema`**:
   - `z.strictObject` 기반으로 `{ audit: [{ id, at, actor, action, before, after, observedAt?, tradeDate?, recovered }], total }` 계약을 강제한다.
   - `actor`(`'system' | 'local-user'`), `action`(8종 감사 액션 enum), `before`(7종 주문 상태 nullable), `after`(7종 주문 상태), UTC ISO 시각(`at`, `observedAt`), 8자리 `tradeDate`, `recovered: boolean`, 최대 20건 배열 상한 및 `total` 음수 금지를 엄격히 검증한다.

### 3.2 로컬 원장 읽기 전용 보강 (`server/order-history.ts`)

1. **대조 시각(`lastMatchedAt`) 및 체결·취소 근거 추출 (`displayOrders(db)`)**:
   - 주문별로 `SELECT body FROM paper_audit WHERE request_id = ? ORDER BY rowid DESC`를 `iterate()`로 순회한다.
   - `lastMatchedAt`은 `paper_order_checks`가 없는 구형 원장이나 `unknown` 주문, 역순 시각 삽입 레코드에서도 과거 시각으로 후퇴하지 않도록 조건(`reconcile | recovery-confirm`, 4개 유효 상태, `evidence.tradeDate === order.tradeDate`, 유효 `observedAt`)을 만족하는 **전체 유효 감사 관측시각의 최댓값**과 `paper_order_checks.observed_at` 중 최댓값으로 계산한다. 이때 이미 체결 근거 추출이 끝났거나 체결 보강 대상이 아닌 주문은 **근거 확정 후 `evidence.orders` 배열 순회 및 Zod 검증을 생략한다(단, 감사 본문 읽기 및 `JSON.parse` 비용은 잔존하며, 감사 3건·근거 있음 실측 `64.3~66.6 ms` 중 본문 읽기·`JSON.parse`가 약 `52 ms`를 차지하지만 폴링 금지 원칙으로 실시간 경로를 차단하지 않는다).**
   - `displayOrders(db)` 반환 표시 객체에서 `brokerId`와 `organization`이 유효한 KIS 계약 문자열(`brokerId`: `/^[0-9]{1,10}$/` 및 `> 0`, `organization`: `/^[0-9]{1,5}$/` 및 `> 0`)이 아니면 문자열 추정 변환 없이 해당 손상 선택 필드를 제거(`undefined` 생략)하고 체결 근거 보강도 생략하여 소비자 `paperLedgerSchema.parse()` 정합성을 보장한다.
   - `evidence.orders` 순회 시 무관한 주문의 손상 행과 **`server/kis.ts`의 `organizationId` 스키마 계약(`/^\d{1,5}$/` 및 `Number(value) > 0`, 주문번호는 동일 파일의 `brokerId` `/^\d{1,10}$/`)에 부합하는 유효한 다른 기관번호 행만 타 기관 주문으로 제외**하며, `'BROKEN'`·빈 문자열·공백·비문자열·누락 등 판별 불가한 손상 기관번호나 숫자형 주문번호 중복, 유효하지 않은 `orderType`·`remaining` 모순을 가진 동일 `(brokerId, tradeDate, code)` 후보가 있으면 해당 감사를 모호한 것으로 판단해 전체 기각한다. *(알려진 경미 엣지: 현행 서버 `peekNormalizedBrokerId`는 공백 포함 주문번호 문자열을 매칭하지 않고 `peek.date !== sanitizedOrder.tradeDate`는 숫자형 날짜를 문자열 거래일과 동치로 보지 않으므로, 공백 패딩 주문번호 또는 숫자형 날짜로 손상된 중복 행은 동일 주문 후보가 아닌 비일치 행으로 건너뛴다.)*
   - `fillAmount`는 `order.filled > 0` 및 양의 안전 정수일 때만 채택하고, `confirmedCancelQty`는 명시적 안전 정수(`>= 0`)이면서 `order.filled + confirmedCancelQty + order.remaining === order.qty`를 만족할 때만 채택한다(서로 다른 감사의 금액·취소수량 혼용 금지).
   - **`realtime.ts` `dailyHolding().entryPrice`와의 관계**: 정상적인 단일 대조 근거에서는 `averageFillPrice(order)`와 `dailyHolding().entryPrice`가 정확히 일치한다. 다만 표시용 보강은 `remaining` 일치, 동일 식별자 내 손상·모순 중복 후보 기각, 서로 다른 감사 근거 혼용 금지, 양의 안전 정수 검증을 추가로 요구하므로 비정상·부분 손상 근거에서는 표시용 보강이 더 보수적으로 `undefined`를 반환한다.
2. **장전·전략 출처 판정 (`origin`)**:
   - 활성 원장과 아카이브 각각 자신의 `DatabaseSync` 인스턴스 내부에서만 `sqlite_schema`와 `PRAGMA table_info`로 `morning_claim(request)` 및 `morning_signals(request)` 존재 여부를 확인한다.
   - `order.strategy` 존재 시 `'strategy'`, `morning_claim` 또는 `morning_signals WHERE request IS NOT NULL` 합집합에 `requestId`가 존재하면 `'morning'`으로 판정한다(미전송·거부 시 `releaseUnsentMorning`으로 `morning_claim`이 삭제된 장전 주문도 `morning_signals.request`로 복원).
   - 두 테이블·열이 모두 존재하고 어느 쪽에도 없을 때만 `'manual'`로 판정하며, 구형 DB에서 테이블·열이 누락됐거나 조회가 불완전하면 수동으로 단정하지 않고 `undefined`를 유지한다.
3. **종목명 첨부 (`attachInstrumentNames`) 및 아카이브 3분기 무부작용 열기 (`orderHistory`)**:
   - 주문이 1건 이상일 때만 활성 `Store.masterData()`를 요청당 최대 1회 호출해 `instruments` → `removed` 순으로 `Map<code, name>`을 구성하며, 배열 내부에 `null`이나 비문자열 코드·이름 등 손상된 행이 섞여 있어도 개별 행 가드로 해당 행만 건너뛰고 나머지 정상 종목명을 결정적으로 보존한다.
   - 아카이브 무부작용 보장 범위: **새 sidecar 생성 0건, DB·WAL 바이트 불변 (`-journal` 및 `-shm` 없는 `-wal` 단독 차단, `-wal`+`-shm` 공존 시 일반 `readOnly`, sidecar 부재 시 `immutable=1`)**.
     - `${path}-journal`이 존재하거나 `${path}-wal`만 있고 `${path}-shm`이 없는 경우에는 DB를 열지 않고 즉시 `unavailable`로 차단해 미커밋 rollback journal 노출과 새 `-shm` sidecar 생성을 원천 차단한다.
     - `${path}-wal`과 `${path}-shm`이 함께 존재하는 경우(기존 버전 열람 원장, `readPreparedRun()` 호출 원장, WAL 커밋 후 강제 종료 원장)에는 일반 `new DatabaseSync(path, { readOnly: true })`로 열어 새 파일 생성 없이 WAL 최신 커밋 상태까지 정확히 읽는다.
     - sidecar가 전혀 없는 닫힌 아카이브는 `pathToFileURL(path)` 기반 안전 인코딩 URI(`?immutable=1`, 한글·`?`·`#`·`%20`·공백 안전 처리)와 `{ readOnly: true }`로 연다.
     - *(검사~열람 경합 경계)* `hasSidecarFile`(`lstatSync`) 확인과 `new DatabaseSync(...)` 열람 사이에는 파일시스템 수준의 비원자적 창(TOCTOU)이 존재한다. 본 보장은 외부 프로세스가 닫힌 아카이브 파일을 동시에 다시 열어 쓰기 전환하지 않는 운영 경계(고정 실행 매니페스트·닫힌 아카이브 전용)를 전제로 한다.

### 3.3 HTTP 엔드포인트 보강 (`server/http.ts`)

1. **`GET /api/kis/ledger`**:
   - `paper.cancellation(store.paperOrders())`에는 정제 전 원본 행(`store.paperOrders()`)을 그대로 전달하여 취소·복구 판단 계약을 100% 유지하고, 응답 `orders`에는 `attachInstrumentNames(store, store.displayPaperOrders())`를 전달하면서 `organization`, `message`, `cancellation`, `minimumRun`(`policy` 포함 `paper.approvalStatus()` 전체 공개 필드), `strategyBudget`을 보존한다.
   - 손상 범위 참고: 일반 원장에서는 개별 주문의 비문자열 `brokerId`/`organization` 손상이 보강 생략으로 격리되어 `200` 응답을 유지한다. 단, 전용 1회 취소 검증(`cancelProbe: true`)이 활성화된 상태에서 승인 원주문 레코드 자체가 손상되어 `paper.cancellation()`(`server/paper.ts` 0줄 동결 파일) 내부에서 예외가 발생하거나 `paper_orders.body` JSON 파싱 자체가 실패하는 경우에는 고정 문구 `500`으로 안전하게 닫는다.
2. **`GET /api/kis/audit`**:
   - **엄격한 쿼리 키 화이트리스트**: 쿼리 파라미터 키는 정확히 `requestId`와 `view` 2개만 허용한다. 변형되거나 알 수 없는 키(`view[]`, `View`, `VIEW`, `view `, ` view`, `view\0`, `amp;view`, 빈 `&` 세그먼트 등), `requestId` 누락·빈 값·공백·중복, 또는 `view` 빈 값·중복·알 수 없는 값(`?view=raw`, `?view=foo`)이 하나라도 있으면 **`400`으로 즉시 거부**하여 raw 폴백 유출을 원천 차단한다.
   - `requestId`만 전달되고 `view` 키가 없을 때만 기존 `/paper` 호환용 `{ audit: store.paperAudit(id) }` raw 응답을 반환한다.
   - `view=timeline`일 때는 `requestId` 2차 일치 필터 후 화이트리스트 필드만 새 객체로 투영해 시간순(오름차순) 정렬 뒤 최신 20건과 전체 건수 `total`을 `auditTimelineResponseSchema`로 검증해 반환한다.
3. **오류 원문 은닉**:
   - `/api/kis/ledger`와 `/api/kis/audit` 처리 중 발생하는 예기치 않은 SQLite 오류·손상 JSON `SyntaxError`·내부 스키마 불일치는 모두 입력 조각이나 원문 없는 고정 한국어 문구 `500`으로 응답한다.

---

## 4. 보안 경계 명세: 0바이트 유출 보장 범위 vs 알려진 잔여 노출

사실과 다른 과장 보고를 막기 위해 엔드포인트별 보장 수준을 명확히 구분한다.

| 구분 | 대상 경로 / 계층 | 보장 수준 및 사유 |
| --- | --- | --- |
| **서버 응답 바이트 0바이트 유출 보장** | - `GET /api/kis/audit?requestId=...&view=timeline` 전체 응답 본문<br>- `GET /api/kis/history` 전체 응답 본문<br>- `GET /api/kis/ledger`에 **신규 추가된 5개 표시 필드**(`fillAmount`, `confirmedCancelQty`, `executionObservedAt`, `instrumentName`, `origin`)<br>- `/api/kis/ledger`·`/api/kis/audit`·`/api/kis/history`의 `500` 오류 응답 본문 | 타 주문 정보, 계좌 현금·총자산·보유종목, 보유수·주문수, `organization`, 주문 `message`, `recovery` 원문(`evidenceId`·`brokerId`·`organization`), 장전 보고서 ID·계좌 지문·매수 한도, 호스트 파일 경로, 미커밋 저널, 손상된 JSON 원문 조각이 **HTTP 응답 바이트에 0바이트**임을 보장한다. |
| **클라이언트 파싱 후 상태 0바이트 보장** | - `paperLedgerSchema.parse(...)`를 통과한 `/orders` 파싱 상태<br>- (PR-2 예정) `/orders` DOM 렌더링 및 로컬 CSV/JSON 내보내기 산출물 | `paperLedgerSchema`가 알 수 없는 키(`organization`, `message`, `evidence` 등)를 파싱 단계에서 제거한다. |
| **알려진 잔여 노출 (의도된 호환 유지)** | - `GET /api/kis/ledger` 원시 HTTP 응답의 기존 주문 행 `organization` 및 `message`<br>- `view` 파라미터를 생략한 `GET /api/kis/audit?requestId=...` 원시 HTTP 응답(`evidence`·`recovery` 포함) | `/paper` 화면의 취소 후 상태 대조(`PaperCancellation.tsx:73`의 `Number(o.organization) === Number(target.organization)`), 원장 메시지 검색(`src/pages/paper-helpers.ts`의 `filterLedgerOrders`, 현행 979행 `order.message`), 불명 주문 복구 근거 확인을 깨뜨리지 않기 위해 기존 계약을 의도적으로 유지한다. `/orders`(PR-2)는 반드시 `paperLedgerSchema` 파싱 결과와 `view=timeline` 엔드포인트만 사용한다. |

---

## 5. PR-2 예정 범위 및 의도한 기존 E2E 계약 변경 목록 (3범주)

아래 항목은 **후속 PR-2(`dev-ui`)에서 구현·갱신될 예정 범위**이며, 본 PR-1에서는 `src/**` 및 `tests/browser/**`를 수정하지 않는다.

### 5.1 PR-2 구현 예정 요약
1. **모듈 분리 및 렌더 비용 격리**: `src/pages/Trading.tsx`(주문 영역)를 `src/pages/Orders.tsx`와 `src/pages/orders-helpers.ts`로 분리(1차 순수 이동 커밋 → 2차 재편 커밋)하고, 얇은 구독 + 단일 순회 `useMemo` + `React.memo` 목록 분리로 `App.tsx` 1초 시계 tick에 의한 필터·집계 재실행을 0회로 차단한다.
2. **2축 환경 전환 및 KIS 기본 진입**: `KIS 모의`(기본) / `DEMO 연습` 상위 2축과 `KIS 모의` 내 `현재 원장` / `지난 KIS 실행 기록` 하위 세그먼트를 구성하고, DEMO 선택 시 `?view=demo`를 명시하며 `src/App.tsx`, `src/pages/Dashboard.tsx`, `src/pages/Operations.tsx`, `src/pages/Alerts.tsx`의 DEMO 진입 링크를 동기화한다.
3. **신규 화면 인터랙션**: 근거 있는 주문별 평균 체결단가(`averageFillPrice`) 및 세 시각 출처 분리 표시, 현재 KIS 원장 전용 온디맨드 감사 타임라인(`view=timeline`, 지난 실행 호출 0회), DEMO 인라인 정정(`POST /api/orders/revise`), 화이트리스트 CSV/JSON 로컬 내보내기, 키보드 단축키(`/`·`?`·`Esc`).

### 5.2 의도한 기존 E2E 계약 변경 3범주 (PR-2 반영 대상)
1. **평균 체결단가·수수료 안내 분리 (`tests/browser/orders.spec.ts:35`, `OrdersHelpPanel.tsx`, `src/specs.ts`)**:
   - 기존 일괄 `"평균 체결가·수수료는 현재 원장에 미제공"` 단언을 변경하여, 수수료는 미제공 안내를 유지하되 평균 체결단가는 확인된 체결금액 근거가 있는 주문별로 표시(근거 부재 시 미확인)하도록 갱신한다.
2. **알 수 없는 `view` 기본 환경 전환 (`tests/browser/orders.spec.ts:182-183`)**:
   - `view` 쿼리가 없거나 알 수 없는 값일 때의 기본 선택 단언을 기존 `DEMO`에서 소유자 확정 사양인 **`KIS 모의(현재 원장)`** 으로 갱신한다.
3. **DEMO 전용 테스트 및 외부 진입 링크의 `?view=demo` 명시 (`tests/browser/orders.spec.ts` DEMO 케이스, `tests/browser/orders-dashboard-integration.spec.ts:14-17`, `tests/browser/dashboard.spec.ts:30`, `tests/browser/workbench.spec.ts:72`)**:
   - 기본 진입이 KIS로 바뀜에 따라 DEMO 환경을 시험하는 테스트 진입 URL과 대시보드 DEMO 주문 확인 링크의 `href`를 `/orders?view=demo`로 명시하되, 각 테스트의 핵심 동작·보안·접근성 단언(`POST` 0건, 취소 경합, 상태 복원 등)은 100% 유지한다.

---

## 6. 성능 예산 실측 결과 (`500×3×50` + `4,300`종목) 및 폴링 금지 원칙

동일 로컬 환경 및 동일 합성 데이터(`500`주문 × `3`감사 × `50`근거행 + 활성 종목 마스터 `4,300`종목, 워밍업 5회 후 31회 반복 측정)에서 기준 커밋(`fc805d6`)과 본 PR-1(전체 감사 관측시각 최댓값 보장 포함)을 비교 측정한 결과는 다음과 같다.

| 측정 경로 | 기준 커밋 (`fc805d6`, 중앙값 / p95) | PR-1 (`feat/orders-p1-backend-317`, 중앙값 / p95) | 비고 |
| --- | ---: | ---: | --- |
| 인프로세스 원장 읽기 (`displayPaperOrders` + 종목명 결합) | `16.28 ms` / `20.36 ms` | `55.52 ms` / `74.87 ms` | 전체 감사 `lastMatchedAt` 최댓값 + 근거 채택 후 `evidence.orders` 생략 + 출처 + 4,300종목 매핑 포함 |
| HTTP `GET /api/kis/ledger` (일반 체결 근거 존재) | `18.42 ms` / `31.77 ms` | `59.07 ms` / `84.69 ms` | 루프백 HTTP 직렬화·원본 `paper.cancellation()` 계산 포함 |
| HTTP `GET /api/kis/ledger` (체결·취소 근거 부재 최악 조건) | — | `52.46 ms` / `57.79 ms` | 3개 감사를 끝까지 순회하는 구형 무근거 원장 조건 |
| HTTP `GET /api/kis/history` (닫힌 아카이브 1개 `500×3×50`) | `19.93 ms` / `27.01 ms` | `59.27 ms` / `79.81 ms` | `immutable=1` 읽기 전용 열람 + `paperLedgerSchema` 파싱 + 마스터 1회 결합 포함 |

- 기존 `paper_audit_request` 인덱스를 그대로 사용하므로 신규 SQLite 인덱스나 캐시 테이블 추가는 불필요하다. 감사 3건·근거 있음 조건(`500×3×50`)에서 실측 `64.3~66.6 ms`(체결 근거 부재 최악 조건 포함 약 `52.5~66.6 ms`)가 관측되며, 주원인은 감사 본문 읽기 및 `JSON.parse`(약 `52 ms`)다. 근거 확정 후 `evidence.orders` Zod 검증을 생략해 추가 스키마 비용을 줄이고, 주기적 폴링 금지 원칙으로 실시간 체결 경로를 차단하지 않는다.
- **주기적 폴링 금지 원칙**: 본 조회는 Node 단일 이벤트 루프 위에서 동기식 SQLite 읽기를 수행하므로 실시간 WebSocket 체결·통보 처리를 방해하지 않도록 `/api/kis/ledger`와 `/api/kis/history`에 주기적 폴링(타이머 반복 호출)을 절대 두지 않으며, 화면 진입·사용자 수동 새로고침·`reconciledAt` 변경 시에만 호출한다.
