"""Purged WFO · CPCV · Holdout · 과적합 규율 · DSR · 포트폴리오 시뮬레이터 · Kill Criteria 테스트."""

from __future__ import annotations

from dataclasses import replace
import datetime as dt

import numpy as np
import polars as pl
import pytest

from alpha_factory.models import (
    EnsembleConfig,
    MetaLabelerConfig,
    PortfolioPolicyConfig,
    fit_meta_sizer,
    simulate_portfolio,
)
from alpha_factory.validation import (
    build_cpcv_path_assignments,
    compute_dsr_observed,
    compute_portfolio_metrics,
    evaluate_kill_criteria,
    generate_cpcv_splits,
    generate_purged_wfo_splits,
    split_holdout_dates,
)


def _date_range(n: int) -> list[dt.date]:
    start = dt.date(2021, 1, 4)
    return [start + dt.timedelta(days=i) for i in range(n)]


def test_ensemble_config_rejects_under_regularized_params() -> None:
    """과적합 차단 규율(depth, leaves, min_child_samples, colsample, lambda, alpha) 위반 차단."""
    EnsembleConfig().validate_regularization_bounds()
    for kwargs in [
        {"lgb_max_depth": 2},
        {"lgb_max_depth": 6},
        {"lgb_num_leaves": 7},
        {"lgb_num_leaves": 25},
        {"lgb_min_child_samples": 99},
        {"lgb_colsample_bytree": 0.61},
        {"lgb_reg_lambda": 9.9},
        {"cb_depth": 2},
        {"cb_depth": 6},
        {"cb_l2_leaf_reg": 9.9},
        {"linear_alpha": 9.9},
    ]:
        with pytest.raises(ValueError):
            EnsembleConfig(**kwargs).validate_regularization_bounds()  # type: ignore[arg-type]


def test_purged_wfo_no_overlap_and_exact_purge_gap() -> None:
    dates = _date_range(900)
    idx_of = {d: i for i, d in enumerate(dates)}
    folds = generate_purged_wfo_splits(
        dates, min_train_days=504, test_days=60, step_days=60, purge_days=12, embargo_days=5
    )
    assert len(folds) == 6  # 504+12=516 -> 516..576, ..., 816..876

    seen_oos: set[dt.date] = set()
    for f in folds:
        tr = set(f.train_dates)
        te = set(f.test_dates)
        assert not (tr & te), "train과 test가 겹칩니다."
        assert not (tr & set(f.purged_dates))
        assert not (te & set(f.purged_dates))
        assert not (seen_oos & te), "OOS 테스트 윈도우가 폴드 간 중복됩니다."
        seen_oos |= te

        max_tr_i = max(idx_of[d] for d in f.train_dates)  # type: ignore[index]
        min_te_i = min(idx_of[d] for d in f.test_dates)  # type: ignore[index]
        # 사이에 정확히 purge_days(12)개 제외 → 인덱스 차이 >= 13
        assert min_te_i - max_tr_i >= 13
        assert len(f.purged_dates) == 12

    with pytest.raises(ValueError, match="step_days"):
        generate_purged_wfo_splits(dates, min_train_days=504, test_days=60, step_days=30)


def test_cpcv_no_overlap_purge_embargo_and_paths() -> None:
    dates = _date_range(600)
    idx_of = {d: i for i, d in enumerate(dates)}
    purge = 12
    embargo = 5
    folds = generate_cpcv_splits(dates, n_groups=6, k_test=2, purge_days=purge, embargo_days=embargo)
    assert len(folds) == 15

    folds_8 = generate_cpcv_splits(dates, n_groups=8, k_test=2, purge_days=purge, embargo_days=embargo)
    assert len(folds_8) == 28

    for f in folds:
        tr_idx = {idx_of[d] for d in f.train_dates}  # type: ignore[index]
        te_idx = {idx_of[d] for d in f.test_dates}  # type: ignore[index]
        assert not (tr_idx & te_idx)
        for ti in te_idx:
            # 선행 purge 구간
            for p in range(1, purge + 1):
                if ti - p >= 0 and (ti - p) not in te_idx:
                    assert (ti - p) not in tr_idx, f"purge 위반: train={ti-p}, test={ti}"
            # 후행 embargo 구간
            for e in range(1, embargo + 1):
                if ti + e < len(dates) and (ti + e) not in te_idx:
                    assert (ti + e) not in tr_idx, f"embargo 위반: train={ti+e}, test={ti}"

    paths = build_cpcv_path_assignments(6, 2)
    assert len(paths) == 5
    for p_map in paths:
        assert set(p_map.keys()) == {0, 1, 2, 3, 4, 5}
        for g, sp_id in p_map.items():
            assert g in folds[sp_id].test_group_ids


def test_holdout_split_disjoint_and_ordered() -> None:
    dates = _date_range(1000)
    dev, ho = split_holdout_dates(dates, holdout_ratio=0.20, min_holdout_days=126)
    assert len(ho) == 200
    assert len(dev) == 800
    assert dev[-1] < ho[0]
    assert dev + ho == dates


def test_dsr_monotonically_decreases_with_n_trials() -> None:
    """`n_trials`가 증가할수록 `dsrObserved`가 단조 감소함을 검증한다."""
    rng = np.random.default_rng(123)
    rets = rng.normal(loc=0.0012, scale=0.01, size=500)
    d1 = compute_dsr_observed(rets, n_trials=1)
    d10 = compute_dsr_observed(rets, n_trials=10)
    d100 = compute_dsr_observed(rets, n_trials=100)
    d1000 = compute_dsr_observed(rets, n_trials=1000)

    assert d1["nTrials"] == 1 and d1000["nTrials"] == 1000
    assert d1["dsr"] > d10["dsr"] > d100["dsr"] > d1000["dsr"]
    assert d1["expectedMaxSharpeDaily"] == 0.0
    assert d1000["expectedMaxSharpeDaily"] > d10["expectedMaxSharpeDaily"]

    with pytest.raises(ValueError):
        compute_dsr_observed(rets, n_trials=0)


def test_kill_criteria_honest_pass_and_fail() -> None:
    ok = evaluate_kill_criteria(
        mean_rank_ic=0.04,
        icir_daily=0.50,
        cpcv_positive_path_ratio=0.80,
        stress_2x_excess_return=0.05,
        oos_positive_fold_ratio=0.70,
        strategy_sharpe=1.5,
        strategy_calmar=1.2,
        bh_069500_sharpe=0.8,
        bh_069500_calmar=0.6,
        momentum_sharpe=1.0,
        momentum_calmar=0.9,
        weekday_dispersion_reduction_pct=60.0,
        dsr_observed=0.96,
    )
    assert ok["overallGate1"] == "PASS"
    assert ok["gates"]["gate2And3_forwardAndHoldout"]["status"] == "PENDING"

    fail = evaluate_kill_criteria(
        mean_rank_ic=0.01,
        icir_daily=0.20,
        cpcv_positive_path_ratio=0.40,
        stress_2x_excess_return=-0.02,
        oos_positive_fold_ratio=0.50,
        strategy_sharpe=0.5,
        strategy_calmar=0.3,
        bh_069500_sharpe=0.8,
        bh_069500_calmar=0.6,
        momentum_sharpe=1.0,
        momentum_calmar=0.9,
        weekday_dispersion_reduction_pct=20.0,
        dsr_observed=0.10,
    )
    assert fail["overallGate1"] == "FAIL"
    assert fail["gates"]["gate1A_predictability"]["status"] == "FAIL"
    assert fail["gates"]["gate1B_frictionResilience"]["status"] == "FAIL"
    assert fail["gates"]["gate1C_vsBaselines"]["status"] == "FAIL"
    assert fail["gates"]["gate1D_multipleTesting"]["status"] == "FAIL"


def test_meta_sizer_rejects_large_c_and_portfolio_cost_stress() -> None:
    panel = pl.DataFrame(
        {
            "date": _date_range(30),
            "mc_univ_vol_20d_mean": np.linspace(0.01, 0.05, 30),
        }
    )
    with pytest.raises(ValueError, match="c_reg"):
        fit_meta_sizer(
            panel,
            np.linspace(-1, 1, 30),
            np.tile([0.0, 1.0], 15),
            meta_config=MetaLabelerConfig(c_reg=1.5),
        )

    # 포트폴리오 비용 2x 스트레스 & max_weight 검증
    dates = _date_range(40)
    codes = [f"S{i:02d}" for i in range(6)]
    rng = np.random.default_rng(9)
    sig_rows: list[tuple[object, ...]] = []
    bar_rows: list[tuple[object, ...]] = []
    for d_i, d in enumerate(dates):
        for c_i, c in enumerate(codes):
            sig_rows.append((d, c, float(rng.normal())))
            bar_rows.append((d, c, 100.0 * (1.001 ** (d_i + (c_i % 2))), 0))
    sig_df = pl.DataFrame(sig_rows, schema={"date": pl.Date, "code": pl.String, "score": pl.Float64}, orient="row")
    bars_df = pl.DataFrame(
        bar_rows,
        schema={"date": pl.Date, "code": pl.String, "adj_c": pl.Float64, "halted": pl.Int64},
        orient="row",
    )
    pol = replace(PortfolioPolicyConfig.for_track("krx_stock_s"), top_k=3, max_weight=0.12)
    pol_zero_buf = replace(pol, no_trade_buffer_bps=0.0)
    sim1 = simulate_portfolio(sig_df, bars_df, pol, cost_multiplier=1.0, use_dynamic_exposure=False)
    sim2 = simulate_portfolio(sig_df, bars_df, pol, cost_multiplier=2.0, use_dynamic_exposure=False)
    sim0 = simulate_portfolio(sig_df, bars_df, pol_zero_buf, cost_multiplier=1.0, use_dynamic_exposure=False)

    # 버퍼 0일 때 top_k=3, max_weight=0.12 → 총 노출도 <= 0.36 정확 준수
    assert float(np.max(sim0.exposure)) <= 0.36 + 1e-9
    # No-Trade Buffer 적용 시 드리프트 허용 범위 이내이며 회전율이 더 낮거나 같음
    assert float(np.max(sim1.exposure)) <= 0.36 + len(codes) * (pol.no_trade_buffer_bps * 1e-4) + 1e-9
    assert float(np.sum(sim1.turnover)) <= float(np.sum(sim0.turnover)) + 1e-9
    m1 = compute_portfolio_metrics(sim1.net_returns)
    m2 = compute_portfolio_metrics(sim2.net_returns)
    assert m2["totalReturn"] < m1["totalReturn"]


def test_splits_enforce_purge_and_embargo_floors_and_holdout_purge() -> None:
    """m2 & M1: purge >= horizon + 2, embargo >= 5 하한 강제 및 dev↔holdout 경계 purge 검증."""
    dates = _date_range(1000)

    # WFO 하한 위반 거부
    with pytest.raises(ValueError, match="purge_days"):
        generate_purged_wfo_splits(dates, horizon_days=20, purge_days=12, embargo_days=5)
    with pytest.raises(ValueError, match="embargo_days"):
        generate_purged_wfo_splits(dates, horizon_days=10, purge_days=12, embargo_days=4)
    # 완화 플래그 명시 시 허용
    assert generate_purged_wfo_splits(
        dates, horizon_days=20, purge_days=5, embargo_days=2, allow_relaxed_for_test=True
    )

    # CPCV 하한 위반 거부
    with pytest.raises(ValueError, match="purge_days"):
        generate_cpcv_splits(dates, horizon_days=20, purge_days=12, embargo_days=5)
    with pytest.raises(ValueError, match="embargo_days"):
        generate_cpcv_splits(dates, horizon_days=10, purge_days=12, embargo_days=4)
    assert generate_cpcv_splits(
        dates, horizon_days=20, purge_days=5, embargo_days=2, allow_relaxed_for_test=True
    )

    # dev↔holdout 경계 purge
    with pytest.raises(ValueError, match="purge_days"):
        split_holdout_dates(dates, holdout_ratio=0.20, purge_days=5, horizon_days=10)
    dev, ho = split_holdout_dates(dates, holdout_ratio=0.20, purge_days=12, horizon_days=10)
    idx_of = {d: i for i, d in enumerate(dates)}
    assert len(ho) == 200
    assert len(dev) == 1000 - 200 - 12
    assert idx_of[ho[0]] - idx_of[dev[-1]] == 13  # 사이에 정확히 12거래일 제외


def test_simulate_portfolio_default_lag_1_and_rejects_zero_lag() -> None:
    """M2: 기본 execution_lag_days=1, lag=0 기본 거부, t 신호가 t+1→t+2 수익에 귀속됨을 검증."""
    assert PortfolioPolicyConfig().execution_lag_days == 1
    assert PortfolioPolicyConfig.for_track("krx_stock_s").execution_lag_days == 1
    assert PortfolioPolicyConfig.for_track("krx_etf_e").execution_lag_days == 1

    dates = _date_range(5)
    sig_df = pl.DataFrame(
        {"date": dates, "code": ["A"] * 5, "score": [1.0, 1.0, 1.0, 1.0, 1.0]}
    )
    # t=0: 100, t=1: 200 (+100% t->t+1), t=2: 210 (+5% t+1->t+2), t=3: 231 (+10% t+2->t+3), t=4: 231
    bars_a = pl.DataFrame(
        {"date": dates, "code": ["A"] * 5, "adj_c": [100.0, 200.0, 210.0, 231.0, 231.0], "halted": [0] * 5}
    )
    # t=0->t+1 수익을 +400%로 극단 변조하되 t+1->t+2 (+5%), t+2->t+3 (+10%)는 유지
    bars_b = pl.DataFrame(
        {"date": dates, "code": ["A"] * 5, "adj_c": [100.0, 500.0, 525.0, 577.5, 577.5], "halted": [0] * 5}
    )
    pol = PortfolioPolicyConfig(
        tranches=1,
        top_k=1,
        max_weight=1.0,
        no_trade_buffer_bps=0.0,
        sell_tax_bps=0.0,
        roundtrip_cost_bps=0.0,
    )

    with pytest.raises(ValueError, match="execution_lag_days"):
        simulate_portfolio(sig_df, bars_a, pol, execution_lag_days=0, use_dynamic_exposure=False)
    with pytest.raises(ValueError, match="execution_lag_days"):
        simulate_portfolio(
            sig_df, bars_a, replace(pol, execution_lag_days=0), use_dynamic_exposure=False
        )

    sim_a = simulate_portfolio(sig_df, bars_a, pol, use_dynamic_exposure=False)
    sim_b = simulate_portfolio(sig_df, bars_b, pol, use_dynamic_exposure=False)
    assert sim_a.net_returns[0] == pytest.approx(0.05, abs=1e-12)
    assert sim_a.net_returns[1] == pytest.approx(0.10, abs=1e-12)
    # t->t+1 극단 변조에도 t=0 진입 수익률 불변
    assert np.allclose(sim_a.net_returns, sim_b.net_returns, atol=1e-12)

    # 진단 전용 lag=0 명시 시 t->t+1 (+100%) 확인
    sim_0 = simulate_portfolio(
        sig_df,
        bars_a,
        pol,
        execution_lag_days=0,
        allow_zero_lag_diagnostic=True,
        use_dynamic_exposure=False,
    )
    assert sim_0.net_returns[0] == pytest.approx(1.0, abs=1e-12)


def test_holdout_perturbation_bitwise_invariant_artifact_and_wfo(tmp_path: object) -> None:
    """M1: holdout 구간 가격을 극단 교란해도 artifactId·예측치·dev WFO 성적이 0.0 오차 불변."""
    import argparse
    import json
    from pathlib import Path

    from alpha_factory.cli import run_train_from_dataset
    from alpha_factory.data import PitWarehouseReader
    from alpha_factory.export import LookAheadViolationError, reference_infer
    from tests.conftest import create_synthetic_warehouse

    root = Path(str(tmp_path))
    db_path = root / "synth.sqlite"
    create_synthetic_warehouse(db_path, n_stocks=10, n_etfs=2, n_days=180, seed=19)

    with PitWarehouseReader(db_path) as reader:
        ds_orig = reader.load_all()

    all_dates = ds_orig.bars.select("date").unique().sort("date")["date"].to_list()
    _, ho_dates = split_holdout_dates(
        all_dates, holdout_ratio=0.20, min_holdout_days=20, purge_days=7, horizon_days=5
    )
    ho_start = ho_dates[0]

    # holdout 구간 가격·거래량을 극단값으로 교란
    pert_bars = ds_orig.bars.with_columns(
        pl.when(pl.col("date") >= ho_start).then(pl.col("adj_o") * 777.0).otherwise(pl.col("adj_o")).alias("adj_o"),
        pl.when(pl.col("date") >= ho_start).then(pl.col("adj_h") * 5000.0).otherwise(pl.col("adj_h")).alias("adj_h"),
        pl.when(pl.col("date") >= ho_start).then(pl.col("adj_l") * 0.001).otherwise(pl.col("adj_l")).alias("adj_l"),
        pl.when(pl.col("date") >= ho_start).then(pl.col("adj_c") * 1000.0).otherwise(pl.col("adj_c")).alias("adj_c"),
    )
    ds_pert = replace(ds_orig, bars=pert_bars)

    def _make_args(out_dir: Path) -> argparse.Namespace:
        return argparse.Namespace(
            track="krx_stock_s",
            horizon=5,
            out_dir=str(out_dir),
            db_path=None,
            seed=42,
            n_jobs=1,
            holdout_ratio=0.20,
            min_holdout_days=20,
            min_train_days=60,
            test_days=25,
            cpcv_groups=4,
            cpcv_k=1,
            gp_generations=2,
            gp_population=6,
            golden_samples=100,
            skip_cpcv_catboost=True,
            execution_lag_days=1,
            evaluate_holdout=False,
        )

    fixed_digest = "c" * 64
    rep_orig = run_train_from_dataset(ds_orig, dataset_digest=fixed_digest, args=_make_args(root / "out_orig"))
    rep_pert = run_train_from_dataset(ds_pert, dataset_digest=fixed_digest, args=_make_args(root / "out_pert"))

    assert rep_orig["artifactId"] == rep_pert["artifactId"]
    assert rep_orig["trainedThroughDate"] == rep_pert["trainedThroughDate"]
    assert rep_orig["oosAuditSummary"] == rep_pert["oosAuditSummary"]
    assert rep_orig["oosAuditSummary"]["devHoldoutPurgeDays"] == 7
    assert rep_orig["oosAuditSummary"]["executionLagDays"] == 1
    assert rep_orig["trainedThroughDate"] < rep_orig["oosAuditSummary"]["holdoutStartDate"]

    art_orig = json.loads(Path(rep_orig["artifactPath"]).read_text(encoding="utf-8"))
    art_pert = json.loads(Path(rep_pert["artifactPath"]).read_text(encoding="utf-8"))
    golden = json.loads(Path(rep_orig["goldenPath"]).read_text(encoding="utf-8"))
    rows = [v["features"] for v in golden["vectors"][:50]]

    # trainedThroughDate 이하는 거부, holdoutStartDate부터 허용
    with pytest.raises(LookAheadViolationError):
        reference_infer(art_orig, rows[:1], inference_date=art_orig["trainedThroughDate"])
    ho_iso = rep_orig["oosAuditSummary"]["holdoutStartDate"]
    pred_o = reference_infer(art_orig, rows, inference_date=ho_iso)
    pred_p = reference_infer(art_pert, rows, inference_date=ho_iso)
    assert max(abs(a["alphaScore"] - b["alphaScore"]) for a, b in zip(pred_o, pred_p, strict=True)) == 0.0
