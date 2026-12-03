const ABBREVIATIONS = new Set(['e.g.', 'i.e.', 'mr.', 'mrs.', 'ms.', 'dr.', 'vs.', 'approx.', 'no.']);

/**
 * Turns streamed model text into whole sentences, so each can be spoken as soon as it is complete.
 * A sentence ends at `.`, `!` or `?` followed by whitespace. At the end of a delta, `!`/`?` end a
 * sentence; `.` does too unless the word is an abbreviation or part of an email or a number.
 */
export class SentenceChunker {
  private buf = '';

  push(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    let start = 0;
    for (let i = 0; i < this.buf.length; i++) {
      const ch = this.buf[i]!;
      if (ch !== '.' && ch !== '!' && ch !== '?') continue;
      const next = this.buf[i + 1];
      const atEnd = next === undefined;
      if (!atEnd && !/\s/.test(next)) continue;
      const word = lastWord(this.buf.slice(start, i + 1));
      if (ch === '.' && (ABBREVIATIONS.has(word.toLowerCase()) || (atEnd && !endsSentenceAtBufferEnd(word)))) continue;
      const sentence = this.buf.slice(start, i + 1).trim();
      if (sentence) out.push(sentence);
      start = i + 1;
    }
    this.buf = this.buf.slice(start);
    return out;
  }

  flush(): string[] {
    const rest = this.buf.trim();
    this.buf = '';
    return rest ? [rest] : [];
  }
}

function lastWord(s: string): string {
  return s.trimEnd().split(/\s+/).pop() ?? '';
}

/** A trailing "." might still continue as "acme.example" or "3.5"; only a plain word ends there. */
function endsSentenceAtBufferEnd(word: string): boolean {
  return /^[\p{L}'")\]]+\.$/u.test(word) && !word.includes('@');
}
