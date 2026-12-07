# Voice CRM Agent

[![unit tests](https://github.com/James-Woodward/voice-crm-agent/actions/workflows/unit.yml/badge.svg)](https://github.com/James-Woodward/voice-crm-agent/actions/workflows/unit.yml)

A voice agent that operates the public [EspoCRM demo](https://demo.eu.espocrm.com/). You hold a button (or the space bar) and say what you want, for example "Create a lead for Anna Schmidt at Acme". A real Chromium on the server reads the CRM page, clicks and types in it, and answers out loud. You watch every step live. Typing works as well as speaking.

**▶ [Watch the 90-second demo](https://drive.google.com/file/d/1RvS6vnO_8bB3ovJBV7jztsIoqVJxNUi4/view?usp=sharing)**: a spoken conversation with the agent, start to finish.

[![The demo page after two typed requests (click to watch the demo video)](docs/img/ui-create.png)](https://drive.google.com/file/d/1RvS6vnO_8bB3ovJBV7jztsIoqVJxNUi4/view?usp=sharing)

*Left: the server's browser, streamed live. Right: the transcript and the step log, which lists every tool call the agent made.*

**Live demo:** the hosted version runs on Fly.io in Frankfurt. Its link includes an access key, to keep spending bounded, so it is shared on request rather than published here.

**Technical notes:** [docs/technical-notes.pdf](docs/technical-notes.pdf) ([Markdown source](docs/technical-notes.md)) cover:
- the design;
- how the agent reads the page;
- the voice pipeline and its measured latency;
- the test results;
- the known limits.

## What it can do

The agent is tested on five kinds of request (35/35 passes against the live demo, with the outcome checked independently in the CRM):

| Request | Example |
|---|---|
| Create a record | "Create a lead for Anna Schmidt at Acme" |
| Find a record and open a related list | "Find the account National Lumber and open its contacts" |
| Update a record, including follow-ups | "Set her status to In Process" |
| Create a linked task | "Create a task to call Anna Schmidt tomorrow" |
| Answer from the page without changing anything | "How many contacts does National Lumber have?" |

It also:
- asks "Did you mean National Lumber?" when you say a near-miss name, instead of opening the wrong record;
- reads names back before it creates anything from a spoken request;
- asks before deleting anything;
- refuses requests outside the CRM.

## How it works

![Architecture](docs/img/architecture.svg)

- **Reading the page.** Each request gives the model a compact text snapshot built from Playwright's accessibility snapshot. Every interactive element in it has a ref such as `e138`, and the model acts through seven tools: `snapshot`, `open`, `click`, `fill`, `select`, `press` and `screenshot`. Each action waits for EspoCRM to settle and returns the new snapshot, so the model checks every step before it reports success.
- **Model.** Claude Haiku 5.5 (`claude-haiku-5-5`) at effort `high`, in a streaming tool loop with prompt caching.
- **Voice.** Push-to-talk, with audio streamed to Deepgram Nova-3 over a connection opened before you press. Replies are spoken with Deepgram Aura-2, one sentence at a time, so the first sentence plays while the agent keeps working. If the agent hasn't spoken 1.5 s after you let go, a short acknowledgement covers the wait ("Sure, one moment.", "Got it, give me a second." and a few others, never the same one twice in a row). Pressing talk again interrupts the agent.
- **Keys stay on the server.** The visitor's browser only sends audio or text and receives frames, transcript, steps and speech.

**Stack:**
- TypeScript (strict, ESM) on Node 22;
- Playwright 1.65 with headless Chromium;
- `@anthropic-ai/sdk`;
- Node `http` + `ws`, no framework;
- Vitest and Playwright Test.

## Run it locally

You need:
- Node 22 or later;
- an [Anthropic API key](https://console.anthropic.com/);
- optionally, a [Deepgram](https://deepgram.com/) key for voice. Without one, the page works with typed requests only.

```bash
npm install
npx playwright install chromium
cp .env.example .env        # then fill in ANTHROPIC_API_KEY (and DEEPGRAM_API_KEY for voice)
npm run dev
```

Open http://localhost:8080 and click **Start**. If `ACCESS_TOKEN` is set in `.env`, open `http://localhost:8080/?k=<token>` instead. The server logs in to the CRM in the background, which takes about 20 seconds after startup.

To try the page without an API key or any spend, run it with a stand-in agent that opens Leads and replies "Fake reply.". The key only has to be non-empty here:

```bash
AGENT_FAKE=1 ANTHROPIC_API_KEY=unused npm run dev
```

To run typed requests from the command line, without the page:

```bash
npm run agent -- "create a lead for Anna Schmidt at Acme" "set her status to In Process"
```

Set `HEADED=1` to watch the browser.

### Settings

All settings are environment variables. [`.env.example`](.env.example) lists them with their defaults and comments; the main ones are:

| Variable | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | (required) | Claude API key |
| `DEEPGRAM_API_KEY` | empty | Speech in and out; empty means typed-only |
| `ACCESS_TOKEN` | empty | When set, the page and WebSocket require `?k=<token>` |
| `CRM_BASE_URL` | `https://demo.eu.espocrm.com/` | The EspoCRM instance to operate |
| `AGENT_MODEL` / `AGENT_EFFORT` | `claude-haiku-5-5` / `high` | Model and effort level |
| `BUDGET_DAILY_USD` / `BUDGET_TOTAL_USD` | `1` / `5` | New sessions are refused once either is reached |
| `MAX_SESSIONS` / `PER_IP_DAILY` | `3` / `5` | Concurrent sessions; sessions per IP per UTC day |
| `IDLE_TIMEOUT_MS` / `HARD_CAP_MS` | 3 min / 10 min | When a session ends |
| `RECORDING_URL` | empty | Link shown once the budget is spent |

## Tests

| Command | What it runs | Needs |
|---|---|---|
| `npm test` | Unit tests (Vitest): the agent loop with a fake model, the voice channel with a fake Deepgram, dates, budget, limits, background browser launch | Nothing |
| `npm run test:browser` | Snapshot and actions against saved EspoCRM pages | Chromium |
| `npm run test:e2e` | Real server against the live demo: access key, limits, budget, page and voice UI, every action on real widgets, and the five agent flows with the real model | Network; `ANTHROPIC_API_KEY` for the agent flows (a few cents a run) |
| `npm run typecheck` | `tsc --noEmit` | Nothing |

CI runs the unit and browser tests on every push ([unit.yml](.github/workflows/unit.yml)). The live suite costs money, so it runs only on demand ([e2e.yml](.github/workflows/e2e.yml)).

Measurement scripts behind the numbers in the notes:
- `scripts/pass-rate.ts`: agent flow pass rates;
- `scripts/voice-check.ts`: spoken end-to-end check with timings;
- `scripts/measure-snapshots.ts`: snapshot sizes.

Each one says how to run it at the top of the file.

## Deploy to Fly.io

The included [`Dockerfile`](Dockerfile) and [`fly.toml`](fly.toml) set up:
- one `shared-cpu-2x` / 2 GB machine in Frankfurt;
- suspend when idle, so it wakes in about 1 s;
- a 1 GB volume, where the spending guard keeps its totals.

```bash
fly launch --no-deploy                 # pick an app name; keep the existing fly.toml
fly volumes create voice_crm_data --region fra --size 1
fly secrets set ANTHROPIC_API_KEY=... DEEPGRAM_API_KEY=... ACCESS_TOKEN=...
fly deploy --ha=false
```

Then open `https://<app>.fly.dev/?k=<ACCESS_TOKEN>`. `fly logs` shows each session and the running spend.

## Cost and safety

These caps are enforced in code, not left to a dashboard alert:
- **Spending guard.** Every Claude call is priced from the usage the API returns, and speech from audio seconds and characters. The total is persisted, and new sessions are refused past $1 a day or $5 overall. The limit is also checked before every model turn, every press of the talk button and every spoken sentence, so a request already running stops too.
- **Sessions.** At most 3 at once and 5 per IP per day. A session ends after 3 minutes idle or 10 minutes in total, and allows at most 30 requests, each with at most 20 tool calls.
- **Navigation.** The server's browser blocks every request outside the CRM's origin and closes any new tab, so a link saved in the shared CRM cannot take it elsewhere. The `open` tool only accepts EspoCRM routes, and the agent refuses requests outside the CRM.
- **Speech.** One recording is capped at 60 seconds of audio, and spoken replies at 600 characters a request; the rest of a long reply is shown as text.

Measured cost:
- a typed request: $0.002 to $0.009;
- a spoken four-request conversation, speech included: about $0.02.

## Known limits

- **Shared data.** The EspoCRM demo is shared with everyone and resets periodically. Other visitors' records appear, and duplicate names make the agent ask which one you mean.
- **Scope.** English only, with five tested request types, push-to-talk and a desktop layout.
- **Scale.** One machine with one Chromium: enough for a handful of reviewers, not for real traffic.

The [technical notes](docs/technical-notes.md#what-i-would-do-next) list what I would do next.

## Repository layout

```
src/agent/    the tool loop, system prompt, tools and cost accounting
src/crm/      Playwright: login, snapshot, actions, settle detection
src/voice/    Deepgram speech-to-text and text-to-speech, sentence splitting, the voice channel
src/server/   HTTP + WebSocket server, sessions, limits, budget, screencast
web/          the page (TypeScript bundled with esbuild) and the mic capture worklet
tests/        unit, browser (offline fixtures) and e2e (live demo)
scripts/      dev and measurement scripts, the PDF build
docs/         technical notes, design spec, implementation plan, measurement data
```
