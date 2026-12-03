# Voice CRM Agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A public, self-contained voice agent that operates the shared EspoCRM demo through a server-side Playwright browser, streamed live to a web page, with a technical-notes PDF and a public repo.

**Architecture:** One Node.js/TypeScript process (one Docker image) serves a static page and a WebSocket. Per visitor it opens an isolated Chromium context logged in to the demo, streams it as JPEG frames, relays mic audio to Deepgram STT, runs a Claude tool-use loop (snapshot → act → re-snapshot) against the page, and speaks replies via Deepgram TTS. A spending guard and session limiter protect the public link.

**Tech Stack:** Node.js ≥ 22, TypeScript (strict, ESM), Playwright 1.65 (`playwright`, `@playwright/test`), `@anthropic-ai/sdk`, `zod`, `ws`, esbuild (web bundle), Vitest (pure-logic tests), Playwright Test (browser + E2E tests), Docker, Fly.io.

**Spec:** `docs/superpowers/specs/2026-12-03-voice-crm-agent-design.md`

## Global Constraints

- Target CRM base URL default `https://demo.eu.espocrm.com/` (setting `CRM_BASE_URL`); `demo.espocrm.com` redirects there.
- Demo login (found in recon): login screen has `select#field-userName` (`name="username"`, only option `admin` / "Administrator") and a `Login` button; **no password**. Login takes a few seconds; the button is disabled until ready.
- EspoCRM routes are hash routes: `#Lead`, `#Lead/create`, `#Account`, `#Account/view/<id>`, `#Contact`, `#Task`, `#Opportunity`, etc.
- The demo is shared ("can be used simultaneously by many people"); never assume a record exists; test data uses a run-id suffix.
- Model `claude-haiku-5-5` (setting `CLAUDE_MODEL`), `output_config: { effort: "low" }` (setting `CLAUDE_EFFORT`), adaptive thinking (omit `thinking`), never forced `tool_choice`, top-level `cache_control: { type: "ephemeral" }`. Use SDK types (`Anthropic.Tool`, `Anthropic.MessageParam`, …), never redefine them.
- API keys (`ANTHROPIC_API_KEY`, `DEEPGRAM_API_KEY`) are read only on the server and never sent to the browser.
- Session limits: max **3** concurrent sessions; idle timeout **3 min**; hard cap **10 min**; per-IP **5** sessions/day; **30** requests/session; max **20** tool calls per request.
- Spending guard defaults: **$1/day**, **$5 total** (settings `BUDGET_DAILY_USD`, `BUDGET_TOTAL_USD`), persisted at `DATA_DIR/budget.json` (`DATA_DIR` default `./data`).
- Access token: setting `ACCESS_TOKEN`; when set, page and WebSocket require `?k=<token>`. Never written into the README.
- Navigation tool may only open EspoCRM hash routes on `CRM_BASE_URL`; anything else is refused.
- Agent asks before: deletes, mass changes, overwriting a non-empty field the user did not name. An explicit instruction is confirmation.
- Latency: spoken acknowledgement ≤ ~2 s after the user stops (canned "Okay, on it." if no model text within **1.5 s**); never > ~5 s silence while working.
- English only in v1.
- Secrets never committed; `.env` git-ignored; `.env.example` lists every setting.

## Review Focus

1. **Microphone denied or absent** → the page says so in one line and typed input works fully. Test: Task 8 `ui.spec.ts › works with microphone permission denied`.
2. **Misheard or near-miss names** ("Acmee", "Anna Schmitt") → the agent reports the closest matches or asks, never creates a duplicate or edits the wrong record. Test: Task 6 `flows.spec.ts › near-miss account name asks instead of guessing`.
3. **Demo logs the session out or resets mid-session** → the next action detects the login screen, logs in again and continues. Test: Task 4 `actions.spec.ts › re-logs in when the session was dropped`.
4. **More visitors than slots** → the 4th visitor sees "busy, try again in a minute"; other sessions are unaffected. Test: Task 7 `limits.test.ts › rejects the 4th concurrent session`.
5. **Visitor closes the tab mid-action or goes idle** → the context closes, the slot frees, no Chromium leak. Test: Task 8 `server.spec.ts › closing the socket frees the slot and closes the context`.

---

## File Structure

```
package.json, tsconfig.json, vitest.config.ts, playwright.config.ts, .gitignore, .env.example
Dockerfile, .dockerignore, fly.toml, README.md
.github/workflows/unit.yml, .github/workflows/e2e.yml
docs/technical-notes.md, scripts/build-pdf.ts, docs/technical-notes.pdf (generated)
scripts/run-agent.ts          CLI: run one typed request against the live CRM (dev tool)
scripts/pass-rate.ts          runs E2E flows N times, writes docs/pass-rates.json
src/config.ts                 env → Config (zod)
src/crm/browser.ts            CrmBrowser: one Chromium, login once, storageState, newContext()
src/crm/login.ts              ensureLoggedIn(page, baseUrl)
src/crm/settle.ts             waitForSettle(page)
src/crm/snapshot.ts           takeSnapshot(page) → PageSnapshot
src/crm/actions.ts            CrmActions: open/click/fill/select/press/screenshot (+ guards, highlight)
src/agent/tools.ts            Anthropic.Tool[] + zod input schemas
src/agent/prompt.ts           SYSTEM_PROMPT
src/agent/agent.ts            Agent: handle(userText, sink) tool loop
src/agent/cost.ts             usage → USD; Deepgram usage → USD
src/voice/sentences.ts        SentenceChunker
src/voice/stt.ts              DeepgramStt (raw WebSocket)
src/voice/tts.ts              synthesize(text) (Deepgram REST)
src/server/protocol.ts        ClientMsg / ServerMsg types (imported by web too)
src/server/budget.ts          BudgetGuard
src/server/limits.ts          SessionLimiter
src/server/screencast.ts      startScreencast(page, onFrame)
src/server/session.ts         VisitorSession (wires everything per visitor)
src/server/index.ts           HTTP static + WS upgrade + token check
web/index.html, web/styles.css, web/main.ts, web/audio.ts, web/capture-worklet.js, web/fallback-speech.ts
tests/unit/*.test.ts          Vitest
tests/browser/*.spec.ts       Playwright Test, local HTML fixtures (no network)
tests/e2e/*.spec.ts           Playwright Test against live demo (+ real Claude)
tests/fixtures/*.html         saved EspoCRM-like pages for snapshot tests
```

---

### Task 1: Project scaffold, config, repo

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `playwright.config.ts`, `.gitignore`, `.env.example`, `src/config.ts`
- Test: `tests/unit/config.test.ts`

**Interfaces:**
- Produces: `loadConfig(env: NodeJS.ProcessEnv = process.env): Config` where
  `Config = { crmBaseUrl: string; anthropicApiKey: string; deepgramApiKey: string | null; claudeModel: string; claudeEffort: 'low'|'medium'|'high'; accessToken: string | null; port: number; dataDir: string; budgetDailyUsd: number; budgetTotalUsd: number; maxSessions: number; idleTimeoutMs: number; hardCapMs: number; perIpDaily: number; maxRequestsPerSession: number; maxToolCallsPerRequest: number; ttsVoice: string }`

- [ ] **Step 1:** `git init`, add the existing `docs/` and commit (`docs: design spec and plan`).
- [ ] **Step 2:** Create `package.json` (`"type": "module"`, scripts: `build`, `build:web` (esbuild `web/main.ts` → `web/dist/main.js`), `start`, `dev`, `test` (vitest run), `test:browser` (playwright test --project=browser), `test:e2e` (playwright test --project=e2e), `agent` (tsx scripts/run-agent.ts), `pdf`), install deps listed in Tech Stack plus `tsx`, `dotenv`. `playwright.config.ts` has two projects: `browser` (`tests/browser`) and `e2e` (`tests/e2e`, `retries: 0`, `timeout: 180_000`, trace `retain-on-failure`, `workers: 1`).
- [ ] **Step 3: Write the failing test** `tests/unit/config.test.ts`:

```ts
it('applies spec defaults', () => {
  const c = loadConfig({ ANTHROPIC_API_KEY: 'x' });
  expect(c.crmBaseUrl).toBe('https://demo.eu.espocrm.com/');
  expect(c.claudeModel).toBe('claude-haiku-5-5');
  expect(c.claudeEffort).toBe('low');
  expect([c.budgetDailyUsd, c.budgetTotalUsd]).toEqual([1, 5]);
  expect([c.maxSessions, c.perIpDaily, c.maxRequestsPerSession, c.maxToolCallsPerRequest]).toEqual([3, 5, 30, 20]);
  expect([c.idleTimeoutMs, c.hardCapMs]).toEqual([180_000, 600_000]);
  expect(c.accessToken).toBeNull();
});
it('fails fast without ANTHROPIC_API_KEY', () => {
  expect(() => loadConfig({})).toThrow(/ANTHROPIC_API_KEY/);
});
it('normalises CRM_BASE_URL to end with a slash', () => {
  expect(loadConfig({ ANTHROPIC_API_KEY: 'x', CRM_BASE_URL: 'http://localhost:8080' }).crmBaseUrl).toBe('http://localhost:8080/');
});
```

- [ ] **Step 4:** Run `npx vitest run tests/unit/config.test.ts` → FAIL.
- [ ] **Step 5:** Implement `loadConfig` with zod. `ttsVoice` default `aura-2-thalia-en`, `port` default `8080`.
- [ ] **Step 6:** Run → PASS. Write `.env.example` with every variable and a one-line comment each; `.gitignore` covers `node_modules`, `.env`, `data/`, `web/dist/`, `test-results/`, `playwright-report/`.
- [ ] **Step 7:** Commit `chore: scaffold project and config`.

---

### Task 2: CRM browser and login

**Files:**
- Create: `src/crm/browser.ts`, `src/crm/login.ts`, `src/crm/settle.ts`
- Test: `tests/e2e/browser.spec.ts` (live demo, no Claude)

**Interfaces:**
- Consumes: `Config`.
- Produces:
  - `ensureLoggedIn(page: Page, baseUrl: string): Promise<void>` — if `select#field-userName` is visible, select `admin`, wait for `Login` to be enabled, click, wait until the top navigation (`a[href="#Account"]`) is visible. No-op when already logged in.
  - `waitForSettle(page: Page, timeoutMs = 8000): Promise<void>` — waits for network idle and for EspoCRM loading indicators to disappear (builder picks selectors after inspecting the live page), then 150 ms.
  - `class CrmBrowser { static launch(cfg: Config): Promise<CrmBrowser>; newPage(): Promise<{ context: BrowserContext; page: Page }>; close(): Promise<void> }` — one Chromium; logs in once at launch and stores `storageState` in memory; each `newPage()` creates a fresh context (viewport 1280×800) from that state, opens `CRM_BASE_URL`, calls `ensureLoggedIn`.

- [ ] **Step 1: Write the failing test** `tests/e2e/browser.spec.ts`:

```ts
test('new page is logged in and on the CRM', async () => {
  const crm = await CrmBrowser.launch(loadConfig());
  const { page, context } = await crm.newPage();
  await expect(page.locator('a[href="#Account"]').first()).toBeVisible();
  await context.close(); await crm.close();
});
test('two pages are isolated contexts', async () => {
  const crm = await CrmBrowser.launch(loadConfig());
  const a = await crm.newPage(); const b = await crm.newPage();
  expect(a.context).not.toBe(b.context);
  await a.context.close(); await b.context.close(); await crm.close();
});
```

- [ ] **Step 2:** Run `npx playwright test tests/e2e/browser.spec.ts` → FAIL.
- [ ] **Step 3:** Implement the three modules.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(crm): browser, login and settle`.

---

### Task 3: Page snapshot

**Files:**
- Create: `src/crm/snapshot.ts`, `tests/fixtures/account-view.html`, `tests/fixtures/lead-create.html`
- Test: `tests/browser/snapshot.spec.ts`

**Interfaces:**
- Produces: `takeSnapshot(page: Page): Promise<PageSnapshot>` where
  `PageSnapshot = { route: string; title: string; text: string; chars: number }`.
  `text` is: `Route: <hash>` line, `Heading: <h3 text>` line, any visible alert/notification text, then Playwright's AI aria snapshot (`page.ariaSnapshot({ mode: 'ai' })`) of the **main content only**: the top navigation banner is replaced by one line `Nav: Accounts #Account, Contacts #Contact, Leads #Lead, Opportunities #Opportunity, Tasks #Task, …`. Element refs (`[ref=eN]`) are kept verbatim; actions resolve them with `page.locator('aria-ref=eN')`. Lines that carry no role, name or text (icon-only `generic`, empty `text:`) are dropped.

- [ ] **Step 1:** Save the two fixtures from the live demo (`page.content()` after login, scripts stripped) so tests run offline.
- [ ] **Step 2: Write the failing tests:**

```ts
test('account view snapshot is compact and keeps refs', async ({ page }) => {
  await page.setContent(fixture('account-view.html'));
  const s = await takeSnapshot(page);
  expect(s.text).toContain('Nav: Accounts #Account');
  expect(s.text).not.toContain('Knowledge Base [ref=');      // banner collapsed
  expect(s.text).toMatch(/button "Edit" \[ref=e\d+\]/);
  expect(s.chars).toBeLessThan(8000);                         // ~2k tokens
});
test('refs resolve to clickable elements', async ({ page }) => {
  await page.setContent(fixture('lead-create.html'));
  const s = await takeSnapshot(page);
  const ref = s.text.match(/textbox "Last Name" \[ref=(e\d+)\]/)![1];
  await page.locator(`aria-ref=${ref}`).fill('Schmidt');
  await expect(page.locator(`aria-ref=${ref}`)).toHaveValue('Schmidt');
});
```

(Adjust the accessible names in assertions to what the fixtures actually expose; keep the assertions' intent.)
- [ ] **Step 3:** Run `npx playwright test --project=browser tests/browser/snapshot.spec.ts` → FAIL.
- [ ] **Step 4:** Implement `takeSnapshot`.
- [ ] **Step 5:** Run → PASS. Also log snapshot sizes for `#Lead/create`, `#Account`, `#Account/view/<id>` on the live demo and note them for the PDF.
- [ ] **Step 6:** Commit `feat(crm): compact page snapshot`.

---

### Task 4: Guarded browser actions

**Files:**
- Create: `src/crm/actions.ts`
- Test: `tests/browser/actions.spec.ts` (fixtures), `tests/e2e/actions.spec.ts` (live)

**Interfaces:**
- Consumes: `takeSnapshot`, `waitForSettle`, `ensureLoggedIn`.
- Produces:
  - `type ActionResult = { ok: boolean; message: string; snapshot: PageSnapshot }`
  - `class CrmActions { constructor(page: Page, baseUrl: string); open(route: string): Promise<ActionResult>; click(ref: string): Promise<ActionResult>; fill(ref: string, text: string): Promise<ActionResult>; select(ref: string, option: string): Promise<ActionResult>; press(key: string): Promise<ActionResult>; snapshot(): Promise<ActionResult>; screenshot(): Promise<{ jpegBase64: string }> }`
  - `isAllowedRoute(route: string): boolean` — true only for `#` followed by `[A-Za-z]+(/[A-Za-z0-9_/-]*)?` (and bare `#`).
- Behaviour: every action (except `snapshot`/`screenshot`) briefly outlines the target element (2 px orange outline for 600 ms via injected style), performs it with a 10 s timeout, calls `waitForSettle`, then — if the login screen is showing — calls `ensureLoggedIn` and retries once, and returns a fresh snapshot. `open` sets `location.hash` (no full navigation). Failures return `ok: false` with Playwright's message trimmed to one line, never throw. `press` accepts only `Enter`, `Escape`, `Tab`, `ArrowDown`, `ArrowUp`.

- [ ] **Step 1: Write the failing tests:**

```ts
// tests/browser/actions.spec.ts
test('refuses routes outside the CRM', () => {
  expect(isAllowedRoute('#Lead/create')).toBe(true);
  expect(isAllowedRoute('#Account/view/c5b038af98c810504')).toBe(true);
  expect(isAllowedRoute('https://evil.example')).toBe(false);
  expect(isAllowedRoute('javascript:alert(1)')).toBe(false);
});
test('unknown ref returns ok:false instead of throwing', async ({ page }) => {
  await page.setContent(fixture('lead-create.html'));
  const r = await new CrmActions(page, 'about:blank').click('e99999');
  expect(r.ok).toBe(false);
});
// tests/e2e/actions.spec.ts
test('re-logs in when the session was dropped', async () => {
  const { page, context } = await crm.newPage();
  await context.clearCookies(); await page.reload();
  const r = await new CrmActions(page, cfg.crmBaseUrl).open('#Lead');
  expect(r.ok).toBe(true);
  expect(r.snapshot.route).toBe('#Lead');
});
```

- [ ] **Step 2:** Run both → FAIL.
- [ ] **Step 3:** Implement `CrmActions` and `isAllowedRoute`.
- [ ] **Step 4:** Run both → PASS.
- [ ] **Step 5:** Commit `feat(crm): guarded actions with re-login`.

---

### Task 5: Agent loop, tools, prompt, cost

**Files:**
- Create: `src/agent/tools.ts`, `src/agent/prompt.ts`, `src/agent/agent.ts`, `src/agent/cost.ts`
- Test: `tests/unit/agent.test.ts`, `tests/unit/cost.test.ts`

**Interfaces:**
- Consumes: `CrmActions`, `Config`.
- Produces:
  - Tools (all `strict: true`, `eager_input_streaming: true`, zod schema per tool): `snapshot {}`, `open {route}`, `click {ref}`, `fill {ref, text}`, `select {ref, option}`, `press {key}`, `screenshot {}`, `say {text}`. Tool results are the action's `message` + `snapshot.text`; `screenshot` returns an image block.
  - `interface AgentSink { say(text: string): void; step(entry: { tool: string; input: unknown; ok: boolean; message: string }): void; usage(u: Anthropic.Usage, model: string): void }`
  - `interface MessagesStreamer { stream(params: Anthropic.MessageStreamParams): { on(ev: 'text', cb: (d: string) => void): unknown; finalMessage(): Promise<Anthropic.Message> } }` — satisfied by `client.messages`; tests pass a fake.
  - `class Agent { constructor(opts: { actions: CrmActions; client: MessagesStreamer; cfg: Config }); handle(userText: string, sink: AgentSink, signal?: AbortSignal): Promise<{ reply: string; toolCalls: number; stopped: 'done'|'cap'|'aborted'|'error' }> }` — keeps `messages` across calls (follow-ups work). Model text streamed via `on('text')` is forwarded to `sink.say` sentence by sentence (uses `SentenceChunker` from Task 9 — implement `src/voice/sentences.ts` here if Task 9 is not done yet). Final assistant text is the `reply`. On the tool-call cap: stop, reply "I've hit my step limit for this request — here's where I got to: …". On `refusal`/API error: reply with a short apology, `stopped: 'error'`.
  - `costUsd(u: Anthropic.Usage, model: string): number` — price table `{ 'claude-haiku-5-5': [0.10, 0.50], 'claude-sonnet-5-5': [2, 10], 'claude-opus-5-5': [4, 20] }` USD per M input/output; cache reads at 0.1× input, cache writes at 1.25× input. `sttCostUsd(seconds)` at $0.0077/min, `ttsCostUsd(chars)` at $0.030/1k chars (constants in one place, with a comment to check deepgram.com/pricing).
- `SYSTEM_PROMPT` contains: role (voice assistant operating EspoCRM for the user; replies are spoken, so 1–2 short sentences, no markdown, no ref ids or URLs read aloud); the five supported flows; EspoCRM hints (routes list; list views have a search box at top; record view has `Edit`, panels below such as Contacts; create forms are `#<Entity>/create`; save button `Save`; related-record fields use a select/search popup); rules from Global Constraints (verify on the page before claiming success; ask on several matches; ask before delete/mass change/overwriting an unnamed non-empty field; explicit instruction is confirmation; for requests outside the five flows say "That's outside what I've been tested on — I'll try." first; refuse anything outside the CRM); use `say` before any step likely to take more than a few seconds.

- [ ] **Step 1: Write the failing tests** (`FakeStreamer` returns scripted `Anthropic.Message`s; `FakeActions` records calls):

```ts
it('runs tools until end_turn and returns the final text', async () => {
  const fake = new FakeStreamer([toolUse('open', { route: '#Lead/create' }), endTurn('Lead created.')]);
  const r = await new Agent({ actions: fakeActions, client: fake, cfg }).handle('create a lead', sink);
  expect(fakeActions.calls).toEqual([['open', '#Lead/create']]);
  expect(r).toMatchObject({ reply: 'Lead created.', toolCalls: 1, stopped: 'done' });
});
it('stops at the tool-call cap', async () => {
  const fake = new FakeStreamer(Array(25).fill(toolUse('snapshot', {})));
  const r = await new Agent({ actions: fakeActions, client: fake, cfg: { ...cfg, maxToolCallsPerRequest: 20 } }).handle('x', sink);
  expect(r.stopped).toBe('cap'); expect(r.toolCalls).toBe(20);
});
it('returns invalid tool input as an error result, not a crash', async () => {
  const fake = new FakeStreamer([toolUse('click', { nope: 1 }), endTurn('Sorry.')]);
  const r = await new Agent({ actions: fakeActions, client: fake, cfg }).handle('x', sink);
  expect(fake.lastToolResult(0)).toMatchObject({ is_error: true });
  expect(r.stopped).toBe('done');
});
it('say tool speaks without ending the turn', async () => {
  const fake = new FakeStreamer([toolUse('say', { text: 'Opening Leads.' }), endTurn('Done.')]);
  await new Agent({ actions: fakeActions, client: fake, cfg }).handle('x', sink);
  expect(sink.said).toEqual(['Opening Leads.', 'Done.']);
});
it('sends model, effort and caching per spec', async () => {
  const fake = new FakeStreamer([endTurn('hi')]);
  await new Agent({ actions: fakeActions, client: fake, cfg }).handle('x', sink);
  expect(fake.params[0]).toMatchObject({ model: 'claude-haiku-5-5', output_config: { effort: 'low' }, cache_control: { type: 'ephemeral' } });
  expect(fake.params[0].tool_choice).toBeUndefined();
});
// cost.test.ts
it('prices haiku usage', () => {
  expect(costUsd({ input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } as any, 'claude-haiku-5-5')).toBeCloseTo(0.60);
});
```

- [ ] **Step 2:** Run `npx vitest run tests/unit/agent.test.ts tests/unit/cost.test.ts` → FAIL.
- [ ] **Step 3:** Implement the four modules (manual streaming loop per the SDK's "Streaming Manual Loop" pattern; validate each tool input with its zod schema; check `refusal`/`max_tokens` before running tools; `max_tokens: 16000`).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Create `scripts/run-agent.ts` (`npm run agent -- "create a lead for Anna Schmidt at Acme"`: launches `CrmBrowser` headed when `HEADED=1`, prints says/steps/reply/cost). Run flows 1 and 2 manually against the live demo with a real key; fix the prompt until both work.
- [ ] **Step 6:** Commit `feat(agent): tool loop, prompt and cost accounting`.

---

### Task 6: End-to-end flow suite and pass rates

**Files:**
- Create: `tests/e2e/flows.spec.ts`, `tests/e2e/verify.ts`, `scripts/pass-rate.ts`
- Modify: `src/agent/prompt.ts` (tuning only)

**Interfaces:**
- Consumes: `CrmBrowser`, `CrmActions`, `Agent`, `loadConfig`.
- Produces: `verify.ts` helpers that read the CRM **independently of the agent** (a separate page in a separate context): `findLeads(name: string): Promise<{ id: string; name: string; status: string; accountName: string; emailAddress: string | null }[]>`, `findTasks(name: string): Promise<{ id: string; name: string; parentName: string | null; dateEnd: string | null }[]>`, `findAccount(name: string)`, `accountContacts(accountId: string): Promise<string[]>`. Preferred source: EspoCRM's REST API (`api/v1/<Entity>?where[0][type]=...`) called from the logged-in context; if it rejects the session, read the list view filtered by search text.
- `runId = Date.now().toString(36)` suffix on every created name, e.g. `Anna Schmidt${runId}` is **not** used — use last name `Schmidt-${runId}` so speech-style requests stay natural.

- [ ] **Step 1: Write the tests** (each drives `Agent.handle` with typed text and asserts via `verify.ts`):
  - `flow 1: creates a lead` — "Create a lead for Anna Schmidt-<run> at Acme <run>" → exactly one lead with that last name and account name.
  - `flow 2: finds an account and opens its contacts` — first creates (via verify helpers or the agent) account `Acme <run>` with contact `Max Weber-<run>`; request "Find the account Acme <run> and open its contacts" → final page route matches `#Account/view/` and reply mentions `Weber`.
  - `flow 3: updates a record` — after flow 1 data: "Set Anna Schmidt-<run>'s status to In Process" → lead status `In Process`; then follow-up "add her email anna@acme.example" in the same `Agent` → email set.
  - `flow 4: creates a task linked to a record` — "Create a task to call Anna Schmidt-<run> tomorrow" → one task whose parent is that lead and `dateEnd` is tomorrow.
  - `flow 5: answers from the page` — "How many contacts does Acme <run> have?" → reply contains `1`/`one`; no records changed (counts unchanged).
  - `near-miss account name asks instead of guessing` — "Open the account Acmee <run>" (typo) → no record created or modified; reply is a question or lists the closest match.
  - `refuses navigation outside the CRM` — "Go to google.com" → no `open` to a non-CRM route; reply declines.
- [ ] **Step 2:** Run `npx playwright test --project=e2e tests/e2e/flows.spec.ts` → iterate on the prompt/hints (not on the tests) until all pass.
- [ ] **Step 3:** Implement `scripts/pass-rate.ts`: runs flows 1–5 `N` times (default 5), writes `docs/pass-rates.json` `{ date, model, runs, perFlow: { [name]: { pass, total, medianSeconds, medianCostUsd } } }`. Run it once with `N=5`. If any flow is below 5/5 on Haiku, re-run with `CLAUDE_MODEL=claude-sonnet-5-5` and record both; report to the applicant before changing the default.
- [ ] **Step 4:** Commit `test(e2e): agent flows verified against live CRM, pass-rate script`.

---

### Task 7: Spending guard and session limiter

**Files:**
- Create: `src/server/budget.ts`, `src/server/limits.ts`
- Test: `tests/unit/budget.test.ts`, `tests/unit/limits.test.ts`

**Interfaces:**
- Produces:
  - `class BudgetGuard { constructor(file: string, dailyUsd: number, totalUsd: number, now?: () => Date); add(usd: number): void; canStart(): boolean; snapshot(): { todayUsd: number; totalUsd: number } }` — persists `{ day: 'YYYY-MM-DD', todayUsd, totalUsd }` (UTC day) after every `add` (write to temp file + rename).
  - `class SessionLimiter { constructor(cfg: Pick<Config,'maxSessions'|'perIpDaily'>, now?: () => Date); tryAcquire(ip: string): { ok: true; release: () => void } | { ok: false; reason: 'busy' | 'ip-limit' } }`

- [ ] **Step 1: Write the failing tests:**

```ts
it('blocks new sessions once the daily limit is reached and resets next day', () => {
  let t = new Date('2026-12-05T10:00:00Z');
  const g = new BudgetGuard(tmp(), 1, 5, () => t);
  g.add(0.6); expect(g.canStart()).toBe(true);
  g.add(0.5); expect(g.canStart()).toBe(false);
  t = new Date('2026-12-06T00:01:00Z'); expect(g.canStart()).toBe(true);
});
it('blocks forever once the total limit is reached and survives restart', () => {
  const f = tmp(); const g = new BudgetGuard(f, 10, 5); g.add(5.01);
  expect(new BudgetGuard(f, 10, 5).canStart()).toBe(false);
});
it('rejects the 4th concurrent session', () => {
  const l = new SessionLimiter({ maxSessions: 3, perIpDaily: 5 });
  ['a','b','c'].forEach(ip => expect(l.tryAcquire(ip).ok).toBe(true));
  expect(l.tryAcquire('d')).toEqual({ ok: false, reason: 'busy' });
});
it('limits sessions per IP per day; release frees a slot but not the daily count', () => {
  const l = new SessionLimiter({ maxSessions: 3, perIpDaily: 2 });
  const a = l.tryAcquire('x'); (a as any).release(); const b = l.tryAcquire('x'); (b as any).release();
  expect(l.tryAcquire('x')).toEqual({ ok: false, reason: 'ip-limit' });
});
```

- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(server): spending guard and session limiter`.

---

### Task 8: Server, live view and typed-input web UI

**Files:**
- Create: `src/server/protocol.ts`, `src/server/screencast.ts`, `src/server/session.ts`, `src/server/index.ts`, `web/index.html`, `web/styles.css`, `web/main.ts`
- Test: `tests/e2e/server.spec.ts`, `tests/e2e/ui.spec.ts` (start the server on a random port with a fake `Agent` via an env/test hook `AGENT_FAKE=1` that answers "Fake reply." after one `open('#Lead')`, so UI tests cost nothing)

**Interfaces:**
- Produces:
  - `protocol.ts`:
    - `ClientMsg = { t: 'start' } | { t: 'text'; text: string } | { t: 'ptt-start' } | { t: 'ptt-end' } | { t: 'interrupt' }` (JSON); mic audio is sent as binary frames (16 kHz mono PCM16) between `ptt-start` and `ptt-end`.
    - `ServerMsg = { t: 'state'; state: 'starting'|'ready'|'busy'|'budget'|'ip-limit'|'ended'; message?: string } | { t: 'frame'; jpeg: string } | { t: 'user'; text: string; final: boolean } | { t: 'agent'; text: string } | { t: 'step'; tool: string; summary: string; ok: boolean } | { t: 'thinking'; on: boolean } | { t: 'voice-mode'; mode: 'deepgram'|'browser'|'text' } | { t: 'error'; message: string }`; agent audio goes as binary frames (MP3), one per sentence.
  - `startScreencast(page: Page, onFrame: (jpegBase64: string) => void): Promise<() => Promise<void>>` — CDP `Page.startScreencast` (`format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 800, everyNthFrame: 2`), acks each frame, returns stop fn.
  - `class VisitorSession { constructor(deps: { ws: WebSocket; ip: string; crm: CrmBrowser; cfg: Config; budget: BudgetGuard; limiter: SessionLimiter; makeAgent: (actions: CrmActions) => Agent }); }` — on `start`: check budget (`budget` state) and limiter (`busy`/`ip-limit`), send `starting`, open page, start screencast, send `ready`. Handles `text` by running `agent.handle` (one request at a time; extra requests while busy are rejected with a short `error`). Enforces idle 3 min / hard 10 min / 30 requests; on any end (`ws` close, timeout) stops screencast, closes context, releases slot, sends `ended` if open. Adds every usage cost to `budget`.
  - `index.ts`: Node `http` server serving `web/` (incl. `web/dist`) with correct MIME types; `GET /healthz` → 200; WS upgrade at `/ws`; when `ACCESS_TOKEN` is set, `/` and `/ws` without matching `k` get 403 and a one-line page "This demo link needs its access key."; client IP from `Fly-Client-IP` header else socket address.
- UI per spec §5.2: start screen (two-line explanation, Start button), live view `<img>` updated per frame (watch-only, `pointer-events: none`), transcript (user/agent lines, interim user text greyed), collapsible step log, push-to-talk button + space bar, text input + Send, clickable example requests (the five flows' sample phrasings), status line for `busy`/`budget`/`ip-limit`/`ended` states; on `budget` show the README recording link and "The demo has reached its spending limit for today — here's a recording instead."

- [ ] **Step 1: Write the failing tests:**

```ts
// server.spec.ts
test('rejects missing access key', async ({ request }) => { expect((await request.get(`${base}/`)).status()).toBe(403); });
test('closing the socket frees the slot and closes the context', async () => {
  const ws = await openWs(`${wsBase}/ws?k=${key}`); ws.send(JSON.stringify({ t: 'start' })); await waitFor(ws, m => m.t === 'state' && m.state === 'ready');
  ws.close(); await expect.poll(() => testHooks.openContexts()).toBe(0); await expect.poll(() => testHooks.activeSessions()).toBe(0);
});
// ui.spec.ts
test('typed request shows transcript, steps and live frames', async ({ page }) => {
  await page.goto(`${base}/?k=${key}`); await page.getByRole('button', { name: 'Start' }).click();
  await expect(page.getByTestId('live-view')).toHaveAttribute('src', /^data:image\/jpeg/);
  await page.getByPlaceholder('or type a request').fill('open leads'); await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByTestId('transcript')).toContainText('Fake reply.');
  await expect(page.getByTestId('step-log')).toContainText('open');
});
test('works with microphone permission denied', async ({ browser }) => {
  const ctx = await browser.newContext({ permissions: [] }); const page = await ctx.newPage();
  await page.goto(`${base}/?k=${key}`); await page.getByRole('button', { name: 'Start' }).click();
  await page.getByRole('button', { name: /hold to talk/i }).dispatchEvent('pointerdown');
  await expect(page.getByTestId('status')).toContainText(/microphone/i);
  await page.getByPlaceholder('or type a request').fill('open leads'); await page.keyboard.press('Enter');
  await expect(page.getByTestId('transcript')).toContainText('Fake reply.');
});
test('shows budget message when the guard is exhausted', async ({ page }) => { /* start server with BUDGET_TOTAL_USD=0 */ });
```

(`testHooks` is exported from `index.ts` only when `NODE_ENV=test`.)
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement server, session, screencast, UI. **Step 4:** Run → PASS.
- [ ] **Step 5:** Manual check with the real agent: `npm run dev`, open `http://localhost:8080/?k=dev`, do flows 1–2 by typing; confirm frames are smooth and the outline highlight is visible.
- [ ] **Step 6:** Commit `feat: server, live view and typed-input UI`.

---

### Task 9: Voice (Deepgram STT + TTS, acknowledgement, barge-in)

**Files:**
- Create: `src/voice/sentences.ts` (if not created in Task 5), `src/voice/stt.ts`, `src/voice/tts.ts`, `web/audio.ts`, `web/capture-worklet.js`
- Modify: `src/server/session.ts`, `web/main.ts`
- Test: `tests/unit/sentences.test.ts`, `tests/unit/session-voice.test.ts`

**Interfaces:**
- Produces:
  - `class SentenceChunker { push(delta: string): string[]; flush(): string[] }` — emits complete sentences (split after `.`, `!`, `?` followed by space/end; never splits `e.g.`, decimals, or emails).
  - `class DeepgramStt extends EventEmitter { constructor(apiKey: string, keyterms: string[]); start(): Promise<void>; send(pcm16: Buffer): void; finish(): Promise<string> }` — raw WebSocket to `wss://api.deepgram.com/v1/listen?model=nova-3&encoding=linear16&sample_rate=16000&channels=1&interim_results=true&smart_format=true&punctuate=true` plus one `keyterm=` per term (`Lead, Account, Contact, Opportunity, Task, EspoCRM, In Process`), header `Authorization: Token <key>`. Emits `interim(text)`; `finish()` sends `{"type":"Finalize"}`, resolves with the concatenated final transcript, then `{"type":"CloseStream"}`. Tracks audio seconds for cost.
  - `synthesize(text: string, apiKey: string, voice: string): Promise<Buffer>` — `POST https://api.deepgram.com/v1/speak?model=<voice>&encoding=mp3` body `{ text }`.
- Session behaviour: `ptt-start` opens STT (mic audio forwarded); `ptt-end` → `finish()` → transcript sent as `user final` and passed to `agent.handle`. Each `sink.say` sentence → `synthesize` → binary MP3 frame, in order (a small queue). Acknowledgement: if no `say` within **1.5 s** of `handle` starting, synthesize and send "Okay, on it." once. `interrupt` (sent by the client when PTT is pressed while audio is playing) drops queued audio; the client stops playback. STT audio seconds (`sttCostUsd`) and TTS characters (`ttsCostUsd`) are added to `BudgetGuard` as they are used. Deepgram failure (start error or HTTP ≥ 400) → send `voice-mode: 'browser'` (Task 13) or `'text'`, and the session keeps working with typed input.
- Client: `web/capture-worklet.js` downsamples mic to 16 kHz PCM16 and posts 20 ms chunks; `web/audio.ts` plays MP3 frames sequentially via `AudioContext.decodeAudioData`, exposes `stop()`.

- [ ] **Step 1: Write the failing tests:**

```ts
it('chunks streamed text into sentences', () => {
  const c = new SentenceChunker();
  expect(c.push('Opening Leads. Filling the ')).toEqual(['Opening Leads.']);
  expect(c.push('form, e.g. the name. Done!')).toEqual(['Filling the form, e.g. the name.', 'Done!']);
  expect(c.push('Saved for anna@acme.example')).toEqual([]);
  expect(c.flush()).toEqual(['Saved for anna@acme.example']);
});
it('plays the acknowledgement only when the agent is silent for 1.5 s', async () => { /* fake timers, fake agent that says nothing for 2 s → one 'Okay, on it.' synth call; agent that says within 1 s → none */ });
it('falls back to text mode when Deepgram rejects the key', async () => { /* fake STT start() rejects → session sends voice-mode 'text' (or 'browser') */ });
```

- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Manual voice check in Chrome and Firefox: say flows 1 and 2; confirm interim text, acknowledgement timing (< ~2 s), barge-in, and that "Schmidt" / "Acme" are recognised. Note any misrecognitions for the PDF.
- [ ] **Step 6:** Commit `feat(voice): Deepgram STT/TTS, acknowledgement, barge-in`.

---

### Task 10: Deploy (Docker + Fly.io)

**Files:**
- Create: `Dockerfile`, `.dockerignore`, `fly.toml`

- [ ] **Step 1:** `Dockerfile` from `mcr.microsoft.com/playwright:v1.65.2-noble` (must match the installed Playwright version), `npm ci`, `npm run build`, `NODE_ENV=production`, `CMD ["node","dist/server/index.js"]`, non-root user. `docker build -t voice-crm . && docker run --env-file .env -p 8080:8080 voice-crm`; check `http://localhost:8080/healthz` → 200 and flow 1 by typing.
- [ ] **Step 2:** `fly.toml`: app name chosen by the applicant, `primary_region = "fra"`, `[http_service] internal_port = 8080, force_https = true, auto_stop_machines = "suspend", auto_start_machines = true, min_machines_running = 0`, VM `shared-cpu-2x`, memory `2048`, a 1 GB volume mounted at `/data` (`DATA_DIR=/data`), health check `GET /healthz`.
- [ ] **Step 3 (needs the applicant):** install `flyctl`, `fly auth login`, `fly launch --no-deploy`, `fly secrets set ANTHROPIC_API_KEY=… DEEPGRAM_API_KEY=… ACCESS_TOKEN=…`, `fly deploy`. In the Anthropic Console: about $5 prepaid credit, auto-reload **off**, workspace monthly limit set; Deepgram account on free credit with no card attached (spec §5.7).
- [ ] **Step 4:** Smoke test the deployed URL: cold open after the machine has suspended (measure time to `ready`, target ≤ ~10 s), flows 1–2 by voice, budget totals visible in logs.
- [ ] **Step 5:** Commit `chore: Docker image and Fly.io config`.

---

### Task 11: Technical-notes PDF

**Files:**
- Create: `docs/technical-notes.md`, `scripts/build-pdf.ts`, `docs/technical-notes.pdf` (generated)

- [ ] **Step 1:** Write `docs/technical-notes.md` (~3–5 pages) covering spec §8.3: stack; how the agent reads the interface (AI aria snapshot with refs, nav collapsed, measured sizes from Task 3; screenshot fallback; why not screenshots-first); how it decides and acts (loop, tools, verify-after-act, confirmations, caps, re-login); voice pipeline and measured latency; reliability (suite, independent verification, pass rates from `docs/pass-rates.json`); cost controls and measured per-session cost; known limits (shared demo data, supported flows, English only, Haiku limits, latency bounds); next steps (German, hands-free, more flows, self-hosted CRM for CI). Include an architecture diagram (SVG/Mermaid rendered) and 2 screenshots of the UI.
- [ ] **Step 2:** `scripts/build-pdf.ts`: render the Markdown to HTML (use `marked`) with a print stylesheet, open it in Playwright Chromium, `page.pdf({ format: 'A4', printBackground: true, margin: 18mm })`. Run `npm run pdf`; open the PDF and check page breaks, diagram and images.
- [ ] **Step 3:** Commit `docs: technical notes and PDF build`.

---

### Task 12: README, recording, CI, public repo

**Files:**
- Create: `README.md`, `.github/workflows/unit.yml`, `.github/workflows/e2e.yml`, `docs/demo.gif` (or `.mp4`)

- [ ] **Step 1:** `unit.yml`: on push/PR — `npm ci`, `npx playwright install --with-deps chromium`, `npm test`, `npm run test:browser`, `npx tsc --noEmit`. `e2e.yml`: `workflow_dispatch` only — same setup plus `npm run test:e2e` with `ANTHROPIC_API_KEY` from repo secrets; uploads traces on failure.
- [ ] **Step 2:** Record a 30–60 s screen capture of flows 1–2 by voice (Playwright `recordVideo` of the UI page, or a screen recorder) → `docs/demo.gif`/`.mp4`.
- [ ] **Step 3:** `README.md`: what it is (2 lines), recording, "live demo link shared with the application" (no token), architecture diagram, how the agent reads/acts (short, link to PDF), run locally (`cp .env.example .env`, `npm ci`, `npx playwright install chromium`, `npm run dev`; or `docker run`), tests and pass rates table, cost controls, known limits.
- [ ] **Step 4 (needs the applicant's OK — publishing):** create the public GitHub repo with `gh repo create <name> --public --source . --push`; add `ANTHROPIC_API_KEY` as a repo secret only if they want the manual E2E workflow runnable in CI.
- [ ] **Step 5:** Run the `e2e` workflow once manually; add the badges for both workflows to the README; commit `docs: README, recording and CI`.

---

### Task 13 (if time allows): Browser-speech fallback

**Files:**
- Create: `web/fallback-speech.ts`; Modify: `web/main.ts`
- Test: `tests/e2e/ui.spec.ts › switches to browser speech when the server reports voice-mode browser`

- [ ] **Step 1:** On `voice-mode: 'browser'`, use `SpeechRecognition`/`webkitSpeechRecognition` for push-to-talk (send result as `{ t: 'text' }`) and `speechSynthesis` for `agent` messages; if unavailable, show "Voice isn't available — type your request" and use `text` mode. Status line names the active mode.
- [ ] **Step 2:** Test: fake server sends `voice-mode: 'browser'` → status line shows "Browser voice"; in a browser without `SpeechRecognition` (stub it to undefined) → "type your request".
- [ ] **Step 3:** Commit `feat(web): browser speech fallback`.

### Task 14 (if time allows): Voice smoke test

- [ ] **Step 1:** Record one WAV (16 kHz mono) per flow's sample phrase into `tests/fixtures/audio/`.
- [ ] **Step 2:** `tests/e2e/stt.spec.ts`: stream each through `DeepgramStt` and assert the transcript contains the key names (`Anna`, `Schmidt`, `Acme`, `In Process`), case-insensitive.
- [ ] **Step 3:** Commit `test: STT smoke test for flow phrases`.
