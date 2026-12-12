"""Raw share capital/volume and explicitly qualified participant-counter deltas."""

from app.domain.numbers import nonnegative_sum, number


def add_trading_metrics(metric, row=None):
    """Add share capital, traded volume and complete participant-count totals."""
    if row is not None:
        shares = number(row, 'z')
        metric['total_shares'] = shares if shares is not None and shares >= 0 else None
    else:
        metric.setdefault('total_shares', None)
        if metric['total_shares'] is not None and metric['total_shares'] < 0:
            metric['total_shares'] = None
    cumulative = metric.get('cumulative') or {}
    delta = metric.get('delta') or {}
    metric['traded_volume'] = cumulative.get('tvol')
    for side, label in [('Buy', 'buy'), ('Sell', 'sell')]:
        keys = [f'{side}_CountI', f'{side}_CountN']
        metric[f'{label}_count_today'] = nonnegative_sum([cumulative.get(k) for k in keys])
        metric[f'{label}_count_interval'] = nonnegative_sum([delta.get(k) for k in keys])
    return metric
