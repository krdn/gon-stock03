# 애널리스트형 통합 차트 시각화 확정 의도 (Statement of Intent)

- **대상 저장소**: `krdn/gon-stock03`
- **추적 항목**: `Orchestrator-Item: #558`
- **선행 설계 심사**: `decision-arbiter` `gon-stock03-item558-analyst-charts-v1` (`AUTO_APPROVE_DELEGATED_TIER_1`, `UNANIMOUS_2`, `opt1`)
- **실행 로드맵**:
  - **Phase 1 (본 PR)**: 순수 코어 계약 `v1` (`shared/analyst-chart/`) · 읽기 전용 차트 데이터 API (`GET /api/chart/symbol`, `/api/chart/symbols`) · `lightweight-charts@5.4.0` 기반 어노테이션 오버레이 · `/paper` 상시 애널리스트 차트 패널 통합
  - **Phase 2 (후속 PR)**: `/strategies` 16종 단일 규칙 차트 + 연구 게놈 20종 설명 차트 + 다종목 5종 비중 전환(`multi_asset_allocation`) 차트
  - **Phase 3 (후속 PR)**: `/backtest` 진입·청산 타점·보유 구간 손익 음영·다종목 리밸런싱 타임라인 통합

---

## 1. Statement of Intent

| 항목 | 확정 내용 |
| --- | --- |
| **Outcome (결과물)** | **`shared/analyst-chart/` 순수 TypeScript 결정론 코어 + 읽기 전용 일봉·체결 마커 API + `lightweight-charts@5.4.0` 동적 청크 차트 워크벤치**를 구축하고, Phase 1에서 `/paper` 관제판(`PaperAutopilotCockpit`) 내부에 상시 애널리스트 차트 패널을 배치한다. 종목을 선택하면 확정 일봉 캔들 위에 실제 적용 전략 지표·지지/저항·진입/손절/샹들리에/익절 가격선·체결 마커·구간 음영·번호 말풍선(`①②③`)과 단계별 한글 해설이 한 화면에 결합된다. |
| **User (대상 사용자)** | 국내 주식·ETF 개인 트레이더(소유자) — `/paper` 자율 모의매매 관제판에서 포착 후보와 보유 포지션이 왜 포착·진입·방어·거부되었는지, 현재 주가가 진입가·손절선·익절 목표 대비 어느 위치에 있는지를 5초 안에 시각적으로 검산하려는 실전 운용자. |
| **Why now (지금 왜)** | `gon-stock03`에는 11종 단일 전략, 5종 자산배분 전략, 5대 직교 투표 `SignalBook`, 고정손절 + 샹들리에 ATR 추적손절 + 익절, 전략 스튜디오 게놈 평가가 이미 구현되어 있으나, `/paper` 관제판과 전략·백테스트 화면에서는 숫자 표·투표 배지·문자열 사유만 노출되어 가격 구조와 손절·돌파 맥락을 직관적으로 확인하기 어렵다. Phase 1~3 공용 차트 계약을 지금 동결해야 Phase 2·3까지 중복 구현 없이 확장할 수 있다. |
| **Success (성공 기준)** | (1) `shared/analyst-chart/`가 React·DOM·차트 라이브러리에 일절 의존하지 않고 `shared/indicators.ts`·`shared/strategy-rules.ts`와 허용 오차 `1e-6` 이하 패리티를 증명한다. (2) `GET /api/chart/symbol`·`/symbols`가 100% 읽기 전용·`Zod strict`·Fail-Closed 계좌 스코핑·민감 필드 0바이트 직렬화를 만족한다. (3) `lightweight-charts@5.4.0`이 동적 청크로 분리되어 비차트 초기 번들 증가가 최소화된다. (4) `/paper` 일봉 기본 보기 시 KIS API 호출·추가 폴링 0건, `장중 분봉` 온디맨드 전환·오류 격리·양방향 말풍선↔브리핑 연동·모바일 390px 가로 오버플로 0px을 충족한다. |
| **Constraints (제약 조건)** | DB 스키마·마이그레이션 변경 0건(기존 테이블 읽기 전용), 쓰기·주문·무장·전략 실행·운영 배포 경로(`POST /api/kis/order`, `/api/autopilot/*`, `prod-ctl` 등) 변경 0건, `STATIC_CSP_HEADER` 변경 0건, 외부 네트워크·폰트·CDN 요청 0건, Plane L 실거래 잠금 및 `127.0.0.1` 루프백 전용 유지, 운영 SQLite(`~/.local/share/gon-stock03/data/workspace.sqlite`) 직접 접근 금지, `@ts-ignore`·`eslint-disable`·기존 테스트 삭제·`test.skip` 추가 0건, `package.json`에는 `lightweight-charts`를 정확한 버전 `"5.4.0"`(캐럿 `^` 없음)으로만 핀 고정. |
| **Out of scope (범위 제외)** | Phase 2·3 UI 라우트(`/strategies`, `/backtest`, `/trade` 등) 수정, 수정주가(`adjusted`) 보정·기업행위 보정 파이프라인 변경(기존 `raw` 일봉 + 미보정 경고 표기만 적용), 차트 위 직접 주문·정정·취소 액션 추가, 다크 모드 전환, 외부 CDN/웹폰트/트레이딩뷰 로고·외부 링크 삽입. |

---

## 2. `decision-arbiter` 만장일치(`UNANIMOUS_2`, `opt1`) 결정 및 6대 필수 조건

### 2.1 대안 비교 및 채택 근거

| 후보안 | 요약 | 판정 | 근거 |
| --- | --- | --- | --- |
| **`opt1`** | **`shared/analyst-chart/` 순수 코어 계약 `v1` + `lightweight-charts@5.4.0` 동적 청크 + SVG/HTML 어노테이션 오버레이 + 3-Phase PR 분할** | **채택 (`UNANIMOUS_2`)** | 수식 단일 진실 원천과 계약 `v1`을 먼저 동결해 Phase 1(`/paper`)·Phase 2(전략/다종목)·Phase 3(백테스트)을 동일 렌더러로 재사용한다. 번들·CSP·KIS 레이트리밋·모의 계좌 보안 경계를 Phase 1에서 엄격히 검증한다. |
| `opt2` | `/paper` 전용 인라인 Canvas/SVG 경량 차트 우선 구현 후 차기 재작성 | 기각 | Phase 2·3에서 멀티페인 오실레이터·줌/스크롤·다종목 정규화 차트를 다시 구현해야 하는 이중 작업이 발생한다. |
| `opt3` | 전 화면(Phase 1+2+3) 단일 초대형 PR 동시 개편 | 기각 | 변경 표면·리뷰 부하·회귀 위험이 과도해 금융 안전 불변식 검증의 엄밀도가 떨어진다. |

### 2.2 6대 필수 조건 체크리스트

1. **순수 코어 계약 `v1` 및 수식 단일 진실 원천**: `shared/analyst-chart/`는 DOM/React/차트 라이브러리 무의존 순수 TypeScript로 작성하고, `shared/indicators.ts`·`shared/strategy-rules.ts`·`shared/portfolio-rules.ts`와 `1e-6` 이하 패리티 테스트 및 Phase 2·3 픽스처 직렬화 테스트를 Phase 1 PR에 포함한다.
2. **읽기 전용 일봉·체결 마커 API 보안 및 일관성**: `GET /api/chart/symbol`·`/symbols`는 `Zod strict` 검증(`limit <= 1000`), `server/autopilot/signal-book.ts`와 공용 일봉 선택·충돌 Fail-Closed 규칙 공유, KST 기준일(`prior_confirmed` / `confirmed_latest`) 구분, `store.brokerExecutions(fp)` 명시적 계좌 스코핑·델타 단가·7필드 화이트리스트 DTO 및 민감 키 부재 부정 단언 테스트를 강제한다.
3. **`lightweight-charts@5.4.0` 핀 고정·청크 분리·라이선스 준수**: 캐럿 없이 `"5.4.0"`만 추가하고 `React.lazy` 동적 `import()`로 분리해 비차트 엔트리 번들 증가를 최소화한다. `layout: { attributionLogo: false }`와 함께 Apache-2.0 `NOTICE` 고지를 UI에 명시한다.
4. **`/paper` 비간섭 불변식 및 온디맨드 분봉 격리**: `PaperAutopilotCockpit` 내부에 독립 `ChartErrorBoundary`로 격리 배치하고, 일봉 기본 시 KIS API 호출 0건·신규 폴링 0건을 유지한다. `장중 분봉`은 명시적 탭 클릭 시에만 single-flight(`AbortController` + 시퀀스 토큰 + 3초 쿨다운) 호출하며 오류는 패널 내부에만 격리한다.
5. **한국 주식 색상 관례·접근성·모바일 390px 대응**: 양봉 빨강(`#dc2626`)·음봉 파랑(`#2563eb`), 클린 라이트 서피스, 모든 주석(`①②③`)·진단·브리핑 카드 DOM 미러링 및 양방향 연동, 전체화면 모달(`Esc` 닫기), `390×844` 세로 스택·가로 오버플로 0px·모바일 터치 타깃 44px 이상을 보장한다.
6. **불변식 무변경**: DB 스키마 변경 0건, 쓰기·주문·무장·전략 실행 경로 변경 0건, `STATIC_CSP_HEADER` 변경 0건, 외부 네트워크 요청 0건, `@ts-ignore`·`eslint-disable`·`test.skip` 0건.
