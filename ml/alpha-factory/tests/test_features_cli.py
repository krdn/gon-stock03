"""읽기 전용 `alpha_factory.cli features` 단일 거래일 피처 추출 서브커맨드 회귀 테스트."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from alpha_factory import cli
from tests.conftest import create_synthetic_warehouse


def test_features_cli_extracts_single_day_pit_features_readonly(tmp_path: Path) -> None:
    """`features` 서브커맨드가 단일 거래일 PIT 피처·halted·adv60MedianWon을 결정론 JSON으로 출력한다."""
    db = tmp_path / "synth-warehouse.sqlite"
    create_synthetic_warehouse(db, n_stocks=6, n_etfs=2, n_days=120, seed=11)

    # 최신 거래일 탐색
    with cli.PitWarehouseReader(db) as reader:
        ds = reader.load_all()
    latest_date = ds.bars["date"].max().isoformat()

    out_file = tmp_path / "daily-features.json"
    rc = cli.main(
        [
            "features",
            "--track",
            "krx_stock_s",
            "--as-of-date",
            latest_date,
            "--db-path",
            str(db),
            "--normalize",
            "rank",
            "--out",
            str(out_file),
        ]
    )
    assert rc == 0
    payload = json.loads(out_file.read_text(encoding="utf-8"))
    assert payload["schemaVersion"] == "ai-alpha-daily-features/1"
    assert payload["asOfDate"] == latest_date
    assert payload["track"] == "krx_stock_s"
    assert payload["normalize"] == "rank"
    assert payload["rowCount"] == len(payload["rows"])
    assert payload["rowCount"] > 0

    first = payload["rows"][0]
    assert isinstance(first["code"], str) and len(first["code"]) > 0
    assert isinstance(first["halted"], bool)
    assert first["adv60MedianWon"] is None or first["adv60MedianWon"] >= 0.0
    assert set(first["features"].keys()) == set(payload["featureNames"])
    assert "is_delisted" not in first["features"]


def test_features_cli_blocks_operational_live_sqlite(tmp_path: Path) -> None:
    """`features` 서브커맨드는 운영 라이브 SQLite(workspace.sqlite 등)를 즉시 거부한다."""
    forbidden = tmp_path / "workspace.sqlite"
    forbidden.write_bytes(b"")
    with pytest.raises(PermissionError):
        cli.main(
            [
                "features",
                "--track",
                "krx_stock_s",
                "--as-of-date",
                "2026-12-18",
                "--db-path",
                str(forbidden),
            ]
        )
