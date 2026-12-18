"""`AiAlphaModelArtifactV1` 직렬화·SHA-256 봉인·골든 벡터 1,000건(<1e-9)·날짜 가드 테스트."""

from __future__ import annotations

import ast
import copy
import datetime as dt
import json
from pathlib import Path

import numpy as np
import polars as pl
import pytest

from alpha_factory.export import (
    GOLDEN_MAX_ABS_ERROR,
    SCHEMA_VERSION,
    LookAheadViolationError,
    build_artifact_v1,
    generate_golden_vectors,
    reference_infer,
    verify_artifact_id,
)
from alpha_factory.export import _pure_infer
from alpha_factory.models import (
    EnsembleConfig,
    MetaLabelerConfig,
    PortfolioPolicyConfig,
    RegimeGmmConfig,
    fit_ensemble,
    fit_meta_sizer,
)


def _make_synthetic_panel(n_days: int = 80, n_codes: int = 20, seed: int = 7) -> tuple[pl.DataFrame, list[str]]:
    rng = np.random.default_rng(seed)
    n = n_days * n_codes
    start = dt.date(2024, 1, 2)
    dates = [start + dt.timedelta(days=i // n_codes) for i in range(n)]
    codes = [f"{i % n_codes:06d}" for i in range(n)]

    feat_names = [f"f_{j:02d}" for j in range(18)] + [
        "mc_sp500_chg_5d",
        "mc_vix_ratio_ma20",
        "mc_breadth_above_sma20",
        "mc_univ_vol_20d_mean",
    ]
    data: dict[str, object] = {"date": dates, "code": codes}
    for j, name in enumerate(feat_names):
        if name.startswith("mc_"):
            daily_vals = rng.normal(loc=0.1 * (j % 3), scale=0.5, size=n_days)
            col = np.repeat(daily_vals, n_codes)
        else:
            col = rng.normal(size=n)
        # 약 12% NaN 결측 주입 (GBDT NaN 분기·선형/GMM 중앙값 대치 검증)
        if j % 3 == 0:
            col = col.copy()
            col[rng.random(n) < 0.12] = np.nan
        data[name] = col

    # 약한 신호 포함 타깃
    f0 = np.nan_to_num(np.asarray(data["f_00"], dtype=np.float64), nan=0.0)
    f1 = np.nan_to_num(np.asarray(data["f_01"], dtype=np.float64), nan=0.0)
    y_rank = np.clip(0.5 + 0.15 * f0 - 0.10 * f1 + rng.normal(scale=0.15, size=n), 0.0, 1.0)
    y_meta = (y_rank > 0.5).astype(np.float64)
    data["y_rank_10d"] = y_rank
    data["y_meta_10d"] = y_meta
    return pl.DataFrame(data), feat_names


def test_pure_infer_has_zero_ml_imports() -> None:
    """`_pure_infer.py`는 외부 ML/수치 라이브러리를 일절 import하지 않는다."""
    src = Path(_pure_infer.__file__).read_text(encoding="utf-8")
    tree = ast.parse(src)
    forbidden = {"lightgbm", "catboost", "sklearn", "numpy", "polars", "scipy", "pandas", "optuna"}
    found: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                found.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom) and node.module:
            found.add(node.module.split(".")[0])
    assert not (found & forbidden), f"금지된 외부 import 발견: {sorted(found & forbidden)}"


@pytest.mark.parametrize("linear_type", ["ridge", "huber"])
def test_golden_vectors_1000_exact_match_and_roundtrip(linear_type: str) -> None:
    """1,000건 골든 벡터(NaN 포함)에서 라이브러리 vs 순수 참조 추론기 최대 오차 < 1e-9."""
    panel, feat_names = _make_synthetic_panel(n_days=80, n_codes=20, seed=11)
    x = panel.select(feat_names).to_numpy().astype(np.float64)
    y_rank = panel["y_rank_10d"].to_numpy().astype(np.float64)
    y_meta = panel["y_meta_10d"].to_numpy().astype(np.float64)

    cfg = EnsembleConfig(
        seed=42,
        n_jobs=2,
        lgb_max_depth=3,
        lgb_num_leaves=8,
        lgb_min_child_samples=100,
        lgb_colsample_bytree=0.6,
        lgb_reg_lambda=10.0,
        lgb_n_estimators=25,
        cb_depth=4,
        cb_l2_leaf_reg=10.0,
        cb_iterations=25,
        linear_model_type=linear_type,  # type: ignore[arg-type]
        linear_alpha=15.0,
    )
    ens = fit_ensemble(x, y_rank, feat_names, config=cfg, enforce_bounds=True)
    scores = ens.predict_components(x)["combined"]
    ms = fit_meta_sizer(
        panel,
        scores,
        y_meta,
        gmm_config=RegimeGmmConfig(seed=42, n_init=2),
        meta_config=MetaLabelerConfig(c_reg=0.5, seed=42),
    )

    artifact = build_artifact_v1(
        track="krx_stock_s",
        horizon_days=10,
        trained_through_date="2024-03-31",
        dataset_digest="a" * 64,
        ensemble=ens,
        meta_sizer=ms,
        portfolio_policy=PortfolioPolicyConfig.for_track("krx_stock_s"),
        oos_audit_summary={"wfoFolds": 3, "oosRankIc": 0.02},
    )

    assert artifact["schemaVersion"] == SCHEMA_VERSION
    assert verify_artifact_id(artifact)

    # 필수 최상위 계약 키 확인
    required_keys = {
        "schemaVersion",
        "artifactId",
        "track",
        "horizonDays",
        "trainedThroughDate",
        "datasetDigest",
        "featureSpecVersion",
        "featureNames",
        "symbolicAlphas",
        "linearModel",
        "gbdtTrees",
        "ensemblePolicy",
        "metaLabeler",
        "portfolioPolicy",
        "oosAuditSummary",
    }
    assert required_keys.issubset(artifact.keys())

    # JSON 라운드트립(allow_nan=False) 후에도 동일 해시·정밀도 유지
    raw_json = json.dumps(artifact, allow_nan=False)
    reloaded = json.loads(raw_json)
    assert verify_artifact_id(reloaded)

    # NaN 포함 1,000건 골든 벡터 생성 & < 1e-9 단언
    golden = generate_golden_vectors(
        reloaded,
        x,
        ensemble=ens,
        meta_sizer=ms,
        n_samples=1000,
        seed=99,
        inference_date="2024-04-01",
    )
    assert golden["nSamples"] == 1000
    assert golden["nanRowCount"] > 0
    assert golden["maxAbsError"] < GOLDEN_MAX_ABS_ERROR


def test_artifact_tamper_and_trained_through_date_guard() -> None:
    """변조된 아티팩트 해시 거부 및 `trainedThroughDate` 이전/동일 날짜 추론 차단 검증."""
    panel, feat_names = _make_synthetic_panel(n_days=25, n_codes=15, seed=3)
    x = panel.select(feat_names).to_numpy().astype(np.float64)
    y_rank = panel["y_rank_10d"].to_numpy().astype(np.float64)
    y_meta = panel["y_meta_10d"].to_numpy().astype(np.float64)

    cfg = EnsembleConfig(
        seed=1,
        n_jobs=1,
        lgb_max_depth=3,
        lgb_num_leaves=8,
        lgb_min_child_samples=100,
        lgb_n_estimators=5,
        cb_depth=3,
        cb_iterations=5,
    )
    ens = fit_ensemble(x, y_rank, feat_names, config=cfg, enforce_bounds=True)
    ms = fit_meta_sizer(panel, ens.predict_components(x)["combined"], y_meta)
    artifact = build_artifact_v1(
        track="krx_etf_e",
        horizon_days=5,
        trained_through_date="2024-06-30",
        dataset_digest="b" * 64,
        ensemble=ens,
        meta_sizer=ms,
        portfolio_policy=PortfolioPolicyConfig.for_track("krx_etf_e"),
        oos_audit_summary={},
    )
    assert verify_artifact_id(artifact)

    tampered = copy.deepcopy(artifact)
    tampered["linearModel"]["intercept"] += 0.001
    assert not verify_artifact_id(tampered)

    row = [float(v) if np.isfinite(v) else None for v in x[0]]
    # 이전 날짜 및 동일 날짜 모두 LookAheadViolationError
    with pytest.raises(LookAheadViolationError):
        reference_infer(artifact, [row], inference_date="2024-06-29")
    with pytest.raises(LookAheadViolationError):
        reference_infer(artifact, [row], inference_date="2024-06-30")
    with pytest.raises(LookAheadViolationError):
        reference_infer(artifact, [row], inference_date=dt.date(2024, 6, 30))

    # 이후 날짜는 정상 통과 (dict 입력도 지원)
    res_list = reference_infer(artifact, [row], inference_date="2024-07-01")
    row_dict = dict(zip(feat_names, row, strict=True))
    res_dict = reference_infer(artifact, [row_dict], inference_date=dt.date(2024, 7, 1))
    assert abs(res_list[0]["alphaScore"] - res_dict[0]["alphaScore"]) == 0.0


@pytest.mark.parametrize("bad_val", [float("nan"), float("inf"), float("-inf"), np.float64("nan")])
def test_artifact_rejects_non_finite_floats_fail_closed(bad_val: object) -> None:
    """m7: NaN/Inf/-Inf float는 0.0으로 치환하지 않고 ValueError로 즉시 거부한다."""
    panel, feat_names = _make_synthetic_panel(n_days=20, n_codes=12, seed=5)
    x = panel.select(feat_names).to_numpy().astype(np.float64)
    y_rank = panel["y_rank_10d"].to_numpy().astype(np.float64)
    y_meta = panel["y_meta_10d"].to_numpy().astype(np.float64)
    cfg = EnsembleConfig(seed=1, n_jobs=1, lgb_n_estimators=2, cb_iterations=2)
    ens = fit_ensemble(x, y_rank, feat_names, config=cfg, enforce_bounds=True)
    ms = fit_meta_sizer(panel, ens.predict_components(x)["combined"], y_meta)

    with pytest.raises(ValueError, match="비유한"):
        build_artifact_v1(
            track="krx_stock_s",
            horizon_days=10,
            trained_through_date="2024-06-30",
            dataset_digest="d" * 64,
            ensemble=ens,
            meta_sizer=ms,
            portfolio_policy=PortfolioPolicyConfig.for_track("krx_stock_s"),
            oos_audit_summary={"badMetric": bad_val},
        )


def test_artifact_preserves_none_as_null() -> None:
    """m7: 허용된 None 필드는 JSON null로 보존된다."""
    panel, feat_names = _make_synthetic_panel(n_days=20, n_codes=12, seed=6)
    x = panel.select(feat_names).to_numpy().astype(np.float64)
    y_rank = panel["y_rank_10d"].to_numpy().astype(np.float64)
    y_meta = panel["y_meta_10d"].to_numpy().astype(np.float64)
    cfg = EnsembleConfig(seed=1, n_jobs=1, lgb_n_estimators=2, cb_iterations=2)
    ens = fit_ensemble(x, y_rank, feat_names, config=cfg, enforce_bounds=True)
    ms = fit_meta_sizer(panel, ens.predict_components(x)["combined"], y_meta)

    art = build_artifact_v1(
        track="krx_stock_s",
        horizon_days=10,
        trained_through_date="2024-06-30",
        dataset_digest="d" * 64,
        ensemble=ens,
        meta_sizer=ms,
        portfolio_policy=PortfolioPolicyConfig.for_track("krx_stock_s"),
        oos_audit_summary={"optionalNote": None, "oosRankIc": 0.01},
    )
    assert art["oosAuditSummary"]["optionalNote"] is None
    assert verify_artifact_id(art)
