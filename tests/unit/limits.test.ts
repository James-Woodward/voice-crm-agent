import { describe, expect, it } from 'vitest';
import { SessionLimiter } from '../../src/server/limits.js';

describe('SessionLimiter', () => {
  it('rejects the 4th concurrent session', () => {
    const l = new SessionLimiter({ maxSessions: 3, perIpDaily: 5 });
    ['a', 'b', 'c'].forEach((ip) => expect(l.tryAcquire(ip).ok).toBe(true));
    expect(l.tryAcquire('d')).toEqual({ ok: false, reason: 'busy' });
  });
  it('limits sessions per IP per day; release frees a slot but not the daily count', () => {
    const l = new SessionLimiter({ maxSessions: 3, perIpDaily: 2 });
    const a = l.tryAcquire('x'); if (a.ok) a.release();
    const b = l.tryAcquire('x'); if (b.ok) b.release();
    expect(l.tryAcquire('x')).toEqual({ ok: false, reason: 'ip-limit' });
    expect(l.active).toBe(0);
  });
  it('release is idempotent', () => {
    const l = new SessionLimiter({ maxSessions: 1, perIpDaily: 5 });
    const a = l.tryAcquire('x'); if (a.ok) { a.release(); a.release(); }
    const b = l.tryAcquire('y'); const c = l.tryAcquire('z');
    expect([b.ok, c.ok]).toEqual([true, false]);
  });
  it('per-IP counts reset on the next UTC day', () => {
    let t = new Date('2026-12-05T23:59:00Z');
    const l = new SessionLimiter({ maxSessions: 3, perIpDaily: 1 }, () => t);
    const a = l.tryAcquire('x'); if (a.ok) a.release();
    expect(l.tryAcquire('x').ok).toBe(false);
    t = new Date('2026-12-06T00:00:30Z');
    expect(l.tryAcquire('x').ok).toBe(true);
  });
});
