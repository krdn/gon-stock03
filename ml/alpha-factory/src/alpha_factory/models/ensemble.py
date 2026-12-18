"""Model A (LightGBM + CatBoost 비선형 순위 앙상블) & Model B (Ridge/Huber 선형 앵커).

모든 학습은 결정론적 시드와 CPU 스레드 제어 하에 수행되며,
Node 24 순수 TypeScript 추론기(외부 npm 0개, 오차 < 1e-9)로 직렬화 가능한
`CompactDecisionTree` 형식으로 트리를 추출한다.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import tempfile
from typing import Any, Literal

from catboost import CatBoostRegressor
import lightgbm as lgb
import numpy as np
from sklearn.linear_model import HuberRegressor, Ridge

LinearModelType = Literal["ridge", "huber"]


@dataclass(frozen=True)
class EnsembleConfig:
    """과적합 차단 규율이 내장된 앙상블 하이퍼파라미터."""

    seed: int = 42
    n_jobs: int = 16
    # LightGBM (max_depth ∈ [3,5], num_leaves ∈ [8,24], min_child_samples >= 100,
    # colsample_bytree <= 0.6, reg_lambda >= 10.0)
    lgb_max_depth: int = 4
    lgb_num_leaves: int = 15
    lgb_min_child_samples: int = 150
    lgb_colsample_bytree: float = 0.5
    lgb_subsample: float = 0.8
    lgb_subsample_freq: int = 1
    lgb_reg_lambda: float = 15.0
    lgb_reg_alpha: float = 1.0
    lgb_learning_rate: float = 0.03
    lgb_n_estimators: int = 180
    # CatBoost (depth ∈ [3,5], l2_leaf_reg >= 10.0)
    cb_depth: int = 4
    cb_l2_leaf_reg: float = 15.0
    cb_iterations: int = 180
    cb_learning_rate: float = 0.04
    cb_loss_function: str = "RMSE"
    # 선형 앵커 (alpha >= 10.0)
    linear_model_type: LinearModelType = "ridge"
    linear_alpha: float = 100.0
    # 앙상블 기본 가중치 (고정 정칙화 결합)
    weights: dict[str, float] = field(
        default_factory=lambda: {"lightgbm": 0.40, "catboost": 0.35, "ridge": 0.25}
    )

    def validate_regularization_bounds(self) -> None:
        """프로덕션 과적합 차단 규율 하한·상한을 검증한다."""
        if not (3 <= self.lgb_max_depth <= 5):
            raise ValueError(f"lgb_max_depth는 [3, 5] 범위여야 합니다: {self.lgb_max_depth}")
        if not (8 <= self.lgb_num_leaves <= 24):
            raise ValueError(f"lgb_num_leaves는 [8, 24] 범위여야 합니다: {self.lgb_num_leaves}")
        if self.lgb_min_child_samples < 100:
            raise ValueError(
                f"lgb_min_child_samples는 >= 100이어야 합니다: {self.lgb_min_child_samples}"
            )
        if self.lgb_colsample_bytree > 0.6:
            raise ValueError(
                f"lgb_colsample_bytree는 <= 0.6이어야 합니다: {self.lgb_colsample_bytree}"
            )
        if self.lgb_reg_lambda < 10.0:
            raise ValueError(f"lgb_reg_lambda는 >= 10.0이어야 합니다: {self.lgb_reg_lambda}")
        if not (3 <= self.cb_depth <= 5):
            raise ValueError(f"cb_depth는 [3, 5] 범위여야 합니다: {self.cb_depth}")
        if self.cb_l2_leaf_reg < 10.0:
            raise ValueError(f"cb_l2_leaf_reg는 >= 10.0이어야 합니다: {self.cb_l2_leaf_reg}")
        if self.linear_alpha < 10.0:
            raise ValueError(f"linear_alpha는 >= 10.0이어야 합니다: {self.linear_alpha}")


@dataclass
class TrainedLinearAnchor:
    """학습 폴드 중앙값 대치·표준화 파라미터를 포함한 선형 앵커."""

    model_type: LinearModelType
    feature_names: list[str]
    medians: np.ndarray
    scale_means: np.ndarray
    scale_stds: np.ndarray
    intercept: float
    weights: np.ndarray
    estimator: Ridge | HuberRegressor | None = None

    def transform_x(self, x: np.ndarray) -> np.ndarray:
        """결측값을 학습 폴드 중앙값으로 대치하고 학습 폴드 평균/표준편차로 표준화한다."""
        arr = np.asarray(x, dtype=np.float64)
        filled = np.where(np.isfinite(arr), arr, self.medians[None, :])
        return (filled - self.scale_means[None, :]) / self.scale_stds[None, :]

    def predict(self, x: np.ndarray) -> np.ndarray:
        """표준화된 입력에 대해 선형 예측값을 반환한다."""
        z = self.transform_x(x)
        if self.estimator is not None:
            return np.asarray(self.estimator.predict(z), dtype=np.float64)
        return np.full(z.shape[0], self.intercept, dtype=np.float64)

    def to_export_dict(self) -> dict[str, Any]:
        """`AiAlphaModelArtifactV1.linearModel` 호환 딕셔너리로 직렬화한다."""
        return {
            "modelType": self.model_type,
            "intercept": float(self.intercept),
            "weights": {
                name: float(w) for name, w in zip(self.feature_names, self.weights, strict=True)
            },
            "imputationMedians": {
                name: float(m) for name, m in zip(self.feature_names, self.medians, strict=True)
            },
            "scaleMeans": {
                name: float(m)
                for name, m in zip(self.feature_names, self.scale_means, strict=True)
            },
            "scaleStds": {
                name: float(s) for name, s in zip(self.feature_names, self.scale_stds, strict=True)
            },
        }


@dataclass
class TrainedEnsemble:
    """학습 완료된 LightGBM + CatBoost + 선형 앵커 앙상블."""

    feature_names: list[str]
    config: EnsembleConfig
    lgb_model: lgb.LGBMRegressor | None
    cb_model: CatBoostRegressor | None
    linear_model: TrainedLinearAnchor
    constant_fallback: float
    # 각 컴포넌트의 학습 폴드 원시 출력 (mean, std)
    component_stats: dict[str, tuple[float, float]]
    weights: dict[str, float]
    lgb_trees_export: list[dict[str, Any]]
    cb_trees_export: dict[str, Any]

    def predict_components(self, x: np.ndarray) -> dict[str, np.ndarray]:
        """각 모델 원시 출력 및 고정 Z-score 스케일링 가중합을 반환한다."""
        arr = np.asarray(x, dtype=np.float64)
        n = arr.shape[0]
        if n == 0:
            empty = np.empty(0, dtype=np.float64)
            return {"lightgbm": empty, "catboost": empty, "ridge": empty, "combined": empty}

        if self.lgb_model is not None:
            raw_lgb = np.asarray(self.lgb_model.predict(arr), dtype=np.float64)
        else:
            raw_lgb = np.full(n, self.constant_fallback, dtype=np.float64)

        if self.cb_model is not None:
            raw_cb = np.asarray(self.cb_model.predict(arr), dtype=np.float64)
        else:
            raw_cb = np.full(n, self.constant_fallback, dtype=np.float64)

        raw_lin = self.linear_model.predict(arr)

        combined = np.zeros(n, dtype=np.float64)
        w_sum = 0.0
        for name, raw in (("lightgbm", raw_lgb), ("catboost", raw_cb), ("ridge", raw_lin)):
            w = float(self.weights.get(name, 0.0))
            if w == 0.0:
                continue
            mean_v, std_v = self.component_stats[name]
            combined += w * ((raw - mean_v) / std_v)
            w_sum += abs(w)
        if w_sum > 0.0:
            combined /= w_sum

        return {
            "lightgbm": raw_lgb,
            "catboost": raw_cb,
            "ridge": raw_lin,
            "combined": combined,
        }


def _safe_component_stats(values: np.ndarray) -> tuple[float, float]:
    finite = values[np.isfinite(values)]
    if finite.size == 0:
        return 0.0, 1.0
    m = float(np.mean(finite))
    s = float(np.std(finite, ddof=0))
    return m, (s if s > 1e-12 else 1.0)


def _fit_linear_anchor(
    x_train: np.ndarray,
    y_train: np.ndarray,
    feature_names: list[str],
    config: EnsembleConfig,
) -> TrainedLinearAnchor:
    """학습 폴드 중앙값 대치 후 Ridge 또는 Huber 선형 앵커를 학습한다."""
    n_features = x_train.shape[1]
    medians = np.zeros(n_features, dtype=np.float64)
    for j in range(n_features):
        col = x_train[:, j]
        valid = col[np.isfinite(col)]
        if valid.size > 0:
            medians[j] = float(np.median(valid))
        else:
            medians[j] = 0.0

    filled = np.where(np.isfinite(x_train), x_train, medians[None, :])
    means = np.mean(filled, axis=0)
    stds = np.std(filled, axis=0, ddof=0)
    stds = np.where(stds > 1e-12, stds, 1.0)
    z = (filled - means[None, :]) / stds[None, :]

    if config.linear_model_type == "huber":
        est: Ridge | HuberRegressor = HuberRegressor(alpha=config.linear_alpha, max_iter=300)
    else:
        est = Ridge(alpha=config.linear_alpha)

    est.fit(z, y_train)
    return TrainedLinearAnchor(
        model_type=config.linear_model_type,
        feature_names=list(feature_names),
        medians=medians,
        scale_means=means,
        scale_stds=stds,
        intercept=float(est.intercept_),
        weights=np.asarray(est.coef_, dtype=np.float64).reshape(-1),
        estimator=est,
    )


def export_lightgbm_trees(booster: lgb.Booster) -> list[dict[str, Any]]:
    """LightGBM `Booster`를 Node 24 호환 `CompactDecisionTree` (`kind="standard"`) 리스트로 추출한다."""
    dump = booster.dump_model()
    trees: list[dict[str, Any]] = []
    for info in dump.get("tree_info", []):
        root = info["tree_structure"]
        feature_idx: list[int] = []
        threshold: list[float] = []
        left_child: list[int] = []
        right_child: list[int] = []
        default_left: list[bool] = []
        missing_type: list[str] = []
        leaf_value: list[float] = []

        def _visit(node: dict[str, Any]) -> int:
            idx = len(feature_idx)
            if "leaf_value" in node:
                feature_idx.append(-1)
                threshold.append(0.0)
                left_child.append(-1)
                right_child.append(-1)
                default_left.append(False)
                missing_type.append("None")
                leaf_value.append(float(node["leaf_value"]))
                return idx

            feature_idx.append(int(node["split_feature"]))
            threshold.append(float(node["threshold"]))
            left_child.append(-1)
            right_child.append(-1)
            default_left.append(bool(node.get("default_left", True)))
            missing_type.append(str(node.get("missing_type", "None")))
            leaf_value.append(0.0)

            l_idx = _visit(node["left_child"])
            r_idx = _visit(node["right_child"])
            left_child[idx] = l_idx
            right_child[idx] = r_idx
            return idx

        _visit(root)
        trees.append(
            {
                "kind": "standard",
                "featureIdx": feature_idx,
                "threshold": threshold,
                "leftChild": left_child,
                "rightChild": right_child,
                "defaultLeft": default_left,
                "missingType": missing_type,
                "leafValue": leaf_value,
            }
        )
    return trees


def export_catboost_trees(model: CatBoostRegressor) -> dict[str, Any]:
    """CatBoost 모델을 `CompactDecisionTree` (`kind="oblivious"`) 번들로 추출한다."""
    fd, tmp_path = tempfile.mkstemp(suffix=".json")
    os.close(fd)
    try:
        model.save_model(tmp_path, format="json")
        payload = json.loads(Path(tmp_path).read_text(encoding="utf-8"))
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)

    # 피처별 nan_mode_treatment 매핑 (Min / Max / Forbidden)
    nan_modes: dict[int, str] = {}
    for ff in payload.get("features_info", {}).get("float_features", []):
        f_idx = int(ff.get("flat_feature_index", ff.get("feature_index", 0)))
        nan_modes[f_idx] = str(ff.get("nan_value_treatment", "Min"))

    sab = payload.get("scale_and_bias", [1.0, [0.0]])
    scale = float(sab[0]) if len(sab) >= 1 else 1.0
    raw_bias = sab[1] if len(sab) >= 2 else 0.0
    if isinstance(raw_bias, list):
        bias = float(raw_bias[0]) if raw_bias else 0.0
    else:
        bias = float(raw_bias)

    trees: list[dict[str, Any]] = []
    for tree in payload.get("oblivious_trees", []):
        splits_out: list[dict[str, Any]] = []
        for sp in tree.get("splits", []) or []:
            f_idx = int(sp["float_feature_index"])
            splits_out.append(
                {
                    "featureIdx": f_idx,
                    "threshold": float(sp["border"]),
                    "nanMode": nan_modes.get(f_idx, "Min"),
                }
            )
        trees.append(
            {
                "kind": "oblivious",
                "depth": len(splits_out),
                "splits": splits_out,
                "leafValues": [float(v) for v in tree.get("leaf_values", [])],
            }
        )

    return {"scale": scale, "bias": bias, "trees": trees}


def fit_ensemble(
    x_train: np.ndarray,
    y_train: np.ndarray,
    feature_names: list[str],
    *,
    config: EnsembleConfig | None = None,
    enforce_bounds: bool = True,
    include_catboost: bool = True,
) -> TrainedEnsemble:
    """LightGBM + CatBoost + 선형 앵커 앙상블을 단일 학습 폴드에서 학습한다.

    Args:
        x_train: `(N, D)` 학습 피처 행렬(NaN 허용).
        y_train: `(N,)` 1차 순위 타깃(`y_rank_{H}d`, 유한값 행만 학습에 사용).
        feature_names: 길이 `D` 피처명 목록.
        config: 앙상블 하이퍼파라미터.
        enforce_bounds: 프로덕션 과적합 차단 규율 하한·상한 검증 여부.
        include_catboost: CatBoost 학습 포함 여부(기본 `True`).
    """
    cfg = config if config is not None else EnsembleConfig()
    if enforce_bounds:
        cfg.validate_regularization_bounds()

    x_arr = np.asarray(x_train, dtype=np.float64)
    y_arr = np.asarray(y_train, dtype=np.float64)
    if x_arr.ndim != 2 or x_arr.shape[1] != len(feature_names):
        raise ValueError(
            f"x_train shape({x_arr.shape})이 feature_names 길이({len(feature_names)})와 불일치합니다."
        )

    valid_mask = np.isfinite(y_arr)
    xv = x_arr[valid_mask]
    yv = y_arr[valid_mask]

    if yv.size == 0 or float(np.std(yv)) <= 1e-12:
        fallback = float(np.mean(yv)) if yv.size > 0 else 0.5
        d = len(feature_names)
        lin = TrainedLinearAnchor(
            model_type=cfg.linear_model_type,
            feature_names=list(feature_names),
            medians=np.zeros(d, dtype=np.float64),
            scale_means=np.zeros(d, dtype=np.float64),
            scale_stds=np.ones(d, dtype=np.float64),
            intercept=fallback,
            weights=np.zeros(d, dtype=np.float64),
            estimator=None,
        )
        return TrainedEnsemble(
            feature_names=list(feature_names),
            config=cfg,
            lgb_model=None,
            cb_model=None,
            linear_model=lin,
            constant_fallback=fallback,
            component_stats={"lightgbm": (fallback, 1.0), "catboost": (fallback, 1.0), "ridge": (fallback, 1.0)},
            weights=dict(cfg.weights),
            lgb_trees_export=[],
            cb_trees_export={"scale": 1.0, "bias": fallback, "trees": []},
        )

    fallback = float(np.mean(yv))

    # 1. LightGBM
    lgb_model = lgb.LGBMRegressor(
        objective="regression",
        max_depth=cfg.lgb_max_depth,
        num_leaves=cfg.lgb_num_leaves,
        min_child_samples=cfg.lgb_min_child_samples,
        colsample_bytree=cfg.lgb_colsample_bytree,
        subsample=cfg.lgb_subsample,
        subsample_freq=cfg.lgb_subsample_freq,
        reg_lambda=cfg.lgb_reg_lambda,
        reg_alpha=cfg.lgb_reg_alpha,
        learning_rate=cfg.lgb_learning_rate,
        n_estimators=cfg.lgb_n_estimators,
        use_missing=True,
        zero_as_missing=False,
        deterministic=True,
        force_col_wise=True,
        random_state=cfg.seed,
        n_jobs=cfg.n_jobs,
        verbose=-1,
    )
    lgb_model.fit(xv, yv)
    lgb_trees = export_lightgbm_trees(lgb_model.booster_)
    in_lgb = np.asarray(lgb_model.predict(xv), dtype=np.float64)

    # 2. CatBoost
    cb_model: CatBoostRegressor | None = None
    if include_catboost:
        cb_model = CatBoostRegressor(
            depth=cfg.cb_depth,
            l2_leaf_reg=cfg.cb_l2_leaf_reg,
            iterations=cfg.cb_iterations,
            learning_rate=cfg.cb_learning_rate,
            loss_function=cfg.cb_loss_function,
            nan_mode="Min",
            random_seed=cfg.seed,
            thread_count=cfg.n_jobs,
            allow_writing_files=False,
            verbose=0,
        )
        cb_model.fit(xv, yv)
        cb_export = export_catboost_trees(cb_model)
        in_cb = np.asarray(cb_model.predict(xv), dtype=np.float64)
    else:
        cb_export = {"scale": 1.0, "bias": fallback, "trees": []}
        in_cb = np.full(yv.size, fallback, dtype=np.float64)

    # 3. Linear anchor
    lin_model = _fit_linear_anchor(xv, yv, feature_names, cfg)
    in_lin = lin_model.predict(xv)

    weights = dict(cfg.weights)
    if not include_catboost:
        cb_w = weights.pop("catboost", 0.0)
        weights["catboost"] = 0.0
        rem = weights.get("lightgbm", 0.0) + weights.get("ridge", 0.0)
        if rem > 0 and cb_w > 0:
            weights["lightgbm"] = weights.get("lightgbm", 0.0) + cb_w * 0.6
            weights["ridge"] = weights.get("ridge", 0.0) + cb_w * 0.4

    stats = {
        "lightgbm": _safe_component_stats(in_lgb),
        "catboost": _safe_component_stats(in_cb),
        "ridge": _safe_component_stats(in_lin),
    }

    return TrainedEnsemble(
        feature_names=list(feature_names),
        config=cfg,
        lgb_model=lgb_model,
        cb_model=cb_model,
        linear_model=lin_model,
        constant_fallback=fallback,
        component_stats=stats,
        weights=weights,
        lgb_trees_export=lgb_trees,
        cb_trees_export=cb_export,
    )
