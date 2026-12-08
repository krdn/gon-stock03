# 독립 기업행위(`corporate_action_factors`) 원장 큐레이션 · 로컬 임포트 · 교차검증 운영 가이드

관련 이슈: [#333](https://github.com/krdn/gon-stock03/issues/333) · 관련 설계: [전략 스튜디오 합의 설계서](../plans/strategy-evolution.md)

## 1. 목적 및 6대 불변식

장기 수정주가(`observed_daily_adjusted`) 기반 연구 결과를 `PromotionGuard`로 승격 심사할 때, 과거 원주가(`observed_daily_raw`)와 수정주가 사이의 정합성을 동어반복 없이 검증하기 위해 **독립 공시 기반 기업행위 원장**을 운영한다.

1. **원장 물리 격리**: `corporate_action_events` 및 `corporate_action_ledger_versions`는 `assertIsolatedResearchDbPath`로 격리가 검증된 `.local/research.sqlite`에만 저장한다. 운영 `workspace.sqlite`는 읽기 전용 일봉·브로커 체결 대조에만 사용한다.
2. **Append-Only 불변성 및 해시 재검증**: 두 원장 테이블 모두 SQLite `BEFORE INSERT`(`rowid`·기본키·고유키 중복 및 `INSERT OR REPLACE` 차단) · `BEFORE UPDATE` · `BEFORE DELETE` 트리거(`PRAGMA recursive_triggers = ON`)로 제자리 덮어쓰기·수정·삭제가 차단된다. 원장 로드 시마다 활성 및 정정 대체된 선행 이벤트를 포함한 전체 append-only 이벤트로 `events_sha256`을 재계산 대조하며, 공시 정정·취소는 반드시 선행 `event_id`보다 같거나 늦은 `announce_date`를 가진 `supersedes_event_id` 신규 이벤트 추가로만 기록한다.
3. **순환 유도 0건**: KIS 시세 비율(`adjusted / raw`)로 조정계수나 수정체결가를 역산하는 행위를 엄격히 금지한다(`adjustedFillPrice = fillPrice * derivedFactor`). 1차 원천은 DART·KRX KIND·KSD 공시이며, KIS `raw`/`adjusted` 가격 비율은 오직 읽기 전용 교차검증(`1e-3` 상대오차)에만 사용한다.
4. **Look-Ahead 차단 · UTF-16 코드유닛 정렬 · `BigInt` 기약분수 누적**: `announce_date <= asOf`이고 `asOf` 기준 대체되지 않은 이벤트 중 `tradeDate < ex_date <= asOf` 구간의 가격 조정 이벤트만 로캘 무관 UTF-16 코드유닛 `(code, ex_date, event_id)` 순서로 `BigInt` 분자·분모(`gcd` 기약분수화) 누적한다. 현금배당(`cash_dividend`)은 `factor = 1`(`1n / 1n`)로 분리한다.
5. **권리락·분할 당일(`ex_date`) 기준가 단일 보정**: `ex_date === tradeDate` 당일 상하한가(±30%) 기준가는 `ex_base_price` 우선, 미지정 시 `prevRawClose × (ratio_num / ratio_den)`의 KRX 호가단위 반올림으로 단일 지점에서만 보정하고 `originalPrevRawClose`, `effectiveBasePrice`, `basePriceSource`를 증거·진단에 병기한다.
6. **엄격 `verified` 승격 · `[tradeDate, asOf]` 커버리지 · `ratioNum !== ratioDen` Fail-Closed**: `status: 'verified'`는 유효 교차검증 실행·`0 < tolerance <= 1e-3`·관측치 1일 이상 및 불일치 0건·전 관측일 `<= asOf`·커버리지 및 이벤트 전 종목 포괄의 5대 조건을 모두 충족할 때만 부여된다(직전 `verified` 암묵 상속 없음, `draft` 원장은 `LEDGER_UNVERIFIED` 차단). 커버리지는 `fromDate <= tradeDate <= asOf <= toDate` 전체를 포괄해야 하며, 기약분수 `ratioNum !== ratioDen` 표본은 부동소수 오차 허용 없이 `UNIT_MIXED`(`MISSING_RAW_EXECUTION_BASIS`)로 Fail-Closed한다.

---

## 2. DART · KRX KIND · KSD 공시 큐레이션 기준

### 2.1 필드 규칙 및 비율(`ratio_num / ratio_den`) 산정표

과거 원주가(`raw`)에 곱해 사후 수정주가(`adjusted ≈ raw × factor`) 및 당일 기준가(`ex_base_price ≈ prevRawClose × ratio`)가 되도록 유리수 `ratio_num / ratio_den`을 기입한다.

| 이벤트 유형 (`event_type`) | 대표 사례 | `ratio_num` | `ratio_den` | 비고 |
| --- | --- | ---: | ---: | --- |
| `split` | 액면분할 1주 → 50주 (5,000원 → 100원) | `1` | `50` | 주당 가격 1/50 축소 |
| `reverse_split` | 액면병합 5주 → 1주 | `5` | `1` | 주당 가격 5배 확대 |
| `bonus_issue` | 100% 무상증자 (1주당 신주 1주 배정) | `1` | `2` | 무상비율 $r = p/q$일 때 $q / (q + p)$ |
| `stock_dividend` | 5% 주식배당 (20주당 1주) | `20` | `21` | 기준가 $20/21$ |
| `rights_issue` | 유상증자 권리락 (공시 기준가 확정) | 이론비율 분자 | 이론비율 분모 | 거래소 확정 `ex_base_price` 동시 기재 권장 |
| `capital_reduction` | 무상감자 10:1 (자본금 감소 병합) | `10` | `1` | 거래소 평가 기준가 있을 시 `ex_base_price` 명시 |
| `merger` / `spinoff` | 합병 · 인적분할 재상장 평가기준가 | 기준 비율 분자 | 기준 비율 분모 | KIND 확정 `ex_base_price` 명시 권장 |
| `cash_dividend` | 결산·분기 현금배당 (주당 361원 등) | `1` | `1` | `cash_amount: 361`, 가격 조정계수는 항상 `1` 유지 |

### 2.2 출처 URL 및 원문 SHA-256 생성

- `source_kind`: `'dart'` | `'kind'` | `'ksd'` | `'manual'` 중 선택한다.
- `source_url`: **반드시 `https://` 공개 도메인 URL**만 허용한다(`http://`, `file://`, 자격증명 `user:pass@`, 비표준 포트, 토큰·비밀키·계좌번호 포함 즉시 거부). 서버와 CLI 모두 해당 URL로 원격 `fetch`를 수행하지 않는다.
- `source_doc_sha256`: 저장한 공시 원문(HTML/PDF/텍스트)의 64자리 소문자 SHA-256 해시를 기록한다.

```bash
sha256sum ./curated-disclosures/005930-20180504-split.pdf
```

- `ex_date`: `YYYY-MM-DD` 형식의 실제 KRX 거래일이어야 한다(주말 및 2022~2026 공식 KRX 휴장일 입력 시 CLI가 즉시 거부하며, `announce_date <= ex_date` 필수).

---

## 3. 오프라인 로컬 JSON 작성 및 CLI 임포트 절차

> **주의**: 공개 저장소(`krdn/gon-stock03`)에는 개인 로컬 시세·원장 DB(`.local/research.sqlite`)를 절대 커밋하지 않는다.

### 3.1 입력 JSON 예시 (`.local/corporate-actions-batch.json`)

```json
{
  "status": "draft",
  "coverage": {
    "symbols": [
      {
        "code": "005930",
        "fromDate": "2022-01-03",
        "toDate": "2026-11-30"
      },
      {
        "code": "069500",
        "fromDate": "2022-01-03",
        "toDate": "2026-11-30"
      }
    ]
  },
  "events": [
    {
      "code": "005930",
      "eventType": "cash_dividend",
      "announceDate": "2025-10-31",
      "exDate": "2025-12-29",
      "ratioNum": 1,
      "ratioDen": 1,
      "cashAmount": 361,
      "sourceKind": "dart",
      "sourceUrl": "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20251031800123",
      "sourceDocSha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    }
  ]
}
```

### 3.2 사전 검증 (`--dry-run`, 디스크 쓰기 0건)

```bash
node --no-warnings scripts/import-corporate-actions.ts \
  --file .local/corporate-actions-batch.json \
  --dry-run \
  --json
```

### 3.3 본 임포트 및 멱등 재실행 확인

```bash
node --no-warnings scripts/import-corporate-actions.ts \
  --file .local/corporate-actions-batch.json \
  --json
```

- 동일 JSON 파일을 다시 실행하면 `status: "IDEMPOTENT_NOOP"` (`replayed: true`, `exitCode: 0`)으로 중복 버전 증가 없이 종료된다.
- 동일 `(code, ex_date, event_type, source_doc_sha256)` 키에 대해 비율·기준가·출처 등 필드가 다르면 `CORPORATE_ACTION_CONFLICT`(`exitCode: 1`)로 즉시 거부된다.

### 3.4 정정 · 취소 공시 반영 (`supersedes_event_id`)

기존 원장 행을 `UPDATE`/`DELETE`할 수 없으므로, 선행 이벤트의 `eventId`를 `supersedesEventId`로 지정한 신규 정정 이벤트를 추가한다. 공시 철회(취소)의 경우 `ratioNum: 1, ratioDen: 1, exBasePrice: null`로 대체 이벤트를 등록하면 이후 버전에서 선행 비율이 무효화된다.

---

## 4. 연구 서버 로컬 API 조회 · 등록

로컬 연구 백엔드(`127.0.0.1:4304`)가 기동 중일 때 다음 경로로 원장을 조회·검증할 수 있다.

- **조회**: `GET /api/research/corporate-actions?code=005930&asOf=2026-11-30&activeOnly=true`
- **등록/드라이런**: `POST /api/research/corporate-actions?dryRun=true` (`X-Workbench: local` 및 `Content-Type: application/json` 헤더 필수)

---

## 5. KIS `raw` / `adjusted` 동반 수집 및 교차검증 운영 절차

> **순환 유도 절대 금지**: KIS 시세 비율(`adjusted / raw` 또는 `raw / adjusted`)로 `corporate_action_factors`를 생성하거나 원장·이벤트 JSON을 자동 수정하는 로직은 시스템 전체에 0줄이다. `raw`/`adjusted` 비교는 오직 누락·불일치 기업행위 후보(`MISSING_OR_MISMATCHED_CORPORATE_ACTION_EVENT`)를 탐지하는 읽기 전용 교차검증에만 사용한다.

### 5.1 `scripts/sync-adjusted-daily.ts` 원주가(`--adjustment raw`) 및 동반(`--adjustment both`) 수집

`scripts/sync-adjusted-daily.ts`는 `--adjustment` 옵션을 생략하면 기존과 100% 동일한 수정주가(`adjusted`) 모드로 동작하며, 유효하지 않은 값 입력 시 종료 코드 `2`(한국어 오류 메시지)로 즉시 Fail-Closed 거부한다. 기존 KIS 직렬화 락(`/tmp/gon-stock03-kis-sync.lock`, 표준 OS `flock` 래핑), `069500` 양방향 캘린더 선검증, 23:55 KST 자정 경계 가드는 모든 모드에 동일하게 적용된다.

1. **원주가 단독 동반 수집 (`--adjustment raw`)** — 백엔드 `POST /api/data/daily`(`adjustment: "raw"`, KIS `FID_ORG_ADJ_PRC=1`)를 통해 운영 `workspace.sqlite`의 `daily_runs`/`daily_bars`에 원주가 일봉을 영속화한다.

```bash
flock -n /tmp/gon-stock03-kis.lock \
  node --no-warnings scripts/sync-adjusted-daily.ts \
  --adjustment raw \
  --json
```

2. **수정주가·원주가 동반 수집 + 기준선 교차검증 (`--adjustment both`)** — 각 종목에 대해 `adjusted`와 `raw`를 별도 결정론 UUID로 순차 수집한 뒤, 기준선(`factor = 1`) 기준 불일치 후보를 리포트하고 `--cross-check-out`으로 `scripts/import-corporate-actions.ts`의 `crossCheck` 블록과 1:1 호환되는 관측치 JSON을 `<cwd>/.local/`에 저장한다.

```bash
flock -n /tmp/gon-stock03-kis.lock \
  node --no-warnings scripts/sync-adjusted-daily.ts \
  --adjustment both \
  --cross-check-out .local/cross-check-observations.json \
  --json
```

3. **독립 공시 이벤트 파일 대조 검증 (`--adjustment both --events-file`)** — DART/KIND 공시로 큐레이션한 로컬 JSON(`{ "events": [...] }`)을 읽기 전용으로 로드해 `as-of` 누적 `BigInt` 기약분수 조정계수로 `|rawClose × derivedFactor − adjustedClose| / max(1, adjustedClose) <= 1e-3`을 검사한다. 불일치 또는 미대응 거래일이 1건이라도 있으면 원장·이벤트 파일을 전혀 수정하지 않고 `CROSS_CHECK_MISMATCH`(종료 코드 `1`)로 Fail-Closed 종료한다.

```bash
flock -n /tmp/gon-stock03-kis.lock \
  node --no-warnings scripts/sync-adjusted-daily.ts \
  --adjustment both \
  --events-file .local/corporate-actions-batch.json \
  --cross-check-tolerance 0.001 \
  --json
```

- 네트워크 쓰기 없는 사전 점검은 `--dry-run`을 함께 지정한다(`--dry-run` 시 서버 쓰기 및 `--cross-check-out` 디스크 기록 0건, 단 `--events-file` 스키마·허용 키 화이트리스트·`exDate` 공식 KRX 거래일·경로 오류는 사전 Fail-Closed 거부).
- `--adjustment both` 교차검증 및 `--cross-check-out` 출력은 `research-store.ts` 기업행위 원장 스키마와 동일하게 숫자 6자리 종목코드(`/^\d{6}$/`)만 허용하며, 일부 종목 수집 실패 시에는 `crossCheck.failureReason: 'COLLECTION_INCOMPLETE'` 및 `skippedIncompleteSymbols`로 수집 실패 사유를 공시 불일치와 분리 보고한다.
- 내부 구현은 얇은 CLI 진입점(`scripts/sync-adjusted-daily.ts`)과 책임별 모듈(`scripts/sync-adjusted-daily/{types,lock,cli-args,events-schema,cross-check,kis-client,orchestrator}.ts`)로 분할되어 있으며, `shared/quant/corporate-actions.ts`의 순수 검증·기약분수 연산 단일 원천을 재사용한다.
- 실제 10종목(`DEFAULT_SYNC_CODES`) KIS 모의 API 장기 수집과 DART·KRX KIND 공식 공시 데이터 운영 투입은 외부 네트워크 호출 및 공시 원문 큐레이션이 필요한 별도 운영 단계에서 수행한다.

### 5.2 불일치 탐지 시 DART · KRX KIND 공시 대조 및 `verified` 원장 등록

1. `scripts/sync-adjusted-daily.ts --adjustment both` 리포트(또는 `import-corporate-actions.ts`의 `crossCheck` 실행 결과)에서 `crossCheck.passed === false` 및 `mismatchCandidates`가 보고되면, **원장·이벤트 JSON을 절대 자동 보정하지 않는다.**
2. 보고된 종목의 `firstMismatchDate ~ lastMismatchDate` 직후 거래일 구간에 대해 DART 전자공시(`https://dart.fss.or.kr`) 및 KRX KIND(`https://kind.krx.co.kr`) 원문을 직접 대조해 액면분할·병합·무상증자·유상증자·주식배당·감자·분할/합병 공시를 확인하고, 공시 원문 파일의 SHA-256 해시(`sourceDocSha256`)와 공식 `https://` 출처 URL(`sourceUrl`)을 기록한다.
3. 보완한 독립 공시 이벤트와 `--cross-check-out`으로 추출한 관측치(`crossCheck` 블록)를 임포트 JSON에 결합해 `scripts/import-corporate-actions.ts --dry-run` → 본 임포트(`status: "verified"`)를 실행한다. `crossCheckCorporateActionFactors`가 전 관측 거래일에서 `1e-3` 상대오차·불일치 0건을 통과해야 `verified` 버전이 등록되며, 불일치 시 `422 CORPORATE_ACTION_CROSS_CHECK_FAILED`로 승인이 거부된다.

---

## 6. `rawExecutionDiagnostics` 구조화 진단 코드 해석표

| 진단 코드 (`status` / `reasonCodes`) | 의미 | 조치 방법 |
| --- | --- | --- |
| `LEDGER_INTEGRITY_ERROR` | 연구 DB 물리 격리 위반, 메타 JSON 손상, 정정 체인 오류 또는 `events_sha256` 해시 불일치 | `.local/research.sqlite` 무결성 점검 및 정규 임포트 재구축 |
| `LEDGER_MISSING` | `.local/research.sqlite`에 활성 기업행위 원장 버전이 없거나 `rejected` 상태 | 공시 큐레이션 JSON을 작성해 `import-corporate-actions.ts`로 임포트 |
| `LEDGER_UNVERIFIED` | 원장 버전이 5대 교차검증 요건을 통과한 `verified` 상태가 아님(`draft` 등) | 대상 전 종목 KIS `raw`/`adjusted` 관측치(`<= asOf`, `tolerance <= 1e-3`) 교차검증 통과 후 `verified` 등록 |
| `COVERAGE_INCOMPLETE` | 평가 종목의 `[tradeDate, asOf]` 구간이 원장 `coverage.symbols` `[fromDate, toDate]` 범위를 벗어남 | `asOf` 기준일까지 전 기간 공시 확인 후 `coverage` 범위 갱신 임포트 |
| `EX_DATE_BASE_UNRESOLVED` | 권리락·분할 당일 기준가 유도 불가(`prevCloseRef` 불일치, 비정렬 `exBasePrice` 등) | KIND 확정 기준가(`exBasePrice`) 및 전일 종가 정합성 확인 후 정정 이벤트 등록 |
| `FACTOR_MISMATCH` | `raw × factor`와 `adjusted` 간 상대오차가 `0.1%`(`1e-3`) 초과 | 누락·오입력 기업행위 공시 조사 및 원장 보완 |
| `UNIT_MIXED` | 평가 구간에 기약분수 `ratioNum !== ratioDen` 거래 포함 (이중 시리즈 시뮬레이터 도입 전 Fail-Closed) | PR A-3(결정 게이트 `D-A`) 이중 시리즈/원주가 재생 도입 전까지 정상 차단 상태 |
| `PRICE_BOUNDS_OR_TICK_VIOLATION` | 원주가 시가 또는 실체결가가 KRX 호가단위·일중 고저·기준가 ±30% 가격제한폭을 위반 | 원주가 일봉 및 브로커 체결가의 기준가·호가 정합성 점검 |
| `RAW_BAR_MISSING` | 운영 `workspace.sqlite`에 해당 종목·거래일의 `observed_daily_raw` 일봉 부재 또는 손상 | `scripts/sync-adjusted-daily.ts --adjustment raw`(또는 `--adjustment both`)로 원주가 일봉 수집 완료 후 재검증 |
| `BROKER_EXECUTION_MISSING` | 평가 구간 `(date, code, side, qty)` 4-튜플에 대응하는 브로커 실체결·매도세 증빙 부재 | 현재 가드 계약상 시뮬레이션 거래와 실계좌 모의 체결 간 구조적 차이(결정 게이트 `D-A` 참조) |
| `VERIFIED_OK` | 기업행위 원장(`verified` · `as-of`)·원주가 일봉·브로커 실체결 3중 대조 전부 통과 | 원주가 실행 근거 요건 충족 |
