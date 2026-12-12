export const TYPE_LABELS = {
  stock: 'سهام',
  fund: 'صندوق قابل معامله',
  rights: 'حق تقدم',
  other: 'سایر / نامشخص',
} as const;

const NORMALIZE_MAP: Record<string, string> = {
  'ي': 'ی',
  'ك': 'ک',
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
  '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
};

const NORMALIZE_IGNORED = /[\s\u200c\u200d\u200e\u200f\u064b-\u065f\u0640]/g;

export function normalize(value: unknown): string {
  const text = String(value ?? '').normalize('NFKC');
  let mapped = '';
  for (const ch of text) {
    mapped += NORMALIZE_MAP[ch] ?? ch;
  }
  return mapped.replace(NORMALIZE_IGNORED, '').toLowerCase();
}

export function instrumentMetadata(row: Record<string, unknown>) {
  const name = String(row.l30 ?? '').trim();
  const industry = String(row.cs ?? '').trim();
  const normalizedIndustry = normalize(industry);
  const isin = String(row.isin ?? '').toUpperCase();

  let kind: keyof typeof TYPE_LABELS = 'other';
  let source = 'unknown';

  if (normalizedIndustry.includes('صندوق') && normalizedIndustry.includes('قابلمعامله')) {
    kind = 'fund';
    source = 'industry';
  } else if (isin.startsWith('IRR')) {
    kind = 'rights';
    source = 'isin_prefix';
  } else if (isin.startsWith('IRO')) {
    kind = 'stock';
    source = 'isin_prefix';
  }

  return {
    name,
    industry: industry || 'نامشخص',
    industry_id: String(row.cs_id ?? ''),
    instrument_type: kind,
    instrument_type_label: TYPE_LABELS[kind],
    classification_source: source,
  };
}
