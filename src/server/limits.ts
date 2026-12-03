import type { Config } from '../config.js';

export type Acquired = { ok: true; release: () => void } | { ok: false; reason: 'busy' | 'ip-limit' };

/** Caps concurrent visitor sessions and sessions per IP address per UTC day. */
export class SessionLimiter {
  private activeCount = 0;
  private day = '';
  private perIp = new Map<string, number>();

  constructor(
    private readonly cfg: Pick<Config, 'maxSessions' | 'perIpDaily'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  get active(): number {
    return this.activeCount;
  }

  tryAcquire(ip: string): Acquired {
    const day = this.now().toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.perIp.clear();
    }
    if (this.activeCount >= this.cfg.maxSessions) return { ok: false, reason: 'busy' };
    const used = this.perIp.get(ip) ?? 0;
    if (used >= this.cfg.perIpDaily) return { ok: false, reason: 'ip-limit' };
    this.perIp.set(ip, used + 1);
    this.activeCount++;
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this.activeCount--;
      },
    };
  }
}
