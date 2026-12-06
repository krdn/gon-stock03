# 작업 인수인계

[상위 이슈 #1](https://github.com/krdn/gon-stock03/issues/1) · 개인 PC에서 국내 주식·ETF 모의 주문과 전략을 검증한다. [시스템 개요](architecture/figures/gon-stock-overview.png) · [개발 워크플로](WORKFLOW.md)
기준: `2026-11-30` · `origin/main` `6ebdcdc1` (PR #300 병합). 전 화면 **16/16** UI/UX v2 업그레이드 완료.

## 전 화면 16/16 완료 (UI/UX v2 · 선행 전략 스튜디오)

| 화면 | 근거 PR · main 병합 SHA |
| --- | --- |
| `/settings` 연결·설정 | #259 `712ee8f` · #275 `66aac9d` |
| `/trade` 트레이딩 | #261 `9ddfd30` |
| `/orders` 주문·체결 | #263 `9460dd2` · #317 업그레이드(#318 `9e98fda` · #319 `e4539cc`, 후속 정리 [#320](https://github.com/krdn/gon-stock03/issues/320)) |
| `/portfolio` 포트폴리오 | #265 `1808799` |
| `/risk` 위험관리 | #267 `7bbb32e` |
| `/journal` 매매일지 | #269 `61eedb1` |
| `/alerts` 알림·이벤트 | #271 `f387cef` |
| `/data` 데이터 상태 | #273 `59578f5` |
| `/settings/trading` 매매 설정 | #277 `4097a33` · 후속 #282 `d16cc4d` |
| `/paper` KIS 모의 매매 | #280 `363e8e2` · 후속 #282 `d16cc4d` |
| `/dashboard` 대시보드 | #284 `1a17f6f` · 후속 #298 `946d461` |
| `/market` 시장 탐색 | #289 `db5429e` · 후속 #298 `946d461` |
| `/watchlist` 관심종목 | #296 `81828a7` · 후속 #298 `946d461` |
| `/design` 설계실 | #300 `6ebdcdc1` (기준시점 후속: [#301](https://github.com/krdn/gon-stock03/issues/301) 비차단 Low 3건 OPEN) |
| `/strategies` · `/backtest` | 선행 1~5단계 #231~#254 `f268790` (목표 20종 중 18종 구현, 08·17 제외, [전략 기준표](plans/strategy-rules.md)) |

## 보안 · CI · 테스트 하드닝

- **CI 시크릿 스캔**: [#286](https://github.com/krdn/gon-stock03/pull/286) `0527e8d` · GitHub Actions 결정론적 `@infisical/cli` `infisical scan` 차단 게이트 및 로컬 사전 검사 가이드([INFISICAL](INFISICAL.md)).
- **병렬 E2E 포트 격리**: [#291](https://github.com/krdn/gon-stock03/pull/291) `bd4ca86` · 동적 `E2E_PORT` 및 보조 fixture 23곳 `listen(0)` 전환.
- **E2E 마운트 레이스 해소**: [#294](https://github.com/krdn/gon-stock03/pull/294) `13fa1ea` · `trading-settings.spec.ts` 초기 마운트 `<Routes key={instanceId}>` 레이스 수정.
- **기준선 검증 (PR #300 · `6ebdcdc1`)**: PR #300 본문 보고 및 개별 CI 로그(`46347102455`) 기준 단위 `438/438`, 격리 Playwright E2E `478/478`, PR CI `4/4` 통과. 병합 후 `main` CI 및 문서 Draft CI와는 별개 기록.
- **`/orders` 업그레이드 및 후속 정리 (`#317` · `#320`)**: [#318](https://github.com/krdn/gon-stock03/pull/318)(`9e98fda`)·[#319](https://github.com/krdn/gon-stock03/pull/319)(`e4539cc`)로 KIS 기본 2축 전환·원장 보강·클린 라이트 UI/UX 완료(이슈 [#317](https://github.com/krdn/gon-stock03/issues/317) 종결). 후속 이슈 [#320](https://github.com/krdn/gon-stock03/issues/320)의 항목 1~6(닫힌 감사 패널 재조회 E2E 대기 조건, PR-1 변이 테스트 5종, `syncStateAfterAction` 15초 총량 타임아웃, 기간 필터 탭 복귀 표·`<details>`·포커스 유지 + Fail-Closed, 성능/엣지 문서 정밀화)을 정리하며, 항목 7(`/paper` 호환 raw `/api/kis/audit` DTO 전환)은 Phase 2 [#346](https://github.com/krdn/gon-stock03/issues/346) 연계 범위로 유지한다.

## 운영 · 미검증 경계 · 재개

- **모의 수용 · 예외**: [#25](https://github.com/krdn/gon-stock03/issues/25) 2026-11-20 종결(CLOSED). 실제 KIS 모의계좌 부분체결 직후 잔량 취소 미관측 예외 1건([수용 기록](verification/2026-11-20-paper-acceptance.md)).
- **장전 운용 · 후속 대기**: [#197](https://github.com/krdn/gon-stock03/issues/197) 승인 기반 KIS 모의 운용 장중 수용 대기(OPEN) · [#205](tasks/205-morning-briefing.md) 브리핑 · [#218](https://github.com/krdn/gon-stock03/pull/222) 스캔 재시도 · [#221](https://github.com/krdn/gon-stock03/issues/221) 인벤토리 · [#213](https://github.com/krdn/gon-stock03/pull/227)/[#256](operations/kis-auto-injection.md#opendart-선택-키) OpenDART.
- **개발 · 시세 동기화**: [Orca 4303/4304·격리 4314 가이드](operations/orca-dev-testing.md) · [#212 장후 동기화](plans/212-market-data-sync.md) 11-27 일회 실증(정기 실행·범위 밖 미검증).
- **금지 · 미검증 경계**: 실계좌 수익성 미검증, 거래·수익성 보장 금지. 다종목·05·20 KIS 실시간 차단 유지. 주문·취소·전략 실행은 별도 승인 필요.
- **재개 순서**: 현재 작업 파일·필수 읽기 목록·원격 이슈/PR/CI를 대조해 이어간다. [통합 상태](verification/2026-11-17-consolidated-status.md) · [KIS 자동 주입](operations/kis-auto-injection.md).
