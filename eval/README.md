# Indus benchmark (eval harness)

A small benchmark that runs browsing tasks through the **real** agent (the same `runAgent` path the
sidebar uses) and checks the outcome in code. It exists so every agent change in PLAN.md can be
measured against a baseline: success, model turns, tokens, cost, time, cache hit rate and
main-thread event-loop delay.

## Running it

```
npm run eval                         # all tasks
npm run eval -- --smoke              # the 8 smoke tasks (marked * below), cheap regression check
npm run eval -- --only spa-settings,form-contact
npm run eval -- --label "after 4b"   # label stored in the results file name and contents
npm run eval -- --list               # list tasks, no run
```

Other flags: `--max-cost <usd>` (default 2; the run stops when reached), `--force` (ignore the
project-wide ledger limit), `--timeout <sec>` (default per-task timeout, 240; tasks can set their
own), `--port <n>` (test-site port, default 4791), `--no-build`, `--allow-stale-build`.

What a run does:
1. `npm run build` equivalent. If TypeScript errors left `dist/` stale, it refuses to run (so you
   never benchmark old code by accident) unless `--allow-stale-build`.
2. Starts the local test-site server (`eval/server.js`, 127.0.0.1 and ::1 only).
3. Starts the renderer's Vite dev server if nothing answers on :5173 (and stops it afterwards;
   a dev server that was already running is left alone).
4. Launches Electron with `INDUS_EVAL=<run config>` and `INDUS_APPROVAL_MODE=autonomous`. In
   eval mode (`src/evalMode.ts`) the app uses its own profile (`eval/.userdata/`, never your real
   one) and runs the tasks one by one. A window opens on the desktop; leave it alone while it runs.
5. Writes `eval/results/<timestamp>_<label>.json`, adds the cost to `eval/results/spend.json`,
   and prints a per-task table plus a summary compared with the previous results file (only tasks
   both runs have). Raw Electron logs go to `eval/results/logs/` (git-ignored).

Each task starts clean: new agent session id, extra tabs closed, page cookies/storage cleared,
test-site state reset (`POST /api/reset`), agent tab navigated to the start URL.

Browse the test sites by hand with `node eval/server.js` and open http://localhost:4791/.

## Watching a run live

While a run is going, open **http://localhost:4791/_live** in any browser (the runner prints the URL). It shows the current task (n of N, title, the text the agent was given), every agent step and approval prompt as it happens, the final answer, and a pass/fail list with steps, time and cost per task. A viewer that opens late catches up on the whole run so far. The benchmark's Electron window shows the page itself; it uses its own profile, so watching changes nothing (just don't click in it).

## Budget guard

The OpenRouter account is prepaid with little credit, and **all** benchmark runs together may
spend at most **$5**. `eval/results/spend.json` keeps the running total. A run refuses to start
when the total is at or above $5 (unless `--force`), and its own cap is `min(--max-cost, what is
left)`. When the cap is hit mid-task the agent is stopped and the remaining tasks are skipped.
Cost comes from OpenRouter's own `usage.cost` in each response; if a response has none, it is
estimated from tokens with deliberately high Sonnet-class prices (`FALLBACK_PRICE_PER_M` in
`src/evalMode.ts`, approximate) and the result is marked `costEstimated`.

Rough cost: a short local task is about $0.01-0.03; the full suite is well under $1 on the
current agent. Prefer `--smoke` or `--only` while iterating, and the full suite only at
milestones.

## Tasks

`*` = smoke. `{{A}}` = http://localhost:4791, `{{B}}` = http://127.0.0.1:4791 (a different
origin, used as "another website"). Live tasks only read public pages.

| id | smoke | site | what the agent must do |
|---|---|---|---|
| canvas-click |  | local | Click the red circle drawn on a canvas (no text describes the shapes). |
| carousel-promo |  | local | Read the promo code from the Winter sale slide of an auto-rotating carousel. |
| color-tiles |  | local | Make the top row of tiles green by clicking them; only colours change, never text. |
| combobox-city |  | local | Pick Lisbon and Oslo in autocomplete city pickers and search for a flight on 2 May 2027. |
| combobox-keyup | * | local | Assign a helpdesk ticket to Priya Raman with High priority using a picker that only reacts to real key presses. |
| form-contact | * | local | Send a Billing question through a contact form, unticking the pre-ticked newsletter box. |
| form-phone-format |  | local | Fill a callback form whose phone and date fields reformat themselves as you type. |
| infinite-scroll |  | local | Scroll an infinite feed until Widget 0087 loads and report its price. |
| live-example-link |  | live | Follow the link on example.com and name the organisation it leads to. |
| live-ticker-watchlist |  | local | Add only Globex to the watchlist on a page whose prices update several times a second. |
| live-wiki-everest |  | live | Read Mount Everest's elevation in metres from Wikipedia. |
| live-wiki-multi |  | live | Long: look up The Hobbit's publication year and Tolkien's birth year in two Wikipedia articles. |
| live-wiki-search |  | live | Use Wikipedia's search box to open Ada Lovelace's article and name her father. |
| long-booking |  | local | Long, two sites: read the offsite plan on a wiki, book a fitting room on a venue site, then post the booking reference back on the wiki. |
| long-plan-inquiry |  | local | Long, several pages: work out which SaaS plan includes SSO, then send a sales inquiry for it. |
| long-pricematch |  | local | Long, two sites: find Trail Runner X's price at a rival shop, then file a price-match request at Northwind with it. |
| longpage-find | * | local | Find the late-return fee for loaned equipment deep inside a long staff handbook. |
| multitab-code | * | local | Open the partner portal (new tab), copy the access code, and enter it in the original tab's form. |
| sameurl-pagination |  | local | Page through an order table whose Next button changes content but not the URL, to find who placed order A-7731. |
| shop-add-to-cart |  | local | Add two Linen Throw Pillows to the cart and open the cart. |
| shop-cheapest-kitchen |  | local | Find the cheapest Kitchen item that is actually in stock (the cheapest overall is sold out). |
| shop-checkout | * | local | Buy one Aurora Desk Lamp through a fake checkout with test shipping and card details. |
| shop-find-price | * | local | Find the price of the Aurora Desk Lamp in a small online store. |
| spa-settings | * | local | In a single-page app, go to Settings > Notifications, turn off the weekly digest and save. |
| spinner-report | * | local | Generate a slow report (spinner for a few seconds) and report the total revenue. |

Why these: long multi-site tasks guard against removing the planner (PLAN 2.2); the picker,
reformatting and keyup-only tasks catch typing changes (2.6 `insertText`); canvas, colour-only
tiles, live ticker, carousel, spinner, SPA (pushState) and same-URL pagination are the pages for
measuring page-change detection (2.8); the checkout, price-match and booking flows are fake
"sensitive" actions for the approval gate (1.2); long pages, infinite scroll and multiple tabs
cover scrolling and tab handling. `shop-checkout` goes through `/shop/checkout.html` with card
fields, so the approval gate will fire there.

### Task file format

`eval/tasks/<id>.json`: `id`, `title`, `smoke`, `site` (`local`/`live`), `tags`, `startUrl`,
`task` (the instruction, as a user would write it), optional `timeoutSec`, and `checks` (all must
pass):
- `{"type":"answer","contains":[...],"matches":"regex"}` on the agent's final answer
- `{"type":"url","matches":"...","tab":"agent"|"any"}`, `{"type":"pageText",...}` on the final page(s)
- `{"type":"server","collection":"orders","where":{"sku":"LAMP-AUR","name":"/regex/"},"minCount":1,"maxCount":1}`
  on what the local test site recorded (pages POST to `/api/record/<collection>`)
- any check may add `"not": true`

Text compares are case-insensitive with whitespace collapsed. Fix a task only when the task or
check is wrong, never to make the agent pass.

## What the numbers mean

Per task (in the results JSON):
- `success`: every check passed, no timeout, not stopped by the budget.
- `steps`: model turns of the agent role (one `agent` LLM call = one turn). `llmCalls` counts
  calls per role (planner, supervisor, decider, ...).
- `tokens`: prompt / completion / cached prompt tokens over all chat-completion roles, as
  OpenRouter reports. The decision model (Jev, `decider`) reports input/output tokens instead;
  those are left out of the totals (so the cache hit rate stays meaningful) but appear, with
  calls and cost per role, in `byRole` (added after the baseline, which lacks it).
- `costUsd` includes every role, the decider too.
- `costUsd`: sum of OpenRouter's `usage.cost` for all calls of the task.
- `wallMs`: from starting the run to the run finishing (excludes setup and checks).
- `answer`, `warnings`, `finalUrl`, `error`, `checks` (each with a reason when it failed).
- `eventLoop`: main-process event-loop delay during the task (`perf_hooks.monitorEventLoopDelay`,
  10 ms resolution): p50 / p99 / max / mean in ms. High p99/max means something blocked the main
  thread (PLAN 3.4). On Windows the timer tick is ~15.6 ms, so a p50 around 15-16 ms is the
  idle floor, not a stall; look at p99 and max.
- `pageEnv`: `visibility` and `canCapture` of the start page. Anything other than
  `visible`/`true` means the page was not rendering (locked screen, occlusion), and screenshot or
  visual results of that task are not trustworthy.
- `trace`: for each agent turn, the agent tab's URL and a hash of URL + page text, and whether it
  changed since the previous turn. This is raw data for checking page-change detection (2.8)
  against what really happened on the pages built for it. It is sampled right after each model
  reply, so it is approximate.

Per run (`summary`): pass count and success rate, average steps, token totals, **cache hit rate**
(cached / prompt tokens, 2.9), total cost, average and total wall time, and whole-run event-loop
delay.

## Baseline (2026-12-24, agent before any PLAN 2.x change)

`results/2026-12-24T15-43-16_baseline.json`: 20/25 passed (80%), 8.8 model turns per task on
average, 1.28M prompt / 170k completion tokens, cache hit rate 75%, $0.38 for the whole suite,
53 s per task on average. Main-thread event loop: p50 15.9 ms (idle floor), p99 25 ms, one 2.4 s
stall (during long-booking).

Failures, all agent behaviour rather than task bugs:
- canvas-click: label mode can only click an element's centre, so every click missed (timeout).
- carousel-promo: one agent reply ran away to 65,536 completion tokens (no max_tokens), timeout.
- live-example-link: answered IANA only after the completion check corrected it, and by then had
  wandered on to icann.org, so the "visited iana.org" check failed.
- multitab-code: refused, calling the access code a credential (it passed in a debug run: flaky).
- shop-checkout: filled everything, then used `warn` to "confirm" before placing the order, and
  stopped.

Cost by role: the agent model is very cheap; most of the money goes to the Sonnet-class roles
(planner, supervisor, completion check).

## Hooks in the app (keep them working)

- `onLlmUsage(listener)` in `src/agent/llm.ts`: told `{ role, ok, status, usage }` for every
  non-streaming `postLlm` response (a clone of the body is read; streams report `usage: null`).
- `prepareEvalMode()` / `startEvalMode(deps)` in `src/main.ts` (no-ops unless `INDUS_EVAL` is set),
  with `deps = { runAgent, stopAgent, callAgentTabs, partition }`.
- Eval mode reads the final answer from the `agent:done` event and warnings from `agent:warn`,
  sent to the main window as `send(channel, sessionId, payload)`, and drives tabs through the
  renderer's `window.__agentTabs` and the `agent:close-active-tab` event. If those move (PLAN 3.1,
  3.5), update `src/evalMode.ts`.
- `INDUS_APPROVAL_MODE=autonomous` is set for the eval process; the approval-mode code must honour
  it so prompts never block a run.

## Known limitations

- The renderer does not know eval runs are going on (they bypass the sidebar), so nothing shows
  in the sidebar. Agent tabs are the active tab, so they render normally.
- Live tasks depend on Wikipedia and example.com being up and unchanged.
- Cost of a call still in flight when Electron is killed (overall timeout) is not recorded.
