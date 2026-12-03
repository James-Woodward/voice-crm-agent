import type { AgentActions, AgentResult, AgentSink } from '../agent/agent.js';

/** Stand-in agent for UI and server tests (AGENT_FAKE=1): opens Leads once and answers "Fake reply.". */
export class FakeAgent {
  constructor(private readonly actions: AgentActions) {}

  async handle(_userText: string, sink: AgentSink): Promise<AgentResult> {
    const r = await this.actions.open('#Lead');
    sink.step({ tool: 'open', input: { route: '#Lead' }, ok: r.ok, message: r.message });
    sink.say('Fake reply.');
    return { reply: 'Fake reply.', toolCalls: 1, stopped: 'done' };
  }
}
