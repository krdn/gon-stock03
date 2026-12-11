# 작업 인수인계

기준: `2026-12-11` · `origin/main` `d8d2478` (PR #445·#446 병합, #558 Phase 1·2 완료) · [워크플로](WORKFLOW.md)
화면: **17개 라우트**(업무 16개 v2 + 상단바 읽기 전용 `/guide` #338) 완료 · [전체 17개 화면 기준표](architecture/screen-inventory.md) · [사용 가이드](v1-guide.archify.md)

## 완료 (#304~#376)

- **화면·UX**: #304(#301, `/design`), #305·#308·#310·#311·#366(#307·#312, `/trade` 10호가·분봉·DEMO 정정/시장가·세율 단일화), #309(`/dashboard` 클린 라이트), #318·#319·#322·#364(#317, `/orders` 분리·KIS 2축·감사·내보내기·탭 복귀), #338(`/guide`), #342(모바일 `/risk`), #558(`PR #445·#446` + Phase 3: `/paper`·`/strategies`·`/backtest` 애널리스트 차트 통합).
- **자율·원장·KIS·CI**: #327·#328·#331(`PaperAutopilotCockpit`·자가갱신), #339(KIS 500·GET 재시도), #342·#343(Phase 0 6대 불변식), #348~#350(Phase 1A 체결원장·`position_owners`·`foreign_orders`·백업·systemd), #353~#356·#359(Phase 1B 4레인·IPC/WAL·`Store.read()` 캐시·위험배선), #367(#360, Authorization 마스킹), #314·#315·#361·#374(CI 2-shard·격리·시계고정).
- **연구·데이터**: #321·#323~#326·#329·#330(퀀트 코어·RSI·`.local/research.sqlite`·7탭·일봉 CLI·피드백), #335·#336·#363·#365(2027 KRX·2028 Fail-Closed·`corporate_action_factors`·원주가 교차검증·TEMP 트리거), #352·#376(#358, 워커 격리·`ablation-db` CAS/승격 `ResearchStore` 단일 연결).

## 대기 이슈 (OPEN 16건)

- **로드맵**: #334(`/paper` shadow 실증) · #346(Phase 2 `paper_probation`·대통합) · #347(Phase 3 `192.168.0.5` Docker·Lease) · #197(장전 모의 수용)
- **후속**: #333(기업행위 원장) · #337(2027 KRX 대조) · #316(CI/E2E·12-15 재검토) · #320(`/orders` 항목 7)
- **감사 Minor**: #368·#369·#370·#371·#372·#373·#375·#377

## 단일 기준 문서 · 경계

- **아키텍처**(`graphify-out` 폐기): [구조도](../gon-stock03-structure.html) · [프로젝트 지도](../.project-map/index.html) · [사용 가이드](v1-guide.archify.md) · [17개 화면 기준표](architecture/screen-inventory.md) · [시스템 설계](architecture/workbench.md)
- **운영**: [KIS 자동 주입](operations/kis-auto-injection.md) · [로컬·격리 테스트](operations/orca-dev-testing.md) · [Infisical](INFISICAL.md). 실거래(Plane L) 영구 잠금·수익성 보장 금지, 주문·취소·전략 기동·운영 배포는 별도 승인 필수.
