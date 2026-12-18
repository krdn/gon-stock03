# Alpha AB v1 사전 등록형 모의 전진 검증(`DEMO` Forward Paper Test) 실행 설계서 (R2)

- **작성·개정일**: `2026-12-10` (KST · Stage 7 교차 검토 `B1-B4`, `M1-M4`, `m1-m6` 및 Stage 9 R2 델타 재검토 `C1·C2`, `n1-n6` 전량 동기화 **R2 확정판**)
- **대상 PR**: Draft PR `#422` (`krdn/alpha-2024-2026-40pct`, `isDraft: true` 초안 유지)
- **근거 보고서**: [`docs/research/alpha-2024-2026-40pct-report.md`](../research/alpha-2024-2026-40pct-report.md) (Stage 8 연금 적격 실물 `1x` 분리 및 무이체 2계좌 실측 완결본)
- **연동 운영 규약**: [`docs/operations/corporate-actions.md`](../operations/corporate-actions.md) · [`docs/operations/systemd-supervision.md`](../operations/systemd-supervision.md) · [`shared/krx-calendar.ts`](../../shared/krx-calendar.ts)
- **현재 상태**: 본 문서는 소유자 승인(`item:517`)에 따른 **사전 등록 설계서 R2**다. 실거래(Plane L)와 KIS 모의 주문 API는 연결하지 않으며, 런타임 코드는 6장의 위험 분리형 3개 슬라이스 승인 후 구현한다.

## 요약 결론

2024-2026년 무스누핑 검증과 Stage 8 연금 적격성 실측에서 확인된 **무이체 계좌 분리형 `Alpha AB v1` 전략(`일반 위탁계좌 5,000만 원 B-5a Top 4 [2022 Top 40 고정]` + `연금저축펀드 5,000만 원 A-1B-Pension 실물 1x 98종`)**을 6-12개월(`122` / `244` KRX 거래일) 동안 실시간 시장(`Out-of-Time`)에서 전진 검증한다. KIS 모의투자(VTS) 주문 API의 호가 왜곡과 운영 계좌 간섭을 막기 위해 **주문 API 호출이 `0건`인 `18:15 KST` 장후 확정 원시(`raw`) 일봉 정산 그림자 원장**을 채택하고, **입력 일봉 스냅샷 해시 봉인(`T-1 Intent Seal -> T Settlement`) + `T+1 09:00 KST` 이전 외부 타임스탬프 증인 게시**로 우발적 재계산과 사후 소급 편집을 모두 검출한다.

---

## 1. 사전 등록 동결 명세 (Pre-Registration Freeze — `B1`, `B4`, `m4` 반영)

전진 검증을 시작한 뒤에는 유니버스, 파라미터, 거래일 시계, 기업행위 회계, 비용·세금 산식을 중간에 수정할 수 없다. 동결 항목을 1개라도 바꾸면 기존 원장을 종료(`terminated_rule_change`)하고 새 버전 ID로 244거래일을 처음부터 다시 측정한다.

### 1.1 검증 일정 · 결정론적 KRX 거래일 시계(`B1`) · 무이체 가상 자본 배정

- **검증 기간**: 최초 부트스트랩 기준 거래일 `T_0`로부터 **6개월 중간 심사(`122` KRX 거래일)** 및 **12개월 최종 판정(`244` KRX 거래일)**을 고정한다.
- **결정론적 KRX 거래일 리밸런싱 시계 (`B1` 해결 — 요일 고정 착시 및 일별 프로세스 리셋 원천 제거)**:
  - 백테스트 엔진(`alpha-2024-2026-strategies.ts`)과 100% 동일한 `5거래일` 주기 규칙을 달력 함수로 고정한다.
  - 검증된 KRX 거래일 달력(`shared/krx-calendar.ts`)에서 `T_0`부터 신호 기준일 `signalDate`(`T`)까지의 누적 거래일 인덱스를 `stepIndex(signalDate) = krxTradingDates(T_0, signalDate).length - 1`로 정의한다(`stepIndex(T_0) = 0`).
  - 리밸런싱 판정식은 **`isRebalanceDay(signalDate) <=> (stepIndex(signalDate) % 5 === phaseOffset)`**(`phaseOffset = 0` 사전 동결)으로만 결정하며, 매 봉인 주문서(`intent`)에 `step_index`를 영속 기록한다.
  - 따라서 휴장일이 낀 주에도 백테스트와 1거래일의 오차 없이 동일 주기가 유지되며, 매일 새 장후 배치 프로세스가 기동되거나 전일 배치가 누락(`MISSED_SEAL_HOLD`)되더라도 `stepCounter = 0` 초기화는 구조적으로 발생할 수 없다.
- **초기 가상 자본 및 슬리브 간 자금 이체 금지 (`m4` 정합화)**:
  - 총 **`100,000,000원`(`1억 원`)**을 일반 위탁계좌 슬리브 A에 **`50,000,000원`**, 연금저축펀드 슬리브 B에 **`50,000,000원`**으로 분리 배정한다.
  - 실제 일반계좌와 연금저축펀드 간에는 수시 자금 이동이 불가능하므로, 244거래일 동안 **슬리브 A, 슬리브 B, 그리고 비교 기준선 `BM-3` 모두 계좌 간 리밸런싱 자금 이체를 `0원`으로 금지**하고 각 계좌 내부 현금(`cash_won >= 0`)으로만 독립 복리 운용한다(합산 성과는 매일 두 계좌 평가액의 단순 합 `E_A(t) + E_B(t)`로 산출).
- **듀얼 마찰 원장 동시 기록**: 모든 주력·대조 슬리브와 벤치마크는 기본 마찰(`편도 슬리피지 5bp`)과 악천후 판정 마찰(`편도 슬리피지 10bp`) 원장을 동시에 봉인·정산한다.

### 1.2 백테스트 1:1 정합 동결 슬리브 및 기준선 명세 (`B4-a..d`, `m4`)

| 구분 | 원장 ID | 계좌·세제 규칙 (`B4-d` 교정 반영) | 동결 유니버스 (`B4-a..c` 백테스트 1:1 정합) | 신호 및 체결 규칙 (`<= 4개` 표준 파라미터) | 마찰·호가·용량 불변식 |
| --- | --- | --- | --- | --- | --- |
| **주력 슬리브 A** | `sleeve_a_b5a_top4_fixed2022` | **일반 위탁계좌** · 소액주주 장내 **매매(양도)차익 `0%` 비과세**(종합과세 합산 제외), 매도 증권거래세 `20bp` 부과, **보유 중 현금배당은 배당소득세 `15.4%` 원천징수 및 금융소득종합과세 합산** | Stage 3-8 백테스트 검증 완료 **`2022년` 연간 중앙값 거래대금 상위 `40`개 보통주 영구 고정** (`stock-2022-census.json` `#1 삼성전자` - `#40 S-Oil`, 연말 임의 교체 없음) | ① 시장 게이트: `069500` 수정종가 `Close_adj[T] > SMA60_adj[T]`일 때만 주식 보유(하방 시 익일 시가 `100%` 현금)<br>② 점수: `(R20 + R60 + R120) / 3 / Vol20` (`Close_adj > SMA60_adj`, 평균수익률 `> 0`)<br>③ 슬롯: 백테스트 검증 완료 상위 **`4종목`(`Top 4`, `1/4` 고정 슬롯)**<br>④ 주기: `stepIndex % 5 === 0` `T` 종가 신호 -> `T+1` 원시 시가(`Open_raw[T+1]`) 체결 (`밴드 5%p`) | 수수료 `2bp` + 매도 증권거래세 `20bp` + 슬리피지 `5bp/10bp` + KRX 7단계 주식 호가 불리 라운딩 + `T` 60일 중앙값 `< 20억` 진입 차단 + `(date, code)` 일간 누적 `<= 1.0%` 20일 중앙값 ADV |
| **주력 슬리브 B (연금 적격)** | `sleeve_b_a1b_pension_spot98` | **연금저축펀드** · 파생위험평가액 `>40%` 제한 준수 · 운용 중 매매차익·분배금 원천징수 `0원`(과세이연, 수령 시 `3.3-5.5%` 연금소득세 별도 표기) | Stage 8 실측 검증 완료 **연금저축 적격 비파생 실물 현물 `1x` ETF `98종`** (`411060 ACE KRX금현물` 및 실물 주식·섹터·채권 포함, **`선물`·`합성` 명칭 파생형 `1x` `12종` 완전 배제**, `n1` 부트스트랩 전 증권사 연금 매수가능 화이트리스트 오버라이드 `pensionEligibleWhitelist` 동결 지원) 중 `T` 60일 중앙값 거래대금 `>= 20억 원` & 통일 클러스터별 최고 유동성 대표 `1종` | ① 점수: `(R20 + R60 + R120) / 3 / Vol20` (`Close_adj > SMA60_adj`, 평균수익률 `> 0`)<br>② 슬롯: 상위 **`2종목`(`Top 2`, `1/K` 활성 집중 슬롯, 통과 자산 `0개` 시 `100%` 현금)**<br>③ 주기: 슬리브 A와 동일 `stepIndex % 5 === 0` `T` 종가 신호 -> `T+1` 원시 시가 체결 (`밴드 5%p`) | 수수료 `2bp` + 증권거래세 `0bp`(ETF 면제) + 슬리피지 `5bp/10bp` + ETF `5원` 불리 라운딩 + `T` 60일 중앙값 `< 20억` 진입 차단 + `(date, code)` 일간 누적 `<= 1.0%` 20일 중앙값 ADV |
| **참고 슬리브 B-Full** | `shadow_b_a1b_full110` | ISA / 일반계좌 참고 비교용 (과세이연 vs 일반 `38.5%` 병기) | 선물·합성 `1x` `12종`(`261240`, `132030`, `305080`, `261220`, `292560`, `200250` 등)을 포함한 Stage 5 전체 `1x` 마스터 `110종` (`>= 20억` & 통일 클러스터 대표 `1종`) | `sleeve_b_a1b_pension_spot98`과 100% 동일 규칙 (Stage 5 백테스트 연속성 및 선물 방어자산 기여도 대조용, 승격 판정에는 불사용) | 주력 슬리브 B와 동일 마찰·용량 캡 |
| **세제 그림자 대조 1** | `shadow_single_general_38_5` | 단일 일반계좌 합산 시 금융소득종합과세 `38.5%` | `주력 슬리브 A + 주력 슬리브 B` 동일 시가 주문 | 보통주 현금배당 및 과세형 ETF 매도 양(+)의 차익·분배금 건별 `15.4%` 원천징수 + 연간 금융소득 `2,000만 원` 초과분 연말 `23.1%p` 추가 차감 | 계좌 물리 분리 구조가 절감한 실효 세액(`세금 알파`) 정량 산출용 |
| **세제 그림자 대조 2** | `shadow_irp_70pct` | 퇴직연금 IRP 위험자산 `70%` 한도 변형 | 주력 슬리브 B 목표 비중 × `0.70` + 현금 `30%` 유지 | 근로자퇴직급여보장법 위험자산 `70%` 하드 캡 준수 | IRP 계좌 적용 시 수익·낙폭 감쇠 폭 실측용 |
| **참고 연구 대조군** | `shadow_a_top3_ exploratory` | 일반계좌 참고용 (주력 판정 제외) | `2022 Top 40` 고정 유니버스 · `Top 3` 슬롯 변형 | 주력 슬리브 A에서 `topN = 3`만 변경한 순수 관측용 그림자 원장 | 킬스위치 및 12개월 승격 판정에서 완전히 제외 |
| **벤치마크 1** | `bm1_kodex200_bh` | 일반계좌 (`5,000만 원`, 매매차익 비과세 · 분배금 `15.4%`) | `069500` (KODEX 200) 단독 | 첫 거래일 시가(`Open_raw[T_1]`) `100%` 매수 후 무이체 단순 보유 | 동일 수수료 `2bp` · 슬리피지 `5bp/10bp` · `5원` 불리 호가 |
| **벤치마크 2** | `bm2_tiger_spx_bh` | 연금저축 (`5,000만 원`, 과세이연 `0%`) | `360750` (TIGER 미국S&P500) 단독 | 첫 거래일 시가(`Open_raw[T_1]`) `100%` 매수 후 무이체 단순 보유 | 동일 수수료 `2bp` · 슬리피지 `5bp/10bp` · `5원` 불리 호가 |
| **벤치마크 3 (주 기준선)** | `bm3_two_account_no_transfer` | **무이체 2계좌 합산** (`BM-1` 일반 `5,000만` + `BM-2` 연금 `5,000만`) | 국내·미국 대표지수 계좌별 독립 보유 (`m4` 이체 모순 해결) | **계좌 간 리밸런싱 이체 `0원`**: `E_BM3(t) = E_BM1(t) + E_BM2(t)` (주력 `AB-50:50-Pension`과 1:1 동일 제약) | Stage 8 `10bp` 실측 3년 CAGR `+26.52%`, MDD `40.07%` |

### 1.3 동결 설정 해시(`configFreezeSha256`) 및 달력 선행 조건(`m5`)

- **설정 동결 해시 (`n1`·`m6` 연금 적격 동결 풀 및 화이트리스트 오버라이드)**: 부트스트랩(`T_0`) 시 위 동결 파라미터·유니버스 코드 목록(`2022 Top 40 보통주`, `연금 적격 실물 1x 98종`, `전체 1x 110종`, 그리고 선택적 사전 증권사 연금 적격 화이트리스트 `pensionEligibleWhitelist`)·수수료·세율·킬스위치 상수를 키 정렬 직렬화(`canonicalJsonSha256`)해 `configFreezeSha256`으로 봉인한다. 매 실행 시 코드 내 계산 해시와 원장 헤더 해시가 1비트라도 다르면 `CONFIG_FREEZE_MISMATCH`로 즉시 중단한다. 기본 유니버스는 동결 마스터 풀(`98종/110종`, `T_0` 개시 전 실제 증권사 연금저축 매수가능 목록과 대조한 `pensionEligibleWhitelist` 오버라이드 동결 허용)로 영구 고정하며, **`T_0` 이후 전진 기간 중 미검증 신규 상장 ETF를 자동 편입하지 않는다**(신규 종목 반영이 필요할 때는 기존 원장을 종료하고 새 버전 ID로 동결한다).
- **KRX 달력 검증 기한 및 특수 세션 공지 선행 조건 (`m5`)**:
  1. 현재 [`shared/krx-calendar.ts`](../../shared/krx-calendar.ts)의 `KRX_REQUIRED_SESSION_NOTICE_DATES`에는 `'2027-01-04'`(2027년 연초 개장일)와 `'2027-11-18'`(2027년 수능일)이 등록되어 있으며 공지 미등록 시 Fail-Closed된다. 따라서 해당 거래일 도래 최소 3영업일 전 KRX 공식 개장·폐장 시각 공지를 `KRX_SPECIAL_SESSION_HOURS`에 반영해야 한다(`configFreezeSha256`은 전략 규칙만 해싱하므로 공식 거래소 휴장·개장 시각 테이블 갱신은 규칙 변경 종료 사유에 해당하지 않음).
  2. 현재 `CALENDAR_VERIFIED_THROUGH = '2027-12-31'`이므로 `T_0`가 `2026년 12월 하순` 이후여서 `244거래일` 완주 시점이 `2028년`으로 넘어가는 경우, `2027년 12월` KRX의 2028년 휴장일 공지 직후 `KRX_HOLIDAYS` 및 `CALENDAR_VERIFIED_THROUGH`를 `'2028-12-31'`로 연장하는 운영 체크리스트를 선행 완료해야 한다.

---

## 2. 운영 Plane L 무간섭 · 무주문 그림자 원장 및 저장·잠금 아키텍처 (`M1`, `M2`, `m1`, `m3`)

### 2.1 무주문 확정 원시(`raw`) 일봉 그림자 원장 채택 근거

1. **호가 공백 왜곡 배제**: KIS 모의투자(VTS) 서버는 유동성공급자(LP) 호가가 비어 시가 동시호가 체결이 심하게 왜곡된다. 장후 확정된 KRX 실제 원시 시가(`Open_raw[T]`)와 거래대금(`TradingValue_raw[T]`)에 불리 호가, `5bp/10bp` 슬리피지, `(date, code)` 일간 `<= 1.0%` 20일 중앙값 ADV 캡을 적용하면 실제 시장 유동성을 정확히 반영한다.
2. **운영 계좌 Lease 충돌 및 오발주 위험 `0%`**: 상시 운영 `/paper` 자율 모의매매가 점유하는 호스트 계좌 Lease(`account-leases.sqlite`) 및 KIS 주문·정정·취소·잔고 API를 단 1건도 호출하지 않는다(`0건`).

### 2.2 JSONL 정본(Single Source of Truth) + `journal_mode=DELETE` SQLite 파생 뷰 + 전용 백업 (`m1`, `m3`)

이중 쓰기 중 프로세스 강제 종료로 인한 SQLite-JSONL 불일치와 읽기 전용 WAL(`-shm`) 부작용을 원천 차단하기 위해 저장 계층을 다음과 같이 설계한다.

| 계층 | 경로 (`0700` 디렉터리 / `0600` 파일, 심볼릭 링크 금지) | 정본 여부 및 복구·격리 불변식 |
| --- | --- | --- |
| **1. 정본 이벤트 로그 (유일한 진실 원천)** | `~/.local/share/gon-stock03/paper-forward/alpha-ab-v1-chain.jsonl`<br>`~/.local/share/gon-stock03/paper-forward/alpha-ab-v1-bar-snapshots.jsonl` | **유일한 정본(Canonical Source)**. 각 줄은 완결 JSON + `lineSha256` + `\n`이며 `O_APPEND` 후 즉시 `fsync`한다. 기본 체인 검증(`verify-chain`)과 파생 SQLite 재생성(`rebuild-sqlite`)은 정본 JSONL을 단 1바이트도 수정·절단하지 않는 **완전 읽기 전용**을 강제(미완결 절단 꼬리 발견 시 `TRUNCATED_TAIL_DETECTED` 보고)하며, 비정상 종료로 마지막 줄이 개행 전 절단된 경우에만 명시적 복구 명령(`recover-tail`)으로 미완결 바이트를 `.corrupt-tail.*` 검역 파일로 분리 보존한다(`m5`). 완결된 줄의 수정·삭제는 절대 금지한다. |
| **2. 파생 읽기 전용 SQLite 투영 뷰** | `~/.local/share/gon-stock03/paper-forward/alpha-ab-v1.sqlite` | 정본 `alpha-ab-v1-chain.jsonl`로부터 100% 결정론적으로 재생성(`--rebuild-sqlite`)되는 **파생 조회 뷰**다. 웹 서버가 `{ readOnly: true }`로 열 때 `-wal`/`-shm` 파일 생성이나 쓰기 권한 오류가 발생하지 않도록 반드시 **`PRAGMA journal_mode = DELETE`**로 빌드하며, 스테이징 파일(`alpha-ab-v1.sqlite.tmp`)에 생성·무결성 검사(`PRAGMA integrity_check`) 완료 후 원자적 `rename`으로 교체한다. |
| **3. 전용 일일 백업 보관소 (`m3`)** | `~/.local/share/gon-stock03/paper-forward/backups/YYYY-MM-DD/` | `paper-forward/`는 `FIXED_PROTECTED_LIVE_DIRS` 및 기존 `gon-stock03-backup.service`(`--data-dir .../data`) 대상 밖이므로 `prod:ctl`에 간섭이 `0바이트`인 대신 자동 백업되지 않는다. 따라서 전진 배치 스크립트(`scripts/run-alpha-forward-paper-daily.ts`)가 매일 봉인 직후 정본 JSONL 2종, 보조 이벤트(`aux-events.jsonl`), 증인 영수증(`witness-receipts.jsonl`), 파생 SQLite 사본과 SHA-256 매니페스트(`manifest.json`)를 전용 백업 경로(`0700`, 최근 60개 스냅샷 롤링 보존)에 원자적으로 복사·검증한다. |
| **4. 연구 서버 경계 준수 (`m1`)** | `server/research/alpha-forward-paper-store.ts`<br>`server/research/routes.ts` | `tests/research-boundary.test.ts`가 `server/research/**` 내부의 `process`와 `fetch` 식별자를 AST 수준에서 금지하므로, 스토어는 `node:os`의 `homedir()` 또는 상위 라우터가 주입한 `paperForwardDir` 문자열만 사용한다. 또한 `GET /api/research/forward-paper/alpha-ab-v1`은 `routes.ts`의 **`ensureService()` 호출 이전(`0-a..0-c` 콜드 읽기 전용 구간)**에서 처리하여 조회 요청이 `research.sqlite`를 부수 생성하지 않음을 보장한다. |
| **5. 격리 개발 런타임 (`4323/4324`)** | `<cwd>/.local/isolated-runtime/paper-forward/` | `dev:isolated`에서는 상위 서버 엔트리가 격리 경로를 주입하므로 호스트 정식 원장(`~/.local/share/...`)에는 읽기·쓰기 접촉이 `0건`이다. |

### 2.3 `18:15 KST` 확정 시각 가드(`M1`) · 다중 재시도(`B2`) · `PrivateTmp=no` 잠금(`M2`)

KRX 시간외 단일가 종료(`18:00 KST`) 전 거래대금(`acml_tr_pbmn`) 변동과 수능일 등 늦은 폐장일(`16:30 KST`) 장중 오실행을 원천 차단하기 위해 주 실행 시각을 **`18:15 KST` 이후**로 고정한다.

```mermaid
flowchart LR
  A["08:00-18:00 KST<br/>정규장 + 시간외 단일가<br/>(전진 정산·봉인 실행 금지)"] --> B["16:10 / 16:46 KST<br/>기존 운영 백업 및<br/>prod:ctl 배포 허용 창"]
  B --> C["18:15 KST (1차 주 실행)<br/>resolveConfirmedKrxHours 마감+10분 & >=18:15 확인<br/>flock -w 60 /tmp/gon-stock03-kis.lock"]
  C --> D["19:30 / 21:00 / 익일 07:10 KST<br/>멱등 보조 재시도 슬롯 (Persistent=true)<br/>마감: target_exec_date 08:00 KST"]
  D --> E["T+1 09:00 KST 이전<br/>외부 타임스탬프 증인 다이제스트 게시"]
```

- **이중 시각 가드 (`M1` Fail-Closed)**:
  1. `resolveConfirmedKrxHours(T)`로 당일 확정 폐장 시각(`close`)을 조회한다. 공지 미등록 특수일(`KRX_REQUIRED_SESSION_NOTICE_DATES`)이면 즉시 `UNCONFIRMED_KRX_SESSION_NOTICE`로 종료하고 원장을 건드리지 않는다.
  2. 현재 시각이 **`max(18:15 KST, confirmedClose + 10분)` 이전**이거나 평일 장전·장중(`08:00-18:14 KST`) 또는 자정 경계(`23:50-00:10 KST`)이면 실행을 거부한다(단, 직전 거래일 미봉인 복구를 위한 익일 아침 `07:10 KST` 슬롯은 `07:00-07:50 KST` 창에서만 직전 거래일 `T` 기준 수집·봉인을 허용하며 봉인 마감 시각은 `target_exec_date 08:00 KST`다).
- **`PrivateTmp=no` 및 커널 잠금·원장 격리 정합성 (`M2`)**:
  - `deploy/systemd/gon-stock03-alpha-forward-paper.service`는 반드시 **`PrivateTmp=no`**(`UMask=0077`, `NoNewPrivileges=yes`, `Type=oneshot`)로 선언하고, `InaccessiblePaths=-%h/.local/share/gon-stock03/data` 및 `InaccessiblePaths=-%h/srv/gon-stock03/active/data` 등으로 상시 운영 원장 접근을 커널 수준에서 원천 차단한다. 그래야 커널 마운트 네임스페이스 분리 환경에서도 호스트 `prod:ctl` 및 다른 KIS 배치 스크립트와 **동일한 `/tmp/gon-stock03-kis.lock` inode**를 공유해 상호 배제가 깨지지 않는다(Slice 3 자동 테스트로 inode 일치 및 유닛 정적 검증).
  - 일봉 수집 구간만 `flock -x -w 60 /tmp/gon-stock03-kis.lock`으로 최대 60초 대기 획득(경합 타임아웃 시 원장 무오염 `KIS_LOCK_TIMEOUT_RETRY_LATER` 종료 후 차기 타이머 슬롯 재시도)한 뒤 `createReadOnlyCollectorTransport`(주문·잔고·운영 포트 Fail-Closed 차단)로 원시(`FID_ORG_ADJ_PRC="1"`) + 수정(`FID_ORG_ADJ_PRC="0"`) 이중 일봉만 조회하고 수집 직후 즉시 잠금을 해제한다.

---

## 3. 2단계 봉인 파이프라인 · 복구 상태 머신(`B2`) · 기업행위·시장 미시구조 회계(`B3`) · 외부 증인(`M3`)

### 3.1 일일 장후(`>= 18:15 KST`) 2단계 봉인 절차 및 입력 스냅샷 고정(`M1`)

1. **0단계 — 멱등성 확인 및 입력 일봉 스냅샷 봉인 (`inputBarsSnapshotSha256`)**:
   - 정본 `alpha-ab-v1-chain.jsonl`에 이미 당일 `T` 정산과 `T+1` 주문서 봉인이 완료되어 있으면 `0`으로 즉시 종료한다(보조 타이머 슬롯 무부하 보장).
   - 활성 유니버스(주력·참고 슬리브 및 벤치마크 전 종목)의 당일 원시 일봉(`observed_daily_raw`)과 신호용 수정 일봉 윈도(`observed_daily_adjusted`, 최근 `130`봉), 그리고 당일 효력 verified `corporate_action_events`를 조회해 `alpha-ab-v1-bar-snapshots.jsonl`에 먼저 기록하고 **`inputBarsSnapshotSha256`**을 산출한다. 이후 사후 KIS 수정주가 소급 재조정이 일어나더라도 12개월 종료 감사는 봉인된 `inputBarsSnapshotSha256` 입력본 대비 `0.0000 bp` 결정론적 재현성을 검증하고, 동시에 KRX 공식 원시 시가·종가와 스냅샷의 일치 여부를 교차 대조한다.
2. **1단계 — 당일(`T`) 기업행위 반영 후 전일 봉인 주문서(`target_exec_date === T`) 원시 시가 정산**:
   - 정본 체인에서 `target_exec_date === T`인 봉인 주문서를 검증한다.
   - **누락 vs 변조 분리 상태 머신 (`B2` 핵심)**:
     - **변조 검출 (`HASH_TAMPER_DETECTED`)**: 기존 체인의 `prevSealSha256`, `sealSha256`, `configFreezeSha256` 중 하나라도 불일치하면 즉시 `halted_kill_switch`(`HASH_TAMPER_DETECTED`)를 기록하고 영구 중단한다.
     - **운영 누락 복구 및 단조 거래일 연속성 (`B-1` · `B2` · `m4` 핵심)**: 엔진 진입 시 평가일 `T`가 반드시 `resolveNextKrxTradingDate(lastSettledDate)`인지 강제하여 거래일 건너뛰기나 역순 호출(`OUT_OF_ORDER_EVAL_DATE`)을 원천 차단한다. 호스트 장기 정전·네트워크 단절로 하루 이상 배치가 누락된 채 `T` 장후에 재개될 때는 순차 복구기(`catchUpForwardPaperThroughDate`)가 누락된 각 KRX 거래일을 하루씩 순서대로 진행하여 해당 날짜(`ex_date`)의 verified 기업행위·배당·상폐/합병·연말 과세 유실을 0건으로 막되, 이미 마감(`08:00 KST`)을 넘긴 과거 날의 사후 소급 신호 봉인은 금지하고 `MISSED_SEAL_HOLD` 무거래 보유 유지(`missedSealCount`는 확정된 `SETTLEMENT_SEALED` 스냅샷만을 정본으로 복원해 크래시 재실행 시 이중 계상 차단)로 정산한 뒤 `T+1` 주문서 봉인으로 정상 복귀한다(누적 `missed_seal_count > 5`회 초과 시 운영 환경 점검 보류).
   - 정상 봉인 주문서가 존재하면 3.2절의 기업행위·거래정지·상하한가 규칙을 순서대로 적용해 `Open_raw[T]` 기준으로 체결·세금·순자산(`Equity_raw[T]`)을 정산하고 `SETTLEMENT_SEALED` 이벤트를 기록한다.
3. **2단계 — 익일(`T+1`) 사전 주문서 봉인 및 외부 타임스탬프 증인 게시 (`M3`)**:
   - `stepIndex(T) = krxTradingDates(T_0, T).length - 1`과 `T`까지 확정된 `adjusted` 시계열만으로 다음 KRX 거래일(`T+1`) 아침용 목표 비중(`openTargetWeights`) 및 미소진 `pendingFullExitCodes`를 산출해 `INTENT_SEALED`(`sealSha256`)로 기록한다.
   - **외부 타임스탬프 증인 앵커 (`M3` · `n3` 장애 허용치 확정)**: 로컬 파일만으로는 호스트 소유자가 체인 전체를 처음부터 다시 계산해 덮어쓰는 소급 조작을 제3자에게 반증할 수 없다. 따라서 봉인 직후(`늦어도 T+1 08:30 KST 이전`) `{ runId, stepIndex, signalDate: T, targetExecDate: T+1, sealSha256, inputBarsSnapshotSha256, configFreezeSha256, gitCommitSha }` 다이제스트 1줄(보유 종목명은 해시 뒤에만 두고 비노출 가능)을 외부 서버 타임스탬프가 찍히는 증인 채널(기본: `krdn/gon-stock03` 전용 전진 검증 증인 GitHub Issue 댓글 API 또는 별도 원격 감사 저장소 append 커밋)에 게시하고 수신 영수증 ID(`witnessReceiptId`)를 기록한다. 외부 GitHub 일시 장애 시에는 `WITNESS_MISSING` 레코드와 연속 누락 카운터(`consecutiveWitnessMissing`)를 기록하되 단발성 장애(`1~2회`)로 244일 감사를 즉시 실패 처리하지 않으며, **연속 `>= 3회` 누락(`PAUSED_WITNESS_OUTAGE`) 시에만 전진 실행을 보류**하고 증인 채널 복구 점검으로 전환한다(증인 게시용 토큰은 Infisical에서 관리하며 KIS 호스트 화이트리스트와 물리 분리된 단일 엔드포인트 전송기만 사용한다).

### 3.2 기업행위 · 거래정지 · 상하한가 · 상장폐지 · 현금배당 회계 규약 (`B3`, `C1`, `C2`, `n2`, `n4` — `corporate-actions.md` 연동)

저장소의 기존 [`docs/operations/corporate-actions.md`](../operations/corporate-actions.md) 및 `corporate_action_events`(`verified === true`, append-only) 규약을 무침습으로 준수하면서 다음 7개 미시구조·Fail-Closed 회계 규칙을 동결한다.

0. **미검증 기업행위 Fail-Closed 보류 가드 (`C1` 필수) 및 무침습 보조 이벤트 스키마 (`C2`)**:
   - **`C1`·`B-2`·`m3`·`m8` 미검증 기업행위 정산·봉인 보류 (`CORP_ACTION_PENDING`) 및 영속 동결(`pendingCorporateActionHolds`)**: **현재 보유 중이거나 당일 매수 목표·벤치마크에 포함된 종목**(`m8`: 비보유·비매수 후보 유니버스 종목의 미검증 시세 이상치는 전체 원장을 멈추지 않고 당일 신호 후보에서 자동 격리 제외하여 `quarantinedUniverseSuspects`로 감사 기록)에서 ① `Open_raw[T]`가 원장 보유 상태 기준가(`lastTradableRawClose` 및 당일 가격형 verified 이벤트 반영 후) 대비 KRX 가격제한폭(`±30%`, 호가 단위 절사)을 벗어나거나, ② `adjusted / raw` 비율 계수가 직전 거래일 대비 허용 오차(`1e-3`)를 초과해 변동했음에도 해당 `(code, ex_date === T)`에 가격 조정형 `verified` 이벤트가 없거나 기대 비율과 불일치하면(`m3`: 단순 현금배당일 면제 금지), **절대 정산·봉인하지 않고 즉시 `CORP_ACTION_PENDING`을 반환해 보류**한다. 당일 `19:30 / 21:00 / 익일 07:10 KST` 재시도 슬롯 내 큐레이션 완료 시 정상 재개하고, 마감(`target_exec_date 08:00 KST`) 초과로 강제 보류 전환 시에는 `SETTLEMENT_SEALED`에 `pendingCorporateActionHolds`(`frozenRawClose`)를 영속 봉인하여 다음 날 이후 일반 배치가 돌아도 사후 `verified` 기업행위 큐레이션·적용이 완료될 때까지 매매 차단 및 직전 정상 원시 종가 동결을 계속 유지한다(`B-2`).
   - **`C2` 이벤트 스키마 무침습 분리**: 기존 `shared/quant/corporate-actions.ts`의 공유 `CORPORATE_ACTION_EVENT_TYPES` enum과 `research-store` 트리거는 1줄도 수정하지 않는다(운영·기존 스토어 영향 `0`). 대신 기존 `corporate_action_events`의 표준 `verified` 이벤트 9종을 읽기 전용으로 수용하고, 전진 검증 모듈 내부에 전용 보조 이벤트 스키마(`ForwardPaperAuxEvent`: `delisting`, `etf_distribution` -> `cash_dividend` 동일 과세 파이프라인 매핑, `merger_terms` 합병 승계 비율, `new_share_listing` 신주 상장일·배당 지급일 일정)를 append-only 동일 해시 규약으로 정의한다.
1. **원시(`raw`) 원장 평가 vs 수정(`adjusted`) 신호 이원화 (순환 유도 `0건`)**:
   - 모든 보유 좌수(`qty`), 취득원가(`total_cost_basis_won`), 시가 체결가(`Open_raw[T]`), 일별 종가 평가액(`Close_raw[T]`), 사전 20일/60일 중앙값 거래대금(`TradingValue_raw`)은 **원시(`raw`) 스냅샷**으로만 계산한다. 과거 봉인된 정산 평가액을 사후 수정주가로 재계산하지 않는다.
   - 모멘텀 점수(`R20/60/120`, `Vol20`)와 추세 필터(`SMA60`) 계산에만 `observed_daily_adjusted`를 사용한다. `adjusted / raw` 비율로 분할 비율을 역산하는 순환 유도는 금지하며, 오직 위 `C1` 미등록 기업행위 Fail-Closed 보류(`CORP_ACTION_PENDING`) 감지에만 사용한다.
2. **액면분할 · 병합 · 무상증자 · 주식배당 (`ex_date === T`, `CORP_ACTION_APPLIED`, `n4` 미상장 신주 잠금)**:
   - `T`일 시가 체결 전, `corporate_action_events`에서 `ex_date === T`이고 `verified === true`인 좌수 변경 이벤트(`split`, `reverse_split`, `bonus_issue`, `stock_dividend`)를 먼저 적용한다.
   - 보유 좌수를 `newQty = Math.floor(oldQty * ratio_den / ratio_num)`으로 갱신하고 총 취득원가(`total_cost_basis_won`)는 그대로 유지한다. 소수점 단주(`fractional = (oldQty * ratio_den / ratio_num) - newQty > 0`)는 `ex_base_price` 기준 현금 정산액을 `cash_won`에 가산하고 `CORP_ACTION_APPLIED` 레코드를 봉인한다. `T-1`에 봉인된 목표 비중(`%`)은 금액 비율이므로 분할 후 `Open_raw[T]`에 그대로 적용되어 단가 불일치가 발생하지 않는다.
   - **`n4`·`m2` 무상증자·주식배당 미상장 신주 매도 제한 (Fail-Closed)**: `bonus_issue` 및 `stock_dividend`로 증가한 신주(`addedQty = newQty - oldQty`)는 권리락일(`ex_date`)부터 총 보유 좌수(`qty`)와 시가평가액(`equity_won`)에 반영하되, 공시된 신주 상장일(`listingDate`) 도래 전까지는 `unlistedLockedQty`로 분리하여 매도 가능 수량(`qty - unlistedLockedQty`)에서 제외한다(`m2`: `listingDate` 보조 일정이 아직 미등록이면 즉시 매도 가능으로 두지 않고 상장일 확정 전까지 센티넬 잠금을 유지하는 Fail-Closed 적용; 미상장 잠금 기간은 킬스위치 #2 유동성 청산 지연 일수에서도 제외).
3. **매매거래정지(`HALTED`) 및 백테스트 사후 상장폐지 휴리스틱 명시적 금지**:
   - 백테스트 엔진의 `series.lastBarDate < evalDate` 상장폐지 판정은 사후 정보를 사용하는 백테스트 전용 규칙이므로 **전진 검증 코드에서 호출을 엄격히 금지**한다(이를 전진 모드에 쓰면 분할·조회공시 정지 첫날 강제 청산 오류가 발생함).
   - 당일 `volume_raw[T] === 0` 또는 `!isTradableDailyBar(bar_raw[T])`인 종목은 **`HALTED`**로 표기해 당일 매수·매도를 보류(전량 청산 및 매도 잔량은 익일 시가로 이월)하고, 일별 평가는 직전 거래 가능일의 원시 종가(`last_tradable_raw_close`)로 유지한다.
   - **킬스위치 #2 정지일 제외**: `pendingFullExitCodes` 청산 지연 일수는 **해당 종목이 실제 거래 가능했던 날(`isTradableDailyBar === true`)만 합산**하며 `HALTED` 일수는 제외한다.
4. **상·하한가(`±30%`) 시가 동시호가 잠금 (`n2` 매수 스킵 / 매도 이월 의미론 동결)**:
   - `corporate-actions.md` §1-5의 기준가(`ex_base_price`, 일반일 직전 원시 종가)에 KRX 가격제한폭(`±30%`, 호가 단위 절사)을 적용해 당일 상한가(`upperLimit`)와 하한가(`lowerLimit`)를 산출한다.
   - **매수 상한가 잠금 (`LIMIT_LOCKED_BUY_SKIPPED`)**: 매수 주문 시 `Open_raw[T] >= upperLimit`이면 당일 `0주` 미체결 스킵 처리하고 현금을 그대로 유지한 채 다음 정기 리밸런싱(`stepIndex % 5 === phaseOffset`)까지 대기한다(백테스트 엔진과 100% 일관된 무이월 의미론).
   - **매도 하한가 잠금 (`LIMIT_LOCKED_SELL_DEFERRED`)**: 매도 주문 시 `Open_raw[T] <= lowerLimit`이면 시가 동시호가 체결 불능으로 보아 당일 `0주` 미체결 처리 후 미청산 매도 잔량을 익일 시가 매도로 자동 이월한다(하한가 잠금으로 인한 미매도일 역시 비자발적 가격제한 잠금이므로 킬스위치 #2 ADV 캡 지연 카운트에서 제외한다).
5. **공식 상장폐지 및 흡수합병 (`KIND`/`DART` 확정 공시 이벤트 전용)**:
   - `merger`(흡수합병): 확정 합병비율(`exchange_ratio`)에 따라 합병 효력·신주 상장일에 존속법인 좌수와 취득원가로 승계(단주 현금 정산 포함)한다.
   - `delisting`(상장폐지): 정리매매 개시 이벤트 등록 시 익일 시가 전량 매도(`pendingFullExitCodes`)로 전환하고, 정리매매 최종일까지 미매도 잔량이 남으면 정리매매 최종 원시 종가(정리매매 없는 즉시 상폐 시 보수적 `0원`)로 정산 후 `DELISTING_SETTLED`를 봉인한다.
6. **현금배당 및 ETF 분배금 대칭 회계 (`전략 슬리브 · 벤치마크 3종 100% 동일 적용`)**:
   - verified `cash_dividend` / `etf_distribution` 이벤트(`ex_date`, `dps_won`, `pay_date`) 기준으로 **모든 전략 슬리브와 `BM-1/2/3` 벤치마크에 동일하게** 배당락일(`ex_date`) 세후 미수배당금(`receivable_dividend_won`)을 순자산(`equity_won`)에 반영해 배당락 착시 낙폭을 막고, 지급일(`pay_date`)에 `cash_won`으로 대체 입금한다.
   - **계좌별 배당 과세**: 일반 위탁계좌(`주력 슬리브 A`, `BM-1`, `shadow_single_general_38_5`)의 보통주 현금배당과 ETF 분배금은 **`15.4%` 배당소득세를 즉시 원천징수**하고 연간 금융소득 `2,000만 원` 초과 시 연말 종합과세(`38.5%` 대조 원장에서는 추가 `23.1%p`)에 합산한다. 연금저축펀드(`주력 슬리브 B`, `BM-2`)의 ETF 분배금은 운용 중 원천징수 `0원`(`100%` 과세이연)으로 입금한다.

### 3.3 정본 JSONL 이벤트 유형 및 파생 SQLite 스키마

- **정본 `alpha-ab-v1-chain.jsonl` 레코드 유형**: `RUN_BOOTSTRAPPED` | `CORP_ACTION_APPLIED` | `DIVIDEND_ACCRUED` | `DIVIDEND_PAID` | `SETTLEMENT_SEALED` | `MISSED_SEAL_HOLD` | `INTENT_SEALED` | `HALTED_KILL_SWITCH` | `COMPLETED_244D`.
- **파생 `alpha-ab-v1.sqlite` (`PRAGMA journal_mode = DELETE`, 조회 전용 뷰)**:
  - `forward_run_meta`: `run_id`, `config_freeze_sha256`, `started_date(T_0)`, `latest_step_index`, `missed_seal_count`, `status`, `halt_reason`.
  - `forward_intents`: `seq`, `step_index`, `signal_date`, `target_exec_date`, `is_rebalance_day`, `kospi_bull_gate`, `input_bars_snapshot_sha256`, `targets_json`, `pending_exits_json`, `prev_seal_sha256`, `seal_sha256`, `witness_receipt_id`.
  - `forward_settlements`: `seq`, `step_index`, `exec_date`, `settlement_mode('normal' | 'missed_seal_hold')`, `intent_seal_sha256`, `slippage_bps(5 | 10)`, `portfolio_id`, `cash_won`, `receivable_div_won`, `market_value_won`, `equity_won`, `drawdown_pct`, `cum_fee_won`, `cum_tx_tax_won`, `cum_income_tax_won`, `max_daily_adv_pct`, `halted_codes_json`, `settlement_sha256`.
  - `forward_trades`: 개별 시가 체결 및 단주·상폐 정산 원장(`exec_date`, `portfolio_id`, `slippage_bps`, `code`, `side`, `ref_open_raw`, `exec_price_raw`, `qty`, `gross_won`, `fee_won`, `sell_tx_tax_won`, `withheld_tax_won`, `ex_ante_20d_adv_pct`, `defer_reason`).

---

## 4. 격리 화면(`dev:isolated` `4323-4324` 및 `/backtest/williams`) 분리형 조회 UX 설계 (`m1`, `m2`)

소유자가 모의 전진 검증 화면을 실제 계좌나 `/paper` KIS 모의 자동발주 화면과 혼동하지 않도록 시각 배지를 고정하고, `3,509`행인 `WilliamsResearch.tsx`의 비대화를 막기 위해 독립 패널 컴포넌트로 분리한다.

### 4.1 독립 패널 분리(`m2`) 및 콜드 읽기 전용 API 계약(`m1`)

- **컴포넌트 분리**: 전진 검증 UI 전체를 신규 **`src/pages/AlphaForwardPaperPanel.tsx`**(전용 스타일 `AlphaForwardPaperPanel.css`)로 독립 구현한다. 기존 `src/pages/WilliamsResearch.tsx`에는 상단 모드 전환 버튼(`'basic' | 'exante' | 'forward-paper'`)과 초기 마운트 시 `window.location.search`의 `?tab=forward-paper` 인식 분기(`25줄` 이내)만 연결한다. 좌측 글로벌 17개 메뉴와 `/paper` 관제판은 수정하지 않는다.
- **콜드 읽기 전용 GET 라우트**: `server/research/routes.ts`의 `ensureService()` 호출 이전에 `GET /api/research/forward-paper/alpha-ab-v1` 단 1개만 추가한다(`research.sqlite` 미생성 보장, `POST`/`PUT`/`DELETE` 엔드포인트 및 액션 버튼 `0개`).

### 4.2 화면 혼동 방지 배지 및 5대 정보 패널 구성

1. **상단 고정 이중 안전 배너 (해제 불가)**:
   - 좌측 고정 배지: **`[모의 전진 검증 (R2) · 실거래/KIS 모의발주 미연결 · 주문 API 0건]`**
   - 우측 런타임 출처 배지: **`[상시 워크벤치 4303 · 정식 장후 봉인 원장 읽기 전용]`** 또는 **`[격리 개발 4323 (DEMO) · 로컬 격리 리플레이 원장]`**, 최신 `stepIndex`, 해시 체인 상태(`CHAIN VERIFIED`), 외부 증인 게시 상태(`WITNESS ANCHORED`), 누락 복구 횟수(`MISSED_SEAL: 0/5`)를 한 줄로 표시한다.
2. **진행률 · 예측 밴드 위치 · 킬스위치 건전성 스트립**:
   - 누적 거래일(`예: 48 / 244거래일`), 5장 킬스위치 여유폭, 그리고 현재 `10bp` 무이체 초과수익률($\Delta R_t$)이 사전 등록 백테스트 예측 밴드(`[P10, P90]`) 내 어디에 위치하는지 표시한다.
3. **무이체 계좌 분리형 주력 슬리브 A · 슬리브 B(`Pension`) · 합산 `AB-50:50` 카드 (`10bp` 주 판정 / `5bp` 기본 토글)**:
   - 일반계좌 `B-5a Top 4`(`5,000만`), 연금저축 `A-1B-Pension 실물 1x`(`5,000만`), 무이체 합산(`1억`) 및 참고 `A-1B-Full`의 원시 종가 기준 평가액, 누적 수익률, 누적 MDD, 현금·미수배당금, 보유 종목 상태(`NORMAL` / `HALTED` / `LIMIT_DEFERRED`), 일간 ADV 참여율을 표시한다.
4. **무이체 `BM-3` 초과수익 및 세금 절감(`세금 알파`) 비교 패널**:
   - 무이체 `BM-3`(`069500 5,000만 + 360750 5,000만`), `BM-1`, `BM-2` 대비 누적 초과수익률 곡선과 단일 일반계좌 `38.5%` 종합과세 대조 원장(`shadow_single_general_38_5`)·IRP `70%` 대조 원장 대비 실효 절감 세액(원)을 표시한다.
5. **최근 봉인 주문서(`Intent`) · 입력 스냅샷 해시 · 기업행위 감사 로그 표**:
   - 최근 20회 이벤트의 `stepIndex`, 봉인 시각(`18:15 KST`), `sealSha256`·`inputBarsSnapshotSha256` 앞 12자리, 외부 증인 영수증, 익일 원시 시가(`Open_raw[T]`), 기업행위·배당 적용 내역, 사전 20일 ADV 비중(`<= 1.000%`)을 투명하게 공개한다.

---

## 5. 6개월 중간 심사 · 12개월 모형 적합성 및 소액 위성 심의 게이트 (`M4`, `B3` 반영)

단일 위상(`offset=0`) 착시와 244거래일 저검정력 다중 비교(`OR` 조건)를 제거하고, Stage 8 오프라인 실측 분포(`2023-2026` × `5`개 위상 = **`3,585`개 244거래일 경로**, **`4,195`개 122거래일 경로**, `10bp` 무이체 기준)에 근거해 중단·심의 기준을 엄밀하게 사전 등록한다.

### 5.1 자동 중단 및 엔진 불변식 진단 게이트 (Kill-Switch & Invariant Alarms)

1. **킬스위치 #1 — 5요일 위상 최대치 기반 최대낙폭(MDD) 상한 돌파 (`halted_kill_switch: MDD_BREACH`)**:
   - Stage 8 오프라인 `10bp` 무이체 실측 최대 MDD는 **슬리브 A `46.49%`(3년 5위상) / `49.31%`(4년 244일 롤링 최대)**, **슬리브 B-Pension `47.27%`(3년 5위상) / `48.35%`(244일 롤링 최대)**, **무이체 합산 `AB-50:50-Pension` `42.92%`(3년 5위상) / `43.36%`(244일 롤링 최대)**다(Stage 6의 슬리브 B `40.0%`는 `offset=0` 단일 경로만 본 값으로 5위상 중앙값 `44.50%`보다 낮아 정상 경로 오발동 위험이 있었으므로 폐기한다).
   - 위 실측 전 위상 최대치에 `+2.6-2.7%p` 안전 마진을 더한 **`10bp` 주 판정 원장 일별 종가 기준 슬리브 A `> 52.0%`, 주력 슬리브 B-Pension `> 51.0%`(참고 `B-Full > 57.0%`), 무이체 합산 `AB-50:50-Pension > 46.0%`** 중 하나라도 초과하면 즉시 중단한다.
2. **킬스위치 #2 — 거래 가능일 기준 유동성 캡 청산 지연 이상 (`halted_kill_switch: LIQUIDITY_EXIT_STALL`)**:
   - `(date, code)` 일간 `1.0%` ADV 하드 캡으로 인해 단일 종목 전량 청산(`pendingFullExitCodes`)이 **해당 종목의 실제 거래 가능일(`isTradableDailyBar === true`이며 하한가 잠금이 아닌 날) 기준 연속 `5거래일` 이상** 미소진될 때 중단한다(`HALTED` 거래정지일 및 하한가 시가 잠금일은 카운트에서 제외).
3. **진단 게이트 #3 — 엔진 불변식·해시 무결성 버그 검출 (`halted_kill_switch: ENGINE_INVARIANT_BUG_OR_TAMPER`)**:
   - `(date, code)` 일간 자발적 체결액의 사전 20일 중앙값 ADV `1.0%` 초과는 엔진 하드 캡이 정상 동작하면 시장 상황과 무관하게 구조상 `0건`이다. 따라서 ① 일간 자발적 체결 `> 1.0%` 20일 ADV 발생, ② `cash_won < 0` 또는 `qty < 0`, ③ `sealSha256` 또는 `configFreezeSha256` 불일치는 시장 킬스위치가 아니라 **구현 버그 또는 원장 변조 경보**로 분류해 즉시 정지·감사한다.
4. **6개월 중간 심사 (`122거래일` 시점 모형 이탈 조기 점검)**:
   - Stage 8 `122거래일` 롤링 `4,195`경로 실측에서 무이체 `BM-3` 대비 초과수익률 분포는 **`P10 = -20.17%p`, `중앙값 = +0.68%p`, `P90 = +35.13%p`**다. 122거래일 시점에 `10bp` 무이체 합산 초과수익률이 `P10` 하단인 **`-20.17%p` 미만**이면서 동시에 합산 MDD가 `BM-3` MDD보다 **`+10.0%p` 이상** 악화된 경우 조기 폐기 심사를 소집한다.

### 5.2 12개월(`244거래일`) 단일 주 지표 모형 적합성 검증 및 소액 위성 심의 기준 (`M4`)

> **통계적 검정력 한계 사전 명시**: 1년(`244거래일`) 표본에서 연간 `Sharpe` 추정치의 표준오차는 $\text{SE}(\widehat{\text{SR}}) \approx \sqrt{1 + \text{SR}^2 / 2} \approx 1.0 - 1.1$에 달한다. 따라서 **244거래일 전진 검증 통과는 "실시간 운영 파이프라인 무결성 입증 및 백테스트 모형 불일치 기각 면제(소액 위성 심의 상정 자격)"를 뜻할 뿐, 통계적 알파($p < 0.05$)의 영구적 확증이 아니다.**

분석 경로 분기(`Sharpe 또는 Calmar` OR 조건)를 원천 배제하기 위해 **단일 주 지표(`Primary Metric`) 1개**와 백테스트 경험적 예측 밴드(`3,585`개 244거래일 경로, `10bp` 무이체 기준)를 다음과 같이 고정한다.

- **단일 주 지표 ($\Delta R_{244}$)**:
  $$\Delta R_{244} = R_{244}(\text{무이체 AB-50:50-Pension, 10bp 세후}) - R_{244}(\text{무이체 BM-3, 10bp 세후})$$
- **사전 등록 경험적 예측 분포 (`2023-2026` × `5`개 리밸런싱 위상 = `3,585`경로 실측)**:
  - **초과수익률 $\Delta R_{244}$ 분포**: `최소 -52.31%p` | `P05 -30.51%p` | **`P10 -26.05%p`** | `P25 -15.42%p` | **`중앙값 +2.04%p`** (`평균 +3.52%p`) | `P75 +19.12%p` | **`P90 +33.80%p`** | `P95 +44.33%p` (`양수 비율 54.3%`).
  - **절대 수익률 $R_{244}$ 분포**: **`P10 -3.82%`** | **`중앙값 +31.05%`** | **`P90 +111.83%`** (244일 롤링 합산 MDD `중앙값 16.23%`, `P90 30.77%`, `최대 43.36%`).
  - **예측 밴드 구조적 한계 및 배당 비대칭 해석 주석 (`n5`)**: 위 경험적 밴드(`[P10 -26.05%p, P90 +33.80%p]`)는 ① 배당 현금흐름이 제외된 가격수익 기준 백테스트로부터 도출되었고, ② 대표지수 게이트를 사후 확인한 `2023년` 구간을 포함하며, ③ 중첩 롤링 창(`3,585`경로) 특성상 독립 실효 표본 수가 작다. 반면 전진 그림자 원장은 현금배당·ETF 분배금을 전략과 벤치마크에 대칭 반영하므로, `BM-3`(`069500` + `360750`, 연 `1~2%` 분배금 상시 수취) 대비 현금 대피 비중이 있는 전략의 전진 $\Delta R_{244}$가 가격수익 백테스트 대비 소폭 음(`-`)으로 편향될 수 있음을 심사 시 함께 참작한다.
- **244거래일 완주 후 3단계 판정 규칙**:
  1. **모형 불일치 즉시 기각 (`MODEL_FALSIFIED`)**: $\Delta R_{244} < -26.05\%\text{p}$(`P10` 하회)이거나 5.1절 킬스위치가 1회라도 발동한 경우 실전 검토 없이 폐기한다(반대로 $\Delta R_{244} > +33.80\%\text{p}$로 `P90` 상단을 초과한 경우에도 `"단일 강세 테마 과열 편중 주의"` 플래그를 부착해 섹터 집중도 감사를 의무화한다).
  2. **모형 부합 · 보류 연장 (`MODEL_CONSISTENT_HOLD`)**: $-26.05\%\text{p} \le \Delta R_{244} \le 0.00\%\text{p}$인 경우 모형 붕괴는 아니나 패시브 기준선을 상회하지 못했으므로 실전 자금 배정을 보류하고 추가 6개월 전진 관측 여부를 심의한다.
  3. **소액 위성(`전체 자산의 10-20% 이내`) 실전 심의 상정 자격 획득 (`ELIGIBLE_FOR_SATELLITE_REVIEW`)**: ① 244거래일 킬스위치 미발동 완주(`누락 복구 <= 5회`, 엔진 불변식 위반 `0건`), ② **단일 주 지표 $\Delta R_{244} > 0.00\%\text{p}$ (`10bp` 무이체 세후 기준 `BM-3` 초과)**, ③ 연간 매도 증권거래세 비용이 백테스트 연평균 비율(`연 285만 원 / 슬리브 A 5,000만 원` 대비 `1.3배` 이내)에 부합할 때만 아래 3중 거버넌스 심의에 상정한다.
- **3중 독립 거버넌스 관문 (자동 실전 전환 영구 금지)**:
  1. **`Claude Opus 5.5` 독립 원장 감사 (`m5` 꼬리 삭제·검역 감사 의무화 포함)**: ① 244거래일 정본 JSONL 해시 체인 무결성(`verify-chain` 읽기 전용 통과), ② 외부 타임스탬프 증인 영수증(`created_at < T+1 09:00 KST`, `n3` 기준 단발 외부 장애 `WITNESS_MISSING < 3` 연속 미발생 허용)의 **모든 `intentSealSha256`이 로컬 정본 체인 `INTENT_SEALED` 집합에 100% 포함되는지 전수 포함 대조**(불리한 `INTENT_SEALED` 꼬리 삭제 후 `MISSED_SEAL_HOLD` 유도 공격 검출), ③ 원장 디렉터리 내 **`.corrupt-tail.*` 절단 검역 파일 `0건`**(존재 시 비정상 종료 경위 및 외부 증인 대조 감사 필수) 및 미해소 `pendingCorporateActionHolds` `0건`, ④ 봉인된 `inputBarsSnapshotSha256` 대비 `0.0000 bp` 재연산 및 KRX 원시 시세·기업행위 대조 감사 `PASS`.
  2. **`decision-arbiter` Track A 심사**: 거시·섹터 레짐 집중 위험 및 위성 자본 한도 심사 통과.
  3. **소유자 Hard Gate 최종 승인**: 소유자의 명시적 서면 승인 전까지 Plane L은 영구 잠금을 유지한다.

---

## 6. 위험 등급별 얇은 구현 슬라이스 분해 (Thin Slices — `m6` 반영)

서버 코드와 운영 `systemd --user` 타이머가 한 PR에 섞이지 않도록 위험 등급을 3단계로 완전 분리하고, Slice 1에 `B1-B3`·`C1`·`n1-n6` 6대 미시구조·복구 픽스처 단위 테스트를 필수로 포함한다.

| 슬라이스 (위험 등급) | 목표 및 격리 범위 | 예상 신규·수정 파일 | 필수 품질·픽스처 검증 명령 |
| --- | --- | --- | --- |
| **Slice 1 (Low · 순수 오프라인 코어)**<br>정본 JSONL 원장 · 기업행위/복구 엔진 · 리플레이 CLI | 서버 라우트·네트워크·타이머 접촉이 `0줄`인 순수 그림자 원장 코어(`process`·`fetch`·기기 시계 `0건`), JSONL 정본 -> `journal_mode=DELETE` SQLite 파생 투영기, 오프라인 결정론적 리플레이 CLI 및 **`B1-B3`·`C1`·`n1-n6` 6대 필수 픽스처 테스트** 구현 | - `shared/research/alpha-forward-paper-types.ts` (신규)<br>- `shared/research/alpha-forward-paper-ledger.ts` (신규)<br>- `shared/research/alpha-forward-paper-engine.ts` (신규)<br>- `shared/research/alpha-2024-2026-engine.ts` (`n6` 정규화 경계 1곳 보완)<br>- `scripts/alpha-forward-paper-cli.ts` (신규: `replay`, `verify-chain`, `rebuild-sqlite`, `status`)<br>- `tests/alpha-forward-paper-slice1.test.ts` (신규: **① 휴장·수능일 `stepIndex` 달력 연속성 및 재기동 오발동 0건, ② `MISSED_SEAL_HOLD` 무거래 이월 vs `HASH_TAMPER_DETECTED` 영구 중단 및 절단 꼬리 복구, ③ verified 1:50 액면분할 `CORP_ACTION_APPLIED` 및 `n4` 무상증자 `unlistedLockedQty` 매도 잠금, ④ 거래정지 `HALTED` 강제청산 0건·킬 #2 미산입 및 `n2` 상한가 매수 스킵/하한가 매도 이월, ⑤ 일간 `<=1.0% ADV` 부분 청산 이월·`5bp/10bp` 이중 원장·현금배당 `15.4%`·매도세 `20bp`, ⑥ `C1` 미등록 1:50 분할 시 `CORP_ACTION_PENDING` 즉시 보류 및 MDD 킬스위치 오발동 차단**) | `npm run typecheck`<br>`npx tsx --test tests/alpha-forward-paper-slice1.test.ts tests/research-boundary.test.ts`<br>`npm test` |
| **Slice 2 (Medium · 읽기 전용 API + 분리 UI)**<br>`ensureService` 이전 GET 라우트 · `AlphaForwardPaperPanel` · E2E | 운영 타이머 접촉 `0줄`. `routes.ts`의 `ensureService()` 이전 콜드 읽기 전용 `GET` 1개 추가(`research.sqlite` 미생성 보장), 독립 컴포넌트 `AlphaForwardPaperPanel.tsx` 분리 및 `WilliamsResearch.tsx` 탭 브리지 연결, 격리 Playwright E2E 검증 | - `server/research/routes.ts` (`ensureService()` 이전 `GET` 1개)<br>- `src/pages/AlphaForwardPaperPanel.tsx` · `AlphaForwardPaperPanel.css` (신규)<br>- `src/pages/WilliamsResearch.tsx` (`?tab=forward-paper` 마운트 브리지 `25줄 이내`)<br>- `tests/browser/alpha-forward-paper.spec.ts` (신규: `POST 0건`, 안전 배지·예측 밴드·빈 원장/리플레이 원장 렌더링 검증) | `npm run typecheck`<br>`npx tsx --test tests/research-boundary.test.ts`<br>`npm run build`<br>`flock -o -w 1200 /tmp/orca-playwright-e2e.lock env -i PATH="$PATH" HOME="$HOME" E2E_PORT=4524 E2E_WORKERS=1 npm run test:e2e -- tests/browser/alpha-forward-paper.spec.ts` |
| **Slice 3 (Ops Opt-In · 장후 배치 · 타이머 · 외부 증인)**<br>`18:15 KST` 읽기 전용 이중 수집 · `PrivateTmp=no` 타이머 · `kis.lock` inode 검증 | `resolveConfirmedKrxHours` + `>= 18:15 KST` 이중 시간 가드, 수집 구간 전용 `flock -w 60 /tmp/gon-stock03-kis.lock` 읽기 전용 원시(`raw`)+수정(`adjusted`) 일봉 스냅샷 수집 및 260봉 분할 재동기화, 물리 분리 외부 타임스탬프 증인 다이제스트 게시기(`witness-receipts.jsonl`), 전용 60일 롤링 백업(`paper-forward/backups/YYYY-MM-DD/`), 비활성 기본값(`opt-in`) `PrivateTmp=no` + `InaccessiblePaths` `systemd --user` 유닛 및 다중 재시도 타이머(`18:15/19:30/21:00/07:10`, `Persistent=true`), Slice 2 Nit `r2-n1` 반영 | - `shared/research/alpha-forward-paper-batch.ts` (신규)<br>- `shared/research/alpha-forward-paper-ledger.ts` (증인 영수증·보조 이벤트·60일 롤링 백업·이중 캐시 확장)<br>- `shared/research/alpha-forward-paper-engine.ts` (`r2-n1` 보완)<br>- `scripts/run-alpha-forward-paper-daily.ts` (`--bootstrap`, `--run`, `--retry-witness`, 신규)<br>- `deploy/systemd/gon-stock03-alpha-forward-paper.service` (`PrivateTmp=no`, `InaccessiblePaths`, 신규)<br>- `deploy/systemd/gon-stock03-alpha-forward-paper.timer` (다중 `OnCalendar`, `Persistent=true`, 신규)<br>- `tests/alpha-forward-paper-slice3.test.ts` (신규: `M1` 시간·달력 가드, `M2` `flock` 동일 inode·타임아웃·systemd 정적 파싱, 이중 시세·260봉 재동기화·60일 백업 로테이션, `M3/n3` 외부 증인 재시도·3회 보류, `r2-n1` 회귀) | `npm run typecheck`<br>`npx tsx --test tests/alpha-forward-paper-slice3.test.ts tests/research-boundary.test.ts`<br>`npm run build`<br>`npm test` |

---

## 7. Slice 3 Opt-In 운영 런북 (`systemd --user` 비자동 활성화 · 수동 설치 · 해제 절차)

본 전진 검증 타이머는 코드 병합이나 `npm run prod:ctl -- deploy` 실행 시 **절대 자동으로 설치·활성화되지 않는다(기본 비활성 Opt-In)**. 소유자가 `T_0` 개시를 결정한 장후(`>= 18:15 KST`) 시간대에만 아래 순서로 수동 등록·해제한다.

### 7.1 사전 조건 및 선택적 외부 증인 설정 (`0600`)

1. **운영 시간대 확인**: 반드시 KRX 정규장 및 시간외 단일가가 모두 종료된 **평일 `18:15 KST` 이후**(또는 주말·휴장일 유닛 파일 복사만 선행)에 수행한다.
2. **(선택) 외부 타임스탬프 증인 환경변수 파일 준비**:
   - 기본값은 `FORWARD_WITNESS_MODE=disabled`이며, GitHub Issue 댓글 또는 Gist 단일 엔드포인트 증인을 사용할 때만 `~/.config/gon-stock03/alpha-forward-paper.env`(`0600`)에 설정한다.
   ```bash
   install -d -m 0700 ~/.config/gon-stock03
   umask 077
   cat <<'EOF' > ~/.config/gon-stock03/alpha-forward-paper.env
   FORWARD_WITNESS_MODE=github-issue-comment
   FORWARD_WITNESS_API_URL=https://api.github.com/repos/krdn/gon-stock03/issues/<WITNESS_ISSUE_NUMBER>/comments
   FORWARD_WITNESS_GITHUB_TOKEN=<FINE_GRAINED_ISSUE_WRITE_ONLY_PAT>
   EOF
   chmod 0600 ~/.config/gon-stock03/alpha-forward-paper.env
   ```

### 7.2 `T_0` 초기 사전 등록 부트스트랩 (`1회`)

첫 거래일 `T_0` 장후(`>= 18:15 KST`)에 `T_0` 설정 동결 해시(`configFreezeSha256`)와 `T_1` 첫 사전 주문서를 봉인한다(증권사 연금저축 매수 가능 종목 목록 대조본이 있으면 `--pension-whitelist-file`로 함께 영구 동결).

```bash
cd ~/srv/gon-stock03/active
/usr/bin/node --import tsx scripts/run-alpha-forward-paper-daily.ts \
  --bootstrap \
  --t0 <YYYY-MM-DD> \
  --ledger-dir ~/.local/share/gon-stock03/paper-forward \
  --kis-lock-file /tmp/gon-stock03-kis.lock \
  --lock-timeout-sec 60 \
  --json
```

### 7.3 Opt-In `systemd --user` 유닛·타이머 설치 및 활성화

```bash
install -d -m 0700 ~/.config/systemd/user
install -m 0644 ~/srv/gon-stock03/active/deploy/systemd/gon-stock03-alpha-forward-paper.service ~/.config/systemd/user/
install -m 0644 ~/srv/gon-stock03/active/deploy/systemd/gon-stock03-alpha-forward-paper.timer ~/.config/systemd/user/

systemctl --user daemon-reload
systemctl --user enable --now gon-stock03-alpha-forward-paper.timer
systemctl --user list-timers gon-stock03-alpha-forward-paper.timer
```

- **스케줄 슬롯 (KST)**:
  - 주 실행: `Mon..Fri 18:15:00 Asia/Seoul`
  - 멱등 보조 재시도(시세 잠금 경합·일시 네트워크·외부 증인 재전송 전용): `Mon..Fri 19:30:00, 21:00:00 Asia/Seoul` 및 `Tue..Sat 07:10:00 Asia/Seoul` (`Persistent=true`)
  - `18:15`에 당일 `SETTLEMENT_SEALED`와 `WITNESS_ANCHORED`가 모두 완료된 날에는 `19:30 / 21:00 / 07:10` 보조 슬롯이 **KIS 호출 `0건`·잠금 획득 `0건`의 `IDEMPOTENT_NOOP`**으로 즉시 종료한다.

### 7.4 상태 점검 · 체인 감사 · Opt-In 즉시 해제(비활성화) 절차

- **실행 로그 및 정본 체인 무결성 점검** (AI Alpha 트랙 S 단독 기본 구성 · `MN-4` 기업행위 결속 · `M2` 디스크 `latest-scores.json` 재해시 검증 런북은 [ai-alpha-forward-paper-runbook.md](../operations/ai-alpha-forward-paper-runbook.md) 참조):
  ```bash
  journalctl --user -u gon-stock03-alpha-forward-paper.service -n 50 --no-pager
  npx tsx scripts/alpha-forward-paper-cli.ts status --ledger-dir ~/.local/share/gon-stock03/paper-forward --json
  ```
- **타이머 즉시 중지 및 Opt-In 해제 (상시 운영 `gon-stock03.service` 및 라이브 원장 무영향)**:
  ```bash
  systemctl --user disable --now gon-stock03-alpha-forward-paper.timer
  rm -f ~/.config/systemd/user/gon-stock03-alpha-forward-paper.timer \
        ~/.config/systemd/user/gon-stock03-alpha-forward-paper.service
  systemctl --user daemon-reload
  ```

## 다음 행동

1. Draft PR `#422`를 초안(`isDraft: true`) 상태로 유지하며 Stage 8 보정 코드(`a1-a5`, `A-1B-Pension`)와 본 R2 설계서의 교차 검토 및 CI 통과를 확인한다.
2. 소유자가 본 R2 동결 명세(`주력 슬리브 A: B-5a Top 4 · 2022 Top 40 고정`, `주력 슬리브 B: A-1B-Pension 실물 1x 98종`, `무이체 5,000만 + 5,000만`, `5위상 기준 MDD 킬스위치 52% / 51% / 46%`, `단일 주 지표 ΔR_244 및 [P10 -26.05%p, P90 +33.80%p] 모형 적합성 밴드`)를 승인하면 **Slice 1(순수 오프라인 원장 코어 및 `B1-B3` 5대 픽스처 검증)**부터 별도 작업 브랜치로 착수한다.
