"""축 6: 거시·레짐 컨텍스트 피처 (`mc_*`)."""

from __future__ import annotations

import polars as pl

from alpha_factory.features._common import rolling_zscore, safe_div

MACRO_SERIES: tuple[str, ...] = ("SP500", "NASDAQCOM", "VIXCLS", "DGS10", "DEXKOUS")
# 금리/변동성 지수는 레벨 차분, 주가/환율은 변화율 사용
_DIFF_SERIES: frozenset[str] = frozenset({"DGS10", "VIXCLS"})
_CHG_WINDOWS: tuple[int, ...] = (1, 5, 20, 60)

MACRO_SERIES_FEATURES: tuple[str, ...] = (
    *(f"mc_{s.lower()}_chg_{w}d" for s in MACRO_SERIES for w in _CHG_WINDOWS),
    *(f"mc_{s.lower()}_z_{w}d" for s in MACRO_SERIES for w in (60, 252)),
    "mc_vix_ratio_ma20",
    "mc_vix_ratio_ma60",
)

REGIME_BREADTH_FEATURES: tuple[str, ...] = (
    "mc_breadth_above_sma20",
    "mc_breadth_above_sma60",
    "mc_breadth_above_sma120",
    "mc_breadth_adv_1d",
    "mc_breadth_adv_5d",
    "mc_breadth_adv_20d",
    "mc_disp_ret_1d",
    "mc_disp_ret_5d",
    "mc_disp_ret_20d",
    "mc_univ_vol_20d_mean",
    "mc_univ_vol_ratio_5_20_mean",
)

MACRO_FEATURES: tuple[str, ...] = (*MACRO_SERIES_FEATURES, *REGIME_BREADTH_FEATURES)


def compute_macro_series_features(
    trading_dates: pl.DataFrame,
    macro: pl.DataFrame,
) -> pl.DataFrame:
    """거래일 캘린더에 엄격 PIT(`available_date <= date`)로 거시 시리즈를 정렬·계산한다.

    동일 `(series_id, available_date)`에 복수 관측치(예: DEXKOUS Fed H.10 주간 일괄 공개)가
    있으면 가장 최신 관측일(`date`) 값을 선택한다.
    미국장 베타 계산용 내부 1일 수익률(`_sp500_ret_1d`, `_nasdaq_ret_1d`, `_vix_ret_1d`)도 함께 반환한다.
    """
    cal = trading_dates.select(["date"]).unique().sort("date")
    internal_cols = ["_sp500_ret_1d", "_nasdaq_ret_1d", "_vix_ret_1d"]

    for series_id in MACRO_SERIES:
        key = series_id.lower()
        sub = macro.filter(pl.col("series_id") == series_id)
        if sub.height == 0:
            cal = cal.with_columns(pl.lit(None, dtype=pl.Float64).alias(f"_raw_{key}"))
            continue
        dedup = (
            sub.sort(["available_date", "date"])
            .unique(subset=["available_date"], keep="last", maintain_order=True)
            .sort("available_date")
            .select([pl.col("available_date"), pl.col("value").cast(pl.Float64).alias(f"_raw_{key}")])
        )
        cal = cal.join_asof(
            dedup,
            left_on="date",
            right_on="available_date",
            strategy="backward",
            allow_exact_matches=True,
        ).drop("available_date")

    exprs: list[pl.Expr] = []
    for series_id in MACRO_SERIES:
        key = series_id.lower()
        v = pl.col(f"_raw_{key}").fill_nan(None)
        for w in _CHG_WINDOWS:
            lag_v = v.shift(w)
            if series_id in _DIFF_SERIES:
                exprs.append((v - lag_v).alias(f"mc_{key}_chg_{w}d"))
            else:
                exprs.append(safe_div(v - lag_v, lag_v).alias(f"mc_{key}_chg_{w}d"))
        exprs.append(rolling_zscore(v, 60, min_samples=30).alias(f"mc_{key}_z_60d"))
        exprs.append(rolling_zscore(v, 252, min_samples=120).alias(f"mc_{key}_z_252d"))

    vix = pl.col("_raw_vixcls").fill_nan(None)
    exprs.append(safe_div(vix, vix.rolling_mean(20, min_samples=10)).alias("mc_vix_ratio_ma20"))
    exprs.append(safe_div(vix, vix.rolling_mean(60, min_samples=30)).alias("mc_vix_ratio_ma60"))

    # 축 4 미국장 베타·상관계수용 내부 1일 수익률
    sp = pl.col("_raw_sp500").fill_nan(None)
    nq = pl.col("_raw_nasdaqcom").fill_nan(None)
    exprs.append(safe_div(sp - sp.shift(1), sp.shift(1)).alias("_sp500_ret_1d"))
    exprs.append(safe_div(nq - nq.shift(1), nq.shift(1)).alias("_nasdaq_ret_1d"))
    exprs.append(safe_div(vix - vix.shift(1), vix.shift(1)).alias("_vix_ret_1d"))

    cal = cal.with_columns(exprs)
    return cal.select(["date", *MACRO_SERIES_FEATURES, *internal_cols]).sort("date")


def add_regime_breadth_features(panel: pl.DataFrame) -> pl.DataFrame:
    """트랙의 당일 거래 가능(`halted == 0`) 유니버스 기준 시장폭·분산·변동성 레짐을 추가한다."""
    is_t = pl.col("halted") == 0

    def _tradable_bool_frac(cond: pl.Expr, alias: str) -> pl.Expr:
        val = pl.when(is_t & cond.is_not_null()).then(cond.cast(pl.Float64)).otherwise(None)
        return val.mean().over("date").alias(alias)

    def _tradable_col(col: str) -> pl.Expr:
        return pl.when(is_t).then(pl.col(col).cast(pl.Float64).fill_nan(None)).otherwise(None)

    return panel.with_columns(
        _tradable_bool_frac(pl.col("pv_dist_sma_20d") > 0.0, "mc_breadth_above_sma20"),
        _tradable_bool_frac(pl.col("pv_dist_sma_60d") > 0.0, "mc_breadth_above_sma60"),
        _tradable_bool_frac(pl.col("pv_dist_sma_120d") > 0.0, "mc_breadth_above_sma120"),
        _tradable_bool_frac(pl.col("pv_ret_1d") > 0.0, "mc_breadth_adv_1d"),
        _tradable_bool_frac(pl.col("pv_ret_5d") > 0.0, "mc_breadth_adv_5d"),
        _tradable_bool_frac(pl.col("pv_ret_20d") > 0.0, "mc_breadth_adv_20d"),
        _tradable_col("pv_ret_1d").std(ddof=1).over("date").alias("mc_disp_ret_1d"),
        _tradable_col("pv_ret_5d").std(ddof=1).over("date").alias("mc_disp_ret_5d"),
        _tradable_col("pv_ret_20d").std(ddof=1).over("date").alias("mc_disp_ret_20d"),
        _tradable_col("pv_vol_20d").mean().over("date").alias("mc_univ_vol_20d_mean"),
        _tradable_col("pv_vol_ratio_5_20").mean().over("date").alias("mc_univ_vol_ratio_5_20_mean"),
    )
