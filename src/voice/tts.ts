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
