"""Gate 1 하드닝 CLI 옵션(`--no-trade-buffer-bps`, `--tuning-trials`, `--wfo-scores-out`) 회귀 테스트."""

from __future__ import annotations

import argparse
import datetime as dt
import json
from pathlib import Path

import polars as pl
import pytest

from alpha_factory import cli
from alpha_factory.data import PitWarehouseReader
from alpha_factory.validation.splits import SplitFold
from tests.conftest import create_synthetic_warehouse


def _make_args(out_dir: Path, **overrides: object) -> argparse.Namespace:
    base: dict[str, object] = {
        "track": "krx_stock_s",
        "horizon": 5,
        "out_dir": str(out_dir),
        "db_path": None,
        "seed": 42,
        "n_jobs": 1,
        "holdout_ratio": 0.20,
        "min_holdout_days": 20,
        "min_train_days": 60,
        "test_days": 25,
        "cpcv_groups": 4,
        "cpcv_k": 1,
        "gp_generations": 1,
        "gp_population": 4,
        "golden_samples": 20,
        "skip_cpcv_catboost": True,
        "skip_symbolic": True,
        "no_trade_buffer_bps": None,
        "tuning_trials": 0,
        "wfo_scores_out": None,
        "execution_lag_days": 1,
        "execution_convention": "open_to_open_lag1",
        "delisting_haircut_bps": 0.0,
        "evaluate_holdout": False,
    }
    base.update(overrides)
    return argparse.Namespace(**base)


def test_cli_parser_gate1_options_and_validation(tmp_path: Path) -> None:
    """새 CLI 옵션의 기본값·파싱·음수/NaN 거부를 검증한다."""
    parser = cli.build_parser()
    parsed = parser.parse_args(
        [
            "train",
            "--track",
            "krx_stock_s",
            "--out-dir",
            str(tmp_path),
            "--no-trade-buffer-bps",
            "150",
            "--tuning-trials",
            "15",
            "--wfo-scores-out",
            str(tmp_path / "scores.json"),
        ]
    )
    assert parsed.no_trade_buffer_bps == 150.0
    assert parsed.tuning_trials == 15
    assert parsed.wfo_scores_out == str(tmp_path / "scores.json")

    db = tmp_path / "synth.sqlite"
    create_synthetic_warehouse(db, n_stocks=8, n_etfs=2, n_days=140, seed=7)
    with PitWarehouseReader(db) as reader:
        ds = reader.load_all()

    with pytest.raises(ValueError, match="no_trade_buffer_bps"):
        cli.run_train_from_dataset(
            ds, dataset_digest="a" * 64, args=_make_args(tmp_path / "bad_buf", no_trade_buffer_bps=-1.0)
        )

    with pytest.raises(ValueError, match="tuning_trials"):
        cli.run_train_from_dataset(
            ds, dataset_digest="a" * 64, args=_make_args(tmp_path / "bad_tt", tuning_trials=-2)
        )


def test_cli_buffer_tuning_trials_and_wfo_scores_export(tmp_path: Path) -> None:
    """`--no-trade-buffer-bps`, `--tuning-trials`, `--wfo-scores-out`이 아티팩트·DSR·OOS JSON에 반영된다."""
    db = tmp_path / "synth.sqlite"
    create_synthetic_warehouse(db, n_stocks=10, n_etfs=2, n_days=160, seed=41)
    with PitWarehouseReader(db) as reader:
        ds = reader.load_all()

    scores_path = tmp_path / "wfo-oos-scores-krx_stock_s-h5.json"
    rep = cli.run_train_from_dataset(
        ds,
        dataset_digest="c" * 64,
        args=_make_args(
            tmp_path / "out",
            no_trade_buffer_bps=125.0,
            tuning_trials=11,
            wfo_scores_out=str(scores_path),
        ),
    )

    assert rep["noTradeBufferBps"] == 125.0
    assert rep["wfoScoresPath"] == str(scores_path)
    assert rep["oosAuditSummary"]["nTrials"] == 16  # 5 base + 11 tuning
    assert rep["oosAuditSummary"]["nTrialsBreakdown"]["tuningTrials"] == 11
    assert rep["oosAuditSummary"]["holdoutSealed"] is True

    artifact = json.loads(Path(rep["artifactPath"]).read_text(encoding="utf-8"))
    assert artifact["portfolioPolicy"]["noTradeBufferBps"] == 125.0

    assert scores_path.is_file()
    scores = json.loads(scores_path.read_text(encoding="utf-8"))
    assert scores["schemaVersion"] == "ai-alpha-wfo-oos-scores/1"
    assert scores["track"] == "krx_stock_s"
    assert scores["horizonDays"] == 5
    assert scores["holdoutSealed"] is True
    assert scores["oosEndDate"] < scores["holdoutStartDate"]
    assert all(d < scores["holdoutStartDate"] for d in scores["scoresByDate"])


def test_export_wfo_oos_scores_rejects_holdout_leak(tmp_path: Path) -> None:
    """Holdout 시작일 이상 날짜가 포함된 OOS 점수 export는 즉시 거부한다."""
    holdout_start = dt.date(2025, 10, 13)
    fold = SplitFold(
        fold_id=0,
        train_dates=[dt.date(2025, 1, 2)],
        test_dates=[dt.date(2025, 10, 13)],
        purged_dates=[],
        embargo_dates=[],
    )
    oos_df = pl.DataFrame(
        {
            "date": [dt.date(2025, 10, 13)],
            "code": ["005930"],
            "score": [0.1],
            "meta_prob": [0.5],
            "regime_prob_0": [0.5],
            "regime_prob_1": [0.3],
            "regime_prob_2": [0.2],
        }
    )
    with pytest.raises(ValueError, match="HOLDOUT_SEALED"):
        cli._export_wfo_oos_scores(
            tmp_path / "leak.json",
            track="krx_stock_s",
            horizon=10,
            dataset_digest="d" * 64,
            raw_dev_end=dt.date(2025, 10, 10),
            holdout_start=holdout_start,
            wfo_folds=[fold],
            oos_df=oos_df,
        )


def test_gate1_owner_calibration_and_track_e_suspension() -> None:
    """소유자 확정 Gate 1A(ICIR_daily>=0.30), Gate 1C(PIT ADV20>=50억), 트랙 E 공식 보류를 검증한다."""
    from alpha_factory.validation.metrics import (
        GATE_1A_MIN_ICIR_DAILY,
        SUSPENDED_TRACKS,
        evaluate_kill_criteria,
    )

    assert GATE_1A_MIN_ICIR_DAILY == 0.30
    assert "krx_etf_e" in SUSPENDED_TRACKS

    # ICIR_daily = 0.32: 기존 0.45 기준에서는 FAIL이었으나 정정된 0.30 기준에서는 PASS
    ok_s = evaluate_kill_criteria(
        mean_rank_ic=0.04,
        icir_daily=0.32,
        cpcv_positive_path_ratio=0.80,
        stress_2x_excess_return=0.05,
        oos_positive_fold_ratio=0.70,
        strategy_sharpe=1.70,
        strategy_calmar=1.80,
        bh_069500_sharpe=0.85,
        bh_069500_calmar=0.70,
        momentum_sharpe=1.90,  # 무필터(생존편향)는 전략보다 높음
        momentum_calmar=2.50,
        momentum_adv50_sharpe=1.40,  # PIT ADV20>=50억 정식 기준은 전략이 상회
        momentum_adv50_calmar=1.60,
        weekday_dispersion_reduction_pct=80.0,
        dsr_observed=0.96,
        track="krx_stock_s",
    )
    assert ok_s["overallGate1"] == "PASS"
    assert ok_s["trackStatus"] == "ACTIVE"
    assert ok_s["promotionEligible"] is True
    assert ok_s["holdoutEligible"] is True
    assert ok_s["gates"]["gate1C_vsBaselines"]["primaryMomentumBaseline"] == "pit_adv20_gte_50eok"
    assert ok_s["gates"]["gate1C_vsBaselines"]["unfilteredMomentumReference"]["survivorshipCaveat"] is True

    # ICIR_daily = 0.29는 여전히 FAIL
    low_icir = evaluate_kill_criteria(
        mean_rank_ic=0.04,
        icir_daily=0.29,
        cpcv_positive_path_ratio=0.80,
        stress_2x_excess_return=0.05,
        oos_positive_fold_ratio=0.70,
        strategy_sharpe=1.70,
        strategy_calmar=1.80,
        bh_069500_sharpe=0.85,
        bh_069500_calmar=0.70,
        momentum_sharpe=1.40,
        momentum_calmar=1.60,
        weekday_dispersion_reduction_pct=80.0,
        dsr_observed=0.96,
        track="krx_stock_s",
    )
    assert low_icir["gates"]["gate1A_predictability"]["status"] == "FAIL"
    assert low_icir["overallGate1"] == "FAIL"

    # 트랙 E(krx_etf_e)는 모든 정량 지표를 통과해도 공식 보류로 FAIL/SUSPENDED
    susp_e = evaluate_kill_criteria(
        mean_rank_ic=0.06,
        icir_daily=0.50,
        cpcv_positive_path_ratio=1.0,
        stress_2x_excess_return=0.20,
        oos_positive_fold_ratio=0.90,
        strategy_sharpe=2.50,
        strategy_calmar=3.00,
        bh_069500_sharpe=0.85,
        bh_069500_calmar=0.70,
        momentum_sharpe=1.00,
        momentum_calmar=1.00,
        weekday_dispersion_reduction_pct=90.0,
        dsr_observed=0.99,
        track="krx_etf_e",
    )
    assert susp_e["overallGate1"] == "FAIL"
    assert susp_e["trackStatus"] == "SUSPENDED"
    assert susp_e["promotionEligible"] is False
    assert susp_e["holdoutEligible"] is False
    assert susp_e["gates"]["gate2And3_forwardAndHoldout"]["status"] == "SUSPENDED"


def test_calibrated_meta_sizer_and_adv60_parity() -> None:
    """`calibrated_vol_target` 연속성과 `min_entry_60d_median_adv_won` 매수 차단·매도 허용 패리티를 검증한다."""
    import numpy as np
    from alpha_factory.models.meta_sizer import (
        DEFAULT_MIN_ENTRY_60D_MEDIAN_ADV_WON,
        PortfolioPolicyConfig,
        compute_dynamic_exposure,
        simulate_portfolio,
    )

    assert DEFAULT_MIN_ENTRY_60D_MEDIAN_ADV_WON == 2_000_000_000.0
    assert PortfolioPolicyConfig.for_track("krx_stock_s").min_entry_60d_median_adv_won == 2_000_000_000.0

    rp = np.array([0.7, 0.2, 0.1])
    # threshold=0.48 경계에서 불연속 절벽이 없어야 한다 (비포화 영역 vol=0.18)
    e_lo = compute_dynamic_exposure(
        rp, 0.479, 0.18, 0.0, regime_weights=(1.0, 0.85, 0.55), threshold_prob=0.48, target_annual_vol=0.18, sizing_mode="calibrated_vol_target"
    )
    e_hi = compute_dynamic_exposure(
        rp, 0.481, 0.18, 0.0, regime_weights=(1.0, 0.85, 0.55), threshold_prob=0.48, target_annual_vol=0.18, sizing_mode="calibrated_vol_target"
    )
    assert abs(e_hi - e_lo) < 0.02
    assert e_hi > e_lo
    assert 0.50 < e_hi <= 1.0

    # ADV60 하한 미달 종목은 신규 진입 차단, 유동 종목만 진입
    dates = [dt.date(2025, 1, 2) + dt.timedelta(days=i) for i in range(6)]
    bars = pl.DataFrame(
        {
            "code": ["LIQ"] * 6 + ["ILLIQ"] * 6,
            "date": dates * 2,
            "raw_c": [10_000.0] * 12,
            "raw_v": [500_000.0] * 6 + [50_000.0] * 6,  # 50억 vs 5억
            "adj_o": [10_000.0] * 12,
            "adj_c": [10_000.0] * 12,
            "adj_v": [500_000.0] * 6 + [50_000.0] * 6,
            "halted": [0] * 12,
        }
    )
    sigs = pl.DataFrame(
        {
            "date": dates * 2,
            "code": ["LIQ"] * 6 + ["ILLIQ"] * 6,
            "score": [0.5] * 6 + [1.0] * 6,  # ILLIQ 점수가 더 높지만 유동성 미달
        }
    )
    pol = PortfolioPolicyConfig(
        tranches=1, top_k=1, max_weight=1.0, no_trade_buffer_bps=0.0, min_entry_60d_median_adv_won=2_000_000_000.0
    )
    sim = simulate_portfolio(sigs, bars, pol, use_dynamic_exposure=False)
    assert sim.adv_blocked_entries > 0
    assert float(sim.exposure.max()) == 0.0

    # Holdout 요청 시 보류 트랙(krx_etf_e) 즉시 차단
    with pytest.raises(ValueError, match="TRACK_SUSPENDED"):
        cli.run_train_from_dataset(
            None,  # type: ignore[arg-type]
            dataset_digest="0" * 64,
            args=_make_args(Path("/tmp/unused"), track="krx_etf_e", evaluate_holdout=True),
        )


def test_adv60_nan_sell_ex_ante_and_missing_volume_warning() -> None:
    """ADV60의 NaN 차단, 보유 종목 매도 허용, ex-ante 엄격성(strictly < t+lag), 거래대금 컬럼 부재 경고를 검증한다."""
    import warnings
    from alpha_factory.models.meta_sizer import PortfolioPolicyConfig, simulate_portfolio

    pol = PortfolioPolicyConfig(
        tranches=1, top_k=1, max_weight=1.0, no_trade_buffer_bps=0.0, min_entry_60d_median_adv_won=2_000_000_000.0
    )
    dates = [dt.date(2025, 2, 3) + dt.timedelta(days=i) for i in range(6)]

    # 1) NaN 거래대금은 통과(NaN < 20억 == False)하지 않고 차단되어야 한다
    bars_nan = pl.DataFrame(
        {
            "code": ["NAN_S"] * 6,
            "date": dates,
            "raw_c": [10_000.0] * 6,
            "raw_v": [float("nan")] * 6,
            "adj_o": [10_000.0] * 6,
            "adj_c": [10_000.0] * 6,
            "adj_v": [float("nan")] * 6,
            "halted": [0] * 6,
        }
    )
    sigs_nan = pl.DataFrame({"date": dates, "code": ["NAN_S"] * 6, "score": [1.0] * 6})
    sim_nan = simulate_portfolio(sigs_nan, bars_nan, pol, use_dynamic_exposure=False)
    assert sim_nan.adv_blocked_entries > 0
    assert float(sim_nan.exposure.max()) == 0.0

    # 2) 보유 종목은 이후 ADV60이 20억 미만으로 떨어져도 매도(청산)가 허용되어야 한다
    # A: day0 50억(진입 허용), day1~5 1억(중앙값 급락). day1에 score가 NaN(목표 비중 0)이면 매도되어야 함.
    bars_sell = pl.DataFrame(
        {
            "code": ["A"] * 6,
            "date": dates,
            "raw_c": [10_000.0] * 6,
            "raw_v": [500_000.0, 10_000.0, 10_000.0, 10_000.0, 10_000.0, 10_000.0],
            "adj_o": [10_000.0] * 6,
            "adj_c": [10_000.0] * 6,
            "adj_v": [500_000.0, 10_000.0, 10_000.0, 10_000.0, 10_000.0, 10_000.0],
            "halted": [0] * 6,
        }
    )
    sigs_sell = pl.DataFrame(
        {
            "date": dates,
            "code": ["A"] * 6,
            "score": [1.0, 1.0, 1.0, float("nan"), float("nan"), float("nan")],
        }
    )
    sim_sell = simulate_portfolio(sigs_sell, bars_sell, pol, use_dynamic_exposure=False)
    assert sim_sell.exposure[0] == pytest.approx(1.0)
    # day3 시점에 A의 4일 중앙값 ADV60 = 1억 < 20억이지만 매도는 허용되어 노출 0.0으로 복귀
    assert sim_sell.exposure[3] == pytest.approx(0.0)

    # 3) ex-ante 엄격성(lag=1): 신호일 t(day0) 거래대금이 5억이고 체결일 t+1(day1)에 500억이어도 day0 진입은 차단
    bars_ex = pl.DataFrame(
        {
            "code": ["JUMP"] * 6,
            "date": dates,
            "raw_c": [10_000.0] * 6,
            "raw_v": [50_000.0, 5_000_000.0, 5_000_000.0, 5_000_000.0, 5_000_000.0, 5_000_000.0],
            "adj_o": [10_000.0] * 6,
            "adj_c": [10_000.0] * 6,
            "adj_v": [50_000.0, 5_000_000.0, 5_000_000.0, 5_000_000.0, 5_000_000.0, 5_000_000.0],
            "halted": [0] * 6,
        }
    )
    sigs_ex = pl.DataFrame({"date": dates, "code": ["JUMP"] * 6, "score": [1.0] * 6})
    sim_ex = simulate_portfolio(sigs_ex, bars_ex, pol, execution_lag_days=1, use_dynamic_exposure=False)
    assert sim_ex.exposure[0] == pytest.approx(0.0)
    assert sim_ex.exposure[1] == pytest.approx(1.0)

    # 4) 거래대금 컬럼 부재 시: 정책 기본 경로는 RuntimeWarning, 명시 인자는 ValueError
    bars_novol = bars_ex.drop(["raw_c", "raw_v", "adj_v"])
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        simulate_portfolio(sigs_ex, bars_novol, pol, use_dynamic_exposure=False)
    assert any(issubclass(w.category, RuntimeWarning) for w in caught)

    with pytest.raises(ValueError, match="min_entry_60d_median_adv_won"):
        simulate_portfolio(
            sigs_ex, bars_novol, pol, use_dynamic_exposure=False, min_entry_60d_median_adv_won=2_000_000_000.0
        )


def test_cli_evaluate_holdout_forwards_sim_meta_kwargs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """합성 데이터에서 evaluate_holdout=True 경로가 simulate_portfolio에 sim_meta_kwargs를 전달하는지 검증한다."""
    import numpy as np
    from alpha_factory.models.meta_sizer import PortfolioSimResult

    db = tmp_path / "synth_ho.sqlite"
    create_synthetic_warehouse(db, n_stocks=8, n_etfs=2, n_days=140, seed=19)
    with PitWarehouseReader(db) as reader:
        ds = reader.load_all()

    real_sim = cli.simulate_portfolio
    holdout_calls: list[dict[str, object]] = []

    def spy_sim(signals_df: pl.DataFrame, bars_df: pl.DataFrame, policy: object, **kwargs: object) -> PortfolioSimResult:
        if bars_df.height == ds.bars.height:
            holdout_calls.append(dict(kwargs))
            empty = np.empty(0, dtype=np.float64)
            return PortfolioSimResult([], empty, empty, empty, empty, empty)
        return real_sim(signals_df, bars_df, policy, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(cli, "simulate_portfolio", spy_sim)

    cli.run_train_from_dataset(
        ds,
        dataset_digest="e" * 64,
        args=_make_args(
            tmp_path / "out_ho",
            evaluate_holdout=True,
            meta_sizing_mode="calibrated_vol_target",
            meta_threshold_prob=0.48,
            meta_target_annual_vol=0.20,
            meta_regime_weights="1.0,0.85,0.55",
        ),
    )

    assert len(holdout_calls) == 1
    kw = holdout_calls[0]
    assert kw["sizing_mode"] == "calibrated_vol_target"
    assert kw["threshold_prob"] == pytest.approx(0.48)
    assert kw["target_annual_vol"] == pytest.approx(0.20)
    assert kw["regime_weights"] == (1.0, 0.85, 0.55)
    assert "max_dd_throttle" in kw
