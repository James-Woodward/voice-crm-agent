import Anthropic from '@anthropic-ai/sdk';
import type { Config } from '../config.js';
import type { ActionResult, CrmActions } from '../crm/actions.js';
import { SentenceChunker } from '../voice/sentences.js';
import { systemPrompt } from './prompt.js';
import { TOOL_INPUTS, TOOLS, type ToolName } from './tools.js';

export type AgentActions = Pick<CrmActions, 'open' | 'click' | 'fill' | 'select' | 'press' | 'snapshot' | 'screenshot'>;

export interface AgentSink {
  say(text: string): void;
  step(entry: { tool: string; input: unknown; ok: boolean; message: string }): void;
  usage(u: Anthropic.Usage, model: string): void;
  /** Why a request failed (API or loop error); the visitor only hears an apology. */
  error?(err: unknown): void;
  /** False once the spending limit is reached; checked before every model turn. */
  canContinue?(): boolean;
}

/** The part of `client.messages` the agent uses; tests pass a fake. */
export interface MessagesStreamer {
  stream(
    params: Anthropic.MessageStreamParams,
    options?: { signal?: AbortSignal },
  ): { on(ev: 'text', cb: (delta: string) => void): unknown; finalMessage(): Promise<Anthropic.Message> };
}

export type AgentResult = { reply: string; toolCalls: number; stopped: 'done' | 'cap' | 'aborted' | 'error' };

const MAX_TOKENS = 16_000;
const MAX_UNPARSEABLE_RETRIES = 2;
/** Past this size (~30k tokens) the history is compacted once before the next request. */
const COMPACT_AT_CHARS = 120_000;
const APOLOGY = "Sorry, something went wrong on my side. Please try that again.";

/**
 * One visitor's agent: a manual streaming tool loop (snapshot → act → read the result) over the CRM page.
 * Keeps the conversation across requests so follow-ups ("add her email") work.
 */
export class Agent {
  private readonly actions: AgentActions;
  private readonly client: MessagesStreamer;
  private readonly cfg: Pick<Config, 'claudeModel' | 'claudeEffort' | 'maxToolCallsPerRequest'>;
  private readonly compactAtChars: number;
  /** Fixed for the agent's life: the history replayed to the model must never change (see compactIfLarge). */
  private readonly system = systemPrompt();
  private messages: Anthropic.MessageParam[] = [];
  /** The last request was interrupted after it changed something; the next one says so. */
  private interrupted = false;

  constructor(opts: {
    actions: AgentActions;
    client: MessagesStreamer;
    cfg: Pick<Config, 'claudeModel' | 'claudeEffort' | 'maxToolCallsPerRequest'>;
    compactAtChars?: number;
  }) {
    this.actions = opts.actions;
    this.client = opts.client;
    this.cfg = opts.cfg;
    this.compactAtChars = opts.compactAtChars ?? COMPACT_AT_CHARS;
  }

  /** `spoken`: the text came from speech recognition, so names in it may be misheard (the prompt says what to do). */
  async handle(userText: string, sink: AgentSink, signal?: AbortSignal, opts: { spoken?: boolean } = {}): Promise<AgentResult> {
    const rollback = this.messages.length;
    this.compactIfLarge();
    const page = await this.actions.snapshot();
    const heard = opts.spoken ? '\n(Spoken request, via speech recognition: names may be misheard.)' : '';
    const note = this.interrupted ? '(The user interrupted the previous request; the steps above are all that was done.)\n' : '';
    this.interrupted = false;
    this.messages.push({ role: 'user', content: `${note}${userText}${heard}\n\n<current_page>\n${page.snapshot.text}\n</current_page>` });

    let toolCalls = 0;
    let unparseable = 0;
    try {
      for (;;) {
        if (signal?.aborted) return this.abort(rollback, toolCalls);
        if (sink.canContinue && !sink.canContinue()) {
          const reply = "I've reached this demo's spending limit, so I have to stop here.";
          sink.say(reply);
          return { reply, toolCalls, stopped: 'cap' };
        }
        const chunker = new SentenceChunker();
        const stream = this.client.stream(
          {
            model: this.cfg.claudeModel,
            max_tokens: MAX_TOKENS,
            system: this.system,
            tools: TOOLS,
            messages: this.messages,
            output_config: { effort: this.cfg.claudeEffort },
            cache_control: { type: 'ephemeral' },
          },
          { signal },
        );
        stream.on('text', (delta) => chunker.push(delta).forEach((s) => sink.say(s)));

        let message: Anthropic.Message;
        try {
          message = await stream.finalMessage();
          unparseable = 0;
        } catch (err) {
          if (signal?.aborted) return this.abort(rollback, toolCalls);
          // A tool input that could not be parsed, or a dropped connection: re-issue the turn. API errors are final.
          if (isApiError(err) || unparseable++ >= MAX_UNPARSEABLE_RETRIES) throw err;
          continue;
        }
        chunker.flush().forEach((s) => sink.say(s));
        sink.usage(message.usage, this.cfg.claudeModel);

        const text = message.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join(' ').trim();
        const toolUses = message.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');

        if (message.stop_reason === 'refusal') {
          this.messages.length = rollback;
          return this.fail(sink, toolCalls, "Sorry, I can't help with that one.");
        }
        if (message.stop_reason === 'max_tokens' && toolUses.length > 0) throw new Error('tool input cut off at max_tokens');
        if (toolUses.length === 0) {
          this.messages.push({ role: 'assistant', content: message.content });
          return { reply: text, toolCalls, stopped: 'done' };
        }

        this.messages.push({ role: 'assistant', content: message.content });
        const results: Anthropic.ToolResultBlockParam[] = [];
        let capped = false;
        for (const use of toolUses) {
          if (signal?.aborted) return this.abort(rollback, toolCalls, { uses: toolUses, results });
          if (toolCalls >= this.cfg.maxToolCallsPerRequest) {
            capped = true;
            results.push({ type: 'tool_result', tool_use_id: use.id, is_error: true, content: 'Step limit reached; not run.' });
            continue;
          }
          toolCalls++;
          results.push(await this.runTool(use, sink));
        }
        if (signal?.aborted) return this.abort(rollback, toolCalls, { uses: toolUses, results });
        this.messages.push({ role: 'user', content: results });

        if (capped || toolCalls >= this.cfg.maxToolCallsPerRequest) {
          const reply = `I've hit my step limit for this request — here's where I got to: ${where(results)}`;
          this.messages.push({ role: 'assistant', content: reply });
          sink.say(reply);
          return { reply, toolCalls, stopped: 'cap' };
        }
      }
    } catch (err) {
      sink.error?.(err);
      this.messages.length = rollback;
      return this.fail(sink, toolCalls, APOLOGY);
    }
  }

  private async runTool(use: Anthropic.ToolUseBlock, sink: AgentSink): Promise<Anthropic.ToolResultBlockParam> {
    const name = use.name as ToolName;
    const schema = TOOL_INPUTS[name];
    if (!schema) {
      sink.step({ tool: use.name, input: use.input, ok: false, message: 'unknown tool' });
      return { type: 'tool_result', tool_use_id: use.id, is_error: true, content: `Unknown tool ${use.name}.` };
    }
    const parsed = schema.safeParse(use.input);
    if (!parsed.success) {
      const message = `Invalid input: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'input'} ${i.message}`).join('; ')}`;
      sink.step({ tool: name, input: use.input, ok: false, message });
      return { type: 'tool_result', tool_use_id: use.id, is_error: true, content: JSON.stringify({ INVALID_INPUT: message, received: use.input }) };
    }
    const input = parsed.data as Record<string, string>;

    if (name === 'screenshot') {
      const shot = await this.actions.screenshot().catch(() => null);
      sink.step({ tool: name, input, ok: !!shot, message: shot ? 'screenshot taken' : 'screenshot failed' });
      if (!shot) return { type: 'tool_result', tool_use_id: use.id, is_error: true, content: 'Screenshot failed.' };
      return {
        type: 'tool_result',
        tool_use_id: use.id,
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: shot.jpegBase64 } }],
      };
    }

    const r: ActionResult = await this.act(name, input);
    sink.step({ tool: name, input, ok: r.ok, message: r.message });
    return {
      type: 'tool_result',
      tool_use_id: use.id,
      ...(r.ok ? {} : { is_error: true }),
      content: `${r.ok ? 'OK' : 'FAILED'}: ${r.message}\n\n<page>\n${r.snapshot.text}\n</page>`,
    };
  }

  private act(name: Exclude<ToolName, 'screenshot'>, input: Record<string, string>): Promise<ActionResult> {
    switch (name) {
      case 'snapshot': return this.actions.snapshot();
      case 'open': return this.actions.open(input.route!);
      case 'click': return this.actions.click(input.ref!);
      case 'fill': return this.actions.fill(input.ref!, input.text!);
      case 'select': return this.actions.select(input.ref!, input.option!);
      case 'press': return this.actions.press(input.key!);
    }
  }

  /**
   * The history is append-only: the model's thinking blocks are bound to the exact conversation before
   * them (an edited history is rejected), and an unchanged prefix is what the prompt cache reuses. Only a
   * long session is compacted, once: stale page snapshots become a marker and every thinking block is
   * removed with them (removing all of them is allowed; removing some is not).
   */
  private compactIfLarge(): void {
    if (JSON.stringify(this.messages).length < this.compactAtChars) return;
    for (const m of this.messages) {
      if (typeof m.content === 'string') {
        m.content = m.content.replace(/<current_page>[\s\S]*?<\/current_page>/, '<current_page>(earlier page omitted)</current_page>');
        continue;
      }
      if (m.role === 'assistant') m.content = m.content.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking');
      for (const b of m.content) {
        if (b.type !== 'tool_result') continue;
        if (typeof b.content === 'string') b.content = b.content.replace(/<page>[\s\S]*?<\/page>/, '<page>(earlier page omitted)</page>');
        else if (Array.isArray(b.content) && b.content.some((c) => c.type === 'image')) b.content = '(earlier screenshot omitted)';
      }
    }
  }

  /**
   * Stops for a barge-in. If no CRM step ran, the request leaves no trace. Otherwise the steps that ran
   * stay in the history (they changed the shared CRM, and a follow-up such as "add her email" needs
   * them): tool calls not run yet get a "not run" result, and the next request is told it was interrupted.
   */
  private abort(
    rollback: number,
    toolCalls: number,
    pending?: { uses: Anthropic.ToolUseBlock[]; results: Anthropic.ToolResultBlockParam[] },
  ): AgentResult {
    if (toolCalls === 0) {
      this.messages.length = rollback;
      return { reply: '', toolCalls, stopped: 'aborted' };
    }
    if (pending) {
      const answered = new Set(pending.results.map((r) => r.tool_use_id));
      const notRun = pending.uses
        .filter((u) => !answered.has(u.id))
        .map((u): Anthropic.ToolResultBlockParam => ({ type: 'tool_result', tool_use_id: u.id, is_error: true, content: 'Not run: the user interrupted.' }));
      this.messages.push({ role: 'user', content: [...pending.results, ...notRun] });
    }
    this.interrupted = true;
    return { reply: '', toolCalls, stopped: 'aborted' };
  }

  private fail(sink: AgentSink, toolCalls: number, reply: string): AgentResult {
    sink.say(reply);
    return { reply, toolCalls, stopped: 'error' };
  }
}

function isApiError(err: unknown): boolean {
  return err instanceof Anthropic.APIError || (typeof err === 'object' && err !== null && typeof (err as { status?: unknown }).status === 'number');
}

/** One line on the state reached, from the last page heading seen. */
function where(results: Anthropic.ToolResultBlockParam[]): string {
  for (let i = results.length - 1; i >= 0; i--) {
    const c = results[i]!.content;
    const heading = typeof c === 'string' ? c.match(/^Heading: (.+)$/m)?.[1] : undefined;
    if (heading) return `I'm on ${heading}.`;
  }
  return 'the page is as you see it now.';
}
