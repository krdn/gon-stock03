"""비용·위험 조정 학습 타깃 산출 모듈(피처 파이프라인과 완전 분리).

주의:
    이 모듈은 의도적으로 미래 가격(`t+1..t+H`)을 참조하므로 **학습 라벨링 전용**이다.
    피처 파이프라인(`alpha_factory.features`)에서 절대 import하지 않는다.
"""

from __future__ import annotations

import math
from typing import Literal

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view
import polars as pl

from alpha_factory.data import VALID_TRACKS, TrackName
from alpha_factory.features._common import date_to_quarter_expr, sanitize_columns, tradable_cs_rank

HORIZONS: tuple[int, ...] = (5, 10, 20)

# 트랙별 왕복 마찰(수수료 + 세금 + 슬리피지 기준)
TRACK_ROUNDTRIP_COST: dict[TrackName, float] = {
    "krx_stock_s": 0.0035,
    "krx_etf_e": 0.0010,
}

EntryMode = Literal["close_t", "open_t1"]


def get_target_names(horizons: tuple[int, ...] = HORIZONS) -> list[str]:
    """결정론적 타깃 컬럼 목록을 반환한다."""
    names: list[str] = []
    for h in horizons:
        names.extend([f"y_rank_{h}d", f"y_meta_{h}d", f"y_meta_ret_{h}d"])
    return names


def _compute_triple_barrier_series(
    adj_o: np.ndarray,
    adj_h: np.ndarray,
    adj_l: np.ndarray,
    adj_c: np.ndarray,
    halted: np.ndarray,
    vol20_daily: np.ndarray,
    *,
    horizon: int,
    k_up: float,
    k_dn: float,
    vol_min: float,
    cost: float,
    entry_mode: EntryMode,
) -> tuple[np.ndarray, np.ndarray]:
    """단일 종목 시계열에 대한 Triple-Barrier 순수익률과 이진 승패 라벨을 계산한다.

    장벽 감시 구간 계약:
        - `"close_t"`: `t`일 종가 진입, `t+1 .. t+H` (`H`거래일) 장중 고저 감시,
          수직 장벽은 `t+H`일 종가.
        - `"open_t1"`: `t+1`일 시가 진입, 진입일 `t+1` 장중 고저를 **포함한**
          `t+1 .. t+1+H` (`H+1`거래일) 감시, 수직 장벽은 `t+1+H`일 종가.
          (시가 진입 직후 당일 장중 급등락으로 장벽을 터치하는 경우를 반영하며,
          진입일 고·저 동시 터치 시에도 보수적 하한 규칙을 적용한다.)

    동일 거래일에 상한·하한 장벽을 동시에 터치하면 낙관 편향을 막기 위해
    보수적으로 하한(`-k_dn * sigma_h`) 체결로 판정한다.
    거래정지(`halted == 1` 또는 `adj_h/l <= 0`)일에는 장벽 체결을 건너뛴다.
    """
    n = len(adj_c)
    meta_ret = np.full(n, np.nan, dtype=np.float64)
    meta_lbl = np.full(n, np.nan, dtype=np.float64)

    shift_entry = 0 if entry_mode == "close_t" else 1
    max_t = n - horizon - shift_entry
    if max_t <= 0:
        return meta_lbl, meta_ret

    sqrt_h = math.sqrt(float(horizon))
    end_idx = shift_entry + max_t + horizon
    # close_t: [t+1 .. t+H] (길이 H), open_t1: [t+1 .. t+1+H] (진입일 t+1 장중 포함, 길이 H+1)
    win_start = 1
    win_len = horizon if entry_mode == "close_t" else horizon + 1
    hi_win = sliding_window_view(adj_h[win_start:end_idx], win_len)
    lo_win = sliding_window_view(adj_l[win_start:end_idx], win_len)
    halted_win = sliding_window_view(halted[win_start:end_idx], win_len)

    if entry_mode == "close_t":
        p0 = adj_c[:max_t]
        ok_entry = halted[:max_t] == 0
    else:
        p0 = adj_o[1 : 1 + max_t]
        ok_entry = (halted[:max_t] == 0) & (halted[1 : 1 + max_t] == 0)

    vol_slice = vol20_daily[:max_t]
    ok_t = ok_entry & np.isfinite(vol_slice) & np.isfinite(p0) & (p0 > 0.0)
    safe_p0 = np.where(ok_t, p0, 1.0)

    sigma_h = np.maximum(np.where(ok_t, vol_slice, vol_min), vol_min) * sqrt_h
    upper = k_up * sigma_h
    lower = -k_dn * sigma_h

    valid_bar = (
        (halted_win == 0)
        & np.isfinite(hi_win)
        & np.isfinite(lo_win)
        & (hi_win > 0.0)
        & (lo_win > 0.0)
    )
    hit_up = valid_bar & ((hi_win / safe_p0[:, None] - 1.0) >= upper[:, None])
    hit_dn = valid_bar & ((lo_win / safe_p0[:, None] - 1.0) <= lower[:, None])
    hit_any = hit_up | hit_dn
    has_hit = np.any(hit_any, axis=1)
    first_idx = np.argmax(hit_any, axis=1)
    row_idx = np.arange(max_t)
    # 동시 터치 시 first_dn=True로 보수적 하한 판정
    first_is_dn = hit_dn[row_idx, first_idx]
    barrier_ret = np.where(first_is_dn, lower, upper)

    exit_c = adj_c[shift_entry + horizon : end_idx]
    vert_ok = np.isfinite(exit_c) & (exit_c > 0.0)
    vert_ret = np.where(vert_ok, exit_c / safe_p0 - 1.0, np.nan)

    gross = np.where(has_hit, barrier_ret, vert_ret)
    net = np.where(ok_t & np.isfinite(gross), gross - cost, np.nan)
    lbl = np.where(np.isfinite(net), np.where(net > 0.0, 1.0, 0.0), np.nan)

    meta_ret[:max_t] = net
    meta_lbl[:max_t] = lbl
    return meta_lbl, meta_ret


def build_targets(
    bars: pl.DataFrame,
    membership: pl.DataFrame,
    *,
    track: TrackName,
    horizons: tuple[int, ...] = HORIZONS,
    entry_mode: EntryMode = "close_t",
    k_up: float = 1.5,
    k_dn: float = 1.5,
    vol_min: float = 0.005,
    roundtrip_cost: float | None = None,
) -> pl.DataFrame:
    """변동성 조정 횡단면 순위 타깃(`y_rank_{H}d`)과 Triple-Barrier 메타 타깃을 생성한다.

    Args:
        bars: `code, date, adj_o, adj_h, adj_l, adj_c, halted` 포함 일봉 DataFrame.
        membership: `as_of_quarter, code, track` 포함 멤버십 DataFrame.
        track: 대상 트랙(`"krx_stock_s"` 또는 `"krx_etf_e"`).
        horizons: 예측 지평(거래일). 기본 `(5, 10, 20)`.
        entry_mode:
            - `"close_t"` (기본): `t`일 종가(`adj_c[t]`) 진입 → `t+H`일 종가(`adj_c[t+H]`) 청산.
              종목별 마지막 `H`거래일은 `null`.
            - `"open_t1"`: 익일 시가(`adj_o[t+1]`) 진입 → `t+1+H`일 종가 청산.
              Triple-Barrier는 진입일 `t+1`의 장중 고저를 포함한 `t+1..t+1+H` 구간을 감시한다.
              종목별 마지막 `H+1`거래일은 `null`.
        k_up: Triple-Barrier 상한 배수(`+k_up * vol20_daily * sqrt(H)`).
        k_dn: Triple-Barrier 하한 배수(`-k_dn * vol20_daily * sqrt(H)`).
        vol_min: 일간 변동성 하한(0 나눗셈 방지, 기본 `0.005`).
        roundtrip_cost: 왕복 거래비용 오버라이드. 미지정 시 `TRACK_ROUNDTRIP_COST[track]`.

    Returns:
        `(date, code)` 오름차순 DataFrame (`date, code, track, y_rank_{H}d, y_meta_{H}d, y_meta_ret_{H}d`).
    """
    if track not in VALID_TRACKS:
        raise ValueError(f"지원하지 않는 트랙입니다: {track!r}")
    if entry_mode not in ("close_t", "open_t1"):
        raise ValueError(f"지원하지 않는 entry_mode입니다: {entry_mode!r}")

    cost = TRACK_ROUNDTRIP_COST[track] if roundtrip_cost is None else float(roundtrip_cost)
    target_names = get_target_names(horizons)
    empty_schema: dict[str, pl.DataType] = {
        "date": pl.Date,
        "code": pl.String,
        "track": pl.String,
        **{c: pl.Float64 for c in target_names},
    }

    track_membership = (
        membership.filter(pl.col("track") == track)
        .select(["as_of_quarter", "code", "track"])
        .unique(subset=["as_of_quarter", "code"], keep="last", maintain_order=True)
    )
    if bars.height == 0 or track_membership.height == 0:
        return pl.DataFrame(
            {col: pl.Series(col, [], dtype=dtype) for col, dtype in empty_schema.items()}
        )

    track_codes = track_membership.select(["code"]).unique()
    df = (
        bars.select(["code", "date", "adj_o", "adj_h", "adj_l", "adj_c", "halted"])
        .join(track_codes, on="code", how="inner")
        .sort(["code", "date"])
    )

    # 시점 t 이전(<= t) 일간 실현변동성 Vol20
    prev_c = pl.col("adj_c").shift(1).over("code")
    ret_1d = (
        pl.when((prev_c > 0.0) & (pl.col("adj_c") > 0.0))
        .then((pl.col("adj_c") - prev_c) / prev_c)
        .otherwise(None)
    )
    df = df.with_columns(
        ret_1d.rolling_std(20, min_samples=20, ddof=1).over("code").alias("_vol20_daily")
    )

    # 1차 타깃용 미래 H일 수익률
    fwd_exprs: list[pl.Expr] = []
    for h in horizons:
        if entry_mode == "close_t":
            p0 = pl.when((pl.col("halted") == 0) & (pl.col("adj_c") > 0.0)).then(pl.col("adj_c")).otherwise(None)
            p1 = pl.col("adj_c").shift(-h).over("code")
        else:
            next_halted = pl.col("halted").shift(-1).over("code")
            next_o = pl.col("adj_o").shift(-1).over("code")
            p0 = pl.when((pl.col("halted") == 0) & (next_halted == 0) & (next_o > 0.0)).then(next_o).otherwise(None)
            p1 = pl.col("adj_c").shift(-(h + 1)).over("code")
        fwd_exprs.append(
            pl.when(p0.is_not_null() & p1.is_not_null() & (p1 > 0.0))
            .then(p1 / p0 - 1.0)
            .otherwise(None)
            .alias(f"_fwd_ret_{h}d")
        )
    df = df.with_columns(fwd_exprs)

    # 2차 타깃: 종목별 Triple-Barrier
    meta_parts: list[pl.DataFrame] = []
    for _, grp in df.group_by("code", maintain_order=True):
        adj_o = grp["adj_o"].to_numpy()
        adj_h = grp["adj_h"].to_numpy()
        adj_l = grp["adj_l"].to_numpy()
        adj_c = grp["adj_c"].to_numpy()
        halted = grp["halted"].to_numpy()
        vol20 = grp["_vol20_daily"].fill_null(float("nan")).to_numpy()

        part_dict: dict[str, object] = {
            "code": grp["code"],
            "date": grp["date"],
        }
        for h in horizons:
            lbl, net = _compute_triple_barrier_series(
                adj_o,
                adj_h,
                adj_l,
                adj_c,
                halted,
                vol20,
                horizon=h,
                k_up=k_up,
                k_dn=k_dn,
                vol_min=vol_min,
                cost=cost,
                entry_mode=entry_mode,
            )
            part_dict[f"y_meta_{h}d"] = lbl
            part_dict[f"y_meta_ret_{h}d"] = net
        meta_parts.append(pl.DataFrame(part_dict))

    meta_df = pl.concat(meta_parts, how="vertical") if meta_parts else pl.DataFrame(
        {"code": pl.Series([], dtype=pl.String), "date": pl.Series([], dtype=pl.Date)}
    )

    # 트랙 분기 멤버십으로 패널 축소 후 횡단면 시장중립 순위 산출
    panel = (
        df.with_columns(date_to_quarter_expr("date").alias("as_of_quarter"))
        .join(track_membership, on=["as_of_quarter", "code"], how="inner")
        .join(meta_df, on=["code", "date"], how="left")
        .sort(["date", "code"])
    )

    rank_exprs: list[pl.Expr] = []
    for h in horizons:
        fwd = pl.col(f"_fwd_ret_{h}d")
        mkt_mean = fwd.mean().over("date")
        denom = pl.when(pl.col("_vol20_daily").is_not_null()).then(
            pl.col("_vol20_daily").clip(lower_bound=vol_min)
        ).otherwise(None)
        resid_col = f"_vol_adj_resid_{h}d"
        panel = panel.with_columns(
            pl.when(fwd.is_not_null() & denom.is_not_null())
            .then((fwd - mkt_mean) / denom)
            .otherwise(None)
            .alias(resid_col)
        )
        rank_exprs.append(
            tradable_cs_rank(resid_col, winsor_low=0.0, winsor_high=1.0).alias(f"y_rank_{h}d")
        )

    panel = panel.with_columns(rank_exprs)
    panel = sanitize_columns(panel, target_names)
    return panel.select(["date", "code", "track", *target_names]).sort(["date", "code"])
