"""축 1: 가격·비대칭 변동성·야간/장중 분리·유동성 피처 (`pv_*`)."""

from __future__ import annotations

import math

import polars as pl

from alpha_factory.features._common import TRADING_DAYS_PER_YEAR, rolling_zscore, safe_div

_SQRT_252 = math.sqrt(TRADING_DAYS_PER_YEAR)
_PARKINSON_DEN = 4.0 * math.log(2.0)
_GK_CO_COEFF = 2.0 * math.log(2.0) - 1.0

PRICE_VOL_FEATURES: tuple[str, ...] = (
    # 수익률 / 모멘텀 (10)
    "pv_ret_1d",
    "pv_ret_3d",
    "pv_ret_5d",
    "pv_ret_10d",
    "pv_ret_20d",
    "pv_ret_60d",
    "pv_ret_120d",
    "pv_ret_252d",
    "pv_ret_6m_1m",
    "pv_ret_12m_1m",
    # 야간 vs 장중 분리 (10)
    "pv_overnight_ret_1d",
    "pv_intraday_ret_1d",
    "pv_overnight_ret_5d",
    "pv_overnight_ret_10d",
    "pv_overnight_ret_20d",
    "pv_intraday_ret_5d",
    "pv_intraday_ret_10d",
    "pv_intraday_ret_20d",
    "pv_on_minus_id_5d",
    "pv_on_minus_id_20d",
    # 실현 변동성 & 비율 (7)
    "pv_vol_5d",
    "pv_vol_10d",
    "pv_vol_20d",
    "pv_vol_60d",
    "pv_vol_120d",
    "pv_vol_ratio_5_20",
    "pv_vol_ratio_20_60",
    # 범위 변동성 Parkinson / Garman-Klass (6)
    "pv_parkinson_vol_10d",
    "pv_parkinson_vol_20d",
    "pv_parkinson_vol_60d",
    "pv_gk_vol_10d",
    "pv_gk_vol_20d",
    "pv_gk_vol_60d",
    # 고차 적률 왜도 / 첨도 (4)
    "pv_skew_20d",
    "pv_skew_60d",
    "pv_kurt_20d",
    "pv_kurt_60d",
    # 하방 변동성 · 비대칭 · Sharpe-like (5)
    "pv_down_vol_20d",
    "pv_down_vol_60d",
    "pv_up_down_vol_ratio_20d",
    "pv_sharpe_20d",
    "pv_sharpe_60d",
    # Amihud 비유동성 (3)
    "pv_amihud_5d",
    "pv_amihud_20d",
    "pv_amihud_60d",
    # Kaufman 효율비 (3)
    "pv_er_10d",
    "pv_er_20d",
    "pv_er_60d",
    # IBS & 고저가 대비 위치 (6)
    "pv_ibs_1d",
    "pv_ibs_5d",
    "pv_ibs_20d",
    "pv_pos_hl_20d",
    "pv_pos_hl_60d",
    "pv_pos_hl_252d",
    # 고점·이동평균 괴리 (4)
    "pv_dist_high_252d",
    "pv_dist_sma_20d",
    "pv_dist_sma_60d",
    "pv_dist_sma_120d",
    # 거래량·거래대금 비율 & Z-score (5)
    "pv_vol_ratio_ma20",
    "pv_tv_ratio_5_20",
    "pv_tv_ratio_20_60",
    "pv_tv_z_20d",
    "pv_tv_z_60d",
    # 거래정지 플래그·비율 (2)
    "pv_halted",
    "pv_halted_ratio_20d",
)

# 횡단면 Rank/Z-score 정규화에서 제외할 원시 이진/비율 피처
PRICE_VOL_RAW_ONLY: frozenset[str] = frozenset({"pv_halted", "pv_halted_ratio_20d"})


def compute_price_vol_features(bars: pl.DataFrame) -> pl.DataFrame:
    """종목별 시계열 축 1 피처 및 공통 보조 컬럼(`_tv_krw`, `_adv20_krw` 등)을 계산한다.

    입력 `bars`는 워밍업 구간 포함 `(code, date)` 오름차순이어야 한다.
    모든 연산은 `.over("code")` 내부에서 엄격히 `<= t` 과거 값만 사용한다.
    """
    df = bars.sort(["code", "date"])

    # 거래정지 시 adj_o/h/l=0.0인 행을 안전 마스킹
    o = pl.when(pl.col("adj_o") > 0.0).then(pl.col("adj_o")).otherwise(None)
    h = pl.when(pl.col("adj_h") > 0.0).then(pl.col("adj_h")).otherwise(None)
    l_ = pl.when(pl.col("adj_l") > 0.0).then(pl.col("adj_l")).otherwise(None)
    c = pl.when(pl.col("adj_c") > 0.0).then(pl.col("adj_c")).otherwise(None)
    v = pl.when(pl.col("adj_v") > 0.0).then(pl.col("adj_v")).otherwise(None)

    # 원화 거래대금(raw 우선, 결측 시 adj 보완; 0 이하는 null)
    raw_tv = pl.col("raw_c") * pl.col("raw_v")
    adj_tv = pl.col("adj_c") * pl.col("adj_v")
    tv_raw = pl.coalesce([raw_tv, adj_tv])
    tv = pl.when((tv_raw > 0.0) & (pl.col("halted") == 0)).then(tv_raw).otherwise(None)

    df = df.with_columns(
        o.alias("_o"),
        h.alias("_h"),
        l_.alias("_l"),
        c.alias("_c"),
        v.alias("_v"),
        tv.alias("_tv_krw"),
        pl.when(tv.is_not_null()).then(tv.log1p()).otherwise(None).alias("_log_tv"),
    )

    prev_c = pl.col("_c").shift(1).over("code")
    ret_1d = safe_div(pl.col("_c") - prev_c, prev_c)
    on_1d = safe_div(pl.col("_o") - prev_c, prev_c)
    id_1d = safe_div(pl.col("_c") - pl.col("_o"), pl.col("_o"))

    valid_hl = (pl.col("_h") > 0.0) & (pl.col("_l") > 0.0) & (pl.col("_h") >= pl.col("_l"))
    ln_hl_sq = pl.when(valid_hl).then((pl.col("_h") / pl.col("_l")).log().pow(2)).otherwise(None)
    ln_co_sq = (
        pl.when((pl.col("_c") > 0.0) & (pl.col("_o") > 0.0))
        .then((pl.col("_c") / pl.col("_o")).log().pow(2))
        .otherwise(None)
    )
    gk_daily = (0.5 * ln_hl_sq - _GK_CO_COEFF * ln_co_sq).alias("_gk_daily")

    df = df.with_columns(
        ret_1d.alias("pv_ret_1d"),
        on_1d.alias("pv_overnight_ret_1d"),
        id_1d.alias("pv_intraday_ret_1d"),
        pl.when(on_1d > -0.999999).then(on_1d.log1p()).otherwise(None).alias("_ln_on"),
        pl.when(id_1d > -0.999999).then(id_1d.log1p()).otherwise(None).alias("_ln_id"),
        ln_hl_sq.alias("_ln_hl_sq"),
        gk_daily,
        (pl.col("_c") - prev_c).abs().alias("_abs_dc"),
        safe_div(pl.col("_c") - pl.col("_l"), pl.col("_h") - pl.col("_l")).alias("pv_ibs_1d"),
        safe_div(ret_1d.abs(), pl.col("_tv_krw")).mul(1e9).alias("_amihud_1d"),
        pl.when(ret_1d < 0.0).then(ret_1d.pow(2)).otherwise(pl.when(ret_1d.is_not_null()).then(0.0).otherwise(None)).alias("_down_sq"),
        pl.when(ret_1d > 0.0).then(ret_1d.pow(2)).otherwise(pl.when(ret_1d.is_not_null()).then(0.0).otherwise(None)).alias("_up_sq"),
        pl.col("halted").cast(pl.Float64).alias("pv_halted"),
    )

    # 수익률 · 모멘텀 · 누적 야간/장중 · 변동성 · 적률 · 유동성
    exprs: list[pl.Expr] = []

    for w in (3, 5, 10, 20, 60, 120, 252):
        lag_c = pl.col("_c").shift(w).over("code")
        exprs.append(safe_div(pl.col("_c") - lag_c, lag_c).alias(f"pv_ret_{w}d"))

    c_21 = pl.col("_c").shift(21).over("code")
    c_126 = pl.col("_c").shift(126).over("code")
    c_252 = pl.col("_c").shift(252).over("code")
    exprs.append(safe_div(c_21 - c_126, c_126).alias("pv_ret_6m_1m"))
    exprs.append(safe_div(c_21 - c_252, c_252).alias("pv_ret_12m_1m"))

    for w in (5, 10, 20):
        ms = max(1, w // 2)
        exprs.append(
            (pl.col("_ln_on").rolling_sum(w, min_samples=ms).over("code").exp() - 1.0).alias(
                f"pv_overnight_ret_{w}d"
            )
        )
        exprs.append(
            (pl.col("_ln_id").rolling_sum(w, min_samples=ms).over("code").exp() - 1.0).alias(
                f"pv_intraday_ret_{w}d"
            )
        )

    for w in (5, 10, 20, 60, 120):
        exprs.append(
            (pl.col("pv_ret_1d").rolling_std(w, min_samples=w, ddof=1).over("code") * _SQRT_252).alias(
                f"pv_vol_{w}d"
            )
        )

    for w in (10, 20, 60):
        ms = max(2, w // 2)
        exprs.append(
            (
                (pl.col("_ln_hl_sq").rolling_mean(w, min_samples=ms).over("code") / _PARKINSON_DEN)
                * TRADING_DAYS_PER_YEAR
            )
            .clip(lower_bound=0.0)
            .sqrt()
            .alias(f"pv_parkinson_vol_{w}d")
        )
        exprs.append(
            (pl.col("_gk_daily").rolling_mean(w, min_samples=ms).over("code") * TRADING_DAYS_PER_YEAR)
            .clip(lower_bound=0.0)
            .sqrt()
            .alias(f"pv_gk_vol_{w}d")
        )

    for w in (20, 60):
        exprs.append(pl.col("pv_ret_1d").rolling_skew(w, bias=True).over("code").alias(f"pv_skew_{w}d"))
        exprs.append(
            pl.col("pv_ret_1d").rolling_kurtosis(w, fisher=True, bias=True).over("code").alias(f"pv_kurt_{w}d")
        )

    for w in (20, 60):
        exprs.append(
            (pl.col("_down_sq").rolling_mean(w, min_samples=w).over("code") * TRADING_DAYS_PER_YEAR)
            .sqrt()
            .alias(f"pv_down_vol_{w}d")
        )
        r_mean = pl.col("pv_ret_1d").rolling_mean(w, min_samples=w).over("code")
        r_std = pl.col("pv_ret_1d").rolling_std(w, min_samples=w, ddof=1).over("code")
        exprs.append((safe_div(r_mean, r_std) * _SQRT_252).alias(f"pv_sharpe_{w}d"))

    up_vol_20 = (pl.col("_up_sq").rolling_mean(20, min_samples=20).over("code") * TRADING_DAYS_PER_YEAR).sqrt()
    dn_vol_20 = (pl.col("_down_sq").rolling_mean(20, min_samples=20).over("code") * TRADING_DAYS_PER_YEAR).sqrt()
    exprs.append(safe_div(up_vol_20, dn_vol_20).alias("pv_up_down_vol_ratio_20d"))

    for w in (5, 20, 60):
        ms = max(1, w // 2)
        exprs.append(pl.col("_amihud_1d").rolling_mean(w, min_samples=ms).over("code").alias(f"pv_amihud_{w}d"))

    for w in (10, 20, 60):
        net_chg = (pl.col("_c") - pl.col("_c").shift(w).over("code")).abs()
        path_sum = pl.col("_abs_dc").rolling_sum(w, min_samples=w).over("code")
        exprs.append(safe_div(net_chg, path_sum).alias(f"pv_er_{w}d"))

    exprs.append(pl.col("pv_ibs_1d").rolling_mean(5, min_samples=2).over("code").alias("pv_ibs_5d"))
    exprs.append(pl.col("pv_ibs_1d").rolling_mean(20, min_samples=5).over("code").alias("pv_ibs_20d"))

    # 고저가(거래정지 0 제외 후 _c 포함하여 안전한 rolling max/min)
    eff_h = pl.coalesce([pl.col("_h"), pl.col("_c")])
    eff_l = pl.coalesce([pl.col("_l"), pl.col("_c")])
    for w in (20, 60, 252):
        hi_w = eff_h.rolling_max(w, min_samples=w).over("code")
        lo_w = eff_l.rolling_min(w, min_samples=w).over("code")
        exprs.append(safe_div(pl.col("_c") - lo_w, hi_w - lo_w).alias(f"pv_pos_hl_{w}d"))

    hi_252 = eff_h.rolling_max(252, min_samples=252).over("code")
    exprs.append(safe_div(pl.col("_c") - hi_252, hi_252).alias("pv_dist_high_252d"))

    for w in (20, 60, 120):
        sma = pl.col("_c").rolling_mean(w, min_samples=w).over("code")
        exprs.append(safe_div(pl.col("_c") - sma, sma).alias(f"pv_dist_sma_{w}d"))

    v_ma20 = pl.col("_v").rolling_mean(20, min_samples=10).over("code")
    tv_ma5 = pl.col("_tv_krw").rolling_mean(5, min_samples=3).over("code")
    tv_ma20 = pl.col("_tv_krw").rolling_mean(20, min_samples=10).over("code")
    tv_ma60 = pl.col("_tv_krw").rolling_mean(60, min_samples=30).over("code")
    exprs.append(tv_ma20.alias("_adv20_krw"))
    exprs.append(safe_div(pl.col("_v"), v_ma20).alias("pv_vol_ratio_ma20"))
    exprs.append(safe_div(tv_ma5, tv_ma20).alias("pv_tv_ratio_5_20"))
    exprs.append(safe_div(tv_ma20, tv_ma60).alias("pv_tv_ratio_20_60"))
    exprs.append(rolling_zscore(pl.col("_log_tv"), 20, min_samples=10).over("code").alias("pv_tv_z_20d"))
    exprs.append(rolling_zscore(pl.col("_log_tv"), 60, min_samples=30).over("code").alias("pv_tv_z_60d"))

    exprs.append(
        pl.col("pv_halted").rolling_mean(20, min_samples=1).over("code").alias("pv_halted_ratio_20d")
    )

    df = df.with_columns(exprs)

    # 2차 파생: 야간-장중 스프레드 및 변동성 비율
    df = df.with_columns(
        (pl.col("pv_overnight_ret_5d") - pl.col("pv_intraday_ret_5d")).alias("pv_on_minus_id_5d"),
        (pl.col("pv_overnight_ret_20d") - pl.col("pv_intraday_ret_20d")).alias("pv_on_minus_id_20d"),
        safe_div(pl.col("pv_vol_5d"), pl.col("pv_vol_20d")).alias("pv_vol_ratio_5_20"),
        safe_div(pl.col("pv_vol_20d"), pl.col("pv_vol_60d")).alias("pv_vol_ratio_20_60"),
    )

    keep_cols = [
        "code",
        "date",
        "halted",
        "_tv_krw",
        "_adv20_krw",
        *PRICE_VOL_FEATURES,
    ]
    return df.select(keep_cols)
