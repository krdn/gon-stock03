"""Model D — 3-상태 GMM 레짐 메타 라벨러 + 비용 인식 5일 오버래핑 트랜치 포트폴리오 최적화."""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
import datetime as dt
import math
from typing import Any, Literal
import warnings

import numpy as np
import polars as pl
from sklearn.linear_model import LogisticRegression
from sklearn.mixture import GaussianMixture

from alpha_factory.data import TrackName
from alpha_factory.features.macro import MACRO_FEATURES

ExecutionConvention = Literal["open_to_open_lag1", "close_to_close_lag1"]
VALID_EXECUTION_CONVENTIONS: tuple[ExecutionConvention, ...] = (
    "open_to_open_lag1",
    "close_to_close_lag1",
)

MetaSizingMode = Literal["legacy_kelly", "calibrated_vol_target"]
VALID_META_SIZING_MODES: tuple[MetaSizingMode, ...] = (
    "legacy_kelly",
    "calibrated_vol_target",
)

# Node 24 B군 마찰 시뮬레이터(`shared/research/alpha-2024-2026-engine.ts:706`)와 동일한
# 신규 진입/증액 60거래일 중앙값 거래대금 하한(20억 원).
DEFAULT_MIN_ENTRY_60D_MEDIAN_ADV_WON: float = 2_000_000_000.0

# 상장폐지·영구 소실 종목 강제 청산 시 기본 추가 헤어컷(bps).
# 기존 동작·골든 벡터 호환성 유지를 위해 보수적으로 0.0을 기본값으로 둔다.
# KRX 정리매매 급락을 반영하는 스트레스/실전 검증에서는 500.0~3000.0 bps 또는
# 실측 상장폐지 수익률 분포 기반 상향(--delisting-haircut-bps)을 권장한다.
DEFAULT_DELISTING_HAIRCUT_BPS: float = 0.0

# 레짐 추정용 핵심 축 6 거시·시장폭·변동성 피처
CORE_REGIME_FEATURES: tuple[str, ...] = (
    "mc_sp500_chg_5d",
    "mc_sp500_chg_20d",
    "mc_vixcls_chg_5d",
    "mc_vix_ratio_ma20",
    "mc_breadth_above_sma20",
    "mc_breadth_above_sma60",
    "mc_breadth_adv_20d",
    "mc_disp_ret_20d",
    "mc_univ_vol_20d_mean",
    "mc_univ_vol_ratio_5_20_mean",
)


@dataclass(frozen=True)
class RegimeGmmConfig:
    """3-상태 대각 공분산 GaussianMixture 설정."""

    n_components: int = 3
    seed: int = 42
    n_init: int = 3
    reg_covar: float = 1e-4
    max_iter: int = 200
    # [저변동/상승, 중립/횡보, 고변동/하락] 순 레짐 노출 가중치
    regime_weights: tuple[float, float, float] = (1.0, 0.70, 0.30)


@dataclass(frozen=True)
class MetaLabelerConfig:
    """2차 메타 라벨러(`LogisticRegression`) 설정 (C <= 1.0)."""

    c_reg: float = 0.25
    seed: int = 42
    max_iter: int = 500
    threshold_prob: float = 0.50
    target_annual_vol: float = 0.18
    drawdown_throttle_max_dd: float = 0.15
    sizing_mode: MetaSizingMode = "legacy_kelly"


@dataclass(frozen=True)
class PortfolioPolicyConfig:
    """트랙별 포트폴리오 제약 및 5일 오버래핑 트랜치·No-Trade Buffer 정책."""

    tranches: int = 5
    top_k: int = 15
    max_weight: float = 0.12
    no_trade_buffer_bps: float = 25.0
    sell_tax_bps: float = 20.0
    roundtrip_cost_bps: float = 35.0
    rebalance_mode: Literal["tranche", "weekday"] = "tranche"
    rebalance_weekday: int = 0  # 0=Mon .. 4=Fri
    phase_offset: int = 0
    execution_lag_days: int = 1  # 장후 t 신호 → t+1 체결 → t+1→t+2 수익 귀속
    execution_convention: ExecutionConvention = "open_to_open_lag1"
    delisting_haircut_bps: float = DEFAULT_DELISTING_HAIRCUT_BPS  # 상폐·영구 소실 강제 청산 시 보수적 헤어컷(bps)
    # 신규 진입/증액 시 ex-ante 60거래일 중앙값 거래대금 하한(원). 0.0이면 비활성(경량 합성 테스트 기본).
    min_entry_60d_median_adv_won: float = 0.0

    @classmethod
    def for_track(cls, track: TrackName) -> PortfolioPolicyConfig:
        if track == "krx_stock_s":
            return cls(
                tranches=5,
                top_k=15,
                max_weight=0.12,
                no_trade_buffer_bps=25.0,
                sell_tax_bps=20.0,
                roundtrip_cost_bps=35.0,
                min_entry_60d_median_adv_won=DEFAULT_MIN_ENTRY_60D_MEDIAN_ADV_WON,
            )
        if track == "krx_etf_e":
            return cls(
                tranches=5,
                top_k=8,
                max_weight=0.25,
                no_trade_buffer_bps=25.0,
                sell_tax_bps=0.0,
                roundtrip_cost_bps=10.0,
                min_entry_60d_median_adv_won=DEFAULT_MIN_ENTRY_60D_MEDIAN_ADV_WON,
            )
        raise ValueError(f"지원하지 않는 트랙입니다: {track!r}")

    def to_export_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "tranches": int(self.tranches),
            "topK": int(self.top_k),
            "maxWeight": float(self.max_weight),
            "noTradeBufferBps": float(self.no_trade_buffer_bps),
            "sellTaxBps": float(self.sell_tax_bps),
            "roundtripCostBps": float(self.roundtrip_cost_bps),
            "executionLagDays": int(self.execution_lag_days),
        }
        if self.min_entry_60d_median_adv_won > 0.0:
            out["minEntry60dMedianAdvWon"] = float(self.min_entry_60d_median_adv_won)
        return out


@dataclass
class TrainedMetaSizer:
    """학습 완료된 3-상태 GMM 레짐 추정기 + 로지스틱 메타 라벨러."""

    regime_features: list[str]
    regime_medians: np.ndarray
    regime_means: np.ndarray
    regime_stds: np.ndarray
    gmm: GaussianMixture | None
    gmm_order: list[int]  # 정렬 인덱스 (0=저변동, 1=중립, 2=고변동)
    gmm_weights: np.ndarray
    gmm_means: np.ndarray
    gmm_covariances: np.ndarray
    meta_features: list[str]
    meta_medians: np.ndarray
    meta_means: np.ndarray
    meta_stds: np.ndarray
    classifier: LogisticRegression | None
    clf_intercept: float
    clf_weights: np.ndarray
    gmm_config: RegimeGmmConfig
    meta_config: MetaLabelerConfig

    def _transform_regime(self, x_reg: np.ndarray) -> np.ndarray:
        arr = np.asarray(x_reg, dtype=np.float64)
        filled = np.where(np.isfinite(arr), arr, self.regime_medians[None, :])
        return (filled - self.regime_means[None, :]) / self.regime_stds[None, :]

    def predict_regime_proba(self, x_reg: np.ndarray) -> np.ndarray:
        """행별 3-상태 레짐 확률을 반환한다(상태 0=저변동, 1=중립, 2=고변동)."""
        n = x_reg.shape[0]
        if n == 0:
            return np.empty((0, self.gmm_config.n_components), dtype=np.float64)
        if self.gmm is None:
            return np.tile(self.gmm_weights[None, :], (n, 1))
        z = self._transform_regime(x_reg)
        raw_probs = np.asarray(self.gmm.predict_proba(z), dtype=np.float64)
        return raw_probs[:, self.gmm_order]

    def predict_meta_proba(self, alpha_scores: np.ndarray, regime_probs: np.ndarray) -> np.ndarray:
        """앙상블 스코어와 레짐 확률로 메타 승리 확률 p ∈ (0, 1)을 예측한다."""
        n = len(alpha_scores)
        if n == 0:
            return np.empty(0, dtype=np.float64)
        if self.classifier is None:
            p = 1.0 / (1.0 + math.exp(-max(-30.0, min(30.0, self.clf_intercept))))
            return np.full(n, p, dtype=np.float64)
        xm = np.column_stack([np.asarray(alpha_scores, dtype=np.float64), regime_probs])
        filled = np.where(np.isfinite(xm), xm, self.meta_medians[None, :])
        z = (filled - self.meta_means[None, :]) / self.meta_stds[None, :]
        probs = np.asarray(self.classifier.predict_proba(z), dtype=np.float64)
        return probs[:, 1]

    def to_export_dict(self) -> dict[str, Any]:
        """`AiAlphaModelArtifactV1.metaLabeler` 호환 딕셔너리로 직렬화한다."""
        out: dict[str, Any] = {
            "regimeWeights": [float(w) for w in self.gmm_config.regime_weights],
            "thresholdProb": float(self.meta_config.threshold_prob),
            "targetAnnualVol": float(self.meta_config.target_annual_vol),
            "drawdownThrottleMaxDd": float(self.meta_config.drawdown_throttle_max_dd),
            "regimeModel": {
                "kind": "gmm_diag",
                "nComponents": int(self.gmm_config.n_components),
                "featureNames": list(self.regime_features),
                "imputationMedians": [float(v) for v in self.regime_medians],
                "scaleMeans": [float(v) for v in self.regime_means],
                "scaleStds": [float(v) for v in self.regime_stds],
                "weights": [float(v) for v in self.gmm_weights],
                "means": [[float(x) for x in row] for row in self.gmm_means],
                "covariances": [[float(x) for x in row] for row in self.gmm_covariances],
            },
            "classifier": {
                "kind": "logistic_regression",
                "featureNames": list(self.meta_features),
                "imputationMedians": [float(v) for v in self.meta_medians],
                "scaleMeans": [float(v) for v in self.meta_means],
                "scaleStds": [float(v) for v in self.meta_stds],
                "intercept": float(self.clf_intercept),
                "weights": [float(v) for v in self.clf_weights],
            },
        }
        if self.meta_config.sizing_mode != "legacy_kelly":
            out["sizingMode"] = str(self.meta_config.sizing_mode)
        return out


def _fit_standardizer(x: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    d = x.shape[1]
    medians = np.zeros(d, dtype=np.float64)
    for j in range(d):
        valid = x[:, j][np.isfinite(x[:, j])]
        medians[j] = float(np.median(valid)) if valid.size > 0 else 0.0
    filled = np.where(np.isfinite(x), x, medians[None, :])
    means = np.mean(filled, axis=0)
    stds = np.std(filled, axis=0, ddof=0)
    stds = np.where(stds > 1e-12, stds, 1.0)
    return medians, means, stds, (filled - means[None, :]) / stds[None, :]


def fit_meta_sizer(
    train_panel: pl.DataFrame,
    train_scores: np.ndarray,
    train_y_meta: np.ndarray,
    *,
    gmm_config: RegimeGmmConfig | None = None,
    meta_config: MetaLabelerConfig | None = None,
) -> TrainedMetaSizer:
    """학습 폴드에서만 3-상태 GMM과 로지스틱 메타 라벨러를 학습한다."""
    g_cfg = gmm_config if gmm_config is not None else RegimeGmmConfig()
    m_cfg = meta_config if meta_config is not None else MetaLabelerConfig()
    if m_cfg.c_reg > 1.0 or m_cfg.c_reg <= 0.0:
        raise ValueError(f"MetaLabelerConfig.c_reg는 (0, 1.0] 범위여야 합니다: {m_cfg.c_reg}")

    # 사용 가능한 축 6 레짐 피처 선별
    candidates = [c for c in CORE_REGIME_FEATURES if c in train_panel.columns]
    if not candidates:
        candidates = [c for c in MACRO_FEATURES if c in train_panel.columns][:10]

    # 일별 1행으로 축약하여 GMM 학습 (종목 수 불균형 방지)
    daily_df = (
        train_panel.select(["date", *candidates])
        .group_by("date")
        .first()
        .sort("date")
    )
    active_reg_cols = [c for c in candidates if (daily_df[c].is_not_null().sum() > 0)]
    if not active_reg_cols:
        active_reg_cols = candidates[:1] if candidates else []

    k = g_cfg.n_components
    if not active_reg_cols or daily_df.height < k * 3:
        reg_med = np.zeros(len(active_reg_cols), dtype=np.float64)
        reg_mu = np.zeros(len(active_reg_cols), dtype=np.float64)
        reg_sd = np.ones(len(active_reg_cols), dtype=np.float64)
        gmm = None
        order = list(range(k))
        gmm_w = np.full(k, 1.0 / k, dtype=np.float64)
        gmm_m = np.zeros((k, max(len(active_reg_cols), 1)), dtype=np.float64)
        gmm_c = np.ones((k, max(len(active_reg_cols), 1)), dtype=np.float64)
    else:
        x_daily = daily_df.select(active_reg_cols).to_numpy().astype(np.float64, copy=False)
        reg_med, reg_mu, reg_sd, z_daily = _fit_standardizer(x_daily)
        gmm = GaussianMixture(
            n_components=k,
            covariance_type="diag",
            random_state=g_cfg.seed,
            n_init=g_cfg.n_init,
            reg_covar=g_cfg.reg_covar,
            max_iter=g_cfg.max_iter,
        )
        gmm.fit(z_daily)
        # 변동성 축 기준 결정론적 상태 정렬 (0=저변동, 1=중립, 2=고변동)
        if "mc_univ_vol_20d_mean" in active_reg_cols:
            sort_col = active_reg_cols.index("mc_univ_vol_20d_mean")
        elif "mc_vix_ratio_ma20" in active_reg_cols:
            sort_col = active_reg_cols.index("mc_vix_ratio_ma20")
        else:
            sort_col = 0
        raw_means = np.asarray(gmm.means_, dtype=np.float64)
        order = [int(i) for i in np.argsort(raw_means[:, sort_col], kind="mergesort")]
        gmm_w = np.asarray(gmm.weights_, dtype=np.float64)[order]
        gmm_m = raw_means[order]
        gmm_c = np.asarray(gmm.covariances_, dtype=np.float64)[order]

    # 학습 행별 레짐 확률
    if active_reg_cols:
        x_row_reg = train_panel.select(active_reg_cols).to_numpy().astype(np.float64, copy=False)
    else:
        x_row_reg = np.zeros((train_panel.height, 0), dtype=np.float64)

    temp = TrainedMetaSizer(
        regime_features=active_reg_cols,
        regime_medians=reg_med,
        regime_means=reg_mu,
        regime_stds=reg_sd,
        gmm=gmm,
        gmm_order=order,
        gmm_weights=gmm_w,
        gmm_means=gmm_m,
        gmm_covariances=gmm_c,
        meta_features=["alpha_score", *[f"regime_prob_{i}" for i in range(k)]],
        meta_medians=np.zeros(1 + k, dtype=np.float64),
        meta_means=np.zeros(1 + k, dtype=np.float64),
        meta_stds=np.ones(1 + k, dtype=np.float64),
        classifier=None,
        clf_intercept=0.0,
        clf_weights=np.zeros(1 + k, dtype=np.float64),
        gmm_config=g_cfg,
        meta_config=m_cfg,
    )
    reg_probs = temp.predict_regime_proba(x_row_reg)

    # 2차 메타 라벨러 학습 (유한 스코어 & {0, 1} 라벨 행만 사용)
    scores_arr = np.asarray(train_scores, dtype=np.float64)
    ym = np.asarray(train_y_meta, dtype=np.float64)
    valid = np.isfinite(scores_arr) & np.isfinite(ym)
    if np.sum(valid) >= 20 and len(np.unique(ym[valid])) >= 2:
        xm = np.column_stack([scores_arr[valid], reg_probs[valid]])
        m_med, m_mu, m_sd, zm = _fit_standardizer(xm)
        clf = LogisticRegression(
            C=m_cfg.c_reg,
            max_iter=m_cfg.max_iter,
            random_state=m_cfg.seed,
            solver="lbfgs",
        )
        clf.fit(zm, ym[valid].astype(np.int64))
        temp.meta_medians = m_med
        temp.meta_means = m_mu
        temp.meta_stds = m_sd
        temp.classifier = clf
        temp.clf_intercept = float(clf.intercept_[0])
        temp.clf_weights = np.asarray(clf.coef_[0], dtype=np.float64)
    else:
        base_rate = float(np.mean(ym[valid])) if np.sum(valid) > 0 else 0.5
        base_rate = max(1e-4, min(1.0 - 1e-4, base_rate))
        temp.clf_intercept = math.log(base_rate / (1.0 - base_rate))

    return temp


def compute_dynamic_exposure(
    regime_probs: np.ndarray,
    mean_meta_prob: float,
    realized_annual_vol: float,
    current_drawdown: float,
    *,
    regime_weights: tuple[float, ...] = (1.0, 0.70, 0.30),
    threshold_prob: float = 0.50,
    target_annual_vol: float = 0.18,
    max_dd_throttle: float = 0.15,
    sizing_mode: MetaSizingMode = "legacy_kelly",
) -> float:
    """동적 시장 노출도 `E_t ∈ [0, 1]`을 계산한다.

    - `legacy_kelly`: 기존 `regime_mult × kelly_mult × vol_scalar × dd_throttle` (하위 호환).
    - `calibrated_vol_target`: PR #509 이후 정직한 OOF 메타 확률 분포(`~0.43~0.55`)에서
      `threshold_prob=0.50` 불연속 절벽과 삼중 감쇠를 제거한 연속 캘리브레이션 모드.
      (`threshold_prob` 중심 연속 선형 배수 `[0.50, 1.15]` + `vol_scalar ∈ [0.35, 2.00]`).
    """
    if sizing_mode not in VALID_META_SIZING_MODES:
        raise ValueError(f"지원하지 않는 sizing_mode입니다: {sizing_mode!r}")

    rw = np.asarray(regime_weights[: len(regime_probs)], dtype=np.float64)
    rp = np.asarray(regime_probs[: len(rw)], dtype=np.float64)
    regime_mult = float(np.dot(rp, rw)) if rw.size > 0 else 1.0

    p = float(max(0.0, min(1.0, mean_meta_prob)))
    vol = realized_annual_vol if (math.isfinite(realized_annual_vol) and realized_annual_vol > 0.0) else target_annual_vol

    if sizing_mode == "calibrated_vol_target":
        # OOF 기본 승률(threshold_prob) 중심의 연속·무절벽 메타 배수 (0.50 ~ 1.15)
        kelly_mult = max(0.50, min(1.15, 0.80 + 3.0 * (p - threshold_prob)))
        # 이미 축소된 실현변동성으로 인한 조기 포화를 방지하기 위해 상한을 2.00까지 허용(최종 E_t <= 1.0)
        vol_scalar = max(0.35, min(2.00, target_annual_vol / max(vol, 0.05)))
    else:
        if p < threshold_prob:
            kelly_mult = 0.25 * (p / max(threshold_prob, 1e-6))
        else:
            # Half-Kelly 기반 확장 (임계치 이상에서 0.35 ~ 1.0)
            half_kelly = max(0.0, (2.0 * p - 1.0) * 0.5)
            kelly_mult = min(1.0, 0.35 + half_kelly * 2.0)
        vol_scalar = max(0.25, min(1.50, target_annual_vol / max(vol, 0.05)))

    dd = min(0.0, float(current_drawdown))
    dd_ratio = min(1.0, abs(dd) / max(max_dd_throttle, 1e-6))
    dd_throttle = 1.0 - 0.75 * dd_ratio

    return float(max(0.0, min(1.0, regime_mult * kelly_mult * vol_scalar * dd_throttle)))


@dataclass(frozen=True)
class PortfolioSimResult:
    """포트폴리오 시뮬레이션 일별 수익률·회전율·노출도 시계열."""

    dates: list[dt.date]
    net_returns: np.ndarray
    gross_returns: np.ndarray
    turnover: np.ndarray
    exposure: np.ndarray
    costs: np.ndarray
    delisted_liquidations: int = 0
    delisted_codes: tuple[str, ...] = ()
    adv_blocked_entries: int = 0


def _allocate_top_k(
    codes: list[str],
    scores: np.ndarray,
    halted: np.ndarray,
    top_k: int,
    max_weight: float,
    exposure: float,
) -> dict[str, float]:
    """거래 가능 상위 K개 종목에 `max_weight` 상한을 준수해 목표 비중을 배분한다."""
    if exposure <= 0.0 or not codes:
        return {}
    valid_idx = [
        i
        for i in range(len(codes))
        if halted[i] == 0 and math.isfinite(float(scores[i]))
    ]
    if not valid_idx:
        return {}
    valid_idx.sort(key=lambda i: (-float(scores[i]), codes[i]))
    chosen = valid_idx[:top_k]

    raw_s = np.array([float(scores[i]) for i in chosen], dtype=np.float64)
    # 순위 기반 부드러운 가중 (softmax temperature = 1.0, 안정화)
    centered = raw_s - float(np.mean(raw_s))
    sd = float(np.std(centered))
    if sd > 1e-12:
        z = np.clip(centered / sd, -2.5, 2.5)
        w_raw = np.exp(0.5 * z)
    else:
        w_raw = np.ones(len(chosen), dtype=np.float64)
    w_raw = w_raw / float(np.sum(w_raw))

    # 반복 캡 재분배 (종목당 <= max_weight)
    weights = w_raw * exposure
    for _ in range(len(chosen)):
        over = weights > max_weight
        if not np.any(over):
            break
        excess = float(np.sum(weights[over] - max_weight))
        weights[over] = max_weight
        under = ~over
        if not np.any(under) or excess <= 1e-12:
            break
        under_sum = float(np.sum(weights[under]))
        if under_sum > 1e-12:
            weights[under] += excess * (weights[under] / under_sum)
        else:
            break

    return {codes[idx]: float(w) for idx, w in zip(chosen, weights, strict=True) if w > 1e-12}


def simulate_portfolio(
    signals_df: pl.DataFrame,
    bars_df: pl.DataFrame,
    policy: PortfolioPolicyConfig,
    *,
    cost_multiplier: float = 1.0,
    use_dynamic_exposure: bool = True,
    execution_lag_days: int | None = None,
    execution_convention: ExecutionConvention | None = None,
    delisting_haircut_bps: float | None = None,
    allow_zero_lag_diagnostic: bool = False,
    regime_weights: tuple[float, ...] = (1.0, 0.70, 0.30),
    threshold_prob: float = 0.50,
    target_annual_vol: float = 0.18,
    max_dd_throttle: float = 0.15,
    sizing_mode: MetaSizingMode = "legacy_kelly",
    min_entry_60d_median_adv_won: float | None = None,
) -> PortfolioSimResult:
    """5일 오버래핑 트랜치 + No-Trade Buffer 비용 인식 포트폴리오를 시뮬레이션한다.

    실행 지연·체결 계약(M2/N3):
        - 기본 `execution_lag_days = 1`, `execution_convention = "open_to_open_lag1"`:
          시점 `t` 장후 스코어로 `t + 1`일 시가(`adj_o`) 체결 → `t + 2`일 시가 정산
          (`adj_o[t+2]/adj_o[t+1] - 1`, `gon-stock03` 백테스트 엔진 및 `open_t1` 타깃과 정합).
        - `"close_to_close_lag1"`: `t + 1`일 종가(`adj_c`) 체결 → `t + 2`일 종가 정산.
        - `execution_lag_days < 1`은 1봉 실행 낙관 편향을 막기 위해 기본 `ValueError`로
          Fail-Closed 거부하며, `allow_zero_lag_diagnostic=True` 명시 시에만 허용한다.

    상폐·데이터 영구 소실 처리(m3):
        - 일시적 거래정지(`halted == 1` 후 이후 거래일 재개)는 기존처럼 포지션을 동결한다.
        - `bars_df`에서 영구 소실되는 종목(`last_bar_date < global_max_date`)은
          마지막 유효 체결일에 No-Trade Buffer·`halted`와 무관하게 강제 청산하여
          매도 비용·매도세 및 선택적 `delisting_haircut_bps`를 차감하고 현금으로 귀속한다.

    Args:
        signals_df: `date, code, score` (선택: `meta_prob`, `regime_prob_0..2`).
        bars_df: `date, code, adj_c, halted` (`open_to_open_lag1`은 `adj_o` 필수).
        policy: 트랙별 제약 및 리밸런싱 모드(`"tranche"` 또는 `"weekday"`).
        cost_multiplier: 비용 스트레스 배수(기본 `1.0`, 스트레스 테스트 `2.0`).
        execution_lag_days: 신호→체결 지연 거래일(미지정 시 `policy.execution_lag_days`, 기본 `1`).
        execution_convention: 체결 기준(`"open_to_open_lag1"` 또는 `"close_to_close_lag1"`).
        delisting_haircut_bps: 상폐 강제 청산 시 추가 헤어컷(bps, 미지정 시 `policy.delisting_haircut_bps`).
        allow_zero_lag_diagnostic: 진단 전용 `lag=0` 허용 플래그(기본 `False`).
    """
    lag = policy.execution_lag_days if execution_lag_days is None else int(execution_lag_days)
    if lag < 0:
        raise ValueError(f"execution_lag_days는 0 이상이어야 합니다: {lag}")
    if lag < 1 and not allow_zero_lag_diagnostic:
        raise ValueError(
            f"1봉 실행 지연(execution_lag_days >= 1)이 필수입니다(actual={lag}). "
            "진단 전용으로만 allow_zero_lag_diagnostic=True를 명시하세요."
        )

    convention: ExecutionConvention = (
        policy.execution_convention if execution_convention is None else execution_convention
    )
    if convention not in VALID_EXECUTION_CONVENTIONS:
        raise ValueError(f"지원하지 않는 execution_convention입니다: {convention!r}")

    haircut_bps = float(
        policy.delisting_haircut_bps if delisting_haircut_bps is None else delisting_haircut_bps
    )
    if not math.isfinite(haircut_bps) or haircut_bps < 0.0 or haircut_bps > 10000.0:
        raise ValueError(f"delisting_haircut_bps는 [0, 10000] 범위여야 합니다: {haircut_bps!r}")
    haircut_rate = haircut_bps * 1e-4

    raw_min_adv60 = (
        policy.min_entry_60d_median_adv_won
        if min_entry_60d_median_adv_won is None
        else float(min_entry_60d_median_adv_won)
    )
    if not math.isfinite(raw_min_adv60) or raw_min_adv60 < 0.0:
        raise ValueError(
            f"min_entry_60d_median_adv_won은 0 이상의 유한수여야 합니다: {raw_min_adv60!r}"
        )
    has_raw_tv = "raw_c" in bars_df.columns and "raw_v" in bars_df.columns
    has_adj_tv = "adj_c" in bars_df.columns and "adj_v" in bars_df.columns
    if min_entry_60d_median_adv_won is not None and raw_min_adv60 > 0.0 and not (has_raw_tv or has_adj_tv):
        raise ValueError(
            "min_entry_60d_median_adv_won > 0에는 bars_df의 거래대금 산출 컬럼(raw_c/raw_v 또는 adj_c/adj_v)이 필요합니다."
        )
    if raw_min_adv60 > 0.0 and not (has_raw_tv or has_adj_tv):
        warnings.warn(
            f"bars_df에 거래대금 컬럼(raw_c/raw_v 또는 adj_c/adj_v)이 없어 정책 기본 "
            f"min_entry_60d_median_adv_won={raw_min_adv60:.0f}원 필터를 비활성화합니다(경량 합성 픽스처 호환).",
            RuntimeWarning,
            stacklevel=2,
        )
    min_adv60_won = raw_min_adv60 if (has_raw_tv or has_adj_tv) else 0.0

    if signals_df.height == 0 or bars_df.height == 0:
        empty = np.empty(0, dtype=np.float64)
        return PortfolioSimResult([], empty, empty, empty, empty, empty)

    price_col = "adj_o" if convention == "open_to_open_lag1" else "adj_c"
    if price_col not in bars_df.columns:
        raise ValueError(
            f"execution_convention={convention!r}에는 bars_df의 {price_col!r} 컬럼이 필수입니다."
        )

    global_dates = bars_df.select("date").unique().sort("date")["date"].to_list()
    global_max_date = global_dates[-1]
    date_to_idx = {d: i for i, d in enumerate(global_dates)}
    last_bar_date: dict[str, Any] = {
        str(c): d
        for c, d in bars_df.group_by("code").agg(pl.col("date").max().alias("_last")).iter_rows()
        if d is not None
    }

    # 종목별 체결일(t+lag) → 청산일(t+lag+1) 일간 수익률 및 ex-ante 60일 중앙값 거래대금 계산
    bar_select_cols = list(dict.fromkeys(["code", "date", price_col, "halted"]))
    if min_adv60_won > 0.0:
        for col in ("raw_c", "raw_v", "adj_c", "adj_v"):
            if col in bars_df.columns and col not in bar_select_cols:
                bar_select_cols.append(col)

    exec_p = pl.col(price_col).shift(-lag).over("code") if lag > 0 else pl.col(price_col)
    exit_p = pl.col(price_col).shift(-(lag + 1)).over("code")
    exec_halted = pl.col("halted").shift(-lag).over("code") if lag > 0 else pl.col("halted")
    ret_base = bars_df.select(bar_select_cols).sort(["code", "date"])
    if min_adv60_won > 0.0:
        # Node 24 `scripts/run-ai-alpha-arena.ts:644-647`과 동일한 일별 거래대금 정의
        if has_raw_tv and has_adj_tv:
            tv_expr = (
                pl.when(
                    pl.col("raw_c").cast(pl.Float64).is_finite()
                    & pl.col("raw_v").cast(pl.Float64).is_finite()
                    & (pl.col("raw_c") > 0.0)
                    & (pl.col("raw_v") > 0.0)
                )
                .then(pl.col("raw_c").cast(pl.Float64) * pl.col("raw_v").cast(pl.Float64))
                .otherwise(pl.col("adj_c").cast(pl.Float64) * pl.col("adj_v").cast(pl.Float64))
            )
        elif has_raw_tv:
            tv_expr = pl.col("raw_c").cast(pl.Float64) * pl.col("raw_v").cast(pl.Float64)
        else:
            tv_expr = pl.col("adj_c").cast(pl.Float64) * pl.col("adj_v").cast(pl.Float64)
        ret_base = ret_base.with_columns(
            tv_expr.cast(pl.Float64).fill_nan(None).fill_null(0.0).alias("_tv")
        )
        adv60_raw = pl.col("_tv").rolling_median(window_size=60, min_samples=1).over("code")
        # 체결일 t+lag 직전 봉(strictly < t+lag)까지의 중앙값: lag=1이면 t일 기준(<= t)
        if lag == 0:
            adv60_expr = adv60_raw.shift(1).over("code")
        elif lag == 1:
            adv60_expr = adv60_raw
        else:
            adv60_expr = adv60_raw.shift(-(lag - 1)).over("code")
        ret_base = ret_base.with_columns(
            adv60_expr.cast(pl.Float64).fill_nan(None).fill_null(0.0).alias("_adv60_won")
        )
    else:
        ret_base = ret_base.with_columns(pl.lit(float("inf")).alias("_adv60_won"))

    ret_df = (
        ret_base
        .with_columns(
            exec_p.alias("_exec_p"),
            exit_p.alias("_exit_p"),
            exec_halted.alias("_exec_halted"),
        )
        .with_columns(
            pl.when(
                pl.col("_exec_p").is_not_null()
                & (pl.col("_exec_p") > 0.0)
                & pl.col("_exit_p").is_not_null()
                & (pl.col("_exit_p") > 0.0)
            )
            .then(True)
            .otherwise(False)
            .alias("_has_exit"),
            pl.when(
                pl.col("_exec_p").is_not_null()
                & (pl.col("_exec_p") > 0.0)
                & pl.col("_exit_p").is_not_null()
                & (pl.col("_exit_p") > 0.0)
            )
            .then(pl.col("_exit_p") / pl.col("_exec_p") - 1.0)
            .otherwise(0.0)
            .alias("_next_ret"),
        )
        .select(
            [
                "date",
                "code",
                pl.col("halted").alias("_sig_halted"),
                pl.col("_exec_halted").alias("halted"),
                "_next_ret",
                "_has_exit",
                "_adv60_won",
            ]
        )
    )

    sig_cols = ["date", "code", "score"]
    has_meta = "meta_prob" in signals_df.columns
    has_reg = all(f"regime_prob_{i}" in signals_df.columns for i in range(3))
    if has_meta:
        sig_cols.append("meta_prob")
    if has_reg:
        sig_cols.extend(["regime_prob_0", "regime_prob_1", "regime_prob_2"])

    joined = signals_df.select(sig_cols).join(ret_df, on=["date", "code"], how="left").sort(["date", "code"])
    joined = joined.with_columns(
        pl.col("_sig_halted").fill_null(1).cast(pl.Int64),
        pl.col("halted").fill_null(1).cast(pl.Int64),
        pl.col("_next_ret").fill_null(0.0).cast(pl.Float64),
        pl.col("_has_exit").fill_null(False).cast(pl.Boolean),
        pl.col("_adv60_won").cast(pl.Float64).fill_nan(None).fill_null(0.0),
    )

    # 매수/매도 편도 비용 (왕복 = roundtrip_cost_bps)
    buy_bps = max(0.0, (policy.roundtrip_cost_bps - policy.sell_tax_bps) * 0.5) * cost_multiplier
    sell_bps = (
        max(0.0, (policy.roundtrip_cost_bps - policy.sell_tax_bps) * 0.5) + policy.sell_tax_bps
    ) * cost_multiplier
    buy_rate = buy_bps * 1e-4
    sell_rate = sell_bps * 1e-4
    buffer = policy.no_trade_buffer_bps * 1e-4

    tranches: list[dict[str, float]] = [{} for _ in range(policy.tranches)]
    w_prev: dict[str, float] = {}
    # 시점 t에서 실제로 관측 완료된 수익률만 노출도 산출에 반영(FIFO 지연 큐)
    visible_equity = 1.0
    visible_peak = 1.0
    visible_recent_rets: list[float] = []
    pending_rets: deque[float] = deque()

    out_dates: list[dt.date] = []
    out_net: list[float] = []
    out_gross: list[float] = []
    out_turn: list[float] = []
    out_exp: list[float] = []
    out_cost: list[float] = []
    delisted_liquidations = 0
    delisted_codes_list: list[str] = []
    adv_blocked_entries = 0

    day_groups = list(joined.group_by("date", maintain_order=True))
    if not day_groups:
        empty = np.empty(0, dtype=np.float64)
        return PortfolioSimResult([], empty, empty, empty, empty, empty)

    for day_idx, (day_key, grp) in enumerate(day_groups):
        # 청산일(t+lag+1) 봉이 전혀 없는 말미 거래일은 제외
        if not bool(grp["_has_exit"].any()):
            continue

        # 시점 t 시점에 실현 완료된 과거 수익률만 관측 풀에 반영
        while len(pending_rets) > lag:
            realized = pending_rets.popleft()
            visible_equity *= 1.0 + realized
            visible_peak = max(visible_peak, visible_equity)
            visible_recent_rets.append(realized)

        cur_date = day_key[0] if isinstance(day_key, tuple) else day_key
        codes = grp["code"].to_list()
        scores = grp["score"].fill_null(float("nan")).to_numpy()
        sig_halted = grp["_sig_halted"].to_numpy()
        halted = grp["halted"].to_numpy()
        next_rets = grp["_next_ret"].to_numpy()
        adv60_vals = grp["_adv60_won"].to_numpy()
        ret_map = {c: float(r) for c, r in zip(codes, next_rets, strict=True)}
        adv60_map = {c: float(v) for c, v in zip(codes, adv60_vals, strict=True)}
        halted_set = {c for c, h in zip(codes, halted, strict=True) if h != 0}

        if use_dynamic_exposure:
            if has_reg:
                rp = np.array(
                    [
                        float(grp["regime_prob_0"][0] or 0.0),
                        float(grp["regime_prob_1"][0] or 0.0),
                        float(grp["regime_prob_2"][0] or 0.0),
                    ],
                    dtype=np.float64,
                )
                if float(np.sum(rp)) <= 1e-9:
                    rp = np.array([1.0 / 3.0] * 3)
            else:
                rp = np.array([1.0 / 3.0] * 3)

            if has_meta:
                mp_arr = grp["meta_prob"].fill_null(float("nan")).to_numpy()
                top_idx = np.argsort(-np.where(np.isfinite(scores), scores, -1e18))[: policy.top_k]
                top_mp = mp_arr[top_idx]
                top_mp = top_mp[np.isfinite(top_mp)]
                mean_mp = float(np.mean(top_mp)) if top_mp.size > 0 else 0.5
            else:
                mean_mp = 0.55

            if len(visible_recent_rets) >= 20:
                realized_vol = float(np.std(visible_recent_rets[-20:], ddof=1)) * math.sqrt(252.0)
            else:
                realized_vol = target_annual_vol
            cur_dd = visible_equity / visible_peak - 1.0
            exposure = compute_dynamic_exposure(
                rp,
                mean_mp,
                realized_vol,
                cur_dd,
                regime_weights=regime_weights,
                threshold_prob=threshold_prob,
                target_annual_vol=target_annual_vol,
                max_dd_throttle=max_dd_throttle,
                sizing_mode=sizing_mode,
            )
        else:
            exposure = 1.0

        desired = _allocate_top_k(codes, scores, sig_halted, policy.top_k, policy.max_weight, exposure)

        if policy.rebalance_mode == "tranche":
            slot = (day_idx + policy.phase_offset) % policy.tranches
            tranches[slot] = desired
            w_target: dict[str, float] = {}
            inv_t = 1.0 / float(policy.tranches)
            for tr in tranches:
                for c, w in tr.items():
                    w_target[c] = w_target.get(c, 0.0) + w * inv_t
        else:
            # 단일 요일 주간 리밸런싱 (첫 날 초기 진입 + 지정 요일 리밸런싱)
            if len(out_dates) == 0 or (isinstance(cur_date, dt.date) and cur_date.weekday() == policy.rebalance_weekday):
                w_target = dict(desired)
            else:
                w_target = dict(w_prev)

        # No-Trade Buffer · 거래정지 동결 · 상폐 영구 소실 강제 청산 적용(m3)
        cur_idx = date_to_idx.get(cur_date)
        cur_exec_date = (
            global_dates[cur_idx + lag]
            if (cur_idx is not None and cur_idx + lag < len(global_dates))
            else None
        )
        all_codes = set(w_prev.keys()) | set(w_target.keys())
        w_new: dict[str, float] = {}
        buy_turn = 0.0
        sell_turn = 0.0
        delisting_loss = 0.0
        for c in all_codes:
            prev_w = w_prev.get(c, 0.0)
            tgt_w = w_target.get(c, 0.0)
            c_last = last_bar_date.get(c)
            is_delisting = c_last is None or (
                cur_exec_date is not None and c_last <= cur_exec_date and c_last < global_max_date
            )
            if is_delisting:
                new_w = 0.0
                if prev_w > 1e-12:
                    delisting_loss += prev_w * haircut_rate
                    delisted_liquidations += 1
                    delisted_codes_list.append(c)
                for tr in tranches:
                    tr.pop(c, None)
            elif c in halted_set:
                new_w = prev_w
            elif min_adv60_won > 0.0 and tgt_w > prev_w and (
                (not math.isfinite(adv60_map.get(c, 0.0))) or adv60_map.get(c, 0.0) < min_adv60_won
            ):
                # Node 24 executeBuyWithBudget과 동일: 60일 중앙값 거래대금 하한 미달·NaN 시 진입/증액만 차단(보유·매도 허용)
                new_w = prev_w
                adv_blocked_entries += 1
            elif abs(tgt_w - prev_w) < buffer:
                new_w = prev_w
            else:
                new_w = tgt_w
            if new_w > 1e-12:
                w_new[c] = new_w
            diff = new_w - prev_w
            if diff > 0.0:
                buy_turn += diff
            else:
                sell_turn += -diff

        # 총 비중 1.0 초과 방지
        total_w = sum(w_new.values())
        if total_w > 1.0 + 1e-9:
            scale = 1.0 / total_w
            w_new = {c: w * scale for c, w in w_new.items()}
            total_w = 1.0

        cost = buy_turn * buy_rate + sell_turn * sell_rate
        gross_ret = sum(w * ret_map.get(c, 0.0) for c, w in w_new.items()) - delisting_loss
        net_ret = gross_ret - cost

        # 익일 종가 기준 비중 드리프트
        denom = max(1e-9, 1.0 + gross_ret)
        w_prev = {
            c: w * (1.0 + ret_map.get(c, 0.0)) / denom
            for c, w in w_new.items()
            if w > 1e-12
        }

        pending_rets.append(net_ret)

        out_dates.append(cur_date)
        out_net.append(net_ret)
        out_gross.append(gross_ret)
        out_turn.append(0.5 * (buy_turn + sell_turn))
        out_exp.append(total_w)
        out_cost.append(cost)

    return PortfolioSimResult(
        dates=out_dates,
        net_returns=np.asarray(out_net, dtype=np.float64),
        gross_returns=np.asarray(out_gross, dtype=np.float64),
        turnover=np.asarray(out_turn, dtype=np.float64),
        exposure=np.asarray(out_exp, dtype=np.float64),
        costs=np.asarray(out_cost, dtype=np.float64),
        delisted_liquidations=delisted_liquidations,
        delisted_codes=tuple(sorted(set(delisted_codes_list))),
        adv_blocked_entries=adv_blocked_entries,
    )
