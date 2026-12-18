# 18:15 AI Alpha 무주문 전진검증 운영 런북 (`Track S` 단독 기본 구성 · `MN-4` 기업행위 결속 · `M2`~`M4` 경계)

관련 이슈: [#512](https://github.com/krdn/gon-stock03/issues/512) · 관련 설계: [사전 등록형 모의 전진 검증](../plans/2026-12-10-alpha-demo-forward-paper-test.md) · [독립 기업행위 원장](corporate-actions.md)

> **안전 불변식**: `gon-stock03-alpha-forward-paper.timer`(평일 `18:15 KST` 본 실행)는 소유자 별도 승인 전까지 **비활성(`disabled` / `inactive`)** 상태를 유지한다. 봉인 Holdout 292거래일(`2025-10-13` - `2026-12-17`)에 대한 `--evaluate-holdout` / `--allow-holdout-once` 실행 및 `.holdout*` 파일 생성·수정을 금지한다.

---

## 1. 트랙 S 단독(`krx_stock_s`) 기본 구성 정책 (`item:783`)

1. **트랙 E(`krx_etf_e`, ETF 98종) 공식 보류**: 소유자 결정(`item:783`, `2026-12-18`)에 따라 트랙 E는 승격 및 Holdout 대상에서 공식 보류한다.
2. **18:15 전진검증 기본 활성 트랙**:
   - 기본 활성 트랙 상수(`DEFAULT_FORWARD_AI_ALPHA_ACTIVE_TRACK_IDS` / `DEFAULT_AI_ALPHA_ACTIVE_FORWARD_TRACKS`)는 **트랙 S 단독(`['krx_stock_s']`)**으로 고정한다.
   - `deploy/systemd/gon-stock03-alpha-forward-paper.service` 역시 `Environment=FORWARD_AI_ALPHA_TRACKS=krx_stock_s`를 기본값으로 선언한다(`FORWARD_AI_ALPHA_TRACKS` 환경변수는 `--bootstrap` 기본 트랙 도출 전용이며, 이미 동결된 원장의 `--run`에서는 `CONFIG_FROZEN`의 `frozenConfig.aiAlphaTracks` 정본 계약을 그대로 따른다).
   - `scripts/run-alpha-forward-paper-daily.ts --bootstrap`에서 `configInput.aiAlphaTracks`를 별도 지정하지 않고 `--ai-alpha-scores-file`(또는 `aiAlphaScoresSnapshot`)을 전달하면, 스냅샷에 `krx_etf_e`나 `dual_ab`가 없어도 `krx_stock_s` 단독으로 정상 동결·봉인된다. 반대로 스냅샷에 `krx_etf_e`가 포함되어 있어도 기본 구성에서는 동결 등록에서 제외된다.
   - 다중 트랙(`krx_stock_s,krx_etf_e,dual_ab`)은 오직 명시적 opt-in 플래그(`--ai-alpha-tracks`) 또는 프로그래밍 `configInput.aiAlphaTracks` 지정 시에만 활성화된다.

---

## 2. `MN-4` 기업행위 결속 정책 및 `CORP_ACTION_PENDING` 대응 런북

### 2.1 기준 8/10종과 AI 그림자 원장의 단일 체인 결속 이유

18:15 전진검증 원장(`alpha-ab-v1-chain.jsonl`)은 거래일마다 단일 `SETTLEMENT_SEALED` 레코드 안에 기준 8/10종 정산 결과와 등록된 AI 그림자 원장(`aiAlphaSettlements`) 정산 결과를 원자적으로 함께 봉인한다.

따라서 다음 종목 중 어느 하나라도 **미검증 기업행위**(액면분할·병합·무상증자·감자·가격제한폭 외 급변·`raw`/`adjusted` 비율 괴리)가 감지되면, 허위 `-80%` 평가손실이나 오염된 목표 비중 봉인을 막기 위해 **당일 배치 전체(기준 8/10종 정산 포함)를 `CORP_ACTION_PENDING`(`exitCode: 1`)으로 Fail-Closed 보류**한다:

1. 기준 8/10종 활성 보유·미수배당·전량청산 대기·이연매도 종목 및 벤치마크(`069500`, `360750`).
2. `aiAlphaPortfolios5bp` 및 `aiAlphaPortfolios10bp` 내 활성 보유 종목(`qty > 0`). 트랙 E 보류·미등록 전환 이후에도 과거 이월·테스트 포지션이 상태에 남아 있다면 빠짐없이 수집(`M1`: `collectExtraHeldSpecsFromState`) 및 차단(`collectBlockingCodesForDay`) 대상에 포함된다.
3. 전일 봉인되어 당일 시가에 체결 예정인 미정산 AI 인텐트 목표 종목(`targetWeights > 0`).
4. 당일 장후 새로 봉인하려는 유효 AI 스냅샷/인텐트의 목표 종목(`targetWeights > 0`). (단, 당일 AI 스냅샷이 미제공·스키마 오류·`asOfDate !== evalDate` 등으로 사전 격리된 경우에는 해당 스냅샷을 `targetWeights: null`로 폐기하므로 기준 8/10종 및 기존 보유분 수집·정산은 중단되지 않는다.)

### 2.2 `settleAllAiAlphaTracksForDay` 실행 순서와 미완결 사전 레코드 멱등 복구

`shared/research/alpha-forward-paper-engine.ts`의 일일 정산(`stepForwardPaperDay`)은 다음 순서로 기록한다:

1. **사전 차단 검사**: `collectBlockingCodesForDay`에서 미검증 기업행위가 탐지되면 체인 기록 전 즉시 `CORP_ACTION_PENDING`을 반환한다(`chain.jsonl` 변이 0바이트).
2. **Phase 1 사전 레코드 기록**: 사전 차단을 통과하면 `alpha-ab-v1-bar-snapshots.jsonl` 스냅샷과 Phase 1 사전 레코드(`MISSED_SEAL_HOLD`, `CORP_ACTION_APPLIED`, `DIVIDEND_ACCRUED`, `DIVIDEND_PAID`)를 `chain.jsonl`에 먼저 기록한다.
3. **AI 트랙 시가 정산(`settleAllAiAlphaTracksForDay`)**: Phase 1 기록 직후, `SETTLEMENT_SEALED` 기록 직전에 실행된다. 이때 흡수합병(`merger_terms`) 이벤트에서 존속법인(`survivingCode`)의 기준가·시세를 확인할 수 없으면 `settleAiAlphaTrackAtRawOpen`이 `ForwardPaperError('CORP_ACTION_PENDING')` 예외를 던져 `SETTLEMENT_SEALED` 기록 전에 중단한다.
4. **재실행 시 멱등 복구 규칙**: 위 3번 예외 또는 프로세스 비정상 종료로 `SETTLEMENT_SEALED` 이전에 멈추면 체인 꼬리에 미완결 사전 레코드(`uncommittedPreSettlementRecords`)가 남는다.
   - **절대 `chain.jsonl`의 완결된 줄을 수동 삭제·편집하지 않는다.**
   - 누락된 존속법인 기준가(`survivingBasePriceWon`) 또는 `verified` 기업행위 이벤트를 보완한 뒤 동일 평가일로 배치를 재실행하면, 엔진이 기존 고아 사전 레코드의 키와 정규화 payload 해시(`verifiedExistingOrphanKeys`)를 대조해 중복 기록 없이 `SETTLEMENT_SEALED`부터 안전하게 완결한다.

### 2.3 운영자 `CORP_ACTION_PENDING` 해소 절차

1. 배치 출력 JSON(또는 `journalctl --user -u gon-stock03-alpha-forward-paper.service`)에서 의심 종목 코드와 감지 사유를 확인한다.
2. [독립 기업행위 원장 가이드](corporate-actions.md) 2·3·5절 절차에 따라 DART·KRX KIND 원문 공시를 대조하고, 공시 원문 SHA-256을 포함한 `verified` 이벤트를 큐레이션하여 임포트한다(실제 기업행위가 아닌 순수 시장 가격 급변 오탐인 경우 정량 교차검증 요건을 갖춘 `hold_clearance` 보조 이벤트를 등록한다).
3. 마감(`익일 08:00 KST`) 이전에 보조 슬롯(`19:30`, `21:00`, `익일 07:10 KST`) 또는 수동 `--run`을 재실행해 `SETTLEMENT_SEALED` + `INTENT_SEALED` 완결을 확인한다.

---

## 3. 디스크 `latest-scores.json` 재해시 교차 검증 (`M2`)

1. **봉인 시점**: `runAlphaForwardPaperDailyBatch`는 `latest-scores.json`(`ledgerRef` 제외 정본)의 Canonical JSON SHA-256(`snapshotSha256`)을 `INTENT_SEALED` 레코드(`aiAlphaSnapshotSha256` 및 트랙별 `snapshotSha256`)에 봉인하고, 원자적 파일 쓰기 직후 디스크 파일을 재판독·재해시해 즉시 검증한다.
2. **운영 감사 CLI 교차 검증**:
   ```bash
   npx tsx scripts/alpha-forward-paper-cli.ts verify-chain \
     --ledger-dir ~/.local/share/gon-stock03/paper-forward \
     --ai-alpha-dir ~/.local/share/gon-stock03/ai-alpha \
     --json
   ```
   - 디스크 `latest-scores.json`의 스키마, `ledgerRef` 메타데이터, 재계산한 `recomputedSnapshotSha256`을 체인의 `INTENT_SEALED` 봉인 해시와 양방향 대조한다. 1바이트라도 사후 변조되면 `LATEST_SCORES_SNAPSHOT_SHA256_MISMATCH`(`valid: false`, `exit 1`)로 차단한다.
3. **읽기 전용 HTTP 조회 보호**: `GET /api/research/ai-alpha/latest-scores`(`readAiAlphaLatestScoresView`)는 전진검증 원장 경로가 연결되어 있고 `ledgerRef`가 존재하는 V1 스냅샷에 대해 동일 재해시 교차 검증을 수행하며, 해시 불일치 시 `available: false`로 응답을 차단한다.

---

## 4. 회계 모델 차이(`M3`) 및 Holdout 마커 범위 한계(`M4`)

### 4.1 AI 그림자 원장 vs 기준 8/10종 배당 회계 모델 차이 (`M3`)

| 구분 | 기준 8/10종 전진검증 원장 | AI Alpha 무주문 그림자 원장 (`aiAlphaPortfolios5bp/10bp`) |
| --- | --- | --- |
| 배당락일(`exDate`) | `DIVIDEND_ACCRUED` 기록 후 `receivableDividends`(미수배당금) 계상 | `settleAiAlphaTrackAtRawOpen`에서 세전 배당금(`Math.round(qty * dpsWon)`)을 즉시 `cashWon`에 가산 |
| 지급일(`payDate`) | `DIVIDEND_PAID` 기록 후 계좌별 세후 입금(일반 `15.4%`, 종합과세 임계 초과분 `38.5%`, 연금 `0%`) | 별도 지급일 이연·원천징수 차감 없음 |
| 비교 해석 원칙 | 세후·현금흐름 실전 정합 기준선 | 배당락 당일 허위 평가손실 방지를 위한 무주문 Shadow 단순화 모델(배당 수익률 비중이 큰 구간 비교 시 세전·현금화 시점 차이 감안) |

### 4.2 Holdout 1회성 마커(`aiAlphaDir` 단위)의 물리적 범위 한계 (`M4`)

- `scripts/run-ai-alpha-arena.ts`의 `acquireHoldoutOnceMarker`는 정규화된 `aiAlphaDir/.holdout-evaluated.lock`(`O_CREAT | O_EXCL | O_NOFOLLOW`, `0600`, 파일 + 부모 디렉터리 `fsync`) 및 별도 출력 디렉터리(`dirname(outPath)`) 교차 검사로 동일 디렉터리 재평가를 영구 차단한다.
- **범위 한계**: 외부 중앙 서버나 호스트 전역 고정 상태에 의존하지 않는 격리 파일시스템 설계 특성상, 운영자가 숨김 파일(`.holdout-evaluated.lock`)을 제외하고 아티팩트·스코어 파일만 새로운 `--ai-alpha-dir` 디렉터리로 수동 복제하면 파일시스템 마커만으로는 이전 평가 이력을 탐지할 수 없다.
- **운영 규율**:
  1. 소유자 최종 승인 전까지 `--allow-holdout-once` / `--evaluate-holdout`을 절대 실행하지 않는다.
  2. 향후 승인 후 단 1회 Holdout 평가를 수행할 때는 반드시 정본 단일 경로(`~/.local/share/gon-stock03/ai-alpha`)에서만 실행하며, 평가 전·후 아티팩트 디렉터리의 사본 생성을 통한 우회 실행을 엄격히 금지한다.
