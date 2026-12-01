# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 怎麼跟這個專案的擁有者溝通

**一則訊息一個目的。** 開頭就講清楚這是什麼：報告做完的事、提議下一步、還是回答問題。
不要把三種混在同一則裡——讀的人得自己拆解「所以你要我做什麼」，等於把整理工作丟回去。

- 先講結論或要求，不要鋪陳。
- 問是非題就先答是或否，要補充再一兩句。
- 不要主動附上沒被問到的背景、選項比較、風險清單。要的時候會問。
- 表格與分點是為了好略讀，不是為了多塞內容。
- **技術細節寫進 commit message 與這份文件，不要灌進對話。** 為什麼這樣改、踩過什麼坑、
  哪些路徑試過不行——那些是給未來的人看的，寫在這裡才留得住，講在對話裡只是噪音。

## Project Overview

Iris is a personal asset management LINE bot built on Google Apps Script (GAS). The architecture is:

**LINE / Telegram Bot API → GAS Web App (doPost) → ChatBot (ReAct loop) → AIServiceFactory → Gemini or NVIDIA NIM API**

Outbound messages go the other way through `MessagingServiceFactory`, which dispatches to `Line.gs` or `Telegram.gs`.

There is a second, read-only face on the same script: a web dashboard served by `doGet()`.
See [Web Dashboard](#web-dashboard).

**Everything lives in one spreadsheet, named by one value.** The Script Property `SHEET_ID` is the
single source — asset tabs (交易/持倉/帳戶/…) *and* system tabs (chat,
consolelog). `AssetSchema.SHEET_ID` is a getter that returns `Config.SHEET_ID`, not a second constant, so
repointing the property moves the whole bot. `AssetSchema.open()` throws a named error if the
property is unset rather than letting `openById(null)` produce GAS's unreadable message.

The old 股票 sheet is frozen; nothing reads or writes it except `AssetMigrate.gs`, which is now
only a test fixture (see [Legacy sheet](#legacy-sheet)). Its id stays hardcoded as
`AssetSchema.LEGACY_SHEET_ID` — it will never change, and it doesn't deserve a property.

Two ways in, both landing on the same property:

- **Asset layer** — `AssetSchema.open()` / `Snapshot._open()`. Guarded, and the one to use for new code.
- **System layer** — `GoogleSheet` and `dailyCleanUp` call `SpreadsheetApp.openById(Config.SHEET_ID)` directly. No
  guard, but each already wraps its own try/catch and degrades to an empty result.

⚠️ Never write a spreadsheet id as a literal. That is precisely how the asset layer and the memory
layer ended up with two independent ideas of which sheet they were on — silently, because both
values happened to be correct at the time.

## Development Workflow

This project uses **clasp** to sync local `.gs` files to GAS.

```bash
# Push code to GAS (without deploying)
clasp push

# Push and update the versioned deployment (keeps the LINE webhook URL fixed)
clasp push && clasp deploy -i AKfycbxN-6Yx2GEiLvyBIeZ9z0CyZPbUuBXMyoD6xtN3j_XOc38_S2OBrOonVPaxXM4NVRcI

# View GAS logs
clasp logs

# Open GAS editor in browser
clasp open
```

The **pre-push git hook** (`.githooks/pre-push`, versioned) runs `node test_asset.cjs` whenever you
push to `main`, and only if it passes runs `clasp push` + `clasp deploy`. A failing test aborts the
push **and** the deploy. Manual clasp commands are only needed outside of git pushes.

- **Enable it once per clone:** `git config core.hooksPath .githooks`. It used to live in
  `.git/hooks/`, which is not versioned — a fresh clone deployed with no hook at all.
- **No `legacy_fixture.data`, no deploy.** The fixture is real data and never in git; without it
  the suite can't run, and the hook refuses rather than skipping the tests.
- ⚠️ Both the tests and `clasp push` read the **working tree**, not the commit being pushed. They
  agree with each other, so what was tested is what gets deployed — but with uncommitted changes,
  what lands on GitHub is not what runs in GAS. Commit clean before pushing.
- There is no hosted CI. `git push --no-verify` skips the whole thing, deploy included.

### Manual entry points live in `DevTools.gs`

The GAS editor's function dropdown is flat — it does not show which file a function came from.
So **every function whose only purpose is to be run by hand from that dropdown goes in
`DevTools.gs`**: setup, migration, reconciliation, dry runs, diagnostics. They stay thin and
call the modules (`AssetSchema.build()`, `Position.rebuild()`, …); the logic stays where it
belongs.

⚠️ **Two kinds of top-level function must NOT move there**, because they are bound by name and
renaming or relocating them fails silently:

- Trigger handlers — every `fn` in `Cron.SCHEDULE` and every name in `Cron.ONESHOT` (the
  report retries). Read the list there; don't copy it here.
- Web / `google.script.run` entry points — `doPost`, `doGet`, `dashboardData`, `miniAppData`,
  `miniAppAsk`

## Architecture

### Request Flow
1. `Main.gs` — `doPost()` receives the LINE **or** Telegram webhook, normalizes it into a single LINE-shaped event object, deduplicates via `CacheService` (6h TTL), silently drops non-master events, calls `ChatBot.reply()`
2. `ChatBot.gs` — ReAct loop (max `Config.TOOL_MAX_ITERATIONS` = 5 turns; the cap is not the time guard — each turn checks `Utils.execElapsedMs()` and stops opening new ones past 200s). Injects the `Facts` block into the system context. Caches **successful** tool results within a turn (a failure is not cached — an over-eager cache would pin one flaky TWSE call as this turn's verdict, when the model's retry might well have worked), strips Markdown before returning, and blocks a 「已記錄」 claim that the ledger does not corroborate.
3. `AIServiceFactory.gs` — Routes to `GeminiService` or `NvidiaService` based on `Config.AI_PROVIDER`. NVIDIA path goes through `AIAdapter` (Gemini ↔ OpenAI format conversion) so the rest of the codebase always speaks Gemini format.
4. `Tools.gs` — Defines and executes **16** tools via a `definitions` array plus a `switch` in `execute()`; **both must be edited together**. `execute()` returns an envelope, `{ok, status, text}` — `status` is `ok` / `invalid_args` / `error`, and `ChatBot` sends it to the model alongside the text so a failure cannot be read as data (see [工具回傳要分得出成功與失敗](#工具回傳要分得出成功與失敗)). Grouped by which layer they touch:
   - **Computed-layer reads** (`getHoldings`, `getDashboard`, `getHistory`, `getDividendHistory`, `getPrice`) — formatters over `Snapshot`, answering "what do I have now".
   - **Input-layer reads** (`listTrades`, `listAccounts`) — the 交易/帳戶 tabs themselves, answering "how did this get recorded, which row do I change". They live in `AssetTools.gs`, not `Snapshot`, because each one is the precondition for a write: `listTrades` hands out the row number `voidTrade` needs, `listAccounts` is the only surface exposing **原幣** balances (`Snapshot._cash` gives TWD-converted only).
   - **Ledger writes** (`recordTrade`, `recordDividend`, `setCashBalance`, `voidTrade`) — all four land in the 交易 tab via `AssetTools.gs`; a dividend, a balance correction, a stock split and a void are each just one row with a different 動作 or 狀態.
   - **Master writes** (`addAccount`, `updateAccount`) — the only code that writes 帳戶. Instruments have no master any more — see [標的退役](#標的退役名稱只是顯示).
   - **Receivables** (`recordReceivable`, `getReceivables`) — `Receivable.gs`; a 借出／收回 writes 應收款 **and** 交易 together. See [應收款](#應收款借出去的錢算總資產).
   - **External** (`searchWeb`).
5. `GoogleSheet.gs` — System tabs (chat / log) plus the formatting layer for asset queries, which read through `Snapshot`. Single spreadsheet instance cached per execution.

### AI Provider Switching
Switch provider with the Script Property `AI_PROVIDER` (`GEMINI` / `NVIDIA`). ⚠️ **Unset means NVIDIA**, not Gemini — that is what was live on 2026-10-08 when the setting moved out of the old `env` tab, and defaulting to anything else would silently swap the model before the property was filled in (`T45`). Takes effect on the next execution, no redeploy. Model tiers (`LITE`/`FAST`/`SMART`) are defined in `Config.gs` for both providers. Current NVIDIA model: `mistralai/mistral-large-4-1t-a52b` for all tiers (a thinking model, pinned to `reasoning_effort: low`), fallback `nvidia/nemotron-3.5-super-vl-120b-a12b`. They replaced `google/gemma-4-31b-it` and `openai/gpt-oss-20b` on 2026-11-28 — see [兩層一起下架](#兩層一起下架推理歸零不等於能用). Gemma had replaced `moonshotai/kimi-k3` on 2026-10-08 — see [模型不叫工具也是一種下架](#模型不叫工具也是一種下架). Before that, `deepseek-ai/deepseek-v4-flash-0731` **disappeared from `/v1/models` on 2026-09-24 — delisted, not overloaded** — see [下架的症狀是「講話變笨」](#下架的症狀是講話變笨).

**Nothing reads `enableThinking` right now.** Primary and fallback both get top-level `reasoning_effort: low` regardless of tier (see below). The tiers keep the flag for the next primary that has a switch:

| Tier | Used by | `enableThinking` |
|---|---|---|
| `FAST` | `ChatBot` ReAct loop — user is waiting | `false` |
| `SMART` | daily/weekly/monthly reports — scheduled background | `true` |
| `LITE` | (no caller yet) | `false` |

Gemma requests omit `tool_choice` (an older exception that is exactly how it passed the tests); the branch stays for whoever brings a gemma back. ⚠️ **The fallback inherits the tier's `maxOutputTokens`** (`AIServiceFactory` only swaps the model); `SMART`'s 8192 is headroom for the fallback's reasoning.

⚠️ **The fallback used to run `SMART` at `reasoning_effort: high`, and that made it useless for reports.** On 2026-11-12 gemma returned 404 all day (an NIM outage, not a delisting — back on 11-13), and both times the fallback took the daily report it spent all 8192 tokens reasoning — about 280s, `finish_reason: length`, empty content — so the report failed twice. A bigger budget doesn't help: 8192 tokens already took 280s, against NIM's ~300s and GAS's 360s. So `NvidiaService` now sends `low` for every tier. The fallback's job is to get *something* delivered. **`testFallbackReport()` in `DevTools.gs`** runs today's real daily-report input through the fallback at `SMART` settings; run it after changing the fallback model or the `SMART` budget.

⚠️ **Every model family shapes that switch differently — NIM has no common flag.** `NvidiaService.gs`
branches per family: kimi and deepseek use `chat_template_kwargs.thinking`, glm uses
`chat_template_kwargs.{enable_thinking, clear_thinking}` — and for `z-ai/glm-5.3` that flag only
*lowers* reasoning length, it does not zero it out, so don't treat "has a thinking-off branch" as
"thinking is actually off" without checking the reasoning length — gpt-oss uses a **top-level**
`reasoning_effort` (nothing else works for it). Adding a model means adding a branch; miss it and
thinking silently stays on, which mostly shows up as latency rather than an error.

**Resilience.** Popular NIM models overload often (503 `ResourceExhausted`, 504, 529, and dropped connections) — this was true of deepseek-v4-flash-0731 and should be assumed of whatever runs as primary. Two layers cover this: `NvidiaService.callAPI` retries 3× with 2s→4s backoff, counting **both** bad status codes and thrown connection exceptions as retryable; if it still returns null, `AIServiceFactory` falls back once to `Config.NVIDIA_FALLBACK_MODEL` (`nvidia/nemotron-3.5-super-vl-120b-a12b`, a different vendor from the primary, thinking dialled down to `low`).

⚠️ **The fallback never announces its own death.** A delisted fallback is invisible until the
primary also fails, and then both layers are gone at once. Verify it whenever you change the
primary, and whenever a report fails. The `find-nim-model` skill drives that; entry points are
`testNimCandidateModels()` / `testNimModelCapability()` in `DevTools.gs`.

⚠️ **Retrying is gated on remaining time, not remaining attempts.** NIM's gateway gives up near
**300s** and GAS kills the execution at **360s**, so one slow failure can spend the whole budget —
the retry ladder (3 attempts × 2 models) only fits when failures are cheap. The GAS kill is
**uncatchable**: no `catch`, no `finally`, no final log line, just a log that stops mid-way with
none of the failure records you would expect.

So `NvidiaService.callAPI` requires `backoff + as-slow-as-last-time + 45s cleanup` to fit in
`Utils.execTimeLeftMs()` before spending another attempt, and `AIServiceFactory` requires 90s
before starting the fallback. `UrlFetchApp` has no timeout parameter, so the only place to hold
the line is the decision to spend another call.

`T63` runs both layers on a fake clock (each scripted fetch advances it, so does `Utilities.sleep`)
against the **real** `Config` tiers: slow and fast failures, the 90s fallback floor, the fallback
inheriting the tier's `max_tokens` (with reasoning pinned to `low`), and every model family's payload shape.
Adding a model family means adding its row there too.

`Utils.execElapsedMs()` / `execTimeLeftMs()` measure from **file load** — in GAS that is the start
of the execution, since every run reloads all `.gs`. Deliberately not a `startTime` threaded down
from the entry point: the code that needs the clock sits three layers below it.

A scheduled report that returns `null` must not fail silently — "didn't arrive" looks exactly like
"wasn't due" (weekend, holiday). `_handleReportFailure()` in `DailyReport.gs` is the single exit
for all three reports: one retry 15 minutes out, plus a notice saying which situation you are in.

Buying more time means **starting a second execution**; 6 minutes is a hard per-execution cap.
Three things keep that from going wrong:

- **Only one retry.** `dailyReportRetry` raises the `_isReportRetry` global before delegating and
  that path schedules no further retry. A sustained outage would otherwise mint a trigger every 15
  minutes against a **20-trigger-per-user quota**, and once full the real schedule cannot be rebuilt.
- **The flag cannot be a parameter.** GAS passes an event object as the first argument to every
  trigger handler, so `function dailyReport(isRetry)` is always truthy — the 09:00 run would
  classify itself as a retry. A global is safe because GAS reloads every `.gs` per execution.
- **Each retry deletes its own trigger before doing any work.** One-shot triggers do not disappear
  after firing, and deleting at the end would not run in the case being defended against.

Retry entry points live in `Cron.ONESHOT`, not `SCHEDULE` — they have no fixed time. That
registration exists so `Cron.list()` prints a pending retry as `⏳` rather than as a rogue
hand-made trigger. One that never goes away means `_deleteTriggersFor` did not run; delete it by hand.

`T62` replays a sustained outage — every failure and every retry actually fired, ten rounds — and
asserts the trigger count never climbs; it also pins that the retry deletes its own trigger
**before** doing any work, and that a trigger's event-object argument isn't read as "this is a retry".
The tests reset `_isReportRetry` by hand to stand in for GAS reloading the file per execution.

### Slash Commands

`Commands.gs` intercepts `/`-prefixed messages in `doPost` **before** `ChatBot.reply()`. Telegram's
command menu is only a UI hint — tapping an entry still sends a plain text message — so commands whose
answer is fixed skip the whole ReAct loop and one LLM call.

`Commands.tryHandle(event)` returns `null` for anything that isn't a command, which is what tells
`doPost` to fall through to ChatBot. ⚠️ **Returning an empty string instead of `null` would make
`doPost` treat it as handled and the message would vanish.** `T64` drives the real `doPost` with
Telegram updates and pins both directions, plus dedup of a re-sent update, the silent drop of a
non-master (whose text must not reach `consolelog`), and file routing by extension.

Known gap, not pinned: a sticker or any other text-less message from the master normalizes to an
empty `text` message and goes to `ChatBot`, costing one LLM call for nothing.

| Command | Behaviour |
|---|---|
| `/dashboard` | On Telegram, sends a message with an inline `web_app` button that opens the Mini App; elsewhere returns `Config.DASHBOARD_URL` (Script Property — the browser dashboard is on the HEAD deployment's `/dev`, whose deployment id differs from the webhook's `/exec`, so it cannot be derived). The handler sends its own message and returns `''` — "handled, nothing left to push" — which is distinct from `null`. |
| `/report` | Runs `buildDailyReport()` — the same generator the 09:00 trigger uses, minus the weekend guard, replying only to the caller |
| `/refresh` | Runs `Position.rebuild()` on demand. 持倉 prices are live formulas, but 指標 holds values frozen at rebuild time — and the total-assets figure everything downstream reads comes from 指標. The 13:00 job does the same thing on a schedule; this is for when you don't want to wait. |
| `/reclassify` | `ExpenseImport.remap()`: re-applies `分類對照` to the `消費` rows already imported. Also triggered by the bare message 「重新分類」 — a definition's `aliases` match the **whole** message only, so 「幫我重新分類一下」 still goes to ChatBot. |

The command list is shared between dispatch and `Telegram.setupCommands()` (`setMyCommands`) so the
menu cannot drift from what is implemented. **After adding or renaming a command, run
`setupTelegramCommands()` once in the GAS editor.**

Any handler that calls an LLM must send a real interim message first — `/report` runs SMART with
thinking plus a `searchWeb`, far longer than the 5-second typing indicator.

### Web Dashboard

Read-only asset dashboard on the **same** script project, served by `doGet()` in `Main.gs`.

| File | Role |
|---|---|
| `Dashboard.gs` | Payload assembly, 15-min `CacheService` cache, auth gate, `dashboardData()` entry point for `google.script.run` |
| `DashboardPage.html` | Single page — Chart.js 4 via CDN, RWD, light/dark, red-up/green-down (TW convention) |

Data is **reused from `Snapshot.gs`**, not re-read: `_holdings` / `_cash` / `_totals` / `_dividends`
return structured JSON. The dashboard added `Snapshot.totalSeries()` (charts) and
`Snapshot._metrics()` (the 指標 key-value table). ⚠️ **Never put the series readers into an LLM
prompt** — a year of daily points just burns context. (`collectAll()`, the bundle that used to be
serialized into `AdvisorCheck`'s prompt, went with it on 2026-10-08.)

`Snapshot.dividendSeries()` is no longer wired to any page — the browser dashboard's two dividend
charts were replaced by 累計股利 + 今年 YoY in the performance row, which `_dividends` already
provides. The function stays (covered by `test_asset.cjs`) for whoever wants those charts back.

**The dashboard is not a page of pretty numbers — two of its blocks exist to be acted on:**

| Block | Source | Why it's there |
|---|---|---|
| 警示條 | `metrics.warnings` + live `priceMissing` + latest `series[].status` | `Position.replay`'s warnings had **no reader on this page**. A dangling 賣出 or a missing quote used to be drawn as a perfectly clean chart. |
| 投資績效 | `metrics` (指標) | 未實現／已實現／累計股利／淨損益／XIRR were computed at every rebuild and displayed nowhere. The page could say how much you have, never how much you made. |

The 目標配置偏離 block went away on 2026-10-13 together with the `配置` tab and 持倉's
區域／類型／目標配置% — see [配置退役](#配置退役).

The allocation **donut** is derived from `holdings` + `cash`.

`totalSeries()` points carry `status` **only when the day was not a normal 交易日**. A year of
`"交易日"` strings would eat the 90KB single-key cache limit for nothing, and the only days that change
how you read a flat line are the abnormal ones.

**Access control.** The webhook deployment is `ANYONE_ANONYMOUS`, so `doGet` is publicly reachable and
must gate itself: `Dashboard.isAuthorized()` compares `Session.getActiveUser()` against
`getEffectiveUser()` — anonymous visitors get an empty string and are rejected. This needs the
`userinfo.email` scope in `appsscript.json`; without it the gate silently fails.
Run `checkDashboardAuth()` in the GAS editor to see what the gate actually sees.

**Open the dashboard at the `/dev` URL**, which forces Google login and always serves HEAD:

```
https://script.google.com/macros/s/AKfycbwIzgwVKM9nhhlE6kVInaIdu4JUjS7pGczmJaF-kHs/dev
```

The `/exec` URL is the anonymous webhook deployment and deliberately returns `Not Found` for GET.

**Two GAS constraints that already cost one failed push each:**
- File names ignore extensions — `Dashboard.gs` and `Dashboard.html` collide. Hence `DashboardPage.html`.
- `addMetaTag()` accepts only `viewport`, `apple-mobile-web-app-capable`, `mobile-web-app-capable`,
  and `google-site-verification`. Anything else (e.g. `theme-color`) throws. Meta tags written inside
  the HTML file are ignored entirely, so `addMetaTag` is the only route.

### Diagnostics endpoint

`GET /exec?view=diag&key=<DIAG_KEY>&what=...` → JSON, served by `Diag.gs`. It exists because the
Drive connector returns a **cached, truncated** export: on 2026-10-08 it still listed tabs the owner
had already deleted by hand, so nothing read through it could be trusted. This runs inside GAS and
reads the spreadsheet directly.

`what`: `summary` (default) / `sheets` / `triggers` / `log` (`n`, `level`, `tag`, `since`) /
`chat` (`n`, `since`) / `sheet` (`name`, `n`, and `from`/`to` to pick rows by their 日期
column instead of the tail — the tail read stops at 5,000 rows, a year of 每日快照 is far more).

- **Read-only, permanently.** The key travels in the URL and lands in Google's access logs; it is
  good enough to keep strangers out, not to guard writes.
- **Unset or short key = closed**, and a wrong key gets the same `Not Found` as the dashboard.
- **It never writes `consolelog`.** It is the tool for reading that log; logging each query would
  push out exactly what you came to look at. `T44` pins all three.

### Telegram Mini App

A third face: the dashboard rendered inside Telegram's webview, opened by an inline `web_app` button
from `/dashboard`. Served by `doGet(?view=tg)` → `MiniAppPage.html`, backed by `MiniApp.gs`.

It exists on the **`/exec` (anonymous) deployment**, because Google's OAuth does not work inside
Telegram's embedded webview — so the `/dev` login gate is unusable here. Authentication is Telegram's
own `initData` instead:

```
data_check_string = all fields except hash, sorted by key, "k=v" joined by \n
secret_key        = HMAC_SHA256(message = bot_token, key = "WebAppData")
expected_hash     = hex(HMAC_SHA256(message = data_check_string, key = secret_key))
```

⚠️ **The page served by `doGet(?view=tg)` deliberately contains no data.** It is public. Data is only
released by `miniAppData()` / `miniAppAsk()` after `MiniApp.verifyInitData()` passes — which checks
the signature, rejects `auth_date` older than 24h (replay), and then still runs the user id through
`Utils.checkMaster`. A valid signature proves *who* opened it, not that they are allowed in.

`T60` pins every one of those rejections plus both entry points refusing before they read data. It
signs with Node's `crypto` directly, following Telegram's algorithm, rather than through the
`Utilities` mock — so a wrong mock fails the test instead of agreeing with the code under test.

`MiniAppPage.html` is intentionally **not** a copy of `DashboardPage.html` — it is phone-first and
narrower (total, 投資績效, trend, tappable holdings, 累計貢獻, cash, preset questions). Colours come
from Telegram's `--tg-theme-*` variables so the panel matches the user's theme; red-up/green-down
stays fixed because it is semantics, not decoration.

Both faces eat the **same** `Dashboard.getPayload()`, so a block that needs no new field costs only
front-end work — that is how 投資績效 (`metrics`) and 累計貢獻 (`holdings`) landed on both. The two
blocks the panel deliberately does **not** carry are the warning banner and 持倉明細: the banner
needs width the 375px panel doesn't have, and the table is what the tappable holdings list replaces. The browser dashboard stays the place to go when something looks wrong.

Tapping a holding calls `miniAppAsk()`, which builds a `doPost`-shaped synthetic event and runs it
through `ChatBot.reply()` — so tools, memory and chat history all follow the normal path. The answer
is pushed to the chat, not shown in the panel; the front-end closes the panel without awaiting the
callback because the ReAct loop takes far longer than anyone will hold a sheet open.

> `Telegram.WebApp.sendData()` is **not** usable here — it only works for Mini Apps opened from a
> reply-keyboard button, not from inline buttons or the menu button. Hence the `google.script.run`
> round trip.

### Shared seams — don't re-copy these

Five things used to exist as near-identical copies scattered across modules. Each copy drifted
slightly from the others, and in every case the drift was unintentional. If you need one of these,
call it — do not paste a local variant.

| Use this | Instead of | Why it matters |
|---|---|---|
| `Prompt.systemContext({scope, period, facts})` | hand-rolling `[System Info]` + the date/year rules | The date rules existed in 4 places (`ChatBot` + 3 reports). Miss one and that loop quotes last year's news as today's. |
| `_generateReport(spec)` in `DailyReport.gs` | copying the gather → prompt → SMART → push skeleton | Daily/weekly/monthly differ *only* in what they feed and what they ask. A fourth report is one more spec, not one more function. |
| `AssetSchema.num()` / `.str()` | a local `_num` / `_str` | Seven modules each carried one, differing by a character or two — some caught `Loading...`, some didn't. An uncaught error value becomes `NaN` and `NaN` propagates through every total without raising anything. |
| `Utils.masterList()` | splitting `ADMIN_STRING` yourself | See below — the two copies disagreed about whitespace, and the disagreement split "is a master" from "gets the pushes". |
| `MessagingServiceFactory.pushToMasters(msg)` | looping the allowlist yourself | Five copies of the same three lines. Who gets a notification shouldn't depend on which scheduled job sent it. |

**The allowlist copy is the one that actually bit, and it shows why this table exists.**
`pushToMasters` trimmed each entry; `Utils.checkMaster` was a bare `split(',').includes(userId)`.
One character apart, in opposite directions: write `ADMIN_STRING` as `"a, b"` and the second
master **receives every scheduled push but is not recognised when they speak**.

Nothing reports it. `doPost` handles a non-master by silently `continue`-ing — no reply, no chat
row, no LLM spend — and `consolelog` gets one line reading 「忽略非主人事件」, which is exactly
what that path looks like when it is working correctly. The only symptom is "the bot ignores me".

Both now go through `Utils.masterList()`, which trims and drops empties; `checkMaster` trims the
incoming id too. `T39` pins the spaced form, and pins that an empty `ADMIN_STRING` makes *nobody*
a master rather than everybody.

The `AssetSchema.num` / `.str` aliases inside each module are written as
`var _num = (v) => AssetSchema.num(v);`, **not** `var _num = AssetSchema.num;` — GAS gives no
guarantee about file load order, and a direct assignment runs at IIFE time, when `AssetSchema`
may not exist yet.

### Google Sheet Tabs

System tabs (this file's other sections cover the asset tabs, which are defined by
`AssetSchema.TABS` — that array is the spec, do not copy it here):

| Tab | Purpose |
|-----|---------|
| `consolelog` | Runtime logs written by `Logger.gs`, purged after 10 days |
| `chat` | Conversation history per userId, purged after 30 days |

### Legacy sheet

The legacy 股票 sheet is **entirely frozen** — no code reads or
writes it in production. The 資產管理 sheet's own tabs are defined in `AssetSchema.TABS`; that
array is the spec, not a copy of it kept here.

The one thing still pointing at it is `AssetMigrate.gs`, and only from `test_asset.cjs`:
`AssetMigrate.run()` seeds the whole new sheet from the legacy sheet's real numbers so the suite
can assert *weighted-average replay reproduces what the old sheet already said*. That check can't
be rebuilt from synthetic data, because real figures must never enter a committed test file
(see [No real figures in git](#no-real-figures-in-git)).

⚠️ `AssetMigrate` deliberately has **no `DevTools.gs` entry point**. Running it today would rewrite
the live 期初 rows from a frozen spreadsheet; keeping it out of the GAS function dropdown is what
stops that from happening by accident.

### 持倉的市價

`Position._priceFormula()` builds column H. GOOGLEFINANCE first; when it returns an error
(quota, a freshly listed ETF Google has no data for), TPE rows fall back to parsing TWSE's
`STOCK_DAY_AVG` endpoint. Non-TPE markets get no fallback — that endpoint only knows 上市 codes.

Two things that must stay true when touching this:

- **`stockNo` is `&$A{r}`, a reference to that row's own 代號** — never a literal. A hardcoded
  ticker makes every row fetch the same stock's price and reports no error at all.
- **Both layers end in `,"")`.** Column I decides "did we get a quote?" with `$H=""`. If the
  fallback can surface `#N/A` / `#VALUE!` instead of an empty string, I breaks, then
  `SUM($I$2:$I)`, then 指標's 總資產, then everything downstream of it.

The regex opens with a greedy `.*` to reach the **last** date row: STOCK_DAY_AVG returns the
whole month oldest-first, and RE2 has no lookbehind, so pushing the cursor to the end is the
only way to get the newest close rather than the 1st-of-month one.

**A third layer exists because the first two die together.** On 2026-08-07 five of six holdings
had a blank H, and `=GOOGLEFINANCE("TPE:00878","price")` pasted into an empty cell was `#N/A`
on its own — GOOGLEFINANCE itself was down, and `IMPORTDATA` went with it. Both are
**spreadsheet-side** external functions under one document-level quota, so stacking the fallback
in the same formula is not a fallback at all. `Position._fillMissingPrices()` therefore runs
after the write-and-flush, finds rows with 股數 > 0 and no price, and fetches them through
`StockPrice.getRawPrices` → `UrlFetchApp` → TWSE's MIS endpoint, which is a server-side request
and immune to that quota.

- **What it writes is a dead value, not a formula.** It will not self-correct the way column H
  normally does. That is acceptable only because `rebuild()` rewrites every formula first, so
  the next rebuild gives GOOGLEFINANCE another chance and this layer runs again only if it
  fails again. Blank is worse: `$I` goes to 0 and takes 總資產, every percentage and that day's
  snapshot with it.
- **A successful fallback still raises a warning**, pushed into `replayed.warnings` **before**
  `_writeMetrics` — that is what puts it in 指標's `⚠️ 待修正` row and on the
  dashboard banner. Push it afterwards and only the chat reply knows.
- **If MIS has no price either, the cell stays blank.** Never invent one; the existing
  "抓不到市價" warning is the correct outcome.
- MIS is asked for every code as both `tse_` and `otc_` (it returns an empty-`c` stub for the
  side that doesn't exist), so a 上櫃 holding still gets a price here. This layer is the only one
  that covers 上櫃 — `STOCK_DAY_AVG` is TWSE-only, and Google Finance has no 00679B under `TPE:`,
  `TPEX:` or `TWO:` — so a 上櫃 row **always** lands here and always raises the fallback warning.
- **When MIS comes back empty, `StockPrice.lastClose` asks the daily-close JSON endpoints**
  (TWSE `STOCK_DAY_AVG`, then TPEx `tradingStock`; previous month if this one has no rows yet).
  On 2026-10-13 MIS threw `Address unavailable` for most of the day and 00679B's H stayed blank,
  because for a 上櫃 holding MIS was the only layer. Those endpoints live on different hosts.
  It returns the last *close*, so mid-session it is yesterday's — still better than blank.

### 配置退役

2026-10-13 拿掉 `配置` 分頁，連同 `持倉` 的 `區域`／`類型`／`目標配置%`、儀表板的「目標配置偏離」
與 `getDashboard` 工具的【資產配置】段。主人決定不再追蹤目標配置，而那三欄唯一的讀者就是 `配置`。
總資產怎麼切（股票／現金／實體）還在 `指標` 的三個佔比，`Facts` 照樣帶給模型。

如果哪天要把目標配置找回來，git 歷史裡有完整實作。要記得的坑：區域／類型的偏離**分母是股票市值，
不是總資產**（目標只填在股票上，加起來的 100% 是股票的 100%）；拿總資產去減，每一組都會一致地
低配，圖上看不出分母錯了。還有「沒設目標」要跟「目標是 0」分開。

### 現金餘額只有兩個入口

`現金` is generated — `Position.rebuild()` overwrites every column, and `餘額` is
`帳戶!期初餘額` + `SUMIF(交易!帳戶, 交易!現金流)`. So a balance can only be moved by
editing `帳戶!期初餘額` (which rewrites the starting point and leaves no trace) or by adding a row to `交易`. Hand-editing the `現金` cell survives until
the next rebuild — minutes, since every recordTrade / `setData` / daily report / `/refresh`
rebuilds.

That is why "the balance is now X" is not a write but a **translation**:
`AssetTools.setCashBalance()` re-reads the current balance and appends one `動作=調整`,
`分類=校正` row for the difference. `調整` is the only action where `金額` may be negative.

⚠️ **The subtraction must stay inside `AssetTools`.** `Snapshot._cash` hands the model
`台幣值` (TWD-converted), while the delta is computed against `現金!餘額` (原幣) — let the
LLM do the arithmetic and every foreign-currency account is off by one exchange rate,
silently. That is also why `recordTrade` rejects `調整` outright, the same way it rejects
`期初`.

The accounts themselves come from `AssetTools.addAccount()` and `AssetTools.updateAccount()` —
the only code that writes the `帳戶` master. `addAccount` exists because of what the gap did
rather than what it blocked: with no tool for "I opened a new account", the model answered
**"已建立完成"** and called nothing (2026-08-05). A missing write surface doesn't make it
refuse, it makes it lie. Hence the matching rule in `Prompt.gs`: no "已記錄 / 已建立 / 已完成"
before an actual tool result.

### 「已記錄」是自由文字，只有工具名字算數

That prompt rule is not enough on its own, and 2026-08-07 is the proof: asked to correct one
account to an absolute balance, the model asked one confirming question, got 「是的」, and replied
**「好的，已校正。」** with `toolCallCount: 0`. Nothing was written; the owner stopped chasing it
because they had been told it was done. **A false success is worse than a refusal** — a refusal
gets retried.

The claim itself carries no evidence. **The only evidence is the write.** Every place that
actually touches the spreadsheet calls `Utils.noteLedgerWrite()`; `ChatBot.reply` takes
`Utils.ledgerWriteCount()` as a baseline before the loop and compares afterwards.
`Utils.claimsWriteDone()` recognises the claim, and a claim with no write gets **pushed back into
the loop once** with the tools still attached — that turn is where the write finally happens. If
it survives that (or the claim lands on the last turn, which has no tools), the reply goes out
with a banner saying it was not written. Both paths land in `consolelog`.

⚠️ **Do not go back to "did the model call a write tool?"** That is what this used to check, via
a `WRITE_TOOLS` list, and the flag was raised *before* `Tools.execute` ran. So a tool that refused
— an over-sell blocked by `recordTrade`, missing parameters, a thrown exception — left the ledger
untouched while the guard counted it as a write and stood down. Those refusals are exactly the
moments a false 「已記錄」 is most likely and most costly.

⚠️ **`noteLedgerWrite` must never become a blanket hook on spreadsheet writes.** `Logger` appends
to `consolelog` constantly and `ChatBot` writes two `chat` rows per reply, so a global counter is
always true — the guard would be off, and would look fixed. The call sites are deliberately the
handful of real action boundaries (`AssetSchema.appendTrade`, the 帳戶 master writes,
and `voidTrade`'s 狀態).

Forgetting a call site makes the guard *over*-fire: a successful write gets the banner anyway.
That direction is chosen on purpose — a false banner is visible and gets complained about, a
missing one is invisible.

Three things that make this work rather than merely fire:

- **The push-back is not a rewrite.** Editing the sentence would hide the claim and still leave
  the ledger untouched; the point is to get the tool called.
- **It happens once per reply** (`claimCorrected`). A model that disagrees would otherwise burn
  every remaining turn arguing.
- **Lines that _start_ with `第 N 列` are stripped before matching.** `listTrades` prints
  「第 N 列 …（已作廢）」 as data; transcribing a query result is not claiming to have done something.
  ⚠️ **Never widen this to "lines containing 第 N 列".** It used to be exactly that, and on
  2026-10-05 the model made four balance corrections with `toolCallCount: 0`, each reply mimicking
  `setCashBalance`'s output — 「已校正（第 98 列）：國泰證券戶 餘額 …」. The row number inside the
  sentence exempted the whole line, the guard saw nothing, and the owner believed four accounts
  were fixed. The most convincing fabrication is the one shaped like real tool output. `T46` and
  T35 ⑥-b replay that sentence.

The confirming question is itself the trigger — the gap between "I'll do it" and the next turn is
where the action gets dropped. So `Prompt.gs` also says: parameters complete → call the tool, do
not ask; the tool's return **is** the confirmation, and `voidTrade` undoes a mistake.

Adding a write tool needs **two** edits, not three: `definitions` and the `execute()` switch.
There used to be a third — registering it in `WRITE_TOOLS` — and forgetting it silently disabled
the guard for that tool. Keying off the write itself removed that footgun: a tool that writes is
counted whether or not anyone remembered to declare it.

### 記錯了怎麼撤：作廢，不是刪、也不是反手記一筆

`交易` is append-only, but append-only needs a way to **undo**, not a rule that nothing may
move. `AssetTools.voidTrade(row, reason)` writes a tombstone: the row and its original numbers
stay, `狀態` becomes `作廢`, and every consumer skips it.

> `狀態` is the last column of `交易` and was added after the sheet already existed.
> **Run `setupAssetSheet()` once after deploying** — `build()` appends the header (tail-only,
> so no existing column moves) and `applyTradeFormulas()` refills every row's 現金流 with the
> guarded version. `voidTrade` refuses to run while the column is missing rather than writing
> a mark nothing reads.

⚠️ **Do not "just record the opposite trade" instead.** On the cash side that works (現金流 is
one long SUMIF, a negative row cancels out). **On the stock side it is wrong**: a mirror 賣出 is
replayed as a real disposal and books a realised P&L that never happened. The mistake doesn't
disappear, it gains a fake sibling.

Three things that must stay true:

- **The 現金流 cell has to die with the row.** `現金!交易淨流` is
  `SUMIF(交易!<帳戶>, 帳戶, 交易!<現金流>)` — a whole-column sum that knows nothing about what JS
  filtered out. So the guard lives **in the formula** (`IF(OR(<動作>="",<狀態>="作廢"),"",…)`), and
  `voidTrade` rewrites that row's formulas via `AssetSchema.writeRowFormulas` — rows written
  before the 狀態 column existed still carry the unguarded version, and skipping that rewrite
  gives you "row ignored, money still there".
- **`期初` cannot be voided.** It is the migration's cost basis and the XIRR start date; remove
  it and every later 賣出 replays as "當下無持股" and is skipped wholesale.
- **Import dedup still counts it.** Voided rows keep their content key (`imp:` / `stm:`) in the
  dedup set so re-sending the same broker file does not resurrect them, but they no longer count
  toward the *quantity already recorded*. Voiding is deliberate; silent resurrection would not be.

⚠️ **A transfer is voided both legs or not at all.** 轉出/轉入 are two rows with no field binding
them (deliberately — see `TRADE_FORMULAS`), and unlike a dangling 賣出, a transfer never touches
持倉, so `Position.replay` has nothing to warn about — void one leg and total assets simply moves.
So `voidTrade` finds the other leg itself (`_findTransferPair`: same date, opposite action, same
金額, different account, not void) and voids both. **Exactly one candidate or nothing is written**
— zero or several and it refuses, listing the candidates. `pairRow` is the escape hatch for what
auto-matching can't see (a cross-currency transfer has two different amounts); with it, only
"opposite action, not void, not the same row, different account" is checked. 交易 has no 幣別
column (the amount is in the account's currency), so auto-matching does not compare currency. Both legs are validated before either
is written. `T23` covers unique / none / ambiguous / `pairRow`.

Known gap: a transfer recorded with only one leg (the other never entered) can't be voided at
all — record the missing leg first, then void the pair.

### 賣不掉你沒有的股票

`recordTrade` refuses a 賣出 outright when the ledger doesn't hold that many shares **on that
date** — nothing is written. The problem it prevents is two ledgers disagreeing about one row:
`Position.replay` knows you hold nothing and skips the sale (shares untouched, no realised P&L),
but 現金流 is that row's **own spreadsheet formula** — it reads only the shares and price written
on the line and cannot see 持倉. Let the row in and the stock never moves while the money lands.

The check replays the trades up to that date and asks `Position.replay` itself rather than
counting shares locally: weighted average is path-dependent, and a second implementation of that
rule would eventually drift from the real one. Date matters because a back-dated sale must be
judged against what was held **that day**, not today.

⚠️ **The gate is on `recordTrade` only.** Broker imports are not blocked — a statement saying you
sold means you sold; what's missing there is the buy (see AssetImport's "only the sell side"
note), and refusing would keep real fills out of the book. So a dangling 賣出 can still arrive by
import, by hand-editing the sheet, or by voiding a 買進 that has a later sale. Those are caught
after the fact, not before: `replay` skips the sale and pushes a warning that surfaces in the
`voidTrade` / `rebuild` reply and as a `⚠️ 待修正` row in 指標 — but the sale's 現金流 still lands.
The money stays wrong until that sale is voided too; the difference is that you are told.
`T9` in `test_asset.cjs` covers exactly this path, which is why it appends via
`AssetSchema.appendTrade` instead of `recordTrade`.

**Every reader of 交易 must go through `AssetSchema.readTrades(ss)`**, which filters voids by
default and attaches `__row` (the real sheet row — `readObjects` skips blanks, so index+2 is not
a row number). Miss one reader and that void comes back to life in exactly one number:
`Position` (持倉/現金/XIRR), `Snapshot._dividends` / `dividendSeries`,
`GoogleSheet.getDividendHistory`, both `AssetImport` dedup loops (those pass
`{includeVoid: true}` on purpose), `AssetMigrate`.

### 股票分割：股數欄存倍數

2026-11-17 00662 1 拆 5 恢復交易時加的。`交易` 記一列 `動作=分割`，**`股數` 欄填倍數**（1 拆 5 填 5、
5 併 1 填 0.2），`Position.replay` 把那一刻的持股乘上去、總成本不動。不帶帳戶，現金流公式落到
`TRUE,0`，XIRR 不認得它所以也不進現金流。入口是 `recordTrade` 的 `action=分割` + `ratio`（`T65`）。

- **存倍數，不存「多出來的股數」。** 之後補記一筆分割日之前的買進，倍數照樣對，差額就錯了。
- ⚠️ **不要用「單價 0 的買進」代替。** 數字湊得出來，但帳上多一筆不存在的買進，跟反手記一筆
  沖銷是同一類錯。
- ⚠️ **同一檔同一天的第二筆分割會被擋下。** 重放是乘法：重複的一列不是多一點，是整個部位再乘一次。
- **持倉的 `股利近3年` 是手填的每股金額，程式不會替它換算。** 分割後要主人自己除以倍數，
  不然 `每年股利`（`=$C*$J`）差一個倍數。`recordTrade` 的回覆會提醒。
- 每日快照裡分割前的 `持股` 單價是舊價，沒有回補：走勢看的是總資產，總額不受分割影響。
- 讀 `交易` 的地方若把 `股數` 當股數加總（`AssetImport` 的已記錄數量），都先篩了動作，所以不受影響；
  新增讀者時記得分割這一列的 `股數` 不是股數。

### 標的退役：名稱只是顯示

2026-10-08 拿掉 `標的` 分頁。它的十欄裡，系統真正靠的只有代號（各表的對應鍵）、
區域／類型／目標配置%（`配置` 的分組與目標，2026-10-13 一起退役），其餘是顯示或沒人讀。現在：

- **一切以代號對應。** 名稱是顯示用的文字，主人在持倉怎麼改都不影響記帳、重算、匯入。
  統一用證交所簡稱（「富邦台50」），因為券商對帳單用的就是它。
- **持倉的名稱主人可以手改。** 持倉每次重算都整張重寫，所以 `Position.rebuild` 先依代號
  讀出名稱、原樣寫回 —— 漏掉這一步，改的名稱記一筆帳就消失，而且不會報錯（`T20`）。手填的 `股利近3年` 走同一條路；
  `每年股利`（`=$C*$J`）由重算寫入公式 —— 用 KEEP 帶回的話只拿得到值，公式會變死值。
  ⚠️ 主人在持倉加的欄位，沒登記進 `TABS` 與 `rebuild` 的話，`writeBlock` 會把整欄清空。持倉裡已有的代號即使交易還沒有它，也會保留那一列。
- **持倉只列現在有股數的標的**（2026-10-13 起）。出清的列重算時直接拿掉，手改的名稱跟著消失，
  之後再買進會回到證交所簡稱。⚠️ 所以 指標 的 已實現損益／累計股利 是從 `replay` 加總，**不是**加總持倉
  那兩欄 —— 加總持倉的話出清標的賺賠的錢會從指標消失（`T55`）。`recordTrade` 認得的代號
  也因此是「持倉 ∪ 交易裡出現過的」：出清前除息、出清後才入帳的股利要記得進來。
- **`交易!名稱` 是記帳當下寫入的文字**，不再是 VLOOKUP。`AssetSchema.appendTrade` 沒收到
  名稱時用 `AssetSchema.nameFor`：持倉的名稱 → 證交所簡稱 → 代號本身。
- **市場寫死 TPE**，主人只投資台股上市。
- `listInstruments` / `updateInstrument` 兩個工具一併拿掉。

一次性遷移是 `AssetSchema.retireInstrumentsTab()`（DevTools 的 `retireInstrumentsTab()`）：
把標的的分類搬進持倉、名稱統一成證交所簡稱、交易的名稱公式凍結成文字。⚠️ **必須在刪掉
`標的` 之前跑** —— 先刪的話交易表每一列的名稱公式會立刻變空白。測試的夾具
（`AssetMigrate`）也是先建出 `標的` 再走同一支遷移，所以遷移本身有被測到。

### 主檔改得動，帳本改不動

`帳戶` is **reference data referenced by string from immutable data**, so the rule
inverts: the ledger forbids updates and offers voiding; the masters have no "record another one"
escape, which makes **update the only correction path** — and delete the dangerous one.

- **Renaming an account is a two-table transaction.** `現金!交易淨流` matches by account *name*;
  change the master cell alone and that account's balance silently falls back to 期初 with no
  error. `updateAccount({newName})` rewrites every matching row in `交易` (voided ones included —
  they are historical records). `每日快照` keeps the old name: that is what was true that day.
- **No delete for accounts, only `狀態=停用` — and only at zero balance.** `Position` filters
  停用 accounts out of `現金` entirely, so disabling a funded account makes that money vanish
  from 總資產 without a word.
- **Currency cannot change once the account has trades.** Those rows' amounts were recorded in
  the old currency; the balance would become two currencies added together and multiplied by the
  new FX rate.
- **代號 cannot be changed at all** — it is the join key shared by 交易 / 持倉 / 每日快照.

A new 代號 can only enter through 買進 (or a broker import); `recordTrade` refuses any other
action on a code neither 持倉 nor 交易 has seen. The next rebuild grows its 持倉 row (named by
the exchange's 簡稱), and the reply names it.

### 應收款：借出去的錢算總資產

`應收款` 是輸入層的流水帳（借出＋、收回－、調整照填的號），`Receivable.gs` 是它唯一的讀寫者。
**總資產＝股票市值＋現金＋實體資產＋應收款**；`指標` 的「應收款」是 `Receivable.metricFormula()`
組的 SUMIF 公式（欄位字母讀實際標題列），手打一列不必等重算。

- ⚠️ **手打的列不動現金**：手打代表現金那一邊由主人自己處理。期初的金額由主人自己填，
  **不寫進程式**（會進 GitHub）。⚠️ 不要假設「借出時現金一定已經扣過」：規格書這樣寫，但
  2026-10-18 實測表上的一銀現金戶從來沒扣過那兩筆，總資產因此多算了一次 —— 當天用
  `setCashBalance` 補扣一筆調整。
- ⚠️ **iris 記的借出／收回兩張表一起寫**：應收款一列＋交易一筆提出／存入，script lock 裡做，
  交易寫不進去就把應收款那一列清掉。收回不能走 `recordTrade` 的存入 —— 現金加了、應收款沒減，
  總資產憑空多一筆；工具描述與 `Prompt.gs` 都這樣講。收回超過對方餘額整筆擋下；只收台幣戶。
- **XIRR 不受影響**：它的現金流只有股票的買進／賣出／股利，存入與提出那兩條腿不進去。
- 總資產的組成有五個讀者，改的時候一起看：`Position._writeMetrics`（指標，含應收佔比）、
  `Snapshot._metrics`、`Facts`、`Dashboard.getPayload` 的 `receivables`（兩個頁面的圓環與現金
  區塊）、`DataSync`（每天一列 類型＝應收）。
- **不回補歷史快照。** 2026-10-18 照規格書跑過一次回補（借出日起每天的總資產加上應收餘額），
  但規格書的兩個前提都不成立：現金從沒扣過、走勢在那兩天也沒有斷崖。那筆錢在歷史裡一直以
  「現金」的身分算進總資產，總額本來就對；回補讓同一筆錢算兩次，走勢多出兩個假的上升。當天
  寫了撤回函式撤掉，回補與撤回的程式都已移除。⚠️ **補歷史之前，先去資料裡看那個斷崖到底在不在。**
  ⚠️ 撤回本身還踩了一次：回補只在「那天最後一列總資產」加錢，撤回卻對那天**每一列**總資產減錢
  —— 遷移來的歷史有整天重複兩份的日期（2026-03-28），第一份因此被多扣一次，圖上出現假的凹陷。
  反操作必須對同一個儲存格做，不是對同一類儲存格做；見下面 Daily Snapshot 的 `DataSync.dedupe`。
- `圖表` 分頁是主人自己的公式頁，沒有任何程式讀寫它；那裡的應收款與佔比分母由主人手動改。

### 人設寫的是行為，排版放最後

`Prompt.SYSTEM_PROMPT` used to spend about 40% of its length on formatting — no Markdown, use
▸ ◆ 【】, a worked example of both — and about three lines on how to actually behave as an
advisor. The formatting rules are still there, but they now sit at the **end**, and the top of
the prompt is `[怎麼回答]`: lead with the conclusion, answer yes/no questions with yes or no
first, separate 事實 (quote it) from 判斷 (say what it rests on), say so when uncertain and name
the as-of, and — when the owner is anxious about a loss — acknowledge it once and then return to
the numbers, without generic reassurance or an excuse to recommend action.

Those rules are the owner's own stated preferences (see the top of this file) applied to Iris.
That is deliberate: the same person is on both ends.

⚠️ **The prompt must not use Markdown itself.** It told the model 「嚴禁 Markdown」 while using
`**bold**` fifteen times. Models mirror the formatting they are shown, and `Utils.stripMarkdown`
exists precisely because the model emits `**` anyway — so the instruction was competing with the
demonstration. `T33` pins `**` out of both prompts, and the 排版 section now *describes* the
forbidden syntax instead of demonstrating it.

`T33` also pins the ordering (behaviour before tools, formatting last) and the prompt's total
length, since it ships with every single message.

⚠️ **提示詞勸不動它，所以改用剭的。** Three baseline runs in a row had 3 of 10 replies
carrying `**bold**` despite the ban, so `ChatBot.reply` now runs `Utils.stripMarkdown` before
returning. Previously only `Telegram.pushMsg` stripped it, which meant the owner saw clean text
while the chat history and any future consumer saw the asterisks — two versions of the
same reply. Stripping here makes all of them agree, and fixes LINE as a side effect
(`Line.pushMsg` never stripped at all).

Keep the strip in `Telegram.pushMsg`: reports and market alerts do not go
through `ChatBot`. The cost, stated plainly: nothing downstream can see any more whether the
model obeys the no-Markdown rule. That signal was traded for one consistent version of the text.

### 瘦身：主動顧問與記憶系統已移除

2026-10-08，主人把 Iris 的範圍收窄成「讀表報告（含早報／週報／月報）＋ 記帳」，
以下一起拿掉：

- **`AdvisorCheck`**（19:00 `advisorCheckEvening`）：把快照 + knowledge 裡的 [決策]／[目標]／
  [偏好] 餵給 LLM，判斷要不要主動推播。連同 `Prompt.ADVISOR_PROMPT`、`Snapshot.collectAll`
  與 `Snapshot.isQuiet`（兩者唯一的呼叫端就是它）。
- **`alert_log` / `advice_log`**（`AlertLog.gs` / `AdviceLog.gs` + `logAdvice` 工具）：推播
  去重，以及把 Iris 給過的建議注入每則對話。兩個月各只有同樣 2 筆、`logAdvice` 從沒被呼叫過。
- **決策注入**：`knowledgeForPrompt` 不再無條件帶 [決策]／[目標]／[偏好]，人設拿掉「主動比對
  [目標]」，提示詞拿掉 [決策偵測]（叫模型把規劃存成結構化 tag 給 AdvisorCheck 讀）。

- **記憶系統**（同日稍後）：`short_term_memory` 與 `knowledge` 兩張分頁、5 個工具
  （`rememberShortTerm` / `saveKnowledge` / `searchKnowledge` / `listMemories` / `deleteMemory`）、
  每則對話與三份報告的知識注入、`dailyCleanUp` 的過期清理。拔之前看過即時資料：短期記憶是空的，
  knowledge 6 筆全是投資策略／偏好／[決策] —— 正是範圍外的東西。現在 Iris 只看得到試算表的數字
  與 30 天內的對話；說「記住 X」它不會記。
- **`env` 分頁**：兩格設定（`AI_PROVIDER`、`DEBUG_MODE`）搬進 Script Properties，順帶省掉
  每次執行為了讀這兩格多開一次試算表。沒設時的預設等於搬家當天的線上值，所以不補設也不會變。
- **`metrics` / `eval_set`**（`Metrics.gs` / `Eval.gs`、`rollupMetrics()` / `runEval()`）：每日把
  consolelog 統計成一列，與一組靠 LLM 實跑的評估題。前者沒有任何讀者，後者 8/11 之後沒跑過、
  半數題目在考已經不做的顧問行為。代價：超過 consolelog 10 天保留期的歷史統計（例如上個月
  備援接手幾次）查不到了；10 天內的用診斷入口直接讀 log。

### 工具回傳要分得出成功與失敗

`Tools.execute()` returns `{ok, status, text}`, not a bare string. It used to return a string for
everything, so 「查到了」, 「參數不齊」 and 「工具壞了」 were the same type — and the model could
take 「讀取持倉時發生錯誤：xxx」 and summarise it as content, in the same confident tone it uses
for real data.

`ChatBot` puts `status` and `ok` into the `functionResponse` alongside the text (`AIAdapter`
serializes the whole response object to JSON, so the model sees them), and appends an explicit
instruction on failure: this is why it failed, not data, don't paraphrase it as a result. The
same check guards the timeout path that hands the raw tool output straight to the user.

Two distinctions that must not blur:

- **A business rule saying no is `ok: true`.** An over-sell blocked by `recordTrade` means the
  tool ran correctly and the answer is 「不行」. Classifying it as a failure would make the model
  apologise for a malfunction instead of relaying the reason.
- **「成功但查無資料」 is deliberately not a status.** That判斷 lives inside the Chinese sentences
  the underlying functions return (「（尚無持倉資料）」), and recognising it here would mean
  string-matching — the exact thing this envelope exists to remove. Adding it properly means
  changing the underlying functions, not bolting a guessed field onto the envelope.

⚠️ `execute()` is the only place that wraps. `_dispatch()` still returns plain strings for the
success path; anything that is already an envelope (the `invalid_args` guards, the unknown-tool
default) passes through untouched. So adding a tool needs no envelope work unless it has its own
argument guards.

### 數字先算好給它，不要指望它算對

`Facts.build()` puts the headline figures — 總資產, day/week/month change, cash, 未實現/已實現/
累計股利/淨損益, XIRR, 殖利率, 佔比, plus any `⚠️ 待修正` warning — straight into every
`ChatBot` prompt, with an instruction to quote them verbatim. Two reasons, and the second is the
one that usually gets forgotten:

- **An LLM doing arithmetic in prose fails silently.** It will total two figures, divide P&L by
  cost, convert a currency at a rate it assumed — in the same confident tone it uses when right.
- **It saves a whole ReAct turn.** 「我總資產多少」 used to cost a tool call, a round trip and a
  second generation. The number is now already in the prompt.

⚠️ **Only figures that need no external call belong here.** `Facts` reads 指標 / 現金 / 每日快照
— three sheet reads. Per-holding data is deliberately absent because `Snapshot._holdings` calls
TWSE, and this block is built for *every* message, including 「謝謝」. `T30` enforces this by
spying on `StockPrice`, not by pattern-matching the text — the 待修正 warnings legitimately name
instrument codes, so text matching would forbid the wrong thing.

⚠️ **百分比要把分母寫在旁邊。** Two ratios with different denominators, printed next to each
other, are indistinguishable to the reader — and to the model. On 2026-08-09 it set the
portfolio-wide 2.56% 現值殖利率 beside the owner's rule about 息型 ETF dropping under 3.5%,
and compared them. It also reported 009826 as 32.22% (of stock value) in a reply that elsewhere
discussed 佔總資產. Both numbers were correct; only the labels were missing. `Facts` now says
「全部持股合計」 and 「佔總資產」, and `getHoldings` says 「佔股票市值」 instead of a bare
「佔比」. Naming the denominator beats asking the model to be careful.

⚠️ **`Facts.build()` must never throw.** It returns `''` on any failure. It is an enhancement to
a reply; letting it take the whole reply down would be a strictly worse trade.

⚠️ **The system prompt's 「一律重新呼叫工具」 rule had to be amended, not just extended.** As
written it would have made the model ignore a correct number sitting in front of it in order to
obey. The ban was always about quoting *stale numbers from conversation history*; the rule now
names the two acceptable sources (this block, and tool returns) and says which questions each
answers.

### 模型不叫工具也是一種下架

2026-10-05 `kimi-k3` 還在目錄上、回應正常、沒有任何錯誤 —— 但主人四次要它校正帳戶餘額，
四次都 `toolCallCount: 0`，照 `setCashBalance` 的輸出格式編出「已校正（第 98 列）…」，
另有兩次只回 `!!!!!!!!`。帳本一個字沒動。對記帳機器人來說，這跟下架一樣嚴重，而且更難發現。

`find-nim-model` 原本四關（可用性、單一工具的 function calling、思考開關、忠實轉述）
**全都測不出這件事** —— 它們給一個工具、一句乾淨的指令。所以加了第五關
`testNimWriteIntent`：真的 `systemContext`、全部工具定義、加一段「看起來沒叫工具就回了
已記錄」的歷史，每個案例跑兩次。kimi-k3 在這關 0/6；換上的 `gemma-4-31b-it` 有無歷史都 6/6。

⚠️ **歷史確實會帶壞模型，但不是主因。** `chat` 只存 assistant 的最終文字，所以上一次真的記帳時
工具回傳的「已記錄第 97 列：…」，在下一輪看起來就是「Iris 直接回了這句」。拿掉歷史後 kimi-k3
從 0/6 升到 2/6 —— 有影響，但它本身就壞了。gemma 不受影響，所以這次沒有動歷史的存法；
下次換模型時這一關要繼續帶著歷史跑。

⚠️ **備援 `gpt-oss-20b` 同一輪也沒過乾淨**：忠實轉述把總損益算成 63,000（正解 15,000），
寫入意圖 4/6。它還接得住主模型失敗，但接手時的品質沒有保證 —— 替代品見 TODO.md。

### 兩層一起下架：推理歸零不等於能用

`gpt-oss-20b`（備援）11/18 EOL，沒有人發現 —— 主模型還活著，備援從沒被叫到。`gemma-4-31b-it`
11/24 EOL 之後兩層一起回 410，11/25～11/28 每份早報、週報、每則對話都失敗。`_handleReportFailure`
有推播通知，但要主人自己把「報告失敗」連到「模型下架」。**備援要定期確認，不能等主模型倒才知道。**

找替代時踩到一個新坑：**nemotron-3 送 `chat_template_kwargs.enable_thinking=false`，推理確實歸零、
忠實轉述也對，但寫入意圖從 6/6 掉到 0/6（super-vl）、3/6（ultra）** —— 全部照工具輸出格式編
「已記錄第 13 列」，跟 kimi-k3 同一種死法。前四關是在「思考開著」測的，換成上線設定才露出來。
所以 `NvidiaService` 對 nemotron／mistral-large-4／step 都只送 `reasoning_effort: low`，`T63` 釘住
它們不會收到 `chat_template_kwargs`。**關卡五一定要用上線時真正會送的 payload 跑。**

mistral-large-4 的思考關不掉（low 約 900 token，FAST 的 4096 裝得下），但每一輪寫入意圖都 6/6。
customer-service 的主模型 `nemotron-3.5-lightning` 快很多，在 iris 卻是 0/6 —— 客服不記帳，標準不同。

### 下架的症狀是「講話變笨」

2026-08-07 `deepseek-ai/deepseek-v4-flash` hit EOL and started returning `410 Gone`. Nothing
broke. The fallback took over on every single request, exactly as designed — and that is why it
went unnoticed for two days. What the owner eventually reported was not an error but a *reply that
read wrong*: an incoherent line comparing 29% against 38%, the conclusion at the bottom instead of
the top, arithmetic that did not hold up.

Those are symptoms of a 21B fallback model doing work meant for a 284B one. **The failure
presented as a quality problem, not an availability problem**, so the instinct was to go and look
at the prompt.

- **First check `consolelog` for `410` / `404` before touching `Prompt.gs`.** A model change
  explains a behaviour change far more often than a prompt change does.
- **Count fallback takeovers per day** — the diagnostics endpoint with
  `what=log&tag=AIServiceFactory` shows every 「主模型失敗，改用備援模型重試」. Non-zero every day means
  the primary is gone, not merely busy. (A daily `metrics` rollup used to keep this beyond the
  10-day `consolelog` window; it was removed on 2026-10-08.)

The replacement is the same model under a dated id, `-0731`. `NvidiaService` matches on the
`deepseek-ai/deepseek-v4` prefix, so it needed no new branch — but that was verified, not assumed.

⚠️ **A dated id can EOL too.** The undated one was supposed to be the stable alias and it was the
one that died. Nothing here is permanent; the `find-nim-model` skill exists because this recurs.

**It recurred.** `-0731` itself was gone from `/v1/models` by 2026-09-24 — this time caught before
a quality complaint, by asking "is it still on the menu" directly rather than waiting for a reply to
read wrong. The whole deepseek-v4 family was unreachable that day: `deepseek-ai/deepseek-v4.1-flash`
was still listed but 504'd for the full ~300s gateway timeout, alone and in a batch, so it wasn't a
same-family same-branch swap this time. `find-nim-model`'s four gates threw out three more of the
2026-08-09 candidate pool that had since vanished from the catalog entirely
(`gpt-oss-120b`/`minimax-m3`/`step-3.7-flash`/`llama-3.3-70b-instruct`), and of the fresh candidates
`z-ai/glm-5.3-flash` failed the decisive faithfulness gate outright (thinking wouldn't turn off,
burned the whole token budget, no reply) — the new primary is `moonshotai/kimi-k3`, a new family,
needing its own `NvidiaService` branch. See [AI Provider Switching](#ai-provider-switching).

`StockPrice.getRawPrices` returns `changePct: null`, never `0`, when there is no trade price
for today (`isClosed` — MIS's `z` field is empty or `-`: outside trading hours, a holiday, or a
holding with no volume). It used to return `0`, and that was a fabricated number: `current` falls
back to yesterday's close, so the calculation is `(y - y) / y`. **That is not "flat today", it is
a meaningless expression that happens to look exactly like one.**

The cost was concrete: every evening Iris told the owner each holding was precisely flat, and had
no way to know it was making that up — the one field that distinguishes the two cases,
`isClosed`, was computed at the bottom and dropped before reaching the model.

The same data already had one consumer doing it right: `MarketAlert` has always guarded with
`if (p.isClosed || !p.yesterday) return;`. The bug was that the other two consumers didn't.

Three layers have to agree, and each is easy to break alone:

- **Source** — `getRawPrices` returns `null`. `getPrice` (the tool) prints 「非交易時段，取不到
  當日成交價」 instead of 「漲跌：0.00　幅度：0.00%」 next to a 「收盤價」 that was actually
  yesterday's close, the same number under two different labels.
- **Middle** — ⚠️ `Snapshot._holdings` must not write `live ? _round(live.changePct, 4) : null`.
  `_round(null)` is `Math.round(null * 10000) / 10000`, which is **0** — "unknown" quietly
  becomes "flat" and the null at the source is wasted. Check the value, not the object.
- **Output** — `GoogleSheet.getHoldings` says 「今日: 取不到當日成交價…，不是平盤」 rather than
  omitting the field silently. `DashboardPage` already rendered `null` as `—`, so it needed nothing.

`T28` pins all three, including the case that must keep reporting `0`: a real quote that genuinely
equals yesterday's close **is** flat, and must not be swept into `null` along with the rest.

The general rule this is an instance of: **a model cannot be honest about something it cannot
distinguish.** Prompt instructions don't fix that — the fix is to not hand it a number to be
wrong with. Compare [「已記錄」是自由文字](#已記錄是自由文字只有工具名字算數), which is the
same lesson from the write side.

### 比較的基準要按日期找，而且要講出是哪一天

`Snapshot._totals` used to pick its baselines by counting rows back: `rows[len-6]` for 近一週,
`rows[len-22]` for 近一月. That assumes every trading day left exactly one snapshot — and the
18:00 job gets killed, or a whole day comes back with no prices and writes nothing. Miss two days
and 「近一週」 silently becomes 近兩週, printed with the same confidence as ever.

Baselines are now found **by date** (`_baseline(rows, todayDate, days)`), and days whose `狀態` is
`報價異常` or `資料未更新` are skipped — the same two `GoogleSheet.getHistory` already tells the
owner are 「不可信，算波動或漲跌前要先排除」. `休市` stays eligible: a weekend's close *is*
Friday's close.

⚠️ **The baseline date is part of the answer, not metadata.** `_totals` returns `yesterdayDate` /
`weekBaseDate` / `monthBaseDate` and `Facts` prints them, because how far back the comparison
actually reaches is knowable only there — and the model is told to quote the block verbatim.
This is the same failure as 「拿不到就說拿不到」: the lower layer can tell the difference, the
formatting layer drops it, and the model has no material left to be honest with.

`_shiftYmd` does the date arithmetic on `yyyy-MM-dd` strings via UTC rather than
`Utilities.formatDate` — these dates are the spreadsheet's local days, and routing them through a
timezone only adds a place for them to land one day off.

### 指標 is the only number table — 面板 and 已實現損益 are gone

`指標` (指標 / 數值 / 說明, values frozen at rebuild time) is written by
`Position._writeMetrics()` and read by `Snapshot._totals`, `DataSync`,
and `GoogleSheet.getDashboard`.

⚠️ **Cross-tab sums find their column by header name, not by letter.** 指標's 總資產 / 股票市值 /
現金 / 實體資產 are `SUM(tab!$X$2:$X)` where X comes from `AssetSchema.liveCol(sheet, name)` —
the **live** header row. On 2026-10-08 the owner deleted unread columns by hand twice (seven in
持倉, 類型 in 現金); a hard-coded letter would have kept summing whatever slid into its place.

`現金` is written with `AssetSchema.writeBlockByName`: values and in-row formula letters are
placed by column name, and the header only has to *contain* every `TABS` column — an extra or
reordered column doesn't break it. That is what let the code ship before the owner deleted 類型
(`T49` rebuilds with and without it).

`實體資產` is cut to 名稱／數量／現價／市值 (2026-10-08). 單位成本 had never been filled in, so
指標's 「實體資產損益」 always equalled the whole market value — a figure that looked real and wasn't.
The owner doesn't track P&L on it for now, so cost, P&L and the unread columns went together (`T50`). Everything reading this tab goes
by column name, and rebuild never rewrites it, so columns can be deleted by hand in any order.

⚠️ **Gold's 現價 is written by rebuild, as a number.** Its old formula,
`IFERROR(GOOGLEFINANCE("CURRENCY:XAUUSD")×USDTWD÷31.1035, <migration price>)`, silently took the
fallback from 2026-08-03 on — GOOGLEFINANCE gives no XAUUSD on this sheet — so about a million
of total assets sat frozen for two months while looking perfectly normal. `Position._refreshGoldPrice`
now fetches USD/oz server-side (`StockPrice.goldUsdPerOz`: gold-api.com, Yahoo `GC=F` as backup),
USD/TWD from Yahoo `TWD=X` (falling back to the 現金 tab's USD rate), and writes TWD/gram into
every row. A plain value, not a formula: a fresh GOOGLEFINANCE formula can still read
「Loading…」 within the same rebuild, which would drop gold from 指標 and that day's
snapshot. On failure it leaves the cells alone **and says so** in 指標's `⚠️ 待修正` (`T53`).
Every row is treated as gold in grams; a different kind of physical asset needs its own branch. `持倉` is still positional (`writeBlock`), so a layout change
there means editing `AssetSchema.TABS` and `Position.rebuild` together; `T47` checks the letters.

**`交易`'s formulas find their columns by name too.** `TRADE_FORMULAS['現金流']` is a function of
`(L, r)` where `L(name)` reads the live header, and `現金!交易淨流`'s SUMIF gets `交易`'s 帳戶 / 現金流
letters from `liveCol`. They used to be literal `$B…$Q` / `$L` / `$J`; on 2026-10-08 the owner
deleted 幣別 and 分類 by hand, which moves 帳戶 from L to K and 狀態 from Q to O. Existing rows'
formulas are re-pointed by Sheets itself; it is every row written *afterwards*, and the SUMIF
that rebuild rewrites, that would have silently summed the wrong column (`T51`).

Two calculated tabs were removed on 2026-10-08 as part of shrinking the spreadsheet:

- **`面板`** was a human-only, all-formula layout (`Panel.gs`, `renderPanel()`, the
  `freeform` flag in `AssetSchema.TABS`). No code read it, and the browser dashboard and the
  Mini App now show the same figures.
- **`已實現損益`** held one row per sale (沖銷成本, 賣出淨額, 賣出前均價…). No code read it
  either. The per-holding total stays in `持倉!已實現損益` and the portfolio total in 指標, so
  `Position.replay` no longer builds the per-sale array — it returns `{positions, warnings}`.

If a per-sale breakdown is ever needed again, derive it from `交易` on demand rather than
bringing back a tab that `rebuild()` rewrites every time.

⚠️ A new 指標 row has **three** readers to update, not one: `Snapshot._metrics` (which maps
sheet keys to JSON keys by hand) and the 投資績效 block in **both** `DashboardPage.html` and
`MiniAppPage.html`. Writing the row alone changes nothing anyone can see.

### 期初不是買進，是開帳餘額

`XIRR（年化）` read blank for weeks with the note 「現金流時間跨度不足」, and both of those
were wrong. There were 35 flows across 4 days with both signs — plenty of span. The real
problem was the anchor: `期初` rows were fed to XIRR as **purchases at cost**, so a whole
portfolio's lifetime gain got compressed into the few days since the migration date. The true
root sits at r ≈ 2×10¹⁵; `p.xirr` searches `[-0.9999, 10]`, finds no sign change, returns null.

`期初` is an **opening balance**, so the opening flow is the **market value on the anchor date**,
read from `每日快照` (`Position._openingValue`). The lifetime gain then sits inside the opening
balance where it belongs, and XIRR measures return since Iris started keeping complete books.

Three things that must stay true:

- **The opening snapshot is the last one strictly _before_ the anchor date.** Snapshots are
  written at 18:00 and already contain that day's trades; anchoring on the anchor date itself
  double-counts every trade made that day — once inside the opening value, once as a flow.
  Everything dated `<= opening.date` is therefore skipped when building flows.
- **No snapshot, no XIRR.** Falling back to cost is exactly the bug above. The note says so.
- **Under `Position.XIRR_MIN_DAYS` (90) the value stays blank**, because annualizing a short
  window is meaningless — 5 days at +0.7% annualizes to +107%. The note carries the
  *un-annualized* period return instead, which is true from day one.

⚠️ The three reasons XIRR can be blank (no snapshot / no root / span too short) are distinct,
and the note naming which one is written by `Position` and carried through `_metrics().xirrNote`
to both pages. Both pages used to hard-code 「現金流跨度不足」, which was wrong in two cases out
of three. Don't re-introduce a front-end guess.

### 現值殖利率 vs 成本殖利率

Same numerator — the trailing 12 months of dividends actually received — over two denominators:
現在市值 and 投入成本. Their ratio is identically `市值 ÷ 成本` (= 1 + 未實現報酬率), asserted in
`T25`, so 成本殖利率 carries no information the panel doesn't already show. It is displayed
because the owner asked for it; 現值殖利率 is the one with a decision attached (opportunity cost
against what else that money could buy).

Two rules the numerator must keep:

- **Only instruments currently held count.** Cleared positions (2412, 00687B) paid real money in
  the last year, but they are not in the denominator; counting them inflates the yield, and
  inflates it in the flattering direction.
- **Migrated dividends _do_ count**, unlike in XIRR. They carry real dates going back to 2023 and
  are the only reason these two metrics work without backfilling anything. XIRR excludes
  pre-anchor flows because the opening balance already contains them; a yield is asking a
  different question — what these assets pay per year — so the exclusion doesn't apply.

Stored at 6 decimal places, not 4: a yield is a 0.0x quantity, and 4 dp leaves two significant
figures and breaks the ratio identity above.

### Daily Snapshot

`setData()` writes one day of state into `每日快照` at 18:00 — a **long table**:

```
日期 | 類型 | 鍵 | 單價 | 市值 | 狀態
```

One row per item: 合計/總資產, 合計/股票市值 (市值), one 持股 row per held position
(單價), and one 應收 row per counterparty with a balance (市值). About 8–9 rows a day. Each has exactly the readers it needs: 總資產 feeds the trend,
day/week/month change and `getHistory`; 股票市值 is XIRR's opening value; the 持股 prices are
compared with the previous day to detect 資料未更新.

Until 2026-10-08 it also wrote one 現金 row per account, one 實體 row, and 名稱／數量／幣別
columns — none of which anything ever read. Older 現金/實體 rows are still in the sheet as
history; every reader filters on 類型 so they are inert. ⚠️ **Both the writer (`DataSync`) and
the trend reader (`Snapshot._totalHistory`) locate columns by header name.** They used to be
positional ("column 7 is 市值"), and the owner removes unread columns by hand; `T52` runs both
against the old 9-column and the new 6-column header.

**This shape is why the old column contract is gone.** The legacy `@所有股票紀錄` gave
each holding its own column, so adding one ETF shifted every value one column right while
the hand-maintained header stayed put — silently, and `getHistory()` then mislabelled ~950
rows. An entire reconciliation mechanism (`syncHeader`, insert-never-delete, anchor column)
existed to contain that. In a long table, adding or selling a holding changes the number of
rows, never the columns, so none of it is needed. The retired implementation is in git
history if the reasoning is ever needed again.

What survived, because it was never about columns:

- **Same-date reruns overwrite.** The day's rows are deleted and rewritten, so a manual run
  or a retried trigger cannot produce two copies. `_removeDate` clears instead of deleting
  when the range would cover every non-frozen row (Sheets refuses that).
- **If every holding is missing a price, nothing is written.** A missing day is recoverable;
  a day of zeroes silently corrupts every downstream percentage. When only some are missing,
  those cells are left blank and the day is marked `報價異常`.
- **`狀態`** records why a day may look flat: `交易日` / `休市` (weekend) / `資料未更新`
  (every price identical to the previous snapshot — public holiday, or a failed fetch) /
  `報價異常`. There is no TW trading calendar here, so this is inferred, not authoritative.
  Filter on it before computing volatility or day-change statistics.

`verifySnapshot()` and `dryRunSetData()` in `DevTools.gs` report what today would write
without writing it.

**A failed snapshot retries once, 15 minutes later** (`setDataRetry`, same one-shot rules as the
report retries: `_isSnapshotRetry` global, deletes its own trigger first, never schedules another).
A missed day can't be backfilled — that day's prices are gone — and nothing on any page shows that a
day is missing, so only the final failure pushes a notice. `ok:false` from `DataSync.run` counts as
a failure, not just an exception (`T66`).

⚠️ **2026-11-07 and 11-10 have no snapshot and no explanation.** Both logs end at 「重算完成」 —
no 快照完成, no error. The likely story is a Sheets service failure whose `Logger.error` went to the
same spreadsheet and failed too; `GoogleSheet.setLog` and `Logger` both swallowed it. So
`setLog` now returns whether it wrote, and `Logger` falls back to `console` when it didn't — read
those in the Apps Script editor under 執行項目. Only on failure: logging every line twice would bury
the execution log. (`clasp logs` doesn't work here: no GCP project is linked.)

⚠️ **The migrated history contains whole days written twice** (found 2026-10-18: 2026-03-28, two
identical 18-row copies). A duplicated day is two points on the trend, and any per-row fix-up that
assumes one 總資產 row per date will treat them differently. `DataSync.dedupe()` keeps the last
copy of each day; a "copy" starts at a 合計/總資產 row. It refuses a day whose copies differ in
類型/鍵 sequence, since that's not a duplicate. It deletes with `deleteRows`, bottom-up, so no
other cell is rewritten. DevTools: `checkSnapshotDuplicates()` (dry run) then
`removeSnapshotDuplicates()`.

### Scheduled Triggers

`Cron.gs` holds `SCHEDULE` — one declarative table of what runs when and why. `Cron.setup()`
rebuilds every trigger from it and `Cron.list()` diffs it against what GAS actually has, so a
hand-made trigger or a missing one shows up instead of failing quietly. **Handlers stay in
their own modules**; the table only registers names.

⚠️ `atHour(9)` fires somewhere between 9:00 and 10:00, so **never use trigger order to
guarantee freshness**. `setData()` and `buildDailyReport()` each call `Position.rebuild()`
themselves, because 指標 holds values computed at rebuild time — 持倉 prices
are live formulas, but the total assets figure Snapshot reads is only as fresh as the last rebuild.
`/refresh` does the same on demand.

Don't restate the schedule here. `Cron.SCHEDULE` is the source of truth and `Cron.list()` diffs it
against what GAS actually has; a copy in this file can only ever drift out of date, which is
exactly what happened to the two hand-maintained lists that used to sit here.

`Cron.ONESHOT` is the second, smaller registry: handlers that are bound by name like any other
trigger but have **no fixed time**, because they're created on demand and delete themselves. Today
that's the three report retries (see [Resilience](#ai-provider-switching)) and `setDataRetry`
(see [Daily Snapshot](#daily-snapshot)). They're registered so
`Cron.list()` can tell "waiting to fire" apart from "someone made this by hand" — a name that GAS
binds by string still fails silently when renamed, whether or not it's on a schedule.

`T61` is what catches the rename before it ships: it scans every `.gs` for top-level `function`
declarations and requires each `SCHEDULE` / `ONESHOT` name, each web entry point, and each
`google.script.run.<name>` the two pages call to exist — exactly once, since GAS silently keeps
only one of two same-named functions. It also caps `SCHEDULE` at 14 entries so the 20-trigger quota
keeps room for pending retries.

## Broker CSV import

Send a broker CSV to the bot as a Telegram document and it lands in `交易`. Two formats are
recognised by their header:

- **證券對帳單** (has 委託書號) — both sides. Buy or sell is decided by the **sign of 淨收付**:
  money in is a sale, money out is a purchase. That is the one column a statement cannot get
  wrong. This is the format to prefer.
- **已實現損益** (has 賣出日期) — sells only, for the reason below.

**Duplicate detection has to work across the two formats**, because the same sale appears in
both with different granularity — four matched lots in the realised report, two fills in the
statement — so a content hash never matches. Both importers therefore check *quantity already
recorded* for the same (date, code, action) and skip what is already covered, in addition to
their own row key (`stm:date:order:shares`, `imp:date:code:shares:net`). The two directions
are symmetric; a test sends the same sale in both formats and asserts nothing is written twice.

The statement has **no ticker column**, only 股名 — the one place in the system where a name
is turned into a code. `AssetSchema.codeForName` looks it up in **the exchange name lists
first** (`StockPrice.listedNames` — TWSE 上市 *and* TPEx 上櫃, the same 簡稱 the broker prints), and
only falls back to 持倉's names when the lists can't be fetched. ⚠️ The TPEx half is not optional:
on 2026-10-12 the first 上櫃 buy (00679B) failed to import with 「對不到名稱」 — only TWSE was
fetched, and 持倉 had no row for a code being bought for the first time. Use TPEx's `tpex_mainboard_quotes`, not
`tpex_mainboard_daily_close_quotes` — the latter includes warrants (4.8MB) and arrived truncated in GAS. Exactly one match or nothing — never fuzzy, since
a wrong guess files the trade against the wrong instrument. A code 持倉 doesn't have yet is
named in the reply so its classification gets filled in. `doPost` routes `message.type === 'document'` straight to `AssetImport.fromUpload()` —
or to `ExpenseImport.fromUpload()` when the name ends in `.xlsx` (see
[記帳 App 匯入](#記帳-app-匯入消費是鏡像不是帳)) —
no ChatBot, no LLM. The file is already structured; handing it to a model only adds a place
for it to go wrong.

- **Only the sell side is imported.** Every row of a realised-P&L report is a matched pair, so
  importing both sides looks right and is wrong: the buy cost is already inside the `期初` row
  that migration seeded from the legacy sheet's total cost. Buys arrive through `recordTrade`
  instead. The rule is simply *buys come from elsewhere; this reads sells*.
- **Realised P&L will not match the broker, by design.** They match lot by lot; this sheet uses
  weighted average. The broker's own figure for each row is written into 備註 so it stays
  recoverable.
- **Unit price is derived**, `(賣出價金 + 手續費 + 交易稅) ÷ 股數`, not the 賣出單價 column.
  That column is rounded, and a few dollars of drift per row compounds into an account balance
  that never reconciles. The displayed price also goes into 備註.
- **Re-sending the same file is safe.** Each row gets a content key
  (`imp:date:code:shares:net`) stored in 備註; rows whose key already exists are skipped and
  counted. That is what makes importing on receipt acceptable without a confirmation step.
- Add `預覽` to the message caption to parse and summarise without writing.

`Telegram.fetchFileText()` does the two-step download (`getFile` → `/file/bot<token>/<path>`)
and falls back from UTF-8 to Big5 when the Chinese headers do not decode. ⚠️ That download URL
contains the bot token; never log it.

## 記帳 App 匯入：消費是鏡像，不是帳

主人在 Telegram 傳記帳 App 匯出的 `.xlsx` → `ExpenseImport.run()` → `消費` 分頁。三張分頁
（`消費` / `分類對照` / `匯入紀錄`）定義在 `AssetSchema.TABS`；第一次匯入時由
`AssetSchema.ensureTab()` 自己建，`分類對照` 的預設值是那裡的 `seed`，只在剛建表時寫一次。

- **不入帳。** 不寫 `交易`、不動帳戶餘額、不呼叫 `Utils.noteLedgerWrite()`。現金餘額靠
  `交易` 的「調整」對帳，消費再扣一次就是算兩次。配息、買股、薪資兩邊都有記，`消費` 照樣
  保留（鏡像要完整），由 `分類對照` 標成不計入支出 —— **不要**跟 `交易` 做比對或合併。
- **整張覆寫，以 App 為準。** 每一筆有穩定的 `source_uid`，每次匯出都是全部歷史，所以 App
  端的修改與刪除自然同步。跟現有資料比對只為了回報新增／更新／刪除幾筆。`_Manifest` 的
  `scope` 不是全量時改成只新增與更新，不刪除。
- **xlsx 自己解，不經 Drive 轉檔。** 規格書原本寫用 Drive 進階服務轉成暫存 Google Sheet；
  沒有照做，因為那要新增 Drive 的 oauthScope —— 新權限授權前整個 webhook 部署都會停擺，而
  pre-push hook 推完就 deploy。轉檔還會讓 Sheets 重新猜型別（文字的「2026-10-17」「11:54」
  變日期與時刻），也得清暫存檔。`Utilities.unzip` + 讀 XML，App 寫什麼就讀到什麼。
- **重複與舊檔。** Telegram 重送同一個 update 已經被 `doPost` 的 CacheService 擋掉；主人
  自己重傳，靠 `匯入紀錄` 的 `export_id` + script lock。比上次成功匯入還舊的匯出檔一律拒絕：
  整張覆寫時舊檔會把新紀錄刪掉。規格書的「處理中」列沒有做 —— 上面兩層已經涵蓋，多一個
  狀態還得處理逾時。同一份再傳時不重匯，但會照現在的 `分類對照` 重新分類。
- **分類對照分兩層比**：`收支|分類|子分類`（子分類有填的列）先，`收支|分類`（子分類空白）後，
  都沒有才是「未分類」。「支出／其他」底下混了裝修、旅遊、所得稅、保單、自動加值，只看分類
  的話全部算生活支出。一次性支出計入支出，但回覆的「本月生活支出」不含它，另外列。
- **改了對照表 → `ExpenseImport.remap()`**（「重新分類」、`/reclassify`、DevTools 的
  `remapExpenseCategories()`）：只改 `消費` 的 `分析類型`、`計入支出` 兩欄，不寫 `匯入紀錄`。
- ⚠️ **`分類對照` 是輸入層，標題列對不上時 `ensureTab` 會丟例外**（不替人搬欄位）。
  2026-10-18 在中間插了「子分類」欄，所以線上的舊四欄表由 `migrateMapping()` 在 `ensureTab`
  之前自己插欄、補預設的子分類列 —— **只在還沒有子分類欄時做一次**，主人之後刪掉的列不會被
  補回來。之後再改這張表的欄位，也要走同樣的路，不然每一次匯入都會失敗。
- **全有或全無。** `parse()` 是純函式，格式（`format_id`、`schema_version`、筆數、必要欄位、
  每一列的日期與金額）全部驗過才拿鎖寫入。`schema_version` 不是 7 就整批拒絕：App 改版可能
  改了欄位，寧可不匯也不要默默寫錯。
- **文字欄一定要是純文字格式**（`textColumns`）。子分類「7-11」、備註「3/4」寫進自動格式的
  欄會變成日期。`writeBlockByName` 對每次寫入的範圍設格式，因為建表時設的蓋不到後來補的列；
  它也會自己補列（`getRange` 超出表格會丟例外），並且先寫新資料再清尾巴。
- **日期寫 `yyyy-MM-dd` 字串**，由 Sheets 轉成日期值，跟 `交易` 一樣 —— 不在 JS 裡組 `Date`。
  用 App 給的當地 `日期`，不要從 `occurred_at_utc` 換算。

本機測試讀 `budget_fixture.data`（真的匯出檔，`*.data` 不進版控）；沒有這個檔就只跑合成的
匯出檔。`Diag` 的 `what=log&tag=ExpenseImport` 看每次匯入的紀錄。

## No real figures in git

**The owner's actual asset figures must never reach GitHub.** Pushing them to Apps Script is
fine — that is the owner's own project and where the data lives anyway. The repo is the line.

- Test fixtures pulled from the real spreadsheets live in `*.data`, which `.gitignore`
  excludes. `legacy_fixture.data` is regenerated by dumping the sheets, not by hand;
  `budget_fixture.data` is a budget-app export copied as-is.
- Test files **are** committed, so they must contain no balances, share counts, costs or
  totals. Derive every expected value from the fixture at runtime (`EXP`, `HOLD`, `H0` in
  `test_asset.cjs`). Synthetic numbers
  invented by a test are fine.
- The same applies to docs. Describe *what* is reconciled, not the amounts.
- Tickers, account names and sheet layout are not covered by this — they do not disclose
  how much anything is worth.

## Configuration

All secrets are stored in GAS **Script Properties** (not in code):

| Property Key | Purpose |
|---|---|
| `LINE_API_KEY` | LINE channel access token (optional if using Telegram) |
| `TELEGRAM_API_KEY` | Telegram bot token from @BotFather (optional if using LINE) |
| `SHEET_ID` | Google Sheet ID |
| `ADMIN_STRING` | Comma-separated master userIds (see below) |
| `DASHBOARD_URL` | `/dev` URL of the browser dashboard, returned by `/dashboard` outside Telegram |
| `GEMINI_API_KEY` | Gemini API key (optional if using NVIDIA) |
| `NVIDIA_API_KEY` | NVIDIA NIM API key (optional if using Gemini) |
| `DIAG_KEY` | Key for the read-only diagnostics endpoint (optional — unset or under 16 chars disables it) |
| `AI_PROVIDER` | `GEMINI` or `NVIDIA` (optional — unset means NVIDIA) |
| `DEBUG_MODE` | `false` stops `Logger.ai` writing each LLM request/response to consolelog (optional — unset means on) |

## First-Time Setup

1. Run `setup()` in GAS to verify all sheets exist and properties are set
2. Run `setupAllTriggers()` once to register every trigger in `Cron.SCHEDULE`
3. Point the platform at the fixed deployment URL ending in `/exec`:
   - **Telegram** — run `setupTelegramWebhook()` in the GAS editor (registers the webhook via the Bot API)
   - **LINE** — paste the `/exec` URL into the LINE Developers console

`ADMIN_STRING` holds the allowlist of master userIds, comma-separated. Telegram IDs are stored with a
`TELEGRAM:` prefix (e.g. `TELEGRAM:123456789`); LINE IDs are stored bare. That prefix is also how
`MessagingServiceFactory.push()` decides which platform to send a proactive message on, so per-user
history and scheduled pushes keep working with both platforms registered at once.
