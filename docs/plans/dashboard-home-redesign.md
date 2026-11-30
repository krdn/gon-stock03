# `/dashboard` 메인 홈 재설계 Phase 1·2 상세 설계 스펙 및 체크리스트

- **대상 저장소**: `krdn/gon-stock03`
- **선행 의도 문서**: [`docs/intent/dashboard-home-redesign.md`](../intent/dashboard-home-redesign.md)
- **추적 항목**: `Orchestrator-Item: #245`
- **사전 확인 근거 (`MorningPortfolio` 위임 경로)**:
  - `src/pages/Workspace.tsx` L59 (`const kis = params.get('environment') !== 'demo';`) · L293 (`{kis && <MorningPortfolio />}`)
  - `/portfolio?environment=kis-paper` 진입 시 기존 `<MorningPortfolio />` 전체 패널(장전 브리핑·반대 근거·종목 조건·당일 승인·장후 마감)이 그대로 렌더링됨을 코드로 확인했다.

---

## 1. 레이아웃 명세 및 모던 핀테크 클린 라이트 디자인 가이드

### 1.1 뷰포트별 그리드 구조

| 구간 | 그리드 구조 | 배치 순서 |
| --- | --- | --- |
| **Desktop (`1440×900`)** | **65:35 비대칭 독립 2열 메인** (`minmax(0, 1.86fr) minmax(300px, 1fr)`, 열 간격 `gap: 20px`, 열 내부 `gap: 14px`, 섹션 간 `gap: 20px`) → 2단 보조(관심종목 요약 + 4탭 도움말 토글) → 단일 `<details>` (`진단·백업 상세`) | 좌 65% 독립 열(`.dash-col-left`): 주 환경 자산 히어로(보유 상위 3행·단일 `<details>`) → 금액 미노출 보조 환경 1줄 스트립<br>우 35% 독립 열(`.dash-col-right`): `오늘 할 일`(거래 상태·중요 알림 최대 3건) → 장전 운용 계획 1줄·빠른 진입 2버튼 |
| **Tablet (`≤ 1040px`)** | 단일 열 DOM 일치 스택(`.dash-hero-stack`, `gap: 12px`, 시각=DOM=Tab 포커스 순서 일치) | 긴급/주의/경보/오프라인 시: `오늘 할 일` → `주 환경 히어로` → `보조 환경 스트립` → `장전 계획·빠른 진입`<br>DEMO 보기 + KIS 안전 경고 시: `오늘 할 일` → `[KIS 모의]` 스트립 → `DEMO 히어로` → `장전 계획·빠른 진입`<br>평상시(정상): `주 환경 히어로` → `보조 환경 스트립` → `오늘 할 일` → `장전 계획·빠른 진입` |
| **Mobile (`390×844`)** | 단일 열 DOM 일치 컴팩트 스택(`.dash-hero-stack`, `gap: 5px`, 섹션 간 `10px`, 가로 오버플로 `0px`, 가시 요소·배지 전수 최소 폰트 `≥ 11px`, 안전 링크 전수 터치 높이 `≥ 24px`, 첫 보유 행 하단 `y + height ≤ 785px` 안전 마진) | 긴급/주의/경보/오프라인 시: `오늘 할 일`(레일 상태·위험/알림 1행 + 모바일 최대 2건 + 보조 설명 `.sr-only` 접근성 유지) → `주 환경 히어로`(헤더·링크 1행, 잔고·주문 KST 스탬프 2행 스택 수평 비잘림, 보유 상위 2행 중 첫 행 `y+h ≤ 785px`) → `보조 환경 스트립`(전환 버튼 `≥ 44px`) → `장전 계획·빠른 진입`<br>DEMO + KIS 경고 시: `오늘 할 일` → `[KIS 모의]` 스트립(시각·불명 경고 1스크린 가시) → `DEMO 히어로` → `장전 계획·빠른 진입`<br>평상시(정상): `주 환경 히어로` → `보조 환경 스트립`(전환 버튼 `≥ 44px`) → `오늘 할 일` → `장전 계획·빠른 진입` |

### 1.2 모던 핀테크 클린 라이트 디자인 토큰

| 요소 | 규격 |
| --- | --- |
| **서피스 & 경계** | `#ffffff` 카드 서피스 + `#f7f9fb` 저채도 보조 스트립 + `1px solid #e6ecf0` 최소 경계(중첩 카드 금지, 행 사이는 `1px solid #edf1f4` 구분선 사용) |
| **섹션 여백** | 주요 섹션 간 `20px` (모바일 `10px`), 열 내부 `14px` (모바일 스택 `5px`), 히어로 내부 패딩 `18px 22px 16px` (모바일 `5px 10px`) |
| **대형 자산 타이포** | 총 평가자산: Desktop `36px` (`line-height: 1.15`) / Mobile `30px` (`line-height: 1.05`), `font-weight: 700`, `letter-spacing: -0.03em`, `font-variant-numeric: tabular-nums` |
| **수치 정렬 & 색상** | 금액·수익률·수량은 `tabular-nums` 우측 정렬(보유/관심 테이블). 한국 주식 규칙: 상승 빨강(`#c43b45`, `+` 접두), 하락 파랑(`#2558a8`, `−` 유니코드 마이너스 또는 `-`), 보합 중립(`#4f636e`) |
| **터치 타깃 & 가독성** | 모바일(`≤ 700px`) 환경 전환 버튼 및 빠른 진입 버튼 높이 `min-height: 44px`, 안전 링크(`위험·정지 원인 확인`, `전체 알림`, `원인 화면`, `KIS 주문 대조` 등) 전수 터치 높이 `min-height: 24px`, 가시 본문·시각·배지(`.dash-morning-badge`, `.dash-held-badge` 포함) 최소 폰트 `≥ 11px` 보장 |
| **환경 배지** | KIS 기본 시 `KIS 모의 · REST` 중립/틸 배지. DEMO 전환 시 히어로 상단에 **`DEMO 합성` 배지 상시 고정**(고대비 구분 배지) |

---

## 2. 기존 10개 블록 4분류 재배치표

| # | 기존 `/dashboard` 블록 | 분류 | Phase 1 배치 및 처리 |
| --- | --- | --- | --- |
| 1 | **중요 알림 (`.dash-alerts`)** | **1스크린 전면** | 중복 압축(`×N`·`외 N종`) 유지. 우측 35% `오늘 할 일` 레일(및 `aria-label="중요 알림"` 영역)로 통합해 같은 원인이 중복 노출되지 않도록 단일 스트림화 |
| 2 | **KIS 계좌 요약 (`KIS 계좌 요약`)** | **1스크린 전면 (좌 65% 기본)** | 총 평가자산(`portfolioValue` 화면 합계, `totalEquity` 미노출)·평가손익·예수금/주문가능현금·잔고/주문 최종 전체 성공 시각(KST)·미체결·불명/전송 중·보유 상위 3행(모바일 2행)·`KIS 잔고와 전략 상세`(`KIS 전략 현황` 포함) |
| 3 | **DEMO 계좌 요약 (`DEMO 계좌 요약`)** | **1스크린 전면 (보조 1줄 스트립 / 전환 시 좌 65%)** | KIS 보기 시 금액 미노출 저채도 1줄 스트립(`[DEMO 합성]` + 상태 + `DEMO 주문 확인`/`DEMO 전략 확인` + `DEMO로 전환`). 전환 시 히어로로 승격(`DEMO 합성` 배지 고정)되고 `[KIS 모의]` 안전 스트립이 반대편 1줄로 대칭 유지 |
| 4 | **대시보드 거래 상태 (`.dash-status`)** | **1스크린 전면** | 공통 긴급정지·오프라인 상태·위험/알림 바로가기를 `오늘 할 일` 상단 상태 바(`aria-label="대시보드 거래 상태"`)에 컴팩트 통합 |
| 5 | **장전 운용 계획 (`MorningPortfolio`)** | **1스크린 요약 + `/portfolio?environment=kis-paper` 위임** | `<MorningPortfolio />` 직접 렌더링 중단(0바이트 무변경). 홈에서는 `GET /api/morning` 읽기 전용 1줄 요약(`승인 대기`/차단 사유/준비 완료/장후 마감 필요) + `/portfolio?environment=kis-paper`(`계획 검토`) 링크 제공. 마감 임박·차단 사유는 `오늘 할 일` 상위 승격 |
| 6 | **우선순위 액션 레이더 (`#dash-radar`)** | **1스크린 전면 (우 35% `오늘 할 일`로 통합)** | 중요 알림 + 거래 상태 + 장전 계획 주의 + 액션 레이더를 원인 키 기준으로 중복 제거해 상위 최대 3건으로 통합(원인 + 목적지 1링크) |
| 7 | **나의 관심종목 (`#dash-watchlist`)** | **2단 보조 (읽기 전용 요약)** | 별표 토글(`POST /api/watchlist`)·검색·정렬·스파크라인 제거(`/watchlist` 위임). 이름·현재가·등락률·보유 배지(`DEMO 보유`/`KIS 보유`/`KIS 이전 보유`) + `/watchlist` 전체 보기 링크만 읽기 전용 제공 |
| 8 | **4탭 WAI-ARIA 도움말 (`DashboardHelpPanel`)** | **2단 보조 (소형 토글)** | 기존 키보드 접근성(`Tab` 1회 진입·로빙 `tabIndex`·`ArrowLeft/Right`·`Home`·`End`·`Escape` 포커스 복귀) 유지. 개편된 100% 읽기 전용 범위 문구로 동기화 |
| 9 | **진단 허브 (`#dash-diagnostics`) + 로컬 진단 백업 (`#dash-backup`)** | **단일 `<details>` 접기 (`진단·백업 상세`)** | `totalEquity` API 참고 대조·자산 배분 요약·종목별 최대 노출·이전 전체 성공값(`stale`) 표기·로컬 진단 JSON/Markdown 저장·복사를 단일 접힘 `<details>`로 통합. 단, `stale`·불명·긴급정지 경고 자체는 접힘과 무관하게 1스크린 상시 노출 |
| 10 | **HUD 4카드 · Quick Nav · 시장 관찰(합성 차트·브레드스) · 통합 운영 워크플로** | **제거 / 타 화면 위임** | `HUD 4카드`, `Quick Nav` 점프바, 중복 `통합 운영 워크플로` 제거. `시장 관찰`은 `/market`으로 위임 |

---

## 3. 금융 안전 불변식 8대 원칙 (P1~P8) 및 검증 체크리스트

| 코드 | 불변식 원칙 | 구현 보장 수단 | 검증 방법 |
| --- | --- | --- | --- |
| **P1** | **KIS 단절/오프라인 시 DEMO 자동 승격 절대 금지** | 초기/단절 상태에서도 주 환경은 KIS 유지. 이전 성공 잔고가 있으면 `이전 전체 성공값 · 최신 아님` + KST 시각, 최초 미조회면 `잔고 미확인` + `/settings` 링크 인접 표기 | E2E(오프라인·단절·partial·stale) + 단위 테스트 |
| **P2** | **`'0원'` / `'미확인'` / `'평가 불가'` 3상태 엄격 분리** | 전용 `formatAccountMoneyState` 헬퍼로 `confirmed-value(0원 포함)` / `unconfirmed(미확인·잔고 미확인)` / `unpriced(평가 불가)` 3상태 분리 | `tests/dashboard-helpers.test.ts` 단위 테스트 + E2E |
| **P3** | **화면 합계(`portfolioValue`) 원칙 & `totalEquity` 격리** | `KIS 계좌 요약`에는 `portfolioValue` 합계만 표시하고 `totalEquity` 미노출. `totalEquity` 대조는 단일 `<details>`(`진단·백업 상세`) 내부에만 표기 | E2E(`KIS 계좌 요약` `not.toContainText('9,999원')` + `<details>` 내 확인) |
| **P4** | **잔고·주문 최종 전체 성공 시각(KST) 독립 표기 & 60초 만료** | `잔고 최종 전체 성공`과 `주문 최종 전체 성공`을 KST로 독립 표기. `BALANCE_STALE_MS`(60초) 초과·`serverNow` 무효 시 `미체결 미확인` 유지 | `portfolio.spec.ts` + `dashboard.spec.ts` 시계 테스트 |
| **P5** | **전 환경 안전 경고 1스크린 상시 노출** | 공통 긴급정지, 어느 환경이든 불명·전송 중 주문, `stale`/오프라인 경고는 `<details>` 접힘·선택 환경(KIS/DEMO)과 무관하게 1스크린에 자동 노출 | E2E(KIS/DEMO 전환 상태 + 긴급정지 + 불명 주문) |
| **P6** | **DEMO 전환 시 안전 대칭성 & 보조 스트립 금액 미노출** | DEMO 전환 시 히어로에 `DEMO 합성` 배지 상시 고정, 반대편 `[KIS 모의]` 1줄 안전 스트립에 불명·전송 중 건수·대조 경고·링크 대칭 유지. 두 방향 모두 보조 스트립 금액 0원 포함 금액 미노출 | E2E(KIS↔DEMO 전환 양방향 검증) + 단위 테스트 |
| **P7** | **100% 읽기 전용(Zero-Mutation Read) 보장** | 홈 진입·새로고침·3초 폴링·환경 전환·도움말·진단 백업 전 과정 `POST` 0건(`GET /api/state`, `GET /api/morning`만 허용). `InstrumentTable` 별표 토글 및 `MorningPortfolio` 승인 버튼 홈에서 제거 | E2E(`nonGets === []`) + Orca 브라우저 실측 |
| **P8** | **진단 백업 보안 경계 (카나리 0바이트 · `undated` · 오프라인 `null`)** | 화이트리스트 직렬화로 비밀값·토큰·계좌번호·`brokerId`·`requestId`·자유 오류 텍스트 0바이트 유지, `serverNow` 무효 시 `undated`, 오프라인 시 `null`/`"unknown"` | 단위 테스트 + E2E 카나리 테스트 |

---

## 4. 테스트 영향 매트릭스 (보존 vs 갱신)

### 4.1 무변경 보존 계약 테스트 (타 파일 포함)
| 테스트 파일 / 케이스 | 검증하는 불변식 | 처리 |
| --- | --- | --- |
| `tests/browser/portfolio.spec.ts` (`balance timestamp is KST on both portfolio and dashboard`) | `KIS 계좌 요약` 내 `잔고 최종 전체 성공` KST 시각 | **무변경 통과** |
| `tests/browser/strategies.spec.ts` (S01 `KIS 전략 현황` 2건) | `KIS 전략 현황` 실행 수·차단 사유·오프라인 시 `실시간 입력 준비` 해제 | **무변경 통과** |
| `tests/browser/orders-dashboard-integration.spec.ts` | `DEMO 계좌 요약`/`KIS 계좌 요약` 영역 및 `DEMO 주문 확인` 이동, `POST` 0건 | **무변경 통과** |
| `tests/browser/morning.spec.ts` | `/portfolio`에서 `<MorningPortfolio />` 전체 승인·차단·마감 계약 | **무변경 통과** |
| `tests/browser/dashboard.spec.ts` 핵심 금융 안전 테스트 6건 | 미연결 `0원` 미생성, partial 이전 성공값 보존, 현재가 누락 `평가 불가` vs 확정 `0원`, 오프라인 `상태 미확인`, 60초 주문 대조 만료, 카나리 0바이트·`undated` 백업 | **금융 안전 단정 100% 보존** |

### 4.2 새 Phase 1 IA에 맞춰 갱신·확장하는 테스트
| 대상 | 변경 사유 | 갱신 내용 |
| --- | --- | --- |
| `tests/browser/dashboard.spec.ts` (HUD/Quick Nav/시장 관찰/관심종목 별표 토글·검색·정렬 단정) | Phase 1 IA에서 HUD 4카드·Quick Nav·시장 관찰·관심종목 쓰기 토글 제거(`/market`·`/watchlist` 위임), `DEMO 계좌 요약` 기본 보조 1줄 스트립(금액 미노출)·클릭 전환 구조 도입 | 1) KIS 기본 65:35 히어로·보유 상위 3행(모바일 2행)·`오늘 할 일`(중복 제거 최대 3건)·장전 운용 계획 1줄 요약(`/portfolio?environment=kis-paper`) 검증<br>2) 보조 환경 1줄 스트립 금액 미노출 & KIS↔DEMO 대칭 전환(`DEMO 합성` 배지 고정 + `[KIS 모의]` 불명/대조 경고 유지) 검증<br>3) 홈 전 과정 `POST` 0건(100% 읽기 전용) 검증<br>4) 단일 `<details>`(`진단·백업 상세`) 내 `totalEquity` 대조·`stale` 표기·로컬 백업 카나리 0바이트 검증<br>5) 1440×900·390×844 첫 화면 가시성·가로 오버플로 0px·모바일 전환 버튼 높이 `≥ 44px` 검증 |
| `tests/dashboard-helpers.test.ts` | 기존 헬퍼 단위 테스트 전원 유지 + 신규 Phase 1 순수 헬퍼 추가 | 1) `formatAccountMoneyState`(`'0원'`/`'미확인'`/`'평가 불가'` 3상태 엄격 분리)<br>2) `buildTodayTodoItems`(알림+레이더+장전 계획 중복 제거 및 최대 3건·우선순위 정렬)<br>3) `summarizeMorningPlan`(장전 운용 계획 1줄 상태 요약 및 차단/마감 임박 승격 판정)<br>4) `selectTopHoldings`(평가액/비중 기준 상위 N행 추출 및 현재가 누락 안전 처리) |

---

## 5. Phase 1 완료 기준 및 Phase 2 인계 조건

### 5.1 Phase 1 완료 기준 (본 PR)
- [ ] `docs/intent/dashboard-home-redesign.md` 및 `docs/plans/dashboard-home-redesign.md` 작성 완료
- [ ] 무변경 금지 경로(`server/**`, `shared/**`, `scripts/**`, `package*.json`, `.github/**`, `src/App.tsx`, `src/components/MorningPortfolio.tsx`) 0바이트 유지
- [ ] 1440×900(좌 65:우 35)·390×844(단일 열) 모던 핀테크 클린 라이트 본문 개편 및 P1~P8 불변식 100% 충족
- [ ] `npm run typecheck`, `npm run build`, 단위 테스트(`npm test`), Playwright E2E(`npm run test:e2e`) 전수 통과
- [ ] Orca 내장 브라우저 Before(4303 읽기 전용) / After(동적 격리 포트) 5종 스크린샷 및 실측 지표 확보(콘솔 에러 0, 네트워크 4xx/5xx 0, POST 0, 가로 오버플로 0, 모바일 전환 버튼 `≥ 44px`)
- [ ] Draft PR 생성 완료(Ready 전환·병합 금지)

### 5.2 Phase 2 인계 조건 (후속 별도 PR)
1. **`src/App.tsx` 공통 셸 압축 (`compactDashboard`)**: `/dashboard` 진입 시 상단 공통 `환경과 데이터 상태` 스트립·`긴급정지 상태` 배너를 `compactOrders`와 유사한 접힘/압축 형태로 정리하되, 오류·부분실패·긴급정지·오프라인 시 자동 펼침 보장.
2. **운영 상태별 추가 실측**: 장전 보고서 존재일(승인 대기·차단·장후 마감 경고), 긴급정지 켜짐 상태, 서버 오프라인 상태에서의 1440×900·390×844 첫 화면 실측 보강.
3. **진단 백업 `/settings` 이관 검토**: 홈의 단일 `<details>`(`진단·백업 상세`)에 남아 있는 로컬 JSON/Markdown 백업 기능을 `/settings` 진단 영역으로 이관할지 소유자 사용 피드백 기반으로 결정.
