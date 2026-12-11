/**
 * Splits what each model response cost among what it paid for. A response's tokens are exact;
 * how they divide among the operations behind them is estimated from content sizes:
 *  - output: thinking is exact when the agent reports it; the rest is split between the agent's
 *    words and each tool call's input, by size;
 *  - fresh input (uncached input and cache writes): split among what's new since the agent's
 *    previous response (its own words and calls, tool results, your messages), by size. When the
 *    cache was lost (after a pause or a model switch), the context written again is "rebuilt";
 *  - cache reads: split among everything in context since the last compaction, by size.
 * Thinking stays in context, like the rest of the response. What no content accounts for
 * (system prompt, tool definitions, memory, reminders) is the "base".
 * Each agent (the main one, every subagent) has its own context, so its own ledger.
 */
import type { Cost } from './prices.ts';

/** What tokens pay for: a tool call's kind ("read", "command"...), or one of these. */
export type CostCat = string;
export const CAT_WORDS = 'words';
export const CAT_THINKING = 'thinking';
export const CAT_PROMPT = 'prompt';
export const CAT_PLAN = 'plan';
export const CAT_BASE = 'base';
export const CAT_REBUILT = 'rebuilt';

/**
 * Characters per token, for estimating sizes (close enough for splitting, not for counting).
 * Measured on real sessions with current models: 2.2 to 2.7 (older tokenizers count fewer
 * tokens; an estimate on the high side is capped by the true counts).
 */
export const CHARS_PER_TOKEN = 2.5;
/** An image in a tool result, in tokens (roughly). */
const IMAGE_TOKENS = 1600;
/** A cache read under half the previous prompt, past this size, means the cache was lost. */
const REBUILD_MIN = 20_000;

interface Item {
  cat: CostCat;
  tok: number;
  /** The action it belongs to. */
  node?: string;
}

interface AgentLedger {
  /** The response under way: its words and calls so far (its usage comes after them). */
  out: Item[];
  /** New since the previous response. */
  fresh: Item[];
  /** In context: estimated tokens by category. */
  ctx: Map<CostCat, number>;
  ctxTotal: number;
  /** The previous response's prompt (all input tokens); 0 after a compaction. */
  prompt: number;
}

/** A piece of a response's cost: what it paid for, and which part of the bill. */
export interface Share {
  cat: CostCat;
  node?: string;
  part: 'out' | 'fresh' | 'read';
  tok: number;
  usd: number;
}

export interface ResponseTokens {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  /** Of the output, thinking, when reported. */
  thinking?: number;
}

/** Estimated tokens of a text. */
export function estTokens(text: string): number {
  let images = 0;
  for (let i = text.indexOf('[image]'); i >= 0; i = text.indexOf('[image]', i + 7)) images++;
  return (text.length - images * 7) / CHARS_PER_TOKEN + images * IMAGE_TOKENS;
}

export class CostLedger {
  private agents = new Map<string, AgentLedger>();

  private agent(key: string): AgentLedger {
    let a = this.agents.get(key);
    if (!a) {
      a = { out: [], fresh: [], ctx: new Map(), ctxTotal: 0, prompt: 0 };
      this.agents.set(key, a);
    }
    return a;
  }

  /** The agent wrote something (words, a tool call, thinking) in the response under way. */
  out(agent: string, cat: CostCat, tok: number, node?: string): void {
    if (tok > 0) this.agent(agent).out.push({ cat, tok, node });
  }

  /** Something came in for the agent's next response (a tool result, your message). */
  fresh(agent: string, cat: CostCat, tok: number, node?: string): void {
    if (tok > 0) this.agent(agent).fresh.push({ cat, tok, node });
  }

  /** The agent's context was compacted: it starts over from a summary. */
  compact(agent: string): void {
    const a = this.agent(agent);
    a.ctx.clear();
    a.ctxTotal = 0;
    a.fresh = [];
    a.prompt = 0;
  }

  /**
   * One response, with what it cost (USD by kind of token; all zero when the price is unknown):
   * its cost split among what it paid for.
   */
  response(agent: string, t: ResponseTokens, cost: Cost | undefined): Share[] {
    const a = this.agent(agent);
    const shares: Share[] = [];
    const freshTok = t.input + t.cacheWrite;
    const freshUsd = cost ? cost.input + cost.write5m + cost.write1h : 0;
    const readUsd = cost?.read ?? 0;
    const outUsd = cost?.output ?? 0;
    const share = (cat: CostCat, part: Share['part'], tok: number, total: number, usd: number, node?: string) => {
      if (tok <= 0) return;
      shares.push({ cat, part, tok, usd: total > 0 ? (tok / total) * usd : 0, ...(node ? { node } : {}) });
    };

    // Cache reads: what's in context, by size; the rest is the base.
    if (t.cacheRead > 0) {
      const f = a.ctxTotal > 0 ? Math.min(1, t.cacheRead / a.ctxTotal) : 0;
      let left = t.cacheRead;
      for (const [cat, tok] of a.ctx) {
        share(cat, 'read', tok * f, t.cacheRead, readUsd);
        left -= tok * f;
      }
      share(CAT_BASE, 'read', left, t.cacheRead, readUsd);
    }

    // Fresh input: what's new, by size. A lost cache means the old context is written again.
    const newTok = a.fresh.reduce((s, i) => s + i.tok, 0);
    const lost = a.prompt > REBUILD_MIN && t.cacheRead < a.prompt / 2;
    const rebuilt = lost ? Math.max(0, freshTok - newTok) : 0;
    const scale = newTok > 0 ? Math.min(1, (freshTok - rebuilt) / newTok) : 0;
    let left = freshTok - rebuilt;
    for (const i of a.fresh) {
      const tok = i.tok * scale;
      share(i.cat, 'fresh', tok, freshTok, freshUsd, i.node);
      left -= tok;
      if (tok > 0) {
        a.ctx.set(i.cat, (a.ctx.get(i.cat) ?? 0) + tok);
        a.ctxTotal += tok;
      }
    }
    share(CAT_REBUILT, 'fresh', rebuilt, freshTok, freshUsd);
    share(CAT_BASE, 'fresh', left, freshTok, freshUsd);
    a.fresh = [];
    a.prompt = t.input + t.cacheWrite + t.cacheRead;

    // Output: thinking (exact when reported, else by the size of its text), then the rest by size.
    const reported = t.thinking !== undefined;
    const think = Math.min(t.output, reported ? t.thinking! : 0);
    const items = reported ? a.out.filter((i) => i.cat !== CAT_THINKING) : a.out;
    const visTok = items.reduce((s, i) => s + i.tok, 0);
    const rest = t.output - think;
    share(CAT_THINKING, 'out', think, t.output, outUsd);
    if (visTok > 0) for (const i of items) share(i.cat, 'out', (i.tok / visTok) * rest, t.output, outUsd, i.node);
    else share(CAT_THINKING, 'out', rest, t.output, outUsd);
    // All of it is read back with its next response, thinking included.
    a.fresh.push(...items);
    if (think > 0) a.fresh.push({ cat: CAT_THINKING, tok: think });
    else if (visTok <= 0 && rest > 0) a.fresh.push({ cat: CAT_THINKING, tok: rest });
    a.out = [];
    return shares;
  }
}
