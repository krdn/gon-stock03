"""피처 스펙(150+·중복 0건)·정렬 결정론·Inf/NaN 정화·정규화·빈 테이블 마스킹 테스트."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import polars as pl
import pytest

from alpha_factory.data import PitWarehouseReader
from alpha_factory.features import (
    FEATURE_SPEC_VERSION,
    NON_CS_NORMALIZED_FEATURES,
    build_features,
    get_feature_axes,
    get_feature_names,
)
from alpha_factory.features._common import tradable_cs_rank, tradable_cs_zscore
from alpha_factory.features.pipeline import NormalizeMode
from tests.conftest import create_synthetic_warehouse


def test_feature_spec_count_and_uniqueness() -> None:
    assert FEATURE_SPEC_VERSION == "ai-alpha-features-v1"
    names = get_feature_names()
    axes = get_feature_axes()

    assert len(axes) == 6
    assert len(names) == 211
    assert len(names) == len(set(names)), "중복 피처명이 존재합니다."
    assert "is_delisted" not in names

    # 축별 합계 일치 및 최소 구성 확인
    assert sum(len(v) for v in axes.values()) == len(names)
    assert len(axes["price_vol"]) >= 45
    assert len(axes["flows"]) >= 35
    assert len(axes["fundamentals"]) >= 12
    assert len(axes["graph_lag"]) >= 20
    assert len(axes["micro"]) >= 10
    assert len(axes["macro"]) >= 28


def test_output_sorting_types_and_no_inf_or_nan(tmp_path: Path) -> None:
    db = tmp_path / "alpha.sqlite"
    create_synthetic_warehouse(db, n_stocks=8, n_etfs=3, n_days=300)

    with PitWarehouseReader(db) as reader:
        dataset = reader.load_all()

    feats = build_features(dataset, track="krx_stock_s", normalize="rank")
    feature_names = get_feature_names()
    assert feats.columns == ["date", "code", "track", *feature_names]

    # (date, code) 오름차순 고정
    assert feats.select(["date", "code"]).equals(feats.select(["date", "code"]).sort(["date", "code"]))

    # 모든 피처 Float64, inf/-inf/NaN 0건 (결측은 null로 통일)
    for col in feature_names:
        s = feats[col]
        assert s.dtype == pl.Float64
        assert s.is_infinite().sum() == 0, f"{col}에 inf 포함"
        assert s.is_nan().sum() == 0, f"{col}에 NaN 포함"


def test_rank_normalization_range_and_halted_handling(tmp_path: Path) -> None:
    db = tmp_path / "alpha.sqlite"
    create_synthetic_warehouse(db, n_stocks=10, n_etfs=2, n_days=200)

    with PitWarehouseReader(db) as reader:
        dataset = reader.load_all()

    feats = build_features(dataset, track="krx_stock_s", normalize="rank")
    norm_cols = [c for c in get_feature_names() if c not in NON_CS_NORMALIZED_FEATURES]

    for col in norm_cols:
        non_null = feats[col].drop_nulls()
        if non_null.len() > 0:
            assert float(non_null.min()) >= 0.0
            assert float(non_null.max()) <= 1.0

    # 거래정지(halted=1) 행은 pv_halted=1.0을 유지하고 횡단면 정규화 연속 피처는 null
    halted_rows = feats.filter(pl.col("pv_halted") == 1.0)
    assert halted_rows.height == 1
    assert halted_rows["pv_ret_1d"].is_null().all()
    assert halted_rows["pv_halted_ratio_20d"].is_not_null().all()


def test_zscore_normalization_centered(tmp_path: Path) -> None:
    db = tmp_path / "alpha.sqlite"
    dates, _, _ = create_synthetic_warehouse(db, n_stocks=12, n_etfs=2, n_days=100)

    with PitWarehouseReader(db) as reader:
        dataset = reader.load_all()

    feats = build_features(dataset, track="krx_stock_s", normalize="zscore")
    day_slice = feats.filter(pl.col("date").cast(pl.String) == dates[80])
    vals = day_slice["pv_ret_5d"].drop_nulls().to_numpy()
    assert len(vals) == 12
    assert abs(float(np.mean(vals))) < 1e-10
    assert abs(float(np.std(vals, ddof=1)) - 1.0) < 1e-10


def test_empty_optional_tables_safely_masked(tmp_path: Path) -> None:
    db = tmp_path / "alpha-empty-opt.sqlite"
    create_synthetic_warehouse(
        db,
        n_stocks=6,
        n_etfs=2,
        n_days=80,
        include_fundamentals=False,
        include_micro=False,
        include_etf_graph=False,
    )

    with PitWarehouseReader(db) as reader:
        dataset = reader.load_all()

    feats = build_features(dataset, track="krx_stock_s", normalize="rank")
    axes = get_feature_axes()
    for col in axes["fundamentals"]:
        assert feats[col].is_null().all(), f"{col} should be all null"
    for col in axes["micro"]:
        assert feats[col].is_null().all(), f"{col} should be all null"
    for col in axes["graph_lag"]:
        if col.startswith("gr_etf_"):
            assert feats[col].is_null().all(), f"{col} should be all null"
    # 가격 피처는 정상 산출
    assert feats["pv_ret_5d"].is_not_null().sum() > 0


@pytest.mark.parametrize("normalize", ["rank", "zscore", "none"])
def test_deterministic_repeated_runs(tmp_path: Path, normalize: NormalizeMode) -> None:
    db = tmp_path / "alpha-det.sqlite"
    create_synthetic_warehouse(db, n_stocks=8, n_etfs=2, n_days=120)

    with PitWarehouseReader(db) as reader:
        dataset = reader.load_all()

    a = build_features(dataset, track="krx_stock_s", normalize=normalize)
    b = build_features(dataset, track="krx_stock_s", normalize=normalize)
    assert a.equals(b)


def test_halted_rows_excluded_from_cs_quantile_and_stats() -> None:
    """거래정지(halted=1) 행의 극단값이 거래 가능 행의 분위수·Z-score에 전혀 영향을 주지 않는다."""
    import datetime as dt

    d = dt.date(2025, 1, 2)
    base = pl.DataFrame(
        {
            "date": [d] * 5,
            "code": ["A", "B", "C", "D", "H"],
            "halted": [0, 0, 0, 0, 1],
            "val": [1.0, 2.0, 3.0, 4.0, 5.0],
        }
    )
    extreme = base.with_columns(
        pl.when(pl.col("code") == "H").then(1e12).otherwise(pl.col("val")).alias("val")
    )

    out_base = base.with_columns(
        tradable_cs_rank("val", winsor_low=0.1, winsor_high=0.9).alias("r"),
        tradable_cs_zscore("val", winsor_low=0.1, winsor_high=0.9).alias("z"),
    )
    out_ext = extreme.with_columns(
        tradable_cs_rank("val", winsor_low=0.1, winsor_high=0.9).alias("r"),
        tradable_cs_zscore("val", winsor_low=0.1, winsor_high=0.9).alias("z"),
    )

    assert out_base.filter(pl.col("halted") == 0).select(["r", "z"]).equals(
        out_ext.filter(pl.col("halted") == 0).select(["r", "z"])
    )
    assert out_ext.filter(pl.col("halted") == 1)["r"].is_null().all()
    assert out_ext.filter(pl.col("halted") == 1)["z"].is_null().all()
