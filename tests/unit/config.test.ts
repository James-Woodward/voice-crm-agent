import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

describe('loadConfig', () => {
  it('applies spec defaults', () => {
    const c = loadConfig({ ANTHROPIC_API_KEY: 'x' });
    expect(c.crmBaseUrl).toBe('https://demo.eu.espocrm.com/');
    expect(c.claudeModel).toBe('claude-haiku-5-5');
    expect(c.claudeEffort).toBe('high');
    expect([c.budgetDailyUsd, c.budgetTotalUsd]).toEqual([1, 5]);
    expect([c.maxSessions, c.perIpDaily, c.maxRequestsPerSession, c.maxToolCallsPerRequest]).toEqual([3, 5, 30, 20]);
    expect([c.idleTimeoutMs, c.hardCapMs]).toEqual([180_000, 600_000]);
    expect(c.accessToken).toBeNull();
    expect(c.deepgramApiKey).toBeNull();
    expect(c.port).toBe(8080);
    expect(c.ttsVoice).toBe('aura-2-thalia-en');
    expect(c.recordingUrl).toBeNull();
  });
  it('reads the model and effort from AGENT_*, ignoring CLAUDE_* that Claude tooling sets in the environment', () => {
    const c = loadConfig({ ANTHROPIC_API_KEY: 'x', CLAUDE_EFFORT: 'high', CLAUDE_MODEL: 'other', AGENT_EFFORT: 'medium', AGENT_MODEL: 'claude-sonnet-5-5' });
    expect(c.claudeEffort).toBe('medium');
    expect(c.claudeModel).toBe('claude-sonnet-5-5');
    expect(loadConfig({ ANTHROPIC_API_KEY: 'x', CLAUDE_EFFORT: 'low' }).claudeEffort).toBe('high');
  });

  it('fails fast without ANTHROPIC_API_KEY', () => {
    expect(() => loadConfig({})).toThrow(/ANTHROPIC_API_KEY/);
  });
  it('normalises CRM_BASE_URL to end with a slash', () => {
    expect(loadConfig({ ANTHROPIC_API_KEY: 'x', CRM_BASE_URL: 'http://localhost:8080' }).crmBaseUrl).toBe('http://localhost:8080/');
  });
  it('treats empty optional values as unset', () => {
    const c = loadConfig({ ANTHROPIC_API_KEY: 'x', ACCESS_TOKEN: '', DEEPGRAM_API_KEY: '' });
    expect(c.accessToken).toBeNull();
    expect(c.deepgramApiKey).toBeNull();
  });
});
