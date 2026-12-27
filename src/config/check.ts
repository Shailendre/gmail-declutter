/**
 * Tiny validation helper for the three deployment files. Produces messages a
 * person can act on, e.g. `policy.json: labels[2].archive must be true or false`.
 */
export class Checker {
  readonly problems: string[] = [];
  constructor(private readonly file: string) {}

  fail(path: string, message: string) {
    this.problems.push(`${this.file}: ${path ? `${path} ` : ""}${message}`);
  }

  isObject(v: unknown, path: string): v is Record<string, unknown> {
    if (v && typeof v === "object" && !Array.isArray(v)) return true;
    this.fail(path, "must be an object");
    return false;
  }

  /** Flags keys that aren't allowed: almost always a typo in hand-written JSON. */
  knownKeys(obj: Record<string, unknown>, path: string, allowed: string[]) {
    for (const k of Object.keys(obj)) {
      if (k === "$schema" || k === "$comment") continue;
      if (!allowed.includes(k)) {
        this.fail(path ? `${path}.${k}` : k, `is not a known setting (allowed: ${allowed.join(", ")})`);
      }
    }
  }

  str(v: unknown, path: string, opts: { min?: number; max?: number; pattern?: RegExp; hint?: string } = {}): v is string {
    if (typeof v !== "string") {
      this.fail(path, "must be a string");
      return false;
    }
    const t = v.trim();
    if (opts.min !== undefined && t.length < opts.min) {
      this.fail(path, `must be at least ${opts.min} characters`);
      return false;
    }
    if (opts.max !== undefined && t.length > opts.max) {
      this.fail(path, `must be at most ${opts.max} characters`);
      return false;
    }
    if (opts.pattern && !opts.pattern.test(t)) {
      this.fail(path, opts.hint ?? `has an invalid format`);
      return false;
    }
    return true;
  }

  bool(v: unknown, path: string): v is boolean {
    if (typeof v === "boolean") return true;
    this.fail(path, "must be true or false");
    return false;
  }

  num(v: unknown, path: string, min: number, max: number, opts: { integer?: boolean; minExclusive?: boolean } = {}): v is number {
    const ok =
      typeof v === "number" &&
      Number.isFinite(v) &&
      (opts.minExclusive ? v > min : v >= min) &&
      v <= max &&
      (!opts.integer || Number.isInteger(v));
    if (!ok) {
      const range = `${opts.minExclusive ? "greater than" : "from"} ${min} ${opts.minExclusive ? "and at most" : "to"} ${max}`;
      this.fail(path, `must be ${opts.integer ? "a whole number" : "a number"} ${range}`);
    }
    return ok;
  }
}
