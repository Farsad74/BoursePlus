"""Feed metadata and conservative, transparent instrument classification."""

import re
import unicodedata


TYPE_LABELS = {'stock': 'سهام', 'fund': 'صندوق قابل معامله',
               'rights': 'حق تقدم', 'other': 'سایر / نامشخص'}
NORMALIZE_TRANSLATION = str.maketrans(
    'يك٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', 'یک01234567890123456789')
NORMALIZE_IGNORED = re.compile(r'[\s\u200c\u200d\u200e\u200f\u064b-\u065f\u0640]')


def normalize(value):
    """Normalize Persian search text, digits and invisible formatting characters."""
    value = unicodedata.normalize('NFKC', str(value or '')).translate(NORMALIZE_TRANSLATION)
    return NORMALIZE_IGNORED.sub('', value).casefold()


def metadata(row):
    """Classify conservatively from industry text and the provider's ISIN prefix."""
    name = str(row.get('l30') or '').strip()
    industry = str(row.get('cs') or '').strip()
    normalized_industry = normalize(industry)
    isin = str(row.get('isin') or '').upper()
    if 'صندوق' in normalized_industry and 'قابلمعامله' in normalized_industry:
        kind, source = 'fund', 'industry'
    elif isin.startswith('IRR'):
        kind, source = 'rights', 'isin_prefix'
    elif isin.startswith('IRO'):
        kind, source = 'stock', 'isin_prefix'
    else:
        kind, source = 'other', 'unknown'
    return {'name': name, 'industry': industry or 'نامشخص',
            'industry_id': str(row.get('cs_id') or ''), 'instrument_type': kind,
            'instrument_type_label': TYPE_LABELS[kind], 'classification_source': source}


def enrich(records, raw_rows):
    """Backfill metadata for snapshots created before this version, without HTTP."""
    lookup = {str(row.get('id')): row for row in raw_rows if isinstance(row, dict)}
    for record in records:
        if record['id'] in lookup:
            record.update(metadata(lookup[record['id']]))
        elif 'instrument_type' not in record:
            record.update(metadata({'isin': record.get('isin')}))
