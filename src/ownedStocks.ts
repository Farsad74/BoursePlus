import { CLOSE_SECONDS, getTehranParts, OPEN_SECONDS, sourceSeconds } from './marketSession.js';
import { nonnegativeSum, number } from './numbers.js';

export const HISTORY_DAYS = 365;

export function positive(row: Record<string, unknown>, key: string): number | null {
  const value = number(row, key);
  return value !== null && value > 0 ? value : null;
}

export function percentage(price: number | null, reference: number | null): number | null {
  if (!price || !reference) return null;
  return Math.round(((price / reference - 1) * 100) * 10000) / 10000;
}

function participants(raw: Record<string, unknown>) {
  const groups = (['I', 'N'] as const).map((kind) => ({
    buy_count: number(raw, `Buy_Count${kind}`),
    sell_count: number(raw, `Sell_Count${kind}`),
    buy_volume: number(raw, `Buy_${kind}_Volume`),
    sell_volume: number(raw, `Sell_${kind}_Volume`),
  }));
  const retail = groups[0];
  const buy = retail.buy_volume;
  const sell = retail.sell_volume;
  const buyCount = retail.buy_count;
  const sellCount = retail.sell_count;
  const volume = positive(raw, 'tvol');
  const value = positive(raw, 'tval');
  let retailValue = positive(raw, 'Buy_I_Value');
  if (retailValue === null && volume && value && buy !== null) {
    retailValue = (buy * value) / volume;
  }
  const indicators = {
    net: buy !== null && sell !== null ? buy - sell : null,
    power: buy !== null && buyCount && sell && sellCount ? (buy / buyCount) / (sell / sellCount) : null,
    per_capita: retailValue !== null && buyCount ? Math.round(retailValue / buyCount) : null,
  };
  return { groups, indicators };
}

function orderBook(raw: Record<string, unknown>, side: 'd' | 'o') {
  const levels: Array<{ price: number; volume: number; count: number | null }> = [];
  for (let level = 1; level <= 5; level++) {
    const price = positive(raw, `p${side}${level}`);
    const volume = positive(raw, `q${side}${level}`);
    if (price !== null && volume !== null) {
      levels.push({ price, volume, count: number(raw, `z${side}${level}`) });
    }
  }
  return {
    levels,
    volume: levels.reduce((sum, r) => sum + r.volume, 0),
    count: nonnegativeSum(levels.map((r) => r.count)),
  };
}

export function observedSecond(stamp: unknown, receivedAt: Date): number | null {
  const second = sourceSeconds(stamp);
  const parts = getTehranParts(receivedAt);
  const wall = parts.timeSeconds;
  if (second !== null && second >= OPEN_SECONDS && second < CLOSE_SECONDS && wall - second >= -2 && wall - second <= 60) {
    return second;
  }
  return null;
}

export interface DailyBar {
  day: string;
  source_second?: number;
  open: number;
  high: number;
  low: number;
  close: number;
  settlement: number | null;
  volume: number | null;
  value: number | null;
  trades: number | null;
  net: number | null;
  power: number | null;
  per_capita: number | null;
}

export function dailyBar(raw: Record<string, unknown>, receivedAt: Date): DailyBar | null {
  const stamp = observedSecond(raw.time, receivedAt);
  if (stamp === null) return null;
  const open = positive(raw, 'pf');
  const high = positive(raw, 'pmax');
  const low = positive(raw, 'pmin');
  const close = positive(raw, 'pl');
  if (open === null || high === null || low === null || close === null) return null;
  if (!(low <= Math.min(open, close) && Math.max(open, close) <= high)) return null;
  const { indicators } = participants(raw);
  const parts = getTehranParts(receivedAt);
  return {
    day: parts.dateIso,
    source_second: stamp,
    open,
    high,
    low,
    close,
    settlement: positive(raw, 'pc'),
    volume: number(raw, 'tvol'),
    value: number(raw, 'tval'),
    trades: number(raw, 'tno'),
    ...indicators,
  };
}

export interface IntradayBar {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

export function intradayBars(observations: Array<{ stamp: unknown; price: number; receivedAt: Date }>): IntradayBar[] {
  const buckets = new Map<number, IntradayBar>();
  for (const obs of observations) {
    const second = observedSecond(obs.stamp, obs.receivedAt);
    if (second === null || !obs.price || obs.price <= 0) continue;
    const key = Math.floor(second / 60);
    const existing = buckets.get(key);
    if (!existing) {
      const hh = String(Math.floor(key / 60)).padStart(2, '0');
      const mm = String(key % 60).padStart(2, '0');
      buckets.set(key, { time: `${hh}:${mm}`, open: obs.price, high: obs.price, low: obs.price, close: obs.price });
    } else {
      existing.high = Math.max(obs.price, existing.high);
      existing.low = Math.min(obs.price, existing.low);
      existing.close = obs.price;
    }
  }
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([, bar]) => bar);
}

export function quoteDetails(raw: Record<string, unknown>) {
  const { groups, indicators } = participants(raw);
  const previous = positive(raw, 'py');
  const last = positive(raw, 'pl');
  const close = positive(raw, 'pc');
  return {
    last_price: last,
    last_change: last && previous ? last - previous : null,
    last_pct: percentage(last, previous),
    close_price: close,
    close_pct: percentage(close, previous),
    previous_close: previous,
    open_price: positive(raw, 'pf'),
    day_low: positive(raw, 'pmin'),
    day_high: positive(raw, 'pmax'),
    allowed_low: positive(raw, 'tmin'),
    allowed_high: positive(raw, 'tmax'),
    volume: number(raw, 'tvol'),
    value: number(raw, 'tval'),
    trades: number(raw, 'tno'),
    time: raw.time ?? null,
    isin: raw.isin ?? null,
    industry: raw.cs ?? null,
    market: raw.m ?? null,
    status: raw.state ?? null,
    base_volume: number(raw, 'bvol'),
    market_value: number(raw, 'mv'),
    eps: number(raw, 'eps'),
    pe: number(raw, 'pe'),
    book: { bid: orderBook(raw, 'd'), ask: orderBook(raw, 'o') },
    participants: { retail: groups[0], institutional: groups[1], indicators },
  };
}
