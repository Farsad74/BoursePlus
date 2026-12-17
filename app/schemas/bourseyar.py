"""Bounded user formulas and independent BourseYar settings."""

import keyword
import re
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator, model_validator

from app.domain.filter_expression import (
    FIELD_TYPES,
    MAX_EXPRESSION_LENGTH,
    MAX_NUMBER,
    parse_condition,
)
from app.domain.instruments import normalize

Condition = Annotated[str, Field(min_length=1, max_length=MAX_EXPRESSION_LENGTH)]
CLASSIC_FILTER_ID = 'classic-four'
DECLINING_STOCKS_FILTER_ID = 'declining-stocks'
CLASSIC_MATCH_LABELS = {
    'plp': 'درصد تغییر آخرین قیمت',
    'pcp': 'درصد تغییر قیمت پایانی',
    'tvol': 'حجم معاملات روز',
    'pl': 'قیمت آخرین معامله',
    'pmin': 'کمترین قیمت معاملهٔ روز',
    'tmin': 'کف مجاز قیمت',
    'pf': 'قیمت اولین معامله',
    'py': 'قیمت پایانی دیروز',
}
MATCH_LOG_LABELS = {
    **CLASSIC_MATCH_LABELS,
    'pc': 'قیمت پایانی امروز', 'pmax': 'بیشترین قیمت معاملهٔ روز', 'tmax': 'سقف مجاز قیمت',
    'tval': 'ارزش معاملات روز', 'tno': 'تعداد معاملات روز', 'symbol': 'نماد', 'name': 'نام شرکت',
    'industry': 'گروه صنعت', 'interval_pct': 'درصد تغییر در بازهٔ اخیر',
    'window_pct': 'درصد تغییر در پنجرهٔ اخیر', 'interval_volume': 'حجم بازهٔ اخیر',
    'interval_value': 'ارزش بازهٔ اخیر', 'interval_trades': 'تعداد معاملات بازهٔ اخیر',
    'buy_value': 'بزرگ‌ترین ارزش سفارش خرید', 'sell_value': 'بزرگ‌ترین ارزش سفارش فروش',
    'min_volume': 'حداقل حجم معاملات', 'price_gap': 'فاصلهٔ قیمتی', 'rebound_pct': 'درصد بازگشت از کف',
    **{f'{prefix}{level}': f'{label} ردیف {level}' for prefix, label in (
        ('pd', 'قیمت خرید'), ('qd', 'حجم خرید'), ('po', 'قیمت فروش'), ('qo', 'حجم فروش'),
    ) for level in range(1, 6)},
}
OPENING_PRICE_CONDITION = '(pf)!=(py)'
RETIRED_PRESET_IDS = frozenset({'growth-volume-three', 'growth', 'big-buy-order', 'big-sell-order'})
Parameter = (
    Annotated[int, Field(strict=True, ge=-MAX_NUMBER, le=MAX_NUMBER)]
    | Annotated[float, Field(strict=True, ge=-MAX_NUMBER, le=MAX_NUMBER)]
    | Annotated[str, Field(min_length=1, max_length=100)]
)


class BourseYarFilter(BaseModel):
    """Interpret named conditions with explicit numeric or text parameters."""

    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    id: str = Field(pattern=r'^[a-z][a-z0-9-]{0,47}$')
    name: str = Field(min_length=1, max_length=60)
    description: str = Field(default='', max_length=500)
    enabled: StrictBool = True
    expressions: list[Condition] = Field(min_length=1, max_length=6)
    disabled_conditions: list[Annotated[int, Field(strict=True, ge=0)]] = Field(default_factory=list, max_length=6)
    mode: Literal['all', 'any'] = 'all'
    parameters: dict[str, Parameter] = Field(default_factory=dict, max_length=8)

    @field_validator('name')
    @classmethod
    def clean_name(cls, value):
        value = ' '.join(value.split())
        if not normalize(value):
            raise ValueError('نام فیلتر را وارد کنید.')
        return value

    @field_validator('description')
    @classmethod
    def clean_description(cls, value):
        return ' '.join(value.split())

    @field_validator('parameters')
    @classmethod
    def valid_parameter_names(cls, values):
        for name in values:
            if (
                not re.fullmatch(r'[a-z][a-z0-9_]{0,23}', name)
                or name in FIELD_TYPES
                or keyword.iskeyword(name)
                or name == 'abs'
            ):
                raise ValueError('نام پارامتر باید انگلیسی و متفاوت از نام فیلد و عملگر باشد.')
        return values

    @model_validator(mode='after')
    def valid_expressions(self):
        if (
            len(set(self.disabled_conditions)) != len(self.disabled_conditions)
            or any(index >= len(self.expressions) for index in self.disabled_conditions)
        ):
            raise ValueError('شمارهٔ شرط غیرفعال باید یکتا و در محدودهٔ شرط‌های همین فیلتر باشد.')
        for index, source in enumerate(self.expressions, 1):
            try:
                parse_condition(source, self.parameters)
            except ValueError as exc:
                raise ValueError(f'«{self.name}»، شرط {index}: {exc}') from None
        return self


class BourseYarHolding(BaseModel):
    """A known symbol selected for observation or marked as owned."""

    model_config = ConfigDict(extra='forbid')
    id: str = Field(min_length=1, max_length=120)
    kind: Literal['watch', 'owned'] = 'watch'
    symbol: str = ''
    name: str = ''
    note: str = Field(default='', max_length=1000)

    @field_validator('id')
    @classmethod
    def clean_id(cls, value):
        value = value.strip()
        if not normalize(value):
            raise ValueError('نماد را از فهرست انتخاب کنید.')
        return value


def classic_filter():
    expressions = [
        '(plp - pcp) > price_gap',
        'tvol > min_volume',
        '(pl >= (1 + rebound_pct / 100) * pmin) or (pmin == tmin)',
        OPENING_PRICE_CONDITION,
    ]
    return BourseYarFilter(
        id=CLASSIC_FILTER_ID,
        name='چهار شرط کلاسیک',
        description=(
            'فاصلهٔ قیمت آخرین معامله تا قیمت پایانی بیش از «فاصلهٔ قیمتی»، حجم روز بیش از «حداقل حجم»، '
            'بازگشت از کف روز یا نشستن قیمت روی کف و تفاوت اولین قیمت معامله با قیمت پایانی دیروز.'
        ),
        expressions=expressions,
        parameters={'price_gap': 2, 'min_volume': 2_000_000, 'rebound_pct': 3},
    )


def declining_stocks_filter():
    return BourseYarFilter(
        id=DECLINING_STOCKS_FILTER_ID,
        name='فیلتر سهام نزولی',
        description=(
            'اولین معامله هم‌قیمت یا بالاتر از قیمت پایانی دیروز باشد، آخرین معامله روی کف مجاز قیمت باشد، '
            'قیمت پایانی امروز کمتر از قیمت پایانی دیروز باشد و حجم معاملات روز به حداقل حجم (min_volume) برسد. '
            'حداقل حجم بر حسب تعداد سهم است.'
        ),
        expressions=['pf >= py', 'pl == tmin', 'pc < py', 'tvol >= min_volume'],
        parameters={'min_volume': 50_000_000},
    )


def default_filters():
    return [classic_filter()]


class BourseYarSettings(BaseModel):
    """Replace the complete workspace only at the revision last read by its user."""

    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    revision: int = Field(default=0, strict=True, ge=0)
    filters: list[BourseYarFilter] = Field(default_factory=default_filters, max_length=20)
    holdings: list[BourseYarHolding] = Field(default_factory=list, max_length=80)
    groups: dict[str,str] = Field(default_factory=dict,max_length=80)
    min_scan_volume: int = Field(default=0,ge=0,le=10**15,strict=True)

    @field_validator("groups")
    @classmethod
    def validate_groups(cls, value):
        if any(len(key)>120 or len(name)>40 or not name.strip() for key,name in value.items()):
            raise ValueError('نام گروه باید بین ۱ تا ۴۰ نویسه باشد.')
        return {key:name.strip() for key,name in value.items()}

    drop_pct: float = Field(default=2, gt=0, le=100)

    @field_validator('drop_pct', mode='before')
    @classmethod
    def numeric_drop(cls, value):
        if isinstance(value, bool):
            raise ValueError('آستانهٔ ریزش باید عدد مثبت باشد.')
        return value

    @model_validator(mode='after')
    def unique_entries(self):
        if len({rule.id for rule in self.filters}) != len(self.filters):
            raise ValueError('شناسهٔ فیلترها باید یکتا باشد.')
        if len({normalize(rule.name) for rule in self.filters}) != len(self.filters):
            raise ValueError('نام فیلترها باید متفاوت باشد.')
        if len({normalize(item.id) for item in self.holdings}) != len(self.holdings):
            raise ValueError('هر نماد را فقط یک بار به فهرست اضافه کنید.')
        return self
