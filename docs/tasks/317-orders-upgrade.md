# 작업: `/orders` 주문·체결 관리 허브 업그레이드 (PR-1 백엔드·계약·문서)

기준 이슈: https://github.com/krdn/gon-stock03/issues/317 (`Refs #317`)

- 상태: 검증 대기 (PR-1 초안 PR #318 2차 재감사 4건 반영 완료 · PR-2 후속 예정)
- 목표·완료 조건:
  - **PR-1 (`dev-core`, 현재 범위)**: 핵심 5개 서버 파일·DDL 0줄 동결 상태에서 `/orders` 업그레이드에 필요한 로컬 읽기 전용 원장 보강(`fillAmount`, `confirmedCancelQty`, `executionObservedAt`, `origin`, `instrumentName`), 화이트리스트 단건 감사 타임라인(`GET /api/kis/audit?requestId=...&view=timeline`), `/paper` 하위 호환 보존, 오류 원문 은닉(`500`), 격리 단위·보안·변이 민감도·성능 테스트 및 설계 문서를 완결한다.
  - **PR-2 (`dev-ui`, 후속 예정)**: PR-1 브랜치를 기반으로 `src/pages/Orders.tsx` 분리, KIS 기본 2축 전환, 모던 핀테크 클린 라이트 UI/UX, DEMO 인라인 정정, 온디맨드 감사 타임라인·로컬 내보내기 UI 및 Playwright E2E를 완결한다.
- 허용된 작업·제외 범위:
  - PR-1 허용 경로: `shared/contracts.ts`, `server/order-history.ts`, `server/http.ts`, `tests/*.test.ts`(`tests/browser/**` 제외), `docs/intent/orders-upgrade.md`, `docs/plans/orders-upgrade.md`, `docs/tasks/317-orders-upgrade.md`
  - PR-1 동결 경로(0줄): `server/kis.ts`, `server/realtime.ts`, `server/paper.ts`, `server/store.ts`, `server/engine.ts`, `src/**`, `tests/browser/**`
  - 제외 범위: KIS 실전/모의 외부 API 호출, 실제 주문·취소·전략 실행, 운영 DB·운영 서버(`192.168.0.5`)·로컬 `4303`/`4304` 접촉, `main` 병합
- 선행 작업·의존관계:
  - 3자 설계 협의(`Gemini 4 Neon × Claude Opus 5.5 × Codex Astra 6.2`) 및 `decision-arbiter` `TIER_1` 승인 완료
  - 배포 시 **서버 PR-1(`view=timeline` 포함) 먼저 반영·확인 후 화면 PR-2 활성화**, 롤백 시 **화면 PR-2 선롤백 → 서버 PR-1 후롤백** 순서 준수
- 이슈 / PR:
  - 이슈: [#317](https://github.com/krdn/gon-stock03/issues/317)
  - PR: [#318](https://github.com/krdn/gon-stock03/pull/318) (PR-1 초안 PR)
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
- [x] `paperLedgerSchema` 선택 표시 필드 5종 `.optional().catch(undefined)` 격리, 기존 수량 불변식 유지, 주문 본문 위조 표시 필드 제거, 손상 `brokerId`/`organization` 생략 후 소비자 `paperLedgerSchema.parse()` 정합성 검증, `averageFillPrice()` 단위 테스트 통과
- [x] `displayOrders(db)` 체결·취소 근거 경계 11종 + 개별 불일치 표(11항목) + KIS 기관번호 계약(`/^[0-9]{1,5}$/` 및 `> 0`) 기반 타 기관 제외 및 손상 기관번호·숫자형 주문번호·손상 `orderType` 양방향 모호 기각 + 구형 원장 역순 감사 `lastMatchedAt` 최댓값 보존(근거 채택 후 `evidence.orders` 검증 생략) + 정상 단일 근거 `dailyHolding().entryPrice` 일치 검증 통과
- [x] 장전 출처(`origin`) `strategy` / `morning_claim` / claim 삭제 후 `morning_signals.request` / `NULL` 행 / 구형 스키마(`undefined` 유지, 수동 오분류 금지) / DB 간 교차 조인 금지 검증 통과
- [x] 활성 `Store.masterData()` 요청당 최대 1회 조회(손상 행 개별 건너뛰기, `instruments` → `removed` 충돌 우선순위, 주문 0건 미조회, 실패 시 생략) 및 아카이브 3분기 보장: **새 sidecar 생성 0건, DB·WAL 바이트 불변 (`-journal` 및 `-shm` 없는 `-wal` 단독 차단, `-wal`+`-shm` 공존 시 일반 `readOnly`, sidecar 부재 시 `immutable=1`)**, `readPreparedRun()`·강제 종료 WAL 최신 커밋 열람 및 KIS 호출 0회 검증 통과
- [x] `/paper` 하위 호환 잠금(`paper.cancellation(store.paperOrders())` 원본 행 전달, `organization`, `message`, `paperCancellationSchema`·`expiresAt`·`reason`, `policy` 포함 전체 `minimumRun`, `strategyBudget` 보존 및 `PaperCancellation` 대조 호환) 검증 통과
- [x] `GET /api/kis/audit?requestId=...&view=timeline` 허용 쿼리 키(`requestId`·`view`) 화이트리스트 및 변형 키 전수 `400` 거부·카나리 0바이트·비정렬 삽입 시 시간순 정렬·최신 20건 상한·손상 JSON `500` 원문 은닉 검증 통과
- [x] `500×3×50` 합성 원장 + `4,300`종목 마스터 기준 커밋(`fc805d6`) 대비 일반(`59.07 ms`) 및 근거 부재 최악 조건(`52.46 ms`) 응답 시간 재실측 완료
- [x] 오프라인 환경에서 `npx tsc --noEmit && npm test && npm run build` 및 `infisical scan` 전체 통과

## 현재 결과

- 완료한 변경:
  - `shared/contracts.ts`: 선택 표시 필드 5종, `averageFillPrice`, `auditTimelineEntrySchema`, `auditTimelineResponseSchema` 추가
  - `server/order-history.ts`: 아카이브 3분기 sidecar 정책(`-journal` 및 단독 `-wal` 차단, `-wal`+`-shm` 일반 `readOnly`, sidecar 부재 `immutable=1`), 손상 비유효 `brokerId`/`organization` 표시 객체 생략, KIS 기관번호 계약 기반 타 기관 제외 및 손상 기관 모호 기각, 근거 확정 후 `evidence.orders` 생략 경량 최적화 적용
  - `server/http.ts`: `/api/kis/ledger` `paper.cancellation(store.paperOrders())` 원본 행 보존·종목명 첨부·오류 은닉 `500`, `/api/kis/audit` 쿼리 키 화이트리스트(`requestId`·`view` 외 전수 `400`)·`view=timeline` 투영·오류 은닉 `500` 적용
  - `tests/orders.test.ts`: 아카이브 3분기 sidecar 5종, 손상 식별자 소비자 `paperLedgerSchema.parse()` 통과, 기관번호 계약·양방향 모호성·유효하지 않은 `orderType` 변이 등 총 19개 테스트 블록 완비
  - `docs/intent/orders-upgrade.md`, `docs/plans/orders-upgrade.md`, `docs/tasks/317-orders-upgrade.md` 정밀 보정
- 미검증·남은 작업:
  - PR [#318](https://github.com/krdn/gon-stock03/pull/318) 최종 핀셋 커밋 원격 CI 및 재감사 확인
  - PR-2(`dev-ui`) 프론트엔드 모듈 분리·UI 재편·DEMO 인라인 정정·온디맨드 감사 타임라인/내보내기 UI·Playwright E2E 및 4개 뷰포트 브라우저 실측
- 실패·차단 원인과 반복하지 않을 시도:
  - `-wal` 존재 아카이브를 무조건 차단하면 기존 `readOnly` 열람 원장이나 `readPreparedRun()` 호출 원장, WAL 커밋 후 강제 종료 원장(`-wal`+`-shm` 공존)까지 `unavailable`이 되고, 반대로 `-wal`을 `immutable=1`로 열면 WAL 최신 커밋이 누락된다. 따라서 `-journal` 또는 `-shm` 없는 단독 `-wal`만 차단하고 `-wal`+`-shm` 공존은 일반 `readOnly`, sidecar 부재는 `immutable=1`로 분기한다.
- 결정과 이유:
  - 손상된 비문자열 `brokerId`/`organization`은 표시 객체에서 추정 문자열 변환 없이 `undefined`로 생략해 소비자 `paperLedgerSchema.parse()` 실패를 막되, `paper.cancellation()`에는 `store.paperOrders()` 원본을 그대로 넘겨 취소 검증 계약을 보존했다.

## 다음 행동

PR [#318](https://github.com/krdn/gon-stock03/pull/318)의 원격 CI 및 최종 교차 감사 통과를 확인한 뒤, `feat/orders-p1-backend-317` 브랜치를 기반으로 PR-2(`dev-ui`) 자식 브랜치를 분기해 `docs/plans/orders-upgrade.md` §5의 화면·E2E 구현을 진행한다.

## 새 세션 시작 문구

> docs/STATE.md와 docs/tasks/317-orders-upgrade.md를 읽고, 먼저 읽을 자료 및 이슈 #317·PR #318·CI를 확인해 다음 행동부터 이어가줘. 이전 대화와 전체 파일은 다시 읽지 말고, 필요한 부분만 추가로 확인해.
