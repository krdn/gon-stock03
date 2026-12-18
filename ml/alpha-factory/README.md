# `alpha-factory` — `gon-stock03` 오프라인 AI 알파 팩토리 (Phase 1A)

Node 24 프로덕션(`server/`, `shared/`, `src/`)과 **100% 물리 격리**된 Python 3.12 (`uv`) 오프라인 연구·피처 파이프라인 패키지입니다.

## 안전 불변식

1. **운영 DB 절대 비접촉**: `workspace.sqlite`, `research.sqlite`, `kis-ipc.sqlite`, `account-leases.sqlite`(및 `-wal`/`-shm`/`-journal`, 대소문자 무시, 심볼릭 링크 `resolve()` 포함) 오픈 시 즉시 `PermissionError`를 발생시킵니다.
2. **읽기 전용 웨어하우스**: `alpha-warehouse.sqlite`를 반드시 `file:<uri>?mode=ro` + `PRAGMA query_only = ON;`으로만 엽니다.
3. **엄격한 Point-in-Time (PIT)**:
   - `pit_fundamentals`: `filing_date < as_of_date` (`>=` 배제)
   - `pit_macro_daily`: `available_date <= as_of_date` (동일 `available_date` 중복 시 최신 관측일 `date` 선택)
   - `pit_etf_graph`: `as_of_date <= T` 최신 스냅샷만 사용(소급 금지)
   - `pit_microstructure_daily`: `tick_count > 0` 및 `date <= T`
   - `pit_universe_membership.is_delisted`: 현재 시점 정적 플래그이므로 피처 로더 SQL 및 파이프라인 입력/출력에서 물리 차단(진단 전용 `load_universe_diagnostics()`로만 분리 조회).
4. **타깃 완전 분리**: 미래 가격(`t+1..t+H`)을 사용하는 순위/메타 타깃은 `alpha_factory.labels.targets`에만 격리되어 있으며 피처 파이프라인에서 참조하지 않습니다.
5. **CPU 전용 경량 환경**: PyTorch/CUDA 없이 `polars`, `numpy`, `scipy`, `scikit-learn`, `lightgbm`, `catboost`, `optuna`만 사용합니다.

## 설치 및 검증

```bash
# 격리 가상환경 동기화 (.venv는 .gitignore 처리됨)
uv sync --project ml/alpha-factory

# 전체 테스트 (Look-Ahead 비트 단위 0.0 오차 파괴 테스트 포함)
uv run --project ml/alpha-factory pytest -v
```

## 기본 사용법

```python
from alpha_factory.data import PitWarehouseReader
from alpha_factory.features import build_features, get_feature_names
from alpha_factory.labels import build_targets

with PitWarehouseReader() as reader:
    dataset = reader.load_all()

features_s = build_features(dataset, track="krx_stock_s", normalize="rank")
targets_s = build_targets(dataset.bars, dataset.membership, track="krx_stock_s")
print(len(get_feature_names()), features_s.shape, targets_s.shape)
```

환경변수 `GON_ALPHA_WAREHOUSE_DB_PATH`로 웨어하우스 SQLite 경로를 오버라이드할 수 있습니다. (기본값: `~/.local/share/gon-stock03/data/alpha-warehouse.sqlite`)

## 구조

- `src/alpha_factory/data.py`: 읽기 전용 PIT 웨어하우스 로더 및 안전 가드
- `src/alpha_factory/features/`: 6축 피처 파이프라인 (`ai-alpha-features-v1`)
  - `price_vol.py` (축 1: 가격·비대칭 변동성·야간/장중 분리·유동성)
  - `flows.py` (축 2: KRX 수급·포지셔닝)
  - `fundamentals.py` (축 3: PIT 펀더멘털·교호작용)
  - `graph_lag.py` (축 4: 섹터·ETF 그래프 전파 및 미국장 베타)
  - `micro.py` (축 5: 장중 미시구조)
  - `macro.py` (축 6: 거시·레짐 컨텍스트)
  - `pipeline.py` (통합 오케스트레이터·횡단면 정규화·결정론적 정렬)
- `src/alpha_factory/labels/targets.py`: 변동성 조정 순위 타깃(`y_rank_{H}d`) 및 Triple-Barrier 메타 타깃(`y_meta_{H}d`, `y_meta_ret_{H}d`)
- `src/alpha_factory/models/`: 4종 이종 AI 코어
  - `ensemble.py`: LightGBM + CatBoost + Ridge/Huber 선형 앵커 및 `CompactDecisionTree` 추출
  - `symbolic_miner.py`: 33종 엄격 인과 연산자 기반 GP 심볼릭 알파 탐색기
  - `meta_sizer.py`: 3-상태 대각 GMM 레짐 추정기 + 로지스틱 메타 라벨러 + 5일 오버래핑 트랜치 시뮬레이터
- `src/alpha_factory/validation/`: Expanding Purged WFO · CPCV · 봉인 Holdout · Rank IC/ICIR · 5요일 편차 · 관측 DSR · 5대 Kill Criteria
- `src/alpha_factory/export/`: `AiAlphaModelArtifactV1` SHA-256 봉인 직렬화 · 순수 Python 참조 추론기(`_pure_infer.py`) · 골든 벡터 1,000건 생성기
- `src/alpha_factory/cli.py`: 학습·검증·export CLI (`uv run --project ml/alpha-factory python -m alpha_factory.cli train ...`)
