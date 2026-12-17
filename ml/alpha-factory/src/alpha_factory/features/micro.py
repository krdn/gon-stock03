"""축 5: 장중 미시구조 피처 (`ms_*`)."""

from __future__ import annotations

import polars as pl

_MICRO_COLS: tuple[str, ...] = (
    "open30_ret",
    "vwap_dev",
    "cttr_mean",
    "obi_close",
    "buy_volume_ratio",
)

MICRO_FEATURES: tuple[str, ...] = tuple(
    name
    for col in _MICRO_COLS
    for name in (f"ms_{col}", f"ms_{col}_ma5", f"ms_{col}_ma20", f"ms_{col}_chg_5d")
)


def compute_micro_features(keys: pl.DataFrame, microstructure: pl.DataFrame) -> pl.DataFrame:
    """종목별 장중 미시구조 시계열 피처(`tick_count > 0` 사전 필터 전제)를 계산한다.

    `microstructure`가 비어 있으면 모든 피처를 `null`로 안전 마스킹한다.
    """
    base_keys = keys.select(["code", "date"]).sort(["code", "date"])
    if microstructure.height == 0:
        return base_keys.with_columns(
            [pl.lit(None, dtype=pl.Float64).alias(c) for c in MICRO_FEATURES]
        )

    df = base_keys.join(
        microstructure.sort(["code", "date"]),
        on=["code", "date"],
        how="left",
    ).sort(["code", "date"])

    exprs: list[pl.Expr] = []
    for col in _MICRO_COLS:
        s = pl.col(col).cast(pl.Float64).fill_nan(None)
        exprs.append(s.alias(f"ms_{col}"))
        exprs.append(s.rolling_mean(5, min_samples=2).over("code").alias(f"ms_{col}_ma5"))
        exprs.append(s.rolling_mean(20, min_samples=5).over("code").alias(f"ms_{col}_ma20"))
        exprs.append((s - s.shift(5).over("code")).alias(f"ms_{col}_chg_5d"))

    return df.with_columns(exprs).select(["code", "date", *MICRO_FEATURES])
