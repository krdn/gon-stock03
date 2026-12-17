"""축 4: 섹터·ETF 그래프 전파(Lead-Lag) 및 미국장 베타 피처 (`gr_*`)."""

from __future__ import annotations

import datetime as dt

import numpy as np
import polars as pl

from alpha_factory.features._common import EPS, safe_div

_ETF_HORIZONS: tuple[int, ...] = (1, 5, 10, 20)
_EXCESS_HORIZONS: tuple[int, ...] = (1, 5, 10, 20, 60)

GRAPH_ETF_FEATURES: tuple[str, ...] = (
    *(f"gr_etf_peer_ret_{h}d" for h in _ETF_HORIZONS),
    *(f"gr_etf_peer_resid_{h}d" for h in _ETF_HORIZONS),
    "gr_etf_membership_count",
    "gr_etf_total_weight",
)

GRAPH_EXCESS_FEATURES: tuple[str, ...] = tuple(
    f"gr_track_excess_ret_{h}d" for h in _EXCESS_HORIZONS
)

GRAPH_US_FEATURES: tuple[str, ...] = (
    "gr_beta_sp500_60d",
    "gr_beta_nasdaq_60d",
    "gr_resid_sp500_1d",
    "gr_resid_nasdaq_1d",
    "gr_corr_sp500_60d",
    "gr_corr_vix_60d",
)

GRAPH_FEATURES: tuple[str, ...] = (
    *GRAPH_ETF_FEATURES,
    *GRAPH_EXCESS_FEATURES,
    *GRAPH_US_FEATURES,
)


def compute_etf_graph_features(
    panel: pl.DataFrame,
    all_returns: pl.DataFrame,
    etf_graph: pl.DataFrame,
) -> pl.DataFrame:
    """`pit_etf_graph` 기반 Leave-One-Out ETF 바스켓 피어 수익률·잔차를 계산한다.

    엄격 PIT: 각 거래일 `T`에 대해 `as_of_date <= T` 중 최신 스냅샷만 사용하며,
    스냅샷 이전 과거 구간은 모두 `null`로 유지한다.
    반환은 `(date, code, *GRAPH_ETF_FEATURES)`이다.
    """
    keys = panel.select(["date", "code"]).sort(["date", "code"])
    if keys.height == 0 or etf_graph.height == 0:
        return keys.with_columns(
            [pl.lit(None, dtype=pl.Float64).alias(c) for c in GRAPH_ETF_FEATURES]
        )

    valid_graph = etf_graph.filter(
        pl.col("weight").is_finite() & (pl.col("weight") > 0.0)
    ).sort(["as_of_date", "etf_code", "constituent_code"])

    if valid_graph.height == 0:
        return keys.with_columns(
            [pl.lit(None, dtype=pl.Float64).alias(c) for c in GRAPH_ETF_FEATURES]
        )

    snap_dates_df = valid_graph.select(["as_of_date"]).unique().sort("as_of_date")
    panel_dates_df = keys.select(["date"]).unique().sort("date")
    date_to_snap = panel_dates_df.join_asof(
        snap_dates_df,
        left_on="date",
        right_on="as_of_date",
        strategy="backward",
        allow_exact_matches=True,
    ).filter(pl.col("as_of_date").is_not_null())

    if date_to_snap.height == 0:
        return keys.with_columns(
            [pl.lit(None, dtype=pl.Float64).alias(c) for c in GRAPH_ETF_FEATURES]
        )

    # 스냅샷별 적용 거래일 매핑
    snap_groups: dict[dt.date, list[dt.date]] = {}
    for d_val, s_val in date_to_snap.iter_rows():
        snap_groups.setdefault(s_val, []).append(d_val)

    ret_cols = [f"pv_ret_{h}d" for h in _ETF_HORIZONS]
    # 패널에 실제 존재하는 (date, code) 집합만 결과로 출력하기 위해 스냅샷별로 집계
    out_frames: list[pl.DataFrame] = []

    for snap_date in sorted(snap_groups.keys()):
        target_dates = sorted(snap_groups[snap_date])
        t_count = len(target_dates)
        date_idx_map = {d_val: i for i, d_val in enumerate(target_dates)}

        snap_rows = valid_graph.filter(pl.col("as_of_date") == snap_date).sort(
            ["etf_code", "constituent_code"]
        )
        const_codes = sorted(snap_rows["constituent_code"].unique().to_list())
        c_count = len(const_codes)
        c_idx_map = {c: i for i, c in enumerate(const_codes)}

        # ETF별 (구성종목 인덱스, 가중치) 정렬 구조체
        etf_members: dict[str, tuple[list[int], list[float]]] = {}
        const_etf_count = np.zeros(c_count, dtype=np.float64)
        const_total_w = np.zeros(c_count, dtype=np.float64)
        for _, etf_c, const_c, w_val in snap_rows.iter_rows():
            ci = c_idx_map[const_c]
            wf = float(w_val)
            idxs, ws = etf_members.setdefault(etf_c, ([], []))
            idxs.append(ci)
            ws.append(wf)
            const_etf_count[ci] += 1.0
            const_total_w[ci] += wf

        sorted_etfs = sorted(etf_members.keys())
        etf_arrays = [
            (np.asarray(etf_members[e][0], dtype=np.intp), np.asarray(etf_members[e][1], dtype=np.float64))
            for e in sorted_etfs
        ]

        # 해당 스냅샷 구간의 (T_k, C) 수익률 텐서 적재
        ret_sub = all_returns.filter(
            pl.col("date").is_in(target_dates) & pl.col("code").is_in(const_codes)
        ).select(["date", "code", *ret_cols])

        r_mats = [np.full((t_count, c_count), np.nan, dtype=np.float64) for _ in _ETF_HORIZONS]
        if ret_sub.height > 0:
            for row in ret_sub.iter_rows():
                ti = date_idx_map[row[0]]
                ci = c_idx_map[row[1]]
                for hi in range(len(_ETF_HORIZONS)):
                    val = row[2 + hi]
                    if val is not None and np.isfinite(val):
                        r_mats[hi][ti, ci] = float(val)

        # Leave-One-Out 피어 수익률 계산 (행 독립 np.sum으로 미래 행 변화에 비트 불변)
        peer_mats = [np.full((t_count, c_count), np.nan, dtype=np.float64) for _ in _ETF_HORIZONS]
        for hi in range(len(_ETF_HORIZONS)):
            r_mat = r_mats[hi]
            peer_num = np.zeros((t_count, c_count), dtype=np.float64)
            peer_den = np.zeros((t_count, c_count), dtype=np.float64)
            for c_idxs, w_vec in etf_arrays:
                r_sub = r_mat[:, c_idxs]
                valid = np.isfinite(r_sub)
                wr = np.where(valid, r_sub * w_vec[None, :], 0.0)
                wv = np.where(valid, w_vec[None, :], 0.0)
                sum_wr = np.sum(wr, axis=1, keepdims=True)
                sum_w = np.sum(wv, axis=1, keepdims=True)
                loo_num = sum_wr - wr
                loo_den = sum_w - wv
                ok = loo_den > EPS
                loo_ret = np.where(ok, loo_num / np.where(ok, loo_den, 1.0), 0.0)
                w_add = np.where(ok, w_vec[None, :], 0.0)
                peer_num[:, c_idxs] += w_add * loo_ret
                peer_den[:, c_idxs] += w_add
            has_peer = peer_den > EPS
            peer_mats[hi] = np.where(has_peer, peer_num / np.where(has_peer, peer_den, 1.0), np.nan)

        # 스냅샷 구간 중 실제 panel에 존재하는 (date, code)만 추출
        panel_sub = keys.filter(
            pl.col("date").is_in(target_dates) & pl.col("code").is_in(const_codes)
        )
        if panel_sub.height == 0:
            continue

        t_arr = np.fromiter((date_idx_map[d] for d in panel_sub["date"].to_list()), dtype=np.intp, count=panel_sub.height)
        c_arr = np.fromiter((c_idx_map[c] for c in panel_sub["code"].to_list()), dtype=np.intp, count=panel_sub.height)

        cols_dict: dict[str, object] = {
            "date": panel_sub["date"],
            "code": panel_sub["code"],
            "gr_etf_membership_count": const_etf_count[c_arr],
            "gr_etf_total_weight": const_total_w[c_arr],
        }
        for hi, h in enumerate(_ETF_HORIZONS):
            p_vals = peer_mats[hi][t_arr, c_arr]
            r_vals = r_mats[hi][t_arr, c_arr]
            cols_dict[f"gr_etf_peer_ret_{h}d"] = p_vals
            cols_dict[f"gr_etf_peer_resid_{h}d"] = r_vals - p_vals
        out_frames.append(pl.DataFrame(cols_dict))

    if not out_frames:
        return keys.with_columns(
            [pl.lit(None, dtype=pl.Float64).alias(c) for c in GRAPH_ETF_FEATURES]
        )

    combined = pl.concat(out_frames, how="vertical")
    return keys.join(combined, on=["date", "code"], how="left").select(
        ["date", "code", *GRAPH_ETF_FEATURES]
    )


def add_track_excess_features(panel: pl.DataFrame) -> pl.DataFrame:
    """트랙 당일 거래 가능(`halted == 0`) 동일비중 평균 대비 초과수익률을 추가한다."""
    is_t = pl.col("halted") == 0
    exprs: list[pl.Expr] = []
    for h in _EXCESS_HORIZONS:
        r_col = f"pv_ret_{h}d"
        tradable_r = pl.when(is_t).then(pl.col(r_col).cast(pl.Float64).fill_nan(None)).otherwise(None)
        mkt_mean = tradable_r.mean().over("date")
        exprs.append((pl.col(r_col) - mkt_mean).alias(f"gr_track_excess_ret_{h}d"))
    return panel.with_columns(exprs)


def compute_us_beta_features(
    bars_ts: pl.DataFrame,
    macro_ts: pl.DataFrame,
) -> pl.DataFrame:
    """미국 지수(`SP500`, `NASDAQCOM`, `VIXCLS`)에 대한 60일 엄격 인과 베타·잔차·상관 계산.

    잔차(`gr_resid_*_1d`)는 당일 수익률 자체 누수를 피하기 위해 전일(`shift(1)`) 베타로
    예상 반응을 산출한다.
    """
    df = bars_ts.select(["code", "date", "pv_ret_1d"]).join(
        macro_ts.select(["date", "_sp500_ret_1d", "_nasdaq_ret_1d", "_vix_ret_1d"]),
        on="date",
        how="left",
    ).sort(["code", "date"])

    r = pl.col("pv_ret_1d").fill_nan(None)
    sp = pl.col("_sp500_ret_1d").fill_nan(None)
    nq = pl.col("_nasdaq_ret_1d").fill_nan(None)
    vx = pl.col("_vix_ret_1d").fill_nan(None)

    cov_sp = pl.rolling_cov(r, sp, window_size=60, min_samples=30, ddof=1).over("code")
    var_sp = pl.when(r.is_not_null() & sp.is_not_null()).then(sp).otherwise(None).rolling_var(
        window_size=60, min_samples=30, ddof=1
    ).over("code")
    cov_nq = pl.rolling_cov(r, nq, window_size=60, min_samples=30, ddof=1).over("code")
    var_nq = pl.when(r.is_not_null() & nq.is_not_null()).then(nq).otherwise(None).rolling_var(
        window_size=60, min_samples=30, ddof=1
    ).over("code")

    corr_sp = pl.rolling_corr(r, sp, window_size=60, min_samples=30).over("code")
    corr_vx = pl.rolling_corr(r, vx, window_size=60, min_samples=30).over("code")

    df = df.with_columns(
        safe_div(cov_sp, var_sp).alias("gr_beta_sp500_60d"),
        safe_div(cov_nq, var_nq).alias("gr_beta_nasdaq_60d"),
        corr_sp.alias("gr_corr_sp500_60d"),
        corr_vx.alias("gr_corr_vix_60d"),
    )

    df = df.with_columns(
        (r - pl.col("gr_beta_sp500_60d").shift(1).over("code") * sp).alias("gr_resid_sp500_1d"),
        (r - pl.col("gr_beta_nasdaq_60d").shift(1).over("code") * nq).alias("gr_resid_nasdaq_1d"),
    )

    return df.select(["code", "date", *GRAPH_US_FEATURES]).sort(["code", "date"])
