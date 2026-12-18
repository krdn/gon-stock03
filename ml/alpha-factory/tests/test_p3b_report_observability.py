"""PR-3B: PR #505 비차단 ML 이월 항목(상장폐지 리포트·haircut 상수·폴드별 OOF 로그) 단위 테스트."""

from __future__ import annotations

import argparse
import datetime as dt
import json
from pathlib import Path

import polars as pl
import pytest

from alpha_factory import cli
from alpha_factory.data import PitWarehouseReader
from alpha_factory.models import DEFAULT_DELISTING_HAIRCUT_BPS, PortfolioPolicyConfig, simulate_portfolio
from tests.conftest import create_synthetic_warehouse


def _date_range(n: int, start: dt.date = dt.date(2024, 1, 2)) -> list[dt.date]:
    out: list[dt.date] = []
    cur = start
    while len(out) < n:
        if cur.weekday() < 5:
            out.append(cur)
        cur += dt.timedelta(days=1)
    return out


def _make_train_args(out_dir: Path, **overrides: object) -> argparse.Namespace:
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
        "golden_samples": 16,
        "skip_cpcv_catboost": True,
        "skip_symbolic": True,
        "execution_lag_days": 1,
        "execution_convention": "open_to_open_lag1",
        "delisting_haircut_bps": DEFAULT_DELISTING_HAIRCUT_BPS,
        "evaluate_holdout": False,
    }
    base.update(overrides)
    return argparse.Namespace(**base)


def test_default_delisting_haircut_bps_constant_preserved() -> None:
    """기본 DEFAULT_DELISTING_HAIRCUT_BPS 상수가 0.0으로 명시되고 정책 기본값과 일치한다."""
    assert DEFAULT_DELISTING_HAIRCUT_BPS == 0.0
    pol = PortfolioPolicyConfig()
    assert pol.delisting_haircut_bps == DEFAULT_DELISTING_HAIRCUT_BPS
    parser = cli.build_parser()
    parsed = parser.parse_args(["train", "--track", "krx_stock_s", "--out-dir", "out"])
    assert parsed.delisting_haircut_bps == DEFAULT_DELISTING_HAIRCUT_BPS


def test_simulate_portfolio_delisted_codes_sorted_and_unique() -> None:
    """다수 종목이 상장폐지될 때 delisted_codes가 정렬·중복 제거되어 반환된다."""
    dates = _date_range(12)
    bar_rows: list[tuple[dt.date, str, float, int]] = []
    sig_rows: list[tuple[dt.date, str, float]] = []

    for i, d in enumerate(dates):
        # 정상 생존 종목
        bar_rows.append((d, "005930", 100.0, 0))
        sig_rows.append((d, "005930", 0.5))
        # 상장폐지 종목 2건 (역순 코드 'Z99999', 'A00001')
        if i <= 3:
            bar_rows.append((d, "Z99999", 100.0, 0))
        sig_rows.append((d, "Z99999", 2.0))
        if i <= 4:
            bar_rows.append((d, "A00001", 100.0, 0))
        sig_rows.append((d, "A00001", 1.8))

    pol = PortfolioPolicyConfig(
        tranches=1,
        top_k=3,
        max_weight=0.5,
        no_trade_buffer_bps=0.0,
        execution_convention="close_to_close_lag1",
        delisting_haircut_bps=250.0,
    )
    sig_df = pl.DataFrame(
        sig_rows, schema={"date": pl.Date, "code": pl.String, "score": pl.Float64}, orient="row"
    )
    bars_df = pl.DataFrame(
        bar_rows,
        schema={"date": pl.Date, "code": pl.String, "adj_c": pl.Float64, "halted": pl.Int64},
        orient="row",
    )
    sim = simulate_portfolio(sig_df, bars_df, pol, use_dynamic_exposure=False)
    assert sim.delisted_liquidations == 2
    assert sim.delisted_codes == ("A00001", "Z99999")


def test_train_report_records_delisting_and_fold_oof_counts(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """run_train_from_dataset 리포트 JSON과 stdout 로그에 상폐 청산·폴드별 OOF 샘플 수가 기록된다."""
    db = tmp_path / "synth.sqlite"
    create_synthetic_warehouse(db, n_stocks=10, n_etfs=2, n_days=160, seed=77)
    with PitWarehouseReader(db) as reader:
        ds = reader.load_all()

    out_dir = tmp_path / "out"
    rep = cli.run_train_from_dataset(
        ds,
        dataset_digest="b" * 64,
        args=_make_train_args(out_dir, delisting_haircut_bps=150.0),
    )
    captured = capsys.readouterr().out

    # Holdout 봉인 유지 확인
    assert rep["holdoutReport"] is None
    assert rep["oosAuditSummary"]["holdoutSealed"] is True

    # 상폐 청산 및 haircut 필드 확인
    assert rep["delisting_haircut_bps"] == 150.0
    assert rep["oosAuditSummary"]["delistingHaircutBps"] == 150.0
    assert rep["oosAuditSummary"]["delistingHaircutDefaultBps"] == DEFAULT_DELISTING_HAIRCUT_BPS
    assert isinstance(rep["delisted_liquidations"], int)
    assert rep["delisted_liquidations"] >= 0
    assert rep["delisted_codes"] == sorted(set(rep["delisted_codes"]))
    assert rep["oosAuditSummary"]["delistedLiquidations"] == rep["delisted_liquidations"]
    assert rep["oosAuditSummary"]["delistedCodes"] == rep["delisted_codes"]

    # 폴드별 OOF 샘플 수 확인 (WFO + CPCV)
    wfo_counts = rep["fold_oof_counts"]
    assert len(wfo_counts) == len(rep["wfoFolds"])
    assert len(wfo_counts) >= 1
    for item, fold_rep in zip(wfo_counts, rep["wfoFolds"], strict=True):
        assert item["fold_id"] == fold_rep["foldId"]
        assert item["meta_oof_samples"] == fold_rep["oofTrainSamples"]
        assert item["train_samples"] == fold_rep["trainTotalSamples"]
        assert item["test_samples"] == fold_rep["testSamples"]
        assert 0 <= item["meta_oof_samples"] <= item["train_samples"]
        assert item["test_samples"] > 0
        assert isinstance(fold_rep["delistedLiquidations"], int)
        assert fold_rep["delistedCodes"] == sorted(set(fold_rep["delistedCodes"]))

    assert len(rep["cpcv_fold_oof_counts"]) == rep["oosAuditSummary"]["cpcvSplitCount"]
    assert all(c["train_samples"] > 0 and c["test_samples"] > 0 for c in rep["cpcv_fold_oof_counts"])

    # 저장된 .report.json 직렬화 일치 확인
    saved = json.loads(Path(rep["reportPath"]).read_text(encoding="utf-8"))
    assert saved["delisted_liquidations"] == rep["delisted_liquidations"]
    assert saved["delisted_codes"] == rep["delisted_codes"]
    assert saved["delisting_haircut_bps"] == 150.0
    assert saved["fold_oof_counts"] == rep["fold_oof_counts"]

    # stdout 로그 확인
    assert "[alpha-factory] WFO fold=0" in captured
    assert "meta_oof=" in captured
    assert "[alpha-factory] CPCV fold=0" in captured
    assert "상폐 청산" in captured
