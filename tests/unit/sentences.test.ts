import { describe, expect, it } from 'vitest';
import { SentenceChunker } from '../../src/voice/sentences.js';

describe('SentenceChunker', () => {
  it('chunks streamed text into sentences', () => {
    const c = new SentenceChunker();
    expect(c.push('Opening Leads. Filling the ')).toEqual(['Opening Leads.']);
    expect(c.push('form, e.g. the name. Done!')).toEqual(['Filling the form, e.g. the name.', 'Done!']);
    expect(c.push('Saved for anna@acme.example')).toEqual([]);
    expect(c.flush()).toEqual(['Saved for anna@acme.example']);
  });
  it('does not split an email or abbreviation that ends a delta', () => {
    const c = new SentenceChunker();
    expect(c.push('Added anna@acme.')).toEqual([]);
    expect(c.push('example to the lead.')).toEqual(['Added anna@acme.example to the lead.']);
    expect(c.push(' See e.g.')).toEqual([]);
    expect(c.push(' the panel.')).toEqual(['See e.g. the panel.']);
  });
  it('keeps decimals together and flush empties the buffer', () => {
    const c = new SentenceChunker();
    expect(c.push('The amount is 3.5 thousand. ')).toEqual(['The amount is 3.5 thousand.']);
    expect(c.flush()).toEqual([]);
  });
});
