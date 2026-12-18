"""Look-Ahead 자동 파괴 테스트 (비트 단위 max_abs_diff == 0.0 불변 검증)."""

from __future__ import annotations

from pathlib import Path
import shutil
import sqlite3

import numpy as np
import polars as pl
import pytest

from alpha_factory.data import PitWarehouseReader
from alpha_factory.features import build_features, get_feature_names
from alpha_factory.features.pipeline import NormalizeMode
from tests.conftest import create_synthetic_warehouse


def _extract_matrix_at_date(df: pl.DataFrame, date_iso: str) -> tuple[list[str], np.ndarray]:
    sub = df.filter(pl.col("date").cast(pl.String) == date_iso).sort("code")
    codes = sub["code"].to_list()
    mat = sub.select(get_feature_names()).to_numpy()
    return codes, mat


def _assert_bitwise_zero_diff(orig: np.ndarray, perturbed: np.ndarray, feature_names: list[str]) -> None:
    assert orig.shape == perturbed.shape
    nan_orig = np.isnan(orig)
    nan_pert = np.isnan(perturbed)
    if not np.array_equal(nan_orig, nan_pert):
        bad_cols = [
            feature_names[j]
            for j in range(len(feature_names))
            if not np.array_equal(nan_orig[:, j], nan_pert[:, j])
        ]
        pytest.fail(f"결측(NaN) 마스크 불일치 피처 (Look-Ahead 의심): {bad_cols[:15]}")

    both_valid = ~nan_orig
    if np.any(both_valid):
        diffs = np.abs(orig[both_valid] - perturbed[both_valid])
        max_diff = float(np.max(diffs))
        if max_diff != 0.0:
            col_diffs = np.max(np.where(both_valid, np.abs(orig - perturbed), 0.0), axis=0)
            bad = [
                (feature_names[j], float(col_diffs[j]))
                for j in range(len(feature_names))
                if col_diffs[j] != 0.0
            ]
            pytest.fail(f"비트 단위 0.0 오차 위반 (max_diff={max_diff}): {bad[:15]}")


@pytest.mark.parametrize("normalize", ["rank", "zscore", "none"])
def test_adversarial_future_perturbation_bitwise_invariant(
    tmp_path: Path, normalize: NormalizeMode
) -> None:
    """t_cut + 1 .. T 구간의 모든 테이블을 극단 난수로 교란해도 t_cut 피처는 0.0 오차 불변."""
    orig_db = tmp_path / "orig.sqlite"
    pert_db = tmp_path / "perturbed.sqlite"
    dates, stock_codes, etf_codes = create_synthetic_warehouse(
        orig_db, n_stocks=12, n_etfs=4, n_days=400, seed=123
    )
    t_cut = dates[300]  # 252일 모멘텀·거시 Z-score·ETF 그래프·재무 모두 활성화된 시점
    shutil.copy2(orig_db, pert_db)

    # 미래 구간 극단 교란 (×1000, 부호 반전, 거대 상수, NULL/반전)
    rng = np.random.default_rng(999)
    conn = sqlite3.connect(pert_db)
    conn.execute(
        """
        UPDATE pit_daily_bars_dual
        SET raw_o = raw_o * 1000.0 + 77777.0,
            raw_h = raw_h * 1500.0 + 99999.0,
            raw_l = raw_l * 500.0 + 11111.0,
            raw_c = raw_c * 1200.0 + 55555.0,
            raw_v = raw_v * 999.0,
            adj_o = adj_o * 1000.0 + 77777.0,
            adj_h = adj_h * 1500.0 + 99999.0,
            adj_l = adj_l * 500.0 + 11111.0,
            adj_c = adj_c * 1200.0 + 55555.0,
            adj_v = adj_v * 999.0,
            halted = CASE WHEN halted = 0 THEN 1 ELSE 0 END
        WHERE date > ?
        """,
        (t_cut,),
    )
    conn.execute(
        """
        UPDATE pit_investor_flows
        SET foreign_net_krw = -foreign_net_krw * 1000.0,
            inst_net_krw = -inst_net_krw * 1000.0,
            pension_net_krw = 1e15,
            retail_net_krw = -1e15,
            program_net_krw = -program_net_krw * 5000.0,
            foreign_exhaust_pct = 99.99
        WHERE date > ?
        """,
        (t_cut,),
    )
    # pit_fundamentals는 filing_date >= t_cut (당일 포함!) 전부 교란 + 신규 삽입
    conn.execute(
        """
        UPDATE pit_fundamentals
        SET per = -9999.0, pbr = 0.0001, roe = 500.0, eps_growth = -999.0, revenue_growth = 999.0
        WHERE filing_date >= ?
        """,
        (t_cut,),
    )
    for code in stock_codes:
        conn.execute(
            "INSERT OR REPLACE INTO pit_fundamentals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (code, t_cut, "SAME_DAY_LEAK", 0.01, 0.01, 99.0, 99.0, 99.0, "pert"),
        )
    # pit_macro_daily는 available_date > t_cut 전부 교란
    conn.execute(
        "UPDATE pit_macro_daily SET value = value * 1000.0 + 123456.0 WHERE available_date > ?",
        (t_cut,),
    )
    # pit_etf_graph는 as_of_date > t_cut 극단 가중치 신규 스냅샷 삽입
    future_snap = dates[301]
    for code in stock_codes:
        conn.execute(
            "INSERT OR REPLACE INTO pit_etf_graph VALUES (?, ?, ?, ?, ?)",
            (future_snap, etf_codes[0], code, float(rng.uniform(0.01, 100.0)), "pert"),
        )
    # pit_microstructure_daily는 date > t_cut 전부 교란
    conn.execute(
        """
        UPDATE pit_microstructure_daily
        SET open30_ret = -0.99, vwap_dev = 99.0, cttr_mean = 9999.0,
            obi_close = -1.0, buy_volume_ratio = 0.0
        WHERE date > ?
        """,
        (t_cut,),
    )
    # 미래 분기 멤버십 삭제/변조
    conn.execute("DELETE FROM pit_universe_membership WHERE as_of_quarter > '2025Q1' AND code = ?", (stock_codes[0],))
    conn.commit()
    conn.close()

    with PitWarehouseReader(orig_db) as r_orig:
        ds_orig = r_orig.load_all()
    with PitWarehouseReader(pert_db) as r_pert:
        ds_pert = r_pert.load_all()

    x_orig_df = build_features(ds_orig, track="krx_stock_s", normalize=normalize)
    x_pert_df = build_features(ds_pert, track="krx_stock_s", normalize=normalize)

    codes_o, mat_o = _extract_matrix_at_date(x_orig_df, t_cut)
    codes_p, mat_p = _extract_matrix_at_date(x_pert_df, t_cut)
    assert codes_o == codes_p == stock_codes
    # 실제로 대부분 피처가 유효(non-NaN)한지 확인(전량 NaN 허위 통과 방지)
    valid_ratio = float(np.mean(~np.isnan(mat_o)))
    assert valid_ratio > 0.90, f"유효 피처 비율이 너무 낮습니다: {valid_ratio:.3f}"

    _assert_bitwise_zero_diff(mat_o, mat_p, get_feature_names())


def test_future_truncation_bitwise_invariant(tmp_path: Path) -> None:
    """t_cut 이후 행을 DB에서 완전히 삭제해도 t_cut 피처가 0.0 오차 불변이어야 한다."""
    full_db = tmp_path / "full.sqlite"
    trunc_db = tmp_path / "trunc.sqlite"
    dates, stock_codes, _ = create_synthetic_warehouse(full_db, n_stocks=10, n_etfs=3, n_days=360, seed=7)
    t_cut = dates[290]
    shutil.copy2(full_db, trunc_db)

    conn = sqlite3.connect(trunc_db)
    conn.execute("DELETE FROM pit_daily_bars_dual WHERE date > ?", (t_cut,))
    conn.execute("DELETE FROM pit_investor_flows WHERE date > ?", (t_cut,))
    conn.execute("DELETE FROM pit_fundamentals WHERE filing_date >= ?", (t_cut,))
    conn.execute("DELETE FROM pit_macro_daily WHERE available_date > ?", (t_cut,))
    conn.execute("DELETE FROM pit_etf_graph WHERE as_of_date > ?", (t_cut,))
    conn.execute("DELETE FROM pit_microstructure_daily WHERE date > ?", (t_cut,))
    conn.commit()
    conn.close()

    with PitWarehouseReader(full_db) as r_full:
        df_full = build_features(r_full.load_all(), track="krx_stock_s", normalize="rank")
    with PitWarehouseReader(trunc_db) as r_trunc:
        df_trunc = build_features(r_trunc.load_all(), track="krx_stock_s", normalize="rank")

    codes_f, mat_f = _extract_matrix_at_date(df_full, t_cut)
    codes_t, mat_t = _extract_matrix_at_date(df_trunc, t_cut)
    assert codes_f == codes_t == stock_codes
    _assert_bitwise_zero_diff(mat_f, mat_t, get_feature_names())


def test_fundamentals_strict_filing_date_boundary(tmp_path: Path) -> None:
    """filing_date == t_cut 및 t_cut+1은 배제하고 filing_date < t_cut만 반영한다."""
    db = tmp_path / "fund.sqlite"
    dates, stock_codes, _ = create_synthetic_warehouse(
        db, n_stocks=4, n_etfs=2, n_days=60, include_fundamentals=False
    )
    code = stock_codes[0]
    d_prev, d_cut, d_next = dates[30], dates[31], dates[32]

    conn = sqlite3.connect(db)
    conn.execute(
        "INSERT INTO pit_fundamentals VALUES (?, ?, 'P1', 10.0, 2.0, 0.15, 0.10, 0.05, 't')",
        (code, d_prev),
    )
    conn.execute(
        "INSERT INTO pit_fundamentals VALUES (?, ?, 'P2', 5.0, 1.0, 0.99, 0.99, 0.99, 't')",
        (code, d_cut),
    )
    conn.execute(
        "INSERT INTO pit_fundamentals VALUES (?, ?, 'P3', 2.0, 0.5, -0.50, -0.50, -0.50, 't')",
        (code, d_next),
    )
    conn.commit()
    conn.close()

    with PitWarehouseReader(db) as reader:
        # 로더 자체도 filing_date < as_of_date 강제
        f_cut = reader.load_fundamentals(as_of_date=d_cut)
        assert f_cut.height == 1
        assert f_cut["fiscal_period"][0] == "P1"

        df = build_features(reader.load_all(), track="krx_stock_s", normalize="none")

    sub = df.filter(pl.col("code") == code).sort("date")
    row_prev = sub.filter(pl.col("date").cast(pl.String) == d_prev)
    row_cut = sub.filter(pl.col("date").cast(pl.String) == d_cut)
    row_next = sub.filter(pl.col("date").cast(pl.String) == d_next)

    # d_prev 당일에는 P1(filing_date == d_prev) 미반영
    assert row_prev["fn_roe"][0] is None
    # d_cut에는 P1만 반영(P2는 filing_date == d_cut이므로 배제)
    assert row_cut["fn_roe"][0] == pytest.approx(0.15)
    assert row_cut["fn_earnings_yield"][0] == pytest.approx(0.10)
    # d_next에는 P2 반영
    assert row_next["fn_roe"][0] == pytest.approx(0.99)


def test_macro_available_date_boundary_for_dgs10_and_dexkous(tmp_path: Path) -> None:
    """DGS10/DEXKOUS는 관측일 date가 아니라 available_date <= t_cut 기준으로만 반영된다."""
    db = tmp_path / "macro.sqlite"
    dates, stock_codes, _ = create_synthetic_warehouse(db, n_stocks=4, n_etfs=2, n_days=40)
    t_prev, t_cut, t_next = dates[20], dates[21], dates[22]

    conn = sqlite3.connect(db)
    conn.execute("DELETE FROM pit_macro_daily")
    # 관측일은 t_prev이지만 공개일(available_date)은 t_next인 스파이크
    conn.execute(
        "INSERT INTO pit_macro_daily VALUES (?, ?, 'DGS10', 4.0, 't')",
        (dates[19], t_prev),
    )
    conn.execute(
        "INSERT INTO pit_macro_daily VALUES (?, ?, 'DGS10', 99.0, 't')",
        (t_prev, t_next),
    )
    # DEXKOUS 동일 available_date 중복 시 최신 관측일 선택
    conn.execute(
        "INSERT INTO pit_macro_daily VALUES (?, ?, 'DEXKOUS', 1000.0, 't')",
        (dates[18], t_prev),
    )
    conn.execute(
        "INSERT INTO pit_macro_daily VALUES (?, ?, 'DEXKOUS', 1100.0, 't')",
        (dates[19], t_cut),
    )
    conn.execute(
        "INSERT INTO pit_macro_daily VALUES (?, ?, 'DEXKOUS', 1200.0, 't')",
        (t_prev, t_cut),
    )
    conn.commit()
    conn.close()

    with PitWarehouseReader(db) as reader:
        df = build_features(reader.load_all(), track="krx_stock_s", normalize="none")

    code = stock_codes[0]
    row_cut = df.filter((pl.col("code") == code) & (pl.col("date").cast(pl.String) == t_cut))
    row_next = df.filter((pl.col("code") == code) & (pl.col("date").cast(pl.String) == t_next))

    # t_cut에는 DGS10=99.0 미반영 (4.0 유지 → chg_1d == 0.0)
    assert row_cut["mc_dgs10_chg_1d"][0] == pytest.approx(0.0)
    # t_next에 비로소 99.0 반영 → chg_1d == 95.0
    assert row_next["mc_dgs10_chg_1d"][0] == pytest.approx(95.0)
    # DEXKOUS t_cut에 1100과 1200 중 최신 관측일 1200 선택 → (1200-1000)/1000 = 0.2
    assert row_cut["mc_dexkous_chg_1d"][0] == pytest.approx(0.2)


def test_etf_graph_no_retroactive_snapshot(tmp_path: Path) -> None:
    """ETF 그래프 스냅샷 이전 과거 구간은 모두 null이고, 미래 스냅샷은 소급되지 않는다."""
    db = tmp_path / "etf.sqlite"
    dates, stock_codes, etf_codes = create_synthetic_warehouse(
        db, n_stocks=4, n_etfs=2, n_days=40, include_etf_graph=False
    )
    snap_date = dates[25]
    conn = sqlite3.connect(db)
    for c in stock_codes:
        conn.execute(
            "INSERT INTO pit_etf_graph VALUES (?, ?, ?, 0.25, 't')",
            (snap_date, etf_codes[0], c),
        )
    conn.commit()
    conn.close()

    with PitWarehouseReader(db) as reader:
        df = build_features(reader.load_all(), track="krx_stock_s", normalize="none")

    before = df.filter(pl.col("date").cast(pl.String) < snap_date)
    on_snap = df.filter(pl.col("date").cast(pl.String) == snap_date)

    assert before["gr_etf_peer_ret_1d"].is_null().all()
    assert before["gr_etf_membership_count"].is_null().all()
    assert on_snap["gr_etf_peer_ret_1d"].is_not_null().all()
    assert (on_snap["gr_etf_membership_count"] == 1.0).all()


def test_fundamentals_fiscal_period_order_and_stale_amendment_guard(tmp_path: Path) -> None:
    """동일 접수일 FY>Q1 정렬과 최신 분기 이후 접수된 과거 분기 정정공시 무시(인과적)를 검증한다."""
    db = tmp_path / "fund_amend.sqlite"
    dates, stock_codes, _ = create_synthetic_warehouse(
        db, n_stocks=4, n_etfs=2, n_days=60, include_fundamentals=False
    )
    code = stock_codes[0]
    d1, d2, d3, d4, d5 = dates[20], dates[21], dates[25], dates[26], dates[30]

    conn = sqlite3.connect(db)
    # 동일 접수일 d1에 2024Q1과 2024FY가 공존하면 2024FY가 선택되어야 함
    conn.execute(
        "INSERT INTO pit_fundamentals VALUES (?, ?, '2024Q1', 20.0, 4.0, 0.05, 0.01, 0.01, 't')",
        (code, d1),
    )
    conn.execute(
        "INSERT INTO pit_fundamentals VALUES (?, ?, '2024FY', 10.0, 2.0, 0.15, 0.10, 0.05, 't')",
        (code, d1),
    )
    # d3에 과거 분기(2023FY) 정정공시가 뒤늦게 접수되어도 2024FY를 덮어쓰면 안 됨
    conn.execute(
        "INSERT INTO pit_fundamentals VALUES (?, ?, '2023FY', 50.0, 10.0, -0.99, -0.50, -0.50, 't')",
        (code, d3),
    )
    # d5에 동일 최신 분기(2024FY) 정정공시가 접수되면 다음날부터 반영되어야 함
    conn.execute(
        "INSERT INTO pit_fundamentals VALUES (?, ?, '2024FY', 8.0, 1.6, 0.20, 0.12, 0.06, 't')",
        (code, d5),
    )
    conn.commit()
    conn.close()

    with PitWarehouseReader(db) as reader:
        df = build_features(reader.load_all(), track="krx_stock_s", normalize="none")

    sub = df.filter(pl.col("code") == code)
    # d2 (> d1): 2024FY(roe=0.15, ey=0.10, by=0.50) 반영
    r_d2 = sub.filter(pl.col("date").cast(pl.String) == d2)
    assert r_d2["fn_roe"][0] == pytest.approx(0.15)
    assert r_d2["fn_earnings_yield"][0] == pytest.approx(0.10)
    assert r_d2["fn_book_yield"][0] == pytest.approx(0.50)
    # d4 (> d3): 과거 2023FY(-0.99) 정정은 무시되고 2024FY(0.15) 유지
    r_d4 = sub.filter(pl.col("date").cast(pl.String) == d4)
    assert r_d4["fn_roe"][0] == pytest.approx(0.15)
    # d5 (== d5): 당일 정정공시 미반영(0.15 유지), dates[31]에 반영(0.20)
    r_d5 = sub.filter(pl.col("date").cast(pl.String) == d5)
    assert r_d5["fn_roe"][0] == pytest.approx(0.15)
    r_d6 = sub.filter(pl.col("date").cast(pl.String) == dates[31])
    assert r_d6["fn_roe"][0] == pytest.approx(0.20)
