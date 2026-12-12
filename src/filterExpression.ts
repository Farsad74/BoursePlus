import { normalize } from './instruments.js';

export const MAX_EXPRESSION_LENGTH = 240;
export const MAX_NUMBER = 10 ** 18;

export const TEXT_FIELDS = ['symbol', 'name', 'industry'] as const;

export const RAW_FIELDS = [
  'pl', 'pc', 'plp', 'pcp', 'pf', 'py', 'pmin', 'pmax', 'tmin', 'tmax', 'tvol', 'tval', 'tno',
  'pd1', 'qd1', 'po1', 'qo1',
  'pd2', 'qd2', 'po2', 'qo2',
  'pd3', 'qd3', 'po3', 'qo3',
  'pd4', 'qd4', 'po4', 'qo4',
  'pd5', 'qd5', 'po5', 'qo5',
] as const;

export const METRIC_FIELDS = [
  'interval_pct',
  'window_pct',
  'interval_volume',
  'interval_value',
  'interval_trades',
  'buy_value',
  'sell_value',
] as const;

export type ValueType = 'number' | 'text' | 'boolean';

export const FIELD_TYPES: Record<string, 'number' | 'text'> = {
  ...Object.fromEntries([...RAW_FIELDS, ...METRIC_FIELDS].map((f) => [f, 'number' as const])),
  ...Object.fromEntries(TEXT_FIELDS.map((f) => [f, 'text' as const])),
};

const DIGIT_MAP: Record<string, string> = {
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
  '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
  '٫': '.',
};

function translateDigits(source: string): string {
  let out = '';
  for (const ch of source) {
    out += DIGIT_MAP[ch] ?? ch;
  }
  return out;
}

export type ExprNode =
  | { type: 'name'; id: string }
  | { type: 'constant'; value: number | string }
  | { type: 'unary'; op: '+' | '-' | 'not'; operand: ExprNode }
  | { type: 'binary'; op: '+' | '-' | '*' | '/'; left: ExprNode; right: ExprNode }
  | { type: 'bool'; op: 'and' | 'or'; values: ExprNode[] }
  | { type: 'compare'; left: ExprNode; ops: Array<'==' | '!=' | '<' | '<=' | '>' | '>='>; comparators: ExprNode[] }
  | { type: 'abs'; arg: ExprNode };

interface Token {
  kind: 'num' | 'str' | 'ident' | 'op' | 'punct' | 'eof';
  value: string;
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let str = '';
      let closed = false;
      while (i < n) {
        const c = input[i];
        if (c === '\\' && i + 1 < n) {
          str += input[i + 1];
          i += 2;
        } else if (c === quote) {
          closed = true;
          i++;
          break;
        } else {
          str += c;
          i++;
        }
      }
      if (!closed) throw new Error('ساختار فرمول درست نیست. نمونه: plp >= 2');
      tokens.push({ kind: 'str', value: str });
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      const match = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(input.slice(i));
      if (!match) throw new Error('ساختار فرمول درست نیست. نمونه: plp >= 2');
      tokens.push({ kind: 'num', value: match[0] });
      i += match[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(input.slice(i));
      const word = match![0];
      i += word.length;
      if (word === 'and' || word === 'or' || word === 'not') {
        tokens.push({ kind: 'op', value: word });
      } else {
        tokens.push({ kind: 'ident', value: word });
      }
      continue;
    }
    const two = input.slice(i, i + 2);
    if (two === '&&') {
      tokens.push({ kind: 'op', value: 'and' });
      i += 2;
      continue;
    }
    if (two === '||') {
      tokens.push({ kind: 'op', value: 'or' });
      i += 2;
      continue;
    }
    if (two === '==' || two === '!=' || two === '<=' || two === '>=') {
      tokens.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }
    if (ch === '!') {
      tokens.push({ kind: 'op', value: 'not' });
      i++;
      continue;
    }
    if (ch === '<' || ch === '>' || ch === '+' || ch === '-' || ch === '*' || ch === '/') {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === ',') {
      tokens.push({ kind: 'punct', value: ch });
      i++;
      continue;
    }
    throw new Error('ساختار فرمول درست نیست. نمونه: plp >= 2');
  }
  tokens.push({ kind: 'eof', value: '' });
  return tokens;
}

class Parser {
  private pos = 0;
  private nodeCount = 0;
  constructor(private readonly tokens: Token[]) {}

  private peek(): Token {
    return this.tokens[this.pos];
  }
  private next(): Token {
    return this.tokens[this.pos++];
  }
  private countNode<T extends ExprNode>(node: T): T {
    this.nodeCount++;
    if (this.nodeCount > 64) {
      throw new Error('فرمول طولانی است. آن را به چند شرط کوتاه تقسیم کنید.');
    }
    return node;
  }

  parse(): ExprNode {
    const node = this.parseOr();
    if (this.peek().kind !== 'eof') {
      throw new Error('ساختار فرمول درست نیست. نمونه: plp >= 2');
    }
    return node;
  }

  private parseOr(): ExprNode {
    const values: ExprNode[] = [this.parseAnd()];
    while (this.peek().kind === 'op' && this.peek().value === 'or') {
      this.next();
      values.push(this.parseAnd());
    }
    return values.length === 1 ? values[0] : this.countNode({ type: 'bool', op: 'or', values });
  }

  private parseAnd(): ExprNode {
    const values: ExprNode[] = [this.parseNot()];
    while (this.peek().kind === 'op' && this.peek().value === 'and') {
      this.next();
      values.push(this.parseNot());
    }
    return values.length === 1 ? values[0] : this.countNode({ type: 'bool', op: 'and', values });
  }

  private parseNot(): ExprNode {
    if (this.peek().kind === 'op' && this.peek().value === 'not') {
      this.next();
      return this.countNode({ type: 'unary', op: 'not', operand: this.parseNot() });
    }
    return this.parseCompare();
  }

  private parseCompare(): ExprNode {
    const left = this.parseAddSub();
    const ops: Array<'==' | '!=' | '<' | '<=' | '>' | '>='> = [];
    const comparators: ExprNode[] = [];
    while (
      this.peek().kind === 'op' &&
      ['==', '!=', '<', '<=', '>', '>='].includes(this.peek().value)
    ) {
      const op = this.next().value as '==' | '!=' | '<' | '<=' | '>' | '>=';
      ops.push(op);
      comparators.push(this.parseAddSub());
    }
    if (!ops.length) return left;
    return this.countNode({ type: 'compare', left, ops, comparators });
  }

  private parseAddSub(): ExprNode {
    let left = this.parseMulDiv();
    while (this.peek().kind === 'op' && (this.peek().value === '+' || this.peek().value === '-')) {
      const op = this.next().value as '+' | '-';
      left = this.countNode({ type: 'binary', op, left, right: this.parseMulDiv() });
    }
    return left;
  }

  private parseMulDiv(): ExprNode {
    let left = this.parseUnary();
    while (this.peek().kind === 'op' && (this.peek().value === '*' || this.peek().value === '/')) {
      const op = this.next().value as '*' | '/';
      left = this.countNode({ type: 'binary', op, left, right: this.parseUnary() });
    }
    return left;
  }

  private parseUnary(): ExprNode {
    if (this.peek().kind === 'op' && (this.peek().value === '+' || this.peek().value === '-')) {
      const op = this.next().value as '+' | '-';
      return this.countNode({ type: 'unary', op, operand: this.parseUnary() });
    }
    return this.parsePrimary();
  }

  private parsePrimary(): ExprNode {
    const tok = this.peek();
    if (tok.kind === 'punct' && tok.value === '(') {
      this.next();
      const expr = this.parseOr();
      if (this.peek().kind !== 'punct' || this.peek().value !== ')') {
        throw new Error('ساختار فرمول درست نیست. نمونه: plp >= 2');
      }
      this.next();
      return expr;
    }
    if (tok.kind === 'num') {
      this.next();
      const val = Number(tok.value);
      if (!Number.isFinite(val)) throw new Error('ساختار فرمول درست نیست. نمونه: plp >= 2');
      return this.countNode({ type: 'constant', value: val });
    }
    if (tok.kind === 'str') {
      this.next();
      return this.countNode({ type: 'constant', value: tok.value });
    }
    if (tok.kind === 'ident') {
      this.next();
      if (this.peek().kind === 'punct' && this.peek().value === '(') {
        this.next();
        if (tok.value !== 'abs') {
          throw new Error('این عملگر یا نوع مقدار مجاز نیست. راهنمای فرمول را ببینید.');
        }
        const arg = this.parseOr();
        if (this.peek().kind !== 'punct' || this.peek().value !== ')') {
          throw new Error('این عملگر یا نوع مقدار مجاز نیست. راهنمای فرمول را ببینید.');
        }
        this.next();
        return this.countNode({ type: 'abs', arg });
      }
      return this.countNode({ type: 'name', id: tok.value });
    }
    throw new Error('ساختار فرمول درست نیست. نمونه: plp >= 2');
  }
}

function inferKind(node: ExprNode, names: Record<string, 'number' | 'text'>): ValueType {
  if (node.type === 'name') {
    if (!Object.hasOwn(names, node.id)) {
      throw new Error(`«${node.id}» نام فیلد یا پارامتر شناخته‌شده نیست.`);
    }
    return names[node.id];
  }
  if (node.type === 'constant') {
    if (typeof node.value === 'number' && Math.abs(node.value) <= MAX_NUMBER) {
      return 'number';
    }
    if (typeof node.value === 'string' && node.value.length <= 100) {
      return 'text';
    }
    throw new Error('از عدد محدود یا متن حداکثر ۱۰۰ کاراکتری استفاده کنید.');
  }
  if (node.type === 'unary') {
    const operand = inferKind(node.operand, names);
    if (node.op === 'not' && operand === 'boolean') return 'boolean';
    if ((node.op === '+' || node.op === '-') && operand === 'number') return 'number';
    throw new Error('این عملگر یا نوع مقدار مجاز نیست. راهنمای فرمول را ببینید.');
  }
  if (node.type === 'binary') {
    if (inferKind(node.left, names) === 'number' && inferKind(node.right, names) === 'number') {
      return 'number';
    }
    throw new Error('این عملگر یا نوع مقدار مجاز نیست. راهنمای فرمول را ببینید.');
  }
  if (node.type === 'bool') {
    if (node.values.every((v) => inferKind(v, names) === 'boolean')) {
      return 'boolean';
    }
    throw new Error('این عملگر یا نوع مقدار مجاز نیست. راهنمای فرمول را ببینید.');
  }
  if (node.type === 'compare') {
    const parts = [node.left, ...node.comparators];
    const kinds = parts.map((p) => inferKind(p, names));
    for (let i = 0; i < node.ops.length; i++) {
      const op = node.ops[i];
      const left = kinds[i];
      const right = kinds[i + 1];
      if (left !== right || left === 'boolean') {
        throw new Error('این عملگر یا نوع مقدار مجاز نیست. راهنمای فرمول را ببینید.');
      }
      if (left === 'text' && op !== '==' && op !== '!=') {
        throw new Error('این عملگر یا نوع مقدار مجاز نیست. راهنمای فرمول را ببینید.');
      }
    }
    return 'boolean';
  }
  if (node.type === 'abs') {
    if (inferKind(node.arg, names) === 'number') return 'number';
    throw new Error('این عملگر یا نوع مقدار مجاز نیست. راهنمای فرمول را ببینید.');
  }
  throw new Error('این عملگر یا نوع مقدار مجاز نیست. راهنمای فرمول را ببینید.');
}

export function parseCondition(source: string, parameters: Record<string, number | string>): ExprNode {
  if (source.length > MAX_EXPRESSION_LENGTH) {
    throw new Error('طول فرمول بیش از حد مجاز است.');
  }
  const normalized = translateDigits(source).trim();
  if (!normalized) {
    throw new Error('ساختار فرمول درست نیست. نمونه: plp >= 2');
  }
  const tokens = tokenize(normalized);
  const node = new Parser(tokens).parse();
  const names: Record<string, 'number' | 'text'> = {
    ...FIELD_TYPES,
    ...Object.fromEntries(
      Object.entries(parameters).map(([name, value]) => [name, typeof value === 'string' ? 'text' : 'number']),
    ),
  };
  if (inferKind(node, names) !== 'boolean') {
    throw new Error('هر شرط باید یک مقایسه داشته باشد. نمونه: tvol > 1000000');
  }
  return node;
}

export function collectFieldNames(node: ExprNode, out: string[] = []): string[] {
  if (node.type === 'name') {
    if (!out.includes(node.id)) out.push(node.id);
  } else if (node.type === 'unary') {
    collectFieldNames(node.operand, out);
  } else if (node.type === 'binary') {
    collectFieldNames(node.left, out);
    collectFieldNames(node.right, out);
  } else if (node.type === 'bool') {
    for (const v of node.values) collectFieldNames(v, out);
  } else if (node.type === 'compare') {
    collectFieldNames(node.left, out);
    for (const c of node.comparators) collectFieldNames(c, out);
  } else if (node.type === 'abs') {
    collectFieldNames(node.arg, out);
  }
  return out;
}

export function expressionValue(value: unknown): number | string | null {
  if (typeof value === 'string') return normalize(value);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

export function combineConditions(outcomes: Array<boolean | null>, requireAll: boolean): boolean | null {
  let missing = false;
  for (const outcome of outcomes) {
    if (outcome === !requireAll) return outcome;
    if (outcome === null) missing = true;
  }
  return missing ? null : requireAll;
}

export function evaluate(node: ExprNode, values: Record<string, number | string | null>): boolean | number | string | null {
  if (node.type === 'name') {
    return Object.hasOwn(values, node.id) ? values[node.id] : null;
  }
  if (node.type === 'constant') {
    return expressionValue(node.value);
  }
  if (node.type === 'bool') {
    const outcomes = node.values.map((part) => evaluate(part, values) as boolean | null);
    return combineConditions(outcomes, node.op === 'and');
  }
  if (node.type === 'compare') {
    let left = evaluate(node.left, values);
    let missing = false;
    for (let i = 0; i < node.ops.length; i++) {
      const op = node.ops[i];
      const right = evaluate(node.comparators[i], values);
      if (left === null || right === null) {
        missing = true;
      } else {
        let ok = false;
        if (op === '==') ok = left === right;
        else if (op === '!=') ok = left !== right;
        else if (op === '<') ok = left < right;
        else if (op === '<=') ok = left <= right;
        else if (op === '>') ok = left > right;
        else if (op === '>=') ok = left >= right;
        if (!ok) return false;
      }
      left = right;
    }
    return missing ? null : true;
  }
  if (node.type === 'binary') {
    const left = evaluate(node.left, values);
    const right = evaluate(node.right, values);
    if (typeof left !== 'number' || typeof right !== 'number') return null;
    if (node.op === '+') return left + right;
    if (node.op === '-') return left - right;
    if (node.op === '*') return left * right;
    if (node.op === '/') {
      if (right === 0) return null;
      const res = left / right;
      return Number.isFinite(res) ? res : null;
    }
    return null;
  }
  if (node.type === 'unary') {
    const val = evaluate(node.operand, values);
    if (val === null) return null;
    if (node.op === 'not') return !val;
    if (typeof val !== 'number') return null;
    return node.op === '-' ? -val : val;
  }
  if (node.type === 'abs') {
    const val = evaluate(node.arg, values);
    return typeof val === 'number' ? Math.abs(val) : null;
  }
  return null;
}
