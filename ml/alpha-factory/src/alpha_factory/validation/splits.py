"""Expanding Purged WFO · CPCV · 봉인 Holdout 시계열 분할기."""

from __future__ import annotations

from dataclasses import dataclass
from itertools import combinations
from typing import TypeVar

TDate = TypeVar("TDate")


@dataclass(frozen=True)
class SplitFold:
    """단일 학습/검증 분할 폴드(퍼지·엠바고 감사 기록 포함)."""

    fold_id: int
    train_dates: list[object]
    test_dates: list[object]
    purged_dates: list[object]
    embargo_dates: list[object]
    test_group_ids: tuple[int, ...] = ()


def _validate_purge_embargo(
    *,
    purge_days: int,
    embargo_days: int,
    horizon_days: int | None,
    allow_relaxed_for_test: bool,
) -> None:
    """`purge >= horizon + 2` 및 `embargo >= 5` 하한을 검증한다(m2)."""
    if purge_days < 0 or embargo_days < 0:
        raise ValueError("purge_days/embargo_days는 0 이상이어야 합니다.")
    if allow_relaxed_for_test:
        return
    if horizon_days is not None and purge_days < horizon_days + 2:
        raise ValueError(
            f"purge_days({purge_days})는 horizon_days + 2({horizon_days + 2}) 이상이어야 합니다."
        )
    if embargo_days < 5:
        raise ValueError(f"embargo_days({embargo_days})는 5 이상이어야 합니다.")


def split_holdout_dates(
    sorted_dates: list[TDate],
    *,
    holdout_ratio: float = 0.20,
    min_holdout_days: int = 126,
    holdout_days: int | None = None,
    purge_days: int | None = None,
    horizon_days: int | None = None,
    allow_relaxed_for_test: bool = False,
) -> tuple[list[TDate], list[TDate]]:
    """전체 정렬 거래일을 개발(dev)과 봉인 Holdout(최후 구간)으로 물리 분리한다.

    `purge_days`는 Fail-Closed 필수 인자이며(기본 `None` → `ValueError`),
    `dev`와 `holdout` 사이에서 정확히 `purge_days`개 거래일을 제외하여
    `dev` 말미 라벨이 `holdout` 가격을 참조하는 경계 누수를 차단한다(M1/N1).
    `purge_days == 0`은 `allow_relaxed_for_test=True`일 때만 허용한다.

    Args:
        sorted_dates: 오름차순 고유 거래일 목록.
        holdout_ratio: 최후 Holdout 비율(기본 `0.20`).
        min_holdout_days: 충분한 길이가 있을 때 Holdout 최소 일수(기본 `126`거래일).
        holdout_days: 명시적 Holdout 일수 오버라이드(지정 시 비율 대신 사용).
        purge_days: `dev`와 `holdout` 사이에 제외할 거래일 수(필수, 권장 `horizon + 2`).
        horizon_days: 예측 지평(지정 시 `purge_days >= horizon_days + 2` 강제).
        allow_relaxed_for_test: 단위 테스트 전용 하한 완화 플래그(기본 `False`).
    """
    n = len(sorted_dates)
    if n < 2:
        raise ValueError(f"Holdout 분리를 위해 최소 2거래일이 필요합니다: {n}")
    if purge_days is None:
        raise ValueError(
            "purge_days는 필수입니다(dev↔holdout 경계 누수 차단을 위해 horizon_days + 2 이상을 명시하세요)."
        )
    if isinstance(purge_days, bool) or not isinstance(purge_days, int):
        raise ValueError(f"purge_days는 정수여야 합니다: {purge_days!r}")
    if purge_days < 0:
        raise ValueError(f"purge_days는 0 이상이어야 합니다: {purge_days}")
    if purge_days == 0 and not allow_relaxed_for_test:
        raise ValueError(
            "purge_days=0은 단위 테스트 전용(allow_relaxed_for_test=True)에서만 허용됩니다."
        )
    if horizon_days is not None and not allow_relaxed_for_test and purge_days < horizon_days + 2:
        raise ValueError(
            f"dev↔holdout 경계 purge_days({purge_days})는 "
            f"horizon_days + 2({horizon_days + 2}) 이상이어야 합니다."
        )

    if holdout_days is not None:
        h = int(holdout_days)
    else:
        if not (0.0 < holdout_ratio < 0.8):
            raise ValueError(f"holdout_ratio는 (0, 0.8) 범위여야 합니다: {holdout_ratio}")
        h = int(round(n * holdout_ratio))
        if n >= min_holdout_days * 3:
            h = max(h, min_holdout_days)

    h = max(1, min(n - 1, h))
    dev_end = n - h - purge_days
    if dev_end < 1:
        raise ValueError(
            f"purge_days({purge_days})와 holdout({h}) 적용 후 dev 거래일이 남지 않습니다(전체={n})."
        )
    return list(sorted_dates[:dev_end]), list(sorted_dates[n - h :])


def generate_purged_wfo_splits(
    sorted_dates: list[TDate],
    *,
    min_train_days: int = 504,
    test_days: int = 60,
    step_days: int = 60,
    purge_days: int = 12,
    embargo_days: int = 5,
    horizon_days: int = 10,
    allow_relaxed_for_test: bool = False,
) -> list[SplitFold]:
    """Expanding Purged Walk-Forward 분할을 생성한다.

    불변식:
        - `step_days >= test_days` (OOS 테스트 구간 중복 차단)
        - `purge_days >= horizon_days + 2`, `embargo_days >= 5` (`allow_relaxed_for_test=False` 기본).
        - 각 폴드의 `train_dates`와 `test_dates` 사이에 최소 `purge_days`개의 거래일을 제거한다.
        - Expanding 구조상 학습이 테스트 뒤에 오지 않으므로 엠바고는 감사 기록용으로 남긴다.
    """
    if step_days < test_days:
        raise ValueError(
            f"OOS 중복 차단을 위해 step_days({step_days}) >= test_days({test_days})여야 합니다."
        )
    if min_train_days < 1 or test_days < 1:
        raise ValueError("min_train_days/test_days는 1 이상이어야 합니다.")
    _validate_purge_embargo(
        purge_days=purge_days,
        embargo_days=embargo_days,
        horizon_days=horizon_days,
        allow_relaxed_for_test=allow_relaxed_for_test,
    )

    n = len(sorted_dates)
    folds: list[SplitFold] = []
    t_start = min_train_days + purge_days
    fold_id = 0
    while t_start + test_days <= n:
        train_end = t_start - purge_days
        t_end = t_start + test_days
        emb_end = min(n, t_end + embargo_days)

        folds.append(
            SplitFold(
                fold_id=fold_id,
                train_dates=list(sorted_dates[:train_end]),
                test_dates=list(sorted_dates[t_start:t_end]),
                purged_dates=list(sorted_dates[train_end:t_start]),
                embargo_dates=list(sorted_dates[t_end:emb_end]),
            )
        )
        fold_id += 1
        t_start += step_days

    return folds


def _partition_indices(n: int, n_groups: int) -> list[tuple[int, int]]:
    base = n // n_groups
    rem = n % n_groups
    bounds: list[tuple[int, int]] = []
    cur = 0
    for g in range(n_groups):
        size = base + (1 if g < rem else 0)
        bounds.append((cur, cur + size))
        cur += size
    return bounds


def generate_cpcv_splits(
    sorted_dates: list[TDate],
    *,
    n_groups: int = 6,
    k_test: int = 2,
    purge_days: int = 12,
    embargo_days: int = 5,
    horizon_days: int = 10,
    allow_relaxed_for_test: bool = False,
) -> list[SplitFold]:
    """Combinatorial Purged Cross-Validation (`C(N, k)`) 분할을 생성한다.

    각 테스트 블록 `[b_start, b_end)`에 대해:
        - 직전 `purge_days` (`>= horizon_days + 2`) 거래일을 학습에서 제거(선행 타깃 라벨 누수 차단).
        - 직후 `embargo_days` (`>= 5`) 거래일을 학습에서 제거(자기상관 누수 차단).
    """
    if n_groups < 3 or not (1 <= k_test < n_groups):
        raise ValueError(f"유효하지 않은 CPCV 설정입니다: n_groups={n_groups}, k_test={k_test}")
    _validate_purge_embargo(
        purge_days=purge_days,
        embargo_days=embargo_days,
        horizon_days=horizon_days,
        allow_relaxed_for_test=allow_relaxed_for_test,
    )

    n = len(sorted_dates)
    if n < n_groups:
        raise ValueError(f"날짜 수({n})가 n_groups({n_groups})보다 작습니다.")

    bounds = _partition_indices(n, n_groups)
    folds: list[SplitFold] = []

    for fold_id, test_groups in enumerate(combinations(range(n_groups), k_test)):
        test_idx_set: set[int] = set()
        purge_idx_set: set[int] = set()
        embargo_idx_set: set[int] = set()

        for g in test_groups:
            b_start, b_end = bounds[g]
            test_idx_set.update(range(b_start, b_end))
            purge_idx_set.update(range(max(0, b_start - purge_days), b_start))
            embargo_idx_set.update(range(b_end, min(n, b_end + embargo_days)))

        # 테스트 블록 자체는 purge/embargo 집합에서 제외
        purge_idx_set -= test_idx_set
        embargo_idx_set -= test_idx_set
        excluded = test_idx_set | purge_idx_set | embargo_idx_set
        train_idx = [i for i in range(n) if i not in excluded]

        folds.append(
            SplitFold(
                fold_id=fold_id,
                train_dates=[sorted_dates[i] for i in train_idx],
                test_dates=[sorted_dates[i] for i in sorted(test_idx_set)],
                purged_dates=[sorted_dates[i] for i in sorted(purge_idx_set)],
                embargo_dates=[sorted_dates[i] for i in sorted(embargo_idx_set)],
                test_group_ids=tuple(test_groups),
            )
        )

    return folds


def build_cpcv_path_assignments(n_groups: int, k_test: int) -> list[dict[int, int]]:
    """`C(N, k)` 분할의 테스트 블록을 `φ = k * C(N, k) / N`개 완전 백테스트 경로로 매핑한다.

    반환값: 길이 `φ` 리스트. 각 원소는 `{group_id: split_fold_id}` 딕셔너리.
    """
    splits = list(combinations(range(n_groups), k_test))
    n_splits = len(splits)
    if (k_test * n_splits) % n_groups != 0:
        raise ValueError("CPCV 경로 수가 정수가 아닙니다.")
    n_paths = (k_test * n_splits) // n_groups

    # 각 그룹이 등장한 split_id 목록 (길이 = n_paths)
    group_occurrences: dict[int, list[int]] = {g: [] for g in range(n_groups)}
    for split_id, grp_tuple in enumerate(splits):
        for g in grp_tuple:
            group_occurrences[g].append(split_id)

    paths: list[dict[int, int]] = []
    for p in range(n_paths):
        paths.append({g: group_occurrences[g][p] for g in range(n_groups)})
    return paths
