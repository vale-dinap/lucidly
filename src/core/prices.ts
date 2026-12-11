/**
 * What Claude models cost, to estimate what a session would cost at API prices. These are the
 * first-party Claude API list prices, in USD per million tokens. A file given with `--prices`
 * overrides them (other platforms, discounts, new models): see `overridePrices`.
 */
export const PRICES_AS_OF = '2026-12-11';

export interface Rates {
  input: number;
  output: number;
  /** Cache writes that last 5 minutes and 1 hour, and cache reads (hits). */
  write5m: number;
  write1h: number;
  read: number;
}

export interface ModelPrice {
  rates: Rates;
  /** Higher rates for long prompts: over `over` tokens of input, cache reads and writes included. */
  long?: { over: number; rates: Rates };
  /** Fast mode: every rate times this. */
  fast?: number;
}

/** Cache writes cost 1.25× the input price (5 minutes) or 2× (1 hour); reads vary by model. */
const r = (input: number, output: number, read: number): Rates => ({ input, output, write5m: input * 1.25, write1h: input * 2, read });

const LIST: Record<string, ModelPrice> = {
  'claude-fable-5-2': { rates: r(8, 40, 0.2), fast: 2 },
  'claude-mythos-5-2': { rates: r(8, 40, 0.2), fast: 2 },
  'claude-fable-5-1': { rates: r(10, 50, 0.25) },
  'claude-mythos-5-1': { rates: r(10, 50, 0.25) },
  'claude-fable-5': { rates: r(10, 50, 1) },
  'claude-mythos-5': { rates: r(10, 50, 1) },
  'claude-opus-5-5': { rates: r(4, 20, 0.2), fast: 2 },
  'claude-opus-5': { rates: r(5, 25, 0.5), fast: 2 },
  'claude-opus-4-8': { rates: r(5, 25, 0.5) },
  'claude-opus-4-7': { rates: r(5, 25, 0.5) },
  'claude-opus-4-6': { rates: r(5, 25, 0.5) },
  'claude-opus-4-5': { rates: r(5, 25, 0.5) },
  'claude-opus-4-1': { rates: r(15, 75, 1.5) },
  'claude-opus-4': { rates: r(15, 75, 1.5) },
  'claude-sonnet-5-5': { rates: r(2, 10, 0.1) },
  'claude-sonnet-5': { rates: r(2, 10, 0.2) },
  'claude-sonnet-4-6': { rates: r(3, 15, 0.3) },
  'claude-sonnet-4-5': { rates: r(3, 15, 0.3) },
  'claude-sonnet-4': { rates: r(3, 15, 0.3) },
  'claude-haiku-5-5': { rates: r(0.1, 0.5, 0.01), long: { over: 100_000, rates: r(0.5, 2.5, 0.05) } },
  'claude-haiku-4-5': { rates: r(1, 5, 0.1) },
};

let prices: Record<string, ModelPrice> = { ...LIST };
let custom: string[] = [];

/** Models whose prices were set with `overridePrices`. */
export const customPrices = (): string[] => [...custom];

/**
 * The price list's name for a model id as agents report it: "claude-opus-4-1-20250805",
 * "anthropic.claude-opus-5-5" or "claude-opus-5-5-fast" are all priced as their model.
 */
export function modelKey(model: string): string | undefined {
  const m = /claude-[a-z]+-\d+(?:-\d{1,2})?(?!\d)/.exec(model.toLowerCase());
  return m?.[0];
}

/**
 * Replaces or adds model prices, e.g. `{"claude-opus-5-5": {"input": 4, "output": 20}}`.
 * Rates left out follow from the input price (cache writes 1.25× and 2×, reads 0.1×), or keep
 * the listed ones when only some change. Returns the models it set.
 */
export function overridePrices(o: Record<string, unknown>): string[] {
  const set: string[] = [];
  for (const [id, raw] of Object.entries(o)) {
    // Keys starting with "_" or "$" are comments ("_note", "$schema").
    if (/^[_$]/.test(id)) continue;
    if (!raw || typeof raw !== 'object') throw new Error(`prices: ${id} should be an object of rates`);
    const v = raw as Partial<Rates> & { fast?: number };
    const key = modelKey(id) ?? id;
    const was = prices[key];
    const input = num(v.input) ?? was?.rates.input;
    const output = num(v.output) ?? was?.rates.output;
    if (input === undefined || output === undefined) throw new Error(`prices: ${id} needs an input and an output price`);
    const same = was && input === was.rates.input;
    const rates: Rates = {
      input,
      output,
      write5m: num(v.write5m) ?? (same ? was.rates.write5m : input * 1.25),
      write1h: num(v.write1h) ?? (same ? was.rates.write1h : input * 2),
      read: num(v.read) ?? (same ? was.rates.read : input * 0.1),
    };
    // New rates for a model with long-prompt rates replace them all.
    prices[key] = { rates, ...(num(v.fast) ? { fast: num(v.fast) } : was?.fast ? { fast: was.fast } : {}) };
    set.push(key);
    if (!custom.includes(key)) custom.push(key);
  }
  return set;
}

/** Back to the list prices (for tests). */
export function resetPrices(): void {
  prices = { ...LIST };
  custom = [];
}

const num = (x: unknown): number | undefined => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : undefined);

export interface Billable {
  /** Fresh input tokens, cache writes (all, and those lasting an hour), cache reads, output. */
  input: number;
  cacheWrite: number;
  cacheWrite1h?: number;
  cacheRead: number;
  output: number;
  /** Fast mode. */
  fast?: boolean;
  /** Where it ran: "us" (US-only inference) costs 1.1×. */
  geo?: string;
}

/** USD for each kind of token in a response. */
export interface Cost {
  input: number;
  write5m: number;
  write1h: number;
  read: number;
  output: number;
  total: number;
}

/** What a response cost, or undefined when its model's price isn't known. */
export function costOf(model: string, u: Billable): Cost | undefined {
  const key = modelKey(model);
  const p = key ? prices[key] : undefined;
  if (!p) return undefined;
  const prompt = u.input + u.cacheWrite + u.cacheRead;
  const rates = p.long && prompt > p.long.over ? p.long.rates : p.rates;
  const fast = u.fast || /-fast\b/.test(model) ? (p.fast ?? 1) : 1;
  const k = (fast * (u.geo === 'us' ? 1.1 : 1)) / 1e6;
  const w1h = Math.min(u.cacheWrite, u.cacheWrite1h ?? 0);
  const c = {
    input: u.input * rates.input * k,
    write5m: (u.cacheWrite - w1h) * rates.write5m * k,
    write1h: w1h * rates.write1h * k,
    read: u.cacheRead * rates.read * k,
    output: u.output * rates.output * k,
  };
  return { ...c, total: c.input + c.write5m + c.write1h + c.read + c.output };
}
