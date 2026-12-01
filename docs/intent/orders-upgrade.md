# `/orders` 주문·체결 관리 허브 업그레이드 확정 의도 (Statement of Intent)

- **대상 저장소**: `krdn/gon-stock03`
- **기준 GitHub 이슈**: [#317](https://github.com/krdn/gon-stock03/issues/317) (`Refs #317`)
- **협의 주체**: `Gemini 4 Neon × Claude Opus 5.5 × Codex Astra 6.2` 3자 설계 협의 + `decision-arbiter` `TIER_1` 만장일치 승인 + 소유자 확정
- **실행 단계**: 스택 PR 2단계 분할
  - **PR-1 (`dev-core`, 본 단계 — 구현 완료)**: 로컬 읽기 전용 원장 보강(`server/order-history.ts`, `server/http.ts`), 공유 계약(`shared/contracts.ts`), 격리 Node 회귀·보안·성능 테스트(`tests/orders.test.ts`), 의도·설계·작업 문서
  - **PR-2 (`dev-ui`, 후속 예정 — 본 단계 미구현)**: `src/pages/Orders.tsx` 모듈 분리, KIS 기본 2축 전환, 모던 핀테크 클린 라이트 UI/UX, DEMO 인라인 정정, 온디맨드 감사 타임라인 UI, 로컬 CSV/JSON 내보내기, Playwright E2E 갱신·확장

---

## 1. Statement of Intent

| 항목 | 확정 내용 |
| --- | --- |
| **Outcome (목표 결과물)** | `/orders`를 기존 v2 목록에서 격상하여, **검증된 로컬 체결·취소 근거와 출처·종목명을 안전하게 보강한 읽기 전용 KIS 원장 백엔드(PR-1)** 와 **KIS 모의 기본 · 모던 핀테크 클린 라이트 · DEMO 인라인 정정 · 온디맨드 감사 타임라인 · 안전 내보내기 화면(PR-2 예정)** 으로 구성된 실전 주문·체결 관리 허브로 완성한다. |
| **User (대상 사용자)** | 국내 주식·ETF 개인 트레이더(소유자) — 장전·장중·장후에 KIS 모의 원장(현재 실행 및 지난 실행 기록)과 DEMO 연습 주문을 혼동 없이 점검하고, 체결 단가·취소 확인 수량·주문 출처·감사 이력을 근거 중심으로 확인하는 운영자. |
| **Why now (추진 배경)** | `/dashboard`와 `/trade`는 이미 KIS 모의 기본 진입, 모던 핀테크 클린 라이트 디자인, DEMO 인라인 정정 구조로 업그레이드된 반면, `/orders`는 `Trading.tsx` 내부 결합 구조와 기존 제한된 원장 표시 정보에 머물러 있었다. 서버 읽기 경계와 프론트 화면의 위험도를 분리해 순차 완결할 시점이다. |
| **Success (성공 기준)** | 1) **PR-1(완료)**: 핵심 5개 서버 파일·DDL 0줄 동결 상태에서 유일 일치 근거 기반 `fillAmount`·`confirmedCancelQty`·`executionObservedAt`, 장전·전략·수동 `origin`, 활성 마스터 `instrumentName`, 화이트리스트 `GET /api/kis/audit?requestId=...&view=timeline` 및 오류 원문 은닉 `500`을 제공하고 `/paper` 하위 호환과 아카이브 무부작용 읽기를 100% 통과한다.<br>2) **PR-2(예정)**: KIS 기본 전환·외부 DEMO 링크 동기화·1초 tick 재계산 0회·DEMO 정정 안전 잠금·4개 뷰포트 수용 기준 및 전체 E2E를 통과한다. |
| **Constraint (핵심 제약)** | - `server/kis.ts`, `server/realtime.ts`, `server/paper.ts`, `server/store.ts`, `server/engine.ts` **0줄 동결**.<br>- SQLite DDL·인덱스·`schema_version`(1) 변경 0건.<br>- KIS VTS `POST /api/kis/cancel`·`/api/kis/revise` `409 (vts-change-blocked)` 및 DEMO `POST /api/orders/cancel` 현행 `400` 계약 무변경.<br>- 조회 경로의 KIS 외부 네트워크 호출 0회 및 아카이브 무부작용 보장: **새 sidecar 생성 0건, DB·WAL 바이트 불변 (`-journal` 및 `-shm` 없는 `-wal` 단독 차단, `-wal`+`-shm` 공존 시 일반 `readOnly`, sidecar 부재 시 `immutable=1`)**.<br>- `@ts-ignore`, `eslint-disable`, `test.skip`, 기존 안전 테스트 임의 삭제 금지.<br>- 배포 시 **서버 PR-1(`view=timeline` 포함) 먼저 반영·확인 후 화면 PR-2 활성화**, 롤백 시 **화면 PR-2 선롤백 → 서버 PR-1 후롤백** 순서 불변식 준수. |
| **Out of scope (비범위)** | - KIS 실전(LIVE) 계좌 연동 및 실제 KIS 주문·정정·취소·전략 전송 실행.<br>- `/orders` 화면 내 직접 KIS 주문 전송·취소·원격 REST 대조 실행(`/paper` 위임 유지).<br>- 과거 실행 아카이브 주문에 대한 단건 감사 타임라인 API 제공(안정적 원장 식별자 부재로 현 단계 제외).<br>- 다크 모드 전환, `src/App.tsx` 전역 사이드바/셸 전면 리디자인, 이슈 [#312](https://github.com/krdn/gon-stock03/issues/312)(`/trade` 전용 백엔드 후속 정리). |

---

## 2. PR-1 구현 범위와 PR-2 예정 범위의 경계

> [!IMPORTANT]
> 본 문서가 속한 PR-1 시점에서는 **백엔드 읽기 전용 원장 보강·공유 계약·Node 테스트·설계 문서만 제공**된다. 사용자 화면(`src/**`)의 KIS 기본 진입 전환, 평균 체결단가 UI 표시, 감사 타임라인 펼치기, DEMO 인라인 정정, CSV/JSON 내보내기는 **후속 PR-2(`dev-ui`)에서 구현 예정**이며 현 시점에 화면 기능으로 제공 중이지 않다.

1. **체결단가 계산 책임 분리**: 서버는 검증된 정수 합계 `fillAmount`와 UTC ISO 시각 `executionObservedAt`만 전달하고, 평균 체결단가는 공유 순수 함수 `averageFillPrice(order)`로 계산하며 반올림은 PR-2 화면 표시 직전에만 수행한다.
2. **불확실한 값의 추론 금지**: 취소확인수량 차분(`qty - filled - remaining`) 합성, 지정가 대체, 구형 DB의 테이블·열 누락 상태에서 `'manual'` 단정을 모두 금지하고 확인된 근거가 있을 때만 값을 채운다.
3. **보안 경계 투명성**: 신규 추가 표시 필드, `/api/kis/history`, `GET /api/kis/audit?requestId=...&view=timeline` 응답에서는 민감·타 주문·계좌 원문 0바이트 노출을 서버에서 보장하며, `/paper` 호환을 위해 유지한 `GET /api/kis/ledger` 기존 필드(`organization`, `message`)와 `view` 미지정 `/api/kis/audit` raw 응답은 알려진 잔여 노출로 명확히 구분 관리한다.
