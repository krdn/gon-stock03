"""`alpha-factory` CLI 진입점 — 학습·Purged WFO/CPCV 검증·아티팩트/골든 벡터 export."""

from __future__ import annotations

import argparse
from dataclasses import replace
import datetime as dt
import json
import math
from pathlib import Path
import re
import sys
import time
from typing import Any, cast

import numpy as np
import polars as pl

from alpha_factory.data import PitWarehouseData, PitWarehouseReader, TrackName
from alpha_factory.export.artifact_v1 import (
    build_artifact_v1,
    generate_golden_vectors,
    save_json,
    verify_artifact_id,
)
from alpha_factory.features._common import date_to_quarter_expr
from alpha_factory.features.pipeline import (
    FEATURE_SPEC_VERSION,
    NormalizeMode,
    build_features,
    get_feature_names,
)
from alpha_factory.labels.targets import build_targets
from alpha_factory.models.ensemble import EnsembleConfig, fit_ensemble
from alpha_factory.models.meta_sizer import (
    DEFAULT_DELISTING_HAIRCUT_BPS,
    DEFAULT_MIN_ENTRY_60D_MEDIAN_ADV_WON,
    ExecutionConvention,
    MetaLabelerConfig,
    MetaSizingMode,
    PortfolioPolicyConfig,
    RegimeGmmConfig,
    VALID_EXECUTION_CONVENTIONS,
    VALID_META_SIZING_MODES,
    fit_meta_sizer,
    simulate_portfolio,
)
from alpha_factory.models.symbolic_miner import (
    SymbolicMinerConfig,
    SymbolicMiningResult,
    mine_symbolic_alphas,
)
from alpha_factory.validation.metrics import (
    GATE_1C_PIT_ADV20_MIN_WON,
    SUSPENDED_TRACKS,
    compute_daily_rank_ic,
    compute_dsr_observed,
    compute_portfolio_metrics,
    compute_weekday_dispersion,
    evaluate_kill_criteria,
)
from alpha_factory.validation.splits import (
    build_cpcv_path_assignments,
    generate_cpcv_splits,
    generate_purged_wfo_splits,
    split_holdout_dates,
)


def _parse_float_tuple(raw: str | None, *, name: str, expected_len: int) -> tuple[float, ...] | None:
    if raw is None:
        return None
    parts = [p.strip() for p in str(raw).split(",") if p.strip() != ""]
    if len(parts) != expected_len:
        raise ValueError(f"{name}는 쉼표로 구분된 {expected_len}개 숫자여야 합니다: {raw!r}")
    vals = tuple(float(p) for p in parts)
    if any(not math.isfinite(v) for v in vals):
        raise ValueError(f"{name}에 비유한 숫자가 포함되어 있습니다: {raw!r}")
    return vals


def _compute_benchmark_returns(
    bars: pl.DataFrame,
    code: str,
    sim_dates: list[dt.date],
    *,
    execution_lag_days: int = 1,
    execution_convention: ExecutionConvention = "open_to_open_lag1",
) -> np.ndarray:
    """`sim_dates`에 정렬된 벤치마크(예: `069500`)의 `t+lag -> t+lag+1` 일간 수익률을 반환한다."""
    if not sim_dates:
        return np.empty(0, dtype=np.float64)
    if execution_convention not in VALID_EXECUTION_CONVENTIONS:
        raise ValueError(f"지원하지 않는 execution_convention입니다: {execution_convention!r}")
    price_col = "adj_o" if execution_convention == "open_to_open_lag1" else "adj_c"
    if price_col not in bars.columns:
        raise ValueError(f"벤치마크 수익률 계산에 {price_col!r} 컬럼이 필수입니다.")
    exec_p = pl.col(price_col).shift(-execution_lag_days) if execution_lag_days > 0 else pl.col(price_col)
    exit_p = pl.col(price_col).shift(-(execution_lag_days + 1))
    bm = (
        bars.filter(pl.col("code") == code)
        .select(["date", price_col])
        .sort("date")
        .with_columns(exec_p.alias("_exec_p"), exit_p.alias("_exit_p"))
        .with_columns(
            pl.when(
                pl.col("_exec_p").is_not_null()
                & (pl.col("_exec_p") > 0.0)
                & pl.col("_exit_p").is_not_null()
                & (pl.col("_exit_p") > 0.0)
            )
            .then(pl.col("_exit_p") / pl.col("_exec_p") - 1.0)
            .otherwise(0.0)
            .alias("_ret")
        )
        .select(["date", "_ret"])
    )
    ret_map = {d: float(r) for d, r in zip(bm["date"].to_list(), bm["_ret"].to_list(), strict=True)}
    return np.asarray([ret_map.get(d, 0.0) for d in sim_dates], dtype=np.float64)


_OOF_SCHEMA: dict[str, pl.DataType] = {
    "date": pl.Date,
    "code": pl.String,
    "_oof_score": pl.Float64,
}


def _empty_oof_frame() -> pl.DataFrame:
    return pl.DataFrame(
        {col: pl.Series(col, [], dtype=dtype) for col, dtype in _OOF_SCHEMA.items()}
    )


def _build_initial_oof_scores(
    panel: pl.DataFrame,
    train_dates: list[dt.date],
    feature_names: list[str],
    y_rank_col: str,
    *,
    ens_cfg: EnsembleConfig,
    purge_days: int,
    embargo_days: int,
    horizon_days: int,
    n_splits: int = 3,
    include_catboost: bool = True,
) -> pl.DataFrame:
    """초기 학습 구간 내부의 Expanding Purged 분할로 메타 라벨러용 OOF 앙상블 점수를 산출한다(m1).

    워밍업 선두 구간은 OOF 점수가 존재하지 않으므로 반환에서 제외(호출처에서 `NaN` 처리)하며,
    인-샘플 예측치는 절대 포함하지 않는다.
    """
    sorted_tr = sorted(train_dates)
    n_tr = len(sorted_tr)
    if n_tr < purge_days + 25 or n_splits < 1:
        return _empty_oof_frame()
    inner_min_train = max(20, int(n_tr * 0.45))
    rem = n_tr - inner_min_train - purge_days
    if rem < 10:
        return _empty_oof_frame()
    inner_test = max(10, rem // n_splits)
    inner_folds = generate_purged_wfo_splits(
        sorted_tr,
        min_train_days=inner_min_train,
        test_days=inner_test,
        step_days=inner_test,
        purge_days=purge_days,
        embargo_days=embargo_days,
        horizon_days=horizon_days,
    )
    if not inner_folds:
        return _empty_oof_frame()

    inner_cfg = replace(
        ens_cfg,
        lgb_n_estimators=min(ens_cfg.lgb_n_estimators, 120),
        cb_iterations=min(ens_cfg.cb_iterations, 120),
    )
    parts: list[pl.DataFrame] = []
    for ifold in inner_folds:
        itr_df = panel.filter(pl.col("date").is_in(list(set(ifold.train_dates))))
        ite_df = panel.filter(pl.col("date").is_in(list(set(ifold.test_dates))))
        if itr_df.height == 0 or ite_df.height == 0:
            continue
        ix_tr = itr_df.select(feature_names).to_numpy().astype(np.float64, copy=False)
        iy_tr = itr_df[y_rank_col].fill_null(float("nan")).to_numpy().astype(np.float64, copy=False)
        iens = fit_ensemble(
            ix_tr,
            iy_tr,
            feature_names,
            config=inner_cfg,
            enforce_bounds=True,
            include_catboost=include_catboost,
        )
        ix_te = ite_df.select(feature_names).to_numpy().astype(np.float64, copy=False)
        isc_te = iens.predict_components(ix_te)["combined"]
        parts.append(
            pl.DataFrame(
                {
                    "date": ite_df["date"],
                    "code": ite_df["code"],
                    "_oof_score": isc_te.astype(np.float64, copy=False),
                },
                schema=_OOF_SCHEMA,
            )
        )
    if not parts:
        return _empty_oof_frame()
    return pl.concat(parts, how="vertical").unique(subset=["date", "code"], keep="last")


def _export_wfo_oos_scores(
    out_path: Path,
    *,
    track: TrackName,
    horizon: int,
    dataset_digest: str,
    raw_dev_end: dt.date,
    holdout_start: dt.date,
    wfo_folds: list[Any],
    oos_df: pl.DataFrame,
) -> Path:
    """Purged WFO OOS 폴드 점수를 Node 24 Arena용 `ai-alpha-wfo-oos-scores/1` JSON으로 저장한다.

    Holdout 시작일 이상(`date >= holdout_start`) 행이 단 1건이라도 포함되면 즉시 `ValueError`로 중단한다.
    """
    folds_meta: list[dict[str, Any]] = []
    fold_id_by_date: dict[str, int] = {}
    for fold in wfo_folds:
        if not fold.test_dates:
            continue
        if fold.test_dates[-1] >= holdout_start:
            raise ValueError(
                f"HOLDOUT_SEALED: WFO 폴드 {fold.fold_id} 테스트 종료일({fold.test_dates[-1]})이 "
                f"Holdout 시작일({holdout_start})을 침범합니다."
            )
        folds_meta.append(
            {
                "foldId": int(fold.fold_id),
                "trainEndDate": fold.train_dates[-1].isoformat(),
                "testStartDate": fold.test_dates[0].isoformat(),
                "testEndDate": fold.test_dates[-1].isoformat(),
                "testDays": len(fold.test_dates),
            }
        )
        for d in fold.test_dates:
            fold_id_by_date[d.isoformat()] = int(fold.fold_id)

    scores_by_date: dict[str, dict[str, list[float]]] = {}
    for row in oos_df.select(
        ["date", "code", "score", "meta_prob", "regime_prob_0", "regime_prob_1", "regime_prob_2"]
    ).iter_rows():
        d_val: dt.date = row[0]
        if d_val >= holdout_start:
            raise ValueError(
                f"HOLDOUT_SEALED: OOS 점수 날짜({d_val})가 Holdout 시작일({holdout_start}) 이상입니다."
            )
        day_map = scores_by_date.setdefault(d_val.isoformat(), {})
        day_map[str(row[1])] = [
            round(float(row[2]), 8),
            round(float(row[3]), 6),
            round(float(row[4]), 6),
            round(float(row[5]), 6),
            round(float(row[6]), 6),
        ]

    sorted_days = sorted(scores_by_date.keys())
    payload: dict[str, Any] = {
        "schemaVersion": "ai-alpha-wfo-oos-scores/1",
        "track": track,
        "horizonDays": int(horizon),
        "datasetDigest": dataset_digest,
        "rawDevEndDate": raw_dev_end.isoformat(),
        "holdoutSealed": True,
        "holdoutStartDate": holdout_start.isoformat(),
        "oosStartDate": sorted_days[0] if sorted_days else "",
        "oosEndDate": sorted_days[-1] if sorted_days else "",
        "tupleFormat": ["alphaScore", "metaWinProb", "regimeProb0", "regimeProb1", "regimeProb2"],
        "folds": folds_meta,
        "foldIdByDate": fold_id_by_date,
        "scoresByDate": scores_by_date,
    }
    return save_json(out_path.expanduser(), payload)


def _lookup_oof_scores(target_df: pl.DataFrame, oof_pool: pl.DataFrame) -> np.ndarray:
    """`target_df`의 `(date, code)` 행 순서를 보존해 누적 OOF 점수를 매핑한다(미매칭은 `NaN`)."""
    if target_df.height == 0:
        return np.empty(0, dtype=np.float64)
    if oof_pool.height == 0:
        return np.full(target_df.height, np.nan, dtype=np.float64)
    dedup = oof_pool.unique(subset=["date", "code"], keep="last")
    matched = (
        target_df.select(["date", "code"])
        .with_row_index("_row_idx")
        .join(dedup, on=["date", "code"], how="left")
        .sort("_row_idx")
    )
    return matched["_oof_score"].fill_null(float("nan")).to_numpy().astype(np.float64, copy=False)


def run_train(args: argparse.Namespace) -> dict[str, Any]:
    """단일 트랙의 전체 학습·Purged WFO/CPCV 검증·아티팩트 export를 실행한다."""
    track: TrackName = args.track
    if bool(args.evaluate_holdout) and track in SUSPENDED_TRACKS:
        raise ValueError(
            f"TRACK_SUSPENDED: 트랙 {track!r}은 소유자 확정(item:783)에 따라 공식 보류되어 Holdout 평가가 차단됩니다."
        )
    horizon: int = int(args.horizon)
    seed: int = int(args.seed)
    n_jobs: int = int(args.n_jobs)
    print(f"[alpha-factory] 시작: track={track} horizon={horizon}d seed={seed} n_jobs={n_jobs}")
    with PitWarehouseReader(args.db_path) as reader:
        dataset = reader.load_all()
        dataset_digest = reader.compute_dataset_digest()
        db_path_str = str(reader.path)
    print(f"[alpha-factory] DB 적재 완료: {db_path_str} digest={dataset_digest[:16]}...")
    return run_train_from_dataset(dataset, dataset_digest=dataset_digest, args=args)


def run_train_from_dataset(
    dataset: PitWarehouseData,
    *,
    dataset_digest: str,
    args: argparse.Namespace,
) -> dict[str, Any]:
    """메모리상 `PitWarehouseData`로 학습·검증·아티팩트 export를 실행한다.

    `dev↔holdout` 경계에 `purge_days = horizon + 2` 갭을 강제하고,
    `dev` 피처·타깃·시뮬레이션은 `holdout_dates[0]` 직전 거래일(`raw_dev_end`)로
    물리 절단하여 Holdout 가격에 대한 직·간접 누수를 원천 차단한다(M1).
    """
    t0 = time.perf_counter()
    track: TrackName = args.track
    if bool(args.evaluate_holdout) and track in SUSPENDED_TRACKS:
        raise ValueError(
            f"TRACK_SUSPENDED: 트랙 {track!r}은 소유자 확정(item:783)에 따라 공식 보류되어 Holdout 평가가 차단됩니다."
        )
    horizon: int = int(args.horizon)
    seed: int = int(args.seed)
    n_jobs: int = int(args.n_jobs)
    execution_lag: int = int(getattr(args, "execution_lag_days", 1))
    if execution_lag < 1:
        raise ValueError(f"CLI 학습·검증은 execution_lag_days >= 1이 필수입니다: {execution_lag}")
    execution_convention: ExecutionConvention = getattr(
        args, "execution_convention", "open_to_open_lag1"
    )
    if execution_convention not in VALID_EXECUTION_CONVENTIONS:
        raise ValueError(f"지원하지 않는 execution_convention입니다: {execution_convention!r}")
    delisting_haircut_bps: float = float(
        getattr(args, "delisting_haircut_bps", DEFAULT_DELISTING_HAIRCUT_BPS)
    )
    skip_symbolic: bool = bool(getattr(args, "skip_symbolic", False))
    raw_buffer_bps = getattr(args, "no_trade_buffer_bps", None)
    buffer_bps_override: float | None = None
    if raw_buffer_bps is not None:
        buffer_bps_override = float(raw_buffer_bps)
        if not math.isfinite(buffer_bps_override) or buffer_bps_override < 0.0:
            raise ValueError(
                f"no_trade_buffer_bps는 0 이상의 유한수여야 합니다: {raw_buffer_bps!r}"
            )
    raw_tuning_trials = getattr(args, "tuning_trials", 0)
    if isinstance(raw_tuning_trials, bool) or int(raw_tuning_trials) < 0:
        raise ValueError(f"tuning_trials는 0 이상의 정수여야 합니다: {raw_tuning_trials!r}")
    tuning_trials: int = int(raw_tuning_trials)
    wfo_scores_out_arg = getattr(args, "wfo_scores_out", None)
    raw_min_adv60 = getattr(args, "min_entry_60d_adv_won", None)
    min_adv60_override: float | None = None
    if raw_min_adv60 is not None:
        min_adv60_override = float(raw_min_adv60)
        if not math.isfinite(min_adv60_override) or min_adv60_override < 0.0:
            raise ValueError(
                f"min_entry_60d_adv_won은 0 이상의 유한수여야 합니다: {raw_min_adv60!r}"
            )
    meta_sizing_mode: MetaSizingMode = getattr(args, "meta_sizing_mode", "legacy_kelly")
    if meta_sizing_mode not in VALID_META_SIZING_MODES:
        raise ValueError(f"지원하지 않는 meta_sizing_mode입니다: {meta_sizing_mode!r}")
    raw_meta_thr = getattr(args, "meta_threshold_prob", None)
    meta_thr_override: float | None = None
    if raw_meta_thr is not None:
        meta_thr_override = float(raw_meta_thr)
        if not math.isfinite(meta_thr_override) or not (0.0 < meta_thr_override < 1.0):
            raise ValueError(f"meta_threshold_prob는 (0, 1) 범위여야 합니다: {raw_meta_thr!r}")
    raw_meta_vol = getattr(args, "meta_target_annual_vol", None)
    meta_vol_override: float | None = None
    if raw_meta_vol is not None:
        meta_vol_override = float(raw_meta_vol)
        if not math.isfinite(meta_vol_override) or meta_vol_override <= 0.0:
            raise ValueError(f"meta_target_annual_vol은 양의 유한수여야 합니다: {raw_meta_vol!r}")
    meta_regime_weights = _parse_float_tuple(
        getattr(args, "meta_regime_weights", None), name="meta_regime_weights", expected_len=3
    )
    if meta_regime_weights is not None and any(w < 0.0 or w > 1.5 for w in meta_regime_weights):
        raise ValueError(f"meta_regime_weights 각 항목은 [0.0, 1.5] 범위여야 합니다: {meta_regime_weights!r}")
    drop_all_null_features: bool = bool(getattr(args, "drop_all_null_features", False))
    strong_reg: bool = bool(getattr(args, "strong_reg", False))
    ens_weights_tuple = _parse_float_tuple(
        getattr(args, "ensemble_weights", None), name="ensemble_weights", expected_len=3
    )
    if ens_weights_tuple is not None:
        if any(w < 0.0 for w in ens_weights_tuple) or sum(ens_weights_tuple) <= 0.0:
            raise ValueError(f"ensemble_weights는 0 이상이며 합이 양수여야 합니다: {ens_weights_tuple!r}")
    purge_days = horizon + 2
    embargo_days = 5
    target_entry_mode = "open_t1"

    y_rank_col = f"y_rank_{horizon}d"
    y_meta_col = f"y_meta_{horizon}d"
    feature_names = get_feature_names()

    # 트랙 멤버십이 존재하는 고유 거래일 캘린더만 먼저 추출 (Holdout 가격 미참조)
    track_mem = (
        dataset.membership.filter(pl.col("track") == track)
        .select(["as_of_quarter", "code"])
        .unique()
    )
    all_dates: list[dt.date] = (
        dataset.bars.select(["code", "date"])
        .with_columns(date_to_quarter_expr("date").alias("as_of_quarter"))
        .join(track_mem, on=["as_of_quarter", "code"], how="inner")
        .select("date")
        .unique()
        .sort("date")["date"]
        .to_list()
    )
    if len(all_dates) < 100:
        raise RuntimeError(f"유효 거래일이 부족합니다: {len(all_dates)}")

    dev_dates, holdout_dates = split_holdout_dates(
        all_dates,
        holdout_ratio=float(args.holdout_ratio),
        min_holdout_days=int(getattr(args, "min_holdout_days", 126)),
        purge_days=purge_days,
        horizon_days=horizon,
    )
    holdout_start_idx = all_dates.index(holdout_dates[0])
    raw_dev_end = all_dates[holdout_start_idx - 1]
    purged_boundary_dates = all_dates[len(dev_dates) : holdout_start_idx]
    last_label_idx = min(len(dev_dates) - 1 + horizon + 1, holdout_start_idx - 1)
    last_label_realization_date = all_dates[last_label_idx].isoformat()
    # trainedThroughDate = holdout_dates[0] 직전 거래일 (실제 학습 라벨 실현 최종일 포함,
    # reference_infer는 <= trainedThroughDate를 거부하고 holdout_dates[0]부터만 허용)
    trained_through = raw_dev_end.isoformat()
    dev_date_set = set(dev_dates)

    # dev 피처·타깃·일봉을 raw_dev_end(holdout 직전일)로 물리 절단 (결측 봉 포함 완전 격리)
    dev_bars = dataset.bars.filter(pl.col("date") <= raw_dev_end)
    features_df = build_features(dataset, track=track, normalize="rank", as_of_date=raw_dev_end)
    targets_df = build_targets(
        dev_bars,
        dataset.membership,
        track=track,
        horizons=(horizon,),
        entry_mode=target_entry_mode,
    )
    panel = features_df.join(
        targets_df.select(["date", "code", y_rank_col, y_meta_col]),
        on=["date", "code"],
        how="left",
    ).sort(["date", "code"])
    if drop_all_null_features:
        # dev_dates 내부에서만 100% 결측인 비활성 컬럼 제거 (Holdout 가격·결측 패턴 미참조)
        dev_probe = panel.filter(pl.col("date").is_in(list(dev_date_set)))
        feature_names = [c for c in feature_names if dev_probe[c].is_not_null().sum() > 0]
        if not feature_names:
            raise RuntimeError("drop_all_null_features 적용 후 남은 활성 피처가 없습니다.")
    print(
        f"[alpha-factory] 분할: 전체={len(all_dates)}일, dev학습={len(dev_dates)}일 "
        f"({dev_dates[0]}~{dev_dates[-1]}), 경계purge={len(purged_boundary_dates)}일, "
        f"trainedThrough={trained_through}, holdout={len(holdout_dates)}일 "
        f"({holdout_dates[0]}~{holdout_dates[-1]}, 봉인={not args.evaluate_holdout}), "
        f"lag={execution_lag}d, conv={execution_convention}, entry={target_entry_mode}"
    )

    # 1. 심볼릭 알파 탐색 (첫 WFO 테스트 이전 dev 내부 검증 구간 `dev_val_oos`에서만 평가 → WFO/Holdout 누수 0)
    if skip_symbolic:
        sym_eval_dates: list[dt.date] = []
        sym_result = SymbolicMiningResult([], 0, 0, 0, 0, 0.0, 0.0)
        print("[alpha-factory] 심볼릭 알파(dev_val_oos): 생략 (--skip-symbolic, n_trials=0)")
    else:
        sym_cutoff_idx = min(int(args.min_train_days), len(dev_dates) - 1)
        sym_warmup_dates = set(dev_dates[:sym_cutoff_idx])
        sym_eval_start = min(120, max(0, sym_cutoff_idx // 3))
        sym_eval_dates = dev_dates[sym_eval_start:sym_cutoff_idx]
        sym_panel = panel.filter(pl.col("date").is_in(list(sym_warmup_dates)))
        sym_cfg = SymbolicMinerConfig(
            seed=seed,
            generations=int(args.gp_generations),
            population_size=int(args.gp_population),
            min_daily_obs=5 if track == "krx_etf_e" else 10,
        )
        sym_result = mine_symbolic_alphas(
            sym_panel,
            feature_names,
            y_rank_col,
            eval_dates=sym_eval_dates,
            config=sym_cfg,
        )
        print(
            f"[alpha-factory] 심볼릭 알파(dev_val_oos): trials={sym_result.n_trials}, "
            f"IC통과={sym_result.passed_ic_count}, 상관탈락={sym_result.rejected_corr_count}, "
            f"최종선발={len(sym_result.selected)} "
            f"(최고 dev_val IC={sym_result.best_oos_rank_ic:.4f}, ICIR={sym_result.best_oos_icir:.4f})"
        )

    # 2. Expanding Purged WFO
    wfo_folds = generate_purged_wfo_splits(
        dev_dates,
        min_train_days=int(args.min_train_days),
        test_days=int(args.test_days),
        step_days=int(args.test_days),
        purge_days=purge_days,
        embargo_days=embargo_days,
        horizon_days=horizon,
    )
    if not wfo_folds:
        raise RuntimeError(
            f"WFO 폴드가 생성되지 않았습니다(dev={len(dev_dates)}, min_train={args.min_train_days}, test={args.test_days})."
        )
    print(f"[alpha-factory] Purged WFO 폴드 수: {len(wfo_folds)} (purge={purge_days}, embargo={embargo_days})")

    ens_kwargs: dict[str, Any] = {
        "seed": seed,
        "n_jobs": n_jobs,
        "lgb_min_child_samples": 100 if track == "krx_etf_e" else 150,
    }
    if strong_reg:
        ens_kwargs.update(
            lgb_max_depth=3,
            lgb_num_leaves=8,
            lgb_min_child_samples=150 if track == "krx_etf_e" else 250,
            lgb_reg_lambda=40.0,
            cb_depth=3,
            cb_l2_leaf_reg=40.0,
            linear_alpha=300.0,
        )
    if ens_weights_tuple is not None:
        w_sum = sum(ens_weights_tuple)
        ens_kwargs["weights"] = {
            "lightgbm": ens_weights_tuple[0] / w_sum,
            "catboost": ens_weights_tuple[1] / w_sum,
            "ridge": ens_weights_tuple[2] / w_sum,
        }
    ens_cfg = EnsembleConfig(**ens_kwargs)
    gmm_cfg = RegimeGmmConfig(
        seed=seed,
        regime_weights=meta_regime_weights if meta_regime_weights is not None else RegimeGmmConfig.regime_weights,
    )
    meta_cfg = MetaLabelerConfig(
        seed=seed,
        threshold_prob=meta_thr_override if meta_thr_override is not None else MetaLabelerConfig.threshold_prob,
        target_annual_vol=meta_vol_override if meta_vol_override is not None else MetaLabelerConfig.target_annual_vol,
        sizing_mode=meta_sizing_mode,
    )
    sim_meta_kwargs: dict[str, Any] = {
        "regime_weights": gmm_cfg.regime_weights,
        "threshold_prob": meta_cfg.threshold_prob,
        "target_annual_vol": meta_cfg.target_annual_vol,
        "max_dd_throttle": meta_cfg.drawdown_throttle_max_dd,
        "sizing_mode": meta_cfg.sizing_mode,
    }
    base_policy = PortfolioPolicyConfig.for_track(track)
    policy = replace(
        base_policy,
        no_trade_buffer_bps=(
            base_policy.no_trade_buffer_bps
            if buffer_bps_override is None
            else buffer_bps_override
        ),
        execution_lag_days=execution_lag,
        execution_convention=execution_convention,
        delisting_haircut_bps=delisting_haircut_bps,
        min_entry_60d_median_adv_won=(
            base_policy.min_entry_60d_median_adv_won
            if min_adv60_override is None
            else min_adv60_override
        ),
    )

    # m1: 메타 라벨러는 인-샘플 앙상블 점수가 아닌 내부 Expanding Purged OOF + 직전 WFO OOS 점수로만 학습
    oof_pool = _build_initial_oof_scores(
        panel,
        list(wfo_folds[0].train_dates),
        feature_names,
        y_rank_col,
        ens_cfg=ens_cfg,
        purge_days=purge_days,
        embargo_days=embargo_days,
        horizon_days=horizon,
    )

    oos_parts: list[pl.DataFrame] = []
    fold_reports: list[dict[str, Any]] = []
    fold_oof_counts: list[dict[str, int]] = []

    for fold in wfo_folds:
        tr_set = set(fold.train_dates)
        te_set = set(fold.test_dates)
        tr_df = panel.filter(pl.col("date").is_in(list(tr_set)))
        te_df = panel.filter(pl.col("date").is_in(list(te_set)))

        x_tr = tr_df.select(feature_names).to_numpy().astype(np.float64, copy=False)
        y_tr = tr_df[y_rank_col].fill_null(float("nan")).to_numpy().astype(np.float64, copy=False)
        ym_tr = tr_df[y_meta_col].fill_null(float("nan")).to_numpy().astype(np.float64, copy=False)

        ens = fit_ensemble(x_tr, y_tr, feature_names, config=ens_cfg, enforce_bounds=True)
        fold_oof_pool = oof_pool.filter(pl.col("date").is_in(list(tr_set)))
        tr_oof_scores = _lookup_oof_scores(tr_df, fold_oof_pool)
        meta_oof_samples = int(np.sum(np.isfinite(tr_oof_scores) & np.isfinite(ym_tr)))
        ms = fit_meta_sizer(tr_df, tr_oof_scores, ym_tr, gmm_config=gmm_cfg, meta_config=meta_cfg)

        x_te = te_df.select(feature_names).to_numpy().astype(np.float64, copy=False)
        te_comp = ens.predict_components(x_te)
        te_reg_x = (
            te_df.select(ms.regime_features).to_numpy().astype(np.float64, copy=False)
            if ms.regime_features
            else np.zeros((te_df.height, 0), dtype=np.float64)
        )
        te_reg = ms.predict_regime_proba(te_reg_x)
        te_meta = ms.predict_meta_proba(te_comp["combined"], te_reg)

        part = pl.DataFrame(
            {
                "date": te_df["date"],
                "code": te_df["code"],
                "fold_id": [fold.fold_id] * te_df.height,
                "score": te_comp["combined"],
                "score_lgb": te_comp["lightgbm"],
                "score_cb": te_comp["catboost"],
                "score_ridge": te_comp["ridge"],
                "meta_prob": te_meta,
                "regime_prob_0": te_reg[:, 0],
                "regime_prob_1": te_reg[:, 1],
                "regime_prob_2": te_reg[:, 2],
                y_rank_col: te_df[y_rank_col],
            }
        )
        oos_parts.append(part)
        oof_pool = pl.concat(
            [
                oof_pool,
                part.select(
                    ["date", "code", pl.col("score").cast(pl.Float64).alias("_oof_score")]
                ),
            ],
            how="vertical",
        )

        fold_ic = compute_daily_rank_ic(part, score_col="score", target_col=y_rank_col)
        fold_sim = simulate_portfolio(part, dev_bars, policy, cost_multiplier=1.0, **sim_meta_kwargs)
        fold_pm = compute_portfolio_metrics(fold_sim.net_returns, turnover=fold_sim.turnover)
        fold_delisted_codes = sorted(set(fold_sim.delisted_codes))
        fold_oof_counts.append(
            {
                "fold_id": int(fold.fold_id),
                "meta_oof_samples": meta_oof_samples,
                "train_samples": int(tr_df.height),
                "test_samples": int(te_df.height),
            }
        )
        print(
            f"[alpha-factory] WFO fold={fold.fold_id} "
            f"train={tr_df.height} meta_oof={meta_oof_samples} test={te_df.height} "
            f"delisted={fold_sim.delisted_liquidations}"
        )
        fold_reports.append(
            {
                "foldId": fold.fold_id,
                "testStart": str(fold.test_dates[0]),
                "testEnd": str(fold.test_dates[-1]),
                "trainTotalSamples": int(tr_df.height),
                "oofTrainSamples": meta_oof_samples,
                "testSamples": int(te_df.height),
                "meanIc": fold_ic.mean_ic,
                "icirDaily": fold_ic.icir_daily,
                "totalReturn": fold_pm["totalReturn"],
                "sharpe": fold_pm["sharpe"],
                "delistedLiquidations": int(fold_sim.delisted_liquidations),
                "delistedCodes": fold_delisted_codes,
            }
        )

    oos_df = pl.concat(oos_parts, how="vertical").sort(["date", "code"])
    oos_ic = compute_daily_rank_ic(oos_df, score_col="score", target_col=y_rank_col)
    oos_pos_fold_ratio = float(
        np.mean([1.0 if fr["totalReturn"] > 0.0 else 0.0 for fr in fold_reports])
    )

    # 3. 포트폴리오 시뮬레이션 (1x 기본, 2x 스트레스, 069500 B&H, 20일 모멘텀 베이스라인 — 모두 dev_bars·동일 lag)
    sim_1x = simulate_portfolio(oos_df, dev_bars, policy, cost_multiplier=1.0, **sim_meta_kwargs)
    sim_2x = simulate_portfolio(oos_df, dev_bars, policy, cost_multiplier=2.0, **sim_meta_kwargs)
    bm_rets = _compute_benchmark_returns(
        dev_bars,
        "069500",
        sim_1x.dates,
        execution_lag_days=execution_lag,
        execution_convention=execution_convention,
    )

    pm_1x = compute_portfolio_metrics(
        sim_1x.net_returns, turnover=sim_1x.turnover, benchmark_returns=bm_rets
    )
    pm_2x = compute_portfolio_metrics(
        sim_2x.net_returns, turnover=sim_2x.turnover, benchmark_returns=bm_rets
    )
    pm_bm = compute_portfolio_metrics(bm_rets)

    # 단순 20일 모멘텀 베이스라인 (동일 OOS 구간·동일 트랙: 무필터 참고치 + 생존편향 보정 PIT ADV20>=50억 정식 기준)
    oos_date_list = oos_df.select("date").unique()["date"].to_list()
    mom_sig = (
        panel.filter(pl.col("date").is_in(oos_date_list))
        .select(["date", "code", pl.col("pv_ret_20d").alias("score")])
        .sort(["date", "code"])
    )
    sim_mom = simulate_portfolio(
        mom_sig, dev_bars, policy, cost_multiplier=1.0, use_dynamic_exposure=False
    )
    pm_mom = compute_portfolio_metrics(sim_mom.net_returns, turnover=sim_mom.turnover)

    pm_mom_adv50: dict[str, float] | None = None
    if track == "krx_stock_s" and "raw_c" in dev_bars.columns and "raw_v" in dev_bars.columns:
        adv20_df = (
            dev_bars.select(["code", "date", "raw_c", "raw_v", "adj_c", "adj_v"])
            .sort(["code", "date"])
            .with_columns(
                pl.when(
                    pl.col("raw_c").is_not_null()
                    & pl.col("raw_v").is_not_null()
                    & (pl.col("raw_c") > 0.0)
                    & (pl.col("raw_v") > 0.0)
                )
                .then(pl.col("raw_c").cast(pl.Float64) * pl.col("raw_v").cast(pl.Float64))
                .otherwise(pl.col("adj_c").cast(pl.Float64) * pl.col("adj_v").cast(pl.Float64))
                .fill_null(0.0)
                .alias("_tv")
            )
            .with_columns(
                pl.col("_tv").rolling_median(window_size=20, min_samples=1).over("code").alias("_adv20")
            )
            .select(["code", "date", "_adv20"])
        )
        mom_sig_adv50 = (
            mom_sig.join(adv20_df, on=["code", "date"], how="left")
            .filter(pl.col("_adv20") >= GATE_1C_PIT_ADV20_MIN_WON)
            .select(["date", "code", "score"])
            .sort(["date", "code"])
        )
        if mom_sig_adv50.height > 0:
            sim_mom_adv50 = simulate_portfolio(
                mom_sig_adv50, dev_bars, policy, cost_multiplier=1.0, use_dynamic_exposure=False
            )
            pm_mom_adv50 = compute_portfolio_metrics(sim_mom_adv50.net_returns, turnover=sim_mom_adv50.turnover)

    # 5요일 위상 편차
    wd_disp = compute_weekday_dispersion(oos_df, dev_bars, policy, cost_multiplier=1.0, **sim_meta_kwargs)

    # 4. CPCV (C(N, k))
    cpcv_n = int(args.cpcv_groups)
    cpcv_k = int(args.cpcv_k)
    cpcv_folds = generate_cpcv_splits(
        dev_dates,
        n_groups=cpcv_n,
        k_test=cpcv_k,
        purge_days=purge_days,
        embargo_days=embargo_days,
        horizon_days=horizon,
    )
    cpcv_cfg = replace(
        ens_cfg,
        lgb_n_estimators=120,
        cb_iterations=120,
    )
    # 블록 경계
    base_len = len(dev_dates) // cpcv_n
    rem_len = len(dev_dates) % cpcv_n
    group_date_sets: list[set[dt.date]] = []
    cur = 0
    for g in range(cpcv_n):
        sz = base_len + (1 if g < rem_len else 0)
        group_date_sets.append(set(dev_dates[cur : cur + sz]))
        cur += sz

    block_ic_by_split: dict[tuple[int, int], float] = {}
    block_ret_by_split: dict[tuple[int, int], list[float]] = {}
    split_pos_flags: list[float] = []
    cpcv_fold_oof_counts: list[dict[str, int]] = []

    print(f"[alpha-factory] CPCV 실행: C({cpcv_n},{cpcv_k}) = {len(cpcv_folds)} splits")
    for fold in cpcv_folds:
        tr_set = set(fold.train_dates)
        te_set = set(fold.test_dates)
        tr_df = panel.filter(pl.col("date").is_in(list(tr_set)))
        te_df = panel.filter(pl.col("date").is_in(list(te_set)))
        cpcv_fold_oof_counts.append(
            {
                "fold_id": int(fold.fold_id),
                "train_samples": int(tr_df.height),
                "test_samples": int(te_df.height),
            }
        )
        print(
            f"[alpha-factory] CPCV fold={fold.fold_id} "
            f"train={tr_df.height} test={te_df.height}"
        )
        x_tr = tr_df.select(feature_names).to_numpy().astype(np.float64, copy=False)
        y_tr = tr_df[y_rank_col].fill_null(float("nan")).to_numpy().astype(np.float64, copy=False)
        ens_c = fit_ensemble(
            x_tr,
            y_tr,
            feature_names,
            config=cpcv_cfg,
            enforce_bounds=True,
            include_catboost=not args.skip_cpcv_catboost,
        )
        x_te = te_df.select(feature_names).to_numpy().astype(np.float64, copy=False)
        sc_te = ens_c.predict_components(x_te)["combined"]
        te_sig = pl.DataFrame(
            {
                "date": te_df["date"],
                "code": te_df["code"],
                "score": sc_te,
                y_rank_col: te_df[y_rank_col],
            }
        )
        sp_sim = simulate_portfolio(
            te_sig, dev_bars, policy, cost_multiplier=1.0, use_dynamic_exposure=False
        )
        split_pos_flags.append(1.0 if float(np.sum(sp_sim.net_returns)) > 0.0 else 0.0)
        for g in fold.test_group_ids:
            g_dates = group_date_sets[g]
            g_sig = te_sig.filter(pl.col("date").is_in(list(g_dates)))
            g_ic = compute_daily_rank_ic(g_sig, score_col="score", target_col=y_rank_col)
            block_ic_by_split[(fold.fold_id, g)] = g_ic.mean_ic
            g_sim = simulate_portfolio(
                g_sig, dev_bars, policy, cost_multiplier=1.0, use_dynamic_exposure=False
            )
            block_ret_by_split[(fold.fold_id, g)] = g_sim.net_returns.tolist()

    path_assignments = build_cpcv_path_assignments(cpcv_n, cpcv_k)
    path_sharpes: list[float] = []
    for p_map in path_assignments:
        rets: list[float] = []
        for g in range(cpcv_n):
            rets.extend(block_ret_by_split.get((p_map[g], g), []))
        pm_p = compute_portfolio_metrics(np.asarray(rets, dtype=np.float64))
        path_sharpes.append(pm_p["sharpe"])
    cpcv_pos_path_ratio = float(np.mean([1.0 if s > 0.0 else 0.0 for s in path_sharpes])) if path_sharpes else 0.0
    cpcv_pos_split_ratio = float(np.mean(split_pos_flags)) if split_pos_flags else 0.0

    # 5. 전체 시행 수 합산 & 관측 전용 DSR (`--skip-symbolic` 시 순수 3-모델 앙상블 n_trials=5)
    n_trials_breakdown = {
        "symbolicMinerDevVal": int(sym_result.n_trials),
        "baseModels": 3,  # LightGBM, CatBoost, Ridge
        "ensemble": 1,
        "metaSizer": 1,
        "tuningTrials": tuning_trials,
    }
    n_trials_total = sum(n_trials_breakdown.values())
    dsr_info = compute_dsr_observed(sim_1x.net_returns, n_trials=n_trials_total)

    # 6. 5대 Kill Criteria 판정 (정직 판정)
    kill = evaluate_kill_criteria(
        mean_rank_ic=oos_ic.mean_ic,
        icir_daily=oos_ic.icir_daily,
        cpcv_positive_path_ratio=cpcv_pos_path_ratio,
        stress_2x_excess_return=pm_2x["excessTotalReturn"],
        oos_positive_fold_ratio=oos_pos_fold_ratio,
        strategy_sharpe=pm_1x["sharpe"],
        strategy_calmar=pm_1x["calmar"],
        bh_069500_sharpe=pm_bm["sharpe"],
        bh_069500_calmar=pm_bm["calmar"],
        momentum_sharpe=pm_mom["sharpe"],
        momentum_calmar=pm_mom["calmar"],
        weekday_dispersion_reduction_pct=float(wd_disp["reductionPct"]),
        dsr_observed=float(dsr_info["dsr"]),
        holdout_evaluated=bool(args.evaluate_holdout),
        track=track,
        momentum_adv50_sharpe=pm_mom_adv50["sharpe"] if pm_mom_adv50 is not None else None,
        momentum_adv50_calmar=pm_mom_adv50["calmar"] if pm_mom_adv50 is not None else None,
    )

    # 7. 최종 아티팩트 모델 학습 (strictly dev_dates — Holdout 봉인 유지!)
    dev_df = panel.filter(pl.col("date").is_in(list(dev_date_set)))
    x_dev = dev_df.select(feature_names).to_numpy().astype(np.float64, copy=False)
    y_dev = dev_df[y_rank_col].fill_null(float("nan")).to_numpy().astype(np.float64, copy=False)
    ym_dev = dev_df[y_meta_col].fill_null(float("nan")).to_numpy().astype(np.float64, copy=False)

    final_ens = fit_ensemble(x_dev, y_dev, feature_names, config=ens_cfg, enforce_bounds=True)
    dev_oof_scores = _lookup_oof_scores(dev_df, oof_pool.filter(pl.col("date").is_in(list(dev_date_set))))
    final_meta_oof_samples = int(np.sum(np.isfinite(dev_oof_scores) & np.isfinite(ym_dev)))
    final_meta = fit_meta_sizer(dev_df, dev_oof_scores, ym_dev, gmm_config=gmm_cfg, meta_config=meta_cfg)

    oos_delisted_codes = sorted(set(sim_1x.delisted_codes))
    oos_delisted_liquidations = int(sim_1x.delisted_liquidations)

    oos_audit_summary = {
        "executionLagDays": execution_lag,
        "executionConvention": execution_convention,
        "delistingHaircutBps": delisting_haircut_bps,
        "delistingHaircutDefaultBps": DEFAULT_DELISTING_HAIRCUT_BPS,
        "delistedLiquidations": oos_delisted_liquidations,
        "delistedCodes": oos_delisted_codes,
        "minEntry60dMedianAdvWon": float(policy.min_entry_60d_median_adv_won),
        "advBlockedEntries": int(sim_1x.adv_blocked_entries),
        "metaSizingMode": str(meta_cfg.sizing_mode),
        "oosMeanExposure": float(np.mean(sim_1x.exposure)) if sim_1x.exposure.size > 0 else 0.0,
        "activeFeatureCount": len(feature_names),
        "trackStatus": kill["trackStatus"],
        "promotionEligible": kill["promotionEligible"],
        "holdoutEligible": kill["holdoutEligible"],
        "targetEntryMode": target_entry_mode,
        "metaLabelerScoreSource": "expanding_purged_oof",
        "metaLabelerFinalOofSamples": final_meta_oof_samples,
        "metaLabelerFinalTotalSamples": int(dev_df.height),
        "foldOofCounts": fold_oof_counts,
        "devHoldoutPurgeDays": len(purged_boundary_dates),
        "devTrainEndDate": dev_dates[-1].isoformat(),
        "lastLabelRealizationDate": last_label_realization_date,
        "holdoutStartDate": holdout_dates[0].isoformat(),
        "wfoFolds": len(wfo_folds),
        "oosDays": int(pm_1x["nDays"]),
        "oosStartDate": sim_1x.dates[0].isoformat() if sim_1x.dates else "",
        "oosEndDate": sim_1x.dates[-1].isoformat() if sim_1x.dates else "",
        "oosRankIc": oos_ic.mean_ic,
        "oosRankIcStd": oos_ic.std_ic,
        "oosRankIcHitRate": oos_ic.hit_rate,
        "oosIcir": oos_ic.icir_daily,
        "oosIcirDefinition": "mean(IC_daily) / std(IC_daily, ddof=1)",
        "oosIcirAnnualized": oos_ic.icir_annualized,
        "oosCagr": pm_1x["cagr"],
        "oosTotalReturn": pm_1x["totalReturn"],
        "oosSharpe": pm_1x["sharpe"],
        "oosSortino": pm_1x["sortino"],
        "oosCalmar": pm_1x["calmar"],
        "oosMdd": pm_1x["mdd"],
        "oosAnnualTurnover": pm_1x["annualTurnover"],
        "oosPositiveFoldRatio": oos_pos_fold_ratio,
        "stress2xNetReturnPct": pm_2x["totalReturn"] * 100.0,
        "stress2xNetExcessReturnPct": pm_2x["excessTotalReturn"] * 100.0,
        "weekdayDispersionReductionPct": float(wd_disp["reductionPct"]),
        "weekdayRangeReductionPct": float(wd_disp["rangeReductionPct"]),
        "nTrials": n_trials_total,
        "nTrialsBreakdown": n_trials_breakdown,
        "dsrObserved": float(dsr_info["dsr"]),
        "psrObserved": float(dsr_info["psr"]),
        "cpcvPositivePathRatio": cpcv_pos_path_ratio,
        "cpcvPositiveSplitRatio": cpcv_pos_split_ratio,
        "cpcvPathCount": len(path_sharpes),
        "cpcvSplitCount": len(cpcv_folds),
        "symbolicAlphasSelected": len(sym_result.selected),
        "benchmark069500": pm_bm,
        "baselineMomentum20d": {**pm_mom, "survivorshipCaveat": True},
        "baselineMomentum20dPitAdv50": pm_mom_adv50,
        "holdoutSealed": not bool(args.evaluate_holdout),
        "killCriteria": kill,
    }

    # 선택적 Holdout 1회 평가 (명시 플래그일 때만 전체 dataset으로 피처/타깃 생성!)
    holdout_report: dict[str, Any] | None = None
    if args.evaluate_holdout:
        ho_set = set(holdout_dates)
        full_features = build_features(dataset, track=track, normalize="rank")
        full_targets = build_targets(
            dataset.bars,
            dataset.membership,
            track=track,
            horizons=(horizon,),
            entry_mode=target_entry_mode,
        )
        ho_df = (
            full_features.filter(pl.col("date").is_in(list(ho_set)))
            .join(
                full_targets.select(["date", "code", y_rank_col]),
                on=["date", "code"],
                how="left",
            )
            .sort(["date", "code"])
        )
        x_ho = ho_df.select(feature_names).to_numpy().astype(np.float64, copy=False)
        ho_comp = final_ens.predict_components(x_ho)
        ho_reg_x = (
            ho_df.select(final_meta.regime_features).to_numpy().astype(np.float64, copy=False)
            if final_meta.regime_features
            else np.zeros((ho_df.height, 0), dtype=np.float64)
        )
        ho_reg = final_meta.predict_regime_proba(ho_reg_x)
        ho_mp = final_meta.predict_meta_proba(ho_comp["combined"], ho_reg)
        ho_sig = pl.DataFrame(
            {
                "date": ho_df["date"],
                "code": ho_df["code"],
                "score": ho_comp["combined"],
                "meta_prob": ho_mp,
                "regime_prob_0": ho_reg[:, 0],
                "regime_prob_1": ho_reg[:, 1],
                "regime_prob_2": ho_reg[:, 2],
                y_rank_col: ho_df[y_rank_col],
            }
        )
        ho_ic = compute_daily_rank_ic(ho_sig, score_col="score", target_col=y_rank_col)
        ho_sim = simulate_portfolio(ho_sig, dataset.bars, policy, cost_multiplier=1.0, **sim_meta_kwargs)
        ho_bm = _compute_benchmark_returns(
            dataset.bars,
            "069500",
            ho_sim.dates,
            execution_lag_days=execution_lag,
            execution_convention=execution_convention,
        )
        ho_pm = compute_portfolio_metrics(ho_sim.net_returns, turnover=ho_sim.turnover, benchmark_returns=ho_bm)
        holdout_report = {
            "startDate": holdout_dates[0].isoformat(),
            "endDate": holdout_dates[-1].isoformat(),
            "rankIc": ho_ic.mean_ic,
            "icirDaily": ho_ic.icir_daily,
            "portfolio": ho_pm,
            "delistedLiquidations": int(ho_sim.delisted_liquidations),
            "delistedCodes": sorted(set(ho_sim.delisted_codes)),
        }

    artifact = build_artifact_v1(
        track=track,
        horizon_days=horizon,
        trained_through_date=trained_through,
        dataset_digest=dataset_digest,
        ensemble=final_ens,
        meta_sizer=final_meta,
        portfolio_policy=policy,
        oos_audit_summary=oos_audit_summary,
        symbolic_alphas=sym_result.selected,
        symbolic_weight=0.0,  # 심볼릭 알파는 별도 AST로 export (앙상블 코어는 LGB/CB/Ridge 1:1 골든 검증)
        feature_spec_version=FEATURE_SPEC_VERSION,
    )
    if not verify_artifact_id(artifact):
        raise ValueError("artifactId SHA-256 검증 실패")

    # 골든 벡터 1,000건 생성 (최대 절대 오차 < 1e-9 검증 포함)
    golden = generate_golden_vectors(
        artifact,
        x_dev,
        ensemble=final_ens,
        meta_sizer=final_meta,
        n_samples=int(args.golden_samples),
        seed=seed,
    )

    out_dir = Path(args.out_dir).expanduser()
    out_dir.mkdir(parents=True, exist_ok=True)
    stem = f"ai-alpha-v1-{track}-h{horizon}"
    artifact_path = save_json(out_dir / f"{stem}.artifact.json", artifact)
    golden_path = save_json(out_dir / f"{stem}.golden-{golden['nSamples']}.json", golden)
    wfo_scores_path: Path | None = None
    if wfo_scores_out_arg:
        wfo_scores_path = _export_wfo_oos_scores(
            Path(str(wfo_scores_out_arg)),
            track=track,
            horizon=horizon,
            dataset_digest=dataset_digest,
            raw_dev_end=raw_dev_end,
            holdout_start=holdout_dates[0],
            wfo_folds=wfo_folds,
            oos_df=oos_df,
        )

    elapsed = time.perf_counter() - t0
    report = {
        "track": track,
        "horizonDays": horizon,
        "executionConvention": execution_convention,
        "trainedThroughDate": trained_through,
        "datasetDigest": dataset_digest,
        "artifactId": artifact["artifactId"],
        "artifactPath": str(artifact_path),
        "goldenPath": str(golden_path),
        "wfoScoresPath": str(wfo_scores_path) if wfo_scores_path is not None else None,
        "noTradeBufferBps": float(policy.no_trade_buffer_bps),
        "minEntry60dMedianAdvWon": float(policy.min_entry_60d_median_adv_won),
        "metaSizingMode": str(meta_cfg.sizing_mode),
        "trackStatus": kill["trackStatus"],
        "promotionEligible": kill["promotionEligible"],
        "holdoutEligible": kill["holdoutEligible"],
        "goldenSamples": golden["nSamples"],
        "goldenNanRows": golden["nanRowCount"],
        "goldenMaxAbsError": golden["maxAbsError"],
        "goldenMaxAbsErrorByField": golden["maxAbsErrorByField"],
        "elapsedSeconds": round(elapsed, 2),
        "oosAuditSummary": oos_audit_summary,
        "wfoFolds": fold_reports,
        "delisted_liquidations": oos_delisted_liquidations,
        "delisted_codes": oos_delisted_codes,
        "delisting_haircut_bps": float(delisting_haircut_bps),
        "fold_oof_counts": fold_oof_counts,
        "cpcv_fold_oof_counts": cpcv_fold_oof_counts,
        "weekdayDispersion": wd_disp,
        "cpcvPathSharpes": path_sharpes,
        "dsrDetail": dsr_info,
        "symbolicMining": {
            "skipped": skip_symbolic,
            "evalSplitScope": "dev_val_oos",
            "evalStartDate": sym_eval_dates[0].isoformat() if sym_eval_dates else None,
            "evalEndDate": sym_eval_dates[-1].isoformat() if sym_eval_dates else None,
            "nTrials": sym_result.n_trials,
            "uniqueEvaluated": sym_result.unique_evaluated,
            "passedIcCount": sym_result.passed_ic_count,
            "rejectedCorrCount": sym_result.rejected_corr_count,
            "selectedCount": len(sym_result.selected),
            "bestDevValRankIc": sym_result.best_oos_rank_ic,
            "bestDevValIcir": sym_result.best_oos_icir,
        },
        "holdoutReport": holdout_report,
    }
    report_path = save_json(out_dir / f"{stem}.report.json", report, indent=2)
    report["reportPath"] = str(report_path)

    print(
        f"\n=== [{track} / H={horizon}d] 첫 정량 성적표 (elapsed={elapsed:.1f}s) ===\n"
        f"  artifactId : {artifact['artifactId'][:16]}... | golden max_err={golden['maxAbsError']:.3e}\n"
        f"  WFO 폴드   : {len(wfo_folds)}개 ({oos_audit_summary['oosStartDate']} ~ {oos_audit_summary['oosEndDate']}, {pm_1x['nDays']:.0f}일)\n"
        f"  Rank IC    : {oos_ic.mean_ic:.4f} (std={oos_ic.std_ic:.4f}, hit={oos_ic.hit_rate:.1%})\n"
        f"  ICIR       : daily={oos_ic.icir_daily:.4f} | annualized={oos_ic.icir_annualized:.3f}\n"
        f"  CPCV       : 양수 경로 {cpcv_pos_path_ratio:.1%} ({len(path_sharpes)}경로) | 양수 분할 {cpcv_pos_split_ratio:.1%} ({len(cpcv_folds)}분할)\n"
        f"  OOS 1x     : CAGR={pm_1x['cagr']:.2%} Sharpe={pm_1x['sharpe']:.3f} Sortino={pm_1x['sortino']:.3f} "
        f"Calmar={pm_1x['calmar']:.3f} MDD={pm_1x['mdd']:.2%} Turn={pm_1x['annualTurnover']:.1f}x\n"
        f"  OOS 2x     : 총수익={pm_2x['totalReturn']:.2%} | 순초과(vs 069500)={pm_2x['excessTotalReturn']:.2%}\n"
        f"  OOS 양수폴드: {oos_pos_fold_ratio:.1%}\n"
        f"  상폐 청산  : {oos_delisted_liquidations}건 {oos_delisted_codes} "
        f"(haircut={delisting_haircut_bps:.1f}bps)\n"
        f"  069500 B&H : CAGR={pm_bm['cagr']:.2%} Sharpe={pm_bm['sharpe']:.3f} Calmar={pm_bm['calmar']:.3f} MDD={pm_bm['mdd']:.2%}\n"
        f"  Mom 20d    : CAGR={pm_mom['cagr']:.2%} Sharpe={pm_mom['sharpe']:.3f} Calmar={pm_mom['calmar']:.3f} MDD={pm_mom['mdd']:.2%}\n"
        f"  5요일 편차 : 축소율(std)={wd_disp['reductionPct']:.1f}% (range={wd_disp['rangeReductionPct']:.1f}%)\n"
        f"  DSR 관측   : {dsr_info['dsr']:.4f} (PSR={dsr_info['psr']:.4f}, n_trials={n_trials_total})\n"
        f"  심볼릭 알파(dev_val_oos): 선발 {len(sym_result.selected)}건 (trials={sym_result.n_trials}, skipped={skip_symbolic})\n"
        f"  Gate 1 종합: {kill['overallGate1']}\n"
        + "\n".join(
            f"    - {k}: {v['status']} ({v['reason']})" for k, v in kill["gates"].items()
        )
        + f"\n  저장 경로  : {artifact_path}\n"
    )
    return report


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m alpha_factory.cli",
        description="gon-stock03 오프라인 AI 알파 팩토리 CLI",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    tr = sub.add_parser("train", help="모델 학습·Purged WFO/CPCV 검증·아티팩트/골든 벡터 export")
    tr.add_argument("--track", choices=["krx_stock_s", "krx_etf_e"], required=True)
    tr.add_argument("--horizon", type=int, choices=[5, 10, 20], default=10)
    tr.add_argument("--out-dir", type=str, required=True)
    tr.add_argument("--db-path", type=str, default=None)
    tr.add_argument("--seed", type=int, default=42)
    tr.add_argument("--n-jobs", type=int, default=16)
    tr.add_argument("--holdout-ratio", type=float, default=0.20)
    tr.add_argument("--min-train-days", type=int, default=504)
    tr.add_argument("--test-days", type=int, default=60)
    tr.add_argument("--cpcv-groups", type=int, default=6)
    tr.add_argument("--cpcv-k", type=int, default=2)
    tr.add_argument("--gp-generations", type=int, default=8)
    tr.add_argument("--gp-population", type=int, default=50)
    tr.add_argument("--golden-samples", type=int, default=1000)
    tr.add_argument("--skip-cpcv-catboost", action="store_true", default=False)
    tr.add_argument(
        "--skip-symbolic",
        action="store_true",
        default=False,
        help="심볼릭 알파 탐색 생략(n_trials=5 순수 3-모델 앙상블 DSR 비교용)",
    )
    tr.add_argument(
        "--no-trade-buffer-bps",
        type=float,
        default=None,
        help="No-Trade Buffer 오버라이드(bps, >=0). 미지정 시 트랙 기본 정책(25bp) 사용.",
    )
    tr.add_argument(
        "--tuning-trials",
        type=int,
        default=0,
        help="사전 등록 그리드/하드닝 누적 추가 시행 수(>=0). nTrialsBreakdown.tuningTrials 및 DSR 분모에 정직 합산.",
    )
    tr.add_argument(
        "--wfo-scores-out",
        type=str,
        default=None,
        help="Node 24 Arena용 Purged WFO OOS 폴드 점수 JSON 출력 경로(Holdout 시작일 이상 날짜 차단).",
    )
    tr.add_argument("--execution-lag-days", type=int, default=1)
    tr.add_argument(
        "--execution-convention",
        choices=list(VALID_EXECUTION_CONVENTIONS),
        default="open_to_open_lag1",
        help="체결 기준(open_to_open_lag1: t+1 시가→t+2 시가, close_to_close_lag1: t+1 종가→t+2 종가)",
    )
    tr.add_argument(
        "--delisting-haircut-bps",
        type=float,
        default=DEFAULT_DELISTING_HAIRCUT_BPS,
        help="상폐·영구 소실 종목 강제 청산 시 보수적 추가 헤어컷(bps, 기본 DEFAULT_DELISTING_HAIRCUT_BPS=0.0)",
    )
    tr.add_argument(
        "--min-entry-60d-adv-won",
        type=float,
        default=None,
        help=f"신규 진입/증액 60거래일 중앙값 거래대금 하한(원, 기본 {DEFAULT_MIN_ENTRY_60D_MEDIAN_ADV_WON:.0f}원 = Node 24 패리티).",
    )
    tr.add_argument(
        "--meta-sizing-mode",
        choices=list(VALID_META_SIZING_MODES),
        default="legacy_kelly",
        help="meta_sizer 노출도 산출 모드(legacy_kelly | calibrated_vol_target).",
    )
    tr.add_argument(
        "--meta-threshold-prob",
        type=float,
        default=None,
        help="meta_sizer 기준 확률 오버라이드((0, 1)).",
    )
    tr.add_argument(
        "--meta-target-annual-vol",
        type=float,
        default=None,
        help="meta_sizer 목표 연환산 변동성 오버라이드(>0, 예: 0.18).",
    )
    tr.add_argument(
        "--meta-regime-weights",
        type=str,
        default=None,
        help="meta_sizer 3-상태 GMM 레짐 가중치 CSV(예: 1.0,0.85,0.55).",
    )
    tr.add_argument(
        "--drop-all-null-features",
        action="store_true",
        default=False,
        help="dev 구간에서 100% 결측인 비활성 피처 컬럼을 학습에서 제외한다.",
    )
    tr.add_argument(
        "--strong-reg",
        action="store_true",
        default=False,
        help="PR #513 강화 정칙화 프리셋 적용(validate_regularization_bounds 준수).",
    )
    tr.add_argument(
        "--ensemble-weights",
        type=str,
        default=None,
        help="앙상블 가중치 CSV(lightgbm,catboost,ridge, 예: 0.20,0.15,0.65).",
    )
    ho_grp = tr.add_mutually_exclusive_group()
    ho_grp.add_argument("--no-holdout", dest="evaluate_holdout", action="store_false", default=False)
    ho_grp.add_argument("--evaluate-holdout", dest="evaluate_holdout", action="store_true")

    feat = sub.add_parser(
        "features",
        help="지정 거래일(as-of-date) 읽기 전용 6축 PIT 피처 JSON 추출(추론 전용·Holdout/학습 미접촉)",
    )
    feat.add_argument("--track", choices=["krx_stock_s", "krx_etf_e"], required=True)
    feat.add_argument("--as-of-date", type=str, required=True, help="기준 거래일(YYYY-MM-DD)")
    feat.add_argument("--db-path", type=str, default=None, help="alpha-warehouse.sqlite 경로")
    feat.add_argument(
        "--normalize",
        choices=["rank", "zscore", "none"],
        default="rank",
        help="횡단면 정규화 모드(기본 rank)",
    )
    feat.add_argument(
        "--out",
        type=str,
        default=None,
        help="JSON 출력 파일 경로(미지정 시 stdout 출력)",
    )
    return parser


_STRICT_ISO_DATE_RE = re.compile(r"\A\d{4}-\d{2}-\d{2}\Z")


def _parse_strict_iso_date(raw: str) -> dt.date:
    if not isinstance(raw, str) or _STRICT_ISO_DATE_RE.fullmatch(raw) is None:
        raise ValueError(f"as_of_date는 YYYY-MM-DD 형식이어야 합니다: {raw!r}")
    return dt.date.fromisoformat(raw)


def _clean_optional_float(val: object) -> float | None:
    if val is None:
        return None
    f = float(val)
    return f if math.isfinite(f) else None


def build_daily_features_payload(
    dataset: PitWarehouseData,
    *,
    track: TrackName,
    as_of_date: str,
    normalize: NormalizeMode | str = "rank",
) -> dict[str, Any]:
    """지정 거래일(`as_of_date`) 단일 단면의 6축 PIT 피처·거래정지·60일 중앙값 거래대금을 추출한다."""
    parsed_date = _parse_strict_iso_date(as_of_date)
    iso_date = parsed_date.isoformat()
    if normalize not in ("rank", "zscore", "none"):
        raise ValueError(f"지원하지 않는 normalize 모드입니다: {normalize!r}")
    norm_mode = cast(NormalizeMode, normalize)

    feature_names = get_feature_names()
    features_df = build_features(
        dataset,
        track=track,
        normalize=norm_mode,
        as_of_date=parsed_date,
        start_date=parsed_date,
    )
    day_df = features_df.filter(pl.col("date") == parsed_date).sort("code")

    halted_by_code: dict[str, bool] = {}
    adv60_by_code: dict[str, float | None] = {}
    bars_up_to = dataset.bars.filter(pl.col("date") <= parsed_date)
    if bars_up_to.height > 0:
        has_raw_tv = "raw_c" in bars_up_to.columns and "raw_v" in bars_up_to.columns
        has_adj_tv = "adj_c" in bars_up_to.columns and "adj_v" in bars_up_to.columns
        tv_expr: pl.Expr | None = None
        if has_raw_tv and has_adj_tv:
            raw_tv = (
                pl.col("raw_c").cast(pl.Float64) * pl.col("raw_v").cast(pl.Float64)
            )
            adj_tv = (
                pl.col("adj_c").cast(pl.Float64) * pl.col("adj_v").cast(pl.Float64)
            )
            tv_expr = pl.when(raw_tv.is_finite() & (raw_tv > 0.0)).then(raw_tv).otherwise(adj_tv)
        elif has_raw_tv:
            tv_expr = pl.col("raw_c").cast(pl.Float64) * pl.col("raw_v").cast(pl.Float64)
        elif has_adj_tv:
            tv_expr = pl.col("adj_c").cast(pl.Float64) * pl.col("adj_v").cast(pl.Float64)

        bars_sorted = bars_up_to.sort(["code", "date"])
        if tv_expr is not None:
            bars_meta = bars_sorted.with_columns(
                tv_expr.cast(pl.Float64).alias("_tv")
            ).with_columns(
                pl.col("_tv")
                .rolling_median(window_size=60, min_samples=1)
                .over("code")
                .alias("_adv60_won")
            )
        else:
            bars_meta = bars_sorted.with_columns(
                pl.lit(None, dtype=pl.Float64).alias("_adv60_won")
            )

        day_bars = bars_meta.filter(pl.col("date") == parsed_date).select(
            ["code", "halted", "_adv60_won"]
        )
        for code_val, halted_val, adv_val in day_bars.iter_rows():
            code_str = str(code_val)
            halted_by_code[code_str] = bool(int(halted_val) != 0) if halted_val is not None else True
            adv60_by_code[code_str] = _clean_optional_float(adv_val)

    rows: list[dict[str, Any]] = []
    for rec in day_df.iter_rows(named=True):
        code_str = str(rec["code"])
        feat_map = {name: _clean_optional_float(rec[name]) for name in feature_names}
        rows.append(
            {
                "code": code_str,
                "halted": halted_by_code.get(code_str, False),
                "adv60MedianWon": adv60_by_code.get(code_str),
                "features": feat_map,
            }
        )

    return {
        "schemaVersion": "ai-alpha-daily-features/1",
        "asOfDate": iso_date,
        "track": track,
        "normalize": normalize,
        "featureSpecVersion": FEATURE_SPEC_VERSION,
        "featureNames": feature_names,
        "rowCount": len(rows),
        "rows": rows,
    }


def run_export_features(args: argparse.Namespace) -> dict[str, Any]:
    """읽기 전용 `alpha-warehouse.sqlite`에서 단일 거래일 6축 PIT 피처 JSON을 추출한다."""
    parsed_date = _parse_strict_iso_date(str(args.as_of_date))
    iso_date = parsed_date.isoformat()
    with PitWarehouseReader(args.db_path) as reader:
        dataset = reader.load_all(as_of_date=iso_date)
    payload = build_daily_features_payload(
        dataset,
        track=args.track,
        as_of_date=iso_date,
        normalize=str(args.normalize),
    )
    out_arg = getattr(args, "out", None)
    if out_arg:
        save_json(Path(str(out_arg)), payload)
    else:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, allow_nan=False) + "\n")
    return payload


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command == "train":
        run_train(args)
        return 0
    if args.command == "features":
        run_export_features(args)
        return 0
    parser.error(f"지원하지 않는 명령입니다: {args.command}")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
