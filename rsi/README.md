# gon-stock03 무인 RSI 전략 진화 하네스 운영 가이드 (`rsi/README.md`)

이 디렉터리는 `krdn/gon-stock03`의 무의존성 퀀트 코어(`shared/quant/*`) 위에서 `gon-orca-bots`의 커널 샌드박스(`bwrap`) 기반 무인 RSI 등반(`rsi-runner.mjs`)을 실행하기 위한 **공개 하네스·계약·합성 시드 카탈로그**를 담고 있습니다.

---

## 1. PUBLIC 저장소 보안 및 격리 규정 (절대 준수)

`krdn/gon-stock03`는 **공개(PUBLIC)** GitHub 저장소입니다. 다음 보안 경계는 어떤 경우에도 위반할 수 없습니다.

1. **공개 원격 PR·CI 허용 범위**:
   - 공개 가능한 합성 벤치마크 시드(`rsi/seeds/*.json`), 초기 합성 후보(`rsi/candidate.json`), 동결 평가·제안 하네스(`rsi/eval/*.mjs`, `rsi/eval/eval-pins.json`), `rsi/program.md`, 계약 테스트(`tests/rsi-harness.test.ts`), 문서만 커밋합니다.
2. **커밋 절대 금지 목록**:
   - KIS 원천 시세 데이터(`workspace.sqlite`, `observed-benchmark.json` 등)
   - 외부 봉인 Holdout 원본(`holdout-benchmark.json`, `manifest.json`)
   - 로컬 연구 원장(`.local/research.sqlite`, `.local/*`)
   - 개인 실전·모의 챔피언 게놈, API 키·토큰·계좌 정보
3. **`rsi/*` 브랜치 원격 푸시 금지**:
   - 무인 RSI 등반은 `rsi/<주제>` 브랜치에서 다수의 Keep-or-Revert 실험 커밋을 생성합니다.
   - `rsi/*` 브랜치는 **절대 `origin`(공개 GitHub)으로 `git push`하지 마세요.**
   - 공개 저장소에는 검증이 끝난 하네스·코드 변경만 별도 기능 브랜치(`feat/*`, `fix/*`)로 정리해 Stacked Draft PR을 제출합니다.
4. **합성 벤치마크 승격 영구 차단**:
   - 공개 합성 벤치마크(`synthetic_regime_benchmark`)에서 도출된 전략은 `shared/quant/splits.ts`의 `evaluatePromotionGuard`에서 항상 `SYNTHETIC_NOT_PROMOTABLE`로 영구 거부됩니다.

---

## 2. 개인 실전 데이터·챔피언 등반 표준 절차 (원격 없는 독립 로컬 Clone)

소유자의 실제 KIS 관측 일봉(`workspace.sqlite`)이나 개인 챔피언 후보를 대상으로 무인 RSI 등반을 수행할 때는, 실수로 공개 원격에 푸시되거나 Git 객체 저장소를 통해 시크릿/개인 전략이 유출되는 경로를 물리적으로 차단해야 합니다.

```bash
# 1) alternates 없이 완전히 분리된 독립 로컬 clone 생성 (--no-hardlinks)
git clone --no-hardlinks \
  "$HOME/orca/projects/gon-stock03" \
  "$HOME/.local/state/gon-stock03-private-rsi/repo"

cd "$HOME/.local/state/gon-stock03-private-rsi/repo"

# 2) 공개 원격(origin) 즉시 제거 및 alternates 부재 확인
git remote remove origin
git remote -v          # 출력 0줄 확인
ls -la .git/objects/info/alternates 2>/dev/null || echo "alternates 없음 확인"

# 3) 독립 로컬 clone 아래에 rsi/<주제> linked child worktree 생성
git worktree add \
  -b rsi/private-champion-climb \
  "$HOME/.local/state/gon-stock03-private-rsi/wt-climb" \
  HEAD
```

- 모든 개인 실전 RSI 등반과 챔피언 기록은 반드시 위 **원격 0개 독립 로컬 clone** 아래의 linked child worktree(`rsi/*`)에서만 수행합니다.
- **공개 하네스 vs 개인 독립 로컬 Clone 데이터·신뢰 핀(`rsi/eval/eval-pins.json`) 분리 원칙**:
  - `gon-orca-bots` `rsi-runner.mjs`는 `scorer.mjs`를 `bwrap --clearenv`로 실행하므로 외부 환경변수 대신 동결 스냅샷(`{EVAL_DIR}/rsi/eval/eval-pins.json`, `frozen.repoPaths` 24건 포함)을 직접 읽습니다.
  - **공개 하네스(이 저장소·CI)**: `RSI_SPLIT=train`은 동결 `shared/quant/benchmark-data.ts`의 결정론 합성 벤치마크(`krx-synth-train-v1`, 10종목 × 1,000거래일)에 고정되고, `RSI_SPLIT=holdout`은 아래 3.1의 `holdout-benchmark.json`을 동결 `eval-pins.json`의 단일 쌍(`expectedHoldoutDatasetKind`, `expectedHoldoutFullInputSha256`) + `datasetSha` + `fullInputSha256` 순차 검증으로 고정합니다. 공개 기본값은 `cumulativeTrials: 72`, `expectedHoldoutDatasetKind: "synthetic_regime_benchmark"`, `expectedHoldoutFullInputSha256: "<합성 Holdout fullInputSha256>"`이며, 합성 결과는 `PromotionGuard`에서 `SYNTHETIC_NOT_PROMOTABLE`로 영구 승격 불가입니다.
  - **개인 독립 로컬 Clone(실전 관측 데이터 & 다회 재등반)**:
    1. 3.2에서 추출한 `observed-benchmark.json` 전체 시계열을 그대로 Holdout에 넣지 말고, **시간축 기준 `[Train / Holdout]`으로 사전 분리**한 뒤 미접촉 Holdout 구간만 별도 외부 봉인 디렉터리에 `holdout-benchmark.json` + `manifest.json`(`datasetSha`·`fullInputSha256` 필수)으로 배치합니다.
    2. 독립 로컬 clone의 신뢰 기준 커밋(`BASE_SHA`)에서 `rsi/eval/eval-pins.json`의 **`expectedHoldoutDatasetKind`**(`"observed_daily_adjusted"` 또는 `"observed_daily_raw"`)와 **`expectedHoldoutFullInputSha256`**(관측 Holdout의 64자리 소문자 `fullInputSha256`) 단일 쌍을 함께 기록·커밋해야만 관측 Holdout 채점이 통과합니다. `expectedHoldoutFullInputSha256`이 `null`·누락·형식 오류이면 즉시 **`HOLDOUT_PIN_REQUIRED`**, 기대 `datasetKind`와 다른 번들(예: 관측 런에 공개 합성 번들 제출, 또는 합성 런에 관측 번들 제출)은 즉시 **`HOLDOUT_KIND_MISMATCH`**, 입력 변조·재수출은 `HOLDOUT_DATASET_SHA_MISMATCH` / `HOLDOUT_FULL_INPUT_SHA_MISMATCH` / **`HOLDOUT_PIN_MISMATCH`**로 거부됩니다.
    3. `train`·`holdout` 양 split의 누적 DSR 시행 수(`nCumulative`)는 **오직 동결 `rsi/eval/eval-pins.json`의 `cumulativeTrials`와 양 split 공통 CLI 인자(`--cumulative-trials=<양의정수>`)로만** `max(72, pin.cumulativeTrials, cli)`로 동일 결정됩니다(외부 환경변수나 Holdout `manifest.json` 상향 오버라이드 금지). 다회 재등반 시 신뢰 커밋의 `eval-pins.json` `cumulativeTrials`를 상향 갱신(또는 `program.md` 양 split `scorer.argv`에 동일한 `--cumulative-trials` 명시)하며, Holdout `manifest.json`(또는 `manifest.meta`)에 누적 시행 수 필드가 포함된 경우 비정상 값이면 `INVALID_CUMULATIVE_TRIALS`, 동결 런 `nCumulative`와 불일치하면 즉시 **`HOLDOUT_TRIALS_MISMATCH`**로 거부됩니다(미기재 또는 정확히 일치 시에만 통과).

---

## 3. 외부 봉인 Holdout 및 관측 데이터 내보내기 (`scripts/research-export.ts`)

`scripts/research-export.ts`는 `--out-dir`이 Git 저장소·워크트리·bare Git 저장소·`.git` 관리 디렉터리 내부(아직 생성되지 않은 하위 경로·dangling symlink 및 순환 링크 경유 포함)이면 즉시 `FORBIDDEN_REPO_OUTPUT_DIR` 또는 `FORBIDDEN_SYMLINK_OUTPUT_DIR`로 차단하며, 출력 디렉터리를 `0700`, 생성 파일(`holdout-benchmark.json` 또는 `observed-benchmark.json` + `manifest.json`)을 `0400` 읽기 전용으로 원자적 교체 봉인합니다.

| 모드 | 출력 데이터 파일명 | `datasetKind` | 주요 용도 |
| --- | --- | --- | --- |
| `--mode synthetic-holdout` | `holdout-benchmark.json` | `synthetic_regime_benchmark` | 공개 하네스 `scorer.mjs`의 `{HOLDOUT_DIR}` 직접 입력 (`eval-pins.json` `expectedHoldoutDatasetKind` + `expectedHoldoutFullInputSha256` 단일 쌍 핀 검증) |
| `--mode observed-export` | `observed-benchmark.json` | `observed_daily_adjusted` / `observed_daily_raw` | 개인 독립 로컬 clone의 원천 관측 일봉 추출·표본 진단 (시간축 `[Train / Holdout]` 분할 전 원천 파일) |

### 3.1 공개 합성 Holdout 벤치마크 생성 (500거래일 + 미노출 4종목)

```bash
node --no-warnings scripts/research-export.ts \
  --mode synthetic-holdout \
  --out-dir "$HOME/.local/state/gon-orca-bots/sealed/gon-stock03-synth-holdout"
```

- 기존 봉인 파일을 의도적으로 재생성할 때만 `--force`를 추가합니다(기존 `0400` 권한을 해제하지 않고 임시 파일→POSIX `renameSync`로 원자적 교체).
- 생성 결과:
  - `holdout-benchmark.json` (`0400`): `datasetKind: "synthetic_regime_benchmark"`, 500거래일, 미노출 4종목(`900101`~`900104`) 포함 10종목.
  - `manifest.json` (`0400`): `schemaVersion: "research-sealed-manifest/1"`, 파일 SHA-256, `datasetSha`(OHLCV 전 봉 해시), `fullInputSha256`(전체 평가 입력 정규화 해시: `datasetKind`·`benchmarkCode`·`dates`·자산/봉 순서 및 메타 포함) 필수 포함.

### 3.2 로컬 `workspace.sqlite` 관측 일봉 읽기 전용 내보내기 및 표본 진단

```bash
node --no-warnings scripts/research-export.ts \
  --mode observed-export \
  --db /path/to/workspace.sqlite \
  --out-dir "$HOME/.local/state/gon-orca-bots/sealed/gon-stock03-observed" \
  --codes 005930,000660,069500
```

- `DatabaseSync(..., { readOnly: true })`로만 `daily_runs`와 `daily_bars`를 읽으므로 운영 원장에 쓰기 잠금이나 변경을 일으키지 않습니다.
- `quality.state !== 'passed'`이거나 부분 수집/미완료(`coverageComplete !== true`, `nextDate !== null` 또는 누락, `status` 누락/비객체, `status.complete !== true`, `status.error` 존재 등) 상태인 `daily_runs`는 유일 후보라도 절대 포함하지 않고 `rejectedRuns[]`로 격리하며, 통과 run이 0건이면 `NO_ELIGIBLE_OBSERVED_RUNS` 오류로 실패합니다.
- 정족수 기준 시계열 대비 중첩 일수가 기준(기본 80%) 미만인 단기 신규상장/부분 수집 종목은 `skippedShortCodes[]`로 분리해 주력 장기 종목의 공통 교집합 절단을 방지합니다. 필요 시 `--codes` 옵션(쉼표 구분 6자리 코드)으로 대상 유니버스를 명시적으로 필터링할 수 있습니다.
- 출력 파일명은 `holdout-benchmark.json`과 구분되는 **`observed-benchmark.json`**(`0400`)이며, `manifest.json`에 `datasetSha`와 `fullInputSha256`이 함께 기록됩니다. 출력 JSON의 `sampleSufficiency`에서 `PromotionGuard` 기준(`756`거래일, `train >= 630`, `holdout >= 126`) 대비 현재 일수와 부족분을 즉시 확인할 수 있습니다. 개인 독립 로컬 clone에서 관측 Holdout 채점에 사용할 때는 시간축 분할 후 Holdout 구간을 별도 디렉터리의 `holdout-benchmark.json` + `manifest.json`으로 봉인하고 신뢰 커밋의 `rsi/eval/eval-pins.json`에 `expectedHoldoutDatasetKind`(`observed_daily_adjusted` 또는 `observed_daily_raw`)와 64자리 소문자 SHA-256 `expectedHoldoutFullInputSha256` 단일 쌍을 커밋하세요.

---

## 4. `rsi-runner.mjs` 표준 실행 레시피 (`lock → dry-run → run → verify → digest`)

전제:
- `rsi/program.md` 및 `frozen.repoPaths` 24개 파일(`rsi/eval/eval-pins.json` 포함)이 신뢰 기준 커밋(`BASE_SHA`)에 커밋되어 있어야 합니다.
- 현재 작업 경로는 `rsi/<주제>` 브랜치의 linked child worktree여야 합니다.
- 외부 봉인 Holdout 디렉터리(`HOLDOUT_DIR`)가 Step 3.1로 준비되어 있어야 합니다.

```bash
export WORKTREE="/path/to/linked-child-worktree-on-rsi-branch"
export BASE_SHA="$(git -C "$WORKTREE" rev-parse HEAD)"
export HOLDOUT_DIR="$HOME/.local/state/gon-orca-bots/sealed/gon-stock03-synth-holdout"
export STATE_DIR="$HOME/.local/state/gon-orca-bots/rsi-stock03"
export RUNNER="$HOME/.local/opt/gon-orca-bots/rsi-runner.mjs"

# 1) Lock 사전 검증 (3면 해시 잠금 및 동결 스냅샷 생성 확인)
node "$RUNNER" lock \
  --worktree "$WORKTREE" \
  --program-ref "${BASE_SHA}:rsi/program.md" \
  --run-dir "${STATE_DIR}/lock-check-$(date +%Y%m%d%H%M%S)"

# 2) Dry-run (bwrap 샌드박스·격리 워크트리·계약 종합 사전 점검)
node "$RUNNER" run \
  --worktree "$WORKTREE" \
  --program-ref "${BASE_SHA}:rsi/program.md" \
  --state-dir "$STATE_DIR" \
  --holdout-dir "$HOLDOUT_DIR" \
  --dry-run

# 3) 본 무인 등반 실행 (bwrap 커널 격리 · subject/scorer 2단계 분리 · Keep-or-Revert)
RUN_JSON="$(node "$RUNNER" run \
  --worktree "$WORKTREE" \
  --program-ref "${BASE_SHA}:rsi/program.md" \
  --state-dir "$STATE_DIR" \
  --holdout-dir "$HOLDOUT_DIR" \
  --compact)"
echo "$RUN_JSON"
export RUN_DIR="$(node -e 'const r = JSON.parse(process.argv[1]); console.log(r.runDir || "");' "$RUN_JSON")"

# 4) 사후 무결성 검증 (program.lock.json · 스냅샷 해시 · ledger.jsonl 상태 전이 · 패치 해시)
node "$RUNNER" verify --run-dir "$RUN_DIR" --worktree "$WORKTREE"

# 5) 3줄 STE-KO 성적표 요약 출력
node "$RUNNER" digest --run-dir "$RUN_DIR" --label "gon-stock03 전략 RSI 등반"
```

---

## 5. 디렉터리 구조 요약

| 경로 | 역할 | 동결 여부 |
| --- | --- | :---: |
| `rsi/program.md` | `rsi-program/1` 계약 및 변이 지시문 | 신뢰 커밋 잠금 |
| `rsi/candidate.json` | 단일 가변 후보 게놈 (`seed-unconstrained-baseline` 출발) | **유일 가변 타깃** |
| `rsi/eval/eval-pins.json` | `bwrap --clearenv` 불변 신뢰 설정(`cumulativeTrials`, `expectedHoldoutDatasetKind`, `expectedHoldoutFullInputSha256` 단일 쌍) | 동결 (`0444`) |
| `rsi/eval/subject.mjs` | Stage 1 후보 정규화·검증(`{HOLDOUT_DIR}` 미참조) | 동결 (`0444`) |
| `rsi/eval/scorer.mjs` | Stage 2 무워크트리 격리 채점기(WFO · B군 마찰 · 비용×2 · 양 split 동일 DSR `N=max(72, pin, cli)` · `HOLDOUT_KIND_MISMATCH`/`HOLDOUT_TRIALS_MISMATCH`/`fullInputSha256` 핀 검증) | 동결 (`0444`) |
| `rsi/eval/propose.mjs` | `patch-json` 1회 1가설 제안기(가드레일·사이징·패밀리 3축) | 동결 (`0444`) |
| `rsi/seeds/*.json` | 공개 합성 시드 게놈 카탈로그 7종 | 동결 (`0444`) |
| `scripts/research-export.ts` | Git 외부 봉인 Holdout/관측 데이터 내보내기 CLI | 변경 금지 범위 |
