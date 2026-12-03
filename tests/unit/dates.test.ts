import { describe, expect, it } from 'vitest';
import { isoToCrmDate } from '../../src/crm/actions.js';

describe('isoToCrmDate', () => {
  it('writes an ISO date in the CRM date format', () => {
    expect(isoToCrmDate('2026-12-04', 'DD.MM.YYYY')).toBe('04.12.2026');
    expect(isoToCrmDate('2026-12-04', 'MM/DD/YYYY')).toBe('12/04/2026');
    expect(isoToCrmDate('2026-12-04', 'YYYY-MM-DD')).toBe('2026-12-04');
  });
  it('leaves anything else alone', () => {
    expect(isoToCrmDate('tomorrow', 'DD.MM.YYYY')).toBe('tomorrow');
    expect(isoToCrmDate('04.12.2026', 'DD.MM.YYYY')).toBe('04.12.2026');
    expect(isoToCrmDate('2026-12-04', 'Do MMM YYYY')).toBe('2026-12-04'); // unsupported tokens: unchanged
  });
});
