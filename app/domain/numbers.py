"""Shared numeric parsing and totals for market data."""

from math import isfinite


def number(row, key):
    """Parse a finite field value without rounding integers or accepting booleans."""
    value = row.get(key)
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    try:
        result = float(value)
    except (TypeError, ValueError):
        return None
    return result if isfinite(result) else None


def nonnegative_sum(values):
    """Return a total only when every component is present and nonnegative."""
    if any(value is None or value < 0 for value in values):
        return None
    return sum(values)
