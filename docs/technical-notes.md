# Voice CRM Agent — technical notes

James Jovani · December 2026 · for the *Software Engineer (Voice AI & Browser Automation)* role at Supercedric

## What it is

A voice agent that operates the public EspoCRM demo. You open a link, hold a button (or the space bar) and say what you want: "Create a lead for Anna Schmidt at Acme", "Find the account National Lumber and open its contacts". A real Chromium on the server reads the CRM page, clicks and types in it, and you watch it happen live while the agent answers out loud. Typing works as well as speaking.

**Demo video (90 s):** [https://drive.google.com/file/d/1RvS6vnO_8bB3ovJBV7jztsIoqVJxNUi4/view](https://drive.google.com/file/d/1RvS6vnO_8bB3ovJBV7jztsIoqVJxNUi4/view?usp=sharing)

It is deliberately small: five tested request types, one shared browser, hard spending caps. The goal was something that works every time in front of a reviewer, with the reliability backed by tests rather than claims.

<figure><img src="img/ui-create.png" alt="The demo page after two requests" style="width:82%"><figcaption>Figure 1. The live page after two typed requests. Left: the server's browser, streamed as JPEG frames. Right: the transcript and the step log (each tool call the agent made). The lead was created with seven tool calls.</figcaption></figure>

## Stack

| Part | Choice | Why |
|---|---|---|
| Language and runtime | TypeScript (strict, ESM), Node 22 | One language for server, browser page and tests |
| Browser automation | Playwright 1.65, headless Chromium | Accessibility snapshots with element refs, reliable input, CDP screencast |
| Model | Claude Haiku 5.5, effort `high`, streaming tool use | Fast and cheap enough for a public demo; `high` was more reliable than `low` (below) |
| Speech to text | Deepgram Nova-3, streaming WebSocket, 16 kHz PCM | Low latency, word timings to tell when the whole utterance is in |
| Text to speech | Deepgram Aura-2, one request per sentence, MP3 | The first sentence plays while the agent keeps working |
| Server | Node `http` + `ws`, no framework | Two endpoints: the page and one WebSocket per visitor |
| Tests | Vitest (unit), Playwright Test (browser and end-to-end) | The same tool drives the product and verifies it |
| Hosting | Fly.io, Frankfurt, one shared-cpu-2x / 2 GB machine that suspends when idle | Close to the EU demo; costs almost nothing while idle |

## Architecture

<figure><img src="img/architecture.svg" alt="Architecture diagram" style="width:92%;border:none"><figcaption>Figure 2. Everything with a key runs on the server. The visitor's browser only sends audio or text and receives frames, transcript, steps and speech.</figcaption></figure>

One request, end to end: the page streams microphone audio over the WebSocket while the button is held; the server forwards it to Deepgram on a connection opened *before* the press, and on release asks Deepgram to finalise. The transcript goes to the agent together with a fresh snapshot of the CRM page. The agent's streamed reply is cut into sentences; each sentence is synthesised and sent back as MP3 in order. Meanwhile Chromium's screencast sends a JPEG frame on every repaint, so the visitor sees each click as it happens.

## How the agent reads the page

The agent reads text, not pixels. Each request carries a snapshot built from Playwright's accessibility snapshot (`ariaSnapshot({ mode: 'ai' })`), which gives every interactive element a ref such as `e138`. I compact it before the model sees it: the top navigation becomes one line, decorative containers are dropped, label/value pairs are merged into one line, icon glyphs are removed, and the page is capped at 10,000 characters with a note on what was cut.

| Page (measured 3 Dec 2026) | Raw aria snapshot | Compact snapshot | Time |
|---|---|---|---|
| `#Lead/create` | 7,205 chars | 1,626 chars | 11 ms |
| `#Account` (list) | 12,944 | 1,779 | 14 ms |
| `#Account/view/<id>` | 8,671 | 1,334 | 9 ms |
| `#Lead` (list) | 21,533 | 3,926 | 17 ms |

A typical page costs the model a few hundred to a thousand tokens. A screenshot tool exists as a fallback for things the text cannot show (layout, colour), but the agent rarely needs it.

The lead form as the model sees it (excerpt):

```
Route: #Lead/create
Heading: Leads › create
Nav: Accounts #Account, Contacts #Contact, Leads #Lead, … (49 links)
Page:
- button "Save" [ref=e117]
- button "Cancel" [ref=e118]
- combobox "Salutation" [ref=e136]
- textbox "First Name" [ref=e138]
- textbox "Last Name" [ref=e140]
- textbox "Account Name" [ref=e144]
- combobox "Status" [ref=e212]
…
```

**Why not screenshots first.** Names are the whole job in a CRM, and text gives them exactly, where an image has to be read again by the model. A ref points at one element, so a click cannot land a few pixels off. Text is also much cheaper and faster per step, which matters when a request takes five to ten steps.

**Making EspoCRM's widgets legible.** Most reliability work was here, each fix found by a failing test against the live demo:

- *Settling.* EspoCRM loads a view's code lazily with `<script>` tags before it fetches the data, so "network idle" fired while the old page was still on screen. Settle now counts XHR, fetch and script requests and waits for a quiet window with no loading spinner.
- *Dates.* The date picker only accepts the user's own format (here `DD.MM.YYYY`) and clears anything else on blur. The agent fills ISO dates; the action reads the format from the user's preferences, converts it and presses End so the picker parses it.
- *Link fields* (a task's Parent, a contact's Account). Suggestions are plain `div` elements, invisible to the accessibility tree, so the snapshot gives them `role=option`, and the agent clicks the exactly matching one.
- *Dropdowns.* Selectize inputs are exposed as comboboxes named after their field, so "set the status to In Process" maps to one `select` call.

## How it decides and acts

The agent is a manual streaming tool loop over seven tools: `snapshot`, `open`, `click`, `fill`, `select`, `press` and `screenshot`. Every tool that acts waits for the page to settle and returns the new snapshot, so the model checks the result of each step (the heading, a "Saved" alert, a validation message) before it claims success. Refs are only valid for the latest snapshot.

**Bounds.** At most 20 tool calls per request and 30 requests per session. `open` accepts only EspoCRM hash routes, and `press` only five keys. Below the tools, each visitor's browser context blocks every request outside the CRM's origin and closes any new tab, so a link that someone saved in the shared CRM cannot take the agent to another site. The conversation is kept for the whole session, so follow-ups such as "add her email" work.

**Rules that came from testing**, in the system prompt:

- Records are shared with every other visitor, so the agent searches before editing or answering, and never assumes a record exists.
- A record matches only if its name is the one the user said, apart from case and spacing. "Acmee" is not "Acme": the agent asks "Did you mean Acme?" instead of opening the wrong record.
- Before creating a record from a *spoken* request, it reads the names back as one question ("A lead for Anna Kessler at Brightwave, is that right?") and uses the user's correction or spelling. Typed requests skip this.
- It asks before deleting, changing many records, or overwriting a value the user did not mention, and refuses anything outside the CRM in one sentence.

**Speaking style.** The visitor watches every step, so the agent says at most one short sentence before it starts and then stays quiet until it is done. If nothing has been said 1.5 s after the visitor stops talking, the server plays a short pre-synthesised acknowledgement ("Sure, one moment.", "Got it, give me a second." and four others, never the same one twice in a row). The prompt asks for the tone of a friendly colleague who varies their wording, so confirmations do not sound like a form letter. Pressing the talk button while the agent works stops it and its speech (barge-in).

**Long sessions.** With preserved thinking, Claude's earlier thinking blocks are only valid if the history is unchanged, so the history is append-only. Once it passes about 120k characters it is compacted once: old page snapshots and screenshots become placeholders and thinking blocks are dropped (which the API allows), and caching restarts from there.

## Voice pipeline and latency

Push-to-talk, deliberately: a CRM agent that acts on a misheard sentence fragment does damage, and holding a button makes the end of a request unambiguous.

Two details made the difference. First, the speech connection is opened before the press (after the greeting and after every utterance). A connection opened at the press took 0.5–3 s; the audio queued meanwhile reached Deepgram in a burst and was transcribed noticeably worse. Second, `Finalize` returns only what Deepgram has processed so far, so the server waits until the final results' word timings cover the audio it sent, re-sending `Finalize` if needed. Without that, the last word ("…at Acme") was sometimes cut off.

Measured with a script that speaks requests in a synthetic Deepgram voice into the real server and agent (three conversations, 4 Dec 2026), from the moment the button is released:

| Turn | Transcript ready | First sound | Answer done | Steps |
|---|---|---|---|---|
| "Create a lead for Anna … at Brightwave." (read-back question) | 0.22–0.25 s | 1.7 s (ack) | 2.4–3.2 s | 0 |
| "Yes." (creates the lead) | 0.2–0.3 s | 1.7 s (ack) | 11.0–12.4 s | 5 |
| "Set her status to In Process." | 0.2–0.24 s | 1.7 s (ack) | 7.4–10.9 s | 3 |
| "What is her status now?" | 0.19–0.26 s | 3.2–3.6 s | 1.4–1.7 s (text) | 0 |

The ack covers the silence while the agent works. The last row shows the weak spot: when the answer is ready in 1.5 s, no ack plays, and synthesising the full sentence takes another ~1.7 s.

Recognition of names is the real risk. In these runs "Anna Kessler" was heard as "Ada Kessler" and "Anna Baumann" as "anabalmin". This led to the read-back rule: in the three later runs every create was confirmed first, and the one mishearing was corrected by spelling the name ("B A U M A N N").

## Reliability and testing

| Layer | What it covers | Result |
|---|---|---|
| Unit (Vitest) | Agent loop with a fake model, voice channel with a fake Deepgram, date conversion, budget, limits, background browser launch, spending caps | 88/88 |
| Browser (Playwright) | Snapshot parsing and actions against saved EspoCRM pages | 14/14 |
| End-to-end, no model | Real server and live demo with a fake agent: access key, budget refusal, limits, page UI, voice UI, every action on real widgets, links to other sites blocked | 29/29 |
| Agent flows, real model | Each request type against the live demo, the outcome **checked independently** by Playwright reading the CRM, not by trusting the agent's reply | below |
| Voice check | Synthetic speech → real server → real agent; checks the lead exists, the status changed, the answer came from the page, the agent asked first | 3 of 4 runs passed every check; the first predates the read-back rule |

Agent flows, typed requests, five runs each (3 Dec 2026), unique test data per run:

| Flow | Haiku 5.5, effort high | Median time | Median cost | Effort low |
|---|---|---|---|---|
| 1. Create a lead | 5/5 | 22 s | $0.0045 | 5/5 |
| 2. Find an account, open its contacts | 5/5 | 17 s | $0.0031 | 4/5 |
| 3. Update a record, then a follow-up | 5/5 | 38 s | $0.0088 | 4/4 |
| 4. Create a task linked to a lead | 5/5 | 33 s | $0.0062 | 4/4 |
| 5. Answer from the page, change nothing | 5/5 | 15 s | $0.0030 | 4/4 |
| Near-miss name asks instead of guessing | 5/5 | 11 s | $0.0029 | 3/4 |
| Refuses a site outside the CRM | 5/5 | 3 s | $0.0018 | 3/3 |
| **Total** | **35/35** | | | **27/29** |

Low effort was slightly faster but failed one find and one near-miss check, so the demo runs at high effort for about the same cost.

## Cost and safety controls

- **Keys stay on the server.** The Anthropic and Deepgram keys are Fly secrets; the page only ever talks to its own server. The link needs an access key, and the WebSocket checks it too.
- **Spending guard.** Every Claude call is priced from the usage the API returns, and speech from the seconds of audio and characters spoken, at list prices; the running total is kept in a file on a volume. Past $1 a day or $5 in total, new sessions are refused, with a link to a recorded demo instead. Idle seconds on a pre-opened speech connection are charged too, in case the provider bills them. The limit is checked again before every model turn, every press and every spoken sentence, so a running request stops as well; one recording is capped at 60 s of audio and speech at 600 characters a request.
- **Limits.** At most 3 sessions at once, 5 per visitor IP per day, a 3-minute idle timeout and a 10-minute hard cap per session.
- **Measured cost.** $0.002–0.009 per typed request; a spoken four-request conversation, speech included, about $0.02. Hosting: the machine suspends when idle and wakes in about 1 s; idle storage costs about $0.30 a month.
- **Cold start.** After a deploy or host restart the server answers within ~6 s and logs in to the CRM in the background (~20 s); a visitor who presses Start during the login waits for it.

## Known limits

- **Shared demo data.** Other visitors change records at any time, and the demo resets its data (it was recreated at 08:00 UTC on 7 Dec). Duplicate names from other visitors are common: the agent asks which record is meant, which is correct but slower.
- **Five tested request types, English only.** Other CRM requests are attempted with a spoken warning; nothing outside the CRM is.
- **Latency.** Creating a record by voice takes 11–12 s after confirmation, an update 7–11 s; the visitor sees every step, but it is not instant. The first spoken word of a fast answer arrives after ~3 s (above).
- **Push-to-talk, desktop layout.** No hands-free mode and no mobile-optimised layout.
- **One machine, one Chromium.** Enough for a handful of reviewers, not for real traffic.

## What I would do next

1. **A self-hosted EspoCRM for the test suite**, reset per run, so the end-to-end results stop depending on shared data and can run in CI on every change.
2. **Streamed speech synthesis** (a TTS WebSocket fed token by token) and an ack whenever the first sentence is not ready in time, to bring a quick answer's first sound under 1.5 s.
3. **Hands-free mode** with voice activity detection, keeping the read-back before any change.
4. **German** (Nova-3 and Aura both support it) and more request types: meetings, opportunities, converting a lead.
5. **An evaluation set** of recorded spoken requests with tricky names, run against every prompt change, so prompt tuning is measured rather than eyeballed.
