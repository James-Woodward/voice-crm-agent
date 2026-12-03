# Voice CRM Agent — Design

Date: 2026-12-03
Status: draft for approval

## 1. Intent and the why

This is a job-application piece for Supercedric (Cedric)'s *Software Engineer (Voice AI & Browser
Automation)* role in Berlin. The application form asks for a link to a working demo that reviewers can
open and test, plus an optional technical-notes PDF. The code goes in a public GitHub repo.

The demo: a reviewer opens a public link, speaks a request ("create a lead for Anna Schmidt at Acme",
"find the account Acme and open its contacts"), and watches an agent read the EspoCRM demo
(https://demo.espocrm.com) and drive a real browser to do it, while the agent talks back to them.

The applicant is a senior QA lead, strong in TypeScript, Python, Playwright and test automation. The
piece should show that: Playwright drives the browser, an LLM plans each step, and the reliability
story is backed by tests, not claims.

**Success:** a reviewer, unprompted and on their own browser, gets two or three requests done by
voice on the first try, hears the agent narrate what it is doing, and comes away thinking "this person
builds things that work".

## 2. Goals, non-goals, anti-goals

**Goals**
- A public HTTPS link that works with nothing installed: open it, allow the microphone, speak.
- A small set of flows (section 6) that succeed every time, verified by an automated suite.
- The agent reads the live page (it does not replay a fixed script), acts, checks the result, and
  says what it did.
- Typed input as an equal alternative to speech (no microphone, noisy room, or speech failure).
- A technical-notes PDF and a public repo with a clear README.

**Non-goals (v1)**
- Broad coverage of EspoCRM. Requests outside the supported flows get an honest "I can't do that
  yet" or a best effort that is clearly labelled.
- Languages other than English (German is a natural next step, noted in the PDF).
- Reviewer accounts, saved history, mobile-optimised layout.
- A general-purpose web-browsing agent: it only ever operates the EspoCRM demo.

**Anti-goals (would be a failure even if it technically works)**
- A demo that is flaky or slow in front of a reviewer: long silences, half-finished actions, a
  frozen view.
- The applicant's API keys exposed to the browser, or the public link draining their account.
- The agent deleting or mass-editing records on the shared demo without the user confirming.
- Looking like a canned video: the agent must visibly read and act on the real page.

## 3. Constraints and known facts

- `demo.espocrm.com` redirects to `demo.eu.espocrm.com/?login=1&l=en_US`; the app is rendered client
  side by JavaScript and starts at a login screen. EspoCRM is a single-page app with hash routes
  (`#Lead`, `#Lead/create`, `#Account/view/<id>`); the builder confirms the exact routes and the
  login method (credentials shown on the login screen or published by EspoCRM) on the live site.
- The demo is **shared by every visitor** and its reset schedule is not published. Records can
  appear, change or vanish at any time. The agent must re-read the page before acting and never
  assume a record exists.
- No published rules on automated use. Keep traffic modest: few concurrent sessions, no crawling.
- Microphone access in browsers requires HTTPS.
- The applicant supplies an Anthropic API key and a Deepgram API key. Both stay on the server.

## 4. Approaches considered

### 4.1 Where the browser runs (decided by the applicant: A)
- **A. Server-side browser, streamed live (chosen).** Headless Chromium under Playwright on the
  server; the web page shows a live view of it next to a mic button and transcript. Nothing to
  install; Playwright is front and centre. Costs: a server that can run Chromium, and API spend from
  public visitors, which needs caps.
- B. Browser extension driving the reviewer's own tab. More native, but reviewers must install an
  unpacked extension and Playwright drops out. Rejected.
- (C. Local-only plus a recorded video. Fails "a link they can open and test". Not considered further.)

### 4.2 Speech and planning services (decided by the applicant: Claude + Deepgram)
- **Claude + Deepgram (chosen).** Claude plans and acts via tool calls; Deepgram provides streaming
  speech-to-text and text-to-speech under one key. Natural voice, low latency, works in every modern
  browser because audio is processed server-side.
- Claude + browser built-in speech. One key and free speech, but reliable only in Chrome/Edge with a
  robotic voice. Kept only as an automatic fallback (section 5.4).
- OpenAI for everything. One vendor; judged weaker for step-by-step browser planning. Rejected.

### 4.3 How the agent works (my call, open to correction)
- **Generic page tools + EspoCRM hints + verification (chosen).** Claude sees a compact snapshot of
  the page and acts with a small set of generic tools (click, fill, select, navigate within the CRM).
  The system prompt carries short EspoCRM knowledge (route patterns, where the list search is, how
  record panels are laid out) so it takes the direct path. Every action is followed by a fresh
  snapshot, so it verifies before it reports success. This genuinely reads and drives the UI, and
  the hints plus verification keep the core flows dependable.
- Scripted Playwright flows with the LLM only picking which script to run. Most reliable, but it
  does not "read the page and decide", which is the point of the role. Rejected.
- Screenshot-only (vision) agent. Closest to how a person sees the page, but slower, costlier, and
  less precise at clicking than element references. Kept as a fallback tool only.

### 4.4 Agent loop hosting (my call)
- **Claude Messages API with our own tool loop (chosen).** The tools act on a Playwright browser
  that lives in our server process, and the loop is interleaved with speaking to the user, so we own
  the loop for latency and control.
- Anthropic Managed Agents. Anthropic would host the loop and a sandbox, but every tool call would
  round-trip back to our server for the browser anyway, adding latency to a voice interaction.
  Rejected for this use; can be revisited.

## 5. Design

### 5.1 Stack
- **TypeScript on Node.js (LTS)** for server, agent and web page — one language throughout.
- **Playwright** (Chromium, headless) for the browser.
- **Anthropic TypeScript SDK**, model **`claude-haiku-5-5`** (chosen by the applicant to keep cost
  minimal) at `low` effort for responsiveness. The model id and effort are environment settings;
  if the test suite shows Haiku failing a flow, switch to `claude-sonnet-5-5` (one setting).
  Prompt caching on the system prompt and tool definitions.
- **Deepgram** streaming speech-to-text and streaming text-to-speech, called from the server.
- A small HTTP + WebSocket server (framework is the builder's choice) serving one static page.
- **One self-contained Docker image** (based on the official Playwright image) holding the page,
  server, agent and Chromium. It runs anywhere with `docker run` plus the two API keys; the hosted
  demo is the same image on **Fly.io, Frankfurt region**, set to sleep when idle and wake on the
  first request (target: page usable within ~10 s of a cold open).
- The Claude and Deepgram APIs are called only while a visitor is talking to the agent; nothing
  calls them in the background.

### 5.2 What the reviewer sees

```
+--------------------------------------------------------------+
|  Voice CRM Agent  ·  drives the live EspoCRM demo     [?]    |
+---------------------------------------+----------------------+
|                                       |  Transcript          |
|   live view of the agent's browser    |  You: create a lead  |
|   (EspoCRM, updating in real time,    |   for Anna Schmidt…  |
|    the element being acted on is      |  Agent: Opening      |
|    briefly highlighted)               |   Leads… Done —      |
|                                       |   lead created.      |
|                                       |  [step log ▸]        |
+---------------------------------------+----------------------+
|  ( ● Hold to talk )   [ or type a request…        ] [Send]   |
|  Try: "Create a lead for Anna Schmidt at Acme" · …           |
+--------------------------------------------------------------+
```

- A start screen explains in two lines what this is and asks for microphone permission; starting a
  session spins up the agent's browser (target: ready within ~10 s, with a visible progress state).
- Example requests are listed and clickable (clicking one sends it as typed input).
- The live view is watch-only: the reviewer talks to the agent, not to the page.
- A collapsible step log shows each tool call (e.g. `fill "Last Name" ← "Schmidt"`) — useful for a
  technical reviewer and for the PDF screenshots.
- Push-to-talk (hold the button or the space bar), with speech end detected automatically after
  release. Hands-free listening is a stretch goal; push-to-talk is more predictable in a demo.
- While the agent speaks, pressing talk again interrupts it (barge-in).

### 5.3 Runtime architecture

```
Browser page  ──WebSocket──►  Node server
  mic audio  ───────────────►  Deepgram STT (streaming) ──► transcript
  text input ───────────────►                              │
                                                           ▼
                                               Agent loop (Claude, tools)
                                                           │
                                     Playwright ◄──────────┤ actions / snapshots
                                     (Chromium context     │
                                      per visitor)         ▼
  speaker  ◄── audio ◄────────  Deepgram TTS ◄── agent's spoken replies
  live view ◄── JPEG frames ◄── Chromium screencast (CDP)
  transcript/step log ◄── events
```

- One Chromium process; **one isolated browser context per visitor session**, logged in to the demo
  when the session starts.
- The live view uses Chromium's screencast over the DevTools protocol, sent to the page as image
  frames over the same WebSocket.
- All third-party keys are used only on the server.

### 5.4 Voice
- Mic audio is captured in the page and streamed to the server, which relays it to Deepgram's
  streaming recognition and returns interim and final transcripts (interim text shown live).
- The agent's spoken replies are synthesised with Deepgram TTS and streamed back to play in the page.
- **Fallback:** if Deepgram fails (key, quota, network), the page switches to the browser's own speech
  recognition/synthesis where available, and typed input always works. The user is told which mode
  is active.

### 5.5 How the agent reads the interface
- **Primary: a compact page snapshot** built from the DOM and accessibility information: the current
  URL/route and page title, visible headings, any alert/notification text, and a numbered list of
  visible interactive elements (role, accessible name/label, current value, state). Each element gets
  a short reference id the tools use to act on it. The builder chooses the exact mechanism (e.g.
  Playwright's accessibility/aria snapshot, or a DOM walk that tags elements), as long as it is
  compact (aim for well under ~4k tokens on typical EspoCRM pages) and references stay valid until
  the next snapshot.
- **Fallback: a screenshot** tool the agent can call when the snapshot is not enough (e.g. it cannot
  find something it expects). Not used by default.

### 5.6 How the agent decides and acts
- A tool-use loop on the Claude Messages API. Tools (names indicative):
  - `snapshot` — read the current page (also returned automatically after every action).
  - `click(ref)`, `fill(ref, text)`, `select(ref, option)`, `press(key)`.
  - `open(route)` — navigate within EspoCRM only (e.g. `#Lead`, `#Account/view/<id>`); any other
    destination is refused.
  - `screenshot` — fallback visual check.
  - `say(text)` — speak a short progress update to the user without ending the turn.
  - `ask_user(question)` — pause and ask for a missing detail or a confirmation.
- The system prompt holds: the role, the supported flows, short EspoCRM hints, and rules: keep
  spoken replies short; say what you are about to do for anything taking more than a moment; verify
  the outcome on the page before claiming success; ask before any delete, mass update or
  overwriting a non-empty field; if a search finds several matches, ask which one.
- Guards: a cap on tool calls per request (about 20), a per-action timeout, and a clear spoken
  failure message when a cap is hit. Actions wait for EspoCRM to settle (no pending requests,
  no loading indicator) before the next snapshot.
- Conversation context persists within a session so follow-ups work ("now add her email").
- Each request's steps are logged (and, in tests, a Playwright trace is kept).

### 5.7 Public-link protection (cost and abuse)
- At most **3 concurrent sessions**; extra visitors see a "busy, try again in a minute" message.
- Session idle timeout 3 min, hard cap 10 min; browser context closed afterwards.
- Per-IP limit on sessions per day; per-session cap on requests.
- An optional access token in the link (`?k=...`), on by default, so only people given the link
  (the reviewers) can start sessions.
- **Spending guard in the app.** The server adds up the actual cost of every Claude call (from the
  usage the API reports, times the model's prices) and every Deepgram call (audio seconds and
  characters spoken). It persists the running totals. When a daily limit (default $1) or a total
  limit (default $5) is reached, it stops starting new sessions and the start screen shows the
  recording and a short note instead. Limits are environment settings.
- **Hard ceilings outside the app** (set by the applicant): Anthropic prepaid credit of about $5 with
  auto-reload off, so calls stop when it runs out, plus a workspace monthly limit; Deepgram used
  on its free credit with no card attached.
- The Fly.io machine sleeps when idle and wakes on request, so hosting is billed only while in use.
  The cold-start path (machine wake + Chromium launch + CRM login) shows a progress state.

## 6. Supported flows (my call, open to correction)

1. **Create a lead** — "Create a lead for Anna Schmidt at Acme" (optional email, phone, title).
   Agent fills the form, saves, confirms the created record.
2. **Find an account and open its contacts** — "Find the account Acme and open its contacts".
   Agent searches, disambiguates if needed, opens the account and its Contacts panel, then reads out
   how many contacts and the first few names.
3. **Update a record** — "Set Anna Schmidt's status to In Process" / "add her email
   anna@acme.example". Agent finds the record (or uses the one in context), edits, saves, confirms.
4. **Create a task linked to a record** — "Create a task to call Anna tomorrow". Agent creates a
   task with a name, due date and the related record.
5. **Answer a question from the page** — "How many open opportunities does Acme have?" Agent
   navigates and reads, without changing anything.

Because the demo is shared, flows that need an existing record (2–5) must handle "not found" by
saying so and offering to create it (where that makes sense), not by failing silently.

## 7. Reliability and testing (the QA story)
- **End-to-end agent suite (Playwright Test):** each flow is driven through the typed-input path
  against the live demo, with unique test data (e.g. a run-id suffix), and the outcome is verified
  independently by Playwright reading the CRM, not by trusting the agent's own words. Run each flow
  several times to report a pass rate, which goes in the README and PDF.
- **Unit tests** for the snapshot builder, tool guards (route allow-list, step cap) and session limits.
- **Voice path smoke test:** a recorded audio clip per flow is fed through the STT path to check
  recognition of names/companies.
- **On-demand CI run** (GitHub Actions, manual trigger) of the end-to-end suite against the live
  demo, run before submitting and after changes; status badge in the README. Unit tests run on
  every push (they cost nothing). No scheduled runs, to keep API spend near zero.

## 8. Deliverables
1. **Live demo** on Fly.io (Frankfurt), HTTPS, link with access token.
2. **Public GitHub repo**: code, README (what it is, try-it link, architecture diagram, how to run
   locally with your own keys, test results), `.env.example`, Dockerfile, Fly config, CI workflow.
   No secrets in the repo.
3. **Technical-notes PDF** (about 3–5 pages): stack; how the agent reads the interface (snapshot
   first, screenshot fallback, and why not screenshots-first); how it decides and acts (loop,
   tools, verification, confirmations); voice pipeline and latency; reliability approach and
   measured pass rates; known limits (shared demo data, supported flows only, English only, latency
   bounds, cost controls); what I'd do next. Written in Markdown in the repo and rendered to PDF
   (rendering method is the builder's choice; Playwright's PDF output is a natural fit).
4. A short screen recording/GIF in the README, as a fallback if the live demo is down when someone
   looks.

## 9. Latency targets
- Spoken acknowledgement within about 2 s of the user finishing speaking.
- Simple flows (1, 2) complete in under about 30 s end to end.
- No silence longer than about 5 s while working: the agent says what it is doing.

## 10. Calls made after review (my calls, open to correction)
- **Target instance.** The live demo and the end-to-end CI run both target the public EspoCRM demo,
  as the brief asks. The CRM base URL is a setting, so the agent and tests can point at a
  self-hosted EspoCRM if the public demo becomes unusable. No self-hosted instance is built in v1.
- **First spoken response.** Claude's reply is streamed, and its first sentence goes to speech as
  soon as it arrives. If nothing has arrived within ~1.5 s of the user finishing, the server plays a
  short acknowledgement ("Okay, on it") so there is never dead air. The rest is the model's own words.
- **Requests outside the supported flows.** The agent attempts anything that stays inside EspoCRM
  and isn't destructive, and says up front that it's trying something outside its tested flows.
  It declines anything outside the CRM and any delete/mass change without confirmation. The test
  suite covers only the supported flows.
- **Confirmation.** An explicit instruction counts as confirmation ("set status to In Process"
  needs no extra question). The agent asks first only for deletes, mass changes, and overwriting a
  non-empty field the user did not name.
- **Access token.** The token is not in the public README. The README shows the recording and says
  the live link is shared on request or with the application. The tokened link goes only into the
  application form.
- **Deadline:** submit within a week of 2026-12-03 (by 2026-12-10). Everything through "README and
  recording" in the order below is the minimum to submit; the rest is done if time allows.
- **Spend (decided by the applicant): as little as possible.** Haiku 5.5 as the model, the
  spending guard and hard ceilings in 5.7, end-to-end runs on demand only, Fly machine sleeping when
  idle. Expected cost: a one-time ~$5 of Anthropic credit, $0 Deepgram (free credit), roughly
  $1–3 a month of Fly hosting. Per-session costs are measured during the build and reported in the
  README/PDF.
- **Build order when time is short** (first to last; cut from the bottom): flows 1–2 by typed
  input → live view → voice (Deepgram) → flows 3–5 → end-to-end suite with pass rates → deploy →
  PDF → README and recording → on-demand CI → browser-speech fallback → voice smoke test →
  screenshot fallback tool.

## 11. Left to the builder
- Web framework, folder layout, audio encoding details, frame rate/quality of the live view.
- The snapshot mechanism and format (within 5.5's limits) and exact tool schemas.
- Exact EspoCRM selectors, routes, login procedure and settle detection, found on the live site.
- Wording of the system prompt and the EspoCRM hints, tuned against the test suite.
- PDF rendering method and styling.
