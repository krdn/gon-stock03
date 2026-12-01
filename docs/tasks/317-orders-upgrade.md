# 작업: `/orders` 주문·체결 관리 허브 업그레이드 (PR-1 백엔드·계약·문서)

기준 이슈: https://github.com/krdn/gon-stock03/issues/317 (`Refs #317`)

- 상태: 검증 대기 (PR-1 초안 PR 생성 단계 · PR-2 후속 예정)
- 목표·완료 조건:
  - **PR-1 (`dev-core`, 현재 범위)**: 핵심 5개 서버 파일·DDL 0줄 동결 상태에서 `/orders` 업그레이드에 필요한 로컬 읽기 전용 원장 보강(`fillAmount`, `confirmedCancelQty`, `executionObservedAt`, `origin`, `instrumentName`), 화이트리스트 단건 감사 타임라인(`GET /api/kis/audit?requestId=...&view=timeline`), `/paper` 하위 호환 보존, 오류 원문 은닉(`500`), 격리 단위·보안·성능 테스트 및 설계 문서를 완결한다.
  - **PR-2 (`dev-ui`, 후속 예정)**: PR-1 브랜치를 기반으로 `src/pages/Orders.tsx` 분리, KIS 기본 2축 전환, 모던 핀테크 클린 라이트 UI/UX, DEMO 인라인 정정, 온디맨드 감사 타임라인·로컬 내보내기 UI 및 Playwright E2E를 완결한다.
- 허용된 작업·제외 범위:
  - PR-1 허용 경로: `shared/contracts.ts`, `server/order-history.ts`, `server/http.ts`, `tests/*.test.ts`(`tests/browser/**` 제외), `docs/intent/orders-upgrade.md`, `docs/plans/orders-upgrade.md`, `docs/tasks/317-orders-upgrade.md`
  - PR-1 동결 경로(0줄): `server/kis.ts`, `server/realtime.ts`, `server/paper.ts`, `server/store.ts`, `server/engine.ts`, `src/**`, `tests/browser/**`
  - 제외 범위: KIS 실전/모의 외부 API 호출, 실제 주문·취소·전략 실행, 운영 DB·운영 서버(`192.168.0.5`)·로컬 `4303`/`4304` 접촉, `main` 병합
- 선행 작업·의존관계:
  - 3자 설계 협의(`Gemini 4 Neon × Claude Opus 5.5 × Codex Astra 6.2`) 및 `decision-arbiter` `TIER_1` 승인 완료
  - 배포 시 서버 PR-1 선배포, 롤백 시 화면 PR-2 선롤백 순서 준수
- 이슈 / PR:
  - 이슈: [#317](https://github.com/krdn/gon-stock03/issues/317)
  - PR: PR-1 초안 PR (생성 후 연결)
- 작업 브랜치 / 기준 SHA:
  - 브랜치: `feat/orders-p1-backend-317` (기준 `origin/main` `fc805d6c37f90de9ba03dbe27ad4f4dbfd6ff992`)

## 먼저 읽을 자료

- 의도 문서: [`docs/intent/orders-upgrade.md`](../intent/orders-upgrade.md)
- 상세 설계·분할 계획: [`docs/plans/orders-upgrade.md`](../plans/orders-upgrade.md)
- 공유 계약: `shared/contracts.ts` (`paperLedgerSchema`, `averageFillPrice`, `auditTimelineResponseSchema`)
- 원장 읽기 보강: `server/order-history.ts` (`displayOrders`, `attachInstrumentNames`, `projectAuditTimeline`, `orderHistory`)
- HTTP 경로: `server/http.ts` (`GET /api/kis/ledger`, `GET /api/kis/history`, `GET /api/kis/audit`)
- 회귀·보안 테스트: `tests/orders.test.ts`

## 수용 기준 및 검증 체크리스트 (PR-1)

- [x] 핵심 5개 서버 파일(`kis.ts`, `realtime.ts`, `paper.ts`, `store.ts`, `engine.ts`) 및 `src/**`, `tests/browser/**` 변경 0줄 확인
- [x] SQLite DDL·인덱스·`schema_version`(1) 무변경, `/api/kis/cancel`·`/api/kis/revise` `409 (vts-change-blocked)`, `POST /api/orders/cancel` `400` 회귀 통과
- [x] `paperLedgerSchema` 선택 표시 필드 5종 `.optional().catch(undefined)` 격리, 기존 수량 불변식 유지, `averageFillPrice()` 단위 테스트 통과
- [x] `displayOrders(db)` 체결·취소 근거 경계 11종 + `null` 행 + 손상 감사 JSON 격리 + `dailyHolding().entryPrice` 일치 검증 통과
- [x] 장전 출처(`origin`) `strategy` / `morning_claim` / claim 삭제 후 `morning_signals.request` / `NULL` 행 / 구형 스키마(`undefined` 유지, 수동 오분류 금지) / DB 간 교차 조인 금지 검증 통과
- [x] 활성 `Store.masterData()` 요청당 최대 1회 조회(주문 0건 미조회, 실패 시 생략) 및 아카이브 읽기 전용 열람(바이트 해시 불변, 닫힌 WAL DB `-wal`/`-shm` 신규 생성 0건, KIS 호출 0회) 검증 통과
- [x] `/paper` 하위 호환 잠금(`organization`, `message`, `cancellation`, 전체 `minimumRun`, `strategyBudget` 보존 및 `PaperCancellation` 대조 호환) 검증 통과
- [x] `GET /api/kis/audit?requestId=...&view=timeline` 카나리 0바이트·최신 20건 시간순·`total`·잘못된 쿼리 `400` 거부·손상 JSON `500` 원문 은닉 검증 통과
- [x] `500×3×50` 합성 원장 + `4,300`종목 마스터 기준 커밋(`fc805d6`) 대비 응답 시간 중앙값 실측 완료
- [x] 오프라인 환경에서 `npx tsc --noEmit && npm test && npm run build` 전체 통과

## 현재 결과

- 완료한 변경:
  - `shared/contracts.ts`: 선택 표시 필드 5종, `averageFillPrice`, `auditTimelineEntrySchema`, `auditTimelineResponseSchema` 추가
  - `server/order-history.ts`: `displayOrders` 체결·취소 근거 및 장전 출처 보강, `attachInstrumentNames`, `projectAuditTimeline`, 닫힌 WAL 아카이브 `immutable=1` 읽기 전용 열람 적용
  - `server/http.ts`: `/api/kis/ledger` 종목명 첨부·원본 필드 보존·오류 은닉 `500`, `/api/kis/audit` `view=timeline` 분기·쿼리 `400` 검증·오류 은닉 `500` 적용
  - `tests/orders.test.ts`: 필수 단위·보안·하위 호환·무부작용 회귀 테스트 7개 묶음 추가
  - `docs/intent/orders-upgrade.md`, `docs/plans/orders-upgrade.md`, `docs/tasks/317-orders-upgrade.md` 작성
- 미검증·남은 작업:
  - PR-1 타 모델 계열 자동 감사 통과 확인
  - PR-2(`dev-ui`) 프론트엔드 모듈 분리·UI 재편·DEMO 인라인 정정·온디맨드 감사 타임라인/내보내기 UI·Playwright E2E 및 4개 뷰포트 브라우저 실측
- 실패·차단 원인과 반복하지 않을 시도:
  - 닫힌 WAL 모드 SQLite 파일을 일반 경로 `{ readOnly: true }`로 열면 SQLite WAL VFS가 빈 `-wal`/`-shm` 파일을 디스크에 생성하므로, `-wal`이 없는 닫힌 아카이브는 `file:///...?immutable=1` URI와 `{ readOnly: true }`를 함께 사용해 파일 생성 부작용을 원천 차단했다.
- 결정과 이유:
  - `/api/kis/ledger` 기존 응답의 `organization`·`message`와 `view` 없는 `/api/kis/audit` raw 응답은 `/paper` 취소 대조·복구 호환을 위해 보존하고 알려진 잔여 노출로 문서에 명시했다.

## 다음 행동

PR-1 초안 PR의 CI 및 독립 리뷰 통과를 확인한 뒤, `feat/orders-p1-backend-317` 브랜치를 기반으로 PR-2(`dev-ui`) 자식 브랜치를 분기해 `docs/plans/orders-upgrade.md` §5의 화면·E2E 구현을 진행한다.

## 새 세션 시작 문구

> docs/STATE.md와 docs/tasks/317-orders-upgrade.md를 읽고, 먼저 읽을 자료 및 이슈 #317·관련 PR·CI를 확인해 다음 행동부터 이어가줘. 이전 대화와 전체 파일은 다시 읽지 말고, 필요한 부분만 추가로 확인해.
