"""읽기 전용 로더 안전 가드·심볼릭 링크 차단·is_delisted 격리 테스트."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path
import sqlite3

import polars as pl
import pytest

from alpha_factory.data import (
    PitWarehouseReader,
    open_readonly_sqlite,
    resolve_warehouse_path,
)
from alpha_factory.features.pipeline import build_features
from tests.conftest import create_synthetic_warehouse


@pytest.mark.parametrize(
    "filename",
    [
        "workspace.sqlite",
        "WORKSPACE.SQLITE",
        "workspace.sqlite-wal",
        "workspace.sqlite-shm",
        "workspace.sqlite-journal",
        "research.sqlite",
        "Research.SQLite-WAL",
        "kis-ipc.sqlite",
        "account-leases.sqlite",
        "account-leases.sqlite-shm",
    ],
)
def test_forbidden_db_names_blocked(tmp_path: Path, filename: str) -> None:
    target = tmp_path / filename
    target.write_bytes(b"")
    with pytest.raises(PermissionError):
        resolve_warehouse_path(target)
    with pytest.raises(PermissionError):
        PitWarehouseReader(target)


@pytest.mark.parametrize("target_name", ["workspace.sqlite", "research.sqlite", "kis-ipc.sqlite"])
def test_symlink_to_forbidden_db_blocked(tmp_path: Path, target_name: str) -> None:
    real_db = tmp_path / target_name
    conn = sqlite3.connect(real_db)
    conn.close()

    link = tmp_path / "innocent-warehouse.sqlite"
    link.symlink_to(real_db)

    with pytest.raises(PermissionError):
        resolve_warehouse_path(link)
    with pytest.raises(PermissionError):
        open_readonly_sqlite(link)


def test_readonly_connection_rejects_writes(tmp_path: Path) -> None:
    db = tmp_path / "alpha-warehouse.sqlite"
    create_synthetic_warehouse(db, n_stocks=4, n_etfs=2, n_days=30)

    conn = open_readonly_sqlite(db)
    try:
        q_only = conn.execute("PRAGMA query_only;").fetchone()[0]
        assert q_only == 1
        with pytest.raises(sqlite3.OperationalError):
            conn.execute("DELETE FROM pit_universe_membership;")
        with pytest.raises(sqlite3.OperationalError):
            conn.execute("CREATE TABLE should_fail (x INT);")
    finally:
        conn.close()


def test_is_delisted_excluded_from_loader_and_pipeline(tmp_path: Path) -> None:
    db = tmp_path / "alpha-warehouse.sqlite"
    create_synthetic_warehouse(db, n_stocks=6, n_etfs=2, n_days=60)

    with PitWarehouseReader(db) as reader:
        dataset = reader.load_all()
        diag = reader.load_universe_diagnostics(track="krx_stock_s")

    assert "is_delisted" not in dataset.membership.columns
    assert "is_delisted" in diag.columns
    assert diag["is_delisted"].sum() > 0

    feats = build_features(dataset, track="krx_stock_s")
    assert "is_delisted" not in feats.columns

    # 외부에서 강제로 is_delisted 컬럼을 주입해도 파이프라인이 즉시 거부해야 함
    tainted_mem = dataset.membership.with_columns(pl.lit(0).alias("is_delisted"))
    tainted = replace(dataset, membership=tainted_mem)
    with pytest.raises(ValueError, match="is_delisted"):
        build_features(tainted, track="krx_stock_s")


def test_env_var_override(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    db = tmp_path / "custom-alpha.sqlite"
    create_synthetic_warehouse(db, n_stocks=4, n_etfs=2, n_days=20)
    monkeypatch.setenv("GON_ALPHA_WAREHOUSE_DB_PATH", str(db))
    assert resolve_warehouse_path(None) == db.resolve()


def test_microstructure_filters_non_positive_tick_count(tmp_path: Path) -> None:
    """CHECK 제약 없는 레거시 DB라도 tick_count <= 0 행은 로더 SQL에서 배제한다."""
    db = tmp_path / "micro-filter.sqlite"
    conn = sqlite3.connect(db)
    conn.execute(
        """
        CREATE TABLE pit_microstructure_daily (
          code TEXT, date TEXT, open30_ret REAL, vwap_dev REAL,
          cttr_mean REAL, obi_close REAL, buy_volume_ratio REAL, tick_count INTEGER
        )
        """
    )
    conn.executemany(
        "INSERT INTO pit_microstructure_daily VALUES (?, ?, 0.01, 0.0, 100.0, 0.1, 0.5, ?)",
        [("005930", "2025-01-02", 0), ("005930", "2025-01-03", -5), ("005930", "2025-01-06", 120)],
    )
    conn.commit()
    conn.close()

    with PitWarehouseReader(db) as reader:
        df = reader.load_microstructure()
    assert df.height == 1
    assert df["date"][0].isoformat() == "2025-01-06"


def test_readonly_connection_blocks_attach_database(tmp_path: Path) -> None:
    """SQLITE_LIMIT_ATTACHED=0으로 ATTACH DATABASE 우회를 차단한다."""
    db = tmp_path / "alpha-warehouse.sqlite"
    other = tmp_path / "other.sqlite"
    create_synthetic_warehouse(db, n_stocks=4, n_etfs=2, n_days=20)
    sqlite3.connect(other).close()

    conn = open_readonly_sqlite(db)
    try:
        with pytest.raises(sqlite3.OperationalError):
            conn.execute(f"ATTACH DATABASE '{other}' AS ext;")
    finally:
        conn.close()
