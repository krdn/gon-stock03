# gon-stock03 AI Alpha Factory 무인 RSI 자가진화 지침서 (`rsi-program/1`)

```json
{
  "schemaVersion": "rsi-program/1",
  "project": "krdn/gon-stock03",
  "objective": "원격 없는 로컬 독립 클론의 bwrap 격리 환경에서 WFO/CPCV 내부 구간(<= 2025-10-12)만 사용해 신규 심볼릭 수식 알파 후보·피처 축 조합·메타 라벨러 임계치·No-Trade Buffer 폭을 주간 1회·1회 1가설로 탐색하고, eval-pins.json SHA-256 핀 검증과 requireDeterministicGain 및 5대 Kill Criteria를 통과한 개선안만 Keep한다.",
  "scope": {
    "allowedPatterns": [
      "^rsi/ai-alpha-candidate\\.json$"
    ],
    "extraForbiddenPatterns": [
      "^server/",
      "^server/autopilot/",
      "^server/kis\\.ts$",
      "^src/",
      "^shared/",
      "^shared/quant/ai-alpha/inference\\.ts$",
      "^tests/",
      "^scripts/",
      "^rsi/eval/",
      "^rsi/seeds/",
      "^rsi/program\\.md$",
      "^rsi/candidate\\.json$",
      "^docs/",
      "^ml/alpha-factory/",
      "^package(?:-lock)?\\.json$"
    ]
  },
  "budget": {
    "maxIterations": 8,
    "maxWallTimeMs": 1800000,
    "maxConsecutiveReverts": 3,
    "maxConsecutiveErrors": 2,
    "minImprovement": 0.25,
    "holdoutTolerance": 0,
    "cumulativeHoldoutTolerance": 0
  },
  "mutation": {
    "adapter": "patch-json",
    "argv": [
      "node",
      "--no-warnings",
      "{EVAL_DIR}/rsi/eval/ai-alpha-propose.mjs"
    ],
    "timeoutMs": 60000,
    "network": "none",
    "passEnv": []
  },
  "evaluation": {
    "train": {
      "subject": {
        "argv": [
          "node",
          "--no-warnings",
          "{EVAL_DIR}/rsi/eval/ai-alpha-subject.mjs"
        ]
      },
      "scorer": {
        "argv": [
          "node",
          "--no-warnings",
          "{EVAL_DIR}/rsi/eval/ai-scorer.mjs",
          "--capture",
          "{CAPTURE_FILE}",
          "--pins",
          "{EVAL_DIR}/rsi/eval/eval-pins.json",
          "--split",
          "train",
          "--min-gain",
          "0.25"
        ]
      },
      "timeoutMs": 120000
    },
    "holdout": null,
    "metricIds": [
      "dsrQuality",
      "sharpeQuality",
      "tailRiskQuality",
      "stressRobustQuality",
      "turnoverQuality",
      "predictabilityQuality"
    ],
    "requireDeterministicGain": true,
    "noiseRuns": 1
  },
  "frozen": {
    "repoPaths": [
      "package.json",
      "rsi/eval/ai-alpha-propose.mjs",
      "rsi/eval/ai-alpha-subject.mjs",
      "rsi/eval/ai-scorer.mjs",
      "rsi/eval/eval-pins.json"
    ]
  },
  "antiBloat": {
    "maxNetAddedLines": 120,
    "maxNetAddedBytes": 16384
  }
}
```

## 1. 실행 환경 및 격리 경계

- **격리 실행기**: `orca-optimizer`의 `bwrap` 커널 격리 런너(`~/.local/opt/gon-orca-bots/rsi-runner.mjs`, 읽기 전용 참조).
- **독립 로컬 클론**: 원격(remote)이 없는 개인 로컬 독립 클론 `~/.local/state/gon-stock03-private-rsi/`에서만 주간 1회 실행한다.
- **네트워크 및 환경변수**: `network: "none"`, `passEnv: []`, `bwrap --clearenv`로 외부 비밀 키·네트워크·라이브 DB(`~/.local/share/gon-stock03/data/{workspace,research}.sqlite`) 접근을 전면 차단한다.
- **참고 (제안기·Subject 상태)**: `mutation.argv`의 `ai-alpha-propose.mjs`와 `evaluation.train.subject.argv`의 `ai-alpha-subject.mjs`는 후속 슬라이스에서 동결·등록할 AI Alpha 전용 자리표시자이며, 현재 PR-3B에서는 오프라인 리포트 결정론 채점기(`rsi/eval/ai-scorer.mjs`)와 `rsi-program/1` 2단계 분리 계약을 먼저 고정한다.

## 2. 탐색 허용 대상 (1회 1가설 원칙)

오직 단일 후보 설정 파일(`rsi/ai-alpha-candidate.json`) 내부에서 다음 4개 축 중 **1회 반복당 1가지 가설**만 변경한다.

1. **신규 심볼릭 수식 알파 후보**: PIT 무누수(`dev_val_oos`) AST 연산자 조합·윈도우 길이·상관 중복 필터 임계치.
2. **피처 축 조합**: 가격/변동성·수급·재무·거시·미시·그래프 래그 피처 서브셋 활성/비활성 및 가중치 범위.
3. **메타 라벨러 임계치**: 3-상태 GMM 레짐 기반 로지스틱 메타 라벨러 진입/축소 확률 컷오프.
4. **No-Trade Buffer 폭**: 리밸런싱 회전율·비용 2x 내성을 제어하는 `no_trade_buffer_bps` 조정.

## 3. 수정 금지 (Immutable) 경계

아래 파일·경로·정책은 RSI 루프가 **절대 수정·우회·재정의할 수 없다**.

- `rsi/eval/eval-pins.json` (동결 신뢰 설정 및 `fileSha256` 해시 핀)
- `rsi/eval/*` (`ai-scorer.mjs`, `scorer.mjs`, `subject.mjs`, `propose.mjs`)
- `shared/quant/ai-alpha/inference.ts` (런타임 추론기 계약 및 골든 벡터 정합성)
- `server/autopilot/*` (자율 실행·주문 제어 엔진)
- `server/kis.ts` (한국투자증권 API 어댑터)
- Holdout 봉인 날짜(`2025-10-13~`, 292거래일) 및 `holdoutSealed`·`--evaluate-holdout` 마커 로직
- **공식 보류 트랙(`krx_etf_e`, 소유자 `item:783`, `2026-12-18`)**: `krx_etf_e`(ETF 98종)는 유동성 구조 미달로 승격·Keep·Holdout 대상에서 공식 제외되며, `rsi/eval/ai-scorer.mjs`가 `TRACK_SUSPENDED(krx_etf_e)` Hard Gate 실패로 차단한다.
- 승격 게이트 상한: 무인 탐색 결과의 최대 승격 단계는 **`paper_probation`**이며, 실거래(Plane L) 전환은 영구 잠금이다.

## 4. Keep / Discard 결정 기준

`rsi/eval/ai-scorer.mjs`는 다음 4가지 조건을 **모두** 충족할 때만 `keep: true` (`decision: "KEEP"`)를 반환하며, 하나라도 실패하면 `DISCARD` 또는 Fail-Closed `REJECT` 처리한다.

1. **`eval-pins.json` SHA-256 핀 검증 통과**: `fileSha256['rsi/eval/ai-scorer.mjs']` 및 등록된 모든 파일 해시가 실파일과 100% 일치.
2. **`requireDeterministicGain` 충족**: 기준선(`--baseline`) 대비 결정론 점수가 `score - baselineScore >= minGain`(기본 `0.25`)이고 `NaN`/`Infinity`/결측이 0건.
3. **정량 가드 및 5대 Kill Criteria 미위반**:
   - `dsrObserved >= 0.95`
   - `oosSharpe > 0`
   - `|oosMdd| <= 0.35`
   - 비용 2x 순수익(`stress2xNetReturnPct`) `> 0`
   - 연환산 회전율(`oosAnnualTurnover`) `<= 12`
   - `killCriteria.overallGate1 === "PASS"` (`gate2And3_forwardAndHoldout.status`는 `PENDING` 유지)
4. **Gate 1 기준선 대비 개선**: 기존 Gate 1 통과 기준선보다 엄격히 개선된 후보만 Keep한다.

## 5. Holdout 및 타이머 Hard Gate

- **Holdout 절대 봉인**:
  - RSI 루프는 WFO/CPCV 내부 개발 구간(`<= 2025-10-12`)만 탐색한다.
  - `evaluation.holdout`은 `null`로 비활성화하며, `--evaluate-holdout`, `--allow-holdout-once`, `--holdout-dir`, `--split holdout`, `RSI_SPLIT=holdout` 전달을 `ai-scorer.mjs`가 구조적으로 차단한다.
  - `0400` 권한의 외부 봉인 Holdout 경로는 읽기·바인드 마운트를 전면 금지한다.
- **자동 병합·배포 금지**: Keep된 후보는 독립 로컬 클론의 `rsi/*` 브랜치에만 보존하며, 자동 `main` 병합·원격 푸시·`192.168.0.5` 운영 배포를 절대 수행하지 않는다.
- **타이머·크론 자동 활성화 금지**: 이 문서는 주간 1회 실행을 위한 **참고 예시**만 제공한다. `systemctl --user enable --now`, `crontab`, Orca 자동화를 에이전트가 직접 등록·활성화하지 않는다.

## 6. 오프라인 드라이런 채점 예시 (참고용)

```bash
# 독립 로컬 클론에서 기존 학습/Arena 리포트를 0-토큰 결정론 채점(Holdout 미접근)
node --no-warnings rsi/eval/ai-scorer.mjs \
  --report /path/to/dev-candidate.report.json \
  --baseline /path/to/dev-baseline.report.json \
  --pins rsi/eval/eval-pins.json \
  --split train \
  --min-gain 0.25 \
  --dry-run
```

## 7. 주간 1회 실행 스케줄 예시 (직접 등록 금지 · 사용자 검토 후 수동 적용)

```ini
# 예시: ~/.config/systemd/user/gon-stock03-ai-alpha-rsi.timer (미등록)
[Unit]
Description=gon-stock03 AI Alpha RSI 주간 1회 탐색 (독립 로컬 클론)

[Timer]
OnCalendar=Sun *-*-* 03:00:00 Asia/Seoul
Persistent=false

[Install]
WantedBy=timers.target
```
