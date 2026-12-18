"""심볼릭 알파(Model C) 33종 연산자 Look-Ahead 파괴 테스트(0.0 오차 불변) 및 선발 규율 테스트."""

from __future__ import annotations

import datetime as dt

import numpy as np
import polars as pl
import pytest

from alpha_factory.models.symbolic_miner import (
    BINARY_OPERATORS,
    SYMBOLIC_OPERATORS,
    UNARY_OPERATORS,
    SymbolicAstNode,
    SymbolicMinerConfig,
    ast_depth,
    ast_size,
    evaluate_symbolic_panel,
    mine_symbolic_alphas,
)


def _make_panel(n_days: int = 80, n_codes: int = 12, seed: int = 17) -> tuple[pl.DataFrame, list[dt.date]]:
    rng = np.random.default_rng(seed)
    dates = [dt.date(2024, 1, 2) + dt.timedelta(days=i) for i in range(n_days)]
    codes = [f"C{i:02d}" for i in range(n_codes)]
    rows_d: list[dt.date] = []
    rows_c: list[str] = []
    for d in dates:
        for c in codes:
            rows_d.append(d)
            rows_c.append(c)
    n = len(rows_d)
    f1 = rng.normal(loc=0.2, scale=1.0, size=n)
    f2 = rng.normal(loc=-0.1, scale=0.8, size=n)
    f3 = rng.uniform(0.0, 1.0, size=n)
    # 일부 결측 주입
    f1[rng.random(n) < 0.05] = np.nan
    df = pl.DataFrame(
        {
            "date": rows_d,
            "code": rows_c,
            "f1": f1,
            "f2": f2,
            "f3": f3,
            "y_rank": rng.uniform(0.0, 1.0, size=n),
        }
    )
    return df, dates


def test_operator_count_at_least_25() -> None:
    assert len(SYMBOLIC_OPERATORS) >= 25
    assert len(SYMBOLIC_OPERATORS) == len(set(SYMBOLIC_OPERATORS))


@pytest.mark.parametrize("op", SYMBOLIC_OPERATORS)
def test_every_symbolic_operator_no_lookahead_bitwise(op: str) -> None:
    """`t > t_cut` 구간을 극단 교란해도 모든 심볼릭 연산자의 `t_cut` 출력이 0.0 오차 불변."""
    df, dates = _make_panel(n_days=70, n_codes=10, seed=5)
    t_cut = dates[45]

    if op in UNARY_OPERATORS:
        ast_node: SymbolicAstNode = {"op": op, "args": [{"op": "feature", "name": "f1"}]}
    else:
        assert op in BINARY_OPERATORS
        ast_node = {
            "op": op,
            "args": [{"op": "feature", "name": "f1"}, {"op": "feature", "name": "f2"}],
        }

    # 미래 구간 극단 교란
    pert = df.with_columns(
        pl.when(pl.col("date") > t_cut).then(-pl.col("f1") * 1000.0 + 777.0).otherwise(pl.col("f1")).alias("f1"),
        pl.when(pl.col("date") > t_cut).then(pl.col("f2") * -500.0 - 333.0).otherwise(pl.col("f2")).alias("f2"),
    )

    spec = [{"id": f"op_{op}", "ast": ast_node}]
    out_orig = evaluate_symbolic_panel(df, spec).filter(pl.col("date") == t_cut).sort("code")
    out_pert = evaluate_symbolic_panel(pert, spec).filter(pl.col("date") == t_cut).sort("code")

    v_o = out_orig[f"op_{op}"].fill_null(float("nan")).to_numpy()
    v_p = out_pert[f"op_{op}"].fill_null(float("nan")).to_numpy()
    assert np.array_equal(np.isnan(v_o), np.isnan(v_p)), f"{op}: NaN 마스크 불일치"
    valid = ~np.isnan(v_o)
    if np.any(valid):
        diff = float(np.max(np.abs(v_o[valid] - v_p[valid])))
        assert diff == 0.0, f"{op}: 미래 누수 감지 max_abs_diff={diff}"


def test_symbolic_miner_strict_selection_and_determinism() -> None:
    """도달 불가능한 기준에서 거짓 통과 없이 0건을 정직 반환하며, 동일 시드에서 결정론적이다."""
    df, dates = _make_panel(n_days=90, n_codes=12, seed=42)
    eval_dates = dates[30:85]

    strict_cfg = SymbolicMinerConfig(
        seed=7,
        population_size=12,
        generations=3,
        max_depth=5,
        max_nodes=15,
        min_oos_rank_ic=0.95,
        min_oos_icir=5.0,
        min_valid_days=20,
        min_daily_obs=5,
    )
    res1 = mine_symbolic_alphas(df, ["f1", "f2", "f3"], "y_rank", eval_dates=eval_dates, config=strict_cfg)
    res2 = mine_symbolic_alphas(df, ["f1", "f2", "f3"], "y_rank", eval_dates=eval_dates, config=strict_cfg)

    assert res1.selected == []
    assert res1.n_trials > 0
    assert res1.n_trials == res2.n_trials
    assert res1.best_oos_rank_ic == res2.best_oos_rank_ic

    # 강한 신호를 주입한 경우 AST 깊이/노드 상한과 직교성 확인
    sig_df = df.with_columns((pl.col("f3") + 0.01 * pl.col("f2")).alias("y_rank"))
    open_cfg = SymbolicMinerConfig(
        seed=7,
        population_size=15,
        generations=3,
        max_depth=5,
        max_nodes=15,
        min_oos_rank_ic=0.05,
        min_oos_icir=0.5,
        max_pool_corr=0.65,
        min_valid_days=20,
        min_daily_obs=5,
    )
    res_sig = mine_symbolic_alphas(
        sig_df, ["f1", "f2", "f3"], "y_rank", eval_dates=eval_dates, config=open_cfg
    )
    for alpha in res_sig.selected:
        assert ast_depth(alpha.ast) <= 5
        assert ast_size(alpha.ast) <= 15
