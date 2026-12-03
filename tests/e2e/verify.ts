import type { BrowserContext, Page } from 'playwright';
import type { CrmBrowser } from '../../src/crm/browser.js';

export type LeadRow = { id: string; name: string; firstName: string; lastName: string; status: string; accountName: string; emailAddress: string | null };
export type TaskRow = { id: string; name: string; parentType: string | null; parentId: string | null; parentName: string | null; dateEnd: string | null; dateEndDate: string | null };

type Where = { type: string; attribute: string; value: string };

/**
 * Reads (and for test setup, writes) the CRM through EspoCRM's REST API from its own logged-in context,
 * independently of the agent and its page — so a test checks the CRM, not what the agent claims.
 */
export class CrmVerifier {
  private constructor(
    private readonly context: BrowserContext,
    private readonly page: Page,
  ) {}

  static async open(crm: CrmBrowser): Promise<CrmVerifier> {
    const { context, page } = await crm.newPage();
    return new CrmVerifier(context, page);
  }

  async close(): Promise<void> {
    await this.context.close();
  }

  private async api<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const r = await this.page.evaluate(
      async ({ method, path, body }) => {
        const res = await fetch(`api/v1/${path}`, {
          method,
          credentials: 'include',
          headers: body ? { 'Content-Type': 'application/json' } : {},
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, text: await res.text() };
      },
      { method, path, body },
    );
    if (r.status >= 400) throw new Error(`EspoCRM API ${method} ${path} → ${r.status}: ${r.text.slice(0, 200)}`);
    return JSON.parse(r.text) as T;
  }

  private async list<T>(entity: string, where: Where[], select: string[]): Promise<T[]> {
    const q = new URLSearchParams({ maxSize: '50', select: select.join(',') });
    where.forEach((w, i) => {
      q.set(`where[${i}][type]`, w.type);
      q.set(`where[${i}][attribute]`, w.attribute);
      q.set(`where[${i}][value]`, w.value);
    });
    return (await this.api<{ list: T[] }>('GET', `${entity}?${q}`)).list;
  }

  findLeads(lastName: string): Promise<LeadRow[]> {
    return this.list<LeadRow>('Lead', [{ type: 'equals', attribute: 'lastName', value: lastName }], ['name', 'firstName', 'lastName', 'status', 'accountName', 'emailAddress']);
  }

  findTasks(nameContains: string): Promise<TaskRow[]> {
    return this.list<TaskRow>('Task', [{ type: 'contains', attribute: 'name', value: nameContains }], ['name', 'parentType', 'parentId', 'parentName', 'dateEnd', 'dateEndDate']);
  }

  findTasksFor(parentId: string): Promise<TaskRow[]> {
    return this.list<TaskRow>('Task', [{ type: 'equals', attribute: 'parentId', value: parentId }], ['name', 'parentType', 'parentId', 'parentName', 'dateEnd', 'dateEndDate']);
  }

  findAccount(nameContains: string): Promise<{ id: string; name: string }[]> {
    return this.list('Account', [{ type: 'contains', attribute: 'name', value: nameContains }], ['name']);
  }

  async accountContacts(accountId: string): Promise<string[]> {
    const r = await this.api<{ list: { name: string }[] }>('GET', `Account/${accountId}/contacts?select=name&maxSize=50`);
    return r.list.map((c) => c.name);
  }

  async createAccount(name: string): Promise<string> {
    return (await this.api<{ id: string }>('POST', 'Account', { name })).id;
  }

  async createContact(firstName: string, lastName: string, accountId: string): Promise<string> {
    return (await this.api<{ id: string }>('POST', 'Contact', { firstName, lastName, accountId })).id;
  }
}

/** Tomorrow's date (YYYY-MM-DD) in Europe/Berlin, the agent's stated timezone. */
export function tomorrowBerlin(now = new Date()): string {
  return new Date(now.getTime() + 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' });
}

/** The calendar date of an EspoCRM UTC datetime ("YYYY-MM-DD HH:mm:ss") in Europe/Berlin. */
export function berlinDate(utc: string): string {
  return new Date(`${utc.replace(' ', 'T')}Z`).toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' });
}
