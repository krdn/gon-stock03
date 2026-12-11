# 작업 인수인계

기준: `2026-12-11` · `origin/main` `c190ed6` (PR #445·#446·#447 병합, #558 Phase 1~3) · [워크플로](WORKFLOW.md)
화면: **18개 라우트**(업무 17개 + `/guide` #338, `/backtest/williams` #403·#406 포함) · [화면 기준표](architecture/screen-inventory.md) · [사용 가이드](v1-guide.archify.md)

## 완료 (#304~#447 · #558)

- **화면·UX·차트**: #304~#366(v2 기본 화면·`/design`·`/trade` 10호가·`/dashboard` 라이트·`/orders` 2축·`/guide`·모바일 `/risk`), #398(UI 폴링 지혈), #403·#406(`/backtest/williams` 2단계 장전 알파 실험실·FRED), #436(설정·`/paper` 한도 요약), #558(`#445·#446`+Phase 3: 애널리스트 통합 차트 코어·API·`/paper`·`/strategies`·`/backtest`).
- **자율·원장·KIS·운영**: #327~#367(자율 관제·Phase 0/1A/1B 원장·위험배선·마스킹), #388·#392·#397(로컬 systemd 운영 분리·`healthz/readyz`), #408~#414·#419(비밀 마스킹·업종 매핑·WS 재연결·ETF 상한 차감·롤백), #421(ETF PDF 일별 수집·스냅샷), #425(CI `ubuntu-24.04` 고정), #431·#432·#438·#439·#443(28종목·-135일 일봉·평일 08:40 자동 무장·고가주 청산·KRX 중간가·`H0STCNI9` 체결통보 정규화).
- **연구·검증·위생**: #321~#376(퀀트 코어·7탭·`ResearchStore` 단일 연결), #422(2024~2026 다중자산 무스누핑 알파 검증), #426·#429·#430(모의 전진 검증 Slice 1~3 무주문 그림자 원장·읽기 UI·18:15 이중 시세·외부 증인), #378~#396·#402·#418·#420(감사·보안·테스트 격리 정리).

## 대기 이슈 (OPEN 17건)

- **로드맵 (4건)**: #334(`/paper` shadow 실증) · #346(Phase 2 `paper_probation`·대통합) · #347(Phase 3 `192.168.0.5` Docker·Lease) · #197(장전 모의 수용)
- **후속·정책 (5건)**: #333(기업행위 원장) · #337(2027 KRX 대조) · #320(`/orders` 항목 7) · #423(08:30 장전 가드) · #440(2027 KRX 세션·신규주, ~12-28)
- **감사·CI·위생 (8건)**: #424 · #427 · #428 · #435 · #437 · #441 · #442 · #444

## 단일 기준 문서 · 경계

- **아키텍처**(`graphify-out` 폐기): [구조도](../gon-stock03-structure.html) · [프로젝트 지도](../.project-map/index.html) · [사용 가이드](v1-guide.archify.md) · [화면 기준표](architecture/screen-inventory.md) · [시스템 설계](architecture/workbench.md)
- **운영**: [KIS 자동 주입](operations/kis-auto-injection.md) · [로컬·격리 테스트](operations/orca-dev-testing.md) · [Infisical](INFISICAL.md). 실거래(Plane L) 영구 잠금·수익성 보장 금지, 주문·취소·전략 기동·운영 배포는 별도 승인 필수.
