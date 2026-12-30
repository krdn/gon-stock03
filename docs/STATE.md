# 작업 인수인계

기준: `2026-12-30` · `origin/main` `875a401` (PR `#523`~`#568` 병합 · `#567` 진행 중) · [워크플로](WORKFLOW.md)
화면: **20개 라우트**(업무·프로젝트 19개 + 상단바 읽기 전용 `/guide` 1개, `/strategies-easy`·`/ontology`·`/backtest/williams`·`/settings/trading` 포함) · [화면 기준표](architecture/screen-inventory.md) · [사용 가이드](v1-guide.archify.md)

## 완료 (`#304`~`#568`)

- **온톨로지 · 쉬운 전략 · 대시보드 (`#530`·`#535`·`#548`~`#568`)**: `/ontology` 5층 3D/4D 라이브 디지털 트윈(WebGPU+TSL 3단 폴백·전략/모의매매/대시보드 관제 렌즈·E2E 롤오버 고정 `#568`), `/strategies-easy` 초보자 계기판·온보딩 개편(`#530`·`#535`), `/dashboard` 경량 2D 미니 차트·스파크라인·마스터 종목명 복원(`#565`).
- **홈서버 Docker · 자율 · 데이터 · KIS (`#524`~`#545`)**: 홈서버 1·2단계 DEMO Fail-Closed 및 `live_paper` 컷오버 패키징·`br-gonstock03`·하드닝(`#536`·`#538`·`#539`·`#544`), 시장가 보호매도 단가·청산 한도 정렬(`#545`), 정규장 확정창·SignalBook·마스터 동기화 경합 해소(`#533`·`#543`), FRED/CBOE/연준 공식 폴백(`#529`), 데모 손실 한도 격리(`#524`), SpannerCG 온보딩(`#534`).
- **AI Alpha · 차트/SSOT · 기반 (`#304`~`#523`)**: AI Alpha Engine v1(`alpha-warehouse.sqlite`·`ml/alpha-factory/`·Shadow API 3종·17:00 KST 자동 스코어·`/strategies` 8탭 `#497`~`#522`), 포트폴리오 FIFO·D+2 정산·WS 실시간가·3대 SSOT·`.project-atlas/`(`#457`~`#496`), 산출물 일괄 갱신(`#523`).

## 열린 PR (OPEN 1건)

- **Draft `#567`** (`krdn/research-spawn-investigate`): `live_paper` 연구 워커 2종 오프라인 격리 허용·`SPAWN_FAILED` 멱등 복구·Tier 0/1/2 경보 분류 (`#568`은 `origin/main` `875a401`에 병합 완료).

## 대기 이슈 (OPEN 32건)

- **로드맵 (4건)**: `#334`(`/paper` shadow 실증, `priority:high`) · `#346`(Phase 2 `paper_probation`·대통합) · `#347`(Phase 3 `192.168.0.5` Docker·Lease) · `#197`(장전 모의 수용, `status:blocked`)
- **운영·안전·정책 (9건)**: `#531`(`prio:high`, `unknown_order` 자동 읽기 전용 대조·장기 정지 알림·미접수 안전 종결) · `#527`(WS 1시간 주기·`stale_no_yield` 완화) · `#542`(장초 쿨다운) · `#528`(중도 가동 청산 가드) · `#516`(FRED 환율) · `#515`(장초 선발주 정책) · `#493`(ETF 섹터 상한) · `#492`(개장 갭상승 가드) · `#423`(08:30 장전 가드)
- **온톨로지·대시보드·E2E 후속 (7건)**: `#566` · `#563` · `#560` · `#557` · `#555` · `#554` · `#551`
- **게이트·감사·위생 (12건)**: `#546` · `#525` · `#512`(AI Alpha 전진검증 게이트) · `#495` · `#483` · `#467` · `#463` · `#453` · `#444` · `#435` · `#428` · `#424`

## 단일 기준 문서 · 경계

- **아키텍처**(`graphify-out` 폐기): [아틀라스](../.project-atlas/) · [구조도](../gon-stock03-structure.html) · [프로젝트 지도](../.project-map/index.html) · [사용 가이드](v1-guide.archify.md) · [화면 기준표](architecture/screen-inventory.md) · [시스템 설계](architecture/workbench.md)
- **운영**: [KIS 자동 주입](operations/kis-auto-injection.md) · [로컬·격리 테스트](operations/orca-dev-testing.md) · [Infisical](INFISICAL.md). 실거래(Plane L) 영구 잠금·수익성 보장 금지, 주문·취소·전략 기동·운영 배포는 별도 승인 필수.
