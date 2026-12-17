"""Prepare the owned-stock panel from recorded BRS quotes."""

from datetime import datetime

from app.domain.market_monitor import source_seconds
from app.domain.numbers import nonnegative_sum, number
from app.services.market_session import CLOSE, OPEN

HISTORY_DAYS = 365
OPEN_SECOND = OPEN.hour * 3600 + OPEN.minute * 60
CLOSE_SECOND = CLOSE.hour * 3600 + CLOSE.minute * 60


def positive(row, key):
    value = number(row, key)
    return value if value is not None and value > 0 else None


def percentage(price, reference):
    return round((price / reference - 1) * 100, 4) if price and reference else None


def _participants(raw):
    groups = []
    for kind in ('I', 'N'):
        groups.append({
            'buy_count': number(raw, f'Buy_Count{kind}'),
            'sell_count': number(raw, f'Sell_Count{kind}'),
            'buy_volume': number(raw, f'Buy_{kind}_Volume'),
            'sell_volume': number(raw, f'Sell_{kind}_Volume'),
        })
    retail = groups[0]
    buy, sell = retail['buy_volume'], retail['sell_volume']
    buy_count, sell_count = retail['buy_count'], retail['sell_count']
    volume, value = positive(raw, 'tvol'), positive(raw, 'tval')
    retail_value = positive(raw, 'Buy_I_Value')
    if retail_value is None and volume and value and buy is not None:
        retail_value = buy * value / volume
    return groups, {
        'net': buy - sell if buy is not None and sell is not None else None,
        'power': (buy / buy_count) / (sell / sell_count) if buy is not None and buy_count and sell and sell_count else None,
        'per_capita': round(retail_value / buy_count) if retail_value is not None and buy_count else None,
    }


def _book(raw, side):
    rows = []
    for level in range(1, 6):
        price = positive(raw, f'p{side}{level}')
        volume = positive(raw, f'q{side}{level}')
        if price is not None and volume is not None:
            rows.append({'price': price, 'volume': volume, 'count': number(raw, f'z{side}{level}')})
    return {'levels': rows, 'volume': sum(row['volume'] for row in rows),
            'count': nonnegative_sum([row['count'] for row in rows])}


def observed_second(stamp, received_at):
    second = source_seconds(stamp)
    wall = received_at.hour * 3600 + received_at.minute * 60 + received_at.second
    if second is not None and OPEN_SECOND <= second < CLOSE_SECOND and -2 <= wall - second <= 60:
        return second
    return None


def daily_bar(raw, received_at):
    stamp = observed_second(raw.get('time'), received_at)
    if stamp is None:
        return None
    prices = {key: positive(raw, field) for key, field in
              (('open', 'pf'), ('high', 'pmax'), ('low', 'pmin'), ('close', 'pl'))}
    if None in prices.values() or not (
        prices['low'] <= min(prices['open'], prices['close'])
        <= max(prices['open'], prices['close']) <= prices['high']
    ):
        return None
    _, retail = _participants(raw)
    return {
        'day': received_at.date().isoformat(), 'source_second': stamp, **prices, 'settlement': positive(raw, 'pc'),
        'volume': number(raw, 'tvol'), 'value': number(raw, 'tval'), 'trades': number(raw, 'tno'),
        **retail,
    }


def intraday_bars(observations):
    buckets = {}
    for stamp, price, received_at in observations:
        second = observed_second(stamp, datetime.fromisoformat(received_at))
        if second is None or not price or price <= 0:
            continue
        key = second // 60
        if key not in buckets:
            buckets[key] = {'time': f'{key // 60:02}:{key % 60:02}', 'open': price,
                            'high': price, 'low': price, 'close': price}
        else:
            bar = buckets[key]
            bar.update(high=max(price, bar['high']), low=min(price, bar['low']), close=price)
    return [buckets[key] for key in sorted(buckets)]


def quote_details(raw):
    groups, retail = _participants(raw)
    previous = positive(raw, 'py')
    last, close = positive(raw, 'pl'), positive(raw, 'pc')
    return {
        'last_price': last, 'last_change': last - previous if last and previous else None,
        'last_pct': percentage(last, previous), 'close_price': close, 'close_pct': percentage(close, previous),
        'previous_close': previous, 'open_price': positive(raw, 'pf'),
        'day_low': positive(raw, 'pmin'), 'day_high': positive(raw, 'pmax'),
        'allowed_low': positive(raw, 'tmin'), 'allowed_high': positive(raw, 'tmax'),
        'volume': number(raw, 'tvol'), 'value': number(raw, 'tval'), 'trades': number(raw, 'tno'),
        'time': raw.get('time'), 'isin': raw.get('isin'), 'industry': raw.get('cs'),
        'market': raw.get('m'), 'status': raw.get('state'),
        'base_volume': number(raw, 'bvol'), 'market_value': number(raw, 'mv'),
        'eps': number(raw, 'eps'), 'pe': number(raw, 'pe'),
        'book': {'bid': _book(raw, 'd'), 'ask': _book(raw, 'o')},
        'participants': {'retail': groups[0], 'institutional': groups[1], 'indicators': retail},
    }
