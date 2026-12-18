"""통계 검증 지표 · 5요일 편차 · 관측 전용 DSR · 5대 Kill Criteria 판정기."""

from __future__ import annotations

from dataclasses import dataclass, replace
import math
from typing import Any

import numpy as np
import polars as pl
from scipy.stats import norm

from alpha_factory.models.meta_sizer import MetaSizingMode, PortfolioPolicyConfig, simulate_portfolio

_EULER_GAMMA = 0.5772156649015329
_TRADING_DAYS = 252.0

# 소유자 확정 Gate 1 기준선 (`item:783`, 2026-12-18) — 절대 완화 금지
GATE_1A_MIN_RANK_IC: float = 0.030
# 일별 20일 중첩 Rank IC 기준 (연율화 0.30 * sqrt(252) ≈ 4.762; 기존 연율 오적용 0.45 정정)
GATE_1A_MIN_ICIR_DAILY: float = 0.30
GATE_1A_MIN_CPCV_POSITIVE_PATH_RATIO: float = 0.70
GATE_1B_MIN_OOS_POSITIVE_FOLD_RATIO: float = 0.65
GATE_1C_PIT_ADV20_MIN_WON: float = 5_000_000_000.0
GATE_1D_MIN_DSR_OBSERVED: float = 0.95

# 공식 보류 트랙 (승격·Holdout 대상 제외)
SUSPENDED_TRACKS: frozenset[str] = frozenset({"krx_etf_e"})


@dataclass(frozen=True)
class RankIcSummary:
    """일별 횡단면 Spearman Rank IC 요약.

    정의:
        - `icir_daily`: `mean(IC_daily) / std(IC_daily, ddof=1)` (Qlib/Alphalens 표준 일별 ICIR).
        - `icir_annualized`: `icir_daily * sqrt(252)` (연율화 참고치).
    """

    n_days: int
    mean_ic: float
    std_ic: float
    icir_daily: float
    icir_annualized: float
    hit_rate: float
    daily_ic: np.ndarray


def compute_daily_rank_ic(
    panel_df: pl.DataFrame,
    *,
    score_col: str = "score",
    target_col: str = "y_rank_10d",
    min_obs: int = 5,
) -> RankIcSummary:
    """일별 횡단면 Spearman Rank IC 및 ICIR을 계산한다."""
    if panel_df.height == 0:
        return RankIcSummary(0, 0.0, 0.0, 0.0, 0.0, 0.0, np.empty(0, dtype=np.float64))

    s = pl.col(score_col).cast(pl.Float64).fill_nan(None)
    t = pl.col(target_col).cast(pl.Float64).fill_nan(None)
    valid = s.is_finite() & t.is_finite()
    sv = pl.when(valid).then(s).otherwise(None)
    tv = pl.when(valid).then(t).otherwise(None)
    corr = pl.corr(sv.rank(method="average"), tv.rank(method="average"))

    daily = (
        panel_df.group_by("date")
        .agg(
            pl.when((valid.sum() >= min_obs) & corr.is_finite())
            .then(corr)
            .otherwise(None)
            .alias("ic")
        )
        .sort("date")
    )
    vals = daily["ic"].drop_nulls().to_numpy().astype(np.float64, copy=False)
    if vals.size == 0:
        return RankIcSummary(0, 0.0, 0.0, 0.0, 0.0, 0.0, vals)

    mu = float(np.mean(vals))
    sd = float(np.std(vals, ddof=1)) if vals.size >= 2 else 0.0
    icir_d = mu / sd if sd > 1e-12 else 0.0
    return RankIcSummary(
        n_days=int(vals.size),
        mean_ic=mu,
        std_ic=sd,
        icir_daily=icir_d,
        icir_annualized=icir_d * math.sqrt(_TRADING_DAYS),
        hit_rate=float(np.mean(vals > 0.0)),
        daily_ic=vals,
    )


def compute_portfolio_metrics(
    daily_returns: np.ndarray,
    *,
    turnover: np.ndarray | None = None,
    benchmark_returns: np.ndarray | None = None,
) -> dict[str, float]:
    """일별 순수익률 시계열의 CAGR·Sharpe·Sortino·MDD·Calmar·회전율·초과수익을 계산한다."""
    r = np.asarray(daily_returns, dtype=np.float64)
    r = r[np.isfinite(r)]
    n = int(r.size)
    if n < 2:
        return {
            "nDays": float(n),
            "totalReturn": 0.0,
            "cagr": 0.0,
            "annualVol": 0.0,
            "sharpe": 0.0,
            "sortino": 0.0,
            "mdd": 0.0,
            "calmar": 0.0,
            "annualTurnover": 0.0,
            "excessTotalReturn": 0.0,
        }

    equity = np.cumprod(1.0 + r)
    total_ret = float(equity[-1] - 1.0)
    years = n / _TRADING_DAYS
    cagr = float(equity[-1] ** (1.0 / years) - 1.0) if (equity[-1] > 0.0 and years > 0.0) else -1.0

    mu = float(np.mean(r))
    sd = float(np.std(r, ddof=1))
    ann_vol = sd * math.sqrt(_TRADING_DAYS)
    sharpe = (mu / sd) * math.sqrt(_TRADING_DAYS) if sd > 1e-12 else 0.0

    downside = np.minimum(r, 0.0)
    dd_dev = float(np.sqrt(np.mean(downside * downside)))
    sortino = (mu / dd_dev) * math.sqrt(_TRADING_DAYS) if dd_dev > 1e-12 else 0.0

    peaks = np.maximum.accumulate(np.concatenate(([1.0], equity)))[1:]
    drawdowns = equity / np.maximum(peaks, 1e-12) - 1.0
    mdd = float(np.min(drawdowns))
    calmar = cagr / abs(mdd) if abs(mdd) > 1e-12 else 0.0

    ann_turn = 0.0
    if turnover is not None and len(turnover) > 0:
        t_arr = np.asarray(turnover, dtype=np.float64)
        t_arr = t_arr[np.isfinite(t_arr)]
        if t_arr.size > 0:
            ann_turn = float(np.mean(t_arr)) * _TRADING_DAYS

    excess_total = total_ret
    if benchmark_returns is not None and len(benchmark_returns) > 0:
        b = np.asarray(benchmark_returns, dtype=np.float64)
        b = b[np.isfinite(b)]
        if b.size > 0:
            b_total = float(np.prod(1.0 + b) - 1.0)
            excess_total = total_ret - b_total

    return {
        "nDays": float(n),
        "totalReturn": total_ret,
        "cagr": cagr,
        "annualVol": ann_vol,
        "sharpe": sharpe,
        "sortino": sortino,
        "mdd": mdd,
        "calmar": calmar,
        "annualTurnover": ann_turn,
        "excessTotalReturn": excess_total,
    }


def _compute_psr(
    daily_sharpe: float,
    benchmark_sharpe: float,
    n: int,
    skewness: float,
    kurtosis: float,
) -> float:
    if n < 3:
        return 0.0
    denom_sq = 1.0 - skewness * daily_sharpe + ((kurtosis - 1.0) / 4.0) * (daily_sharpe * daily_sharpe)
    denom = math.sqrt(max(denom_sq, 1e-12))
    z = (daily_sharpe - benchmark_sharpe) * math.sqrt(float(n - 1)) / denom
    if not math.isfinite(z):
        return 0.0
    return float(norm.cdf(z))


def _compute_expected_max_sharpe(n_trials: int, trials_variance_daily: float) -> float:
    if n_trials <= 1:
        return 0.0
    sigma = math.sqrt(max(trials_variance_daily, 1e-12))
    z1 = float(norm.ppf(1.0 - 1.0 / float(n_trials)))
    z2 = float(norm.ppf(1.0 - 1.0 / (float(n_trials) * math.e)))
    return sigma * ((1.0 - _EULER_GAMMA) * z1 + _EULER_GAMMA * z2)


def compute_dsr_observed(
    daily_returns: np.ndarray,
    *,
    n_trials: int,
    trials_variance_daily: float | None = None,
) -> dict[str, Any]:
    """Bailey & López de Prado (2014) Deflated Sharpe Ratio(DSR)를 계산한다.

    `shared/quant/metrics.ts`의 `computeDeflatedSharpeRatio`와 동일한 기본 보수 분산
    `max(1 / (n - 1), 0.8^2 / 252)` 및 일반 첨도(정규분포 = 3) 계약을 따른다.
    """
    if not isinstance(n_trials, (int, np.integer)) or int(n_trials) < 1:
        raise ValueError(f"n_trials는 1 이상의 정수여야 합니다: {n_trials!r}")
    nt = int(n_trials)

    r = np.asarray(daily_returns, dtype=np.float64)
    r = r[np.isfinite(r)]
    n = int(r.size)
    default_var = max(1.0 / (n - 1), (0.8 * 0.8) / _TRADING_DAYS) if n > 1 else (0.8 * 0.8) / _TRADING_DAYS
    if trials_variance_daily is not None:
        if not math.isfinite(trials_variance_daily) or trials_variance_daily <= 0.0:
            raise ValueError(f"trials_variance_daily는 양의 유한수여야 합니다: {trials_variance_daily}")
        var_used = float(trials_variance_daily)
        var_source = "empirical"
    else:
        var_used = default_var
        var_source = "default_conservative"

    if n < 3:
        return {
            "nTrials": nt,
            "dailySharpe": 0.0,
            "annualizedSharpe": 0.0,
            "skewness": 0.0,
            "kurtosis": 3.0,
            "psr": 0.0,
            "expectedMaxSharpeDaily": 0.0,
            "dsr": 0.0,
            "trialsVarianceSource": var_source,
            "trialsVarianceUsed": var_used,
        }

    mu = float(np.mean(r))
    diff = r - mu
    sd = float(np.sqrt(np.sum(diff * diff) / float(n - 1)))
    if sd <= 1e-12:
        return {
            "nTrials": nt,
            "dailySharpe": 0.0,
            "annualizedSharpe": 0.0,
            "skewness": 0.0,
            "kurtosis": 3.0,
            "psr": 0.0,
            "expectedMaxSharpeDaily": 0.0,
            "dsr": 0.0,
            "trialsVarianceSource": var_source,
            "trialsVarianceUsed": var_used,
        }

    m2 = float(np.mean(diff * diff))
    m3 = float(np.mean(diff**3))
    m4 = float(np.mean(diff**4))
    skew = m3 / (m2**1.5) if m2 > 1e-24 else 0.0
    kurt = m4 / (m2 * m2) if m2 > 1e-24 else 3.0

    sr_daily = mu / sd
    psr = _compute_psr(sr_daily, 0.0, n, skew, kurt)
    exp_max = _compute_expected_max_sharpe(nt, var_used)
    dsr = _compute_psr(sr_daily, exp_max, n, skew, kurt)

    return {
        "nTrials": nt,
        "dailySharpe": sr_daily,
        "annualizedSharpe": sr_daily * math.sqrt(_TRADING_DAYS),
        "skewness": skew,
        "kurtosis": kurt,
        "psr": psr,
        "expectedMaxSharpeDaily": exp_max,
        "dsr": dsr,
        "trialsVarianceSource": var_source,
        "trialsVarianceUsed": var_used,
    }


def compute_weekday_dispersion(
    signals_df: pl.DataFrame,
    bars_df: pl.DataFrame,
    base_policy: PortfolioPolicyConfig,
    *,
    cost_multiplier: float = 1.0,
    use_dynamic_exposure: bool = True,
    regime_weights: tuple[float, ...] = (1.0, 0.70, 0.30),
    threshold_prob: float = 0.50,
    target_annual_vol: float = 0.18,
    max_dd_throttle: float = 0.15,
    sizing_mode: MetaSizingMode = "legacy_kelly",
) -> dict[str, Any]:
    """월~금 단일 요일 주간 리밸런싱 대비 5일 오버래핑 트랜치의 위상 편차 축소율을 실측한다."""
    weekday_returns: list[float] = []
    for wd in range(5):
        pol = replace(base_policy, rebalance_mode="weekday", rebalance_weekday=wd)
        sim = simulate_portfolio(
            signals_df,
            bars_df,
            pol,
            cost_multiplier=cost_multiplier,
            use_dynamic_exposure=use_dynamic_exposure,
            regime_weights=regime_weights,
            threshold_prob=threshold_prob,
            target_annual_vol=target_annual_vol,
            max_dd_throttle=max_dd_throttle,
            sizing_mode=sizing_mode,
        )
        m = compute_portfolio_metrics(sim.net_returns)
        weekday_returns.append(m["totalReturn"])

    # 시작일 위상(0..4일 시프트)에 따른 5일 오버래핑 트랜치 편차
    unique_dates = signals_df.select("date").unique().sort("date")["date"].to_list()
    tranche_returns: list[float] = []
    for offset in range(min(5, max(1, len(unique_dates) - 2))):
        sub_dates = set(unique_dates[offset:])
        sub_sig = signals_df.filter(pl.col("date").is_in(list(sub_dates)))
        pol = replace(base_policy, rebalance_mode="tranche", phase_offset=offset)
        sim = simulate_portfolio(
            sub_sig,
            bars_df,
            pol,
            cost_multiplier=cost_multiplier,
            use_dynamic_exposure=use_dynamic_exposure,
            regime_weights=regime_weights,
            threshold_prob=threshold_prob,
            target_annual_vol=target_annual_vol,
            max_dd_throttle=max_dd_throttle,
            sizing_mode=sizing_mode,
        )
        m = compute_portfolio_metrics(sim.net_returns)
        tranche_returns.append(m["totalReturn"])

    wd_arr = np.asarray(weekday_returns, dtype=np.float64)
    tr_arr = np.asarray(tranche_returns, dtype=np.float64)
    wd_std = float(np.std(wd_arr, ddof=1)) if wd_arr.size >= 2 else 0.0
    tr_std = float(np.std(tr_arr, ddof=1)) if tr_arr.size >= 2 else 0.0
    wd_range = float(np.max(wd_arr) - np.min(wd_arr)) if wd_arr.size > 0 else 0.0
    tr_range = float(np.max(tr_arr) - np.min(tr_arr)) if tr_arr.size > 0 else 0.0

    reduction_pct = (1.0 - tr_std / wd_std) * 100.0 if wd_std > 1e-12 else 0.0
    range_reduction_pct = (1.0 - tr_range / wd_range) * 100.0 if wd_range > 1e-12 else 0.0

    return {
        "weekdayTotalReturns": weekday_returns,
        "trancheTotalReturns": tranche_returns,
        "weekdayStd": wd_std,
        "trancheStd": tr_std,
        "weekdayRange": wd_range,
        "trancheRange": tr_range,
        "reductionPct": reduction_pct,
        "rangeReductionPct": range_reduction_pct,
    }


def evaluate_kill_criteria(
    *,
    mean_rank_ic: float,
    icir_daily: float,
    cpcv_positive_path_ratio: float,
    stress_2x_excess_return: float,
    oos_positive_fold_ratio: float,
    strategy_sharpe: float,
    strategy_calmar: float,
    bh_069500_sharpe: float,
    bh_069500_calmar: float,
    momentum_sharpe: float,
    momentum_calmar: float,
    weekday_dispersion_reduction_pct: float,
    dsr_observed: float,
    holdout_evaluated: bool = False,
    track: str | None = None,
    momentum_adv50_sharpe: float | None = None,
    momentum_adv50_calmar: float | None = None,
) -> dict[str, Any]:
    """5대 정량 Kill Criteria를 정직하게 판정한다(미달 시 절대 기준 완화 금지).

    - `Gate 1A`: `ICIR(daily) >= 0.30` (소유자 `item:783` 정정, 연율화 약 4.76+).
    - `Gate 1C`: `momentum_adv50_sharpe`/`calmar`(`PIT ADV20 >= 50억`)가 제공되면
      생존편향 보정 정식 비교 기준으로 사용하고, 무필터 `momentum_*`는 참고치로 병기한다.
    - 공식 보류 트랙(`krx_etf_e`)은 지표와 무관하게 승격·Holdout 대상에서 제외(`FAIL`/`SUSPENDED`).
    """
    is_suspended = track is not None and track in SUSPENDED_TRACKS

    g1a_ok = (
        (mean_rank_ic >= GATE_1A_MIN_RANK_IC)
        and (icir_daily >= GATE_1A_MIN_ICIR_DAILY)
        and (cpcv_positive_path_ratio >= GATE_1A_MIN_CPCV_POSITIVE_PATH_RATIO)
    )
    g1a_reasons: list[str] = []
    if mean_rank_ic < GATE_1A_MIN_RANK_IC:
        g1a_reasons.append(f"Rank IC {mean_rank_ic:.4f} < {GATE_1A_MIN_RANK_IC:.3f}")
    if icir_daily < GATE_1A_MIN_ICIR_DAILY:
        g1a_reasons.append(f"ICIR(daily) {icir_daily:.4f} < {GATE_1A_MIN_ICIR_DAILY:.2f}")
    if cpcv_positive_path_ratio < GATE_1A_MIN_CPCV_POSITIVE_PATH_RATIO:
        g1a_reasons.append(f"CPCV 양수 경로 {cpcv_positive_path_ratio:.2%} < 70%")

    g1b_ok = (stress_2x_excess_return > 0.0) and (oos_positive_fold_ratio >= GATE_1B_MIN_OOS_POSITIVE_FOLD_RATIO)
    g1b_reasons: list[str] = []
    if stress_2x_excess_return <= 0.0:
        g1b_reasons.append(f"비용 2x 순초과수익 {stress_2x_excess_return:.2%} <= 0%")
    if oos_positive_fold_ratio < GATE_1B_MIN_OOS_POSITIVE_FOLD_RATIO:
        g1b_reasons.append(f"OOS 양수 폴드 {oos_positive_fold_ratio:.2%} < 65%")

    use_adv50 = momentum_adv50_sharpe is not None and momentum_adv50_calmar is not None
    ref_mom_sharpe = float(momentum_adv50_sharpe) if use_adv50 else float(momentum_sharpe)
    ref_mom_calmar = float(momentum_adv50_calmar) if use_adv50 else float(momentum_calmar)
    ref_mom_label = "Momentum(PIT ADV20>=50억)" if use_adv50 else "Momentum"

    g1c_ok = (
        (strategy_sharpe > bh_069500_sharpe)
        and (strategy_calmar > bh_069500_calmar)
        and (strategy_sharpe > ref_mom_sharpe)
        and (strategy_calmar > ref_mom_calmar)
        and (weekday_dispersion_reduction_pct >= 50.0)
    )
    g1c_reasons: list[str] = []
    if strategy_sharpe <= bh_069500_sharpe:
        g1c_reasons.append(f"Sharpe {strategy_sharpe:.3f} <= 069500 {bh_069500_sharpe:.3f}")
    if strategy_calmar <= bh_069500_calmar:
        g1c_reasons.append(f"Calmar {strategy_calmar:.3f} <= 069500 {bh_069500_calmar:.3f}")
    if strategy_sharpe <= ref_mom_sharpe:
        g1c_reasons.append(f"Sharpe {strategy_sharpe:.3f} <= {ref_mom_label} {ref_mom_sharpe:.3f}")
    if strategy_calmar <= ref_mom_calmar:
        g1c_reasons.append(f"Calmar {strategy_calmar:.3f} <= {ref_mom_label} {ref_mom_calmar:.3f}")
    if weekday_dispersion_reduction_pct < 50.0:
        g1c_reasons.append(f"5요일 편차 축소율 {weekday_dispersion_reduction_pct:.1f}% < 50%")

    g1d_ok = dsr_observed >= GATE_1D_MIN_DSR_OBSERVED
    g1d_reasons = [] if g1d_ok else [f"dsrObserved {dsr_observed:.4f} < {GATE_1D_MIN_DSR_OBSERVED:.2f}"]

    if is_suspended:
        g2_status = "SUSPENDED"
        g2_reason = f"트랙 {track} 공식 보류(소유자 item:783): 승격·Holdout 대상 제외"
    elif not holdout_evaluated:
        g2_status = "PENDING"
        g2_reason = "봉인 Holdout 미소진(Gate 2 대기) 및 18:15 전진검증 20~40거래일 대기"
    else:
        g2_status = "EVALUATED_HOLDOUT_ONLY"
        g2_reason = "Holdout 1회 평가 완료, 전진검증 대기"

    gates: dict[str, Any] = {
        "gate1A_predictability": {
            "status": "PASS" if g1a_ok else "FAIL",
            "reason": "통과" if g1a_ok else "; ".join(g1a_reasons),
            "icirDailyThreshold": GATE_1A_MIN_ICIR_DAILY,
        },
        "gate1B_frictionResilience": {
            "status": "PASS" if g1b_ok else "FAIL",
            "reason": "통과" if g1b_ok else "; ".join(g1b_reasons),
        },
        "gate1C_vsBaselines": {
            "status": "PASS" if g1c_ok else "FAIL",
            "reason": "통과" if g1c_ok else "; ".join(g1c_reasons),
            "primaryMomentumBaseline": "pit_adv20_gte_50eok" if use_adv50 else "unfiltered",
            "unfilteredMomentumReference": {
                "sharpe": float(momentum_sharpe),
                "calmar": float(momentum_calmar),
                "survivorshipCaveat": True,
            },
        },
        "gate1D_multipleTesting": {
            "status": "PASS" if g1d_ok else "FAIL",
            "reason": "통과" if g1d_ok else "; ".join(g1d_reasons),
        },
        "gate2And3_forwardAndHoldout": {
            "status": g2_status,
            "reason": g2_reason,
        },
    }

    gate1_all_pass = (not is_suspended) and g1a_ok and g1b_ok and g1c_ok and g1d_ok
    return {
        "overallGate1": "PASS" if gate1_all_pass else "FAIL",
        "trackStatus": "SUSPENDED" if is_suspended else "ACTIVE",
        "promotionEligible": not is_suspended,
        "holdoutEligible": not is_suspended,
        "gates": gates,
    }
