import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

type State = { day: string; todayUsd: number; totalUsd: number };

const utcDay = (d: Date) => d.toISOString().slice(0, 10);
const round = (n: number) => Math.round(n * 1e6) / 1e6;

/**
 * Hard spending ceiling for the public demo. Every Claude and Deepgram cost is added as it happens and
 * written to disk; once today's or the all-time total reaches its limit, no new session starts.
 * A file that cannot be read counts as "limit reached", never as zero spend.
 */
export class BudgetGuard {
  private state: State;
  private broken = false;

  constructor(
    private readonly file: string,
    private readonly dailyUsd: number,
    private readonly totalUsd: number,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.state = { day: utcDay(this.now()), todayUsd: 0, totalUsd: 0 };
    if (existsSync(file)) {
      try {
        const s = JSON.parse(readFileSync(file, 'utf8')) as State;
        if (typeof s.day !== 'string' || !Number.isFinite(s.todayUsd) || !Number.isFinite(s.totalUsd)) throw new Error('bad budget file');
        this.state = s;
      } catch {
        this.broken = true;
      }
    }
  }

  add(usd: number): void {
    if (!Number.isFinite(usd) || usd <= 0) return;
    this.rollDay();
    this.state.todayUsd = round(this.state.todayUsd + usd);
    this.state.totalUsd = round(this.state.totalUsd + usd);
    this.persist();
  }

  canStart(): boolean {
    if (this.broken) return false;
    this.rollDay();
    return this.state.todayUsd < this.dailyUsd && this.state.totalUsd < this.totalUsd;
  }

  snapshot(): { todayUsd: number; totalUsd: number } {
    this.rollDay();
    return { todayUsd: this.state.todayUsd, totalUsd: this.state.totalUsd };
  }

  private rollDay(): void {
    const day = utcDay(this.now());
    if (day !== this.state.day) this.state = { ...this.state, day, todayUsd: 0 };
  }

  private persist(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state));
    renameSync(tmp, this.file);
  }
}
