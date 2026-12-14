# 작업 인수인계

기준: `2026-12-14` · `origin/main` `e2e6c2e3` (PR `#448`~`#454` 병합 완료) · [워크플로](WORKFLOW.md)
화면: **18개 라우트**(업무 17개 + 상단바 읽기 전용 `/guide` 1개, `/backtest/williams`·`/settings/trading` 포함) · [화면 기준표](architecture/screen-inventory.md) · [사용 가이드](v1-guide.archify.md)

## 완료 (`#304`~`#454`)

- **차트·화면·UX**: `#304`~`#366`(v2·10호가·클린 라이트·`/guide`), `#398`(`ClockContext`·`usePageVisibility`), `#403`·`#406`(`/backtest/williams` 3모드), `#436`(한도 요약 카드), `#445`·`#446`·`#448`(`/paper`·`/strategies`·`/backtest` 애널리스트 통합 차트·매매 타점·보유 음영·다종목 리밸런싱), `#450`(`/paper` 포지션·당일 체결 요약·WS 정상/REST 지연 분리 UX).
- **자율·원장·KIS·운영**: `#327`~`#367`(자율 관제·체결/소유권 원장·마스킹), `#388`·`#392`·`#397`(systemd 리스너 분리·평일 08:40 자동 무장), `#421`(ETF PDF), `#425`(CI `ubuntu-24.04`), `#431`~`#443`(28종목·KRX 중간가·`H0STCNI9`), `#452`(P0 단주 미만 절사·7곳 쓰로틀·감사 보호·매수 시세 TTL 분리), `#454`(P1 D+2 가수도정산금 `resolveAutopilotTradableCash`·체결 정산 잔여 예산 재배분).
- **연구·위생**: `#321`~`#376`(퀀트 코어·7탭·`ResearchStore`), `#422`(무스누핑 알파), `#426`·`#429`·`#430`(모의 전진 검증 무주문 그림자 원장), `#449`(`portfolio-rules-v3` E2E teardown 경합 해소).

## 대기 이슈 (OPEN 20건)

- **로드맵 (4건)**: `#334`(`/paper` shadow 실증) · `#346`(Phase 2 `paper_probation`·대통합) · `#347`(Phase 3 `192.168.0.5` Docker·Lease) · `#197`(장전 모의 수용)
- **후속·정책 (5건)**: `#333`(기업행위 원장) · `#337`(2027 KRX 대조) · `#320`(`/orders` 항목 7) · `#423`(08:30 장전 가드) · `#440`(2027 KRX 세션·신규주, ~12-28)
- **감사·CI·위생 (11건)**: `#455`(#454 후속) · `#453`(#452 후속) · `#451`(#450 후속) · `#444` · `#442` · `#441` · `#437` · `#435` · `#428` · `#427` · `#424`

## 단일 기준 문서 · 경계

- **아키텍처**(`graphify-out` 폐기): [아틀라스](../.project-atlas/) · [구조도](../gon-stock03-structure.html) · [프로젝트 지도](../.project-map/index.html) · [사용 가이드](v1-guide.archify.md) · [화면 기준표](architecture/screen-inventory.md) · [시스템 설계](architecture/workbench.md)
- **운영**: [KIS 자동 주입](operations/kis-auto-injection.md) · [로컬·격리 테스트](operations/orca-dev-testing.md) · [Infisical](INFISICAL.md). 실거래(Plane L) 영구 잠금·수익성 보장 금지, 주문·취소·전략 기동·운영 배포는 별도 승인 필수.
