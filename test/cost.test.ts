import { test } from 'node:test';
import assert from 'node:assert/strict';
import { costOf, customPrices, modelKey, overridePrices, resetPrices } from '../src/core/prices.ts';
import { CostLedger, estTokens } from '../src/core/cost.ts';
import { Engine } from '../src/core/engine.ts';
import type { LucidlyEvent, ToolStartEvent, UsageEvent } from '../src/core/events.ts';

const near = (a: number | undefined, b: number, what = '') => assert.ok(a !== undefined && Math.abs(a - b) < 1e-9, `${what} ${a} ≠ ${b}`);

test('model ids are priced as their model', () => {
  assert.equal(modelKey('claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(modelKey('claude-opus-4-1-20250805'), 'claude-opus-4-1');
  assert.equal(modelKey('claude-sonnet-4-20250514'), 'claude-sonnet-4');
  assert.equal(modelKey('claude-haiku-4-5-20251001'), 'claude-haiku-4-5');
  assert.equal(modelKey('us.anthropic.claude-sonnet-4-5-20250929-v1:0'), 'claude-sonnet-4-5');
  assert.equal(modelKey('claude-opus-5-5-fast'), 'claude-opus-5-5');
  assert.equal(modelKey('claude-3-5-sonnet-20241022'), undefined);
  assert.equal(modelKey('gpt-5'), undefined);
});

test('a response costs its tokens at its model’s rates: cache writes by lifetime, reads, output', () => {
  // Claude Opus 5.5: $4 in, $20 out, writes $5 (5 min) and $8 (1 hour), reads $0.20.
  const c = costOf('claude-opus-5-5', { input: 1e6, cacheWrite: 3e6, cacheWrite1h: 2e6, cacheRead: 10e6, output: 1e6 })!;
  near(c.input, 4);
  near(c.write5m, 5);
  near(c.write1h, 16);
  near(c.read, 2);
  near(c.output, 20);
  near(c.total, 47);
  // As Claude Code reported it for a real session: its own total, $179.83, from these counts.
  const cc = costOf('claude-opus-5-5', { input: 72937, cacheWrite: 5240999, cacheWrite1h: 5223430, cacheRead: 481302638, output: 2069955 })!;
  assert.equal(cc.total.toFixed(2), '179.83');
  assert.equal(costOf('claude-3-opus', { input: 1, cacheWrite: 0, cacheRead: 0, output: 1 }), undefined);
});

test('Haiku 5.5 costs more past 100K tokens of prompt; fast mode and US-only inference cost more', () => {
  const short = costOf('claude-haiku-5-5', { input: 1000, cacheWrite: 0, cacheRead: 99_000, output: 1e6 })!;
  near(short.output, 0.5);
  const long = costOf('claude-haiku-5-5', { input: 1000, cacheWrite: 0, cacheRead: 100_000, output: 1e6 })!;
  near(long.output, 2.5);
  near(long.read, 0.1e6 * 0.05 / 1e6);
  near(costOf('claude-opus-5-5', { input: 0, cacheWrite: 0, cacheRead: 0, output: 1e6, fast: true })!.total, 40);
  near(costOf('claude-opus-5-5-fast', { input: 0, cacheWrite: 0, cacheRead: 0, output: 1e6 })!.total, 40);
  near(costOf('claude-opus-5-5', { input: 1e6, cacheWrite: 0, cacheRead: 0, output: 0, geo: 'us' })!.total, 4.4);
  // No fast mode for this model: the standard price.
  near(costOf('claude-sonnet-5-5', { input: 0, cacheWrite: 0, cacheRead: 0, output: 1e6, fast: true })!.total, 10);
});

test('prices can be overridden or added, the rest following from the input price', () => {
  try {
    assert.deepEqual(overridePrices({ _note: 'mine', 'claude-opus-5-5': { input: 2, output: 10 }, 'acme-claude-mega-1': { input: 1, output: 2 } }), ['claude-opus-5-5', 'claude-mega-1']);
    const c = costOf('claude-opus-5-5', { input: 1e6, cacheWrite: 1e6, cacheWrite1h: 1e6, cacheRead: 1e6, output: 1e6 })!;
    near(c.input, 2);
    near(c.write1h, 4);
    near(c.read, 0.2);
    near(c.output, 10);
    near(costOf('claude-mega-1', { input: 1e6, cacheWrite: 0, cacheRead: 0, output: 0 })!.total, 1);
    // Only the output changes: the listed input, cache and fast rates stay.
    overridePrices({ 'claude-fable-5-2': { output: 30 } });
    near(costOf('claude-fable-5-2', { input: 0, cacheWrite: 0, cacheRead: 1e6, output: 1e6 })!.total, 30.2);
    assert.deepEqual(customPrices(), ['claude-opus-5-5', 'claude-mega-1', 'claude-fable-5-2']);
    assert.throws(() => overridePrices({ 'claude-new-9': { input: 1 } }), /needs an input and an output/);
  } finally {
    resetPrices();
  }
  near(costOf('claude-opus-5-5', { input: 1e6, cacheWrite: 0, cacheRead: 0, output: 0 })!.total, 4);
});

test('the ledger splits a response: output by what it wrote, new input by what came in, reads by what is in context', () => {
  const L = new CostLedger();
  const opus = (t: { input: number; cacheWrite: number; cacheRead: number; output: number }) => costOf('claude-opus-5-5', t);
  // First response: 30K of base (system prompt, tools), a 1K message; writes some words and a read call.
  L.fresh('', 'prompt', 1000);
  L.out('', 'words', 100);
  L.out('', 'read', 300, 'n1');
  let t = { input: 0, cacheWrite: 31_000, cacheRead: 0, output: 1000, thinking: 600 };
  let s = L.response('', t, opus(t));
  const sum = (cat: string, part?: string) => s.filter((x) => x.cat === cat && (!part || x.part === part)).reduce((a, x) => a + x.tok, 0);
  assert.equal(sum('thinking', 'out'), 600);
  near(sum('words', 'out'), 100, 'words');
  near(sum('read', 'out'), 300, 'read call');
  near(sum('prompt', 'fresh'), 1000);
  near(sum('base', 'fresh'), 30_000);
  assert.equal(s.find((x) => x.cat === 'read')!.node, 'n1');
  // Second: the read's 5K result came in; the previous response (words, call, thinking) is read back.
  L.fresh('', 'read', 5000, 'n1');
  t = { input: 0, cacheWrite: 6000, cacheRead: 31_000, output: 50, thinking: 0 };
  s = L.response('', t, opus(t));
  near(sum('read', 'fresh'), 5300, 'call and result');
  near(sum('thinking', 'fresh'), 600);
  near(sum('words', 'fresh'), 100);
  // In context: the prompt (1K), nothing else yet; the rest of the 31K read is the base.
  near(sum('prompt', 'read'), 1000);
  near(sum('base', 'read'), 30_000);
  const usd = s.reduce((a, x) => a + x.usd, 0);
  near(usd, opus(t)!.total, 'shares add up to the response');
});

test('the ledger: a lost cache is rebuilt, a compaction starts over', () => {
  const L = new CostLedger();
  const go = (fresh: number, read: number) => L.response('', { input: 0, cacheWrite: fresh, cacheRead: read, output: 10 }, undefined);
  go(50_000, 0);
  L.fresh('', 'command', 2000);
  // The cache was lost after a pause: the whole context is written again.
  let s = go(52_000, 0);
  assert.equal(Math.round(s.find((x) => x.cat === 'rebuilt')!.tok), 50_000 - 10);
  assert.equal(Math.round(s.find((x) => x.cat === 'command' && x.part === 'fresh')!.tok), 2000);
  // After a compaction, a small prompt and no reads are not a lost cache.
  L.compact('');
  s = go(8000, 0);
  assert.equal(s.find((x) => x.cat === 'rebuilt'), undefined);
  assert.equal(estTokens('[image]'), 1600);
});

let call = 0;
const tool = (label: string, kind: ToolStartEvent['kind'] = 'command', scope?: string): ToolStartEvent => ({
  type: 'tool.start',
  callId: `c${++call}`,
  tool: 'Bash',
  kind,
  label,
  size: 250,
  ...(scope ? { scope } : {}),
});
const use = (o: Partial<UsageEvent> = {}): UsageEvent => ({ type: 'usage', model: 'claude-opus-5-5', input: 0, cacheWrite: 10_000, cacheRead: 40_000, output: 2000, thinking: 500, effort: 'high', ...o });

test('the engine: cost on the run, its models, effort levels, tasks, steps, actions and subagents', () => {
  const e = new Engine();
  const t1 = tool('$ npm test');
  const t2 = tool('$ npm test --fix');
  const ag: ToolStartEvent = { ...tool('Subagent: read docs', 'agent'), tool: 'Agent', spawnsAgent: true };
  const t3 = tool('Read docs.md', 'read', ag.callId);
  const evs: LucidlyEvent[] = [
    { type: 'user.prompt', text: 'Fix the tests please' },
    { type: 'agent.text', text: 'Running the tests.' },
    t1,
    use(),
    { type: 'tool.end', callId: t1.callId, ok: false, output: 'FAIL '.repeat(2000) },
    t2,
    use({ effort: 'xhigh' }),
    { type: 'tool.end', callId: t2.callId, ok: true, output: 'ok' },
    ag,
    use(),
    t3,
    use({ scope: ag.callId, model: 'claude-haiku-5-5', cacheWrite: 1000, cacheRead: 0, output: 100, thinking: undefined, effort: undefined }),
    { type: 'tool.end', callId: t3.callId, ok: true, output: 'docs', scope: ag.callId },
    { type: 'tool.end', callId: ag.callId, ok: true, output: 'summary of docs' },
    use({ model: 'claude-mystery-1' }),
    { type: 'turn.end' },
  ];
  e.applyAll(evs);
  const u = e.run.usage!;
  const sp = u.spend!;
  const opus = costOf('claude-opus-5-5', use())!.total;
  const haiku = costOf('claude-haiku-5-5', use({ cacheWrite: 1000, cacheRead: 0, output: 100 }))!.total;
  near(u.usd, 3 * opus + haiku, 'run');
  near(u.byModel['claude-opus-5-5'].usd, 3 * opus);
  near(u.byModel['claude-haiku-5-5'].usd, haiku);
  assert.equal(u.byModel['claude-mystery-1'].usd, undefined);
  assert.deepEqual(sp.unpriced, ['claude-mystery-1']);
  assert.equal(u.thinking, 2000);
  near(sp.byEffort.high, 2 * opus);
  near(sp.byEffort.xhigh, opus);
  near(sp.byEffort[''], haiku);
  near(sp.sub, haiku);
  near(Object.values(sp.byPart).reduce((a, b) => a + b, 0), u.usd!, 'parts');
  near(Object.values(sp.byCat).reduce((a, c) => a + c.out + c.fresh + c.read, 0), u.usd!, 'categories');
  // The task and its step hold it all; the subagent, its own responses.
  const g = e.nodes.get(e.run.goals[0])!;
  near(g.usage!.usd, u.usd!);
  const agent = [...e.nodes.values()].find((n) => n.origin === 'subagent')!;
  near(agent.usage!.usd, haiku);
  // Actions carry their direct cost; the failed one's (call and error) is its step's failure cost.
  const a1 = e.nodes.get([...e.nodes.values()].find((n) => n.title === '$ npm test')!.id)!;
  const a2 = [...e.nodes.values()].find((n) => n.title === '$ npm test --fix')!;
  assert.ok(a1.usd! > 0 && a2.usd! > 0);
  assert.ok(a1.usd! > a2.usd!, 'the failure’s long error costs more than an "ok"');
  near(sp.failed, a1.usd!, 'failed');
  const step = e.nodes.get(a1.parent!)!;
  near(step.usage!.failUsd, a1.usd!);
  near(g.usage!.failUsd, a1.usd!);
  // Snapshots carry a copy.
  const snap = e.snapshot();
  snap.run.usage!.spend!.failed = 0;
  assert.ok(e.run.usage!.spend!.failed > 0);
});
