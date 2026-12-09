# Alpha AB v1 사전 등록형 모의 전진 검증(`DEMO` Forward Paper Test) 실행 설계서

- **작성일**: `2026-12-10` (KST)
- **대상 PR**: Draft PR `#422` (`krdn/alpha-2024-2026-40pct`, `isDraft: true` 유지)
- **근거 보고서**: [`docs/research/alpha-2024-2026-40pct-report.md`](../research/alpha-2024-2026-40pct-report.md) (Stage 1-5 적대적 감사 완결본)
- **현재 상태**: 본 문서는 소유자 승인(`item:517`)에 따른 **사전 등록 설계서**다. 실거래(Plane L)와 KIS 모의 주문 API는 연결하지 않으며, 런타임 코드는 6장의 얇은 슬라이스 승인 후 구현한다.

## 요약 결론

2024-2026년 무스누핑 검증에서 세후 효율이 확인된 **계좌 분리형 `Alpha AB v1` 전략(`50%` 일반계좌 비과세 국내 대형주 + `50%` 연금저축 과세이연 `1x` 마스터 ETF)**을 6-12개월간 표본 외 실시간 시장(`Out-of-Time`)에서 전진 검증한다. KIS 모의투자(VTS) 주문 API의 호가 왜곡과 운영 계좌 간섭을 막기 위해 **주문 API 호출이 `0건`인 장후 확정 일봉 기반 그림자 원장(Zero-Order Shadow Paper Ledger)**과 **2단계 해시 봉인 파이프라인(`T-1 사전 주문서 봉인 -> T 장후 시가 정산`)**으로 사후 조작 가능성을 `0%`로 차단한다.

---

## 1. 사전 등록 동결 명세 (Pre-Registration Freeze)

전진 검증을 시작한 뒤에는 유니버스 규칙, 파라미터, 리밸런싱 요일, 비용·세금 산식을 중간에 수정할 수 없다. 파라미터를 1개라도 바꾸면 기존 원장을 종료(`terminated_rule_change`)하고 새 버전 ID로 처음부터 다시 12개월을 측정한다.

### 1.1 검증 일정 및 가상 자본 배정

- **검증 기간**: 시작 거래일 `T_0`로부터 **6개월 중간 심사(`122` KRX 거래일)** 및 **12개월 최종 판정(`244` KRX 거래일)**을 고정한다.
- **초기 가상 자본**: 총 **`100,000,000원`(`1억 원`)**을 두 개의 독립 세제 계좌 슬리브에 **`50,000,000원`(`5,000만 원`)씩 `50:50` 고정 배정**한다.
- **슬리브 간 자금 이체 금지**: 실제 일반 위탁계좌와 연금저축펀드는 수시 자금 이동이 불가능하다. 따라서 두 슬리브는 12개월 동안 각자의 현금(`cash >= 0`)과 보유 자산 안에서만 독립 복리로 운용하며 슬리브 간 리밸런싱 이체를 수행하지 않는다.
- **듀얼 마찰 원장 동시 기록**: 모든 슬리브와 벤치마크는 기본 마찰(`편도 슬리피지 5bp`) 원장과 악천후 마찰(`편도 슬리피지 10bp`) 원장을 동시에 기록한다.

### 1.2 슬리브 및 비교 기준선 동결 파라미터

| 구분 | 식별자 | 계좌·세제 규칙 | 대상 유니버스 (사전 확정) | 신호 및 체결 규칙 (`<= 4개` 표준 파라미터) | 마찰·호가·용량 불변식 |
| --- | --- | --- | --- | --- | --- |
| **가상 슬리브 A (주력)** | `sleeve_a_b5a_top3` | 일반 위탁계좌 · 국내 상장 보통주 양도세·배당세·종합과세 `0%` | 직전 완료 연도 연간 중앙값 거래대금 상위 `40`개 보통주 (초기값: `2022 Top 40` 동결, 매년 12월 마지막 거래일 장후 차년도 `Top 40` 기계적 갱신; 비교용 `2022 Top 40` 영구 고정 코호트 병행) | ① 시장 게이트: `069500 Close[T-1] > SMA60[T-1]`일 때만 주식 보유(하방이면 `100%` 현금)<br>② 점수: `(R20 + R60 + R120) / 3 / Vol20` (`Close > SMA60`, 평균수익률 `> 0`)<br>③ 슬롯: 상위 **`3종목`** (`1/3` 고정 슬롯; Stage 5 기준선 `Top 4` 보조 대조군 동시 봉인)<br>④ 주기: 고정 요일(월요일 기준 `5거래일`) `T-1` 종가 신호 -> `T` 시가(`Open[T]`) 체결 (`밴드 5%p`) | 편도 수수료 `2bp` + 매도 증권거래세 `20bp` + 슬리피지 `5bp/10bp` + KRX 7단계 주식 호가 불리 라운딩 + `T-1` 60일 중앙값 `< 20억` 진입 차단 + `(date, code)` 일간 누적 `<= 1.0%` 20일 중앙값 ADV |
| **가상 슬리브 B (주력)** | `sleeve_b_a1b_top2` | 연금저축펀드 · 운용 중 매매차익 과세이연 (`0%`, 수령 시 연금소득세 대상 별도 표기) | KRX 마스터 비파생·비머니마켓 `1x` 정방향 ETF 중 `T-1` 60일 중앙값 거래대금 `>= 20억 원` 통과 & Stage 5 통일 클러스터(`9쌍 + FX_JPY_1X` 분리)별 `T-1` 최고 유동성 대표 `1종` | ① 점수: `(R20 + R60 + R120) / 3 / Vol20` (`Close[T-1] > SMA60[T-1]`, 평균수익률 `> 0`)<br>② 슬롯: 상위 **`2종목`** (`1/K` 활성 집중 슬롯, 상승 통과 자산 `0개` 시 `100%` 현금)<br>③ 주기: 슬리브 A와 동일 고정 `5거래일` `T-1` 종가 신호 -> `T` 시가 체결 (`밴드 5%p`) | 편도 수수료 `2bp` + 증권거래세 `0bp`(ETF 면제) + 슬리피지 `5bp/10bp` + ETF `5원` 단위 불리 라운딩 + `(date, code)` 일간 누적 `<= 1.0%` 20일 중앙값 ADV |
| **세제 그림자 대조 1** | `shadow_general_38_5` | 단일 일반계좌 합산 시 금융소득종합과세 `38.5%` | `슬리브 A + 슬리브 B` 동일 체결 | 과세형 ETF(`dividend_income_15_4`) 매도 양(+)의 차익 건별 `15.4%` 원천징수 + 연 `2,000만 원` 초과분 연말 `23.1%p` 추가 정산 | 계좌 물리 분리 구조가 절감한 실효 세액(`세금 알파`) 정량 산출용 |
| **세제 그림자 대조 2** | `shadow_irp_70pct` | 퇴직연금 IRP 위험자산 `70%` 한도 변형 | 슬리브 B 목표 비중 × `0.70` + 현금/금리형 안전자산 `30%` | 근로자퇴직급여보장법 위험자산 `70%` 캡 준수 | IRP 계좌 적용 시 감쇠 폭 실측용 |
| **벤치마크 1** | `bm1_kodex200_bh` | 일반계좌 비과세 (`0%`) | `069500` (KODEX 200) 단독 | 첫날 `Open[T_0]` `100%` 매수 후 단순 보유 | 동일 수수료 `2bp` · 슬리피지 `5bp/10bp` · `5원` 불리 호가 적용 |
| **벤치마크 2** | `bm2_us_spx_bh` | 연금저축 과세이연 및 일반 `38.5%` 병기 | `360750` (TIGER 미국S&P500, `379800` 대비 고유동성 대표 고정) | 첫날 `Open[T_0]` `100%` 매수 후 단순 보유 | 동일 수수료 `2bp` · 슬리피지 `5bp/10bp` · `5원` 불리 호가 적용 |
| **벤치마크 3 (승격 기준)** | `bm3_passive_50_50` | `50% 069500`(일반) + `50% 360750`(연금) | 국내·미국 대표지수 `50:50` 정적 패시브 | 첫날 `50:50` 매수 후 **연 1회(매년 1월 첫 거래일 시가)** 정기 리밸런싱 | 12개월 종료 시 승격 심사의 1차 초과수익·위험조정 기준선 |

### 1.3 동결 설정 해시(`configFreezeSha256`) 불변식

- 초기 부트스트랩 시 위 파라미터 JSON을 키 정렬 직렬화(`canonicalJsonSha256`)하여 `configFreezeSha256`을 원장 헤더에 영구 기록한다.
- 매일 장후 정산기는 실행 직전 코드의 설정 해시와 원장 헤더의 `configFreezeSha256`을 대조한다. 두 해시가 1비트라도 다르면 정산기가 즉시 `CONFIG_FREEZE_MISMATCH` 오류를 내고 실행을 중단한다.

---

## 2. 운영 Plane L 무간섭 · 무주문 그림자 원장 아키텍처

### 2.1 KIS VTS 주문 API 대신 무주문 확정 일봉 그림자 원장을 채택하는 근거

1. **호가 공백 및 체결 왜곡 배제**: KIS 모의투자(VTS) 주문 서버는 실제 유동성공급자(LP)가 호가를 채우지 않아 ETF와 대형주 시가 동시호가에서 비현실적 미체결이나 상·하한가 왜곡 체결이 빈번하다. 반면 장후 확정된 KRX 공식 시가(`Open[T]`)와 실제 거래대금(`TradingValue[T]`)에 불리 호가와 `5-10bp` 슬리피지, `<= 1.0%` 20일 중앙값 ADV 하드 캡을 적용하면 실제 시장 유동성을 왜곡 없이 반영한다.
2. **단일 모의계좌 충돌 및 무장 위험 `0%`**: 상시 운영 중인 `/paper` 자율 모의매매(`PaperAutopilotCockpit`)는 호스트 전역 계좌 Lease(`account-leases.sqlite`)로 단일 VTS 계좌를 점유한다. 그림자 원장은 KIS 주문·정정·취소·잔고 API를 단 1건도 호출하지 않으므로(`0건`) 운영 서비스와 계좌 충돌이나 오발주 위험이 물리적으로 불가능하다.
3. **복수 세제·복수 슬리피지 동시 추적**: 단일 VTS 계좌로는 분리 불가능한 일반계좌(`38.5%` 종합과세 / 보통주 비과세), 연금저축(`100%` 과세이연), IRP(`70%` 위험자산 캡), `5bp/10bp` 듀얼 슬리피지, 3종 패시브 벤치마크를 동일 시계열 위에서 오차 `0원`으로 병렬 비교할 수 있다.

### 2.2 저장 경로 물리 격리 (`FIXED_PROTECTED_LIVE_DIRS` 완전 분리)

`server/backup.ts`의 보호 경로(`~/.local/share/gon-stock03/data`, `~/.local/state/gon-stock03/backups`, `~/srv/gon-stock03/data`) 및 `assertNoSymlinkInChain` 규칙을 100% 준수하기 위해 그림자 원장을 아래 별도 디렉터리에 격리한다.

| 실행 환경 | 디렉터리 및 파일 경로 (`0700` / `0600`, 심볼릭 링크 금지) | 접근 권한 및 격리 규칙 |
| --- | --- | --- |
| **호스트 전진 검증 정식 원장** | `~/.local/share/gon-stock03/paper-forward/alpha-ab-v1.sqlite`<br>`~/.local/share/gon-stock03/paper-forward/alpha-ab-v1-intents.jsonl`<br>`~/.local/share/gon-stock03/paper-forward/alpha-ab-v1-settlements.jsonl` | 장후 전용 배치(`scripts/run-alpha-forward-paper.ts`)만 쓰기 가능. 운영 `workspace.sqlite`·`research.sqlite`와 디렉터리 수준에서 완전 분리되어 `prod:ctl deploy/rollback/restore`와 간섭이 `0바이트`다. |
| **상시 서버(`4303/4304`) 조회** | 위 `alpha-ab-v1.sqlite`를 `DatabaseSync(..., { readOnly: true })`로 열람 | HTTP `GET` 읽기 전용 조회만 허용하며, 웹 서버 프로세스에는 쓰기 핸들을 부여하지 않는다. |
| **격리 개발(`dev:isolated` `4323/4324`)** | `<cwd>/.local/isolated-runtime/paper-forward/alpha-ab-v1.sqlite` | `STOCK_DEV_DEMO_ONLY=1` 환경에서는 격리 런타임 폴더만 읽고 쓴다. 정식 전진 검증 원장 스냅샷 열람이 필요할 때도 `--snapshot-copy` 복사본만 읽어 정식 원장 변이를 원천 차단한다. |

### 2.3 장중 실행 금지 및 잠금(`flock`) 시간표

평일 정규장 및 기존 운영 백업·배포 창과 절대 겹치지 않도록 실행 허용 시각과 커널 잠금 순서를 고정한다.

```mermaid
flowchart LR
  A["08:00-15:30 KST<br/>KRX 정규장 (전진 배치 실행 금지)"] --> B["16:10 KST<br/>gon-stock03-backup.timer<br/>(prod-ops.lock)"]
  B --> C["16:25 KST<br/>장후 확정 일봉 수집 + 전진 정산·봉인<br/>(flock -n /tmp/gon-stock03-kis.lock)"]
  C --> D["16:46 KST 이후<br/>prod:ctl deploy 허용 창"]
```

- **시간 가드(Fail-Closed)**: 배치 실행기는 KRX 공식 거래일 달력(`shared/krx-calendar.ts`)을 확인해 휴장일, 평일 `08:00-16:15 KST` 장중·직후 구간, 자정 경계(`23:50-00:10 KST`)에서는 즉시 실행을 거부한다.
- **읽기 전용 시세 전송기**: 일봉 조회는 `flock -n /tmp/gon-stock03-kis.lock`(비차단 `-n`: 다른 배치가 잠금을 보유 중이면 대기열을 만들지 않고 즉시 종료 후 다음 타이머 주기에 재시도) 아래에서 `createReadOnlyCollectorTransport` 화이트리스트(`inquire-daily-itemchartprice` GET 전용)만 호출한다. 주문·정정·취소·잔고 경로와 운영 포트(`4303`/`4304`) 호출은 전송 계층에서 Fail-Closed로 차단한다.

---

## 3. 2단계 암호학적 봉인 파이프라인 및 원장 스키마

사후에 전일 신호를 고쳐 쓰는 백테스트 분식을 막기 위해 **사전 주문서 생성(`T-1`)**과 **실제 시가 체결 정산(`T`)**을 하루 간격의 해시 체인으로 분리한다.

### 3.1 일일 장후(`>= 16:25 KST`) 2단계 실행 절차

1. **0단계 — 당일(`T`) 확정 일봉 완결성 검증**:
   - 마스터 기준 종목(`069500`)과 활성 유니버스의 최신 확정 일봉 날짜가 오늘(`T`)인지 확인한다. 일봉이 아직 미확정이면 원장을 건드리지 않고 종료한다.
2. **1단계 — 전일 봉인 주문서(`targetExecDate === T`) 체결 정산 (`Settlement`)**:
   - `forward_intents` 테이블과 `alpha-ab-v1-intents.jsonl` 마지막 레코드에서 직전 거래일(`T-1`) 장후에 봉인된 주문서를 읽고 `sealSha256` 해시 체인을 대조한다.
   - 봉인된 목표 비중과 이월 청산 잔량(`pendingFullExitCodes`)을 오직 당일 실제 KRX 시가(`Open[T]`)와 `T-1` 20일 중앙값 거래대금(`<= 1.0% ADV`)에 대입해 `alpha-2024-2026-engine.ts`와 동일한 원 단위 회계로 체결·세금·순자산(`Equity[T]`)을 정산한다.
   - 당일 `T`에 대한 봉인 주문서가 누락되었거나 해시가 불일치하면 소급 계산을 수행하지 않고 즉시 `INTENT_CHAIN_BROKEN` 경보 상태를 기록한 뒤 중단한다(단, 최초 부트스트랩 거래일 `T_0` 장후에는 `Day 0` 현금 원장 초기화 후 `T_1` 첫 주문서만 봉인한다).
3. **2단계 — 익일(`T+1`) 사전 주문서 생성 및 해시 봉인 (`Intent Seal`)**:
   - `T` 종가까지 확정된 시계열(`PointInTimeAssetHistory`, `endExclusive = idx(T) + 1`)만 참조해 다음 KRX 거래일(`T+1`) 아침 시가용 목표 비중 또는 비리밸런싱 유지 계획(`openTargetWeights: null` + 미소진 `pendingFullExitCodes`)을 결정론적으로 산출한다.
   - `sealSha256 = SHA256(prevSealSha256 + "|" + canonicalIntentJson)`을 계산해 SQLite `forward_intents`와 `alpha-ab-v1-intents.jsonl`에 동시 추가(`O_APPEND`, `fsync`)한다.

### 3.2 SQLite 불변 스키마 (`alpha-ab-v1.sqlite`)

- `forward_run_meta`: `run_id`, `config_freeze_sha256`, `started_date`, `target_interim_days(122)`, `target_final_days(244)`, `status('active' | 'halted_kill_switch' | 'completed_244d' | 'terminated_rule_change')`, `halt_reason`.
- `forward_intents` (**UPDATE/DELETE 금지 트리거 적용**): `seq`, `signal_date(T)`, `target_exec_date(T+1)`, `is_rebalance_day`, `kospi_bull_gate`, `sleeve_a_targets_json`, `sleeve_b_targets_json`, `pending_exits_json`, `prev_seal_sha256`, `seal_sha256`, `sealed_at_utc`.
- `forward_settlements` (**UPDATE/DELETE 금지 트리거 적용**): `seq`, `exec_date(T)`, `intent_seal_sha256`, `slippage_bps(5 | 10)`, `portfolio_id`, `cash_won`, `market_value_won`, `equity_won`, `drawdown_pct`, `cum_fee_won`, `cum_tx_tax_won`, `cum_income_tax_won`, `max_daily_adv_pct`, `settlement_sha256`.
- `forward_trades` (**UPDATE/DELETE 금지 트리거 적용**): 개별 시가 체결 원장(`exec_date`, `portfolio_id`, `slippage_bps`, `code`, `side`, `ref_open`, `exec_price`, `qty`, `gross_won`, `fee_won`, `sell_tx_tax_won`, `withheld_tax_won`, `ex_ante_20d_adv_pct`).

---

## 4. 격리 화면(`dev:isolated` `4323-4324` 및 `/backtest/williams`) 조회 UX 설계

소유자가 모의 전진 검증 화면을 실제 계좌나 `/paper` KIS 모의 자동발주 화면과 절대 혼동하지 않도록 진입 경로와 시각적 안전 배지를 엄격히 분리한다.

### 4.1 진입 경로 및 읽기 전용 API 계약

- **화면 위치**: 좌측 메뉴 `백테스트 -> 윌리엄스 돌파 리서치`(`/backtest/williams`, `src/pages/WilliamsResearch.tsx`) 상단 모드 전환 탭(`기본 윌리엄스` | `사전 필터 검증` | **`모의 전진 검증 (Alpha AB v1)`**, URL `/backtest/williams?tab=forward-paper`)에 배치한다. 좌측 글로벌 내비게이션 17개 라우트 수와 `/paper` 자율 매매 관제판은 변경하지 않는다.
- **읽기 전용 엔드포인트**: `GET /api/research/forward-paper/alpha-ab-v1` 단 1개만 추가한다. 이 화면에는 주문, 정정, 취소, 무장(`Arm`), 파라미터 수정 등 상태를 바꾸는 `POST`/`PUT`/`DELETE` 버튼을 단 1개도 두지 않는다(`POST 0건`).

### 4.2 화면 혼동 방지 배지 및 5대 정보 패널 구성

1. **상단 고정 이중 안전 배너 (해제 불가)**:
   - 좌측 고정 배지: **`[모의 전진 검증 · 실거래/KIS 모의발주 미연결 · 주문 API 0건]`**
   - 우측 런타임 출처 배지: 접속 포트·환경에 따라 **`[상시 워크벤치 4303 · 정식 장후 봉인 원장 읽기 전용]`** 또는 **`[격리 개발 4323 (DEMO) · 로컬 격리 리플레이 원장]`**을 대비 색상으로 명시하고 최신 봉인 거래일과 해시 체인 검증 상태(`CHAIN VERIFIED` / `BROKEN`)를 한 줄로 표시한다.
2. **진행률 및 게이트 상태 스트립**:
   - 누적 검증 거래일(`예: 48 / 244거래일`, 6개월 중간 심사 `D-74`, 12개월 최종 판정 `D-196`)과 5장 킬스위치 건전성(`정상` / `경고` / `중단`)을 상단 카드에 표시한다.
3. **계좌 분리형 슬리브 A · 슬리브 B · 합산 `AB-50:50` 성과 카드 (`5bp` 기본 / `10bp` 스트레스 토글)**:
   - 슬리브 A(일반계좌 비과세 대형주 `5,000만`), 슬리브 B(연금저축 `1x` ETF `5,000만`), 합산 `AB-50:50`(`1억`)의 현재 평가액, 누적 수익률, 연중/누적 MDD, 현재 현금 비중, 보유 종목·평균단가·일간 ADV 참여율을 표시한다.
4. **벤치마크 3종 초과수익 및 세금 절감(`세금 알파`) 비교 패널**:
   - `BM-1(KODEX 200)`, `BM-2(미국S&P500)`, `BM-3(50:50 패시브)` 대비 누적 초과수익률(`%p`) 곡선과 함께, 단일 일반계좌 `38.5%` 종합과세 그림자 원장(`shadow_general_38_5`) 및 IRP `70%` 한도 원장(`shadow_irp_70pct`) 대비 계좌 분리 구조가 절감한 누적 세액(원)을 직관적으로 비교한다.
5. **최근 봉인 주문서(`T+1 Intent`) 및 시가 정산 감사 로그 표**:
   - 최근 20회 리밸런싱·분할 청산의 봉인 시각(`T-1 16:25 KST`), 봉인 SHA-256 앞 12자리, 익일 실제 KRX 시가(`Open[T]`), 불리 체결가, 증권거래세, 사전 20일 ADV 대비 체결 비중(`<= 1.000%`)을 투명하게 공개한다.

---

## 5. 6개월 중간 심사 · 12개월 승격/폐기 정량 게이트

백테스트(`2024-2026`) 분포에서 벗어나는 구조 붕괴를 조기에 포착하기 위해 자동 중단(Kill-Switch) 조건과 12개월 승격 조건을 사전 등록한다.

### 5.1 즉시 중단 게이트 (Automatic Kill-Switch / Falsification)

다음 4개 조건 중 하나라도 발생하면 정산기가 원장 상태를 `halted_kill_switch`로 전환하고 중단 사유를 봉인 기록한다.

1. **역사적 최대낙폭(MDD) 상한 돌파**: `5bp` 기본 원장 일별 종가 평가액 기준 누적 MDD가 Stage 5 백테스트 역사적 상한에 안전 마진을 더한 임계치(**슬리브 A `> 47.0%`**, **슬리브 B `> 40.0%`**, **합산 `AB-50:50 > 43.0%`**)를 단 1거래일이라도 초과할 때.
2. **유동성 캡 지연 누적 이상**: `(date, code)` 일간 `1.0%` ADV 하드 캡으로 인해 단일 종목 전량 청산(`pendingFullExitCodes`)이 **연속 `5거래일` 이상** 미소진 상태로 지연될 때(실제 유동성 고갈 신호).
3. **원장·해시 무결성 위반 (`0원` / `0비트` 무관용)**: 현금 음수(`cash_won < 0`), 보유 수량 음수, `sealSha256` 체인 불일치, `configFreezeSha256` 불일치, 또는 `(date, code)` 일간 체결액의 사전 20일 중앙값 ADV `1.0%` 초과가 **단 1건이라도** 발생할 때.
4. **패시브 기준선 대비 구조적 열위 (6개월 중간 심사 `122거래일` 시점)**: 6개월 시점에 합산 `AB-50:50` 수익률이 `BM-3(50:50 패시브)` 대비 **`-20.0%p` 이상** 하회하면서 동시에 합산 MDD가 `BM-3` MDD보다 **`+10.0%p` 이상** 악화된 경우 조기 폐기 심사를 진행한다.

### 5.2 12개월(`244거래일`) 종료 후 소액 위성 실전 검토 승격 게이트

12개월 완주 후 아래 **정량 4개 조건 + 거버넌스 3개 관문**을 모두 통과한 경우에만 전체 자산의 `10-20%` 이내 소액 위성 슬리브 실전 검토 안건으로 상정할 수 있다(자동 실전 전환 절대 불가).

- **정량 통과 조건 (4항목 모두 충족 필수)**:
  1. **세후 초과 성과 또는 위험조정 우위 (`10bp` 악천후 슬리피지 원장 기준)**: 계좌 분리형 합산 `AB-50:50`의 12개월 세후 누적 수익률이 `BM-3(50:50 패시브)` 세후 수익률을 상회하고, 동시에 `Sharpe` 또는 `Calmar` 비율이 `BM-3` 대비 우위일 것.
  2. **낙폭 통제**: 12개월 전 구간에서 5.1절의 MDD 킬스위치 상한을 단 한 번도 침범하지 않았을 것.
  3. **마찰·회전율 예측 부합성**: 연간 왕복 회전율과 매도 증권거래세 누적 비용이 백테스트 연평균(`연 854만 원 / 1억 원` 환산 비율 대비 `1.3배` 이내) 범위 안에 들어올 것.
  4. **체결 용량 무결성**: 244거래일 전체에서 `(date, code)` 일간 `1.0%` 20일 중앙값 ADV 초과 `0건` 및 해시 체인 검증 `100%` 통과.
- **3중 독립 거버넌스 관문**:
  1. **`Claude Opus 5.5` 독립 코드·원장 감사**: 244거래일 봉인 JSONL 해시 체인과 KRX 실제 시가·거래대금 대조 감사 `PASS`(오차 `0.0000 bp`).
  2. **`decision-arbiter` Track A 심사**: 거시 레짐 편향 및 자본 배분 위험 심사 통과.
  3. **소유자 Hard Gate 최종 승인**: 소유자의 명시적 서면 승인과 별도 실전 안전 아키텍처 승인 전까지 Plane L 영구 잠금을 유지한다.

---

## 6. 얇은 구현 슬라이스 분해 (Thin Slices & 검증 계획)

향후 소유자가 구현 착수를 승인하면 운영 코드와 충돌하지 않도록 아래 3개의 독립된 소형 PR 슬라이스로 나누어 순차 검증·병합한다.

| 슬라이스 | 목표 및 범위 | 예상 신규·수정 파일 | 필수 품질·격리 검증 명령 |
| --- | --- | --- | --- |
| **Slice 1**<br>그림자 원장 코어 · 2단계 봉인 엔진 · CLI | 네트워크 호출이 `0건`인 순수 그림자 원장 SQLite/JSONL 스토어, `UPDATE/DELETE` 차단 트리거, `T-1 봉인 -> T 정산` 결정론 엔진, 과거 동결 캐시(`2026년`) 리플레이 드라이런 CLI 구현 | - `shared/research/alpha-forward-paper-types.ts` (신규)<br>- `server/research/alpha-forward-paper-store.ts` (신규, `node:sqlite` + 해시 체인)<br>- `scripts/run-alpha-forward-paper.ts` (신규, `--dry-run-replay` · `--status`)<br>- `tests/alpha-forward-paper-ledger.test.ts` (신규: 해시 변조 탐지, `1%` ADV 이월, 세제·듀얼 슬리피지 `0.0000 bp` 대조) | `npm run typecheck`<br>`npx tsx --test tests/alpha-forward-paper-ledger.test.ts tests/research-boundary.test.ts`<br>`npm test` |
| **Slice 2**<br>장후 읽기 전용 일봉 연동 · `systemd --user` 타이머 | 평일 `16:25 KST` 시간 가드, `flock -n /tmp/gon-stock03-kis.lock` 래핑, 읽기 전용 확정 일봉 조회(`주문 API 0건` Fail-Closed), 비활성 기본값(`opt-in`) 사용자 타이머 템플릿 및 읽기 전용 `GET /api/research/forward-paper/alpha-ab-v1` 라우트 추가 | - `server/research/routes.ts` (`GET` 읽기 전용 1개 추가)<br>- `deploy/systemd/gon-stock03-alpha-forward.service` (신규)<br>- `deploy/systemd/gon-stock03-alpha-forward.timer` (신규, `Mon..Fri 16:25 KST`)<br>- `tests/alpha-forward-paper-batch.test.ts` (신규: 장중 `09:00` 실행 차단, `FIXED_PROTECTED_LIVE_DIRS` 무접촉, 읽기 전용 트랜스포트 검증) | `npm run typecheck`<br>`npx tsx --test tests/alpha-forward-paper-batch.test.ts tests/step1-local-prod-separation.test.ts`<br>`npm run build` |
| **Slice 3**<br>`/backtest/williams` 전진 검증 읽기 전용 탭 UI · 격리 E2E | `/backtest/williams?tab=forward-paper` 읽기 전용 대시보드 탭, `[모의 전진 검증 · 실거래 미연결]` 및 `4323/4303` 포트 구분 배지, 슬리브·벤치마크·세금 절감·봉인 해시 감사 표, 격리 Playwright E2E 검증 | - `src/pages/WilliamsResearch.tsx` (`forward_paper` 읽기 전용 탭 추가)<br>- `src/pages/WilliamsResearch.css`<br>- `tests/browser/alpha-forward-paper.spec.ts` (신규: `POST 0건`, 안전 배지 노출, 빈 원장·봉인 원장 렌더링 검증) | `npm run build`<br>`flock -o -w 1200 /tmp/orca-playwright-e2e.lock env -i PATH="$PATH" HOME="$HOME" E2E_PORT=4524 E2E_WORKERS=1 npm run test:e2e -- tests/browser/alpha-forward-paper.spec.ts` |

## 다음 행동

1. Draft PR `#422`를 초안(`isDraft: true`) 상태로 유지하며 GitHub Actions CI 통과를 확인한다.
2. 소유자가 본 사전 등록 명세(`슬리브 A Top 3 vs Top 4 주력 고정`, `초기 가상 자본 5,000만 + 5,000만`, `킬스위치 MDD 47% / 40% / 43%`)를 승인하면 **Slice 1(그림자 원장 코어 및 오프라인 리플레이 검증)**부터 별도 작업 브랜치로 착수한다.
