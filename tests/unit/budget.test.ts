import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BudgetGuard } from '../../src/server/budget.js';

const tmp = () => join(mkdtempSync(join(tmpdir(), 'budget-')), 'budget.json');

describe('BudgetGuard', () => {
  it('blocks new sessions once the daily limit is reached and resets next day', () => {
    let t = new Date('2026-12-05T10:00:00Z');
    const g = new BudgetGuard(tmp(), 1, 5, () => t);
    g.add(0.6); expect(g.canStart()).toBe(true);
    g.add(0.5); expect(g.canStart()).toBe(false);
    t = new Date('2026-12-06T00:01:00Z'); expect(g.canStart()).toBe(true);
    expect(g.snapshot()).toEqual({ todayUsd: 0, totalUsd: 1.1 });
  });
  it('blocks forever once the total limit is reached and survives restart', () => {
    const f = tmp(); const g = new BudgetGuard(f, 10, 5); g.add(5.01);
    expect(new BudgetGuard(f, 10, 5).canStart()).toBe(false);
  });
  it('persists after every add', () => {
    const f = tmp(); const g = new BudgetGuard(f, 1, 5, () => new Date('2026-12-05T10:00:00Z'));
    g.add(0.25);
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ day: '2026-12-05', todayUsd: 0.25, totalUsd: 0.25 });
  });
  it('a corrupt file counts as the limit reached, not as zero spend', () => {
    const f = tmp(); writeFileSync(f, '{oops');
    expect(new BudgetGuard(f, 1, 5).canStart()).toBe(false);
  });
  it('ignores negative or non-finite amounts', () => {
    const g = new BudgetGuard(tmp(), 1, 5);
    g.add(-3); g.add(Number.NaN);
    expect(g.snapshot().totalUsd).toBe(0);
  });
});
