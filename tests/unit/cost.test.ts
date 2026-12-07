import { describe, expect, it } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { costUsd, sttCostUsd, ttsCostUsd } from '../../src/agent/cost.js';

const usage = (u: Partial<Anthropic.Usage>) => ({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...u }) as Anthropic.Usage;

describe('cost', () => {
  it('prices haiku usage (a prompt of 100K tokens or fewer)', () => {
    expect(costUsd(usage({ input_tokens: 100_000, output_tokens: 1_000_000 }), 'claude-haiku-5-5')).toBeCloseTo(0.51, 6);
  });
  it('prices cache reads at 0.1x and cache writes at 1.25x input', () => {
    expect(costUsd(usage({ cache_read_input_tokens: 1_000_000 }), 'claude-sonnet-5-5')).toBeCloseTo(0.2);
    expect(costUsd(usage({ cache_creation_input_tokens: 1_000_000 }), 'claude-sonnet-5-5')).toBeCloseTo(2.5);
  });
  it('prices a Haiku 5.5 prompt over 100K tokens at the long-context rate card', () => {
    // 150K prompt tokens (fresh + cache read) and 1K output: $0.50 / $2.50 per MTok, cache reads 0.1x.
    const u = usage({ input_tokens: 50_000, cache_read_input_tokens: 100_000, output_tokens: 1_000 });
    expect(costUsd(u, 'claude-haiku-5-5')).toBeCloseTo(50_000 * 0.5e-6 + 100_000 * 0.05e-6 + 1_000 * 2.5e-6);
    // At exactly 100K the normal card applies.
    expect(costUsd(usage({ input_tokens: 100_000 }), 'claude-haiku-5-5')).toBeCloseTo(100_000 * 0.1e-6);
  });
  it('prices an unknown model at the most expensive known rate', () => {
    expect(costUsd(usage({ output_tokens: 1_000_000 }), 'claude-unknown')).toBeCloseTo(20);
  });
  it('prices Deepgram speech', () => {
    expect(sttCostUsd(60)).toBeCloseTo(0.0077);
    expect(ttsCostUsd(1000)).toBeCloseTo(0.03);
  });
});
