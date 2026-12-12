"""Persistent snapshot comparison for the BrsApi all-symbols feed."""

import json
import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone, timedelta
from pathlib import Path
from statistics import median
from app.domain.flow_detector import detect_flow
from app.domain.instruments import metadata
from app.domain.numbers import nonnegative_sum, number
from app.domain.trading_metrics import add_trading_metrics


TEHRAN = timezone(timedelta(hours=3, minutes=30))
COUNTERS = (
    "tvol", "tval", "tno", "Buy_CountI", "Buy_CountN", "Sell_CountI",
    "Sell_CountN", "Buy_I_Volume", "Buy_N_Volume", "Sell_I_Volume", "Sell_N_Volume",
)


@dataclass
class Settings:
    """Shared minimums plus baseline settings used by the legacy monitor."""
    history_size: int = 20
    warmup: int = 5
    volume_multiple: float = 3.0
    min_volume: int = 1000
    min_value: float = 100_000_000  # Rial, over the observed interval
    price_move_pct: float = 0.2
    max_gap_seconds: float = 120
    max_age_seconds: float = 300


def source_seconds(value):
    """Convert provider HH:MM:SS to seconds without inventing a trading date."""
    try:
        parsed = datetime.strptime(value, "%H:%M:%S")
        return parsed.hour * 3600 + parsed.minute * 60 + parsed.second
    except (TypeError, ValueError):
        return None


def validate_payload(rows):
    """Reject empty feeds, malformed symbol identifiers and duplicate symbols."""
    if not isinstance(rows, list) or not rows:
        raise ValueError("Expected a non-empty list of symbol records from the API.")
    seen = set()
    for row in rows:
        if (not isinstance(row, dict) or isinstance(row.get('id'),bool)
                or not str(row.get('id','')).isdigit() or int(row['id'])<=0
                or not isinstance(row.get('l18'),str) or not row['l18'].strip()):
            raise ValueError("API symbol record has no valid id.")
        symbol_id = str(row["id"])
        if symbol_id in seen:
            raise ValueError("API response contains duplicate symbol ids.")
        seen.add(symbol_id)


def decode_json(data):
    """Decode JSON while rejecting nonstandard NaN and Infinity constants."""
    def reject(value):
        raise ValueError('Response contains a non-finite JSON number.')
    return json.loads(data,parse_constant=reject)


def analyze(row, previous, now, settings):
    """Use provider time for rates; wall time only for freshness/day boundaries."""
    now = now.astimezone(TEHRAN)
    day = now.date().isoformat()
    seconds = source_seconds(row.get("time"))
    price = number(row, "pl")
    low, high = number(row, "tmin"), number(row, "tmax")
    counters = {key: number(row, key) for key in COUNTERS}
    book_values = [number(row, f"{side}{i}") for side in ("qd", "qo") for i in range(1, 6)]
    bid = nonnegative_sum(book_values[:5])
    ask = nonnegative_sum(book_values[5:])
    book_total = bid + ask if bid is not None and ask is not None else 0
    metric = {
        **metadata(row),
        "id": str(row["id"]), "symbol": row.get("l18"), "isin": row.get("isin"),
        "total_shares": number(row, "z"),
        "source_time": row.get("time"), "last_price": price,
        "previous_close": number(row, "py"), "closing_price": number(row, "pc"),
        "daily_change_pct": number(row, "plp"),
        "allowed_min": low, "allowed_max": high,
        "cumulative": counters, "delta": None, "interval_seconds": None,
        "price_change_pct": None, "volume_per_second": None,
        "baseline_volume_per_second": None, "volume_multiple": None,
        "baseline_samples": 0, "retail_net_volume": None,
        "retail_net_value_estimate_rial": None,
        "book_bid_volume": bid, "book_ask_volume": ask,
        "book_imbalance": (bid - ask) / book_total if book_total else None,
        "direction": "unknown", "alert": None, "status": "baseline", "warnings": [],
    }
    state = {"day": day, "seconds": seconds, "row": row, "rates": []}
    required = ("tvol", "tval", "tno")
    if seconds is None or price is None or price <= 0 or any(counters[k] is None or counters[k] < 0 for k in required):
        metric["status"] = "invalid_data"
        return metric, None
    wall_seconds = now.hour * 3600 + now.minute * 60 + now.second
    if not 0 <= wall_seconds - seconds <= settings.max_age_seconds:
        metric["status"] = "stale_source_time"
        metric["warnings"].append("Source has no date; freshness is only checked by time of day.")
        return metric, None
    if low is not None and high is not None and not low <= price <= high:
        metric["status"] = "price_outside_limits"
        return metric, None
    if previous is None or previous["day"] != day:
        return metric, state
    old = previous["row"]
    if row == old:
        metric["status"] = "unchanged"
        return metric, previous
    dt = seconds - previous["seconds"]
    if dt <= 0:
        metric["status"] = "source_time_not_advanced"
        return metric, previous
    if dt > settings.max_gap_seconds:
        metric["status"] = "gap_baseline"
        return metric, state
    old_counters = {key: number(old, key) for key in COUNTERS}
    delta = {
        key: value - old_counters[key]
        if value is not None and old_counters[key] is not None else None
        for key, value in counters.items()
    }
    if any(value is not None and value < 0 for value in delta.values()):
        metric["status"] = "counter_reset_or_correction"
        return metric, state
    if delta["tvol"] == 0 and (delta["tno"] > 0 or delta["tval"] > 0):
        metric["status"] = "inconsistent_counters"
        return metric, state
    old_price = number(old, "pl")
    change = (price / old_price - 1) * 100 if old_price and old_price > 0 else None
    rates = previous.get("rates", [])
    baseline = median(rates) if len(rates) >= settings.warmup else None
    rate = delta["tvol"] / dt
    # A zero median cannot support a reliable relative-volume comparison.
    multiple = rate / baseline if baseline and baseline > 0 else None
    metric.update({
        "status": "ready" if baseline and baseline > 0 else "warming_up",
        "delta": delta, "interval_seconds": dt, "price_change_pct": change,
        "volume_per_second": rate, "baseline_volume_per_second": baseline,
        "volume_multiple": multiple, "baseline_samples": len(rates),
        "direction": "rising" if change is not None and change >= settings.price_move_pct else
                     "falling" if change is not None and change <= -settings.price_move_pct else "flat",
    })
    buy, sell = delta["Buy_I_Volume"], delta["Sell_I_Volume"]
    if buy is not None and sell is not None:
        metric["retail_net_volume"] = buy - sell
        metric["retail_net_value_estimate_rial"] = (buy - sell) * price
    for side in ("Buy", "Sell"):
        values = [delta[f"{side}_{kind}_Volume"] for kind in ("I", "N")]
        if all(v is not None for v in values) and sum(values) != delta["tvol"]:
            metric["warnings"].append(f"{side} client volumes do not match traded volume; client data may lag.")
            metric["retail_net_volume"] = None
            metric["retail_net_value_estimate_rial"] = None
    unusual = (multiple is not None and multiple >= settings.volume_multiple
               and delta["tvol"] >= settings.min_volume and delta["tval"] >= settings.min_value)
    if unusual:
        metric["alert"] = {"rising": "unusual_volume_rising", "falling": "unusual_volume_falling"}.get(
            metric["direction"], "unusual_volume_flat")
    state["rates"] = (rates + [rate])[-settings.history_size:]
    return metric, state


class MarketMonitor:
    """Persist the legacy CLI comparison with a rolling 21-poll history."""
    def __init__(self, db_path, settings=None):
        self.settings = settings or Settings()
        self.db = sqlite3.connect(db_path)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS polls (
                id INTEGER PRIMARY KEY, received_at TEXT NOT NULL, response_json TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS observations (
                poll_id INTEGER NOT NULL, symbol_id TEXT NOT NULL, metrics_json TEXT NOT NULL,
                PRIMARY KEY (poll_id, symbol_id)
            );
            CREATE INDEX IF NOT EXISTS observations_symbol ON observations(symbol_id, poll_id);
            CREATE TABLE IF NOT EXISTS symbol_state (
                symbol_id TEXT PRIMARY KEY, state_json TEXT NOT NULL
            );
        """)

    def record(self, rows, now=None):
        """Compare one feed atomically, then retain the newest 21 polls."""
        validate_payload(rows)
        now = now or datetime.now(TEHRAN)
        if now.tzinfo is None:
            raise ValueError("Observation time must include a timezone.")
        received_at = now.astimezone(TEHRAN).isoformat()
        states = {key: json.loads(value) for key, value in self.db.execute("SELECT symbol_id, state_json FROM symbol_state")}
        observations, updates, invalid = [], [], []
        for row in rows:
            key = str(row["id"])
            metric, state = analyze(row, states.get(key), now, self.settings)
            detect_flow(metric, state, states.get(key), self.settings)
            add_trading_metrics(metric)
            observations.append(metric)
            if state is not None:
                updates.append((key, json.dumps(state, ensure_ascii=False)))
            else:
                invalid.append((key,))
        with self.db:
            cursor = self.db.execute("INSERT INTO polls(received_at,response_json) VALUES (?,?)",
                                     (received_at, json.dumps(rows, ensure_ascii=False)))
            poll_id = cursor.lastrowid
            self.db.executemany("INSERT INTO observations VALUES (?,?,?)", [
                (poll_id, metric["id"], json.dumps(metric, ensure_ascii=False)) for metric in observations
            ])
            self.db.executemany("INSERT OR REPLACE INTO symbol_state VALUES (?,?)", updates)
            self.db.executemany("DELETE FROM symbol_state WHERE symbol_id=?", invalid)
            cutoff = self.db.execute('SELECT id FROM polls ORDER BY id DESC LIMIT 1 OFFSET 20').fetchone()
            if cutoff:
                self.db.execute('DELETE FROM observations WHERE poll_id<?',(cutoff[0],))
                self.db.execute('DELETE FROM polls WHERE id<?',(cutoff[0],))
        alerts = sorted((m for m in observations if m["alert"]), key=lambda m: m["volume_multiple"], reverse=True)
        return {"poll_id": poll_id, "received_at": received_at, "symbols": len(rows),
                "settings": vars(self.settings), "alerts": alerts, "observations": observations}

    def close(self):
        self.db.close()


ANCHOR_QUALITIES = {
    'accepted', 'baseline', 'gap_baseline', 'counter_correction',
    'reference_change', 'inconsistent_counters',
}


def quote_anchor(stamp, price, quality):
    seconds = source_seconds(stamp)
    if quality in ANCHOR_QUALITIES and seconds is not None and price is not None and price > 0:
        return seconds, stamp, price
    return None


def write_json(path, value):
    """Replace a report atomically so readers never see half a JSON document."""
    path = Path(path)
    temporary = path.with_suffix(path.suffix + ".tmp")
    try:
        temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)
