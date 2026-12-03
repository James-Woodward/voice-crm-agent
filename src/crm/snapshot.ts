import type { Page } from 'playwright';

export type PageSnapshot = { route: string; title: string; text: string; chars: number };

/** Longest snapshot sent to the model; longer pages are cut with a note (about 2.5k tokens). */
export const MAX_SNAPSHOT_CHARS = 10_000;

const INTERACTIVE = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'option', 'listbox',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'switch', 'slider', 'spinbutton', 'treeitem',
]);
/** Containers worth keeping even without a name, because their role tells the model something. */
const STRUCTURAL = new Set(['dialog', 'alertdialog', 'alert', 'table', 'menu', 'tablist', 'form']);
const KEEP_ATTRS = /^(ref=e\d+|disabled|checked(=.*)?|expanded|selected|pressed(=.*)?)$/;

type Node = {
  role: string; // 'text' for text leaves
  name: string;
  attrs: string[];
  text: string; // inline value after the colon
  children: Node[];
};

/** Removes icon-font glyphs (private-use code points) and collapses whitespace. */
export function clean(s: string): string {
  return s.replace(/[-]/g, '').replace(/\s+/g, ' ').trim();
}

function unquote(s: string): string {
  const t = s.trim();
  if (t.startsWith('"') && t.endsWith('"')) {
    try { return JSON.parse(t) as string; } catch { return t.slice(1, -1); }
  }
  return t;
}

const LINE = /^(?<role>[a-z]+)(?: (?<name>"(?:[^"\\]|\\.)*"))?(?<attrs>(?: \[[^\]]*\])*)(?::(?: (?<text>.*))?)?$/;

/** Parses Playwright's YAML-like aria snapshot into a tree. Property lines such as `/url:` are dropped. */
export function parseAria(yaml: string): Node[] {
  const root: Node = { role: 'root', name: '', attrs: [], text: '', children: [] };
  const stack: { indent: number; node: Node }[] = [{ indent: -1, node: root }];
  for (const raw of yaml.split('\n')) {
    const m = raw.match(/^( *)- (.*)$/);
    if (!m) continue;
    const indent = m[1]!.length;
    const body = m[2]!;
    if (body.startsWith('/')) continue; // properties (/url, /placeholder)
    while (stack.length > 1 && stack[stack.length - 1]!.indent >= indent) stack.pop();
    const lm = body.match(LINE);
    let node: Node;
    if (!lm?.groups) {
      node = { role: 'text', name: '', attrs: [], text: clean(unquote(body)), children: [] };
    } else {
      const g = lm.groups;
      const attrs = (g.attrs ?? '').match(/\[[^\]]*\]/g)?.map((a) => a.slice(1, -1)) ?? [];
      node = {
        role: g.role!,
        name: g.name ? clean(unquote(g.name)) : '',
        attrs: attrs.filter((a) => KEEP_ATTRS.test(a)),
        text: g.text ? clean(unquote(g.text)) : '',
        children: [],
      };
    }
    stack[stack.length - 1]!.node.children.push(node);
    stack.push({ indent, node });
  }
  return root.children;
}

const ref = (n: Node) => n.attrs.find((a) => a.startsWith('ref='));
const isLeafText = (n: Node) => n.children.length === 0 && !INTERACTIVE.has(n.role) && !STRUCTURAL.has(n.role) && n.role !== 'heading';
const leafText = (n: Node) => n.name || n.text;

function header(n: Node): string {
  const attrs = INTERACTIVE.has(n.role) ? n.attrs : n.attrs.filter((a) => !a.startsWith('ref='));
  return [n.role, n.name ? JSON.stringify(n.name) : '', ...attrs.map((a) => `[${a}]`)].filter(Boolean).join(' ');
}

/** Text of every leaf under `n`, for collapsing a cell or wrapper into one value. */
function flatText(n: Node): string {
  if (n.children.length === 0) return leafText(n);
  return n.children.map(flatText).filter(Boolean).join(' ');
}

/** One table cell as inline text: interactive descendants keep their ref, everything else is plain text. */
function inlineCell(n: Node): string {
  const parts: string[] = [];
  const walk = (x: Node) => {
    if (INTERACTIVE.has(x.role) && ref(x) && (x.name || x.role === 'link')) {
      if (x.role === 'checkbox' || x.role === 'button' && !x.name) return;
      parts.push(header(x));
      return;
    }
    if (x.children.length === 0) {
      const t = leafText(x);
      if (t) parts.push(t);
      return;
    }
    if (x.name && x.role !== 'generic') { parts.push(x.name); return; }
    x.children.forEach(walk);
  };
  walk(n);
  return parts.join(' ') || '—';
}

function findAll(nodes: Node[], role: string, out: Node[] = []): Node[] {
  for (const n of nodes) {
    if (n.role === role) out.push(n);
    findAll(n.children, role, out);
  }
  return out;
}

function renderTable(table: Node, depth: number, out: string[]): void {
  const rows = findAll(table.children, 'row');
  const pad = '  '.repeat(depth);
  out.push(`${pad}- table${table.name ? ` ${JSON.stringify(table.name)}` : ''}:`);
  const headerRow = rows.find((r) => r.children.some((c) => c.role === 'columnheader'));
  const cols = headerRow ? headerRow.children.map((c) => c.name || flatText(c)) : [];
  const keep = cols.map((c, i) => (c ? i : -1)).filter((i) => i >= 0);
  if (keep.length) out.push(`${pad}  - columns: ${keep.map((i) => cols[i]).join(' | ')}`);
  for (const row of rows) {
    if (row === headerRow) continue;
    const cells = row.children.filter((c) => c.role === 'cell' || c.role === 'gridcell');
    const picked = keep.length ? keep.map((i) => cells[i]).filter((c): c is Node => !!c) : cells;
    const values = picked.map((c) => (c.name && c.children.length === 0 ? c.name : inlineCell(c)));
    if (values.every((v) => v === '—')) continue;
    out.push(`${pad}  - row: ${values.join(' | ')}`);
  }
}

/** True when the subtree holds something the agent can act on. */
function hasInteractive(n: Node): boolean {
  return (INTERACTIVE.has(n.role) && !!ref(n)) || n.children.some(hasInteractive);
}

/** Drops child subtrees that only repeat the node's own accessible name (e.g. a heading's inner text). */
function withoutEcho(n: Node): Node[] {
  if (!n.name) return n.children;
  const name = n.name.toLowerCase();
  return n.children.filter((c) => {
    if (hasInteractive(c)) return true;
    const t = flatText(c).toLowerCase();
    return !(t === '' || name.includes(t) || /^click to refresh/.test(t));
  });
}

/** Text with no letters or digits (separators, icon remnants, "+") tells the model nothing. */
const meaningful = (t: string) => /[\p{L}\p{N}]/u.test(t);

function render(nodes: Node[], depth: number, out: string[]): void {
  for (const n of nodes) {
    if (n.role === 'banner') continue;
    if (n.role === 'table') { renderTable(n, depth, out); continue; }
    const pad = '  '.repeat(depth);
    if (isLeafText(n)) {
      const t = leafText(n);
      if (meaningful(t) && !(n.role === 'generic' && n.name && !n.text)) out.push(`${pad}- ${t}`);
      continue;
    }
    if (INTERACTIVE.has(n.role) && !ref(n)) continue; // hidden duplicates have no ref
    // Named generics carry tooltips ("Click to refresh"), not meaning: treat them as wrappers.
    const named = n.role !== 'generic' && !!n.name;
    const children = named ? withoutEcho(n) : n.children;
    const keep = INTERACTIVE.has(n.role) || named || STRUCTURAL.has(n.role) || n.role === 'heading';
    if (!keep) {
      // Wrapper: a label and value pair (e.g. "Name" / "Acme") becomes one line; otherwise promote children.
      if (children.length > 0 && children.every(isLeafText)) {
        const texts = children.map(leafText).filter(meaningful);
        if (texts.length) out.push(`${pad}- ${texts.join(texts.length === 2 ? ': ' : ' · ')}`);
        continue;
      }
      render(children, depth, out);
      continue;
    }
    const inner: string[] = [];
    render(children, depth + 1, inner);
    const inline = n.text ? `: ${n.text}` : inner.length ? ':' : '';
    out.push(`${pad}- ${header(n)}${inline}`, ...inner);
  }
}

/** The banner's links as one line: "Nav: Home #, Invoices #Invoice, …". */
function navLine(nodes: Node[]): string {
  const banner = findAll(nodes, 'banner')[0];
  if (!banner) return '';
  const links = findAll(banner.children, 'link');
  const items: string[] = [];
  for (const l of links) {
    const label = l.name && l.name.length > 2 ? l.name : flatText(l) || l.name;
    const named = l.children.find((c) => c.name)?.name ?? label;
    if (named) items.push(named);
  }
  return items.length ? `Nav: ${items.join(', ')}` : '';
}

/**
 * Page-side scripts are plain strings: dev tools that transpile TypeScript (tsx) wrap named functions
 * in a `__name` helper that does not exist inside the page.
 *
 * LABEL_FIELDS gives unnamed EspoCRM form controls the label of their field cell, so the snapshot says
 * `textbox "Account Name"` instead of a bare `textbox` next to a label line.
 */
const LABEL_FIELDS = String.raw`(() => {
  // A link field's suggestions are plain divs: make them options so they get refs and can be clicked.
  for (const s of document.querySelectorAll('.autocomplete-suggestion')) {
    s.setAttribute('role', 'option');
    s.setAttribute('aria-label', s.textContent.replace(/\s+/g, ' ').trim());
  }
  for (const cell of document.querySelectorAll('.cell[data-name]')) {
    const label = cell.querySelector('label.control-label, .control-label');
    const text = (label && label.textContent || '').replace(/[\uE000-\uF8FF*]/g, '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const cellName = cell.getAttribute('data-name');
    for (const el of cell.querySelectorAll('input:not([type=hidden]), select, textarea')) {
      const ph = el.getAttribute('placeholder') || '';
      const named = el.getAttribute('aria-label') || (ph && !/^(select|search)/i.test(ph)) ||
        (el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]'));
      if (named) continue;
      // A sub-field of a grouped field (the salutation dropdown inside "Name") is named after itself.
      const sz = el.closest('.selectize-control');
      const src = sz && sz.previousElementSibling && sz.previousElementSibling.matches('select[data-name]') ? sz.previousElementSibling : el;
      const own = src.getAttribute('data-name');
      const sub = own && own !== cellName
        ? own.replace(/Name$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase())
        : '';
      el.setAttribute('aria-label', sub || text);
      // A selectize dropdown's search input reads as a textbox; call it what it is so it gets the select tool.
      if (sz) el.setAttribute('role', 'combobox');
    }
  }
})()`;

const PAGE_FACTS = String.raw`(() => {
  const strip = (s) => (s || '').replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim();
  const visible = (e) => e.offsetParent !== null || e.getClientRects().length > 0;
  const h = [...document.querySelectorAll('#content .page-header h3, #content h3, .modal-header h4')].find(visible);
  const alerts = [...document.querySelectorAll('#notification, .popover .popover-content, .tooltip .tooltip-inner, .modal .alert, #content .alert')]
    .filter(visible).map((e) => strip(e.textContent)).filter(Boolean);
  const nav = [...document.querySelectorAll('#navbar a.nav-link[href^="#"], #header a.nav-link[href^="#"]')]
    .map((a) => {
      const href = a.getAttribute('href');
      const full = a.querySelector('.full-label');
      const label = strip(full && full.textContent) || strip(a.getAttribute('title')) || strip(a.textContent);
      return label && href.length > 1 ? label + ' ' + href : '';
    })
    .filter((x, i, arr) => x && arr.indexOf(x) === i);
  return { route: location.hash || '#', title: strip(h && h.textContent), alerts: [...new Set(alerts)], nav };
})()`;

async function labelFields(page: Page): Promise<void> {
  await page.evaluate(LABEL_FIELDS);
}

async function pageFacts(page: Page): Promise<{ route: string; title: string; alerts: string[]; nav: string[] }> {
  return page.evaluate(PAGE_FACTS) as Promise<{ route: string; title: string; alerts: string[]; nav: string[] }>;
}

/**
 * Reads the page for the model: route, heading, alerts, the navigation as one line, then Playwright's
 * AI aria snapshot of everything outside the top banner, compacted. Element refs (`[ref=eN]`) are kept
 * verbatim and resolve with `page.locator('aria-ref=eN')` until the next snapshot.
 */
export async function takeSnapshot(page: Page): Promise<PageSnapshot> {
  await labelFields(page).catch(() => {});
  const facts = await pageFacts(page);
  const yaml = await page.ariaSnapshot({ mode: 'ai' });
  const tree = parseAria(yaml);
  const body: string[] = [];
  render(tree, 0, body);
  const nav = facts.nav.length ? `Nav: ${facts.nav.join(', ')}` : navLine(tree);
  // The aria name keeps CSS-generated separators ("Accounts › Acme") that textContent loses.
  const heading = findAll(tree.filter((n) => n.role !== 'banner'), 'heading').find((h) => h.name)?.name ?? '';
  const title = heading || facts.title;
  const lines = [
    `Route: ${facts.route}`,
    title ? `Heading: ${title}` : '',
    facts.alerts.length ? `Alerts: ${facts.alerts.join(' | ')}` : '',
    nav,
    'Page:',
    ...body,
  ].filter(Boolean);
  let text = lines.join('\n');
  if (text.length > MAX_SNAPSHOT_CHARS) {
    const cut = text.lastIndexOf('\n', MAX_SNAPSHOT_CHARS - 80);
    const rest = text.slice(cut).split('\n').length - 1;
    text = `${text.slice(0, cut)}\n… (${rest} more lines not shown; use search or filters to narrow the page)`;
  }
  return { route: facts.route, title, text, chars: text.length };
}
