"""합성 PIT 웨어하우스 SQLite 픽스처 헬퍼."""

from __future__ import annotations

import datetime as dt
from pathlib import Path
import sqlite3

import numpy as np

from alpha_factory.data import date_str_to_quarter

SCHEMA_SQL = """
CREATE TABLE pit_universe_membership (
  as_of_quarter TEXT NOT NULL,
  code TEXT NOT NULL,
  track TEXT NOT NULL CHECK (track IN ('krx_stock_s', 'krx_etf_e')),
  adv20_krw REAL,
  market_cap REAL,
  is_delisted INTEGER NOT NULL DEFAULT 0 CHECK (is_delisted IN (0, 1)),
  PRIMARY KEY (as_of_quarter, code)
);
CREATE TABLE pit_daily_bars_dual (
  code TEXT NOT NULL,
  date TEXT NOT NULL,
  raw_o REAL,
  raw_h REAL,
  raw_l REAL,
  raw_c REAL,
  raw_v REAL,
  adj_o REAL NOT NULL,
  adj_h REAL NOT NULL,
  adj_l REAL NOT NULL,
  adj_c REAL NOT NULL,
  adj_v REAL NOT NULL,
  adj_factor REAL,
  halted INTEGER NOT NULL DEFAULT 0 CHECK (halted IN (0, 1)),
  source TEXT NOT NULL,
  PRIMARY KEY (code, date)
);
CREATE TABLE pit_investor_flows (
  code TEXT NOT NULL,
  date TEXT NOT NULL,
  foreign_net_krw REAL,
  inst_net_krw REAL,
  pension_net_krw REAL,
  retail_net_krw REAL,
  program_net_krw REAL,
  foreign_exhaust_pct REAL,
  source TEXT NOT NULL,
  PRIMARY KEY (code, date)
);
CREATE TABLE pit_fundamentals (
  code TEXT NOT NULL,
  filing_date TEXT NOT NULL,
  fiscal_period TEXT NOT NULL,
  per REAL,
  pbr REAL,
  roe REAL,
  eps_growth REAL,
  revenue_growth REAL,
  source TEXT NOT NULL,
  PRIMARY KEY (code, filing_date, fiscal_period)
);
CREATE TABLE pit_macro_daily (
  date TEXT NOT NULL,
  available_date TEXT NOT NULL,
  series_id TEXT NOT NULL,
  value REAL NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (series_id, date)
);
CREATE TABLE pit_etf_graph (
  as_of_date TEXT NOT NULL,
  etf_code TEXT NOT NULL,
  constituent_code TEXT NOT NULL,
  weight REAL NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (as_of_date, etf_code, constituent_code)
);
CREATE TABLE pit_microstructure_daily (
  code TEXT NOT NULL,
  date TEXT NOT NULL,
  open30_ret REAL,
  vwap_dev REAL,
  cttr_mean REAL,
  obi_close REAL,
  buy_volume_ratio REAL,
  tick_count INTEGER NOT NULL CHECK (tick_count > 0),
  orderbook_sample_count INTEGER NOT NULL DEFAULT 0 CHECK (orderbook_sample_count >= 0),
  PRIMARY KEY (code, date)
);
"""


def generate_weekdays(start: dt.date, count: int) -> list[dt.date]:
    days: list[dt.date] = []
    cur = start
    while len(days) < count:
        if cur.weekday() < 5:
            days.append(cur)
        cur += dt.timedelta(days=1)
    return days


def create_synthetic_warehouse(
    db_path: Path,
    *,
    n_stocks: int = 12,
    n_etfs: int = 4,
    n_days: int = 380,
    seed: int = 42,
    include_fundamentals: bool = True,
    include_micro: bool = True,
    include_etf_graph: bool = True,
) -> tuple[list[str], list[str], list[str]]:
    """전체 7개 PIT 테이블이 채워진 결정론적 합성 웨어하우스를 생성한다.

    Returns:
        `(dates_iso, stock_codes, etf_codes)`
    """
    rng = np.random.default_rng(seed)
    dates = generate_weekdays(dt.date(2024, 1, 2), n_days)
    dates_iso = [d.isoformat() for d in dates]
    stock_codes = [f"S{i:05d}" for i in range(n_stocks)]
    etf_codes = [f"E{i:05d}" for i in range(n_etfs)]
    all_codes = stock_codes + etf_codes

    conn = sqlite3.connect(db_path)
    conn.executescript(SCHEMA_SQL)

    quarters = sorted({date_str_to_quarter(d) for d in dates_iso})
    mem_rows = []
    for q in quarters:
        for idx, c in enumerate(stock_codes):
            # 마지막 1종목을 is_delisted=1로 표시해 정적 플래그 격리 검증
            is_del = 1 if idx == n_stocks - 1 else 0
            mem_rows.append((q, c, "krx_stock_s", 5e9, 1e12, is_del))
        for c in etf_codes:
            mem_rows.append((q, c, "krx_etf_e", 2e9, None, 0))
    conn.executemany(
        "INSERT INTO pit_universe_membership VALUES (?, ?, ?, ?, ?, ?)",
        mem_rows,
    )

    bar_rows = []
    flow_rows = []
    micro_rows = []
    for ci, code in enumerate(all_codes):
        price = 50_000.0 + ci * 3_500.0
        exhaust = 20.0 + (ci % 15) * 2.0
        for ti, d_str in enumerate(dates_iso):
            # 1개 종목에 1일간 거래정지 삽입 (adj_o=h=l=0.0 실제 DB 패턴 재현)
            is_halted = 1 if (ci == 2 and ti == 150) else 0
            if is_halted:
                bar_rows.append(
                    (code, d_str, 0.0, 0.0, 0.0, price, 0.0, 0.0, 0.0, 0.0, price, 0.0, 1.0, 1, "syn")
                )
            else:
                gap = float(rng.normal(0.0002, 0.008))
                intraday = float(rng.normal(0.0003, 0.014))
                o = max(100.0, price * (1.0 + gap))
                c = max(100.0, o * (1.0 + intraday))
                spread_h = abs(float(rng.normal(0.006, 0.004)))
                spread_l = abs(float(rng.normal(0.006, 0.004)))
                h = max(o, c) * (1.0 + spread_h)
                l_ = min(o, c) * max(0.5, 1.0 - spread_l)
                vol = float(rng.lognormal(11.5, 0.4))
                bar_rows.append(
                    (code, d_str, o, h, l_, c, vol, o, h, l_, c, vol, 1.0, 0, "syn")
                )
                price = c

            tv = max(price * 100_000.0, 1e9)
            f_net = float(rng.normal(0.0, 0.08 * tv))
            i_net = float(rng.normal(0.0, 0.06 * tv))
            p_net = float(rng.normal(0.0, 0.02 * tv))
            r_net = -(f_net + i_net + p_net) + float(rng.normal(0.0, 0.01 * tv))
            pr_net = float(rng.normal(0.0, 0.03 * tv))
            exhaust = float(np.clip(exhaust + rng.normal(0.0, 0.25), 0.0, 100.0))
            flow_rows.append((code, d_str, f_net, i_net, p_net, r_net, pr_net, exhaust, "syn"))

            if include_micro:
                micro_rows.append(
                    (
                        code,
                        d_str,
                        float(rng.normal(0.0, 0.01)),
                        float(rng.normal(0.0, 0.005)),
                        float(rng.uniform(60.0, 150.0)),
                        float(rng.uniform(-0.8, 0.8)),
                        float(rng.uniform(0.2, 0.8)),
                        int(rng.integers(50, 5000)),
                        int(rng.integers(10, 500)),
                    )
                )

    conn.executemany(
        "INSERT INTO pit_daily_bars_dual VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        bar_rows,
    )
    conn.executemany(
        "INSERT INTO pit_investor_flows VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        flow_rows,
    )
    if include_micro:
        conn.executemany(
            "INSERT INTO pit_microstructure_daily VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            micro_rows,
        )

    if include_fundamentals:
        fund_rows = []
        # 분기별 공시일 (대략 40일 간격)
        filing_indices = [20, 85, 150, 215, 280, 340]
        for ci, code in enumerate(stock_codes):
            for fi_idx, ti in enumerate(filing_indices):
                if ti >= n_days:
                    continue
                fund_rows.append(
                    (
                        code,
                        dates_iso[ti],
                        f"2024P{fi_idx}",
                        float(rng.uniform(6.0, 25.0)),
                        float(rng.uniform(0.4, 3.5)),
                        float(rng.uniform(0.02, 0.25)),
                        float(rng.normal(0.08, 0.15)),
                        float(rng.normal(0.05, 0.10)),
                        "syn",
                    )
                )
        conn.executemany(
            "INSERT INTO pit_fundamentals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            fund_rows,
        )

    # 거시 시계열 (DEXKOUS는 Fed H.10 주간 일괄 공개 중복 available_date 재현)
    macro_specs = [
        ("SP500", 4800.0, 0.008, 1),
        ("NASDAQCOM", 15000.0, 0.011, 1),
        ("VIXCLS", 15.0, 0.04, 1),
        ("DGS10", 4.1, 0.012, 2),
        ("DEXKOUS", 1320.0, 0.005, 0),  # 주간 일괄 공개
    ]
    macro_rows = []
    # 거래일보다 앞선 워밍업 30일 포함
    macro_dates = generate_weekdays(dt.date(2023, 11, 20), n_days + 30)
    for series_id, init_val, vol, lag_days in macro_specs:
        val = init_val
        for d in macro_dates:
            val = max(0.1, val * (1.0 + float(rng.normal(0.0001, vol))))
            if series_id == "DEXKOUS":
                # 다음 주 화요일에 직전 주 일괄 공개
                days_to_next_tue = (8 - d.weekday()) % 7
                if days_to_next_tue == 0:
                    days_to_next_tue = 7
                avail = d + dt.timedelta(days=days_to_next_tue)
            else:
                avail = d + dt.timedelta(days=lag_days)
            macro_rows.append((d.isoformat(), avail.isoformat(), series_id, val, "syn"))
    conn.executemany(
        "INSERT INTO pit_macro_daily VALUES (?, ?, ?, ?, ?)",
        macro_rows,
    )

    if include_etf_graph and n_stocks >= 4:
        snap_indices = [100, 240]
        graph_rows = []
        for si in snap_indices:
            if si >= n_days:
                continue
            s_date = dates_iso[si]
            # 2개 ETF가 겹치는 구성종목 보유
            g1 = stock_codes[: min(8, n_stocks)]
            w1 = rng.dirichlet(np.ones(len(g1)))
            for c, w in zip(g1, w1, strict=True):
                graph_rows.append((s_date, etf_codes[0], c, float(w), "syn"))
            if n_etfs >= 2:
                g2 = stock_codes[4:]
                if len(g2) >= 2:
                    w2 = rng.dirichlet(np.ones(len(g2)))
                    for c, w in zip(g2, w2, strict=True):
                        graph_rows.append((s_date, etf_codes[1], c, float(w), "syn"))
        conn.executemany(
            "INSERT INTO pit_etf_graph VALUES (?, ?, ?, ?, ?)",
            graph_rows,
        )

    conn.commit()
    conn.close()
    return dates_iso, stock_codes, etf_codes
