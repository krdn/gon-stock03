"""외부 ML 라이브러리 0개 순수 Python 참조 추론기 (Node 24 TS 추론기 1:1 명세).

이 파일은 오직 Python 표준 라이브러리(`datetime`, `math`, `struct`, `typing`)만 import한다.
LightGBM, CatBoost, scikit-learn, NumPy, Polars를 절대 호출하지 않는다.
"""

from __future__ import annotations

import datetime as dt
import math
import struct
from typing import Any, Mapping, Sequence

_LOG_2PI = math.log(2.0 * math.pi)
_F32_MAX = 3.4028234663852886e38


class LookAheadViolationError(ValueError):
    """아티팩트 `trainedThroughDate` 이전(또는 동일) 날짜 추론 시 발생하는 누수 차단 오류."""


def _to_f32(val: float) -> float:
    """IEEE-754 단정밀도(`float32`, JS `Math.fround`)로 반올림한다."""
    if math.isnan(val) or math.isinf(val):
        return val
    if val > _F32_MAX:
        return math.inf
    if val < -_F32_MAX:
        return -math.inf
    return float(struct.unpack("<f", struct.pack("<f", val))[0])


def _normalize_date_str(value: str | dt.date) -> str:
    if isinstance(value, dt.date):
        return value.isoformat()
    if len(value) != 10 or value[4] != "-" or value[7] != "-":
        raise ValueError(f"날짜 형식은 YYYY-MM-DD여야 합니다: {value!r}")
    return value


def _extract_row_vector(
    row: Sequence[float | None] | Mapping[str, float | None],
    feature_names: Sequence[str],
) -> list[float | None]:
    if isinstance(row, Mapping):
        out: list[float | None] = []
        for name in feature_names:
            v = row.get(name)
            out.append(None if v is None else float(v))
        return out
    return [None if v is None else float(v) for v in row]


def _is_missing(val: float | None) -> bool:
    return val is None or math.isnan(val)


def _eval_standard_tree(tree: Mapping[str, Any], row: Sequence[float | None]) -> float:
    """LightGBM `CompactDecisionTree` (`kind="standard"`)를 평가한다."""
    f_idx_arr = tree["featureIdx"]
    thresh_arr = tree["threshold"]
    left_arr = tree["leftChild"]
    right_arr = tree["rightChild"]
    def_left_arr = tree["defaultLeft"]
    miss_type_arr = tree["missingType"]
    leaf_arr = tree["leafValue"]

    node = 0
    while True:
        f_idx = int(f_idx_arr[node])
        if f_idx < 0:
            return float(leaf_arr[node])
        val = row[f_idx] if f_idx < len(row) else None
        mtype = miss_type_arr[node]
        thresh = float(thresh_arr[node])
        missing = _is_missing(val)

        if mtype == "None":
            v = 0.0 if missing else float(val)  # type: ignore[arg-type]
            go_left = v <= thresh
        elif mtype == "Zero":
            if missing or float(val) == 0.0:  # type: ignore[arg-type]
                go_left = bool(def_left_arr[node])
            else:
                go_left = float(val) <= thresh  # type: ignore[arg-type]
        else:  # "NaN"
            if missing:
                go_left = bool(def_left_arr[node])
            else:
                go_left = float(val) <= thresh  # type: ignore[arg-type]

        node = int(left_arr[node]) if go_left else int(right_arr[node])


def _eval_oblivious_tree(tree: Mapping[str, Any], row: Sequence[float | None]) -> float:
    """CatBoost 대칭 트리(`kind="oblivious"`)를 평가한다."""
    splits = tree["splits"]
    leaf_idx = 0
    for bit_pos, sp in enumerate(splits):
        f_idx = int(sp["featureIdx"])
        thresh = float(sp["threshold"])
        nan_mode = sp.get("nanMode", "Min")
        val = row[f_idx] if f_idx < len(row) else None
        if _is_missing(val):
            bit = 1 if nan_mode == "Max" else 0
        else:
            # CatBoost 내부 float32 비교(`Math.fround(x) > Math.fround(border)`) 재현
            bit = 1 if _to_f32(float(val)) > _to_f32(thresh) else 0  # type: ignore[arg-type]
        leaf_idx |= bit << bit_pos
    return float(tree["leafValues"][leaf_idx])


def _eval_gbdt_bundle(bundle: Mapping[str, Any], row: Sequence[float | None]) -> float:
    scale = float(bundle.get("scale", 1.0))
    bias = float(bundle.get("bias", 0.0))
    total = 0.0
    for tree in bundle.get("trees", []):
        kind = tree["kind"]
        if kind == "standard":
            total += _eval_standard_tree(tree, row)
        elif kind == "oblivious":
            total += _eval_oblivious_tree(tree, row)
        else:
            raise ValueError(f"지원하지 않는 트리 종류입니다: {kind!r}")
    return scale * total + bias


def _eval_linear(
    linear_model: Mapping[str, Any],
    feature_names: Sequence[str],
    row: Sequence[float | None],
) -> float:
    intercept = float(linear_model["intercept"])
    weights = linear_model["weights"]
    medians = linear_model.get("imputationMedians", {})
    means = linear_model.get("scaleMeans", {})
    stds = linear_model.get("scaleStds", {})

    total = intercept
    for idx, name in enumerate(feature_names):
        w = weights.get(name, 0.0)
        if w == 0.0:
            continue
        raw = row[idx] if idx < len(row) else None
        if _is_missing(raw) or not math.isfinite(float(raw)):  # type: ignore[arg-type]
            filled = float(medians.get(name, 0.0))
        else:
            filled = float(raw)  # type: ignore[arg-type]
        mu = float(means.get(name, 0.0))
        sd = float(stds.get(name, 1.0))
        if sd <= 1e-12:
            sd = 1.0
        total += float(w) * ((filled - mu) / sd)
    return total


def _eval_gmm_diag_proba(
    regime_model: Mapping[str, Any],
    name_to_idx: Mapping[str, int],
    row: Sequence[float | None],
) -> list[float]:
    k = int(regime_model["nComponents"])
    r_names = regime_model["featureNames"]
    weights = regime_model["weights"]
    if not r_names or k <= 0:
        s = sum(float(w) for w in weights) or 1.0
        return [float(w) / s for w in weights]

    medians = regime_model["imputationMedians"]
    means_s = regime_model["scaleMeans"]
    stds_s = regime_model["scaleStds"]
    g_means = regime_model["means"]
    g_covs = regime_model["covariances"]

    z: list[float] = []
    for j, name in enumerate(r_names):
        idx = name_to_idx.get(name, -1)
        raw = row[idx] if (0 <= idx < len(row)) else None
        if _is_missing(raw) or not math.isfinite(float(raw)):  # type: ignore[arg-type]
            filled = float(medians[j])
        else:
            filled = float(raw)  # type: ignore[arg-type]
        sd = float(stds_s[j]) if float(stds_s[j]) > 1e-12 else 1.0
        z.append((filled - float(means_s[j])) / sd)

    d = len(z)
    log_probs: list[float] = []
    for c in range(k):
        w = max(float(weights[c]), 1e-300)
        mc = g_means[c]
        vc = g_covs[c]
        log_det = 0.0
        quad = 0.0
        for j in range(d):
            v = max(float(vc[j]), 1e-300)
            log_det += math.log(v)
            diff = z[j] - float(mc[j])
            quad += (diff * diff) / v
        log_pdf = -0.5 * (d * _LOG_2PI + log_det + quad)
        log_probs.append(math.log(w) + log_pdf)

    max_lp = max(log_probs)
    exps = [math.exp(lp - max_lp) for lp in log_probs]
    denom = sum(exps) or 1.0
    return [e / denom for e in exps]


def _eval_logistic_proba(
    classifier: Mapping[str, Any],
    inputs: Sequence[float],
) -> float:
    intercept = float(classifier["intercept"])
    weights = classifier["weights"]
    medians = classifier["imputationMedians"]
    means = classifier["scaleMeans"]
    stds = classifier["scaleStds"]

    logit = intercept
    for j, w in enumerate(weights):
        wf = float(w)
        if wf == 0.0:
            continue
        raw = inputs[j] if j < len(inputs) else float("nan")
        filled = float(medians[j]) if not math.isfinite(raw) else float(raw)
        sd = float(stds[j]) if float(stds[j]) > 1e-12 else 1.0
        logit += wf * ((filled - float(means[j])) / sd)

    if logit >= 0.0:
        z = math.exp(-logit)
        return 1.0 / (1.0 + z)
    z = math.exp(logit)
    return z / (1.0 + z)


def reference_infer(
    artifact: Mapping[str, Any],
    feature_rows: Sequence[Sequence[float | None] | Mapping[str, float | None]],
    *,
    inference_date: str | dt.date | None = None,
    symbolic_composite: Sequence[float | None] | None = None,
    enforce_date_guard: bool = True,
) -> list[dict[str, Any]]:
    """`AiAlphaModelArtifactV1` JSON만으로 순수 Python 결정론적 추론을 수행한다.

    Args:
        artifact: `AiAlphaModelArtifactV1` 딕셔너리.
        feature_rows: `artifact["featureNames"]` 순서의 float/None 시퀀스 또는 피처명→값 매핑 목록.
        inference_date: 추론 대상 거래일(`YYYY-MM-DD`). 지정 시 `trainedThroughDate` 이하이면
            `LookAheadViolationError`를 발생시킨다(`enforce_date_guard=True` 기본).
        symbolic_composite: 선택적 심볼릭 알파 합성 스코어 목록(행별 1개).
        enforce_date_guard: 날짜 가드 활성화 여부(기본 `True`).
    """
    if artifact.get("schemaVersion") != "ai-alpha-v1":
        raise ValueError(f"지원하지 않는 아티팩트 스키마입니다: {artifact.get('schemaVersion')!r}")

    if enforce_date_guard and inference_date is not None:
        inf_str = _normalize_date_str(inference_date)
        trained_str = _normalize_date_str(str(artifact["trainedThroughDate"]))
        if inf_str <= trained_str:
            raise LookAheadViolationError(
                f"인샘플 누수 차단: inference_date({inf_str}) <= trainedThroughDate({trained_str})"
            )

    feature_names: list[str] = list(artifact["featureNames"])
    name_to_idx = {name: i for i, name in enumerate(feature_names)}
    gbdt_bundles = {str(b["name"]): b for b in artifact.get("gbdtTrees", [])}
    linear_model = artifact["linearModel"]
    ensemble_policy = artifact["ensemblePolicy"]
    meta_labeler = artifact["metaLabeler"]
    regime_model = meta_labeler["regimeModel"]
    classifier = meta_labeler["classifier"]

    outputs: list[dict[str, Any]] = []
    for row_idx, raw_row in enumerate(feature_rows):
        vec = _extract_row_vector(raw_row, feature_names)
        comp_raw: dict[str, float] = {}
        for name, bundle in gbdt_bundles.items():
            comp_raw[name] = _eval_gbdt_bundle(bundle, vec)
        comp_raw["ridge"] = _eval_linear(linear_model, feature_names, vec)
        if symbolic_composite is not None and row_idx < len(symbolic_composite):
            sv = symbolic_composite[row_idx]
            if sv is not None and math.isfinite(float(sv)):
                comp_raw["symbolic"] = float(sv)

        combined = 0.0
        w_sum = 0.0
        for comp in ensemble_policy.get("components", []):
            cname = str(comp["name"])
            w = float(comp["weight"])
            if w == 0.0 or cname not in comp_raw:
                continue
            mu = float(comp.get("mean", 0.0))
            sd = float(comp.get("std", 1.0))
            if sd <= 1e-12:
                sd = 1.0
            combined += w * ((comp_raw[cname] - mu) / sd)
            w_sum += abs(w)
        if w_sum > 0.0:
            combined /= w_sum

        regime_probs = _eval_gmm_diag_proba(regime_model, name_to_idx, vec)
        meta_prob = _eval_logistic_proba(classifier, [combined, *regime_probs])

        outputs.append(
            {
                "components": comp_raw,
                "alphaScore": combined,
                "regimeProbs": regime_probs,
                "metaWinProb": meta_prob,
            }
        )

    return outputs
