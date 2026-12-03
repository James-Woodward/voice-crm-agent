import { describe, expect, it } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { costUsd, sttCostUsd, ttsCostUsd } from '../../src/agent/cost.js';

const usage = (u: Partial<Anthropic.Usage>) => ({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...u }) as Anthropic.Usage;

describe('cost', () => {
  it('prices haiku usage', () => {
    expect(costUsd(usage({ input_tokens: 1_000_000, output_tokens: 1_000_000 }), 'claude-haiku-5-5')).toBeCloseTo(0.6);
  });
  it('prices cache reads at 0.1x and cache writes at 1.25x input', () => {
    expect(costUsd(usage({ cache_read_input_tokens: 1_000_000 }), 'claude-sonnet-5-5')).toBeCloseTo(0.2);
    expect(costUsd(usage({ cache_creation_input_tokens: 1_000_000 }), 'claude-sonnet-5-5')).toBeCloseTo(2.5);
  });
  it('prices an unknown model at the most expensive known rate', () => {
    expect(costUsd(usage({ output_tokens: 1_000_000 }), 'claude-unknown')).toBeCloseTo(20);
  });
  it('prices Deepgram speech', () => {
    expect(sttCostUsd(60)).toBeCloseTo(0.0077);
    expect(ttsCostUsd(1000)).toBeCloseTo(0.03);
  });
});
