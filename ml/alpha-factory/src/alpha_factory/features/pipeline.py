"""6축 PIT 피처 파이프라인 오케스트레이터(`ai-alpha-features-v1`)."""

from __future__ import annotations

import datetime as dt
from typing import Literal

import polars as pl

from alpha_factory.data import (
    FORBIDDEN_FEATURE_COLUMNS,
    VALID_TRACKS,
    PitWarehouseData,
    TrackName,
)
from alpha_factory.features._common import (
    date_to_quarter_expr,
    sanitize_columns,
    tradable_cs_rank,
    tradable_cs_zscore,
)
from alpha_factory.features.flows import (
    FLOW_FEATURES,
    add_flow_divergence_features,
    compute_flow_ts_features,
)
from alpha_factory.features.fundamentals import (
    FUNDAMENTAL_FEATURES,
    add_fundamental_interaction_features,
    compute_fundamental_base_features,
)
from alpha_factory.features.graph_lag import (
    GRAPH_FEATURES,
    add_track_excess_features,
    compute_etf_graph_features,
    compute_us_beta_features,
)
from alpha_factory.features.macro import (
    MACRO_FEATURES,
    MACRO_SERIES_FEATURES,
    add_regime_breadth_features,
    compute_macro_series_features,
)
from alpha_factory.features.micro import MICRO_FEATURES, compute_micro_features
from alpha_factory.features.price_vol import (
    PRICE_VOL_FEATURES,
    PRICE_VOL_RAW_ONLY,
    compute_price_vol_features,
)

FEATURE_SPEC_VERSION = "ai-alpha-features-v1"
NormalizeMode = Literal["rank", "zscore", "none"]

_FEATURE_AXES: dict[str, tuple[str, ...]] = {
    "price_vol": PRICE_VOL_FEATURES,
    "flows": FLOW_FEATURES,
    "fundamentals": FUNDAMENTAL_FEATURES,
    "graph_lag": GRAPH_FEATURES,
    "micro": MICRO_FEATURES,
    "macro": MACRO_FEATURES,
}

# 횡단면 정규화(Winsorize + Rank/Z-score)에서 제외하는 컬럼(거시 스칼라 + 원시 이진/비율)
NON_CS_NORMALIZED_FEATURES: frozenset[str] = frozenset(MACRO_FEATURES) | PRICE_VOL_RAW_ONLY


def get_feature_axes() -> dict[str, list[str]]:
    """6개 피처 축별 결정론적 피처 목록을 반환한다."""
    return {axis: list(cols) for axis, cols in _FEATURE_AXES.items()}


def get_feature_names() -> list[str]:
    """전체 6축 피처의 결정론적 순서를 반환한다(중복 0건, 150+개)."""
    names: list[str] = []
    for cols in _FEATURE_AXES.values():
        names.extend(cols)
    return names


def _assert_no_forbidden_columns(dataset: PitWarehouseData) -> None:
    """피처 파이프라인 입력에 정적 미래 정보 컬럼(`is_delisted` 등)이 없음을 강제한다."""
    tables = {
        "membership": dataset.membership,
        "bars": dataset.bars,
        "flows": dataset.flows,
        "fundamentals": dataset.fundamentals,
        "macro": dataset.macro,
        "etf_graph": dataset.etf_graph,
        "microstructure": dataset.microstructure,
    }
    for name, df in tables.items():
        leaked = FORBIDDEN_FEATURE_COLUMNS.intersection(df.columns)
        if leaked:
            raise ValueError(
                f"테이블 '{name}'에 금지된 피처 컬럼이 포함되어 있습니다: {sorted(leaked)}"
            )


def _parse_optional_date(val: str | dt.date | None) -> dt.date | None:
    if val is None:
        return None
    if isinstance(val, dt.date):
        return val
    return dt.date.fromisoformat(val)


def build_features(
    dataset: PitWarehouseData,
    *,
    track: TrackName,
    normalize: NormalizeMode = "rank",
    as_of_date: str | dt.date | None = None,
    start_date: str | dt.date | None = None,
) -> pl.DataFrame:
    """6축 PIT 피처 텐서를 생성한다.

    Args:
        dataset: `PitWarehouseReader.load_all()`로 적재한 읽기 전용 번들.
        track: 대상 트랙(`"krx_stock_s"` 또는 `"krx_etf_e"`).
        normalize: 종목별 피처(축 1~5) 횡단면 정규화 모드.
            - `"rank"` (기본): 당일 트랙 거래 가능(`halted == 0`) 유니버스 내
              Winsorize(1%-99%) + Rank(0~1).
            - `"zscore"`: Winsorize(1%-99%) + Z-Score.
            - `"none"`: 원시 시계열/PIT 피처 그대로 반환.
        as_of_date: 상한 거래일(포함). 지정 시 모든 원천 테이블을 해당 시점 기준 PIT 절단한다.
            (지정하지 않아도 모든 연산은 엄격 인과이므로 `t` 행은 `> t` 데이터에 불변이다.)
        start_date: 출력 하한 거래일(포함). 시계열 워밍업 계산 후 출력 직전에만 필터링한다.

    Returns:
        `(date, code)` 오름차순으로 정렬된 `pl.DataFrame`.
        컬럼: `["date", "code", "track", *get_feature_names()]`.
        모든 피처는 `Float64`이며 `inf`/`-inf`/`NaN`은 일괄 `null`로 정화된다.
    """
    if track not in VALID_TRACKS:
        raise ValueError(f"지원하지 않는 트랙입니다: {track!r}")
    if normalize not in ("rank", "zscore", "none"):
        raise ValueError(f"지원하지 않는 normalize 모드입니다: {normalize!r}")

    _assert_no_forbidden_columns(dataset)

    feature_names = get_feature_names()
    empty_schema: dict[str, pl.DataType] = {
        "date": pl.Date,
        "code": pl.String,
        "track": pl.String,
        **{c: pl.Float64 for c in feature_names},
    }

    cutoff = _parse_optional_date(as_of_date)
    lower = _parse_optional_date(start_date)

    bars = dataset.bars
    flows = dataset.flows
    fundamentals = dataset.fundamentals
    macro = dataset.macro
    etf_graph = dataset.etf_graph
    micro = dataset.microstructure

    if cutoff is not None:
        bars = bars.filter(pl.col("date") <= cutoff)
        flows = flows.filter(pl.col("date") <= cutoff)
        fundamentals = fundamentals.filter(pl.col("filing_date") < cutoff)
        macro = macro.filter(pl.col("available_date") <= cutoff)
        etf_graph = etf_graph.filter(pl.col("as_of_date") <= cutoff)
        micro = micro.filter(pl.col("date") <= cutoff)

    # 1. 워밍업 구간 포함 전체 봉 기준 종목별 엄격 인과 시계열 피처 산출
    track_membership = (
        dataset.membership.filter(pl.col("track") == track)
        .select(["as_of_quarter", "code", "track"])
        .unique(subset=["as_of_quarter", "code"], keep="last", maintain_order=True)
    )
    if bars.height == 0 or track_membership.height == 0:
        return pl.DataFrame(
            {col: pl.Series(col, [], dtype=dtype) for col, dtype in empty_schema.items()}
        )

    pv_all = compute_price_vol_features(bars)
    pv_all = sanitize_columns(pv_all, PRICE_VOL_FEATURES)

    # 트랙 멤버십이 실제로 존재하는 날짜만 횡단면 패널로 선별(정확 분기 매칭)
    track_codes = track_membership.select(["code"]).unique()
    pv_track_keys = (
        pv_all.select(["code", "date", "halted"])
        .join(track_codes, on="code", how="inner")
        .with_columns(date_to_quarter_expr("date").alias("as_of_quarter"))
        .join(track_membership, on=["as_of_quarter", "code"], how="inner")
        .select(["date", "code", "track", "halted"])
        .sort(["date", "code"])
    )
    if pv_track_keys.height == 0:
        return pl.DataFrame(
            {col: pl.Series(col, [], dtype=dtype) for col, dtype in empty_schema.items()}
        )

    # 트랙 소속 종목 전체 시계열(워밍업 포함)만 수급/재무/미시/미국베타에 투입
    pv_track_ts = pv_all.join(track_codes, on="code", how="inner").sort(["code", "date"])
    flow_ts = compute_flow_ts_features(pv_track_ts, flows)
    flow_ts = sanitize_columns(flow_ts, [c for c in flow_ts.columns if c not in ("code", "date")])

    fund_ts = compute_fundamental_base_features(pv_track_ts, fundamentals)
    fund_ts = sanitize_columns(fund_ts, [c for c in fund_ts.columns if c not in ("code", "date")])

    micro_ts = compute_micro_features(pv_track_ts, micro)
    micro_ts = sanitize_columns(micro_ts, [c for c in micro_ts.columns if c not in ("code", "date")])

    # 2. 거래일 캘린더 기준 PIT 거시 시계열 & 미국장 60일 베타
    trading_cal = pv_all.select(["date"]).unique().sort("date")
    macro_ts = compute_macro_series_features(trading_cal, macro)
    macro_ts = sanitize_columns(
        macro_ts,
        [*MACRO_SERIES_FEATURES, "_sp500_ret_1d", "_nasdaq_ret_1d", "_vix_ret_1d"],
    )

    us_beta_ts = compute_us_beta_features(pv_track_ts, macro_ts)
    us_beta_ts = sanitize_columns(
        us_beta_ts, [c for c in us_beta_ts.columns if c not in ("code", "date")]
    )

    # 3. 횡단면 패널 조립 (정확 분기 멤버십만 포함)
    panel = (
        pv_track_keys.join(
            pv_track_ts.select(["code", "date", *PRICE_VOL_FEATURES]),
            on=["code", "date"],
            how="left",
        )
        .join(flow_ts, on=["code", "date"], how="left")
        .join(fund_ts, on=["code", "date"], how="left")
        .join(micro_ts, on=["code", "date"], how="left")
        .join(us_beta_ts, on=["code", "date"], how="left")
        .join(macro_ts.select(["date", *MACRO_SERIES_FEATURES]), on="date", how="left")
        .sort(["date", "code"])
    )

    # 4. ETF 그래프 피어 잔차 (구성종목은 전체 봉 수익률 사용, 엄격 as_of_date <= T)
    etf_feats = compute_etf_graph_features(
        panel=panel,
        all_returns=pv_all.select(
            ["date", "code", "pv_ret_1d", "pv_ret_5d", "pv_ret_10d", "pv_ret_20d"]
        ),
        etf_graph=etf_graph,
    )
    panel = panel.join(etf_feats, on=["date", "code"], how="left").sort(["date", "code"])

    # 5. 당일 트랙 횡단면 파생 피처 (정규화 전 원시 스케일 기반)
    panel = add_flow_divergence_features(panel)
    panel = add_fundamental_interaction_features(panel)
    panel = add_track_excess_features(panel)
    panel = add_regime_breadth_features(panel)
    panel = sanitize_columns(panel, feature_names)

    # 6. 당일 트랙 거래 가능(`halted == 0`) 유니버스 내 횡단면 정규화
    if normalize != "none":
        norm_cols = [c for c in feature_names if c not in NON_CS_NORMALIZED_FEATURES]
        if normalize == "rank":
            norm_exprs = [tradable_cs_rank(c).alias(c) for c in norm_cols]
        else:
            norm_exprs = [tradable_cs_zscore(c).alias(c) for c in norm_cols]
        panel = panel.with_columns(norm_exprs)
        panel = sanitize_columns(panel, norm_cols)

    # 7. 출력 하한 필터 및 최종 안전 검증
    if lower is not None:
        panel = panel.filter(pl.col("date") >= lower)

    out_cols = ["date", "code", "track", *feature_names]
    leaked_out = FORBIDDEN_FEATURE_COLUMNS.intersection(out_cols)
    if leaked_out:
        raise ValueError(f"금지 컬럼 출력 차단: {sorted(leaked_out)}")

    return panel.select(out_cols).sort(["date", "code"])
