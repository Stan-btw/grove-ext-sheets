/**
 * Grove Sheets — formula engine.
 *
 * Tokenizer + recursive-descent parser + lazy evaluator with memoization and
 * cycle detection. Supports A1 references (absolute with $), ranges,
 * cross-sheet references (Sheet2!A1 or 'My Sheet'!A1:B4), arithmetic,
 * comparison, string concatenation (&), percent postfix, and ~45 functions.
 */

import {
  Cell,
  CellKey,
  CellValue,
  ERR,
  FormulaError,
  MAX_COLS,
  MAX_ROWS,
  SheetData,
  Workbook,
  cellKey,
  colIndex,
  colName,
} from './types';

// ─── AST ──────────────────────────────────────────────────────────────────────

type Node =
  | { type: 'num'; value: number }
  | { type: 'str'; value: string }
  | { type: 'bool'; value: boolean }
  | { type: 'ref'; sheet?: string; row: number; col: number }
  | { type: 'range'; sheet?: string; r1: number; c1: number; r2: number; c2: number }
  | { type: 'unary'; op: '-' | '+'; arg: Node }
  | { type: 'percent'; arg: Node }
  | { type: 'binary'; op: string; left: Node; right: Node }
  | { type: 'call'; name: string; args: Node[] }
  | { type: 'error'; error: FormulaError };

// ─── Tokenizer ────────────────────────────────────────────────────────────────

interface Token {
  type: 'num' | 'str' | 'ident' | 'op' | 'lparen' | 'rparen' | 'comma' | 'sheetref';
  value: string;
  /** sheet name for sheetref tokens */
  sheet?: string;
}

const OPS = ['<=', '>=', '<>', '+', '-', '*', '/', '^', '&', '=', '<', '>', '%', ':'];

function tokenize(src: string): Token[] | FormulaError {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen', value: '(' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen', value: ')' });
      i++;
      continue;
    }
    if (ch === ',' || ch === ';') {
      tokens.push({ type: 'comma', value: ',' });
      i++;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let out = '';
      while (j < src.length) {
        if (src[j] === '"' && src[j + 1] === '"') {
          out += '"';
          j += 2;
        } else if (src[j] === '"') {
          break;
        } else {
          out += src[j];
          j++;
        }
      }
      if (j >= src.length) return ERR.VALUE('Unterminated string');
      tokens.push({ type: 'str', value: out });
      i = j + 1;
      continue;
    }
    // Quoted sheet name: 'My Sheet'!A1
    if (ch === "'") {
      let j = i + 1;
      let out = '';
      while (j < src.length) {
        if (src[j] === "'" && src[j + 1] === "'") {
          out += "'";
          j += 2;
        } else if (src[j] === "'") {
          break;
        } else {
          out += src[j];
          j++;
        }
      }
      if (j >= src.length || src[j + 1] !== '!') return ERR.NAME('Bad sheet reference');
      tokens.push({ type: 'sheetref', value: out, sheet: out });
      i = j + 2;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j])) j++;
      // exponent
      if (src[j] === 'e' || src[j] === 'E') {
        let k = j + 1;
        if (src[k] === '+' || src[k] === '-') k++;
        if (/[0-9]/.test(src[k] ?? '')) {
          k++;
          while (k < src.length && /[0-9]/.test(src[k])) k++;
          j = k;
        }
      }
      tokens.push({ type: 'num', value: src.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_.$]/.test(src[j])) j++;
      const word = src.slice(i, j);
      // Unquoted sheet name: Sheet1!A1
      if (src[j] === '!') {
        tokens.push({ type: 'sheetref', value: word, sheet: word });
        i = j + 1;
        continue;
      }
      tokens.push({ type: 'ident', value: word });
      i = j;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (OPS.includes(two)) {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if (OPS.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    return ERR.VALUE(`Unexpected character '${ch}'`);
  }
  return tokens;
}

// ─── Parser ───────────────────────────────────────────────────────────────────

const CELL_RE = /^\$?([A-Za-z]{1,3})\$?([0-9]{1,7})$/;

function parseCellWord(word: string): { row: number; col: number } | null {
  const m = CELL_RE.exec(word);
  if (!m) return null;
  const col = colIndex(m[1].toUpperCase());
  const row = Number(m[2]) - 1;
  if (col >= MAX_COLS || row >= MAX_ROWS || row < 0) return null;
  return { row, col };
}

class Parser {
  pos = 0;
  constructor(private tokens: Token[]) {}

  peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  next(): Token | undefined {
    return this.tokens[this.pos++];
  }

  parse(): Node {
    const node = this.parseComparison();
    if (this.pos < this.tokens.length) {
      return { type: 'error', error: ERR.VALUE('Unexpected trailing input') };
    }
    return node;
  }

  parseComparison(): Node {
    let left = this.parseConcat();
    while (this.peek()?.type === 'op' && ['=', '<>', '<', '>', '<=', '>='].includes(this.peek()!.value)) {
      const op = this.next()!.value;
      const right = this.parseConcat();
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  parseConcat(): Node {
    let left = this.parseAdditive();
    while (this.peek()?.type === 'op' && this.peek()!.value === '&') {
      this.next();
      const right = this.parseAdditive();
      left = { type: 'binary', op: '&', left, right };
    }
    return left;
  }

  parseAdditive(): Node {
    let left = this.parseMultiplicative();
    while (this.peek()?.type === 'op' && (this.peek()!.value === '+' || this.peek()!.value === '-')) {
      const op = this.next()!.value;
      const right = this.parseMultiplicative();
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  parseMultiplicative(): Node {
    let left = this.parsePower();
    while (this.peek()?.type === 'op' && (this.peek()!.value === '*' || this.peek()!.value === '/')) {
      const op = this.next()!.value;
      const right = this.parsePower();
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  parsePower(): Node {
    const left = this.parseUnary();
    if (this.peek()?.type === 'op' && this.peek()!.value === '^') {
      this.next();
      // right-associative
      const right = this.parsePower();
      return { type: 'binary', op: '^', left, right };
    }
    return left;
  }

  parseUnary(): Node {
    const tok = this.peek();
    if (tok?.type === 'op' && (tok.value === '-' || tok.value === '+')) {
      this.next();
      return { type: 'unary', op: tok.value as '-' | '+', arg: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  parsePostfix(): Node {
    let node = this.parsePrimary();
    while (this.peek()?.type === 'op' && this.peek()!.value === '%') {
      this.next();
      node = { type: 'percent', arg: node };
    }
    return node;
  }

  parsePrimary(): Node {
    const tok = this.next();
    if (!tok) return { type: 'error', error: ERR.VALUE('Unexpected end of formula') };

    if (tok.type === 'num') return { type: 'num', value: Number(tok.value) };
    if (tok.type === 'str') return { type: 'str', value: tok.value };

    if (tok.type === 'lparen') {
      const inner = this.parseComparison();
      const close = this.next();
      if (!close || close.type !== 'rparen') {
        return { type: 'error', error: ERR.VALUE('Missing closing parenthesis') };
      }
      return inner;
    }

    if (tok.type === 'sheetref') {
      const cellTok = this.next();
      if (cellTok?.type !== 'ident') return { type: 'error', error: ERR.REF('Bad sheet reference') };
      return this.parseRefOrRange(cellTok.value, tok.sheet);
    }

    if (tok.type === 'ident') {
      const upper = tok.value.toUpperCase();
      if (upper === 'TRUE') return { type: 'bool', value: true };
      if (upper === 'FALSE') return { type: 'bool', value: false };

      // Function call
      if (this.peek()?.type === 'lparen') {
        this.next(); // consume (
        const args: Node[] = [];
        if (this.peek()?.type === 'rparen') {
          this.next();
        } else {
          for (;;) {
            args.push(this.parseComparison());
            const sep = this.next();
            if (!sep) return { type: 'error', error: ERR.VALUE('Missing closing parenthesis') };
            if (sep.type === 'rparen') break;
            if (sep.type !== 'comma') return { type: 'error', error: ERR.VALUE('Expected , or )') };
          }
        }
        return { type: 'call', name: upper, args };
      }

      return this.parseRefOrRange(tok.value, undefined);
    }

    return { type: 'error', error: ERR.VALUE(`Unexpected token '${tok.value}'`) };
  }

  parseRefOrRange(word: string, sheet: string | undefined): Node {
    const start = parseCellWord(word);
    if (!start) return { type: 'error', error: ERR.NAME(`Unknown name '${word}'`) };

    // Range: A1:B4
    if (this.peek()?.type === 'op' && this.peek()!.value === ':') {
      this.next();
      const endTok = this.next();
      if (endTok?.type !== 'ident') return { type: 'error', error: ERR.REF('Bad range') };
      const end = parseCellWord(endTok.value);
      if (!end) return { type: 'error', error: ERR.REF(`Bad range end '${endTok.value}'`) };
      return {
        type: 'range',
        sheet,
        r1: Math.min(start.row, end.row),
        c1: Math.min(start.col, end.col),
        r2: Math.max(start.row, end.row),
        c2: Math.max(start.col, end.col),
      };
    }

    return { type: 'ref', sheet, row: start.row, col: start.col };
  }
}

const astCache = new Map<string, Node>();

function parseFormula(src: string): Node {
  const cached = astCache.get(src);
  if (cached) return cached;
  const tokens = tokenize(src);
  let node: Node;
  if (tokens instanceof FormulaError) {
    node = { type: 'error', error: tokens };
  } else {
    node = new Parser(tokens).parse();
  }
  if (astCache.size > 5000) astCache.clear();
  astCache.set(src, node);
  return node;
}

// ─── Coercion helpers ─────────────────────────────────────────────────────────

function toNumber(v: CellValue): number | FormulaError {
  if (v instanceof FormulaError) return v;
  if (v === null) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const trimmed = v.trim();
  if (trimmed === '') return 0;
  const n = Number(trimmed);
  return Number.isNaN(n) ? ERR.VALUE(`'${v}' is not a number`) : n;
}

function toText(v: CellValue): string {
  if (v instanceof FormulaError) return v.code;
  if (v === null) return '';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  return String(v);
}

function toBool(v: CellValue): boolean | FormulaError {
  if (v instanceof FormulaError) return v;
  if (v === null) return false;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const up = v.toUpperCase().trim();
  if (up === 'TRUE') return true;
  if (up === 'FALSE') return false;
  return ERR.VALUE(`'${v}' is not a boolean`);
}

/** Flatten args into scalar values; ranges expand to all their cells. */
function flatten(args: Arg[]): CellValue[] {
  const out: CellValue[] = [];
  for (const a of args) {
    if (Array.isArray(a)) out.push(...a.flat());
    else out.push(a);
  }
  return out;
}

/** Numeric values only (Excel-style: skips text/blank/bool inside ranges). */
function numericValues(args: Arg[]): number[] | FormulaError {
  const out: number[] = [];
  for (const a of args) {
    if (Array.isArray(a)) {
      for (const row of a) {
        for (const v of row) {
          if (v instanceof FormulaError) return v;
          if (typeof v === 'number') out.push(v);
        }
      }
    } else {
      const n = toNumber(a);
      if (n instanceof FormulaError) return n;
      out.push(n);
    }
  }
  return out;
}

// ─── Criteria matching for COUNTIF / SUMIF ────────────────────────────────────

function makeCriteria(criterion: CellValue): (v: CellValue) => boolean {
  if (typeof criterion === 'string') {
    const m = /^(<=|>=|<>|=|<|>)(.*)$/.exec(criterion);
    if (m) {
      const op = m[1];
      const rhsRaw = m[2];
      const rhsNum = Number(rhsRaw);
      const numeric = rhsRaw.trim() !== '' && !Number.isNaN(rhsNum);
      return (v) => {
        if (numeric) {
          const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
          if (Number.isNaN(n)) return op === '<>';
          switch (op) {
            case '<': return n < rhsNum;
            case '>': return n > rhsNum;
            case '<=': return n <= rhsNum;
            case '>=': return n >= rhsNum;
            case '<>': return n !== rhsNum;
            default: return n === rhsNum;
          }
        }
        const s = toText(v).toLowerCase();
        const r = rhsRaw.toLowerCase();
        return op === '<>' ? s !== r : s === r;
      };
    }
    // wildcard match
    if (criterion.includes('*') || criterion.includes('?')) {
      const re = new RegExp(
        '^' + criterion.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$',
        'i'
      );
      return (v) => re.test(toText(v));
    }
    const low = criterion.toLowerCase();
    const asNum = Number(criterion);
    const isNum = criterion.trim() !== '' && !Number.isNaN(asNum);
    return (v) =>
      isNum && typeof v === 'number' ? v === asNum : toText(v).toLowerCase() === low;
  }
  if (typeof criterion === 'number') return (v) => v === criterion || Number(v) === criterion;
  if (typeof criterion === 'boolean') return (v) => v === criterion;
  return (v) => v === null || v === '';
}

// ─── Functions ────────────────────────────────────────────────────────────────

/** A function arg is either a scalar or a 2-D matrix (from a range). */
type Arg = CellValue | CellValue[][];

type Fn = (args: Arg[]) => CellValue;

function firstError(args: Arg[]): FormulaError | null {
  for (const v of flatten(args)) if (v instanceof FormulaError) return v;
  return null;
}

function num1(args: Arg[], f: (n: number) => number | FormulaError): CellValue {
  const n = toNumber(scalar(args[0]));
  if (n instanceof FormulaError) return n;
  return f(n);
}

function scalar(a: Arg | undefined): CellValue {
  if (a === undefined) return null;
  if (Array.isArray(a)) return a[0]?.[0] ?? null;
  return a;
}

export function registerFormulaFunction(name: string, fn: Fn): void {
  FUNCTIONS[name.toUpperCase()] = fn;
}

export function getFormulaFunction(name: string): Fn | undefined {
  return FUNCTIONS[name.toUpperCase()];
}

export const FUNCTIONS: Record<string, Fn> = {
  SUM: (args) => {
    const ns = numericValues(args);
    if (ns instanceof FormulaError) return ns;
    return ns.reduce((a, b) => a + b, 0);
  },
  PRODUCT: (args) => {
    const ns = numericValues(args);
    if (ns instanceof FormulaError) return ns;
    return ns.reduce((a, b) => a * b, 1);
  },
  AVERAGE: (args) => {
    const ns = numericValues(args);
    if (ns instanceof FormulaError) return ns;
    if (ns.length === 0) return ERR.DIV0();
    return ns.reduce((a, b) => a + b, 0) / ns.length;
  },
  MEDIAN: (args) => {
    const ns = numericValues(args);
    if (ns instanceof FormulaError) return ns;
    if (ns.length === 0) return ERR.NUM('MEDIAN of nothing');
    const s = [...ns].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  },
  MIN: (args) => {
    const ns = numericValues(args);
    if (ns instanceof FormulaError) return ns;
    return ns.length ? Math.min(...ns) : 0;
  },
  MAX: (args) => {
    const ns = numericValues(args);
    if (ns instanceof FormulaError) return ns;
    return ns.length ? Math.max(...ns) : 0;
  },
  COUNT: (args) => {
    let count = 0;
    for (const v of flatten(args)) {
      if (typeof v === 'number') count++;
      else if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) count++;
    }
    return count;
  },
  COUNTA: (args) => flatten(args).filter((v) => v !== null && v !== '').length,
  COUNTBLANK: (args) => flatten(args).filter((v) => v === null || v === '').length,
  COUNTIF: (args) => {
    if (args.length < 2) return ERR.VALUE('COUNTIF needs (range, criterion)');
    const matches = makeCriteria(scalar(args[1]));
    return flatten([args[0]]).filter(matches).length;
  },
  SUMIF: (args) => {
    if (args.length < 2) return ERR.VALUE('SUMIF needs (range, criterion, [sum_range])');
    const test = flatten([args[0]]);
    const matches = makeCriteria(scalar(args[1]));
    const sumSrc = args.length >= 3 ? flatten([args[2]]) : test;
    let total = 0;
    for (let i = 0; i < test.length; i++) {
      if (matches(test[i])) {
        const v = sumSrc[i];
        if (typeof v === 'number') total += v;
      }
    }
    return total;
  },
  AVERAGEIF: (args) => {
    if (args.length < 2) return ERR.VALUE('AVERAGEIF needs (range, criterion, [avg_range])');
    const test = flatten([args[0]]);
    const matches = makeCriteria(scalar(args[1]));
    const src = args.length >= 3 ? flatten([args[2]]) : test;
    let total = 0;
    let count = 0;
    for (let i = 0; i < test.length; i++) {
      if (matches(test[i]) && typeof src[i] === 'number') {
        total += src[i] as number;
        count++;
      }
    }
    return count ? total / count : ERR.DIV0();
  },
  STDEV: (args) => {
    const ns = numericValues(args);
    if (ns instanceof FormulaError) return ns;
    if (ns.length < 2) return ERR.DIV0();
    const mean = ns.reduce((a, b) => a + b, 0) / ns.length;
    return Math.sqrt(ns.reduce((a, b) => a + (b - mean) ** 2, 0) / (ns.length - 1));
  },

  IF: (args) => {
    if (args.length < 2) return ERR.VALUE('IF needs (condition, then, [else])');
    const cond = toBool(scalar(args[0]));
    if (cond instanceof FormulaError) return cond;
    return cond ? scalar(args[1]) : args.length >= 3 ? scalar(args[2]) : false;
  },
  IFERROR: (args) => {
    const v = scalar(args[0]);
    return v instanceof FormulaError ? scalar(args[1]) ?? '' : v;
  },
  AND: (args) => {
    const err = firstError(args);
    if (err) return err;
    return flatten(args).every((v) => {
      const b = toBool(v);
      return b === true;
    });
  },
  OR: (args) => {
    const err = firstError(args);
    if (err) return err;
    return flatten(args).some((v) => toBool(v) === true);
  },
  NOT: (args) => {
    const b = toBool(scalar(args[0]));
    if (b instanceof FormulaError) return b;
    return !b;
  },
  ISBLANK: (args) => scalar(args[0]) === null || scalar(args[0]) === '',
  ISNUMBER: (args) => typeof scalar(args[0]) === 'number',
  ISERROR: (args) => scalar(args[0]) instanceof FormulaError,

  ABS: (args) => num1(args, Math.abs),
  SQRT: (args) => num1(args, (n) => (n < 0 ? ERR.NUM('SQRT of negative') : Math.sqrt(n))),
  EXP: (args) => num1(args, Math.exp),
  LN: (args) => num1(args, (n) => (n <= 0 ? ERR.NUM('LN of non-positive') : Math.log(n))),
  LOG10: (args) => num1(args, (n) => (n <= 0 ? ERR.NUM('LOG10 of non-positive') : Math.log10(n))),
  LOG: (args) => {
    const n = toNumber(scalar(args[0]));
    if (n instanceof FormulaError) return n;
    const base = args.length >= 2 ? toNumber(scalar(args[1])) : 10;
    if (base instanceof FormulaError) return base;
    if (n <= 0 || base <= 0 || base === 1) return ERR.NUM('LOG domain');
    return Math.log(n) / Math.log(base);
  },
  INT: (args) => num1(args, Math.floor),
  SIGN: (args) => num1(args, Math.sign),
  PI: () => Math.PI,
  RAND: () => Math.random(),
  RANDBETWEEN: (args) => {
    const lo = toNumber(scalar(args[0]));
    const hi = toNumber(scalar(args[1]));
    if (lo instanceof FormulaError) return lo;
    if (hi instanceof FormulaError) return hi;
    return Math.floor(Math.random() * (Math.floor(hi) - Math.ceil(lo) + 1)) + Math.ceil(lo);
  },
  ROUND: (args) => roundTo(args, (n, f) => Math.round(n * f) / f),
  ROUNDUP: (args) => roundTo(args, (n, f) => Math.sign(n) * Math.ceil(Math.abs(n) * f) / f),
  ROUNDDOWN: (args) => roundTo(args, (n, f) => Math.sign(n) * Math.floor(Math.abs(n) * f) / f),
  FLOOR: (args) => stepRound(args, Math.floor),
  CEILING: (args) => stepRound(args, Math.ceil),
  MOD: (args) => {
    const a = toNumber(scalar(args[0]));
    const b = toNumber(scalar(args[1]));
    if (a instanceof FormulaError) return a;
    if (b instanceof FormulaError) return b;
    if (b === 0) return ERR.DIV0();
    return ((a % b) + b) % b;
  },
  POWER: (args) => {
    const a = toNumber(scalar(args[0]));
    const b = toNumber(scalar(args[1]));
    if (a instanceof FormulaError) return a;
    if (b instanceof FormulaError) return b;
    return a ** b;
  },

  CONCAT: (args) => flatten(args).map(toText).join(''),
  CONCATENATE: (args) => flatten(args).map(toText).join(''),
  TEXTJOIN: (args) => {
    if (args.length < 3) return ERR.VALUE('TEXTJOIN needs (delimiter, ignore_empty, values…)');
    const delim = toText(scalar(args[0]));
    const ignoreEmpty = toBool(scalar(args[1]));
    if (ignoreEmpty instanceof FormulaError) return ignoreEmpty;
    let vals = flatten(args.slice(2)).map(toText);
    if (ignoreEmpty) vals = vals.filter((v) => v !== '');
    return vals.join(delim);
  },
  UPPER: (args) => toText(scalar(args[0])).toUpperCase(),
  LOWER: (args) => toText(scalar(args[0])).toLowerCase(),
  PROPER: (args) =>
    toText(scalar(args[0])).replace(/\b\p{L}/gu, (c) => c.toUpperCase()),
  TRIM: (args) => toText(scalar(args[0])).trim().replace(/ +/g, ' '),
  LEN: (args) => toText(scalar(args[0])).length,
  LEFT: (args) => {
    const n = args.length >= 2 ? toNumber(scalar(args[1])) : 1;
    if (n instanceof FormulaError) return n;
    return toText(scalar(args[0])).slice(0, Math.max(0, n));
  },
  RIGHT: (args) => {
    const n = args.length >= 2 ? toNumber(scalar(args[1])) : 1;
    if (n instanceof FormulaError) return n;
    const s = toText(scalar(args[0]));
    return n <= 0 ? '' : s.slice(-n);
  },
  MID: (args) => {
    const start = toNumber(scalar(args[1]));
    const len = toNumber(scalar(args[2]));
    if (start instanceof FormulaError) return start;
    if (len instanceof FormulaError) return len;
    if (start < 1 || len < 0) return ERR.VALUE('MID bounds');
    return toText(scalar(args[0])).slice(start - 1, start - 1 + len);
  },
  FIND: (args) => {
    const needle = toText(scalar(args[0]));
    const hay = toText(scalar(args[1]));
    const start = args.length >= 3 ? toNumber(scalar(args[2])) : 1;
    if (start instanceof FormulaError) return start;
    const idx = hay.indexOf(needle, Math.max(0, start - 1));
    return idx === -1 ? ERR.VALUE('Not found') : idx + 1;
  },
  SUBSTITUTE: (args) => {
    const text = toText(scalar(args[0]));
    const from = toText(scalar(args[1]));
    const to = toText(scalar(args[2]));
    if (from === '') return text;
    return text.split(from).join(to);
  },
  REPT: (args) => {
    const n = toNumber(scalar(args[1]));
    if (n instanceof FormulaError) return n;
    if (n < 0 || n > 10000) return ERR.VALUE('REPT count');
    return toText(scalar(args[0])).repeat(Math.floor(n));
  },
  VALUE: (args) => toNumber(scalar(args[0])),
  TEXT: (args) => {
    // simplified: TEXT(value, "0.00") style decimal formats and "0%"
    const n = toNumber(scalar(args[0]));
    if (n instanceof FormulaError) return n;
    const fmt = toText(scalar(args[1]));
    const pct = fmt.includes('%');
    const decimals = (fmt.split('.')[1]?.replace(/[^0#]/g, '') ?? '').length;
    const v = pct ? n * 100 : n;
    return v.toFixed(decimals) + (pct ? '%' : '');
  },

  NOW: () => new Date().toLocaleString(),
  TODAY: () => new Date().toLocaleDateString(),

  VLOOKUP: (args) => {
    if (args.length < 3) return ERR.VALUE('VLOOKUP needs (key, table, col_index, [exact])');
    const key = scalar(args[0]);
    const table = args[1];
    if (!Array.isArray(table)) return ERR.VALUE('VLOOKUP table must be a range');
    const colIdx = toNumber(scalar(args[2]));
    if (colIdx instanceof FormulaError) return colIdx;
    if (colIdx < 1 || colIdx > (table[0]?.length ?? 0)) return ERR.REF('VLOOKUP column out of range');
    const keyText = toText(key).toLowerCase();
    for (const row of table) {
      const cand = row[0];
      const match =
        typeof key === 'number' && typeof cand === 'number'
          ? cand === key
          : toText(cand).toLowerCase() === keyText;
      if (match) return row[colIdx - 1] ?? null;
    }
    return ERR.NA(`'${toText(key)}' not found`);
  },
  HLOOKUP: (args) => {
    if (args.length < 3) return ERR.VALUE('HLOOKUP needs (key, table, row_index, [exact])');
    const key = scalar(args[0]);
    const table = args[1];
    if (!Array.isArray(table)) return ERR.VALUE('HLOOKUP table must be a range');
    const rowIdx = toNumber(scalar(args[2]));
    if (rowIdx instanceof FormulaError) return rowIdx;
    if (rowIdx < 1 || rowIdx > table.length) return ERR.REF('HLOOKUP row out of range');
    const keyText = toText(key).toLowerCase();
    const header = table[0] ?? [];
    for (let c = 0; c < header.length; c++) {
      const cand = header[c];
      const match =
        typeof key === 'number' && typeof cand === 'number'
          ? cand === key
          : toText(cand).toLowerCase() === keyText;
      if (match) return table[rowIdx - 1]?.[c] ?? null;
    }
    return ERR.NA(`'${toText(key)}' not found`);
  },
  INDEX: (args) => {
    const table = args[0];
    if (!Array.isArray(table)) return ERR.VALUE('INDEX needs a range');
    const r = toNumber(scalar(args[1]));
    if (r instanceof FormulaError) return r;
    const c = args.length >= 3 ? toNumber(scalar(args[2])) : 1;
    if (c instanceof FormulaError) return c;
    const row = table[r - 1];
    if (!row) return ERR.REF('INDEX row out of range');
    if (c < 1 || c > row.length) return ERR.REF('INDEX column out of range');
    return row[c - 1];
  },
  MATCH: (args) => {
    const key = scalar(args[0]);
    const range = args[1];
    if (!Array.isArray(range)) return ERR.VALUE('MATCH needs a range');
    const values = range.flat();
    const keyText = toText(key).toLowerCase();
    for (let i = 0; i < values.length; i++) {
      const cand = values[i];
      const match =
        typeof key === 'number' && typeof cand === 'number'
          ? cand === key
          : toText(cand).toLowerCase() === keyText;
      if (match) return i + 1;
    }
    return ERR.NA(`'${toText(key)}' not found`);
  },
};

function roundTo(args: Arg[], f: (n: number, factor: number) => number): CellValue {
  const n = toNumber(scalar(args[0]));
  if (n instanceof FormulaError) return n;
  const digits = args.length >= 2 ? toNumber(scalar(args[1])) : 0;
  if (digits instanceof FormulaError) return digits;
  const factor = 10 ** Math.trunc(digits);
  return f(n, factor);
}

function stepRound(args: Arg[], f: (n: number) => number): CellValue {
  const n = toNumber(scalar(args[0]));
  if (n instanceof FormulaError) return n;
  const step = args.length >= 2 ? toNumber(scalar(args[1])) : 1;
  if (step instanceof FormulaError) return step;
  if (step === 0) return 0;
  return f(n / step) * step;
}

/** Function metadata for the editor autocomplete. */
export const FUNCTION_DOCS: Record<string, string> = {
  SUM: 'SUM(range…) — add numbers',
  AVERAGE: 'AVERAGE(range…) — arithmetic mean',
  MEDIAN: 'MEDIAN(range…) — middle value',
  MIN: 'MIN(range…) — smallest value',
  MAX: 'MAX(range…) — largest value',
  COUNT: 'COUNT(range…) — count numbers',
  COUNTA: 'COUNTA(range…) — count non-empty',
  COUNTBLANK: 'COUNTBLANK(range) — count empty cells',
  COUNTIF: 'COUNTIF(range, criterion)',
  SUMIF: 'SUMIF(range, criterion, [sum_range])',
  AVERAGEIF: 'AVERAGEIF(range, criterion, [avg_range])',
  STDEV: 'STDEV(range…) — sample standard deviation',
  PRODUCT: 'PRODUCT(range…) — multiply numbers',
  IF: 'IF(condition, then, [else])',
  IFERROR: 'IFERROR(value, fallback)',
  AND: 'AND(a, b, …)',
  OR: 'OR(a, b, …)',
  NOT: 'NOT(value)',
  ISBLANK: 'ISBLANK(value)',
  ISNUMBER: 'ISNUMBER(value)',
  ISERROR: 'ISERROR(value)',
  ABS: 'ABS(number)',
  SQRT: 'SQRT(number)',
  POWER: 'POWER(base, exponent)',
  MOD: 'MOD(number, divisor)',
  INT: 'INT(number) — round down to integer',
  SIGN: 'SIGN(number)',
  EXP: 'EXP(number)',
  LN: 'LN(number)',
  LOG: 'LOG(number, [base=10])',
  LOG10: 'LOG10(number)',
  PI: 'PI()',
  RAND: 'RAND() — random 0..1',
  RANDBETWEEN: 'RANDBETWEEN(low, high)',
  ROUND: 'ROUND(number, [digits])',
  ROUNDUP: 'ROUNDUP(number, [digits])',
  ROUNDDOWN: 'ROUNDDOWN(number, [digits])',
  FLOOR: 'FLOOR(number, [step])',
  CEILING: 'CEILING(number, [step])',
  CONCAT: 'CONCAT(a, b, …) — join text',
  TEXTJOIN: 'TEXTJOIN(delimiter, ignore_empty, values…)',
  UPPER: 'UPPER(text)',
  LOWER: 'LOWER(text)',
  PROPER: 'PROPER(text) — capitalize words',
  TRIM: 'TRIM(text)',
  LEN: 'LEN(text)',
  LEFT: 'LEFT(text, [n])',
  RIGHT: 'RIGHT(text, [n])',
  MID: 'MID(text, start, length)',
  FIND: 'FIND(needle, haystack, [start])',
  SUBSTITUTE: 'SUBSTITUTE(text, old, new)',
  REPT: 'REPT(text, count)',
  VALUE: 'VALUE(text) — text to number',
  TEXT: 'TEXT(number, format) — e.g. TEXT(A1, "0.00")',
  NOW: 'NOW() — current date & time',
  TODAY: 'TODAY() — current date',
  VLOOKUP: 'VLOOKUP(key, table, col_index)',
  HLOOKUP: 'HLOOKUP(key, table, row_index)',
  INDEX: 'INDEX(range, row, [col])',
  MATCH: 'MATCH(key, range)',
};

// ─── Evaluator ────────────────────────────────────────────────────────────────

export interface EvalResult {
  /** computed value per cell key, per sheet id */
  values: Map<string, Map<CellKey, CellValue>>;
}

const EMPTY_STYLE_INPUT = /^\s*$/;

/** Parse a raw literal (non-formula) into a value. */
export function parseLiteral(raw: string): CellValue {
  if (EMPTY_STYLE_INPUT.test(raw)) return null;
  const trimmed = raw.trim();
  if (/^-?\$?[\d,]*\.?\d+%?$/.test(trimmed) || /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)) {
    const pct = trimmed.endsWith('%');
    const cleaned = trimmed.replace(/[$,%]/g, '').replace(/,/g, '');
    const n = Number(cleaned);
    if (!Number.isNaN(n) && cleaned !== '') return pct ? n / 100 : n;
  }
  const up = trimmed.toUpperCase();
  if (up === 'TRUE') return true;
  if (up === 'FALSE') return false;
  return raw;
}

class Evaluator {
  private cache = new Map<string, CellValue>();
  private inProgress = new Set<string>();
  private sheetsByName = new Map<string, SheetData>();
  private sheetsById = new Map<string, SheetData>();

  constructor(private workbook: Workbook) {
    for (const s of workbook.sheets) {
      this.sheetsByName.set(s.name.toLowerCase(), s);
      this.sheetsById.set(s.id, s);
    }
  }

  valueOf(sheetId: string, row: number, col: number): CellValue {
    const key = `${sheetId}:${row},${col}`;
    if (this.cache.has(key)) return this.cache.get(key)!;
    if (this.inProgress.has(key)) return ERR.CYCLE();

    const sheet = this.sheetsById.get(sheetId);
    const cell = sheet?.cells[cellKey(row, col)];
    let value: CellValue = null;

    if (cell && cell.raw !== '') {
      if (cell.raw.startsWith('=')) {
        this.inProgress.add(key);
        value = this.evalNode(parseFormula(cell.raw.slice(1)), sheetId);
        this.inProgress.delete(key);
      } else {
        value = parseLiteral(cell.raw);
      }
    }

    this.cache.set(key, value);
    return value;
  }

  private resolveSheet(name: string | undefined, currentId: string): SheetData | null {
    if (!name) return this.sheetsById.get(currentId) ?? null;
    return this.sheetsByName.get(name.toLowerCase()) ?? null;
  }

  evalNode(node: Node, sheetId: string): CellValue {
    switch (node.type) {
      case 'num':
        return node.value;
      case 'str':
        return node.value;
      case 'bool':
        return node.value;
      case 'error':
        return node.error;
      case 'ref': {
        const sheet = this.resolveSheet(node.sheet, sheetId);
        if (!sheet) return ERR.REF(`Unknown sheet '${node.sheet}'`);
        return this.valueOf(sheet.id, node.row, node.col);
      }
      case 'range':
        return ERR.VALUE('Range used as a value');
      case 'unary': {
        const v = toNumber(this.evalNode(node.arg, sheetId));
        if (v instanceof FormulaError) return v;
        return node.op === '-' ? -v : v;
      }
      case 'percent': {
        const v = toNumber(this.evalNode(node.arg, sheetId));
        if (v instanceof FormulaError) return v;
        return v / 100;
      }
      case 'binary':
        return this.evalBinary(node, sheetId);
      case 'call':
        return this.evalCall(node, sheetId);
    }
  }

  private rangeMatrix(node: Extract<Node, { type: 'range' }>, sheetId: string): CellValue[][] | FormulaError {
    const sheet = this.resolveSheet(node.sheet, sheetId);
    if (!sheet) return ERR.REF(`Unknown sheet '${node.sheet}'`);
    if ((node.r2 - node.r1 + 1) * (node.c2 - node.c1 + 1) > 250000) {
      return ERR.VALUE('Range too large');
    }
    const out: CellValue[][] = [];
    for (let r = node.r1; r <= node.r2; r++) {
      const row: CellValue[] = [];
      for (let c = node.c1; c <= node.c2; c++) {
        row.push(this.valueOf(sheet.id, r, c));
      }
      out.push(row);
    }
    return out;
  }

  private evalArg(node: Node, sheetId: string): Arg {
    if (node.type === 'range') {
      const m = this.rangeMatrix(node, sheetId);
      return m instanceof FormulaError ? m : m;
    }
    return this.evalNode(node, sheetId);
  }

  private evalCall(node: Extract<Node, { type: 'call' }>, sheetId: string): CellValue {
    const fn = FUNCTIONS[node.name];
    if (!fn) return ERR.NAME(`Unknown function ${node.name}`);
    const args = node.args.map((a) => this.evalArg(a, sheetId));
    // IF / IFERROR handle errors themselves; everything else propagates eagerly
    if (node.name !== 'IF' && node.name !== 'IFERROR' && node.name !== 'ISERROR') {
      for (const a of args) {
        if (a instanceof FormulaError) return a;
      }
    }
    try {
      return fn(args);
    } catch {
      return ERR.VALUE(`${node.name} failed`);
    }
  }

  private evalBinary(node: Extract<Node, { type: 'binary' }>, sheetId: string): CellValue {
    const l = this.evalNode(node.left, sheetId);
    if (l instanceof FormulaError) return l;
    const r = this.evalNode(node.right, sheetId);
    if (r instanceof FormulaError) return r;

    switch (node.op) {
      case '&':
        return toText(l) + toText(r);
      case '+':
      case '-':
      case '*':
      case '/':
      case '^': {
        const a = toNumber(l);
        if (a instanceof FormulaError) return a;
        const b = toNumber(r);
        if (b instanceof FormulaError) return b;
        switch (node.op) {
          case '+': return a + b;
          case '-': return a - b;
          case '*': return a * b;
          case '/': return b === 0 ? ERR.DIV0() : a / b;
          case '^': return a ** b;
        }
        return ERR.VALUE();
      }
      default: {
        // comparisons — numeric if both coerce to numbers, else case-insensitive text
        const cmp = compare(l, r);
        switch (node.op) {
          case '=': return cmp === 0;
          case '<>': return cmp !== 0;
          case '<': return cmp < 0;
          case '>': return cmp > 0;
          case '<=': return cmp <= 0;
          case '>=': return cmp >= 0;
        }
        return ERR.VALUE(`Unknown operator ${node.op}`);
      }
    }
  }
}

function compare(l: CellValue, r: CellValue): number {
  if (typeof l === 'number' && typeof r === 'number') return l - r;
  if (typeof l === 'boolean' || typeof r === 'boolean') {
    return Number(toBool(l) === true) - Number(toBool(r) === true);
  }
  const ln = typeof l === 'string' ? Number(l) : l === null ? 0 : (l as number);
  const rn = typeof r === 'string' ? Number(r) : r === null ? 0 : (r as number);
  if (typeof ln === 'number' && typeof rn === 'number' && !Number.isNaN(ln) && !Number.isNaN(rn)) {
    return ln - rn;
  }
  const ls = toText(l).toLowerCase();
  const rs = toText(r).toLowerCase();
  return ls < rs ? -1 : ls > rs ? 1 : 0;
}

/** Evaluate every populated cell of a workbook. */
export function evaluateWorkbook(workbook: Workbook): EvalResult {
  const evaluator = new Evaluator(workbook);
  const values = new Map<string, Map<CellKey, CellValue>>();
  for (const sheet of workbook.sheets) {
    const sheetValues = new Map<CellKey, CellValue>();
    for (const key of Object.keys(sheet.cells)) {
      const comma = key.indexOf(',');
      const row = Number(key.slice(0, comma));
      const col = Number(key.slice(comma + 1));
      sheetValues.set(key, evaluator.valueOf(sheet.id, row, col));
    }
    values.set(sheet.id, sheetValues);
  }
  return { values };
}

// ─── Reference rewriting (insert/delete rows & cols, copy/paste shifts) ──────

interface RefRewrite {
  (row: number, col: number, absRow: boolean, absCol: boolean): { row: number; col: number } | null;
}

const REF_TOKEN_RE = /('(?:[^']|'')+'!|[A-Za-z_][A-Za-z0-9_]*!)?(\$?)([A-Za-z]{1,3})(\$?)([0-9]{1,7})(?![A-Za-z0-9_(])/g;

/**
 * Rewrite A1-style references inside a formula. `transform` returns the new
 * coordinates or null to turn the reference into #REF!.
 * Skips string literals and references that belong to other sheets
 * (unless includeOtherSheets is set).
 */
export function rewriteRefs(formula: string, transform: RefRewrite): string {
  // Split out string literals so we never rewrite inside them
  const parts = formula.split(/("(?:[^"]|"")*")/);
  return parts
    .map((part, i) => {
      if (i % 2 === 1) return part; // string literal
      return part.replace(REF_TOKEN_RE, (match, sheetPrefix, absC, colStr, absR, rowStr) => {
        if (sheetPrefix) return match; // cross-sheet refs keep their coordinates
        const col = colIndex(colStr.toUpperCase());
        const row = Number(rowStr) - 1;
        if (col >= MAX_COLS || row >= MAX_ROWS) return match;
        const next = transform(row, col, absR === '$', absC === '$');
        if (!next) return '#REF!';
        return `${absC}${colName(next.col)}${absR}${next.row + 1}`;
      });
    })
    .join('');
}

/** Shift refs for a relative copy/paste by (dRow, dCol); absolute parts stay. */
export function shiftFormula(formula: string, dRow: number, dCol: number): string {
  return rewriteRefs(formula, (row, col, absRow, absCol) => {
    const newRow = absRow ? row : row + dRow;
    const newCol = absCol ? col : col + dCol;
    if (newRow < 0 || newCol < 0 || newRow >= MAX_ROWS || newCol >= MAX_COLS) return null;
    return { row: newRow, col: newCol };
  });
}

/** Adjust refs after inserting `count` rows at `index` (delete with count<0). */
export function adjustForRowChange(formula: string, index: number, count: number): string {
  return rewriteRefs(formula, (row, col) => {
    if (count > 0) {
      return row >= index ? { row: row + count, col } : { row, col };
    }
    const removed = -count;
    if (row >= index && row < index + removed) return null;
    return row >= index + removed ? { row: row - removed, col } : { row, col };
  });
}

/** Adjust refs after inserting `count` cols at `index` (delete with count<0). */
export function adjustForColChange(formula: string, index: number, count: number): string {
  return rewriteRefs(formula, (row, col) => {
    if (count > 0) {
      return col >= index ? { row, col: col + count } : { row, col };
    }
    const removed = -count;
    if (col >= index && col < index + removed) return null;
    return col >= index + removed ? { row, col: col - removed } : { row, col };
  });
}

// ─── Display formatting ───────────────────────────────────────────────────────

export function formatValue(value: CellValue, style?: Cell['style']): string {
  if (value === null) return '';
  if (value instanceof FormulaError) return value.code;
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'string') return value;

  const fmt = style?.format ?? 'auto';
  const decimals = style?.decimals;

  switch (fmt) {
    case 'percent': {
      const d = decimals ?? 2;
      return `${(value * 100).toFixed(d)}%`;
    }
    case 'currency': {
      const d = decimals ?? 2;
      return value.toLocaleString(undefined, {
        minimumFractionDigits: d,
        maximumFractionDigits: d,
      }).replace(/^/, value < 0 ? '' : '') + ' €';
    }
    case 'number': {
      const d = decimals ?? 2;
      return value.toLocaleString(undefined, {
        minimumFractionDigits: d,
        maximumFractionDigits: d,
      });
    }
    default: {
      // auto: trim float noise, keep up to 10 significant digits
      if (Number.isInteger(value)) return String(value);
      const s = String(Number(value.toPrecision(10)));
      return s;
    }
  }
}
