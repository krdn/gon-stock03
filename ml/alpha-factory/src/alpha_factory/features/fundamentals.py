"""축 3: PIT 펀더멘털·교호작용 피처 (`fn_*`)."""

from __future__ import annotations

import polars as pl

from alpha_factory.features._common import safe_div, tradable_cs_rank

FUNDAMENTAL_BASE_FEATURES: tuple[str, ...] = (
    "fn_earnings_yield",
    "fn_book_yield",
    "fn_roe",
    "fn_eps_growth",
    "fn_revenue_growth",
    "fn_days_since_filing",
)

FUNDAMENTAL_INTERACTION_FEATURES: tuple[str, ...] = (
    "fn_value_x_mom_60d",
    "fn_ey_x_mom_20d",
    "fn_quality_x_lowvol_20d",
    "fn_by_x_foreign_5d",
    "fn_by_x_foreign_20d",
    "fn_growth_x_mom_60d",
)

FUNDAMENTAL_FEATURES: tuple[str, ...] = (
    *FUNDAMENTAL_BASE_FEATURES,
    *FUNDAMENTAL_INTERACTION_FEATURES,
)


def _fiscal_period_sort_key(col: str = "fiscal_period") -> pl.Expr:
    """`YYYYQ1/Q2/Q3/FY`를 시간순 정렬 키(`YYYY-1..YYYY-4`)로 변환한다(비표준 문자열은 원문 유지)."""
    s = pl.col(col).cast(pl.String)
    return (
        pl.when(s.str.contains(r"^\d{4}Q1$"))
        .then(s.str.slice(0, 4) + "-1")
        .when(s.str.contains(r"^\d{4}Q2$"))
        .then(s.str.slice(0, 4) + "-2")
        .when(s.str.contains(r"^\d{4}Q3$"))
        .then(s.str.slice(0, 4) + "-3")
        .when(s.str.contains(r"^\d{4}FY$"))
        .then(s.str.slice(0, 4) + "-4")
        .otherwise(s)
    )


def compute_fundamental_base_features(
    keys: pl.DataFrame,
    fundamentals: pl.DataFrame,
) -> pl.DataFrame:
    """`filing_date < date` 엄격 PIT as-of 조인으로 기본 재무 피처를 계산한다.

    동일 `(code, filing_date)`에 복수 `fiscal_period`가 존재하면
    시간순(`YYYYQ1 < Q2 < Q3 < FY`) 마지막 행을 선택한다.
    또한 이미 더 최신 회계기간이 공시된 이후 뒤늦게 접수된 과거 회계기간의
    정정공시(예: `2026Q3` 공시 후 `2023FY` 정정)는 인과적 누적 최댓값 필터로
    배제하여 최신 재무 수치가 구버전으로 되돌아가지 않게 한다.
    `fundamentals`가 비어 있으면 모든 피처를 `null`로 채워 반환한다.
    """
    base_keys = keys.select(["code", "date"]).sort(["code", "date"])
    if fundamentals.height == 0:
        return base_keys.with_columns(
            [pl.lit(None, dtype=pl.Float64).alias(c) for c in FUNDAMENTAL_BASE_FEATURES]
        )

    dedup = (
        fundamentals.with_columns(_fiscal_period_sort_key("fiscal_period").alias("_fp_key"))
        .sort(["code", "filing_date", "_fp_key"])
        .unique(subset=["code", "filing_date"], keep="last", maintain_order=True)
        .sort(["code", "filing_date"])
        .with_columns(pl.col("_fp_key").cum_max().over("code").alias("_fp_cum_max"))
        .filter(pl.col("_fp_key") >= pl.col("_fp_cum_max"))
        .drop(["_fp_key", "_fp_cum_max"])
    )

    # allow_exact_matches=False: filing_date == date 및 > date 절대 배제
    joined = base_keys.sort(["date", "code"]).join_asof(
        dedup.sort(["filing_date", "code"]),
        left_on="date",
        right_on="filing_date",
        by="code",
        strategy="backward",
        allow_exact_matches=False,
        check_sortedness=False,
    )

    out = joined.with_columns(
        safe_div(pl.lit(1.0), pl.col("per")).alias("fn_earnings_yield"),
        safe_div(pl.lit(1.0), pl.col("pbr")).alias("fn_book_yield"),
        pl.col("roe").cast(pl.Float64).alias("fn_roe"),
        pl.col("eps_growth").cast(pl.Float64).alias("fn_eps_growth"),
        pl.col("revenue_growth").cast(pl.Float64).alias("fn_revenue_growth"),
        (pl.col("date") - pl.col("filing_date"))
        .dt.total_days()
        .cast(pl.Float64)
        .alias("fn_days_since_filing"),
    )
    return out.select(["code", "date", *FUNDAMENTAL_BASE_FEATURES]).sort(["code", "date"])


def add_fundamental_interaction_features(panel: pl.DataFrame) -> pl.DataFrame:
    """트랙 횡단면 패널에서 재무×모멘텀/저변동/수급 교호항을 추가한다."""
    by_r = tradable_cs_rank("fn_book_yield") - 0.5
    ey_r = tradable_cs_rank("fn_earnings_yield") - 0.5
    roe_r = tradable_cs_rank("fn_roe") - 0.5
    epsg_r = tradable_cs_rank("fn_eps_growth") - 0.5
    mom20_r = tradable_cs_rank("pv_ret_20d") - 0.5
    mom60_r = tradable_cs_rank("pv_ret_60d") - 0.5
    lowvol20_r = 0.5 - tradable_cs_rank("pv_vol_20d")
    f5_r = tradable_cs_rank("fl_foreign_adv_5d") - 0.5
    f20_r = tradable_cs_rank("fl_foreign_adv_20d") - 0.5

    return panel.with_columns(
        (by_r * mom60_r).alias("fn_value_x_mom_60d"),
        (ey_r * mom20_r).alias("fn_ey_x_mom_20d"),
        (roe_r * lowvol20_r).alias("fn_quality_x_lowvol_20d"),
        (by_r * f5_r).alias("fn_by_x_foreign_5d"),
        (by_r * f20_r).alias("fn_by_x_foreign_20d"),
        (epsg_r * mom60_r).alias("fn_growth_x_mom_60d"),
    )
