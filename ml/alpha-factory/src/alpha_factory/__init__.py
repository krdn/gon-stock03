"""gon-stock03 오프라인 AI 알파 팩토리 (Phase 1A/1B: PIT 피처·타깃·이종 모델·검증·export)."""

from alpha_factory.export.artifact_v1 import (
    LookAheadViolationError,
    build_artifact_v1,
    generate_golden_vectors,
    reference_infer,
    verify_artifact_id,
)
from alpha_factory.features.pipeline import (
    FEATURE_SPEC_VERSION,
    build_features,
    get_feature_axes,
    get_feature_names,
)

__all__ = [
    "FEATURE_SPEC_VERSION",
    "LookAheadViolationError",
    "build_artifact_v1",
    "build_features",
    "generate_golden_vectors",
    "get_feature_axes",
    "get_feature_names",
    "reference_infer",
    "verify_artifact_id",
]
