"""Model C — 자동 발명 블랙박스 심볼릭 알파 탐색기(엄격 인과 GP).

33종의 벡터화 연산자(모두 `.over("code")` 과거 방향 또는 당일 `.over("date")` 횡단면)로
결정론적 유전 프로그래밍 탐색을 수행한다. 음수 shift 및 미래 참조를 절대 금지한다.
"""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import random
from typing import Any

import numpy as np
import polars as pl

SymbolicAstNode = dict[str, Any]

_EPS = 1e-12

UNARY_OPERATORS: tuple[str, ...] = (
    "neg",
    "abs",
    "sign",
    "log1p_abs",
    "sqrt_abs",
    "clip_z",
    "signed_power",
    "square",
    "cs_rank",
    "cs_zscore",
    "cs_demean",
    "ts_delta_1",
    "ts_delta_5",
    "ts_delta_20",
    "ts_mean_5",
    "ts_mean_20",
    "ts_std_5",
    "ts_std_20",
    "ts_rank_10",
    "ts_rank_20",
    "ts_min_10",
    "ts_max_10",
    "ts_skew_20",
    "ts_zscore_20",
    "decay_linear_5",
    "decay_linear_10",
)

BINARY_OPERATORS: tuple[str, ...] = (
    "add",
    "sub",
    "mul",
    "div_safe",
    "max2",
    "min2",
    "ts_corr_20",
)

SYMBOLIC_OPERATORS: tuple[str, ...] = (*UNARY_OPERATORS, *BINARY_OPERATORS)


@dataclass(frozen=True)
class SymbolicMinerConfig:
    """심볼릭 알파 진화 탐색 및 3대 수학 선발 조건."""

    seed: int = 42
    max_depth: int = 5
    max_nodes: int = 15
    population_size: int = 60
    generations: int = 10
    tournament_size: int = 4
    crossover_rate: float = 0.60
    mutation_rate: float = 0.30
    elitism: int = 6
    # 3대 선발 조건 (완화·거짓 통과 절대 금지)
    min_oos_rank_ic: float = 0.025
    min_oos_icir: float = 0.40
    max_pool_corr: float = 0.65
    max_selected: int = 20
    # 후보 터미널 피처 필터
    max_terminal_features: int = 45
    min_feature_coverage: float = 0.50
    min_valid_days: int = 30
    min_daily_obs: int = 10


@dataclass(frozen=True)
class SelectedSymbolicAlpha:
    """3대 선발 조건을 통과한 심볼릭 알파 AST."""

    id: str
    ast: SymbolicAstNode
    weight: float
    oos_rank_ic: float
    oos_icir: float
    depth: int
    size: int

    def to_export_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "ast": self.ast,
            "weight": float(self.weight),
            "oosRankIc": float(self.oos_rank_ic),
            "oosIcir": float(self.oos_icir),
            "depth": int(self.depth),
            "size": int(self.size),
        }


@dataclass(frozen=True)
class SymbolicMiningResult:
    """심볼릭 알파 탐색 결과 및 정확한 시행 수 감사 기록."""

    selected: list[SelectedSymbolicAlpha]
    n_trials: int
    unique_evaluated: int
    passed_ic_count: int
    rejected_corr_count: int
    best_oos_rank_ic: float
    best_oos_icir: float


def ast_depth(node: SymbolicAstNode) -> int:
    """AST 깊이(단말 노드 = 1)를 반환한다."""
    if node["op"] == "feature":
        return 1
    return 1 + max(ast_depth(arg) for arg in node["args"])


def ast_size(node: SymbolicAstNode) -> int:
    """AST 전체 노드 수를 반환한다."""
    if node["op"] == "feature":
        return 1
    return 1 + sum(ast_size(arg) for arg in node["args"])


def ast_canonical_key(node: SymbolicAstNode) -> str:
    """결정론적 AST 정규 직렬화 문자열(중복 제거·ID 해시용)."""
    return json.dumps(node, sort_keys=True, separators=(",", ":"))


def _decay_linear_expr(expr: pl.Expr, window: int) -> pl.Expr:
    """선형 감쇠 가중 이동평균(과거 방향 전용, null 안전)."""
    # Polars rolling_mean(weights=...)는 null 포함 배열에서 패닉하므로 명시적 lag 합산으로 계산
    num = pl.lit(0.0, dtype=pl.Float64)
    den = pl.lit(0.0, dtype=pl.Float64)
    cnt = pl.lit(0, dtype=pl.Int64)
    for lag in range(window):
        w = float(window - lag)
        shifted = expr.shift(lag).over("code") if lag > 0 else expr
        valid = shifted.is_not_null() & shifted.is_finite()
        num = num + pl.when(valid).then(shifted * w).otherwise(0.0)
        den = den + pl.when(valid).then(w).otherwise(0.0)
        cnt = cnt + valid.cast(pl.Int64)
    min_req = max(1, (window + 1) // 2)
    return pl.when((cnt >= min_req) & (den > _EPS)).then(num / den).otherwise(None)


def evaluate_ast_expr(node: SymbolicAstNode) -> pl.Expr:
    """`SymbolicAstNode`를 엄격 인과 Polars 표현식으로 컴파일한다.

    주의:
        호출 전에 DataFrame이 `["code", "date"]` 오름차순으로 정렬되어 있어야 한다.
    """
    op = str(node["op"])
    if op == "feature":
        return pl.col(str(node["name"])).cast(pl.Float64).fill_nan(None)

    args = node.get("args", [])
    if op in UNARY_OPERATORS:
        if len(args) != 1:
            raise ValueError(f"단항 연산자 '{op}'는 인자 1개가 필요합니다.")
        x = evaluate_ast_expr(args[0])
        if op == "neg":
            return -x
        if op == "abs":
            return x.abs()
        if op == "sign":
            return x.sign()
        if op == "log1p_abs":
            return x.abs().log1p()
        if op == "sqrt_abs":
            return x.abs().sqrt()
        if op == "clip_z":
            return x.clip(-3.0, 3.0)
        if op == "signed_power":
            return x.sign() * x.abs().sqrt()
        if op == "square":
            return x * x
        if op == "cs_rank":
            cnt = x.count().over("date")
            rnk = x.rank(method="average").over("date")
            return pl.when(x.is_not_null() & (cnt > 0)).then((rnk - 0.5) / cnt.cast(pl.Float64)).otherwise(None)
        if op == "cs_zscore":
            mu = x.mean().over("date")
            sd = x.std(ddof=1).over("date")
            return pl.when(sd.is_not_null() & (sd > _EPS)).then((x - mu) / sd).otherwise(None)
        if op == "cs_demean":
            return x - x.mean().over("date")
        if op == "ts_delta_1":
            return x - x.shift(1).over("code")
        if op == "ts_delta_5":
            return x - x.shift(5).over("code")
        if op == "ts_delta_20":
            return x - x.shift(20).over("code")
        if op == "ts_mean_5":
            return x.rolling_mean(5, min_samples=3).over("code")
        if op == "ts_mean_20":
            return x.rolling_mean(20, min_samples=10).over("code")
        if op == "ts_std_5":
            return x.rolling_std(5, min_samples=3, ddof=1).over("code")
        if op == "ts_std_20":
            return x.rolling_std(20, min_samples=10, ddof=1).over("code")
        if op == "ts_rank_10":
            lo = x.rolling_min(10, min_samples=5).over("code")
            hi = x.rolling_max(10, min_samples=5).over("code")
            span = hi - lo
            return pl.when(span.is_not_null() & (span > _EPS)).then((x - lo) / span).otherwise(None)
        if op == "ts_rank_20":
            lo = x.rolling_min(20, min_samples=10).over("code")
            hi = x.rolling_max(20, min_samples=10).over("code")
            span = hi - lo
            return pl.when(span.is_not_null() & (span > _EPS)).then((x - lo) / span).otherwise(None)
        if op == "ts_min_10":
            return x.rolling_min(10, min_samples=5).over("code")
        if op == "ts_max_10":
            return x.rolling_max(10, min_samples=5).over("code")
        if op == "ts_skew_20":
            return x.rolling_skew(20, bias=False).over("code")
        if op == "ts_zscore_20":
            mu = x.rolling_mean(20, min_samples=10).over("code")
            sd = x.rolling_std(20, min_samples=10, ddof=1).over("code")
            return pl.when(sd.is_not_null() & (sd > _EPS)).then((x - mu) / sd).otherwise(None)
        if op == "decay_linear_5":
            return _decay_linear_expr(x, 5)
        if op == "decay_linear_10":
            return _decay_linear_expr(x, 10)

    if op in BINARY_OPERATORS:
        if len(args) != 2:
            raise ValueError(f"이항 연산자 '{op}'는 인자 2개가 필요합니다.")
        a = evaluate_ast_expr(args[0])
        b = evaluate_ast_expr(args[1])
        if op == "add":
            return a + b
        if op == "sub":
            return a - b
        if op == "mul":
            return a * b
        if op == "div_safe":
            return pl.when(b.is_not_null() & (b.abs() > _EPS)).then(a / b).otherwise(None)
        if op == "max2":
            return pl.max_horizontal(a, b)
        if op == "min2":
            return pl.min_horizontal(a, b)
        if op == "ts_corr_20":
            return pl.rolling_corr(a, b, window_size=20, min_samples=10).over("code")

    raise ValueError(f"지원하지 않는 심볼릭 연산자입니다: {op!r}")


def evaluate_symbolic_panel(
    panel: pl.DataFrame,
    alphas: list[SelectedSymbolicAlpha] | list[dict[str, Any]],
) -> pl.DataFrame:
    """패널(`date`, `code` + 피처)에 대해 심볼릭 알파 컬럼들을 엄격 인과로 평가한다."""
    if not alphas:
        return panel.select(["date", "code"]).sort(["date", "code"])

    ordered = panel.sort(["code", "date"])
    exprs: list[pl.Expr] = []
    col_names: list[str] = []
    for item in alphas:
        aid = item.id if isinstance(item, SelectedSymbolicAlpha) else str(item["id"])
        ast = item.ast if isinstance(item, SelectedSymbolicAlpha) else item["ast"]
        raw = evaluate_ast_expr(ast).cast(pl.Float64)
        clean = pl.when(raw.is_finite()).then(raw).otherwise(None).alias(aid)
        exprs.append(clean)
        col_names.append(aid)

    res = ordered.with_columns(exprs).select(["date", "code", *col_names]).sort(["date", "code"])
    return res


def _random_tree(
    rng: random.Random,
    terminals: list[str],
    max_depth: int,
    max_nodes: int,
    *,
    force_op: bool = False,
) -> SymbolicAstNode:
    if max_depth <= 1 or max_nodes <= 1:
        return {"op": "feature", "name": rng.choice(terminals)}
    if not force_op and rng.random() < 0.30:
        return {"op": "feature", "name": rng.choice(terminals)}

    can_binary = max_nodes >= 3
    if can_binary and rng.random() < 0.38:
        op = rng.choice(BINARY_OPERATORS)
        budget = max_nodes - 1
        left_budget = rng.randint(1, budget - 1)
        right_budget = budget - left_budget
        left = _random_tree(rng, terminals, max_depth - 1, left_budget)
        right = _random_tree(rng, terminals, max_depth - 1, right_budget)
        return {"op": op, "args": [left, right]}

    op = rng.choice(UNARY_OPERATORS)
    child = _random_tree(rng, terminals, max_depth - 1, max_nodes - 1)
    return {"op": op, "args": [child]}


def _collect_paths(node: SymbolicAstNode, prefix: tuple[int, ...] = ()) -> list[tuple[int, ...]]:
    paths = [prefix]
    if node["op"] != "feature":
        for i, arg in enumerate(node["args"]):
            paths.extend(_collect_paths(arg, (*prefix, i)))
    return paths


def _get_at_path(node: SymbolicAstNode, path: tuple[int, ...]) -> SymbolicAstNode:
    cur = node
    for idx in path:
        cur = cur["args"][idx]
    return cur


def _replace_at_path(
    node: SymbolicAstNode, path: tuple[int, ...], replacement: SymbolicAstNode
) -> SymbolicAstNode:
    if not path:
        return replacement
    new_args = list(node["args"])
    new_args[path[0]] = _replace_at_path(new_args[path[0]], path[1:], replacement)
    return {"op": node["op"], "args": new_args}


def _mutate(
    rng: random.Random,
    node: SymbolicAstNode,
    terminals: list[str],
    max_depth: int,
    max_nodes: int,
) -> SymbolicAstNode:
    for _ in range(8):
        path = rng.choice(_collect_paths(node))
        rem_depth = max(1, max_depth - len(path))
        sub = _random_tree(rng, terminals, min(rem_depth, 3), 5)
        cand = _replace_at_path(node, path, sub)
        if ast_depth(cand) <= max_depth and ast_size(cand) <= max_nodes:
            return cand
    return node


def _crossover(
    rng: random.Random,
    a: SymbolicAstNode,
    b: SymbolicAstNode,
    max_depth: int,
    max_nodes: int,
) -> SymbolicAstNode:
    paths_a = _collect_paths(a)
    paths_b = _collect_paths(b)
    for _ in range(8):
        pa = rng.choice(paths_a)
        pb = rng.choice(paths_b)
        cand = _replace_at_path(a, pa, _get_at_path(b, pb))
        if ast_depth(cand) <= max_depth and ast_size(cand) <= max_nodes:
            return cand
    return a


def _eval_batch_ic(
    panel_sorted_cd: pl.DataFrame,
    eval_date_set: set[Any],
    target_col: str,
    batch_asts: list[tuple[str, SymbolicAstNode]],
    min_daily_obs: int,
    min_valid_days: int,
) -> tuple[dict[str, tuple[float, float]], pl.DataFrame]:
    """후보 AST 배치를 일괄 평가하고 `eval_date_set` 구간의 일별 Spearman Rank IC/ICIR을 계산한다."""
    if not batch_asts:
        return {}, panel_sorted_cd.select(["date", "code"]).head(0)

    exprs: list[pl.Expr] = []
    col_names: list[str] = []
    for col, ast in batch_asts:
        raw = evaluate_ast_expr(ast).cast(pl.Float64)
        exprs.append(pl.when(raw.is_finite()).then(raw).otherwise(None).alias(col))
        col_names.append(col)

    computed = panel_sorted_cd.with_columns(exprs)
    eval_df = computed.filter(pl.col("date").is_in(list(eval_date_set))).select(
        ["date", "code", target_col, *col_names]
    )

    # 날짜별 타깃/후보 횡단면 순위 → Pearson 상관계수 = Spearman Rank IC
    t_rank = pl.col(target_col).rank(method="average").over("date").alias("_t_rk")
    eval_df = eval_df.with_columns(t_rank)

    agg_exprs: list[pl.Expr] = []
    for col in col_names:
        c = pl.col(col)
        valid = c.is_not_null() & pl.col(target_col).is_not_null()
        c_v = pl.when(valid).then(c).otherwise(None)
        t_v = pl.when(valid).then(pl.col(target_col)).otherwise(None)
        cnt = valid.sum()
        corr = pl.corr(c_v.rank(method="average"), t_v.rank(method="average"))
        agg_exprs.append(
            pl.when((cnt >= min_daily_obs) & corr.is_finite()).then(corr).otherwise(None).alias(col)
        )

    daily_ic = eval_df.group_by("date").agg(agg_exprs).sort("date")
    results: dict[str, tuple[float, float]] = {}
    for col in col_names:
        vals = daily_ic[col].drop_nulls().to_numpy()
        if vals.size < min_valid_days:
            results[col] = (float("nan"), float("nan"))
            continue
        mu = float(np.mean(vals))
        sd = float(np.std(vals, ddof=1))
        icir = mu / sd if sd > _EPS else 0.0
        results[col] = (mu, icir)

    return results, eval_df.select(["date", "code", *col_names])


def _mean_cs_corr(df: pl.DataFrame, col_a: str, col_b: str, min_obs: int = 10) -> float:
    """두 컬럼 간 일별 횡단면 피어슨 상관계수 평균을 계산한다."""
    valid = pl.col(col_a).is_not_null() & pl.col(col_b).is_not_null()
    a_v = pl.when(valid).then(pl.col(col_a)).otherwise(None)
    b_v = pl.when(valid).then(pl.col(col_b)).otherwise(None)
    corr = pl.corr(a_v, b_v)
    daily = df.group_by("date").agg(
        pl.when((valid.sum() >= min_obs) & corr.is_finite()).then(corr).otherwise(None).alias("r")
    ).sort("date")
    vals = daily["r"].drop_nulls().to_numpy()
    if vals.size == 0:
        return 0.0
    return float(np.mean(vals))


def mine_symbolic_alphas(
    panel_df: pl.DataFrame,
    feature_names: list[str],
    target_col: str,
    *,
    eval_dates: list[Any],
    config: SymbolicMinerConfig | None = None,
) -> SymbolicMiningResult:
    """`dev` 내부 검증 구간(`dev_val_oos`, 즉 `eval_dates`)에서만 심볼릭 알파를 진화 탐색·선발한다.

    주의:
        `eval_dates`는 최종 Holdout이나 후속 WFO 테스트가 아닌 `dev` 내부 검증(`dev_val_oos`) 구간이다.
        `panel_df`는 시계열 워밍업(이전 날짜)을 포함할 수 있으나,
        적합도(Rank IC / ICIR) 및 직교성(`|ρ| < 0.65`)은 오직 `eval_dates`에서만 평가한다.
        Holdout 날짜는 `panel_df`에 절대 포함하지 말 것.
    """
    cfg = config if config is not None else SymbolicMinerConfig()
    rng = random.Random(cfg.seed)

    if panel_df.height == 0 or not eval_dates or not feature_names:
        return SymbolicMiningResult([], 0, 0, 0, 0, 0.0, 0.0)

    eval_date_set = set(eval_dates)
    # 커버리지 높은 터미널 피처 선별 (eval 구간 이전/내부 전체 기준)
    cov_df = panel_df.filter(pl.col("date").is_in(list(eval_date_set)))
    if cov_df.height == 0:
        return SymbolicMiningResult([], 0, 0, 0, 0, 0.0, 0.0)

    coverages: list[tuple[float, str]] = []
    for f in sorted(feature_names):
        if f not in cov_df.columns:
            continue
        cov = float(cov_df[f].is_not_null().mean() or 0.0)
        if cov >= cfg.min_feature_coverage:
            coverages.append((cov, f))
    coverages.sort(key=lambda x: (-x[0], x[1]))
    terminals = [f for _, f in coverages[: cfg.max_terminal_features]]
    if not terminals:
        return SymbolicMiningResult([], 0, 0, 0, 0, 0.0, 0.0)

    panel_sorted = panel_df.select(["code", "date", target_col, *terminals]).sort(["code", "date"])

    # 초기 세대 생성 (단항/이항 혼합 + 깊이 2~4)
    population: list[SymbolicAstNode] = [
        _random_tree(rng, terminals, min(4, cfg.max_depth), min(9, cfg.max_nodes), force_op=True)
        for _ in range(cfg.population_size)
    ]

    cache: dict[str, tuple[float, float]] = {}
    ast_by_key: dict[str, SymbolicAstNode] = {}
    n_trials = 0
    best_ic = -1.0
    best_icir = -1.0

    for _gen in range(cfg.generations):
        to_eval: list[tuple[str, str, SymbolicAstNode]] = []
        seen_in_batch: set[str] = set()
        for ast in population:
            key = ast_canonical_key(ast)
            if key in cache or key in seen_in_batch:
                continue
            seen_in_batch.add(key)
            col = f"_cand_{len(to_eval)}"
            to_eval.append((col, key, ast))

        if to_eval:
            batch_metrics, _ = _eval_batch_ic(
                panel_sorted,
                eval_date_set,
                target_col,
                [(col, ast) for col, _, ast in to_eval],
                min_daily_obs=cfg.min_daily_obs,
                min_valid_days=cfg.min_valid_days,
            )
            for col, key, ast in to_eval:
                ic, icir = batch_metrics[col]
                cache[key] = (ic, icir)
                ast_by_key[key] = ast
                n_trials += 1
                if np.isfinite(ic) and ic > best_ic:
                    best_ic = ic
                if np.isfinite(icir) and icir > best_icir:
                    best_icir = icir

        def _fitness(ast: SymbolicAstNode) -> float:
            ic, icir = cache.get(ast_canonical_key(ast), (float("nan"), float("nan")))
            if not (np.isfinite(ic) and np.isfinite(icir)):
                return -1e9
            return icir + 5.0 * ic - 0.002 * ast_size(ast)

        ranked = sorted(population, key=_fitness, reverse=True)
        next_pop: list[SymbolicAstNode] = list(ranked[: min(cfg.elitism, len(ranked))])

        while len(next_pop) < cfg.population_size:
            t_k = min(cfg.tournament_size, len(ranked))
            p1 = max(rng.sample(ranked, t_k), key=_fitness)
            r = rng.random()
            if r < cfg.crossover_rate:
                p2 = max(rng.sample(ranked, t_k), key=_fitness)
                child = _crossover(rng, p1, p2, cfg.max_depth, cfg.max_nodes)
            elif r < cfg.crossover_rate + cfg.mutation_rate:
                child = _mutate(rng, p1, terminals, cfg.max_depth, cfg.max_nodes)
            else:
                child = _random_tree(
                    rng, terminals, min(4, cfg.max_depth), min(9, cfg.max_nodes), force_op=True
                )
            next_pop.append(child)
        population = next_pop

    # 3대 수학 선발 조건 필터링 (절대 완화 금지)
    passing: list[tuple[float, float, str, SymbolicAstNode]] = []
    for key, (ic, icir) in cache.items():
        if not (np.isfinite(ic) and np.isfinite(icir)):
            continue
        ast = ast_by_key[key]
        if ast_depth(ast) > cfg.max_depth or ast_size(ast) > cfg.max_nodes:
            continue
        if ic >= cfg.min_oos_rank_ic and icir >= cfg.min_oos_icir:
            passing.append((icir, ic, key, ast))

    passing.sort(key=lambda x: (-x[0], -x[1], x[2]))
    passed_ic_count = len(passing)

    selected: list[SelectedSymbolicAlpha] = []
    rejected_corr = 0
    if passing:
        # 직교성 검사를 위해 통과 후보 일괄 평가
        eval_items = [(f"_pass_{i}", item[3]) for i, item in enumerate(passing[: max(cfg.max_selected * 4, 40)])]
        _, pass_df = _eval_batch_ic(
            panel_sorted,
            eval_date_set,
            target_col,
            eval_items,
            min_daily_obs=cfg.min_daily_obs,
            min_valid_days=cfg.min_valid_days,
        )
        selected_cols: list[str] = []
        for i, (icir, ic, key, ast) in enumerate(passing[: len(eval_items)]):
            col = f"_pass_{i}"
            is_orthogonal = True
            for prev_col in selected_cols:
                rho = _mean_cs_corr(pass_df, col, prev_col, min_obs=cfg.min_daily_obs)
                if abs(rho) >= cfg.max_pool_corr:
                    is_orthogonal = False
                    break
            if not is_orthogonal:
                rejected_corr += 1
                continue
            short_hash = hashlib.sha256(key.encode("utf-8")).hexdigest()[:10]
            selected.append(
                SelectedSymbolicAlpha(
                    id=f"sym_{short_hash}",
                    ast=ast,
                    weight=1.0,
                    oos_rank_ic=ic,
                    oos_icir=icir,
                    depth=ast_depth(ast),
                    size=ast_size(ast),
                )
            )
            selected_cols.append(col)
            if len(selected) >= cfg.max_selected:
                break

    # 가중치 정규화 (ICIR 비례)
    if selected:
        total_w = sum(max(a.oos_icir, 1e-6) for a in selected)
        selected = [
            SelectedSymbolicAlpha(
                id=a.id,
                ast=a.ast,
                weight=max(a.oos_icir, 1e-6) / total_w,
                oos_rank_ic=a.oos_rank_ic,
                oos_icir=a.oos_icir,
                depth=a.depth,
                size=a.size,
            )
            for a in selected
        ]

    return SymbolicMiningResult(
        selected=selected,
        n_trials=n_trials,
        unique_evaluated=len(cache),
        passed_ic_count=passed_ic_count,
        rejected_corr_count=rejected_corr,
        best_oos_rank_ic=0.0 if best_ic < 0.0 else float(best_ic),
        best_oos_icir=0.0 if best_icir < 0.0 else float(best_icir),
    )
