"""Storage formats shared by market history and offline readers."""

import zlib

POLICY_VERSION = 1
QUOTE_SCAN_FIELDS = ('quality', 'event_processed', 'watermark', 'research_version')
ALERT_FIELDS = (
    'id', 'symbol', 'name', 'isin', 'industry', 'source_time', 'last_price',
    'traded_volume', 'daily_change_pct', 'allowed_min', 'allowed_max',
    'alert', 'alert_received_at', 'received_at', 'capture_id', 'interval_seconds', 'delta',
)
ALERT_SCAN_FIELDS = (
    *QUOTE_SCAN_FIELDS, 'signals', 'alert_escalation', 'trend',
    'incremental_return_pct', 'volume_z', 'interval_volume_z', 'composite_score',
    'volume_percentile', 'confidence', 'history_days', 'effective_volume_z_threshold',
    'min_notional_rial', 'analysis_flags',
)


def compact_json(payload):
    """Compress larger JSON values when that saves space."""
    if len(payload) < 256:
        return payload
    compressed = zlib.compress(payload, 3)
    return b'\x00' + compressed if len(compressed) + 1 < len(payload) else payload


def expand_json(payload):
    """Read tagged compressed JSON and plain JSON written by older releases."""
    return zlib.decompress(payload[1:]) if payload.startswith(b'\x00') else payload


def select_fields(value, names):
    """Project an archived object onto its explicitly retained fields."""
    if not isinstance(value, dict):
        raise ValueError('Expected a JSON object in the scanner archive.')
    return {name: value[name] for name in names if name in value}


def quote_scan_facts(scan):
    """Quality flags needed to distinguish valid historical prices from bad data."""
    return select_fields(scan, QUOTE_SCAN_FIELDS)


def alert_facts(metric):
    """Event facts used by radar, evidence scoring, alert XLSX and event studies."""
    result = select_fields(metric, ALERT_FIELDS)
    if 'scan' in metric:
        scan = metric['scan']
        facts = select_fields(scan, ALERT_SCAN_FIELDS)
        for key, fields in (
            ('participants', ('imbalance', 'coherent', 'window_seconds', 'buy_per_capita', 'sell_per_capita')),
            ('queue', ('regime', 'change', 'trade_confirmation_ratio')),
        ):
            if key in scan:
                facts[key] = select_fields(scan[key], fields)
        result['scan'] = facts
    return result
