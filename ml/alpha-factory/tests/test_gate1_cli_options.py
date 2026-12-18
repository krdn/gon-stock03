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
