import { beforeEach, describe, expect, it } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { Agent, type AgentActions, type AgentSink, type MessagesStreamer } from '../../src/agent/agent.js';
import { loadConfig } from '../../src/config.js';
import type { ActionResult } from '../../src/crm/actions.js';

const cfg = loadConfig({ ANTHROPIC_API_KEY: 'x' });
let n = 0;
const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } as Anthropic.Usage;
const msg = (content: Anthropic.ContentBlock[], stop: Anthropic.StopReason): Anthropic.Message =>
  ({ id: `m${n++}`, type: 'message', role: 'assistant', model: cfg.claudeModel, content, stop_reason: stop, stop_sequence: null, usage }) as Anthropic.Message;
const toolUse = (name: string, input: unknown, text = '') =>
  msg([...(text ? [{ type: 'text', text, citations: null } as Anthropic.TextBlock] : []), { type: 'tool_use', id: `t${n++}`, name, input } as Anthropic.ToolUseBlock], 'tool_use');
const endTurn = (text: string) => msg([{ type: 'text', text, citations: null } as Anthropic.TextBlock], 'end_turn');

class FakeStreamer implements MessagesStreamer {
  params: Anthropic.MessageStreamParams[] = [];
  constructor(private script: (Anthropic.Message | Error)[]) {}
  stream(params: Anthropic.MessageStreamParams) {
    this.params.push(structuredClone(params));
    const next = this.script.shift() ?? endTurn('(script ended)');
    const listeners: ((d: string) => void)[] = [];
    return {
      on: (_ev: 'text', cb: (d: string) => void) => { listeners.push(cb); },
      finalMessage: async () => {
        if (next instanceof Error) throw next;
        for (const b of next.content) if (b.type === 'text') listeners.forEach((l) => l(b.text));
        return next;
      },
    };
  }
  /** The i-th tool_result block sent back to the model, across all requests. */
  lastToolResult(i: number): Anthropic.ToolResultBlockParam {
    const last = this.params[this.params.length - 1]!;
    const results = last.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === 'tool_result');
    return results[i] as Anthropic.ToolResultBlockParam;
  }
}

const snap = { route: '#Lead', title: 'Leads', text: 'Route: #Lead\nPage:\n- heading "Leads"', chars: 30 };
class FakeActions implements AgentActions {
  calls: unknown[][] = [];
  private r = (ok = true): Promise<ActionResult> => Promise.resolve({ ok, message: ok ? 'done' : 'failed', snapshot: snap });
  open(route: string) { this.calls.push(['open', route]); return this.r(); }
  click(ref: string) { this.calls.push(['click', ref]); return this.r(); }
  fill(ref: string, text: string) { this.calls.push(['fill', ref, text]); return this.r(); }
  select(ref: string, option: string) { this.calls.push(['select', ref, option]); return this.r(); }
  press(key: string) { this.calls.push(['press', key]); return this.r(); }
  snapshot() { return this.r(); } // reading the page is not an action; not recorded
  screenshot() { this.calls.push(['screenshot']); return Promise.resolve({ jpegBase64: 'AAAA' }); }
}

class Sink implements AgentSink {
  said: string[] = [];
  steps: { tool: string; ok: boolean }[] = [];
  costs = 0;
  errors: unknown[] = [];
  say(t: string) { this.said.push(t); }
  step(e: { tool: string; ok: boolean }) { this.steps.push(e); }
  usage() { this.costs++; }
  error(e: unknown) { this.errors.push(e); }
}

let fakeActions: FakeActions;
let sink: Sink;
beforeEach(() => { fakeActions = new FakeActions(); sink = new Sink(); });

describe('Agent', () => {
  it('runs tools until end_turn and returns the final text', async () => {
    const fake = new FakeStreamer([toolUse('open', { route: '#Lead/create' }), endTurn('Lead created.')]);
    const r = await new Agent({ actions: fakeActions, client: fake, cfg }).handle('create a lead', sink);
    expect(fakeActions.calls).toEqual([['open', '#Lead/create']]);
    expect(r).toMatchObject({ reply: 'Lead created.', toolCalls: 1, stopped: 'done' });
    expect(sink.steps).toEqual([expect.objectContaining({ tool: 'open', ok: true })]);
    expect(sink.costs).toBe(2);
  });

  it('stops at the tool-call cap', async () => {
    const fake = new FakeStreamer(Array.from({ length: 25 }, () => toolUse('snapshot', {})));
    const r = await new Agent({ actions: fakeActions, client: fake, cfg: { ...cfg, maxToolCallsPerRequest: 20 } }).handle('x', sink);
    expect(r.stopped).toBe('cap');
    expect(r.toolCalls).toBe(20);
    expect(r.reply).toMatch(/step limit/);
    expect(fake.params).toHaveLength(20);
  });

  it('returns invalid tool input as an error result, not a crash', async () => {
    const fake = new FakeStreamer([toolUse('click', { nope: 1 }), endTurn('Sorry.')]);
    const r = await new Agent({ actions: fakeActions, client: fake, cfg }).handle('x', sink);
    expect(fake.lastToolResult(0)).toMatchObject({ is_error: true });
    expect(fakeActions.calls).toEqual([]);
    expect(r.stopped).toBe('done');
  });

  it('offers no say tool: text before a tool call is already spoken, a tool would cost a round-trip', async () => {
    const fake = new FakeStreamer([endTurn('Done.')]);
    await new Agent({ actions: fakeActions, client: fake, cfg }).handle('x', sink);
    expect(fake.params[0]!.tools!.map((t) => (t as { name: string }).name)).toEqual(['snapshot', 'open', 'click', 'fill', 'select', 'press', 'screenshot']);
  });

  it('speaks streamed text that precedes a tool call', async () => {
    const fake = new FakeStreamer([toolUse('open', { route: '#Lead' }, 'Opening Leads. '), endTurn('Here they are.')]);
    await new Agent({ actions: fakeActions, client: fake, cfg }).handle('x', sink);
    expect(sink.said).toEqual(['Opening Leads.', 'Here they are.']);
  });

  it('sends model, effort and caching per spec', async () => {
    const fake = new FakeStreamer([endTurn('hi')]);
    await new Agent({ actions: fakeActions, client: fake, cfg }).handle('x', sink);
    expect(fake.params[0]).toMatchObject({ model: 'claude-haiku-5-5', output_config: { effort: 'high' }, cache_control: { type: 'ephemeral' }, max_tokens: 16000 });
    expect(fake.params[0]!.tool_choice).toBeUndefined();
    expect(fake.params[0]!.thinking).toBeUndefined();
    for (const t of fake.params[0]!.tools as Anthropic.Tool[]) expect(t).toMatchObject({ strict: true, eager_input_streaming: true });
  });

  it('tells the model when a request came through speech recognition, and only then', async () => {
    const fake = new FakeStreamer([endTurn('A lead for Ada Kessler — is that right?'), endTurn('ok')]);
    const agent = new Agent({ actions: fakeActions, client: fake, cfg });
    await agent.handle('create a lead for Ada Kessler', sink, undefined, { spoken: true });
    await agent.handle('open leads', sink);
    const [spoken, , typed] = fake.params[1]!.messages.map((m) => JSON.stringify(m.content));
    expect(spoken).toMatch(/speech recognition/i);
    expect(typed).not.toMatch(/speech recognition/i);
  });

  it('includes the current page with the user request', async () => {
    const fake = new FakeStreamer([endTurn('hi')]);
    await new Agent({ actions: fakeActions, client: fake, cfg }).handle('open leads', sink);
    expect(JSON.stringify(fake.params[0]!.messages[0])).toContain('Route: #Lead');
  });

  it('keeps the conversation across requests so follow-ups work', async () => {
    const fake = new FakeStreamer([endTurn('Lead created.'), endTurn('Email added.')]);
    const agent = new Agent({ actions: fakeActions, client: fake, cfg });
    await agent.handle('create a lead for Anna', sink);
    await agent.handle('add her email', sink);
    const second = JSON.stringify(fake.params[1]!.messages);
    expect(second).toContain('create a lead for Anna');
    expect(second).toContain('Lead created.');
  });

  const thinking = { type: 'thinking', thinking: 'plan', signature: 'sig' } as Anthropic.ThinkingBlock;
  const thinkThenOpen = () => msg([thinking, { type: 'tool_use', id: `t${n++}`, name: 'open', input: { route: '#Lead' } } as Anthropic.ToolUseBlock], 'tool_use');

  it('replays earlier turns byte-for-byte, so their thinking blocks stay valid', async () => {
    const fake = new FakeStreamer([thinkThenOpen(), endTurn('Lead created.'), endTurn('Email added.')]);
    const agent = new Agent({ actions: fakeActions, client: fake, cfg });
    await agent.handle('create a lead for Anna', sink);
    await agent.handle('add her email', sink);
    const before = fake.params[1]!.messages;
    expect(fake.params[2]!.messages.slice(0, before.length)).toEqual(before);
  });

  it('compacts a long history: earlier pages omitted and every thinking block removed', async () => {
    const fake = new FakeStreamer([thinkThenOpen(), endTurn('Lead created.'), endTurn('Email added.')]);
    const agent = new Agent({ actions: fakeActions, client: fake, cfg, compactAtChars: 10 });
    await agent.handle('create a lead for Anna', sink);
    await agent.handle('add her email', sink);
    const sent = fake.params[2]!.messages;
    expect(JSON.stringify(sent)).not.toContain('"thinking"');
    expect(JSON.stringify(sent[0])).toContain('(earlier page omitted)');
    expect(JSON.stringify(sent.at(-1))).toContain('Route: #Lead');
  });

  it('runs no tools when the model refuses', async () => {
    const fake = new FakeStreamer([msg([{ type: 'tool_use', id: 'tx', name: 'open', input: { route: '#Lead' } } as Anthropic.ToolUseBlock], 'refusal')]);
    const r = await new Agent({ actions: fakeActions, client: fake, cfg }).handle('x', sink);
    expect(fakeActions.calls).toEqual([]);
    expect(r.stopped).toBe('error');
  });

  it('turns an API error into a short spoken apology and stays usable', async () => {
    const fake = new FakeStreamer([Object.assign(new Error('overloaded'), { status: 529 }), endTurn('Back.')]);
    const agent = new Agent({ actions: fakeActions, client: fake, cfg });
    const r = await agent.handle('x', sink);
    expect(r.stopped).toBe('error');
    expect(sink.said.at(-1)).toMatch(/sorry/i);
    expect(sink.errors).toEqual([expect.objectContaining({ message: "overloaded" })]);
    const r2 = await agent.handle('y', sink);
    expect(r2.reply).toBe('Back.');
    expect(fake.params[1]!.messages.filter((m) => m.role === 'user')).toHaveLength(1);
  });

  it('stops when aborted and leaves no half-finished turn behind', async () => {
    const ctrl = new AbortController();
    const fake = new FakeStreamer([toolUse('open', { route: '#Lead' }), endTurn('never')]);
    class AbortingActions extends FakeActions { override open(r: string) { ctrl.abort(); return super.open(r); } }
    const agent = new Agent({ actions: new AbortingActions(), client: fake, cfg });
    const r = await agent.handle('x', sink, ctrl.signal);
    expect(r.stopped).toBe('aborted');
    expect(fake.params).toHaveLength(1);
  });

  describe('interrupted by the user (barge-in)', () => {
    /** Every tool_use the model is shown has exactly one tool_result. */
    function pairedToolCalls(params: Anthropic.MessageStreamParams): boolean {
      const blocks = params.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
      const uses = blocks.filter((b) => b.type === 'tool_use').map((b) => (b as Anthropic.ToolUseBlockParam).id);
      const results = blocks.filter((b) => b.type === 'tool_result').map((b) => (b as Anthropic.ToolResultBlockParam).tool_use_id);
      return uses.length > 0 && JSON.stringify(uses) === JSON.stringify(results);
    }

    it('after a step ran, the next request still sees that step and that it was interrupted', async () => {
      const ctrl = new AbortController();
      const fake = new FakeStreamer([toolUse('open', { route: '#Lead/create' }), endTurn('Okay.')]);
      class AbortingActions extends FakeActions { override open(r: string) { ctrl.abort(); return super.open(r); } }
      const agent = new Agent({ actions: new AbortingActions(), client: fake, cfg });
      expect((await agent.handle('Create a lead for Anna Schmidt', sink, ctrl.signal)).stopped).toBe('aborted');
      await agent.handle('Wait, add her email too', sink);
      const next = fake.params[1]!;
      const sent = JSON.stringify(next.messages);
      expect(sent).toContain('Create a lead for Anna Schmidt');
      expect(sent).toContain('#Lead/create');
      expect(pairedToolCalls(next)).toBe(true);
      const last = next.messages[next.messages.length - 1]!;
      expect(String(last.content)).toMatch(/interrupted/i);
      expect(String(last.content)).toContain('Wait, add her email too');
    });

    it('tool calls that had not run yet are reported as not run', async () => {
      const ctrl = new AbortController();
      const two = msg([
        { type: 'tool_use', id: 'ta', name: 'open', input: { route: '#Lead/create' } } as Anthropic.ToolUseBlock,
        { type: 'tool_use', id: 'tb', name: 'click', input: { ref: 'e1' } } as Anthropic.ToolUseBlock,
      ], 'tool_use');
      const fake = new FakeStreamer([two, endTurn('Okay.')]);
      class AbortingActions extends FakeActions { override open(r: string) { ctrl.abort(); return super.open(r); } }
      const actions = new AbortingActions();
      const agent = new Agent({ actions, client: fake, cfg });
      await agent.handle('x', sink, ctrl.signal);
      await agent.handle('y', sink);
      expect(actions.calls).toEqual([['open', '#Lead/create']]);
      expect(pairedToolCalls(fake.params[1]!)).toBe(true);
      expect(JSON.stringify(fake.lastToolResult(1))).toContain('Not run');
    });

    it('before any step ran, the interrupted request leaves no trace', async () => {
      const ctrl = new AbortController();
      ctrl.abort();
      const fake = new FakeStreamer([endTurn('Hello.')]);
      const agent = new Agent({ actions: fakeActions, client: fake, cfg });
      expect((await agent.handle('first', sink, ctrl.signal)).stopped).toBe('aborted');
      await agent.handle('second', sink);
      expect(fake.params).toHaveLength(1);
      expect(fake.params[0]!.messages).toHaveLength(1);
      expect(String(fake.params[0]!.messages[0]!.content)).not.toMatch(/interrupted/i);
    });
  });

  it('stops before the next model turn once the spending limit is reached', async () => {
    const fake = new FakeStreamer([toolUse('open', { route: '#Lead' }), toolUse('click', { ref: 'e1' }), endTurn('never')]);
    let turns = 0;
    const limited = Object.assign(new Sink(), { canContinue: () => turns++ < 1 });
    const r = await new Agent({ actions: fakeActions, client: fake, cfg }).handle('x', limited);
    expect(fake.params).toHaveLength(1);
    expect(fakeActions.calls).toEqual([['open', '#Lead']]);
    expect(r.stopped).toBe('cap');
    expect(limited.said.join(' ')).toMatch(/spending limit/i);
  });

  it('returns the screenshot as an image block', async () => {
    const fake = new FakeStreamer([toolUse('screenshot', {}), endTurn('I see it.')]);
    await new Agent({ actions: fakeActions, client: fake, cfg }).handle('x', sink);
    const res = fake.lastToolResult(0);
    expect(JSON.stringify(res.content)).toContain('"type":"image"');
  });
});
