"""Parse and interpret a small expression language for saved market filters."""

import ast
import operator
import re
from decimal import Decimal, DecimalException

from app.domain.instruments import normalize

MAX_EXPRESSION_LENGTH = 240
MAX_NUMBER = 10**18
TEXT_FIELDS = ('symbol', 'name', 'industry')
RAW_FIELDS = (
    'pl',
    'pc',
    'plp',
    'pcp',
    'pf',
    'py',
    'pmin',
    'pmax',
    'tmin',
    'tmax',
    'tvol',
    'tval',
    'tno',
    *(f'{prefix}{level}' for prefix in ('pd', 'qd', 'po', 'qo') for level in range(1, 6)),
)
METRIC_FIELDS = (
    'interval_pct',
    'window_pct',
    'interval_volume',
    'interval_value',
    'interval_trades',
    'buy_value',
    'sell_value',
)
FIELD_TYPES = {
    **dict.fromkeys((*RAW_FIELDS, *METRIC_FIELDS), 'number'),
    **dict.fromkeys(TEXT_FIELDS, 'text'),
}
DIGITS = str.maketrans('۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩٫', '01234567890123456789.')
SYNTAX = re.compile(r"""(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|&&|\|\||!(?!=)""")
ALIASES = {'&&': ' and ', '||': ' or ', '!': ' not '}
ARITHMETIC = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
}
COMPARISONS = {
    ast.Eq: operator.eq,
    ast.NotEq: operator.ne,
    ast.Lt: operator.lt,
    ast.LtE: operator.le,
    ast.Gt: operator.gt,
    ast.GtE: operator.ge,
}


def _kind(node, names):
    """Reject unrecognized syntax and mixed-type operations before saving."""
    if isinstance(node, ast.Name):
        if node.id not in names:
            raise ValueError(f'«{node.id}» نام فیلد یا پارامتر شناخته‌شده نیست.')
        return names[node.id]
    if isinstance(node, ast.Constant):
        value = node.value
        if type(value) in (int, float) and abs(value) <= MAX_NUMBER:
            return 'number'
        if isinstance(value, str) and len(value) <= 100:
            return 'text'
        raise ValueError('از عدد محدود یا متن حداکثر ۱۰۰ کاراکتری استفاده کنید.')
    if isinstance(node, ast.UnaryOp):
        operand = _kind(node.operand, names)
        if isinstance(node.op, ast.Not) and operand == 'boolean':
            return 'boolean'
        if isinstance(node.op, (ast.UAdd, ast.USub)) and operand == 'number':
            return 'number'
    if isinstance(node, ast.BinOp) and type(node.op) in ARITHMETIC:
        if _kind(node.left, names) == _kind(node.right, names) == 'number':
            return 'number'
    if isinstance(node, ast.BoolOp) and all(_kind(part, names) == 'boolean' for part in node.values):
        return 'boolean'
    if isinstance(node, ast.Compare):
        kinds = [_kind(part, names) for part in (node.left, *node.comparators)]
        for op, left, right in zip(node.ops, kinds, kinds[1:]):
            if type(op) not in COMPARISONS or left != right or left == 'boolean':
                break
            if left == 'text' and not isinstance(op, (ast.Eq, ast.NotEq)):
                break
        else:
            return 'boolean'
    if (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == 'abs'
        and len(node.args) == 1
        and not node.keywords
        and _kind(node.args[0], names) == 'number'
    ):
        return 'number'
    raise ValueError('این عملگر یا نوع مقدار مجاز نیست. راهنمای فرمول را ببینید.')


def parse_condition(source, parameters):
    """Compile a bounded condition to data that is interpreted without Python execution."""
    if len(source) > MAX_EXPRESSION_LENGTH:
        raise ValueError('طول فرمول بیش از حد مجاز است.')
    source = SYNTAX.sub(lambda match: ALIASES.get(match[0], match[0]), source.translate(DIGITS))
    try:
        node = ast.parse(source.strip(), mode='eval').body
    except (SyntaxError, ValueError, RecursionError):
        raise ValueError('ساختار فرمول درست نیست. نمونه: plp >= 2') from None
    if sum(1 for _ in ast.walk(node)) > 64:
        raise ValueError('فرمول طولانی است. آن را به چند شرط کوتاه تقسیم کنید.')
    names = {
        **FIELD_TYPES,
        **{name: 'text' if isinstance(value, str) else 'number' for name, value in parameters.items()},
    }
    if _kind(node, names) != 'boolean':
        raise ValueError('هر شرط باید یک مقایسه داشته باشد. نمونه: tvol > 1000000')
    return node


def expression_value(value):
    """Use decimal comparisons for market units and normalized text for names."""
    if isinstance(value, str):
        return normalize(value)
    if type(value) in (int, float):
        numeric = Decimal(str(value))
        return numeric if numeric.is_finite() else None
    return None


def combine_conditions(outcomes, require_all):
    """Keep unknown inputs from turning into matches, including under negation."""
    missing = False
    for outcome in outcomes:
        if outcome is (not require_all):
            return outcome
        missing |= outcome is None
    return None if missing else require_all


def evaluate(node, values):
    """Evaluate only nodes validated by parse_condition."""
    if isinstance(node, ast.Name):
        return values.get(node.id)
    if isinstance(node, ast.Constant):
        return expression_value(node.value)
    if isinstance(node, ast.BoolOp):
        return combine_conditions(
            (evaluate(part, values) for part in node.values),
            isinstance(node.op, ast.And),
        )
    if isinstance(node, ast.Compare):
        left = evaluate(node.left, values)
        missing = False
        for op, part in zip(node.ops, node.comparators):
            right = evaluate(part, values)
            if left is None or right is None:
                missing = True
            elif not COMPARISONS[type(op)](left, right):
                return False
            left = right
        return None if missing else True
    if isinstance(node, ast.BinOp):
        left, right = evaluate(node.left, values), evaluate(node.right, values)
        if left is None or right is None:
            return None
        try:
            return ARITHMETIC[type(node.op)](left, right)
        except DecimalException:
            return None
    if isinstance(node, ast.UnaryOp):
        value = evaluate(node.operand, values)
        if value is None:
            return None
        if isinstance(node.op, ast.Not):
            return not value
        return -value if isinstance(node.op, ast.USub) else value
    if isinstance(node, ast.Call):
        value = evaluate(node.args[0], values)
        return abs(value) if value is not None else None
    raise ValueError('Unvalidated expression node.')
