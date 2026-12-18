# gon-stock03 전략 스튜디오 무인 RSI 등반 계약 (`rsi-program/1`)

```json
{
  "schemaVersion": "rsi-program/1",
  "project": "krdn/gon-stock03",
  "objective": "Plane R 무제한 기준선(unconstrained: true)에서 출발해 B군 KRX 시장 물리 및 C군 Hard Gate를 불변으로 유지하면서 적응형 리스크 가드레일·포지션 사이징·전략 패밀리를 1회 1가설로 진화시켜 6대 MetricVector6(WFO·DSR·비용x2 스트레스)과 외부 봉인 Holdout 일반화 성능을 개선한다.",
  "scope": {
    "allowedPatterns": [
      "^rsi/candidate\\.json$"
    ],
    "extraForbiddenPatterns": [
      "^server/",
      "^src/",
      "^shared/",
      "^tests/",
      "^scripts/",
      "^rsi/eval/",
      "^rsi/seeds/",
      "^docs/",
      "^package(?:-lock)?\\.json$"
    ]
  },
  "budget": {
    "maxIterations": 12,
    "maxWallTimeMs": 900000,
    "maxConsecutiveReverts": 4,
    "maxConsecutiveErrors": 2,
    "maxHoldoutQueries": 8,
    "minImprovement": 0.25,
    "holdoutTolerance": 0,
    "cumulativeHoldoutTolerance": 0
  },
  "mutation": {
    "adapter": "patch-json",
    "argv": [
      "node",
      "--no-warnings",
      "{EVAL_DIR}/rsi/eval/propose.mjs"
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
          "{EVAL_DIR}/rsi/eval/subject.mjs"
        ]
      },
      "scorer": {
        "argv": [
          "node",
          "--no-warnings",
          "{EVAL_DIR}/rsi/eval/scorer.mjs",
          "{CAPTURE_FILE}"
        ]
      },
      "timeoutMs": 120000
    },
    "holdout": {
      "subject": {
        "argv": [
          "node",
          "--no-warnings",
          "{EVAL_DIR}/rsi/eval/subject.mjs"
        ]
      },
      "scorer": {
        "argv": [
          "node",
          "--no-warnings",
          "{EVAL_DIR}/rsi/eval/scorer.mjs",
          "{CAPTURE_FILE}",
          "{HOLDOUT_DIR}"
        ]
      },
      "timeoutMs": 120000
    },
    "metricIds": [
      "dsrQuality",
      "netEdgeQuality",
      "tailRiskQuality",
      "stressRobustQuality",
      "stabilityQuality",
      "activityParsimonyQuality"
    ],
    "requireDeterministicGain": true,
    "noiseRuns": 1
  },
  "frozen": {
    "repoPaths": [
      "package.json",
      "rsi/eval/ai-scorer.mjs",
      "rsi/eval/eval-pins.json",
      "rsi/eval/propose.mjs",
      "rsi/eval/scorer.mjs",
      "rsi/eval/subject.mjs",
      "rsi/seeds/seed-donchian.json",
      "rsi/seeds/seed-ensemble.json",
      "rsi/seeds/seed-ibs.json",
      "rsi/seeds/seed-rsi2.json",
      "rsi/seeds/seed-ts-momentum.json",
      "rsi/seeds/seed-unconstrained-baseline.json",
      "rsi/seeds/seed-zscore.json",
      "shared/quant/benchmark-data.ts",
      "shared/quant/bootstrap.ts",
      "shared/quant/corporate-actions.ts",
      "shared/quant/friction.ts",
      "shared/quant/genome.ts",
      "shared/quant/guardrail-induction.ts",
      "shared/quant/index.ts",
      "shared/quant/indicators.ts",
      "shared/quant/krx-holidays-data.ts",
      "shared/quant/metrics.ts",
      "shared/quant/signals.ts",
      "shared/quant/simulator.ts",
      "shared/quant/splits.ts",
      "shared/quant/types.ts"
    ]
  },
  "antiBloat": {
    "maxNetAddedLines": 120,
    "maxNetAddedBytes": 16384
  }
}
```

## 변이 지시문 (Plane R · 무인 1회 1가설 원칙)

- 오직 `rsi/candidate.json` 단일 파일만 유효한 `StrategyGenomeV1` JSON으로 수정한다.
- 모든 후보는 `validateStrategyGenome`을 통과해야 하며, 내용 주소 해시 `id === computeGenomeId(...)`를 정확히 갱신해야 한다.
- B군 시장 물리(2023 KRX 호가단위·주식 0.20%/ETF 0% 매도세·수수료·스프레드+제곱근 충격·±30% 상하한가·ADV 20% 참여율)와 C군 Hard Gate는 동결 채점기에서 불변 강제되므로 우회 필드를 추가하지 않는다.
- 1회 반복에는 반드시 1가지 명확한 가설만 적용한다:
  1. 무제한(`risk.unconstrained: true`) 상태에서 적응형 리스크 가드레일(`vol_target`, `stop_atr`, `trailing_chandelier`, `regime_block`, `drawdown_throttle`, `max_weight`, `loss_streak_cooldown`, `liquidity_cap`, `gap_block`, `provenance.origin: 'induced'`) 발견 및 정교화.
  2. 포지션 사이징 진화(`all_in` → `vol_target` · `atr_risk` · `fixed_fraction`).
  3. 동결 시드 카탈로그(`rsi/seeds/*.json`) 기반 전략 패밀리 탐색 및 신호 파라미터 미세 조정.
- `lowestComponents`의 최약점 지표를 우선 공략하고, 비식별 `history`에 기록된 중복 가설은 재시도하지 않는다.
- 본 공개 저장소에서 합성 벤치마크(`synthetic_regime_benchmark`)로 도출된 후보는 `PromotionGuard`에서 영구 승격 불가(`SYNTHETIC_NOT_PROMOTABLE`)이며, 실전 관측 데이터 등반은 원격이 없는 독립 로컬 clone에서 수행한다.
