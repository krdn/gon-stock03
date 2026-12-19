"""읽기 전용 `alpha_factory.cli features` 단일 거래일 피처 추출 서브커맨드 회귀 테스트."""

from __future__ import annotations

import json
from pathlib import Path
import sqlite3
import statistics

import pytest

from alpha_factory import cli
from tests.conftest import create_synthetic_warehouse


def test_features_cli_extracts_single_day_pit_features_readonly(tmp_path: Path) -> None:
    """`features` 서브커맨드가 단일 거래일 PIT 피처·halted·adv60MedianWon을 정확히 산출한다."""
    db = tmp_path / "synth-warehouse.sqlite"
    create_synthetic_warehouse(db, n_stocks=6, n_etfs=2, n_days=120, seed=11)

    with cli.PitWarehouseReader(db) as reader:
        ds = reader.load_all()
    latest_date = ds.bars["date"].max().isoformat()

    # 첫 종목을 최신일 거래정지(halted=1)로 마킹하여 halted 플래그 정확성을 검증한다.
    stock_codes = sorted(
        ds.membership.filter(ds.membership["track"] == "krx_stock_s")["code"].unique().to_list()
    )
    halted_code = stock_codes[0]
    active_code = stock_codes[1]

    conn = sqlite3.connect(db)
    try:
        conn.execute(
            "UPDATE pit_daily_bars_dual SET halted = 1 WHERE code = ? AND date = ?",
            (halted_code, latest_date),
        )
        conn.commit()

        # active_code의 최근 60일 거래대금 중앙값을 직접 계산해 adv60MedianWon 정밀도 대조
        cur = conn.execute(
            """
            SELECT raw_c, raw_v, adj_c, adj_v
            FROM pit_daily_bars_dual
            WHERE code = ? AND date <= ?
            ORDER BY date DESC
            LIMIT 60
            """,
            (active_code, latest_date),
        )
        tvs: list[float] = []
        for raw_c, raw_v, adj_c, adj_v in cur.fetchall():
            if raw_c is not None and raw_v is not None and raw_c * raw_v > 0:
                tvs.append(float(raw_c) * float(raw_v))
            else:
                tvs.append(float(adj_c) * float(adj_v))
        expected_adv60 = statistics.median(tvs)
    finally:
        conn.close()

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
    assert payload["rowCount"] == len(stock_codes)

    rows_by_code = {row["code"]: row for row in payload["rows"]}
    assert rows_by_code[halted_code]["halted"] is True
    assert rows_by_code[active_code]["halted"] is False
    assert rows_by_code[active_code]["adv60MedianWon"] == pytest.approx(expected_adv60, rel=1e-9)
    assert set(rows_by_code[active_code]["features"].keys()) == set(payload["featureNames"])
    assert "is_delisted" not in rows_by_code[active_code]["features"]


def test_features_cli_strict_pit_invariance_against_future_rows(tmp_path: Path) -> None:
    """`as_of_date` 이후 미래 일봉·수급 극단값을 추가해도 당일 피처 출력이 비트 단위 불변임을 검증한다."""
    db = tmp_path / "pit-invariance.sqlite"
    create_synthetic_warehouse(db, n_stocks=6, n_etfs=2, n_days=120, seed=19)

    with cli.PitWarehouseReader(db) as reader:
        ds = reader.load_all()
    all_dates = sorted(ds.bars["date"].unique().to_list())
    as_of_iso = all_dates[-2].isoformat()
    future_iso = all_dates[-1].isoformat()

    out_before = tmp_path / "before.json"
    assert (
        cli.main(
            [
                "features",
                "--track",
                "krx_stock_s",
                "--as-of-date",
                as_of_iso,
                "--db-path",
                str(db),
                "--out",
                str(out_before),
            ]
        )
        == 0
    )

    # 미래 거래일(future_iso > as_of_iso)의 가격·거래량·수급을 극단적으로 변조
    conn = sqlite3.connect(db)
    try:
        conn.execute(
            """
            UPDATE pit_daily_bars_dual
            SET raw_c = raw_c * 9.0, adj_c = adj_c * 9.0, raw_v = raw_v * 50.0, adj_v = adj_v * 50.0
            WHERE date = ?
            """,
            (future_iso,),
        )
        conn.execute(
            """
            UPDATE pit_investor_flows
            SET foreign_net_krw = foreign_net_krw + 999999999999.0
            WHERE date = ?
            """,
            (future_iso,),
        )
        conn.commit()
    finally:
        conn.close()

    out_after = tmp_path / "after.json"
    assert (
        cli.main(
            [
                "features",
                "--track",
                "krx_stock_s",
                "--as-of-date",
                as_of_iso,
                "--db-path",
                str(db),
                "--out",
                str(out_after),
            ]
        )
        == 0
    )

    assert out_before.read_text(encoding="utf-8") == out_after.read_text(encoding="utf-8")


def test_features_cli_rejects_invalid_as_of_date(tmp_path: Path) -> None:
    """잘못된 형식(`YYYYMMDD`, 끝 개행 포함, 비유효 달력일 등)의 `--as-of-date`를 즉시 거부한다."""
    db = tmp_path / "bad-date.sqlite"
    create_synthetic_warehouse(db, n_stocks=4, n_etfs=1, n_days=40, seed=3)

    for bad_date in ("20261218", "2026-12-18\n", "not-a-date", "2026-02-30", "2026-13-01"):
        with pytest.raises(ValueError):
            cli.main(
                [
                    "features",
                    "--track",
                    "krx_stock_s",
                    "--as-of-date",
                    bad_date,
                    "--db-path",
                    str(db),
                ]
            )


def test_features_cli_matches_committed_golden_fixture_contract(tmp_path: Path) -> None:
    """실제 `alpha_factory.cli features` 출력 계약이 커밋된 TS 공용 골든 픽스처와 드리프트 없이 일치한다."""
    repo_root = Path(__file__).resolve().parents[3]
    golden_path = repo_root / "tests" / "fixtures" / "ai-alpha-daily-features-golden.json"
    assert golden_path.is_file(), f"공용 골든 픽스처가 없습니다: {golden_path}"
    golden = json.loads(golden_path.read_text(encoding="utf-8"))

    db = tmp_path / "drift-check.sqlite"
    create_synthetic_warehouse(db, n_stocks=5, n_etfs=2, n_days=120, seed=42)
    with cli.PitWarehouseReader(db) as reader:
        ds = reader.load_all()
    latest_date = ds.bars["date"].max().isoformat()

    out_file = tmp_path / "live-features.json"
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
    actual = json.loads(out_file.read_text(encoding="utf-8"))

    # 최상위 계약 키 · 스키마 · 정규화 · 피처명 전체 순서 일치 검증
    assert set(actual.keys()) == set(golden.keys())
    assert actual["schemaVersion"] == golden["schemaVersion"] == "ai-alpha-daily-features/1"
    assert actual["featureSpecVersion"] == golden["featureSpecVersion"]
    assert actual["normalize"] == golden["normalize"] == "rank"
    assert actual["track"] == golden["track"] == "krx_stock_s"
    assert actual["featureNames"] == golden["featureNames"]
    assert actual["rowCount"] == len(actual["rows"]) == golden["rowCount"]

    # 행 구조 및 값 타입 일치 검증
    golden_row_keys = set(golden["rows"][0].keys())
    expected_feat_keys = set(golden["featureNames"])
    for row in actual["rows"]:
        assert set(row.keys()) == golden_row_keys
        assert isinstance(row["code"], str) and len(row["code"]) > 0
        assert isinstance(row["halted"], bool)
        assert row["adv60MedianWon"] is None or isinstance(row["adv60MedianWon"], (int, float))
        assert isinstance(row["features"], dict)
        assert set(row["features"].keys()) == expected_feat_keys
        for val in row["features"].values():
            assert val is None or isinstance(val, (int, float))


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
