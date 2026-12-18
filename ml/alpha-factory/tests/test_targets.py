"""비용·위험 조정 타깃(y_rank, y_meta, y_meta_ret) 단위 테스트."""

from __future__ import annotations

from pathlib import Path

import polars as pl
import pytest

from alpha_factory.data import PitWarehouseReader
from alpha_factory.labels import HORIZONS, TRACK_ROUNDTRIP_COST, build_targets
from tests.conftest import create_synthetic_warehouse


def test_target_ranges_and_tail_nulls(tmp_path: Path) -> None:
    db = tmp_path / "targets.sqlite"
    create_synthetic_warehouse(db, n_stocks=8, n_etfs=3, n_days=80)

    with PitWarehouseReader(db) as reader:
        ds = reader.load_all()

    t_df = build_targets(ds.bars, ds.membership, track="krx_stock_s", entry_mode="close_t")
    assert t_df.select(["date", "code"]).equals(t_df.select(["date", "code"]).sort(["date", "code"]))

    for h in HORIZONS:
        r_vals = t_df[f"y_rank_{h}d"].drop_nulls()
        assert r_vals.len() > 0
        assert float(r_vals.min()) >= 0.0
        assert float(r_vals.max()) <= 1.0

        m_vals = set(t_df[f"y_meta_{h}d"].drop_nulls().to_list())
        assert m_vals.issubset({0.0, 1.0})

        # 각 종목의 마지막 H거래일은 반드시 null
        for _, grp in t_df.sort(["code", "date"]).group_by("code", maintain_order=True):
            tail = grp.tail(h)
            assert tail[f"y_rank_{h}d"].is_null().all()
            assert tail[f"y_meta_{h}d"].is_null().all()
            assert tail[f"y_meta_ret_{h}d"].is_null().all()


def test_open_t1_tail_nulls(tmp_path: Path) -> None:
    db = tmp_path / "targets-open.sqlite"
    create_synthetic_warehouse(db, n_stocks=4, n_etfs=2, n_days=60)

    with PitWarehouseReader(db) as reader:
        ds = reader.load_all()

    t_df = build_targets(ds.bars, ds.membership, track="krx_stock_s", horizons=(5,), entry_mode="open_t1")
    for _, grp in t_df.sort(["code", "date"]).group_by("code", maintain_order=True):
        assert grp.tail(6)["y_rank_5d"].is_null().all()
        assert grp.tail(6)["y_meta_5d"].is_null().all()


def test_track_cost_deduction_exact() -> None:
    """동일한 직선 상승 시계열에서 트랙별 왕복 마찰(0.0035 vs 0.0010) 차이가 정확히 반영된다."""
    import datetime as dt

    n = 40
    dates = [dt.date(2025, 1, 2) + dt.timedelta(days=i) for i in range(n)]
    # 매일 +0.04% 완만 상승 → 5일 누적 약 +0.20016% (0.0010 초과, 0.0035 미만)
    prices = [10000.0 * (1.0004**i) for i in range(n)]
    bars = pl.DataFrame(
        {
            "code": ["A"] * n,
            "date": dates,
            "adj_o": prices,
            "adj_h": [p * 1.0001 for p in prices],
            "adj_l": [p * 0.9999 for p in prices],
            "adj_c": prices,
            "halted": [0] * n,
        }
    )
    mem_s = pl.DataFrame({"as_of_quarter": ["2025Q1"], "code": ["A"], "track": ["krx_stock_s"]})
    mem_e = pl.DataFrame({"as_of_quarter": ["2025Q1"], "code": ["A"], "track": ["krx_etf_e"]})

    res_s = build_targets(bars, mem_s, track="krx_stock_s", horizons=(5,), k_up=10.0, k_dn=10.0)
    res_e = build_targets(bars, mem_e, track="krx_etf_e", horizons=(5,), k_up=10.0, k_dn=10.0)

    idx = 25
    ret_s = float(res_s["y_meta_ret_5d"][idx])
    ret_e = float(res_e["y_meta_ret_5d"][idx])
    expected_diff = TRACK_ROUNDTRIP_COST["krx_stock_s"] - TRACK_ROUNDTRIP_COST["krx_etf_e"]
    assert (ret_e - ret_s) == pytest.approx(expected_diff, abs=1e-12)
    assert res_s["y_meta_5d"][idx] == 0.0  # 0.20% - 0.35% < 0
    assert res_e["y_meta_5d"][idx] == 1.0  # 0.20% - 0.10% > 0


def test_triple_barrier_upper_lower_and_same_day_tie() -> None:
    """상한·하한 터치 및 동시 터치 시 보수적 하한 판정을 검증한다."""
    import datetime as dt
    import math

    n = 35
    dates = [dt.date(2025, 1, 2) + dt.timedelta(days=i) for i in range(n)]
    # 변동성 = 0 → vol_min=0.01 적용, H=4 → sigma_h=0.02, k_up=k_dn=1.5 → ±0.03
    base = [100.0] * n
    hi = [100.0] * n
    lo = [100.0] * n
    # t=22 기준 t+2=24에 상한 터치(+4%)
    hi[24] = 104.0
    # t=25 기준 t+1=26에 상한(+4%)과 하한(-4%) 동시 터치 → 보수적 하한(-3%)
    hi[26] = 104.0
    lo[26] = 96.0
    # t=27 기준 t+2=29에 하한 터치(-5%)
    lo[29] = 95.0

    bars = pl.DataFrame(
        {
            "code": ["A"] * n,
            "date": dates,
            "adj_o": base,
            "adj_h": hi,
            "adj_l": lo,
            "adj_c": base,
            "halted": [0] * n,
        }
    )
    mem = pl.DataFrame({"as_of_quarter": ["2025Q1"], "code": ["A"], "track": ["krx_etf_e"]})
    cost = 0.0010
    res = build_targets(
        bars, mem, track="krx_etf_e", horizons=(4,), k_up=1.5, k_dn=1.5, vol_min=0.01, roundtrip_cost=cost
    )
    expected_up = 1.5 * 0.01 * math.sqrt(4.0) - cost
    expected_dn = -1.5 * 0.01 * math.sqrt(4.0) - cost

    assert float(res["y_meta_ret_4d"][22]) == pytest.approx(expected_up, abs=1e-12)
    assert float(res["y_meta_4d"][22]) == 1.0
    assert float(res["y_meta_ret_4d"][25]) == pytest.approx(expected_dn, abs=1e-12)
    assert float(res["y_meta_4d"][25]) == 0.0
    assert float(res["y_meta_ret_4d"][27]) == pytest.approx(expected_dn, abs=1e-12)
    assert float(res["y_meta_4d"][27]) == 0.0


def test_open_t1_triple_barrier_includes_entry_day_intraday() -> None:
    """open_t1 모드에서 진입일(t+1) 장중 고저 터치를 포함해 판정한다."""
    import datetime as dt
    import math

    n = 35
    dates = [dt.date(2025, 1, 2) + dt.timedelta(days=i) for i in range(n)]
    base = [100.0] * n
    hi = [100.0] * n
    lo = [100.0] * n
    # t=22 기준 진입일 t+1=23 시가 100 진입 후 같은 날 장중 +5% 급등 → 상한(+3%) 터치
    hi[23] = 105.0
    # t=26 기준 진입일 t+1=27 장중 상·하한 동시 터치 → 보수적 하한(-3%)
    hi[27] = 105.0
    lo[27] = 95.0

    bars = pl.DataFrame(
        {
            "code": ["A"] * n,
            "date": dates,
            "adj_o": base,
            "adj_h": hi,
            "adj_l": lo,
            "adj_c": base,
            "halted": [0] * n,
        }
    )
    mem = pl.DataFrame({"as_of_quarter": ["2025Q1"], "code": ["A"], "track": ["krx_etf_e"]})
    cost = 0.0010
    res = build_targets(
        bars,
        mem,
        track="krx_etf_e",
        horizons=(4,),
        entry_mode="open_t1",
        k_up=1.5,
        k_dn=1.5,
        vol_min=0.01,
        roundtrip_cost=cost,
    )
    expected_up = 1.5 * 0.01 * math.sqrt(4.0) - cost
    expected_dn = -1.5 * 0.01 * math.sqrt(4.0) - cost
    assert float(res["y_meta_ret_4d"][22]) == pytest.approx(expected_up, abs=1e-12)
    assert float(res["y_meta_4d"][22]) == 1.0
    assert float(res["y_meta_ret_4d"][26]) == pytest.approx(expected_dn, abs=1e-12)
    assert float(res["y_meta_4d"][26]) == 0.0
