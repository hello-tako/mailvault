/**
 * IMAP command reader and tokenizer.
 *
 * The reader turns a TCP byte stream into complete commands, handling synchronizing literals
 * ({n}: the server must answer "+" before the client sends n bytes) and LITERAL+ ({n+}: the bytes
 * follow at once). The tokenizer turns one command into atoms, strings (quoted or literal), NIL
 * and parenthesized lists. Fetch attributes such as BODY.PEEK[HEADER.FIELDS (FROM TO)]<0.512>
 * stay one atom, brackets and all.
 */

export type Token =
  | { t: "atom"; v: string }
  | { t: "str"; v: Buffer }
  | { t: "list"; v: Token[] }
  | { t: "nil" };

export class ParseError extends Error {}

const LIT = "\u0000";

export interface ReaderEvents {
  onCommand(text: string, literals: Buffer[]): void;
  onContinue(): void;
  onTooLarge(): void;
}

export class CommandReader {
  private buf: Buffer = Buffer.alloc(0);
  private text = "";
  private literals: Buffer[] = [];
  private literalRemaining = 0;
  private literalChunks: Buffer[] = [];
  private discarding = false;
  /** When set, every complete line goes here instead (IDLE's DONE, AUTHENTICATE responses). */
  lineHandler: ((line: string) => void) | null = null;
  paused = false;

  constructor(
    private readonly events: ReaderEvents,
    private readonly maxLine = 64 * 1024,
    private readonly maxLiteral = 30 * 1024 * 1024,
  ) {}

  feed(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    this.drain();
  }

  drain(): void {
    while (!this.paused) {
      if (this.literalRemaining > 0) {
        if (this.buf.length === 0) return;
        const take = Math.min(this.literalRemaining, this.buf.length);
        if (!this.discarding) this.literalChunks.push(this.buf.subarray(0, take));
        this.buf = this.buf.subarray(take);
        this.literalRemaining -= take;
        if (this.literalRemaining === 0) {
          if (!this.discarding) {
            this.literals.push(Buffer.concat(this.literalChunks));
            this.text += `${LIT}${this.literals.length - 1}${LIT}`;
          }
          this.literalChunks = [];
        }
        continue;
      }
      const idx = this.buf.indexOf(0x0a);
      if (idx === -1) {
        if (this.buf.length > this.maxLine) {
          this.buf = Buffer.alloc(0);
          this.reset();
          this.events.onTooLarge();
        }
        return;
      }
      let line = this.buf.subarray(0, idx).toString("latin1");
      this.buf = this.buf.subarray(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (this.lineHandler && this.text === "" && this.literals.length === 0) {
        this.lineHandler(line);
        continue;
      }
      const m = /\{(\d{1,10})(\+)?\}$/.exec(line);
      if (m) {
        const n = Number(m[1]);
        this.text += line.slice(0, m.index);
        const tooBig = n > this.maxLiteral;
        if (tooBig && !m[2]) {
          // Never ask for bytes we would refuse: answer the command now.
          this.reset();
          this.events.onTooLarge();
          continue;
        }
        this.discarding = this.discarding || tooBig;
        this.literalRemaining = n;
        if (!m[2]) this.events.onContinue();
        if (n === 0) {
          this.literals.push(Buffer.alloc(0));
          this.text += `${LIT}${this.literals.length - 1}${LIT}`;
        }
        continue;
      }
      this.text += line;
      const text = this.text;
      const literals = this.literals;
      const discarded = this.discarding;
      this.reset();
      if (discarded) this.events.onTooLarge();
      else this.events.onCommand(text, literals);
    }
  }

  private reset(): void {
    this.text = "";
    this.literals = [];
    this.literalChunks = [];
    this.literalRemaining = 0;
    this.discarding = false;
  }
}

/** Tokenize one command line (literals were replaced by markers the reader inserted). */
export function tokenize(text: string, literals: Buffer[]): Token[] {
  let i = 0;
  const parseList = (closing: string | null): Token[] => {
    const out: Token[] = [];
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === " ") {
        i += 1;
        continue;
      }
      if (closing && ch === closing) {
        i += 1;
        return out;
      }
      if (ch === "(") {
        i += 1;
        out.push({ t: "list", v: parseList(")") });
        continue;
      }
      if (ch === ")") throw new ParseError("Unexpected )");
      if (ch === '"') {
        i += 1;
        let s = "";
        while (i < text.length && text[i] !== '"') {
          if (text[i] === "\\" && i + 1 < text.length) i += 1;
          s += text[i];
          i += 1;
        }
        if (text[i] !== '"') throw new ParseError("Unterminated string");
        i += 1;
        out.push({ t: "str", v: Buffer.from(s, "latin1") });
        continue;
      }
      if (ch === LIT) {
        const end = text.indexOf(LIT, i + 1);
        const n = Number(text.slice(i + 1, end));
        out.push({ t: "str", v: literals[n] ?? Buffer.alloc(0) });
        i = end + 1;
        continue;
      }
      let atom = "";
      while (i < text.length) {
        const c = text[i]!;
        if (c === " " || c === "(" || c === ")" || c === LIT) break;
        if (c === "[") {
          let depth = 0;
          while (i < text.length) {
            const d = text[i]!;
            atom += d;
            i += 1;
            if (d === "[") depth += 1;
            else if (d === "]") {
              depth -= 1;
              if (depth === 0) break;
            }
          }
          continue;
        }
        atom += c;
        i += 1;
      }
      out.push(atom.toUpperCase() === "NIL" ? { t: "nil" } : { t: "atom", v: atom });
    }
    if (closing) throw new ParseError("Unterminated list");
    return out;
  };
  return parseList(null);
}

export function tokText(t: Token | undefined): string | null {
  if (!t) return null;
  if (t.t === "atom") return t.v;
  if (t.t === "str") return t.v.toString("utf8");
  return null;
}

/** Quote a string for a response: quoted when safe, literal otherwise. */
export function quote(value: string | Buffer | null | undefined): string | Buffer {
  if (value === null || value === undefined) return "NIL";
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
  // eslint-disable-next-line no-control-regex
  const safe = buf.length < 1000 && !buf.some((b) => b === 0x0d || b === 0x0a || b === 0 || b > 0x7e);
  if (safe) {
    return `"${buf.toString("latin1").replace(/[\\"]/g, (c) => `\\${c}`)}"`;
  }
  return Buffer.concat([Buffer.from(`{${buf.length}}\r\n`, "latin1"), buf]);
}

/** Join response parts (strings and literal Buffers) into one Buffer. */
export function joinParts(parts: Array<string | Buffer>): Buffer {
  return Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p, "utf8"))));
}
