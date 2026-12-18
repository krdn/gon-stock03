# `gon-stock03-analyst` 장후 AI Alpha vs 인간 전략 비교 연동 가이드

이 문서는 `gon-stock03-analyst`가 평일 장후 브리핑에서 **AI Alpha vs 인간 전략**의 정면 비교(Arena) 및 전진검증 현황을 수집할 때 사용하는 **순수 읽기 전용 HTTP 계약**과 안전 규칙을 정리한다.

- **기준 호스트**: `http://127.0.0.1:4304` (루프백 전용 주 API+UI. `127.0.0.1:4303`은 호환 UI+API)
- **실측 근거**: `server/research/routes.ts`, `server/research/ai-alpha-store.ts`, `shared/research/alpha-forward-paper-view.ts`, `deploy/systemd/gon-stock03-alpha-forward-paper.timer`
- **공통 규칙**:
  - 아래 4개 엔드포인트는 모두 `ensureService` 이전 콜드 스타트 경로에서 처리되는 순수 읽기 전용 `GET` API다(`research.sqlite`·`workspace.sqlite`·KIS·WebSocket 무접촉).
  - 비-`GET` 요청은 `405 METHOD_NOT_ALLOWED`로 차단된다.
  - 허용되지 않은 쿼리 파라미터는 엄격 검사(`parseStrictQuery`)로 거부되므로 쿼리 스트링 없이 호출한다.

---

## 1. 읽기 전용 HTTP 엔드포인트 및 핵심 응답 필드

| 엔드포인트 (`GET`) | 응답 `schemaVersion` | 용도 | 핵심 필드 |
| --- | --- | --- | --- |
| `/api/research/ai-alpha/artifacts` | `ai-alpha-artifacts-view/1` | 등록된 AI Alpha 아티팩트 무결성·Gate 1·WFO/OOS 요약 | `available`, `count`, `truncated`, `artifacts[].{fileName, verified, verificationError, artifactId, track, horizonDays, trainedThroughDate, gate1Passed, oosAuditSummary}` |
| `/api/research/ai-alpha/head-to-head` | `ai-alpha-head-to-head-view/1` | 인간 전략·벤치마크·AI 동일 테이프 스코어카드 | `available`, `reason`, `snapshot.{evalFrom, evalTo, holdoutSealed, headToHead[], phaseDispersion[], bufferSensitivity[]}` |
| `/api/research/ai-alpha/latest-scores` | `ai-alpha-latest-scores-view/1` | 장후 기준 최신 AI 스코어·레짐 확률·트랙별 스냅샷 | `available`, `reason`, `snapshot` (`ai-alpha-latest-scores/1`, 아래 2절 참조) |
| `/api/research/alpha-forward-paper` *(별칭: `/api/research/forward-paper/alpha-ab-v1`)* | `alpha-forward-paper-view/1` | 18:15 무주문 전진검증 원장 진행률·무결성·경보 | `initialized`, `frozenRules.{versionId, configFreezeSha256}`, `integrity.{chainValid, recordCount, headSeq}`, `progress.{lifecycleStatus, lastSettledDate, settledTradingDays, targetTradingDays, progressPct}`, `tiers.{bps10, bps5}`, `alerts.{killSwitch, verdict}` |

---

## 2. `latest-scores.json` (`ai-alpha-latest-scores/1`) 핵심 필드

`GET /api/research/ai-alpha/latest-scores`의 `available === true`일 때 `snapshot`에 포함되는 핵심 계약이다.

- `asOfDate` (`string`, `YYYY-MM-DD`): 스코어 산출 기준 거래일.
- `shadowOnly` (`true`): 연구·Shadow 관측 전용임을 명시. `true`가 아니면 실투입 가능으로 해석하지 않고 계약 불일치 경고를 남긴다.
- `holdoutSealed` (`boolean`): Holdout 구간 봉인 여부. 브리핑에 봉인 상태를 그대로 명시한다.
- `regimeProbs` (`readonly (number | null)[]`) / `regimeLabels` (`readonly string[]`): 인덱스 `i` 기준으로 1:1 매핑된다. `null`·비유한·음수·`1` 초과 값이 섞여 있어도 **배열에서 제거(`.filter()`)하지 말고 인덱스를 유지**한 채 해당 슬롯을 `미확인`으로 표기한다.
- `scores`: 상위 종목 행 목록(`rank`, `code`, `name`, `track`, `alphaScore`, `metaWinProb`, `targetWeight`).
- `tracks`: `krx_stock_s`, `krx_etf_e`, `dual_ab`별 하위 스냅샷 맵(`portfolioId`, `artifactId`, `horizonDays`, `gate1Passed`, `status`, `shadowOnly`, `regimeProbs`, `regimeLabels`, `targetWeights`, `scores`).
  - 소유자 결정(`item:783`)에 따라 트랙 E(`krx_etf_e`)는 공식 보류 상태이며, 18:15 전진검증 기본 활성 구성은 **트랙 S 단독(`krx_stock_s`)**이다(`krx_etf_e`·`dual_ab` 엔트리가 없는 트랙 S 단독 스냅샷도 정상 상태다. 상세 운영 정책·`MN-4` 기업행위 결속·`M2`~`M4` 경계는 [AI Alpha 전진검증 운영 런북](operations/ai-alpha-forward-paper-runbook.md) 참조).
  - `targetWeights === null`은 **기존 비중 유지**, `{}`(빈 객체)는 **전량 현금**을 뜻한다. 손상된 맵을 `{}`로 변환하지 않는다.
- `ledgerRef` *(선택, `object | null`)*: 해시체인 원장 봉인 참조(`runId`, `signalDate`, `targetExecDate`, `stepIndex`, `intentSealSha256`, `inputBarsSnapshotSha256`).

---

## 3. 필수 안전 규칙 및 오류·미생성 대응

1. **라이브 SQLite 직접 열기 금지 (`SIGBUS`)**: `gon-stock03-analyst`는 호스트의 `research.sqlite`·`workspace.sqlite`·WAL 파일을 직접 열거나 복사하지 말고 반드시 `http://127.0.0.1:4304` HTTP `GET`만 호출한다.
2. **Holdout 봉인 및 승격 차단 오해 방지**:
   - `holdoutSealed: true` 상태를 항상 명시하며 `--evaluate-holdout` 실행을 유도하거나 트리거하지 않는다.
   - `shadowOnly: true` 또는 `gate1Passed: false`는 **승격·실투입 차단** 상태다.
   - `verified === true`라도 `gate1Passed`가 `null`/`undefined`이면 `PASS`나 `FAIL`로 단정하지 않고 **`미확인`**으로 보고한다.
3. **`GON_AI_ALPHA_DIR` 미설정·오류 응답 처리**:
   - 서버는 `GON_AI_ALPHA_DIR` 미설정 시 기본 경로(`~/.local/share/gon-stock03/ai-alpha`)를 참조한다. 디렉터리나 JSON 파일이 아직 없으면 **HTTP 200**과 함께 `available: false`(및 `reason` / `artifacts: []`)를 반환한다.
   - 환경변수가 빈 문자열이거나 `..` 경로 탐색, 심볼릭 링크, SQLite DB 경로 세그먼트를 포함하면 **HTTP 400**(`UNSAFE_AI_ALPHA_PATH`)을 반환한다.
   - 잘못된 하위 경로는 **HTTP 404**(`NOT_FOUND`), 서버 종료 중에는 **HTTP 503**(`SERVICE_CLOSING`)을 반환한다.
   - 호출 측은 `available: false`와 `400`/`404`/`503`/네트워크 오류를 브리핑 전체 실패로 전파하지 말고, 해당 섹션만 "데이터 미제공 / 일시 조회 불가"로 부분 표시한다.
4. **18:15 전진검증 타이머 미활성(`disabled`) 대응**:
   - `gon-stock03-alpha-forward-paper.timer`(평일 18:15 KST 본 실행, 19:30/21:00/익일 07:10 재시도)는 Opt-In이며 기본 비활성(`disabled`)이다.
   - 타이머가 비활성이면 `latest-scores`는 `available: false`(`latest-scores.json이 아직 생성되지 않았습니다.`), `alpha-forward-paper`는 `initialized: false`(또는 `settledTradingDays` 정체)가 정상 상태다. 이를 장애로 보고하지 않고 "18:15 전진검증 미활성 / 당일 스코어 미생성"으로 기재한다.
5. **민감 정보 비노출**: 로컬 절대 경로, 계좌번호, 토큰, 해시 원문 전체(필요 시 앞 12자 축약)를 브리핑 본문에 노출하지 않는다.

---

## 4. 장후 브리핑 체크리스트 (AI vs 인간 비교)

- [ ] **069500 B&H 대비 2× 비용 초과수익**: `head-to-head`에서 `costMultiplier === 2` 행의 `excessTotalReturnVs069500Pct`를 AI·인간 전략 간 나란히 비교한다.
- [ ] **5요일/위상 편차**: `phaseDispersion`의 `medianTotalReturnPct`, `stdTotalReturnPct`, `rangeTotalReturnPct`로 리밸런싱 요일 민감도를 확인한다.
- [ ] **현재 레짐 확률**: `latest-scores`의 `regimeLabels[i]`와 `regimeProbs[i]`를 인덱스 일치 상태로 표기한다(`null` 슬롯은 `미확인`).
- [ ] **Gate 1~3 상태**: Gate 1(아티팩트 `gate1Passed`), Gate 2(`holdoutSealed`), Gate 3(18:15 전진검증 타이머 활성·`initialized`) 상태를 구분해 명시한다.
- [ ] **전진검증 누적 일수**: `alpha-forward-paper`의 `progress.settledTradingDays / targetTradingDays` 및 `integrity.chainValid`를 기록한다.
