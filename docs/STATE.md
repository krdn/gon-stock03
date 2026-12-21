# 작업 인수인계

기준: `2026-12-21` · `origin/main` `592daac` (PR `#456`~`#522` 병합 완료) · [워크플로](WORKFLOW.md)
화면: **18개 라우트**(업무 17개 + 상단바 읽기 전용 `/guide` 1개, `/backtest/williams`·`/settings/trading` 포함) · [화면 기준표](architecture/screen-inventory.md) · [사용 가이드](v1-guide.archify.md)

## 완료 (`#304`~`#522`)

- **AI Alpha Engine v1 (`#497`~`#522`)**: 물리 분리 `alpha-warehouse.sqlite`(328종), Python `uv` 서브프로젝트 `ml/alpha-factory/`(6축 211 PIT 피처·4종 AI 코어·WFO/CPCV), Node 24 추론기·Shadow API 3종, 평일 17:00 KST 일일 스코어(`latest-scores.json`) 자동화, `/strategies` **8번째 탭 AI Alpha Lab**(시각화 4종·도움말·종목명).
- **차트·포트폴리오·SSOT (`#457`~`#488`)**: 계좌 누적 수익률·일별 추이·FIFO 매매 손익(`#469`), D+2 정산·WS 실시간가 일원화(`#471`), SignalBook `장중 진입 완료`/`예산 미배정` 구분(`#488`), 프론트·백엔드 3대 SSOT 통합(`#486`·`#487`), `.project-atlas/` 도입(`#464`).
- **자율·원장·KIS·운영 (`#458`~`#496`)**: ETF PDF 재시도·서킷브레이커(`#462`·`#478`), 장전 6중 가드(`#474`), 2027 KRX 내장 세션·CI 동적 러너(`#475`), `EGW00215`·WS 지터·`managedQty` 복구(`#481`·`#491`·`#494`).

## 대기 이슈 (OPEN 19건)

- **로드맵 (4건)**: `#334`(`/paper` shadow 실증) · `#346`(Phase 2 `paper_probation`·대통합) · `#347`(Phase 3 `192.168.0.5` Docker·Lease) · `#197`(장전 모의 수용)
- **후속·정책 (5건)**: `#516`(FRED 환율) · `#515`(장초 선발주 정책) · `#493`(ETF 섹터 상한) · `#492`(개장 갭상승 가드) · `#423`(08:30 장전 가드)
- **게이트·감사·위생 (10건)**: `#512`(AI Alpha 전진검증 게이트) · `#495` · `#483` · `#467` · `#463` · `#453` · `#444` · `#435` · `#428` · `#424`

## 단일 기준 문서 · 경계

- **아키텍처**(`graphify-out` 폐기): [아틀라스](../.project-atlas/) · [구조도](../gon-stock03-structure.html) · [프로젝트 지도](../.project-map/index.html) · [사용 가이드](v1-guide.archify.md) · [화면 기준표](architecture/screen-inventory.md) · [시스템 설계](architecture/workbench.md)
- **운영**: [KIS 자동 주입](operations/kis-auto-injection.md) · [로컬·격리 테스트](operations/orca-dev-testing.md) · [Infisical](INFISICAL.md). 실거래(Plane L) 영구 잠금·수익성 보장 금지, 주문·취소·전략 기동·운영 배포는 별도 승인 필수.
