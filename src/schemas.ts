import { FIELD_TYPES, MAX_EXPRESSION_LENGTH, MAX_NUMBER, parseCondition } from './filterExpression.js';
import { normalize } from './instruments.js';

export const CLASSIC_FILTER_ID = 'classic-four';
export const DECLINING_STOCKS_FILTER_ID = 'declining-stocks';
export const OPENING_PRICE_CONDITION = '(pf)!=(py)';
export const RETIRED_PRESET_IDS = new Set(['growth-volume-three', 'growth', 'big-buy-order', 'big-sell-order']);

export const CLASSIC_MATCH_LABELS: Record<string, string> = {
  plp: 'درصد تغییر آخرین قیمت',
  pcp: 'درصد تغییر قیمت پایانی',
  tvol: 'حجم معاملات روز',
  pl: 'قیمت آخرین معامله',
  pmin: 'کمترین قیمت معاملهٔ روز',
  tmin: 'کف مجاز قیمت',
  pf: 'قیمت اولین معامله',
  py: 'قیمت پایانی دیروز',
};

const ORDER_BOOK_LABELS: Record<string, string> = {};
for (const [prefix, label] of [
  ['pd', 'قیمت خرید'],
  ['qd', 'حجم خرید'],
  ['po', 'قیمت فروش'],
  ['qo', 'حجم فروش'],
] as const) {
  for (let level = 1; level <= 5; level++) {
    ORDER_BOOK_LABELS[`${prefix}${level}`] = `${label} ردیف ${level}`;
  }
}

export const MATCH_LOG_LABELS: Record<string, string> = {
  ...CLASSIC_MATCH_LABELS,
  pc: 'قیمت پایانی امروز',
  pmax: 'بیشترین قیمت معاملهٔ روز',
  tmax: 'سقف مجاز قیمت',
  tval: 'ارزش معاملات روز',
  tno: 'تعداد معاملات روز',
  symbol: 'نماد',
  name: 'نام شرکت',
  industry: 'گروه صنعت',
  interval_pct: 'درصد تغییر در بازهٔ اخیر',
  window_pct: 'درصد تغییر در پنجرهٔ اخیر',
  interval_volume: 'حجم بازهٔ اخیر',
  interval_value: 'ارزش بازهٔ اخیر',
  interval_trades: 'تعداد معاملات بازهٔ اخیر',
  buy_value: 'بزرگ‌ترین ارزش سفارش خرید',
  sell_value: 'بزرگ‌ترین ارزش سفارش فروش',
  min_volume: 'حداقل حجم معاملات',
  price_gap: 'فاصلهٔ قیمتی',
  rebound_pct: 'درصد بازگشت از کف',
  ...ORDER_BOOK_LABELS,
};

export interface BourseYarFilter {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  expressions: string[];
  disabled_conditions: number[];
  mode: 'all' | 'any';
  parameters: Record<string, number | string>;
}

export interface BourseYarHolding {
  id: string;
  kind: 'watch' | 'owned';
  symbol: string;
  name: string;
  note: string;
}

export interface BourseYarSettings {
  revision: number;
  filters: BourseYarFilter[];
  holdings: BourseYarHolding[];
  drop_pct: number;
}

export function classicFilter(): BourseYarFilter {
  return {
    id: CLASSIC_FILTER_ID,
    name: 'چهار شرط کلاسیک',
    description:
      'فاصلهٔ قیمت آخرین معامله تا قیمت پایانی بیش از «فاصلهٔ قیمتی»، حجم روز بیش از «حداقل حجم»، ' +
      'بازگشت از کف روز یا نشستن قیمت روی کف و تفاوت اولین قیمت معامله با قیمت پایانی دیروز.',
    enabled: true,
    expressions: [
      '(plp - pcp) > price_gap',
      'tvol > min_volume',
      '(pl >= (1 + rebound_pct / 100) * pmin) or (pmin == tmin)',
      OPENING_PRICE_CONDITION,
    ],
    disabled_conditions: [],
    mode: 'all',
    parameters: { price_gap: 2, min_volume: 2_000_000, rebound_pct: 3 },
  };
}

export function decliningStocksFilter(): BourseYarFilter {
  return {
    id: DECLINING_STOCKS_FILTER_ID,
    name: 'فیلتر سهام نزولی',
    description:
      'اولین معامله هم‌قیمت یا بالاتر از قیمت پایانی دیروز باشد، آخرین معامله روی کف مجاز قیمت باشد، ' +
      'قیمت پایانی امروز کمتر از قیمت پایانی دیروز باشد و حجم معاملات روز به حداقل حجم (min_volume) برسد. ' +
      'حداقل حجم بر حسب تعداد سهم است.',
    enabled: true,
    expressions: ['pf >= py', 'pl == tmin', 'pc < py', 'tvol >= min_volume'],
    disabled_conditions: [],
    mode: 'all',
    parameters: { min_volume: 50_000_000 },
  };
}

export function defaultSettings(): BourseYarSettings {
  return {
    revision: 0,
    filters: [classicFilter()],
    holdings: [],
    drop_pct: 2,
  };
}

const RESERVED_WORDS = new Set([
  'and', 'or', 'not', 'true', 'false', 'null', 'none', 'if', 'else', 'for', 'while', 'return', 'abs',
]);

export function validateFilter(raw: unknown): BourseYarFilter {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('ساختار فیلتر معتبر نیست.');
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id : '';
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(id)) {
    throw new Error('شناسهٔ فیلتر معتبر نیست.');
  }
  const rawName = typeof obj.name === 'string' ? obj.name.trim().replace(/\s+/g, ' ') : '';
  if (!rawName || rawName.length > 60 || !normalize(rawName)) {
    throw new Error('نام فیلتر را وارد کنید.');
  }
  const rawDesc = typeof obj.description === 'string' ? obj.description.trim().replace(/\s+/g, ' ') : '';
  if (rawDesc.length > 500) {
    throw new Error('توضیح فیلتر حداکثر ۵۰۰ نویسه است.');
  }
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : true;
  const mode = obj.mode === 'any' ? 'any' : obj.mode === 'all' || obj.mode === undefined ? 'all' : null;
  if (!mode) throw new Error('حالت ترکیب شرط‌ها معتبر نیست.');

  if (!Array.isArray(obj.expressions) || obj.expressions.length < 1 || obj.expressions.length > 6) {
    throw new Error('هر فیلتر باید ۱ تا ۶ شرط داشته باشد.');
  }
  const expressions = obj.expressions.map((item) => {
    if (typeof item !== 'string' || item.length < 1 || item.length > MAX_EXPRESSION_LENGTH) {
      throw new Error('هر شرط باید ۱ تا ۲۴۰ نویسه داشته باشد.');
    }
    return item;
  });

  const disabledRaw = obj.disabled_conditions ?? [];
  if (!Array.isArray(disabledRaw) || disabledRaw.length > 6) {
    throw new Error('شمارهٔ شرط غیرفعال معتبر نیست.');
  }
  const disabledSet = new Set<number>();
  for (const idx of disabledRaw) {
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= expressions.length || disabledSet.has(idx)) {
      throw new Error('شمارهٔ شرط غیرفعال باید یکتا و در محدودهٔ شرط‌های همین فیلتر باشد.');
    }
    disabledSet.add(idx);
  }

  const paramsRaw = (obj.parameters ?? {}) as Record<string, unknown>;
  if (typeof paramsRaw !== 'object' || Array.isArray(paramsRaw) || Object.keys(paramsRaw).length > 8) {
    throw new Error('پارامترهای فیلتر معتبر نیستند.');
  }
  const parameters: Record<string, number | string> = {};
  for (const [key, val] of Object.entries(paramsRaw)) {
    if (
      !/^[a-z][a-z0-9_]{0,23}$/.test(key) ||
      Object.hasOwn(FIELD_TYPES, key) ||
      RESERVED_WORDS.has(key)
    ) {
      throw new Error('نام پارامتر باید انگلیسی و متفاوت از نام فیلد و عملگر باشد.');
    }
    if (typeof val === 'number') {
      if (!Number.isFinite(val) || Math.abs(val) > MAX_NUMBER) {
        throw new Error(`مقدار پارامتر «${key}» معتبر نیست.`);
      }
      parameters[key] = val;
    } else if (typeof val === 'string') {
      if (val.length < 1 || val.length > 100) {
        throw new Error(`مقدار پارامتر «${key}» باید ۱ تا ۱۰۰ نویسه باشد.`);
      }
      parameters[key] = val;
    } else {
      throw new Error(`مقدار پارامتر «${key}» باید عدد یا متن باشد.`);
    }
  }

  for (let i = 0; i < expressions.length; i++) {
    try {
      parseCondition(expressions[i], parameters);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`«${rawName}»، شرط ${i + 1}: ${msg}`);
    }
  }

  return {
    id,
    name: rawName,
    description: rawDesc,
    enabled,
    expressions,
    disabled_conditions: [...disabledSet],
    mode,
    parameters,
  };
}

export function validateSettings(raw: unknown): BourseYarSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('تنظیمات ارسالی معتبر نیست.');
  }
  const obj = raw as Record<string, unknown>;
  const revision = obj.revision ?? 0;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) {
    throw new Error('شمارهٔ نسخهٔ تنظیمات معتبر نیست.');
  }
  const dropPct = obj.drop_pct ?? 2;
  if (typeof dropPct !== 'number' || !Number.isFinite(dropPct) || dropPct <= 0 || dropPct > 100) {
    throw new Error('آستانهٔ ریزش باید عدد مثبت حداکثر ۱۰۰ باشد.');
  }
  const rawFilters = obj.filters ?? [classicFilter()];
  if (!Array.isArray(rawFilters) || rawFilters.length > 20) {
    throw new Error('تعداد فیلترها بیش از حد مجاز است.');
  }
  const filters = rawFilters.map(validateFilter);
  if (new Set(filters.map((f) => f.id)).size !== filters.length) {
    throw new Error('شناسهٔ فیلترها باید یکتا باشد.');
  }
  if (new Set(filters.map((f) => normalize(f.name))).size !== filters.length) {
    throw new Error('نام فیلترها باید متفاوت باشد.');
  }

  const rawHoldings = obj.holdings ?? [];
  if (!Array.isArray(rawHoldings) || rawHoldings.length > 80) {
    throw new Error('تعداد نمادهای واچ‌لیست بیش از حد مجاز است.');
  }
  const holdings: BourseYarHolding[] = rawHoldings.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('ساختار نماد واچ‌لیست معتبر نیست.');
    }
    const h = item as Record<string, unknown>;
    const id = typeof h.id === 'string' ? h.id.trim() : '';
    if (!id || id.length > 120 || !normalize(id)) {
      throw new Error('نماد را از فهرست انتخاب کنید.');
    }
    const kind = h.kind === 'owned' ? 'owned' : h.kind === 'watch' || h.kind === undefined ? 'watch' : null;
    if (!kind) throw new Error('وضعیت نماد معتبر نیست.');
    const note = typeof h.note === 'string' ? h.note : '';
    if (note.length > 1000) throw new Error('یادداشت حداکثر ۱۰۰۰ نویسه است.');
    return {
      id,
      kind,
      symbol: typeof h.symbol === 'string' ? h.symbol : '',
      name: typeof h.name === 'string' ? h.name : '',
      note,
    };
  });

  if (new Set(holdings.map((h) => normalize(h.id))).size !== holdings.length) {
    throw new Error('هر نماد را فقط یک بار به فهرست اضافه کنید.');
  }

  return { revision, filters, holdings, drop_pct: dropPct };
}
