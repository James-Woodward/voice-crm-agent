/** Messages between the web page and the server, as JSON text frames. Audio travels as binary frames. */

/** Page → server. Mic audio (16 kHz mono PCM16) is sent as binary frames between `ptt-start` and `ptt-end`. */
export type ClientMsg =
  | { t: 'start' }
  | { t: 'text'; text: string }
  | { t: 'ptt-start' }
  | { t: 'ptt-end' }
  | { t: 'interrupt' };

export type SessionState = 'starting' | 'ready' | 'busy' | 'budget' | 'ip-limit' | 'ended';

/** Server → page. The agent's speech is sent as binary MP3 frames, one per sentence. */
export type ServerMsg =
  | { t: 'state'; state: SessionState; message?: string; recordingUrl?: string }
  | { t: 'frame'; jpeg: string }
  | { t: 'user'; text: string; final: boolean }
  | { t: 'agent'; text: string }
  | { t: 'step'; tool: string; summary: string; ok: boolean }
  | { t: 'thinking'; on: boolean }
  | { t: 'voice-mode'; mode: 'deepgram' | 'browser' | 'text' }
  | { t: 'error'; message: string };

export function parseClientMsg(raw: string): ClientMsg | null {
  try {
    const m = JSON.parse(raw) as { t?: unknown; text?: unknown };
    switch (m.t) {
      case 'start':
      case 'ptt-start':
      case 'ptt-end':
      case 'interrupt':
        return { t: m.t };
      case 'text':
        return typeof m.text === 'string' && m.text.trim() ? { t: 'text', text: m.text.trim().slice(0, 500) } : null;
      default:
        return null;
    }
  } catch {
    return null;
  }
}
