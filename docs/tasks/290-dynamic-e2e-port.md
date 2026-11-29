# 작업: 다중 워커 병렬 E2E 무충돌을 위한 동적 `E2E_PORT` 및 보조 fixture `listen(0)` 전환

기준 이슈: https://github.com/krdn/gon-stock03/issues/290

- 상태: 검증 대기 (Draft PR)
- 목표·완료 조건:
  - `process.env.E2E_PORT`(정수, `1024..65535`, `4303`/`4304` 제외, 미지정 시 `4314`)로 Playwright 메인 E2E 포트를 동적 분리하고 CI(`application.yml`) 기본 `4314` 동작을 100% 유지한다.
  - 4개 브라우저 스펙의 보조 fixture 서버(23곳: `4332`, `4334`~`4355`, `4387`/`4388`)를 OS 동적 포트(`listen(0)`)와 `[E2E_PORT, 0]` 허용 Origin·URL 포트 치환 헬퍼로 전수 전환한다.
  - `npm run typecheck`, `npm test`, `npm run build`, 비기본 포트(`E2E_PORT=4524`) 전체 E2E, 서로 다른 `E2E_PORT`(`4525`, `4526`) 동시 2프로세스 병렬 E2E 및 Draft PR 원격 CI 통과를 확인한다.
- 허용된 작업·제외 범위:
  - 허용: `playwright.config.ts`, `scripts/e2e-server.ts`, `tests/browser/e2e-port.ts`, `tests/browser/workbench.spec.ts`, `tests/browser/strategy-rules-v2.spec.ts`, `tests/browser/portfolio-rules-v3.spec.ts`, `tests/browser/trading-settings.spec.ts`, `tests/e2e-port.test.ts`, `docs/operations/orca-dev-testing.md`, `docs/tasks/290-dynamic-e2e-port.md`.
  - 제외: 열린 PR(#289) 변경 파일, 공유 파일(`docs/STATE.md`, `src/pages/*`, `src/specs.ts`, `graphify-out/*`), `docs/verification/*`, `scripts/pilot/*`, 로컬 `4303`/`4304` 및 메인 체크아웃·`.local/workspace.sqlite`, `main` 병합·Draft 해제·강제 푸시.
- 선행 작업·의존관계: Orchestrator Item #206 (`C3` 블라인드 교차 검증 확정 사양)
- 이슈 / PR: #290 / Draft PR 생성 예정
- 작업 브랜치 / 마지막 확인 SHA: `krdn/dynamic-e2e-port` / 베이스 `0527e8d`

## 먼저 읽을 자료

- `playwright.config.ts`, `scripts/e2e-server.ts`, `tests/browser/e2e-port.ts`
- `server/http.ts` (`makeServer` 205-210행, `ports.includes(0)` 579-589행), `server/index.ts` (25, 34행)
- `tests/browser/workbench.spec.ts`, `tests/browser/strategy-rules-v2.spec.ts`, `tests/browser/portfolio-rules-v3.spec.ts`, `tests/browser/trading-settings.spec.ts`
- `docs/operations/orca-dev-testing.md`

## 현재 결과

- 완료한 변경:
  - 공용 헬퍼 `tests/browser/e2e-port.ts` 추가 (`DEFAULT_E2E_PORT`, `resolveE2ePort`, `resolveOptionalFixturePort`, `E2E_PORT`, `E2E_BASE_URL`, `listenFixtureServer`, `rewriteUrlPort`).
  - `playwright.config.ts`와 `scripts/e2e-server.ts`를 동적 `E2E_PORT`(미지정 시 `4314`, `reuseExistingServer: false`, 메모리 DB·KIS 시크릿 공백 유지) 기반으로 전환.
  - 브라우저 스펙 4종(`workbench.spec.ts` 1곳, `strategy-rules-v2.spec.ts` 6곳, `portfolio-rules-v3.spec.ts` 14곳, `trading-settings.spec.ts` 2곳) 총 23개 보조 fixture 서버를 `listen(0)` 동적 포트·`[E2E_PORT, 0]` Origin 허용·`rewriteUrlPort`로 전수 전환.
  - 단위 테스트 `tests/e2e-port.test.ts`(5건) 추가 및 `docs/operations/orca-dev-testing.md` 동적 `E2E_PORT` 안내 보강.
  - 열린 PR(#289) 변경 파일 목록과 교차 대조해 충돌 0건 확인.
- 검사 명령·결과·대상 SHA:
  - `npm ci && npm run typecheck && npm test && npm run build`: 통과 (`npm test` **420/420**, 신규 `tests/e2e-port.test.ts` 5건 포함).
  - `E2E_PORT=4524 npx playwright test --reporter=line`: **460/460 통과** (28개 스펙 파일, 5.3분).
  - 동시 2프로세스 병렬 E2E (`E2E_PORT=4525` × `E2E_PORT=4526`, 4개 fixture 전환 스펙 동시 실행): `4525` **84/84 통과** (1.4분) · `4526` **84/84 통과** (1.4분), `EADDRINUSE` 및 Origin `403` 0건.
  - 금지 포트 가드 실증: `E2E_PORT=4303` (`scripts/e2e-server.ts`) 및 `E2E_PORT=4304` (`playwright.config.ts`) 모두 `RangeError` 즉시 차단.
- 미검증·남은 작업:
  - Draft PR 원격 CI 체크 확인 및 소유자 검토·승인 대기(소유자 승인 전 `main` 병합·Draft 해제 금지).
  - 별도 컨테이너 네임스페이스를 쓰는 `scripts/pilot/*` 실제 컨테이너 기동은 본 작업 범위 외 미실행(`E2E_PORT` 미지정 시 `scripts/e2e-server.ts` 기본 `4314` 하위 호환 유지).
- 실패·차단 원인과 반복하지 않을 시도: 없음.
- 결정과 이유·보존할 사용자 변경: 단일 진실 원천(SSOT)을 위해 `resolveE2ePort`와 fixture 헬퍼를 `tests/browser/e2e-port.ts`에 두고 config·server·specs가 공유한다.

## 다음 행동

Draft PR의 원격 GitHub Actions CI 통과 및 자동 리뷰 결과를 확인한 뒤, 소유자 승인에 따라 병합 여부를 결정한다.

## 새 세션 시작 문구

> docs/STATE.md와 이 작업 파일을 읽고, 먼저 읽을 자료 및 관련 이슈·PR·CI를 확인해 다음 행동부터 이어가줘. 이전 대화와 전체 파일은 다시 읽지 말고, 필요한 부분만 추가로 확인해.
