"""피처 파이프라인 공통 유틸리티(엄격 인과 · Inf/NaN 정화 · 횡단면 랭크)."""

from __future__ import annotations

import polars as pl

EPS = 1e-12
TRADING_DAYS_PER_YEAR = 252.0


def safe_div(num: pl.Expr, den: pl.Expr, *, eps: float = EPS) -> pl.Expr:
    """분모가 null/NaN/0 근처일 때 null을 반환하는 안전 나눗셈."""
    clean_den = den.fill_nan(None)
    return (
        pl.when(clean_den.is_not_null() & (clean_den.abs() > eps))
        .then(num.fill_nan(None) / clean_den)
        .otherwise(None)
    )


def sanitize_expr(expr: pl.Expr) -> pl.Expr:
    """Float64로 캐스팅하고 NaN 및 +/-inf를 일괄 null로 정화한다."""
    casted = expr.cast(pl.Float64)
    return pl.when(casted.is_finite()).then(casted).otherwise(None)


def sanitize_columns(df: pl.DataFrame, cols: list[str] | tuple[str, ...]) -> pl.DataFrame:
    """지정 컬럼들의 NaN/inf를 null로 치환하고 Float64로 고정한다."""
    if not cols:
        return df
    return df.with_columns([sanitize_expr(pl.col(c)).alias(c) for c in cols])


def date_to_quarter_expr(col_name: str = "date") -> pl.Expr:
    """Date 컬럼을 YYYYQ[1-4] 문자열 표현식으로 변환한다."""
    d = pl.col(col_name)
    return d.dt.year().cast(pl.String) + pl.lit("Q") + d.dt.quarter().cast(pl.String)


def tradable_cs_rank(
    col: str,
    *,
    date_col: str = "date",
    halted_col: str = "halted",
    winsor_low: float = 0.01,
    winsor_high: float = 0.99,
) -> pl.Expr:
    """당일 거래 가능(`halted == 0`) 유니버스 내 Winsorize(1%-99%) + Rank(0~1).

    `halted == 1` 행은 분위수·순위 계산에서 제외하며 결과값도 null로 둔다.
    `(rank - 0.5) / count`로 [0, 1] 구간에 대칭 매핑한다(단일 유효 행은 0.5).
    """
    is_tradable = pl.col(halted_col) == 0
    val = pl.when(is_tradable).then(pl.col(col).cast(pl.Float64).fill_nan(None)).otherwise(None)
    q_lo = val.quantile(winsor_low, interpolation="linear").over(date_col)
    q_hi = val.quantile(winsor_high, interpolation="linear").over(date_col)
    clipped = val.clip(q_lo, q_hi)
    cnt = clipped.count().over(date_col)
    rnk = clipped.rank(method="average").over(date_col)
    return (
        pl.when(clipped.is_not_null() & (cnt > 0))
        .then((rnk - 0.5) / cnt.cast(pl.Float64))
        .otherwise(None)
    )


def tradable_cs_zscore(
    col: str,
    *,
    date_col: str = "date",
    halted_col: str = "halted",
    winsor_low: float = 0.01,
    winsor_high: float = 0.99,
) -> pl.Expr:
    """당일 거래 가능(`halted == 0`) 유니버스 내 Winsorize(1%-99%) + Z-Score."""
    is_tradable = pl.col(halted_col) == 0
    val = pl.when(is_tradable).then(pl.col(col).cast(pl.Float64).fill_nan(None)).otherwise(None)
    q_lo = val.quantile(winsor_low, interpolation="linear").over(date_col)
    q_hi = val.quantile(winsor_high, interpolation="linear").over(date_col)
    clipped = val.clip(q_lo, q_hi)
    cnt = clipped.count().over(date_col)
    mean = clipped.mean().over(date_col)
    std = clipped.std(ddof=1).over(date_col)
    return (
        pl.when(clipped.is_not_null() & (cnt >= 2) & std.is_not_null() & (std > EPS))
        .then((clipped - mean) / std)
        .otherwise(None)
    )


def rolling_zscore(expr: pl.Expr, window: int, *, min_samples: int | None = None) -> pl.Expr:
    """엄격 인과 시계열 롤링 Z-score."""
    ms = window if min_samples is None else min_samples
    mean = expr.rolling_mean(window_size=window, min_samples=ms)
    std = expr.rolling_std(window_size=window, min_samples=ms, ddof=1)
    return safe_div(expr - mean, std)
