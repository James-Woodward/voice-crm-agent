const DEFAULT_URL = 'https://api.deepgram.com/v1/speak';

/** One sentence to MP3 with Deepgram Aura. Throws with the HTTP status on failure. */
export async function synthesize(text: string, apiKey: string, voice: string, opts: { baseUrl?: string; signal?: AbortSignal } = {}): Promise<Buffer> {
  const url = new URL(opts.baseUrl ?? DEFAULT_URL);
  url.searchParams.set('model', voice);
  url.searchParams.set('encoding', 'mp3');
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Token ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: opts.signal ?? AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Deepgram TTS failed: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Wraps a synthesizer so phrases that never change (the "Okay, on it." acknowledgement) are made once
 * and reused: synthesis takes ~1–1.5 s, which otherwise lands on every acknowledgement. A failure is
 * not remembered.
 */
export function rememberFixed(synth: (text: string) => Promise<Buffer>, fixed: string[]): (text: string) => Promise<Buffer> {
  const cache = new Map<string, Promise<Buffer>>();
  return (text) => {
    if (!fixed.includes(text)) return synth(text);
    let p = cache.get(text);
    if (!p) {
      p = synth(text);
      cache.set(text, p);
      p.catch(() => cache.delete(text));
    }
    return p;
  };
}
