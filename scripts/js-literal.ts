// T-07 / FR-24: a strict reader for the JS data literals of the legacy prototype. It accepts only
// arrays, objects (identifier or string keys), strings, numbers, booleans and null — anything else
// (a call, a variable, a template) is an error — so nothing from the page is ever executed. O(n).

export type Literal = string | number | boolean | null | Literal[] | { [k: string]: Literal };

const ESCAPES: Record<string, string> = {
  n: '\n',
  t: '\t',
  r: '\r',
  '\\': '\\',
  "'": "'",
  '"': '"',
};

class Reader {
  readonly src: string;
  i: number;

  constructor(src: string, i: number) {
    this.src = src;
    this.i = i;
  }

  fail(what: string): never {
    throw new SyntaxError(`${what} at offset ${this.i}`);
  }

  skip(): void {
    while (/\s/.test(this.src[this.i] ?? '')) this.i += 1;
  }

  eat(ch: string): boolean {
    this.skip();
    if (this.src[this.i] !== ch) return false;
    this.i += 1;
    return true;
  }

  value(): Literal {
    this.skip();
    const c = this.src[this.i];
    if (c === '[') return this.array();
    if (c === '{') return this.object();
    if (c === "'" || c === '"') return this.string();
    const m = /^(?:(-?\d+(?:\.\d+)?)|true|false|null)/.exec(this.src.slice(this.i, this.i + 40));
    if (!m) this.fail('unsupported literal');
    this.i += m[0].length;
    return m[1] !== undefined ? Number(m[1]) : (JSON.parse(m[0]) as boolean | null);
  }

  string(): string {
    const quote = this.src[this.i];
    let out = '';
    for (this.i += 1; this.src[this.i] !== quote; this.i += 1) {
      const c = this.src[this.i];
      if (c === undefined || c === '\n') this.fail('unterminated string');
      if (c !== '\\') {
        out += c;
        continue;
      }
      this.i += 1;
      const e = this.src[this.i] ?? '';
      if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(this.src.slice(this.i + 1, this.i + 5))) {
        out += String.fromCharCode(Number.parseInt(this.src.slice(this.i + 1, this.i + 5), 16));
        this.i += 4;
      } else if (e in ESCAPES) out += ESCAPES[e];
      else this.fail('unsupported escape');
    }
    this.i += 1;
    return out;
  }

  array(): Literal[] {
    this.i += 1;
    const out: Literal[] = [];
    while (!this.eat(']')) {
      out.push(this.value());
      if (!this.eat(',') && this.src[this.i] !== ']') this.fail('expected , or ]');
    }
    return out;
  }

  object(): { [k: string]: Literal } {
    this.i += 1;
    const out: { [k: string]: Literal } = {};
    while (!this.eat('}')) {
      this.skip();
      const c = this.src[this.i];
      const m = /^[A-Za-z_$][\w$]*/.exec(this.src.slice(this.i, this.i + 64));
      let key: string;
      if (c === "'" || c === '"') key = this.string();
      else if (m) {
        key = m[0];
        this.i += key.length;
      } else this.fail('expected a key');
      if (!this.eat(':')) this.fail('expected :');
      Object.defineProperty(out, key, { value: this.value(), enumerable: true, writable: true });
      if (!this.eat(',') && this.src[this.i] !== '}') this.fail('expected , or }');
    }
    return out;
  }
}

/** Parses the literal assigned by the first `const NAME=` in `src`. */
export function readConst(src: string, name: string): Literal {
  const m = new RegExp(`\\bconst ${name}\\s*=\\s*`).exec(src);
  if (!m) throw new Error(`const ${name} not found`);
  const r = new Reader(src, m.index + m[0].length);
  const value = r.value();
  if (!r.eat(';')) r.fail(`expected ; after ${name}`);
  return value;
}
