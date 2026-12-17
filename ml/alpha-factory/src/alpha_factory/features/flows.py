"""축 2: KRX 수급·포지셔닝 피처 (`fl_*`)."""

from __future__ import annotations

import polars as pl

from alpha_factory.features._common import rolling_zscore, safe_div, tradable_cs_rank

_ACTORS: tuple[str, ...] = ("foreign", "inst", "pension", "retail", "program")
_ADV_WINDOWS: tuple[int, ...] = (1, 3, 5, 10, 20)
_Z_WINDOWS: tuple[int, ...] = (20, 60)

FLOW_TS_FEATURES: tuple[str, ...] = (
    *(f"fl_{actor}_adv_{w}d" for actor in _ACTORS for w in _ADV_WINDOWS),
    *(f"fl_{actor}_z_{w}d" for actor in _ACTORS for w in _Z_WINDOWS),
    "fl_foreign_streak",
    "fl_inst_streak",
    "fl_pension_streak",
    "fl_foreign_exhaust_pct",
    "fl_foreign_exhaust_chg_5d",
    "fl_foreign_exhaust_chg_20d",
    "fl_smart_vs_retail_1d",
    "fl_smart_vs_retail_5d",
    "fl_smart_vs_retail_20d",
    "fl_program_share_5d",
    "fl_program_share_chg_5_20",
)

FLOW_CS_FEATURES: tuple[str, ...] = (
    "fl_foreign_div_5d",
    "fl_foreign_div_20d",
    "fl_inst_div_5d",
    "fl_inst_div_20d",
)

FLOW_FEATURES: tuple[str, ...] = (*FLOW_TS_FEATURES, *FLOW_CS_FEATURES)


def _signed_streak_expr(col_name: str) -> pl.Expr:
    """연속 순매수(+k) / 순매도(-k) 일수를 엄격 인과 방식으로 계산한다."""
    s = pl.col(col_name).cast(pl.Float64).fill_nan(None)
    sign = (
        pl.when(s > 0.0)
        .then(pl.lit(1, dtype=pl.Int64))
        .when(s < 0.0)
        .then(pl.lit(-1, dtype=pl.Int64))
        .when(s == 0.0)
        .then(pl.lit(0, dtype=pl.Int64))
        .otherwise(pl.lit(None, dtype=pl.Int64))
    )
    # 부호가 바뀔 때마다 증가하는 런 ID(null은 별도 센티넬 -99로 취급)
    sentinel = sign.fill_null(-99)
    prev_sentinel = sentinel.shift(1).over("code")
    is_new_run = (prev_sentinel.is_null() | (sentinel != prev_sentinel)).cast(pl.Int64)
    run_id = is_new_run.cum_sum().over("code")
    run_len = pl.int_range(1, pl.len() + 1).over(["code", run_id])
    return (
        pl.when(sign.is_null())
        .then(None)
        .when(sign == 0)
        .then(0.0)
        .otherwise((sign * run_len).cast(pl.Float64))
    )


def compute_flow_ts_features(base_ts: pl.DataFrame, flows: pl.DataFrame) -> pl.DataFrame:
    """종목별 시계열 수급 피처(`FLOW_TS_FEATURES`)를 계산해 `(code, date)` 기준으로 반환한다.

    `base_ts`는 `code, date, _tv_krw, _adv20_krw`를 포함해야 한다.
    """
    df = base_ts.select(["code", "date", "_tv_krw", "_adv20_krw"]).join(
        flows.sort(["code", "date"]),
        on=["code", "date"],
        how="left",
    )
    df = df.sort(["code", "date"])

    # 1단계: 일별 ADV20 정규화 및 누적 ADV20 정규화
    exprs: list[pl.Expr] = []
    for actor in _ACTORS:
        net_col = f"{actor}_net_krw"
        daily_adv = safe_div(pl.col(net_col), pl.col("_adv20_krw"))
        exprs.append(daily_adv.alias(f"_{actor}_adv_1d"))
        for w in _ADV_WINDOWS:
            if w == 1:
                exprs.append(daily_adv.alias(f"fl_{actor}_adv_1d"))
            else:
                ms = max(1, w // 2)
                cum_net = pl.col(net_col).rolling_sum(w, min_samples=ms).over("code")
                exprs.append(
                    safe_div(cum_net, pl.col("_adv20_krw") * float(w)).alias(f"fl_{actor}_adv_{w}d")
                )

    for actor in ("foreign", "inst", "pension"):
        exprs.append(_signed_streak_expr(f"{actor}_net_krw").alias(f"fl_{actor}_streak"))

    exprs.append(pl.col("foreign_exhaust_pct").cast(pl.Float64).alias("fl_foreign_exhaust_pct"))
    exprs.append(
        (pl.col("foreign_exhaust_pct") - pl.col("foreign_exhaust_pct").shift(5).over("code")).alias(
            "fl_foreign_exhaust_chg_5d"
        )
    )
    exprs.append(
        (pl.col("foreign_exhaust_pct") - pl.col("foreign_exhaust_pct").shift(20).over("code")).alias(
            "fl_foreign_exhaust_chg_20d"
        )
    )

    smart_minus_retail = (
        pl.col("foreign_net_krw") + pl.col("inst_net_krw") - pl.col("retail_net_krw")
    )
    exprs.append(smart_minus_retail.alias("_smart_minus_retail"))

    tv_5 = pl.col("_tv_krw").rolling_sum(5, min_samples=3).over("code")
    tv_20 = pl.col("_tv_krw").rolling_sum(20, min_samples=10).over("code")
    prog_5 = pl.col("program_net_krw").rolling_sum(5, min_samples=3).over("code")
    prog_20 = pl.col("program_net_krw").rolling_sum(20, min_samples=10).over("code")
    exprs.append(safe_div(prog_5, tv_5).alias("fl_program_share_5d"))
    exprs.append(safe_div(prog_20, tv_20).alias("_program_share_20d"))

    df = df.with_columns(exprs)

    # 2단계: 일별 정규화 수급의 시계열 Z-score & 스마트머니 스프레드
    stage2: list[pl.Expr] = []
    for actor in _ACTORS:
        for w in _Z_WINDOWS:
            ms = max(5, w // 2)
            stage2.append(
                rolling_zscore(pl.col(f"_{actor}_adv_1d"), w, min_samples=ms)
                .over("code")
                .alias(f"fl_{actor}_z_{w}d")
            )

    for w in (1, 5, 20):
        if w == 1:
            stage2.append(
                safe_div(pl.col("_smart_minus_retail"), pl.col("_adv20_krw")).alias(
                    "fl_smart_vs_retail_1d"
                )
            )
        else:
            ms = max(1, w // 2)
            cum_smr = pl.col("_smart_minus_retail").rolling_sum(w, min_samples=ms).over("code")
            stage2.append(
                safe_div(cum_smr, pl.col("_adv20_krw") * float(w)).alias(
                    f"fl_smart_vs_retail_{w}d"
                )
            )

    stage2.append(
        (pl.col("fl_program_share_5d") - pl.col("_program_share_20d")).alias(
            "fl_program_share_chg_5_20"
        )
    )

    df = df.with_columns(stage2)
    return df.select(["code", "date", *FLOW_TS_FEATURES])


def add_flow_divergence_features(panel: pl.DataFrame) -> pl.DataFrame:
    """트랙 횡단면 패널에서 가격-수급 다이버전스(`FLOW_CS_FEATURES`)를 추가한다.

    입력 `panel`은 이미 단일 트랙 멤버십으로 필터링되고 `(date, code)` 오름차순이어야 한다.
    """
    return panel.with_columns(
        (tradable_cs_rank("fl_foreign_adv_5d") - tradable_cs_rank("pv_ret_5d")).alias(
            "fl_foreign_div_5d"
        ),
        (tradable_cs_rank("fl_foreign_adv_20d") - tradable_cs_rank("pv_ret_20d")).alias(
            "fl_foreign_div_20d"
        ),
        (tradable_cs_rank("fl_inst_adv_5d") - tradable_cs_rank("pv_ret_5d")).alias(
            "fl_inst_div_5d"
        ),
        (tradable_cs_rank("fl_inst_adv_20d") - tradable_cs_rank("pv_ret_20d")).alias(
            "fl_inst_div_20d"
        ),
    )
