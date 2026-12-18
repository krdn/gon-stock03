"""읽기 전용 Point-in-Time(PIT) 웨어하우스 로더 및 안전 가드."""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal, ROUND_HALF_UP
import hashlib
import json
import math
import os
from pathlib import Path
import sqlite3
from typing import Literal
from urllib.parse import quote

import polars as pl

TrackName = Literal["krx_stock_s", "krx_etf_e"]
VALID_TRACKS: tuple[TrackName, ...] = ("krx_stock_s", "krx_etf_e")

DEFAULT_WAREHOUSE_DB_PATH = Path("~/.local/share/gon-stock03/data/alpha-warehouse.sqlite")
WAREHOUSE_ENV_VAR = "GON_ALPHA_WAREHOUSE_DB_PATH"

_FORBIDDEN_BASENAMES: tuple[str, ...] = (
    "workspace.sqlite",
    "research.sqlite",
    "kis-ipc.sqlite",
    "account-leases.sqlite",
)
_SQLITE_SIDE_SUFFIXES: tuple[str, ...] = ("", "-wal", "-shm", "-journal")

FORBIDDEN_DB_FILENAMES: frozenset[str] = frozenset(
    f"{base}{suffix}".lower()
    for base in _FORBIDDEN_BASENAMES
    for suffix in _SQLITE_SIDE_SUFFIXES
)

# 현재 시점 정적 플래그 등 미래 정보를 담는 컬럼(피처 입력/출력 절대 금지)
FORBIDDEN_FEATURE_COLUMNS: frozenset[str] = frozenset({"is_delisted"})


@dataclass(frozen=True)
class PitWarehouseData:
    """PIT 웨어하우스에서 적재한 읽기 전용 테이블 번들(진단 컬럼 제외)."""

    membership: pl.DataFrame
    bars: pl.DataFrame
    flows: pl.DataFrame
    fundamentals: pl.DataFrame
    macro: pl.DataFrame
    etf_graph: pl.DataFrame
    microstructure: pl.DataFrame


def resolve_warehouse_path(db_path: str | os.PathLike[str] | None = None) -> Path:
    """웨어하우스 경로를 해석하고 운영 SQLite 접근을 물리 차단한다.

    raw 경로명과 심볼릭 링크를 끝까지 따라간 최종 경로명 모두를 검사한다.
    """
    if db_path is None:
        env_val = os.environ.get(WAREHOUSE_ENV_VAR, "").strip()
        candidate = Path(env_val) if env_val else DEFAULT_WAREHOUSE_DB_PATH
    else:
        candidate = Path(db_path)

    expanded = candidate.expanduser()
    raw_name = expanded.name.lower()
    if raw_name in FORBIDDEN_DB_FILENAMES:
        raise PermissionError(
            f"운영 SQLite 파일({expanded.name})은 alpha-factory에서 열 수 없습니다."
        )

    # 심볼릭 링크 우회 차단 (대상 미존재라도 resolve(strict=False)로 먼저 이름 검증)
    resolved = expanded.resolve(strict=False)
    if resolved.name.lower() in FORBIDDEN_DB_FILENAMES:
        raise PermissionError(
            f"심볼릭 링크 대상({resolved.name})이 운영 SQLite이므로 열 수 없습니다."
        )

    if not resolved.exists():
        raise FileNotFoundError(f"PIT 웨어하우스 DB를 찾을 수 없습니다: {resolved}")
    if not resolved.is_file():
        raise ValueError(f"PIT 웨어하우스 경로가 일반 파일이 아닙니다: {resolved}")

    return resolved


def open_readonly_sqlite(db_path: str | os.PathLike[str] | None = None) -> sqlite3.Connection:
    """안전 가드를 통과한 SQLite 파일을 읽기 전용 URI 모드로 연다.

    `PRAGMA query_only = ON`과 함께 `SQLITE_LIMIT_ATTACHED = 0`을 적용해
    연결 내부에서 `ATTACH DATABASE`로 운영 SQLite를 우회 첨부하는 경로를 차단한다.
    """
    resolved = resolve_warehouse_path(db_path)
    uri_path = quote(str(resolved), safe="/:")
    conn = sqlite3.connect(f"file:{uri_path}?mode=ro", uri=True)
    try:
        conn.execute("PRAGMA query_only = ON;")
        if hasattr(sqlite3, "SQLITE_LIMIT_ATTACHED"):
            conn.setlimit(sqlite3.SQLITE_LIMIT_ATTACHED, 0)
    except Exception:
        conn.close()
        raise
    return conn


def _rows_to_frame(
    rows: list[tuple[object, ...]],
    schema: dict[str, pl.DataType],
) -> pl.DataFrame:
    """SQLite 튜플 행 목록을 명시적 스키마의 Polars DataFrame으로 변환한다."""
    if not rows:
        return pl.DataFrame(
            {col: pl.Series(col, [], dtype=dtype) for col, dtype in schema.items()}
        )
    return pl.DataFrame(rows, schema=schema, orient="row")


def date_str_to_quarter(date_str: str) -> str:
    """YYYY-MM-DD 문자열을 YYYYQ[1-4] 분기 키로 변환한다.

    계약(`as_of_quarter`):
        `pit_universe_membership.as_of_quarter`는 해당 분기 시작 시점에 확정된
        유니버스 스냅샷을 뜻하며, 분기 말(e.g. `03-31`)이 아니라 분기 구간 전체에
        대응한다. 따라서 `as_of_date = T`일 때 `as_of_quarter <= date_str_to_quarter(T)`로
        조회하며, 파이프라인 패널 조인도 거래일의 분기 키와 정확 일치 매칭한다.
    """
    year = date_str[:4]
    month = int(date_str[5:7])
    quarter = (month - 1) // 3 + 1
    return f"{year}Q{quarter}"


def _validate_date_arg(as_of_date: str | None) -> str | None:
    if as_of_date is None:
        return None
    if len(as_of_date) != 10 or as_of_date[4] != "-" or as_of_date[7] != "-":
        raise ValueError(f"날짜 형식은 YYYY-MM-DD여야 합니다: {as_of_date!r}")
    return as_of_date


class PitWarehouseReader:
    """`alpha-warehouse.sqlite` 읽기 전용 PIT 어댑터."""

    def __init__(self, db_path: str | os.PathLike[str] | None = None) -> None:
        self._path = resolve_warehouse_path(db_path)
        self._conn: sqlite3.Connection | None = None

    @property
    def path(self) -> Path:
        return self._path

    def _get_conn(self) -> sqlite3.Connection:
        if self._conn is None:
            self._conn = open_readonly_sqlite(self._path)
        return self._conn

    def close(self) -> None:
        if self._conn is not None:
            self._conn.close()
            self._conn = None

    def __enter__(self) -> PitWarehouseReader:
        self._get_conn()
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        self.close()

    def load_universe_membership(
        self,
        *,
        track: TrackName | None = None,
        as_of_date: str | None = None,
    ) -> pl.DataFrame:
        """분기별 유니버스 멤버십을 적재한다(`is_delisted` 물리 제외)."""
        cutoff = _validate_date_arg(as_of_date)
        clauses: list[str] = []
        params: list[object] = []
        if track is not None:
            if track not in VALID_TRACKS:
                raise ValueError(f"지원하지 않는 트랙입니다: {track!r}")
            clauses.append("track = ?")
            params.append(track)
        if cutoff is not None:
            clauses.append("as_of_quarter <= ?")
            params.append(date_str_to_quarter(cutoff))

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = (
            "SELECT as_of_quarter, code, track, adv20_krw, market_cap "
            f"FROM pit_universe_membership {where_sql} "
            "ORDER BY as_of_quarter ASC, code ASC"
        )
        rows = self._get_conn().execute(sql, params).fetchall()
        schema: dict[str, pl.DataType] = {
            "as_of_quarter": pl.String,
            "code": pl.String,
            "track": pl.String,
            "adv20_krw": pl.Float64,
            "market_cap": pl.Float64,
        }
        return _rows_to_frame(rows, schema)

    def load_universe_diagnostics(
        self,
        *,
        track: TrackName | None = None,
    ) -> pl.DataFrame:
        """진단 전용 메타데이터(`is_delisted` 포함)를 반환한다.

        주의: `is_delisted`는 현재 시점 정적 플래그(미래 정보)이므로
        절대 피처 파이프라인 입력으로 전달하지 말 것.
        """
        clauses: list[str] = []
        params: list[object] = []
        if track is not None:
            if track not in VALID_TRACKS:
                raise ValueError(f"지원하지 않는 트랙입니다: {track!r}")
            clauses.append("track = ?")
            params.append(track)
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = (
            "SELECT as_of_quarter, code, track, is_delisted "
            f"FROM pit_universe_membership {where_sql} "
            "ORDER BY as_of_quarter ASC, code ASC"
        )
        rows = self._get_conn().execute(sql, params).fetchall()
        schema: dict[str, pl.DataType] = {
            "as_of_quarter": pl.String,
            "code": pl.String,
            "track": pl.String,
            "is_delisted": pl.Int64,
        }
        return _rows_to_frame(rows, schema)

    def load_daily_bars(self, *, as_of_date: str | None = None) -> pl.DataFrame:
        """이중(raw+adj) 일봉을 적재한다."""
        cutoff = _validate_date_arg(as_of_date)
        where_sql = "WHERE date <= ?" if cutoff is not None else ""
        params: list[object] = [cutoff] if cutoff is not None else []
        sql = (
            "SELECT code, date, raw_o, raw_h, raw_l, raw_c, raw_v, "
            "adj_o, adj_h, adj_l, adj_c, adj_v, adj_factor, halted "
            f"FROM pit_daily_bars_dual {where_sql} "
            "ORDER BY code ASC, date ASC"
        )
        rows = self._get_conn().execute(sql, params).fetchall()
        schema: dict[str, pl.DataType] = {
            "code": pl.String,
            "date": pl.String,
            "raw_o": pl.Float64,
            "raw_h": pl.Float64,
            "raw_l": pl.Float64,
            "raw_c": pl.Float64,
            "raw_v": pl.Float64,
            "adj_o": pl.Float64,
            "adj_h": pl.Float64,
            "adj_l": pl.Float64,
            "adj_c": pl.Float64,
            "adj_v": pl.Float64,
            "adj_factor": pl.Float64,
            "halted": pl.Int64,
        }
        df = _rows_to_frame(rows, schema)
        return df.with_columns(pl.col("date").str.to_date("%Y-%m-%d"))

    def load_investor_flows(self, *, as_of_date: str | None = None) -> pl.DataFrame:
        """투자자별 순매수 수급을 적재한다."""
        cutoff = _validate_date_arg(as_of_date)
        where_sql = "WHERE date <= ?" if cutoff is not None else ""
        params: list[object] = [cutoff] if cutoff is not None else []
        sql = (
            "SELECT code, date, foreign_net_krw, inst_net_krw, pension_net_krw, "
            "retail_net_krw, program_net_krw, foreign_exhaust_pct "
            f"FROM pit_investor_flows {where_sql} "
            "ORDER BY code ASC, date ASC"
        )
        rows = self._get_conn().execute(sql, params).fetchall()
        schema: dict[str, pl.DataType] = {
            "code": pl.String,
            "date": pl.String,
            "foreign_net_krw": pl.Float64,
            "inst_net_krw": pl.Float64,
            "pension_net_krw": pl.Float64,
            "retail_net_krw": pl.Float64,
            "program_net_krw": pl.Float64,
            "foreign_exhaust_pct": pl.Float64,
        }
        df = _rows_to_frame(rows, schema)
        return df.with_columns(pl.col("date").str.to_date("%Y-%m-%d"))

    def load_fundamentals(self, *, as_of_date: str | None = None) -> pl.DataFrame:
        """PIT 재무제표를 적재한다(`filing_date < as_of_date` 엄격 강제)."""
        cutoff = _validate_date_arg(as_of_date)
        where_sql = "WHERE filing_date < ?" if cutoff is not None else ""
        params: list[object] = [cutoff] if cutoff is not None else []
        sql = (
            "SELECT code, filing_date, fiscal_period, per, pbr, roe, "
            "eps_growth, revenue_growth "
            f"FROM pit_fundamentals {where_sql} "
            "ORDER BY code ASC, filing_date ASC, fiscal_period ASC"
        )
        rows = self._get_conn().execute(sql, params).fetchall()
        schema: dict[str, pl.DataType] = {
            "code": pl.String,
            "filing_date": pl.String,
            "fiscal_period": pl.String,
            "per": pl.Float64,
            "pbr": pl.Float64,
            "roe": pl.Float64,
            "eps_growth": pl.Float64,
            "revenue_growth": pl.Float64,
        }
        df = _rows_to_frame(rows, schema)
        return df.with_columns(pl.col("filing_date").str.to_date("%Y-%m-%d"))

    def load_macro(self, *, as_of_date: str | None = None) -> pl.DataFrame:
        """PIT 거시 시계열을 적재한다(`available_date <= as_of_date`).

        지연 계약(`available_date`):
            미국·글로벌 거시 지표(`SP500`, `NASDAQCOM`, `VIXCLS`, `DGS10`, `DEXKOUS`)의
            `available_date`는 KRX 거래일 기준 실제로 관측 가능한 최초 KST 일자를
            이미 인코딩한다(예: 미국 증시 종가/VIX는 익일 KST 개장 전, `DGS10`은 `T-2`
            공표 지연, `DEXKOUS`는 Fed H.10 주간 일괄 공개일). 따라서 로더와 피처
            파이프라인은 관측일(`date`)이 아닌 `available_date <= as_of_date`로만 절단한다.
        """
        cutoff = _validate_date_arg(as_of_date)
        where_sql = "WHERE available_date <= ?" if cutoff is not None else ""
        params: list[object] = [cutoff] if cutoff is not None else []
        sql = (
            "SELECT series_id, date, available_date, value "
            f"FROM pit_macro_daily {where_sql} "
            "ORDER BY series_id ASC, available_date ASC, date ASC"
        )
        rows = self._get_conn().execute(sql, params).fetchall()
        schema: dict[str, pl.DataType] = {
            "series_id": pl.String,
            "date": pl.String,
            "available_date": pl.String,
            "value": pl.Float64,
        }
        df = _rows_to_frame(rows, schema)
        return df.with_columns(
            pl.col("date").str.to_date("%Y-%m-%d"),
            pl.col("available_date").str.to_date("%Y-%m-%d"),
        )

    def load_etf_graph(self, *, as_of_date: str | None = None) -> pl.DataFrame:
        """PIT ETF 구성종목 그래프를 적재한다(`as_of_date <= T`)."""
        cutoff = _validate_date_arg(as_of_date)
        where_sql = "WHERE as_of_date <= ?" if cutoff is not None else ""
        params: list[object] = [cutoff] if cutoff is not None else []
        sql = (
            "SELECT as_of_date, etf_code, constituent_code, weight "
            f"FROM pit_etf_graph {where_sql} "
            "ORDER BY as_of_date ASC, etf_code ASC, constituent_code ASC"
        )
        rows = self._get_conn().execute(sql, params).fetchall()
        schema: dict[str, pl.DataType] = {
            "as_of_date": pl.String,
            "etf_code": pl.String,
            "constituent_code": pl.String,
            "weight": pl.Float64,
        }
        df = _rows_to_frame(rows, schema)
        return df.with_columns(pl.col("as_of_date").str.to_date("%Y-%m-%d"))

    def load_microstructure(self, *, as_of_date: str | None = None) -> pl.DataFrame:
        """장중 미시구조 요약을 적재한다(`tick_count > 0` 및 `date <= T`)."""
        cutoff = _validate_date_arg(as_of_date)
        clauses = ["tick_count > 0"]
        params: list[object] = []
        if cutoff is not None:
            clauses.append("date <= ?")
            params.append(cutoff)
        sql = (
            "SELECT code, date, open30_ret, vwap_dev, cttr_mean, "
            "obi_close, buy_volume_ratio "
            f"FROM pit_microstructure_daily WHERE {' AND '.join(clauses)} "
            "ORDER BY code ASC, date ASC"
        )
        rows = self._get_conn().execute(sql, params).fetchall()
        schema: dict[str, pl.DataType] = {
            "code": pl.String,
            "date": pl.String,
            "open30_ret": pl.Float64,
            "vwap_dev": pl.Float64,
            "cttr_mean": pl.Float64,
            "obi_close": pl.Float64,
            "buy_volume_ratio": pl.Float64,
        }
        df = _rows_to_frame(rows, schema)
        return df.with_columns(pl.col("date").str.to_date("%Y-%m-%d"))

    def load_all(self, *, as_of_date: str | None = None) -> PitWarehouseData:
        """7개 PIT 테이블을 일괄 적재한다(`is_delisted` 물리 제외)."""
        cutoff = _validate_date_arg(as_of_date)
        return PitWarehouseData(
            membership=self.load_universe_membership(as_of_date=cutoff),
            bars=self.load_daily_bars(as_of_date=cutoff),
            flows=self.load_investor_flows(as_of_date=cutoff),
            fundamentals=self.load_fundamentals(as_of_date=cutoff),
            macro=self.load_macro(as_of_date=cutoff),
            etf_graph=self.load_etf_graph(as_of_date=cutoff),
            microstructure=self.load_microstructure(as_of_date=cutoff),
        )

    def compute_dataset_digest(self) -> str:
        """7개 PIT 테이블의 정규 정렬 스트림에 대한 SHA-256 `datasetDigest`를 계산한다.

        `server/research/alpha-warehouse-store.ts`의 `computeDatasetDigest()` 계약
        (`alpha-warehouse-digest-v1`)과 동일한 형식을 사용한다.
        """
        conn = self._get_conn()
        digest = hashlib.sha256()
        digest.update(b"alpha-warehouse-digest-v1\n")

        specs: tuple[tuple[str, tuple[str, ...], str, str], ...] = (
            (
                "pit_universe_membership",
                ("as_of_quarter", "code", "track", "adv20_krw", "market_cap", "is_delisted"),
                "",
                "ORDER BY as_of_quarter ASC, code ASC",
            ),
            (
                "pit_daily_bars_dual",
                (
                    "code", "date", "raw_o", "raw_h", "raw_l", "raw_c", "raw_v",
                    "adj_o", "adj_h", "adj_l", "adj_c", "adj_v", "adj_factor",
                    "halted", "source",
                ),
                "",
                "ORDER BY code ASC, date ASC",
            ),
            (
                "pit_investor_flows",
                (
                    "code", "date", "foreign_net_krw", "inst_net_krw", "pension_net_krw",
                    "retail_net_krw", "program_net_krw", "foreign_exhaust_pct", "source",
                ),
                "",
                "ORDER BY code ASC, date ASC",
            ),
            (
                "pit_fundamentals",
                (
                    "code", "filing_date", "fiscal_period", "per", "pbr", "roe",
                    "eps_growth", "revenue_growth", "source",
                ),
                "",
                "ORDER BY code ASC, filing_date ASC, fiscal_period ASC",
            ),
            (
                "pit_macro_daily",
                ("series_id", "date", "available_date", "value", "source"),
                "",
                "ORDER BY series_id ASC, date ASC",
            ),
            (
                "pit_etf_graph",
                ("as_of_date", "etf_code", "constituent_code", "weight", "source"),
                "",
                "ORDER BY as_of_date ASC, etf_code ASC, constituent_code ASC",
            ),
            (
                "pit_microstructure_daily",
                (
                    "code", "date", "open30_ret", "vwap_dev", "cttr_mean", "obi_close",
                    "buy_volume_ratio", "tick_count", "orderbook_sample_count",
                ),
                "WHERE tick_count > 0",
                "ORDER BY code ASC, date ASC",
            ),
        )

        for table_name, cols, where_sql, order_sql in specs:
            existing_cols = {
                str(r[1]) for r in conn.execute(f"PRAGMA table_info({table_name})").fetchall()
            }
            select_parts = [c if c in existing_cols else f"NULL AS {c}" for c in cols]
            sql = f"SELECT {', '.join(select_parts)} FROM {table_name} {where_sql} {order_sql}"
            digest.update(f"#table:{table_name}\n".encode("utf-8"))
            cur = conn.execute(sql)
            while True:
                batch = cur.fetchmany(5000)
                if not batch:
                    break
                lines = ["|".join(_canonical_digest_scalar(v) for v in row) for row in batch]
                digest.update(("\n".join(lines) + "\n").encode("utf-8"))

        return digest.hexdigest()


def _canonical_digest_scalar(val: object) -> str:
    """JS `canonicalDigestScalar`와 동일한 정규 스칼라 문자열로 직렬화한다."""
    if val is None:
        return "null"
    if isinstance(val, bool):
        return "true" if val else "false"
    if isinstance(val, int):
        return str(val)
    if isinstance(val, float):
        if not math.isfinite(val):
            return "null"
        if val == 0.0:
            return "0"
        if val.is_integer():
            return str(int(val))
        # JS Number.prototype.toPrecision(12) 호환 (일반 지수 표기 구간)
        return _js_to_precision(val, 12)
    return json.dumps(str(val), ensure_ascii=False)


def _js_to_precision(val: float, precision: int) -> str:
    """ECMA-262 `Number.prototype.toPrecision(p)`(ROUND_HALF_UP)를 정확히 재현한다."""
    sign = "-" if val < 0 else ""
    d = Decimal.from_float(abs(val))
    exp = d.adjusted()
    q_exp = exp - (precision - 1)
    rounded = d.quantize(Decimal(1).scaleb(q_exp), rounding=ROUND_HALF_UP)
    # 반올림으로 자릿수가 올라간 경우(예: 9.999... -> 10.00...) 재조정
    if rounded.adjusted() != exp:
        exp = rounded.adjusted()
        q_exp = exp - (precision - 1)
        rounded = d.quantize(Decimal(1).scaleb(q_exp), rounding=ROUND_HALF_UP)

    if exp < -6 or exp >= precision:
        # 정확히 precision자리 가수 구성
        digits = "".join(str(x) for x in rounded.as_tuple().digits).rjust(precision, "0")[:precision]
        mant = digits[0] + (f".{digits[1:]}" if precision > 1 else "")
        e_sign = "+" if exp >= 0 else "-"
        return f"{sign}{mant}e{e_sign}{abs(exp)}"
    return f"{sign}{rounded:f}"
