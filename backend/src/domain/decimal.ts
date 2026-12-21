/**
 * Exact fixed-point decimals for money (SRS 7.3 "monetary values shall use DECIMAL",
 * BR-020). Values are BigInt scaled by 10^6; results round half away from zero.
 */
const SCALE = BigInt(1000000);
const ZERO = BigInt(0);
const TWO = BigInt(2);

export class Dec {
  private constructor(readonly v: bigint) {}

  static of(x: string | number | Dec | null | undefined): Dec {
    if (x instanceof Dec) return x;
    if (x === null || x === undefined || x === '') return new Dec(ZERO);
    const s = typeof x === 'number' ? x.toFixed(6) : String(x).trim();
    const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(s);
    if (!m) throw new Error(`Invalid decimal: ${s}`);
    const frac = (m[3] || '').padEnd(7, '0');
    let v = BigInt(m[2]) * SCALE + BigInt(frac.slice(0, 6));
    if (Number(frac[6]) >= 5) v += BigInt(1); // round the 7th digit
    return new Dec(m[1] ? -v : v);
  }

  static zero(): Dec {
    return new Dec(ZERO);
  }

  private static divRound(n: bigint, d: bigint): bigint {
    if (d === ZERO) throw new Error('Division by zero');
    const neg = n < ZERO !== d < ZERO;
    const an = n < ZERO ? -n : n;
    const ad = d < ZERO ? -d : d;
    let q = an / ad;
    if ((an % ad) * TWO >= ad) q += BigInt(1);
    return neg ? -q : q;
  }

  add(o: Dec | string | number): Dec {
    return new Dec(this.v + Dec.of(o).v);
  }
  sub(o: Dec | string | number): Dec {
    return new Dec(this.v - Dec.of(o).v);
  }
  mul(o: Dec | string | number): Dec {
    return new Dec(Dec.divRound(this.v * Dec.of(o).v, SCALE));
  }
  div(o: Dec | string | number): Dec {
    return new Dec(Dec.divRound(this.v * SCALE, Dec.of(o).v));
  }
  /** Rounds to 2 decimal places, half away from zero. */
  cents(): Dec {
    const unit = SCALE / BigInt(100);
    return new Dec(Dec.divRound(this.v, unit) * unit);
  }
  max(o: Dec | string | number): Dec {
    const b = Dec.of(o);
    return this.v >= b.v ? this : b;
  }
  min(o: Dec | string | number): Dec {
    const b = Dec.of(o);
    return this.v <= b.v ? this : b;
  }
  isZero(): boolean {
    return this.v === ZERO;
  }
  gt(o: Dec | string | number): boolean {
    return this.v > Dec.of(o).v;
  }
  lt(o: Dec | string | number): boolean {
    return this.v < Dec.of(o).v;
  }
  /** Fixed string with `dp` decimals (rounded half away from zero). */
  toFixed(dp = 2): string {
    const unit = SCALE / BigInt(10 ** dp);
    const r = Dec.divRound(this.v, unit);
    const neg = r < ZERO;
    const s = (neg ? -r : r).toString().padStart(dp + 1, '0');
    const out = dp ? `${s.slice(0, -dp)}.${s.slice(-dp)}` : s;
    return neg ? `-${out}` : out;
  }
  toNumber(): number {
    return Number(this.toFixed(6));
  }
  toString(): string {
    return this.toFixed(2);
  }
}

export const sum = (xs: Dec[]) => xs.reduce((a, b) => a.add(b), Dec.zero());
