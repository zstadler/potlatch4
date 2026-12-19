type Token = { t: 'num'; v: number } | { t: 'id'; v: string } | { t: 'op'; v: string };
type Node = (vars: Record<string, string | number>) => number | string;

/** Split an expression into numbers, identifiers and operators. */
function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  const re = /\s*(?:(\d+(?:\.\d*)?|\.\d+)|([A-Za-z_:][\w:]*)|(\S))/y;
  let m: RegExpExecArray | null;
  while (re.lastIndex < src.length && (m = re.exec(src))) {
    if (m[1] !== undefined) tokens.push({ t: 'num', v: Number(m[1]) });
    else if (m[2] !== undefined) tokens.push({ t: 'id', v: m[2] });
    else if (m[3] !== undefined) tokens.push({ t: 'op', v: m[3] });
  }
  return tokens;
}

/**
 * A MapCSS eval('...') expression. Potlatch 3 compiled these with an arithmetic expression library; this
 * supports the same arithmetic (+ - * / and parentheses) over numbers and tag names.
 */
export class Expression {
  readonly source: string;
  private root: Node;

  /** Parse `source`. */
  constructor(source: string) {
    this.source = source;
    const tokens = tokenize(source);
    let pos = 0;
    const peek = () => tokens[pos];

    /** expression := term (('+'|'-') term)* */
    function expression(): Node {
      let left = term();
      while (peek()?.t === 'op' && (peek().v === '+' || peek().v === '-')) {
        const op = tokens[pos++].v;
        const a = left;
        const b = term();
        left = op === '+'
          ? vars => { const x = a(vars); const y = b(vars); return typeof x === 'number' && typeof y === 'number' ? x + y : String(x) + String(y); }
          : vars => Number(a(vars)) - Number(b(vars));
      }
      return left;
    }

    /** term := factor (('*'|'/') factor)* */
    function term(): Node {
      let left = factor();
      while (peek()?.t === 'op' && (peek().v === '*' || peek().v === '/')) {
        const op = tokens[pos++].v;
        const a = left;
        const b = factor();
        left = op === '*' ? vars => Number(a(vars)) * Number(b(vars)) : vars => Number(a(vars)) / Number(b(vars));
      }
      return left;
    }

    /** factor := number | identifier | '(' expression ')' | '-' factor */
    function factor(): Node {
      const tok = tokens[pos++];
      if (!tok) return () => NaN;
      if (tok.t === 'num') return () => tok.v;
      if (tok.t === 'id') {
        return vars => {
          const v = vars[tok.v];
          const n = Number(v);
          return v === undefined ? NaN : isNaN(n) ? String(v) : n;
        };
      }
      if (tok.v === '-') {
        const f = factor();
        return vars => -Number(f(vars));
      }
      if (tok.v === '(') {
        const e = expression();
        pos++;
        return e;
      }
      return () => NaN;
    }

    this.root = expression();
  }

  /** Evaluate with tag values (and Potlatch's _width) as variables. */
  exec(vars: Record<string, string | number>): number | string {
    return this.root(vars);
  }
}
