"""`AiAlphaModelArtifactV1` 직렬화·SHA-256 봉인·골든 벡터 1,000건 생성기."""

from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np

from alpha_factory.data import TrackName
from alpha_factory.export._pure_infer import LookAheadViolationError, reference_infer
from alpha_factory.features.pipeline import FEATURE_SPEC_VERSION
from alpha_factory.models.ensemble import TrainedEnsemble
from alpha_factory.models.meta_sizer import PortfolioPolicyConfig, TrainedMetaSizer
from alpha_factory.models.symbolic_miner import SelectedSymbolicAlpha

SCHEMA_VERSION = "ai-alpha-v1"
GOLDEN_MAX_ABS_ERROR = 1e-9

__all__ = [
    "GOLDEN_MAX_ABS_ERROR",
    "LookAheadViolationError",
    "SCHEMA_VERSION",
    "build_artifact_v1",
    "canonical_json_bytes",
    "generate_golden_vectors",
    "reference_infer",
    "save_json",
    "verify_artifact_id",
]


def _sanitize_json_value(obj: Any) -> Any:
    """`allow_nan=False` 계약을 Fail-Closed로 강제하며 numpy 스칼라를 변환한다(m7).

    `None`은 JSON `null`로 유지하고, `NaN`/`Inf`/`-Inf` float는 `ValueError`로 즉시 거부한다.
    """
    if obj is None:
        return None
    if isinstance(obj, dict):
        return {str(k): _sanitize_json_value(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_sanitize_json_value(v) for v in obj]
    if isinstance(obj, (np.integer,)):
        return int(obj)
    if isinstance(obj, (np.floating, float)):
        fv = float(obj)
        if not math.isfinite(fv):
            raise ValueError(f"아티팩트 직렬화 오류: 비유한 float({fv!r})는 허용되지 않습니다.")
        return fv
    if isinstance(obj, (np.bool_, bool)):
        return bool(obj)
    return obj


def canonical_json_bytes(payload: Mapping[str, Any]) -> bytes:
    """SHA-256 해싱용 정규 JSON 바이트(키 정렬·공백 제거·NaN 금지)."""
    return json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")


def build_artifact_v1(
    *,
    track: TrackName,
    horizon_days: int,
    trained_through_date: str,
    dataset_digest: str,
    ensemble: TrainedEnsemble,
    meta_sizer: TrainedMetaSizer,
    portfolio_policy: PortfolioPolicyConfig,
    oos_audit_summary: Mapping[str, Any],
    symbolic_alphas: Sequence[SelectedSymbolicAlpha] = (),
    symbolic_weight: float = 0.0,
    symbolic_stats: tuple[float, float] = (0.0, 1.0),
    feature_spec_version: str = FEATURE_SPEC_VERSION,
) -> dict[str, Any]:
    """`AiAlphaModelArtifactV1` JSON 딕셔너리를 조립하고 SHA-256 `artifactId`를 봉인한다."""
    if horizon_days not in (5, 10, 20):
        raise ValueError(f"horizon_days는 5, 10, 20 중 하나여야 합니다: {horizon_days}")

    gbdt_trees: list[dict[str, Any]] = [
        {
            "name": "lightgbm",
            "kind": "standard",
            "weight": float(ensemble.weights.get("lightgbm", 0.0)),
            "scale": 1.0,
            "bias": 0.0 if ensemble.lgb_trees_export else float(ensemble.constant_fallback),
            "trees": ensemble.lgb_trees_export,
        },
        {
            "name": "catboost",
            "kind": "oblivious",
            "weight": float(ensemble.weights.get("catboost", 0.0)),
            "scale": float(ensemble.cb_trees_export["scale"]),
            "bias": float(ensemble.cb_trees_export["bias"]),
            "trees": ensemble.cb_trees_export["trees"],
        },
    ]

    components: list[dict[str, Any]] = []
    for name in ("lightgbm", "catboost", "ridge"):
        mu, sd = ensemble.component_stats[name]
        components.append(
            {
                "name": name,
                "weight": float(ensemble.weights.get(name, 0.0)),
                "mean": float(mu),
                "std": float(sd),
            }
        )
    if symbolic_alphas and symbolic_weight > 0.0:
        components.append(
            {
                "name": "symbolic",
                "weight": float(symbolic_weight),
                "mean": float(symbolic_stats[0]),
                "std": float(symbolic_stats[1] if symbolic_stats[1] > 1e-12 else 1.0),
            }
        )

    body: dict[str, Any] = _sanitize_json_value(
        {
            "schemaVersion": SCHEMA_VERSION,
            "track": track,
            "horizonDays": int(horizon_days),
            "trainedThroughDate": str(trained_through_date),
            "datasetDigest": str(dataset_digest),
            "featureSpecVersion": str(feature_spec_version),
            "featureNames": list(ensemble.feature_names),
            "symbolicAlphas": [a.to_export_dict() for a in symbolic_alphas],
            "linearModel": ensemble.linear_model.to_export_dict(),
            "gbdtTrees": gbdt_trees,
            "ensemblePolicy": {
                "scaling": "fixed_zscore",
                "components": components,
            },
            "metaLabeler": meta_sizer.to_export_dict(),
            "portfolioPolicy": portfolio_policy.to_export_dict(),
            "oosAuditSummary": dict(oos_audit_summary),
        }
    )

    artifact_id = hashlib.sha256(canonical_json_bytes(body)).hexdigest()
    return {"schemaVersion": SCHEMA_VERSION, "artifactId": artifact_id, **{k: v for k, v in body.items() if k != "schemaVersion"}}


def verify_artifact_id(artifact: Mapping[str, Any]) -> bool:
    """아티팩트의 `artifactId`가 정규 JSON SHA-256과 일치하는지 검증한다."""
    expected = str(artifact.get("artifactId", ""))
    if len(expected) != 64:
        return False
    body = {k: v for k, v in artifact.items() if k != "artifactId"}
    actual = hashlib.sha256(canonical_json_bytes(body)).hexdigest()
    return actual == expected


def generate_golden_vectors(
    artifact: Mapping[str, Any],
    x_matrix: np.ndarray,
    *,
    ensemble: TrainedEnsemble,
    meta_sizer: TrainedMetaSizer,
    regime_x: np.ndarray | None = None,
    n_samples: int = 1000,
    seed: int = 42,
    inference_date: str | None = None,
    max_abs_tol: float = GOLDEN_MAX_ABS_ERROR,
) -> dict[str, Any]:
    """원본 라이브러리 출력과 순수 Python 참조 추론기 출력을 대조해 골든 벡터를 생성한다.

    NaN 결측 행을 우선 혼합 추출하며, 최대 절대 오차가 `max_abs_tol` (`1e-9`) 이상이면
    즉시 `AssertionError`를 발생시킨다.
    """
    x_arr = np.asarray(x_matrix, dtype=np.float64)
    n_total = x_arr.shape[0]
    if n_total == 0:
        raise ValueError("골든 벡터 생성을 위한 입력 행이 비어 있습니다.")

    rng = np.random.default_rng(seed)
    has_nan = np.any(~np.isfinite(x_arr), axis=1)
    nan_idx = np.flatnonzero(has_nan)
    clean_idx = np.flatnonzero(~has_nan)

    k = min(int(n_samples), n_total)
    n_nan_pick = min(len(nan_idx), k // 2)
    n_clean_pick = min(len(clean_idx), k - n_nan_pick)
    # 한쪽이 부족하면 다른 쪽에서 보충
    if n_nan_pick + n_clean_pick < k:
        if len(nan_idx) > n_nan_pick:
            n_nan_pick = min(len(nan_idx), k - n_clean_pick)
        else:
            n_clean_pick = min(len(clean_idx), k - n_nan_pick)

    picked_parts: list[np.ndarray] = []
    if n_nan_pick > 0:
        picked_parts.append(rng.choice(nan_idx, size=n_nan_pick, replace=False))
    if n_clean_pick > 0:
        picked_parts.append(rng.choice(clean_idx, size=n_clean_pick, replace=False))
    picked = np.sort(np.concatenate(picked_parts))

    x_sub = x_arr[picked]
    lib_comp = ensemble.predict_components(x_sub)

    feature_names: list[str] = list(artifact["featureNames"])
    name_to_idx = {n: i for i, n in enumerate(feature_names)}
    if regime_x is None:
        r_cols = [name_to_idx[n] for n in meta_sizer.regime_features if n in name_to_idx]
        reg_sub = x_sub[:, r_cols] if r_cols else np.zeros((k, 0), dtype=np.float64)
    else:
        reg_sub = np.asarray(regime_x, dtype=np.float64)[picked]

    lib_reg = meta_sizer.predict_regime_proba(reg_sub)
    lib_meta = meta_sizer.predict_meta_proba(lib_comp["combined"], lib_reg)

    # JSON 직렬화 라운드트립 후 순수 Python 추론기 검증
    rows_json: list[list[float | None]] = [
        [float(v) if math.isfinite(float(v)) else None for v in row] for row in x_sub
    ]
    ref_out = reference_infer(
        artifact,
        rows_json,
        inference_date=inference_date,
        enforce_date_guard=(inference_date is not None),
    )

    max_errs = {
        "lightgbm": 0.0,
        "catboost": 0.0,
        "ridge": 0.0,
        "alphaScore": 0.0,
        "regimeProbs": 0.0,
        "metaWinProb": 0.0,
    }
    vectors: list[dict[str, Any]] = []
    for i in range(k):
        ro = ref_out[i]
        for cname in ("lightgbm", "catboost", "ridge"):
            if cname in ro["components"]:
                err = abs(float(ro["components"][cname]) - float(lib_comp[cname][i]))
                if err > max_errs[cname]:
                    max_errs[cname] = err
        err_a = abs(float(ro["alphaScore"]) - float(lib_comp["combined"][i]))
        if err_a > max_errs["alphaScore"]:
            max_errs["alphaScore"] = err_a
        for c in range(lib_reg.shape[1]):
            err_r = abs(float(ro["regimeProbs"][c]) - float(lib_reg[i, c]))
            if err_r > max_errs["regimeProbs"]:
                max_errs["regimeProbs"] = err_r
        err_m = abs(float(ro["metaWinProb"]) - float(lib_meta[i]))
        if err_m > max_errs["metaWinProb"]:
            max_errs["metaWinProb"] = err_m

        vectors.append(
            {
                "features": rows_json[i],
                "expected": {
                    "components": {
                        cn: float(ro["components"][cn]) for cn in sorted(ro["components"])
                    },
                    "alphaScore": float(ro["alphaScore"]),
                    "regimeProbs": [float(v) for v in ro["regimeProbs"]],
                    "metaWinProb": float(ro["metaWinProb"]),
                },
            }
        )

    overall_max = max(max_errs.values())
    if overall_max >= max_abs_tol:
        raise AssertionError(
            f"골든 벡터 추론 오차 허용치 초과: overall={overall_max:.3e} >= {max_abs_tol:.3e}, "
            f"세부={max_errs}"
        )

    return {
        "schemaVersion": "ai-alpha-golden-v1",
        "artifactId": str(artifact["artifactId"]),
        "track": str(artifact["track"]),
        "nSamples": k,
        "nanRowCount": int(np.sum(has_nan[picked])),
        "maxAbsError": overall_max,
        "maxAbsErrorByField": max_errs,
        "vectors": vectors,
    }


def save_json(path: str | Path, payload: Mapping[str, Any], *, indent: int | None = None) -> Path:
    """UTF-8 정규 JSON(`allow_nan=False`)으로 저장한다."""
    out = Path(path).expanduser()
    out.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, indent=indent, ensure_ascii=False, allow_nan=False)
    out.write_text(text, encoding="utf-8")
    return out
