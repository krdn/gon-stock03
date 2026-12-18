"""PR #503 Track A 후속 하드닝(N1/m5/n1) · 편향 해소(m1/m3/N3/m4) · 골든 픽스처(m6) 회귀 테스트."""

from __future__ import annotations

import argparse
import ast
import datetime as dt
import json
from pathlib import Path
import sqlite3

import numpy as np
import polars as pl
import pytest

from alpha_factory import cli
from alpha_factory.data import PitWarehouseReader, open_readonly_sqlite
from alpha_factory.models import (
    EnsembleConfig,
    PortfolioPolicyConfig,
    SYMBOLIC_OPERATORS,
    evaluate_symbolic_panel,
    fit_meta_sizer,
    simulate_portfolio,
)
from alpha_factory.validation import compute_dsr_observed, split_holdout_dates
from tests.conftest import create_synthetic_warehouse

_FIXTURE_PATH = Path(__file__).parent / "fixtures" / "symbolic_golden_30.json"
_SRC_ROOT = Path(__file__).resolve().parents[1] / "src"


def _date_range(n: int) -> list[dt.date]:
    start = dt.date(2024, 1, 2)
    return [start + dt.timedelta(days=i) for i in range(n)]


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
        "golden_samples": 40,
        "skip_cpcv_catboost": True,
        "skip_symbolic": True,
        "execution_lag_days": 1,
        "execution_convention": "open_to_open_lag1",
        "delisting_haircut_bps": 0.0,
        "evaluate_holdout": False,
    }
    base.update(overrides)
    return argparse.Namespace(**base)


def test_n1_split_holdout_dates_fail_closed_purge_days() -> None:
    """N1: `purge_days` 생략·None·0(비완화)·bool은 `ValueError`로 Fail-Closed 거부한다."""
    dates = _date_range(200)

    with pytest.raises(ValueError, match="purge_days"):
        split_holdout_dates(dates, holdout_ratio=0.20)
    with pytest.raises(ValueError, match="purge_days"):
        split_holdout_dates(dates, holdout_ratio=0.20, purge_days=None)
    with pytest.raises(ValueError, match="purge_days"):
        split_holdout_dates(dates, holdout_ratio=0.20, purge_days=0)
    with pytest.raises(ValueError, match="purge_days"):
        split_holdout_dates(dates, holdout_ratio=0.20, purge_days=True)  # type: ignore[arg-type]

    dev0, ho0 = split_holdout_dates(
        dates, holdout_ratio=0.20, purge_days=0, allow_relaxed_for_test=True
    )
    assert dev0 + ho0 == dates

    dev12, ho12 = split_holdout_dates(dates, holdout_ratio=0.20, purge_days=12, horizon_days=10)
    assert len(dev12) + len(ho12) + 12 == len(dates)


def test_m5_sqlite_limit_attached_direct_call_fail_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """m5: `SQLITE_LIMIT_ATTACHED` `hasattr` 가드 제거 후 직접 호출 및 실패 시 Fail-Closed 예외."""
    db = tmp_path / "alpha-warehouse.sqlite"
    create_synthetic_warehouse(db, n_stocks=3, n_etfs=1, n_days=10)

    conn = open_readonly_sqlite(db)
    try:
        assert conn.getlimit(sqlite3.SQLITE_LIMIT_ATTACHED) == 0
    finally:
        conn.close()

    monkeypatch.delattr(sqlite3, "SQLITE_LIMIT_ATTACHED")
    with pytest.raises(AttributeError):
        open_readonly_sqlite(db)


def test_n1_no_runtime_assert_in_src() -> None:
    """n1: `ml/alpha-factory/src/**` 내에 `python -O`에서 무력화되는 런타임 `assert`가 0건이다."""
    found: list[str] = []
    for path in sorted(_SRC_ROOT.rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Assert):
                found.append(f"{path.relative_to(_SRC_ROOT)}:{node.lineno}")
    assert found == [], f"런타임 assert 발견: {found}"


def test_m1_meta_labeler_uses_purged_oof_not_in_sample(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """m1: 메타 라벨러가 인-샘플 앙상블 점수가 아니라 Expanding Purged OOF 점수로 학습된다."""
    db = tmp_path / "synth.sqlite"
    create_synthetic_warehouse(db, n_stocks=10, n_etfs=2, n_days=160, seed=31)
    with PitWarehouseReader(db) as reader:
        ds = reader.load_all()

    recorded_scores: list[np.ndarray] = []
    real_fit_meta = fit_meta_sizer

    def _spy_fit_meta(train_panel, train_scores, train_y_meta, **kwargs):
        recorded_scores.append(np.asarray(train_scores, dtype=np.float64).copy())
        return real_fit_meta(train_panel, train_scores, train_y_meta, **kwargs)

    monkeypatch.setattr(cli, "fit_meta_sizer", _spy_fit_meta)
    rep = cli.run_train_from_dataset(
        ds, dataset_digest="a" * 64, args=_make_train_args(tmp_path / "out")
    )

    audit = rep["oosAuditSummary"]
    assert audit["metaLabelerScoreSource"] == "expanding_purged_oof"
    assert audit["metaLabelerFinalOofSamples"] > 0
    assert audit["metaLabelerFinalOofSamples"] < audit["metaLabelerFinalTotalSamples"]

    # 모든 fit_meta_sizer 호출에서 선두 워밍업 구간은 OOF가 없으므로 NaN이어야 함(인-샘플 전량 입력 방지)
    assert len(recorded_scores) >= 2
    for arr in recorded_scores:
        assert np.isnan(arr[:10]).all(), "워밍업 선두 행에 인-샘플 점수가 혼입되었습니다."

    # _build_initial_oof_scores 직접 검증: 워밍업 선두 날짜 제외 및 중복 키 0건
    dates = _date_range(70)
    rng = np.random.default_rng(5)
    rows = []
    for d in dates:
        for c in ("A", "B", "C", "D", "E", "F"):
            f0 = float(rng.normal())
            f1 = float(rng.normal())
            y = float(np.clip(0.5 + 0.1 * f0 + rng.normal(scale=0.1), 0.0, 1.0))
            rows.append((d, c, f0, f1, y))
    panel = pl.DataFrame(
        rows,
        schema={"date": pl.Date, "code": pl.String, "f0": pl.Float64, "f1": pl.Float64, "y": pl.Float64},
        orient="row",
    )
    oof = cli._build_initial_oof_scores(
        panel,
        dates,
        ["f0", "f1"],
        "y",
        ens_cfg=EnsembleConfig(seed=42, n_jobs=1, lgb_n_estimators=20, cb_iterations=20),
        purge_days=7,
        embargo_days=5,
        horizon_days=5,
        n_splits=2,
        include_catboost=False,
    )
    assert oof.height > 0
    assert oof.unique(subset=["date", "code"]).height == oof.height
    assert oof["date"].min() > dates[20]


def test_m3_delisting_liquidation_with_haircut_and_temp_halt_preserved() -> None:
    """m3: 상폐 영구 소실은 강제 청산(+비용·헤어컷·현금 귀속), 일시적 halted=1은 동결 유지."""
    dates = _date_range(8)
    pol = PortfolioPolicyConfig(
        tranches=1,
        top_k=1,
        max_weight=1.0,
        no_trade_buffer_bps=5000.0,  # 거대한 버퍼에도 상폐는 반드시 강제 청산
        sell_tax_bps=20.0,
        roundtrip_cost_bps=30.0,  # buy=5bps, sell=25bps
        execution_convention="close_to_close_lag1",
        delisting_haircut_bps=500.0,  # 5% 추가 헤어컷
    )

    # Case A: A는 day 2까지 존재 후 영구 소실(상폐), B는 day 7까지 존재
    sig_rows = []
    for d in dates:
        sig_rows.append((d, "A", 10.0))  # A가 계속 1위 스코어여도 상폐 시 청산되어야 함
        sig_rows.append((d, "B", -1.0))
    sig_df = pl.DataFrame(
        sig_rows, schema={"date": pl.Date, "code": pl.String, "score": pl.Float64}, orient="row"
    )
    bar_rows = []
    for i, d in enumerate(dates):
        if i <= 2:
            bar_rows.append((d, "A", 100.0, 0))
        bar_rows.append((d, "B", 110.0 if i >= 5 else 100.0, 0))
    bars_df = pl.DataFrame(
        bar_rows,
        schema={"date": pl.Date, "code": pl.String, "adj_c": pl.Float64, "halted": pl.Int64},
        orient="row",
    )

    sim = simulate_portfolio(sig_df, bars_df, pol, use_dynamic_exposure=False)
    assert sim.delisted_liquidations == 1
    assert sim.delisted_codes == ("A",)
    # day 0 (exec=day 1, exit=day 2): A 매수 (buy=5bps)
    assert sim.exposure[0] == pytest.approx(1.0, abs=1e-12)
    assert sim.costs[0] == pytest.approx(0.0005, abs=1e-12)
    # day 1 (exec=day 2 = A 마지막 봉): A 강제 청산 (sell=25bps, haircut=500bps) → 현금화
    assert sim.exposure[1] == pytest.approx(0.0, abs=1e-12)
    assert sim.costs[1] == pytest.approx(0.0025, abs=1e-12)
    assert sim.gross_returns[1] == pytest.approx(-0.05, abs=1e-12)
    assert sim.net_returns[1] == pytest.approx(-0.0525, abs=1e-12)
    # day 2 (exec=day 3): A 재매수 차단 (현금 유지), day 3 (exec=day 4, exit=day 5): A 제외 후 생존 종목 B(+10%) 매수
    assert sim.exposure[2] == pytest.approx(0.0, abs=1e-12)
    assert sim.exposure[3] == pytest.approx(1.0, abs=1e-12)
    assert sim.costs[3] == pytest.approx(0.0005, abs=1e-12)
    assert sim.gross_returns[3] == pytest.approx(0.10, abs=1e-12)

    # Case B: A가 마지막 봉(day 2)에서 halted=1인 채 상폐 → 여전히 강제 청산
    bar_rows_halted_delist = [
        (d, c, px, 1 if (c == "A" and i == 2) else h)
        for d, c, px, h in bar_rows
        for i in [dates.index(d)]
    ]
    bars_hd = pl.DataFrame(
        bar_rows_halted_delist,
        schema={"date": pl.Date, "code": pl.String, "adj_c": pl.Float64, "halted": pl.Int64},
        orient="row",
    )
    sim_hd = simulate_portfolio(sig_df, bars_hd, pol, use_dynamic_exposure=False)
    assert sim_hd.delisted_liquidations == 1
    assert sim_hd.exposure[1] == pytest.approx(0.0, abs=1e-12)

    # Case C: A가 day 2~3만 일시적 halted=1이고 day 4~7 재개 → 동결 유지 (청산 0건)
    bar_rows_temp = []
    for i, d in enumerate(dates):
        bar_rows_temp.append((d, "A", 100.0, 1 if i in (2, 3) else 0))
        bar_rows_temp.append((d, "B", 100.0, 0))
    bars_temp = pl.DataFrame(
        bar_rows_temp,
        schema={"date": pl.Date, "code": pl.String, "adj_c": pl.Float64, "halted": pl.Int64},
        orient="row",
    )
    sim_temp = simulate_portfolio(sig_df, bars_temp, pol, use_dynamic_exposure=False)
    assert sim_temp.delisted_liquidations == 0
    assert np.all(sim_temp.exposure >= 0.99)

    # Case D: 잘못된 delisting_haircut_bps 거부
    for bad in (-1.0, 10001.0, float("nan")):
        with pytest.raises(ValueError, match="delisting_haircut_bps"):
            simulate_portfolio(sig_df, bars_df, pol, delisting_haircut_bps=bad, use_dynamic_exposure=False)


def test_n3_execution_convention_open_to_open_vs_close_to_close() -> None:
    """N3: 기본 `open_to_open_lag1` (`adj_o[t+2]/adj_o[t+1]-1`) vs `close_to_close_lag1` 및 결측 거부."""
    assert PortfolioPolicyConfig().execution_convention == "open_to_open_lag1"
    dates = _date_range(5)
    sig_df = pl.DataFrame({"date": dates, "code": ["A"] * 5, "score": [1.0] * 5})
    bars_df = pl.DataFrame(
        {
            "date": dates,
            "code": ["A"] * 5,
            "adj_o": [100.0, 100.0, 120.0, 120.0, 120.0],  # t=1->2: +20%
            "adj_c": [100.0, 100.0, 90.0, 90.0, 90.0],  # t=1->2: -10%
            "halted": [0] * 5,
        }
    )
    pol = PortfolioPolicyConfig(
        tranches=1,
        top_k=1,
        max_weight=1.0,
        no_trade_buffer_bps=0.0,
        sell_tax_bps=0.0,
        roundtrip_cost_bps=0.0,
    )

    sim_open = simulate_portfolio(sig_df, bars_df, pol, use_dynamic_exposure=False)
    assert sim_open.net_returns[0] == pytest.approx(0.20, abs=1e-12)

    sim_close = simulate_portfolio(
        sig_df, bars_df, pol, execution_convention="close_to_close_lag1", use_dynamic_exposure=False
    )
    assert sim_close.net_returns[0] == pytest.approx(-0.10, abs=1e-12)

    with pytest.raises(ValueError, match="adj_o"):
        simulate_portfolio(sig_df, bars_df.drop("adj_o"), pol, use_dynamic_exposure=False)

    with pytest.raises(ValueError, match="execution_convention"):
        simulate_portfolio(
            sig_df,
            bars_df,
            pol,
            execution_convention="invalid_mode",  # type: ignore[arg-type]
            use_dynamic_exposure=False,
        )


def test_m4_skip_symbolic_sets_n_trials_5_and_dev_val_oos_naming(tmp_path: Path) -> None:
    """m4: `--skip-symbolic` 시 `n_trials=5`, 심볼릭 탐색은 `dev_val_oos` 명칭을 명확히 기록한다."""
    parser = cli.build_parser()
    parsed_default = parser.parse_args(["train", "--track", "krx_stock_s", "--out-dir", str(tmp_path)])
    assert parsed_default.skip_symbolic is False
    assert parsed_default.execution_convention == "open_to_open_lag1"

    parsed_skip = parser.parse_args(
        ["train", "--track", "krx_stock_s", "--out-dir", str(tmp_path), "--skip-symbolic"]
    )
    assert parsed_skip.skip_symbolic is True

    db = tmp_path / "synth.sqlite"
    create_synthetic_warehouse(db, n_stocks=10, n_etfs=2, n_days=160, seed=41)
    with PitWarehouseReader(db) as reader:
        ds = reader.load_all()

    rep_skip = cli.run_train_from_dataset(
        ds, dataset_digest="b" * 64, args=_make_train_args(tmp_path / "skip", skip_symbolic=True)
    )
    assert rep_skip["executionConvention"] == "open_to_open_lag1"
    assert rep_skip["oosAuditSummary"]["executionConvention"] == "open_to_open_lag1"
    assert rep_skip["oosAuditSummary"]["nTrials"] == 5
    assert rep_skip["oosAuditSummary"]["nTrialsBreakdown"]["symbolicMinerDevVal"] == 0
    assert rep_skip["oosAuditSummary"]["symbolicAlphasSelected"] == 0
    assert rep_skip["symbolicMining"]["skipped"] is True
    assert rep_skip["symbolicMining"]["evalSplitScope"] == "dev_val_oos"
    assert "bestDevValRankIc" in rep_skip["symbolicMining"]
    assert "bestDevValIcir" in rep_skip["symbolicMining"]

    rep_with = cli.run_train_from_dataset(
        ds,
        dataset_digest="b" * 64,
        args=_make_train_args(
            tmp_path / "with_sym",
            skip_symbolic=False,
            execution_convention="close_to_close_lag1",
        ),
    )
    assert rep_with["executionConvention"] == "close_to_close_lag1"
    assert rep_with["symbolicMining"]["skipped"] is False
    assert rep_with["symbolicMining"]["evalSplitScope"] == "dev_val_oos"
    assert rep_with["symbolicMining"]["nTrials"] > 0
    assert rep_with["oosAuditSummary"]["nTrials"] == 5 + rep_with["symbolicMining"]["nTrials"]


def test_m6_symbolic_and_dsr_golden_fixture() -> None:
    """m6: 교차 언어 심볼릭/DSR 골든 픽스처(<=50KB, 33종 연산자 전수)를 Python 평가기와 대조한다."""
    assert _FIXTURE_PATH.exists(), f"골든 픽스처 없음: {_FIXTURE_PATH}"
    assert _FIXTURE_PATH.stat().st_size <= 50 * 1024

    fixture = json.loads(_FIXTURE_PATH.read_text(encoding="utf-8"))
    tol = float(fixture["tolerance"])
    assert tol <= 1e-12

    pi = fixture["panelInput"]
    dates = [dt.date.fromisoformat(s) for s in pi["dates"]]
    codes = list(pi["codes"])
    rows = []
    for di, d in enumerate(dates):
        for c in codes:
            rows.append((d, c, pi["features"]["f_a"][c][di], pi["features"]["f_b"][c][di]))
    panel = pl.DataFrame(
        rows,
        schema={"date": pl.Date, "code": pl.String, "f_a": pl.Float64, "f_b": pl.Float64},
        orient="row",
    )

    expressions = fixture["expressions"]
    covered_ids = {e["id"] for e in expressions}
    assert set(SYMBOLIC_OPERATORS).issubset(covered_ids)

    specs = [{"id": e["id"], "ast": e["ast"]} for e in expressions]
    out_df = evaluate_symbolic_panel(panel, specs)
    sample_dates = [dates[i] for i in fixture["sampleDateIndices"]]

    for expr in expressions:
        eid = expr["id"]
        if expr["scope"] == "series":
            actual = out_df.filter(pl.col("code") == "A").sort("date")[eid].to_list()
            expected = expr["expectedSeriesA"]
            assert len(actual) == len(expected) == len(dates)
            non_null = 0
            for a, b in zip(actual, expected, strict=True):
                if b is None:
                    assert a is None, f"{eid}: expected None, got {a}"
                else:
                    assert a is not None, f"{eid}: expected {b}, got None"
                    assert abs(float(a) - float(b)) <= tol, f"{eid}: |{a}-{b}| > {tol}"
                    non_null += 1
            assert non_null >= 4, f"{eid}: 유효 골든 값 부족 ({non_null})"
        else:
            for c in codes:
                actual = (
                    out_df.filter((pl.col("code") == c) & pl.col("date").is_in(sample_dates))
                    .sort("date")[eid]
                    .to_list()
                )
                expected = expr["expectedSampleByCode"][c]
                assert len(actual) == len(expected)
                for a, b in zip(actual, expected, strict=True):
                    if b is None:
                        assert a is None, f"{eid}[{c}]: expected None, got {a}"
                    else:
                        assert a is not None, f"{eid}[{c}]: expected {b}, got None"
                        assert abs(float(a) - float(b)) <= tol, f"{eid}[{c}]: |{a}-{b}| > {tol}"

    dsr_rets = np.asarray(fixture["dsrInput"]["returns"], dtype=np.float64)
    for case in fixture["dsrCases"]:
        actual_dsr = compute_dsr_observed(
            dsr_rets,
            n_trials=int(case["nTrials"]),
            trials_variance_daily=case["trialsVarianceDaily"],
        )
        for k, exp_v in case["expected"].items():
            act_v = actual_dsr[k]
            if isinstance(exp_v, float):
                assert abs(float(act_v) - exp_v) <= 1e-12, f"{case['id']}.{k}: |{act_v}-{exp_v}| > 1e-12"
            else:
                assert act_v == exp_v
