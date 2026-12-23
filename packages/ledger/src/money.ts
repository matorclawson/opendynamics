// Integer minor-unit money. No floats, no silent mixed-currency arithmetic.
export class Money {
  readonly minor: bigint;
  readonly currency: string;
  constructor(minor: bigint, currency: string) {
    if (typeof minor !== "bigint") throw new TypeError("minor units must be a bigint");
    if (typeof currency !== "string") throw new TypeError("currency must be a string");
    if (!/^[A-Z]{3}$/.test(currency)) throw new RangeError("currency must be ISO-4217 uppercase");
    this.minor = minor;
    this.currency = currency;
  }
  add(o: Money): Money { this.same(o); return new Money(this.minor + o.minor, this.currency); }
  sub(o: Money): Money { this.same(o); return new Money(this.minor - o.minor, this.currency); }
  negate(): Money { return new Money(-this.minor, this.currency); }
  private same(o: Money): void {
    if (o.currency !== this.currency) throw new RangeError(`currency mismatch: ${this.currency} vs ${o.currency}`);
  }
}
