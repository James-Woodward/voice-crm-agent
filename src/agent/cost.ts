import type Anthropic from '@anthropic-ai/sdk';

/** USD per million tokens, [input, output]. Check https://platform.claude.com/docs/en/about-claude/pricing. */
export const CLAUDE_PRICES: Record<string, [number, number]> = {
  'claude-haiku-5-5': [0.1, 0.5],
  'claude-sonnet-5-5': [2, 10],
  'claude-opus-5-5': [4, 20],
};
const FALLBACK_PRICE: [number, number] = [4, 20]; // unknown model: assume the most expensive, never under-count
/** Models with a second rate card for long prompts: prompts over `above` tokens cost `prices`. */
const LONG_CONTEXT: Record<string, { above: number; prices: [number, number] }> = {
  'claude-haiku-5-5': { above: 100_000, prices: [0.5, 2.5] },
};

/** Deepgram list prices. Check https://deepgram.com/pricing. */
export const DEEPGRAM_STT_USD_PER_MIN = 0.0077; // Nova-3 streaming
export const DEEPGRAM_TTS_USD_PER_1K_CHARS = 0.03; // Aura-2

export function costUsd(u: Anthropic.Usage, model: string): number {
  const prompt = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  const long = LONG_CONTEXT[model];
  const [inPrice, outPrice] = long && prompt > long.above ? long.prices : (CLAUDE_PRICES[model] ?? FALLBACK_PRICE);
  const perToken = (usd: number) => usd / 1_000_000;
  return (
    u.input_tokens * perToken(inPrice) +
    (u.cache_read_input_tokens ?? 0) * perToken(inPrice) * 0.1 +
    (u.cache_creation_input_tokens ?? 0) * perToken(inPrice) * 1.25 +
    u.output_tokens * perToken(outPrice)
  );
}

export function sttCostUsd(audioSeconds: number): number {
  return (audioSeconds / 60) * DEEPGRAM_STT_USD_PER_MIN;
}

export function ttsCostUsd(chars: number): number {
  return (chars / 1000) * DEEPGRAM_TTS_USD_PER_1K_CHARS;
}
