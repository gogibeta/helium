# Helium Orbit — Extension Control

**Every extension. One switch.**

Version 1.2.0 · Manifest V3 · Zero network · Permissions: `management`, `alarms`, `storage` (plus optional `tabs` + `system.memory`, only if you enable Tabs & RAM)

Orbit lists **every** extension in the profile — wallets, password
managers, blockers, everything — and lets you start and stop each one from
a single popup. Heavy extensions run only when you want them to and sit at
**0 MB RAM** the rest of the time.

Since 1.1.0 it also has a **Tabs & RAM** view: hibernate inactive tabs
(automatically after an idle time you choose, or manually), see live
system RAM, free RAM in one click, and get a **Recommended to free**
list — duplicates, heavy idle sites, long-idle tabs, and long-running
On-Demand extensions, each with its reason — to free one by one, only
the recommended set, or everything. That view needs two extra
permissions, which Orbit only asks for when you turn it on (details
below); extension control works without them, exactly as before.

Orbit ships in two forms:

1. **Built into the Helium Windows fork** as a component extension (like
   the bundled content blocker): it appears automatically in **every**
   profile, one copy inside the browser, nothing to install per profile.
2. **This standalone ZIP**, for stock/official Helium: you load it unpacked
   manually, **per profile**. With many profiles (e.g. 37), prefer the
   fork form; use this ZIP to test Orbit in your main profile first.

---

## Install (standalone ZIP, official Helium)

1. Download `helium-orbit-extension.zip` and **extract it** to a folder you
   will keep (for example `Documents\helium-orbit`). Do not delete the
   folder afterwards — the browser loads the extension from it.
2. In Helium, open `helium://extensions`.
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the extracted folder (the one
   containing `manifest.json`).
5. Pin Orbit: click the puzzle-piece/extensions button in the toolbar and
   pin **Helium Orbit — Extension Control** so its icon stays visible.
6. Repeat in each profile where you want it (standalone form only). Your
   mode/timer settings are stored **per profile**, separately.

Helium may show a "developer mode extensions" reminder on startup. That is
normal for unpacked extensions. The fork's built-in form has no such
reminder and needs no Developer mode.

### Update (standalone)

Extract the new ZIP over the same folder, then on `helium://extensions`
click Orbit's reload (↻) button. Settings survive.

### Uninstall (standalone)

On `helium://extensions`, click **Remove** on Orbit. This deletes Orbit's
stored modes/timers for that profile. Extensions Orbit had stopped stay
stopped until you turn them back on yourself — check the list before
removing if that matters.

---

## Using Orbit

Click the Orbit toolbar icon. You get:

- **Header counts** — total / running / stopped in this profile.
- **Search** — matches name, description, and extension ID.
- **Filter chips** — All, Running, Stopped, Always-On, On-Demand, each
  with a live count.
- **Start All / Stop All** — bulk control (details below).
- **One row per extension**: icon, name, version, description, status
  badges, mode controls, and a Start/Stop switch.

### Status badges

| Badge | Meaning |
| --- | --- |
| **Running** | Extension is on and using RAM/CPU. |
| **Stopped — 0 MB** | Extension is fully off: no process, no page injection, no RAM. |
| **Always On** | Locked by the browser (built-in component or policy-installed). Cannot be turned off here; switch is disabled with an explanation. |
| **Always Run** | You pinned it on (mode below). |
| **On-Demand** | You set it to run only when started (mode below). |
| **Bundled with Helium / Managed by policy / Developer / Sideloaded** | Where the extension came from. |

### The three modes (per extension)

Set with the dropdown on each row. Stored locally in the profile.

- **Normal** (default) — manual Start/Stop only. Nothing automatic.
- **Always Run** — pinned on:
  - Excluded from **Stop All**; never auto-stopped by a timer.
  - Choosing Always Run starts it immediately.
  - Started automatically when the browser opens.
  - If Orbit finds it stopped, a banner offers **Start it / Start them**.
  - Manual Stop still works and is respected until the next browser start
    or until you press Start — Orbit never fights you.
- **On-Demand** — stays stopped (0 MB) until you press **Start**:
  - Optional **auto-stop timer**: Off, 10, 15, 30, or 60 minutes. The
    countdown starts when the extension starts (however it was started —
    Orbit switch, Start All, or the extensions page).
  - The row shows a live **"Stops in m:ss"** countdown and a **+15m**
    button to extend.
  - Changing the timer length restarts the countdown from now.
  - Manual Stop, switching mode, or turning the timer Off cancels the
    countdown.
  - **In-use caveat:** Orbit cannot see tabs, pages, or activity inside
    other extensions (that would need tab/host permissions it deliberately
    does not request). A timer therefore stops its extension when time
    runs out **even if it was just used** — e.g. mid-login with a wallet.
    Use +15m, a longer timer, or Always Run for anything you cannot have
    interrupted.

### Start All / Stop All

- **Stop All** stops every running extension **except** Always-Run and
  locked Always-On ones.
- **Start All** starts every stopped, non-locked extension — including
  On-Demand ones (their timers arm as usual). If you keep something
  On-Demand specifically to stay off, do not use Start All blindly.
- Bulk runs execute in Orbit's background worker, so **closing the popup
  does not abandon the run half-way**. Reopen Orbit to see the result;
  failures are reported in the popup.
- Starting can be refused by the browser when an extension needs your
  confirmation (for example it asked for new permissions). Orbit reports
  which ones failed; press Start on that row to review and approve.

---

### Tabs & RAM view (1.1.0)

Switch with the **Extensions | Tabs & RAM** control at the top.

**Enabling it.** The first time, the view explains itself and shows an
**Enable Tabs & RAM** button. Pressing it makes the browser ask for two
optional permissions:

- `tabs` — list this profile's tabs (titles/URLs, read **locally on this
  device**) and hibernate them. The browser's own prompt may describe
  this as reading browsing history; Orbit uses it only to list/hibernate
  tabs, to remember when each tab was last active, and to spot useless
  tabs for the recommendations below (duplicates need URL comparison,
  heavy-site detection needs the domain). Titles/URLs are compared in
  memory in the popup/worker only — never stored, never sent.
- `system.memory` — read total/available system RAM for the dashboard
  and the Free RAM before/after figures.

Zero network still applies: nothing is sent anywhere, ever. If you
decline, extension control keeps working and this view stays off. You
can revoke the permissions any time in the browser's extension settings
(Orbit's details page); revoking `tabs` also switches automatic
hibernation off, so re-granting later never silently resumes discarding
tabs.

**Dashboard.** System RAM used/total with a flat bar, tab counts
(total / active / hibernated), extension counts (running / stopped), a
Refresh button, and auto-refresh every 5 seconds **only while the popup
is open** on this view. Per-profile and per-tab RAM are **not exposed by
the browser API** to normal extensions, so Orbit says exactly that
instead of inventing a per-tab MB number. (If a browser happens to
expose the dev-channel `chrome.processes` API at runtime, Orbit shows
its whole-browser process total, labelled as such — never per-profile.)

**Tab list.** Every tab in this profile: title, domain, state
(Active / Inactive / Hibernated, plus Pinned / Playing audio), minutes
since last active, and a **Hibernate** button. Hibernating uses the
browser's own tab discard: the tab stays in the strip and reloads when
clicked. Tabs whose favicon is only available as a remote URL show a
letter tile instead — fetching remote favicons would break zero-network.

**Automatic hibernation.** Toggle it on, set the idle time (default
**60 minutes**, adjustable **1–1440**), and optionally include pinned
tabs (excluded by default). A periodic alarm (every
min(idle time, 5) minutes (every minute in Aggressive mode); no polling, the worker idle-terminates
between checks) discards tabs idle past your limit. **Never**
hibernated: the active tab, tabs playing audio, pinned tabs (unless you
opt in), whitelisted sites (below), internal/extension pages, tabs the
browser protects, and any tab used in the last minute. Orbit tracks
last-active times from tab activation events, stored locally per
profile; tabs already open when you enable it get a full idle period
first (or their browser-reported last-accessed time), never an instant
discard.

**Aggressive mode (optional preset).** Turning it on sets the idle time
to **15 minutes** (still editable afterwards), hibernates heavy-site
and duplicate tabs after only **5 minutes** idle, and enforces a
**tab limit** (default **20**, adjustable **5–500**): while more live
tabs than the limit are open, the oldest eligible inactive tabs are
hibernated first. All protections above still apply. A hibernated
(discarded) tab's renderer is unloaded by the browser, so it uses
~no RAM and no CPU until you click it, when the browser reloads it.
Orbit never wakes a hibernated tab itself (no reload/activation calls,
no remote favicon fetch).

**Startup hibernation / Lazy Restore (default on, gated).** Chromium
(Brave/Chrome/Edge) progressively reloads up to 20 restored background
tabs on startup — there is no lazy-restore flag, and Memory Saver only
discards later, after inactivity. Orbit counters it: after a **startup
grace** period (default **30 seconds**, adjustable 0/5/15/30/60/120;
Aggressive caps it at 5s) it hibernates restored inactive tabs in
**repeated sweeps for 2 minutes** (every 2s to 30s, then every 10s,
plus tab-created/loaded retries and an alarm backup), because restored
tabs are created and loaded progressively and discarding a still-loading
tab can fail. Excepted: the active, pinned (unless included), audible,
whitelisted, internal, and browser-protected tabs, and any tab you
clicked during the grace period. It only runs while automatic
hibernation is on and the `tabs` permission is granted (the popup says
so plainly if permission is missing). Startup is detected via
`runtime.onStartup` **and** a `storage.session` first-wake marker, so
unpacked/component installs that never see `onStartup` still sweep;
mid-session updates and service-worker restarts never trigger it.
Honest limit: this is *near*-lazy — tabs may partially load during the
grace period before being discarded; only a browser patch (Helium,
Vivaldi) prevents the load entirely.

**Never-hibernate whitelist.** Enter domains (comma/newline separated,
e.g. `example.com, mail.example.org`); subdomains are included.
Whitelisted sites are never hibernated — not automatically, not at
startup, not by Aggressive, Recommended, Free RAM, or the per-tab
button. Input is sanitized (scheme/path/port/`www.` stripped, invalid
entries dropped, max 100 domains) and stored locally.

**Why native discard (research summary).** Chromium/Helium Memory
Saver, Vivaldi hibernation/lazy-load, and OSS Auto Tab Discard all use
the browser's native tab discard: renderer unloaded, tab stays in the
strip at ~zero RAM, reload on click, tabs survive extension removal.
Edge Sleeping Tabs *freezes* instead (timers paused, partial saving,
instant resume) — gentler, but browser-internal, no extension API.
Placeholder-page suspenders (Great/Marvellous Suspender style) rewrite
the tab URL to an extension page: broad page access, placeholder still
costs a renderer, suspended tabs can be lost if the extension is
removed/compromised (original Great Suspender was pulled as malware).
OneTab closes tabs into a stored list, losing strip presence/history.
Orbit = native discard + smart policy (recommendations, Aggressive,
startup, whitelist): most RAM freed, least risk. Sources:
developer.chrome.com/docs/extensions/reference/api/tabs,
support.microsoft.com (Edge Sleeping Tabs),
help.vivaldi.com/desktop/tabs/memory-saver, tooltivity.com (Auto Tab
Discard / Marvellous Suspender / OneTab reviews).

**Form-input limit (honest).** Orbit cannot see unsaved form input —
that would need content scripts / host permissions it deliberately does
not request. A tab with a half-typed form **can** be hibernated once it
passes your idle time. Pin such tabs, whitelist the site, or use a
longer idle time.

**Free RAM (all).** Hibernates every inactive tab (active /
audible / pinned-unless-included protected) **and** stops every running
On-Demand extension (Always-Run and locked extensions untouched, Normal
extensions left alone), then reports how many tabs/extensions it acted
on and system available RAM before → after. The work runs in the
background worker, so closing the popup does not abandon it. Without
the optional permissions, Free RAM still stops On-Demand extensions and
says tabs were skipped.

**Recommended to free (smart list).** Above the hibernation settings,
Orbit lists the items that look useless right now, each with its reason,
ranked worst-first. You choose how much to act on: **Hibernate/Stop**
one item, **Free recommended (N)** for only that set (two-step confirm
showing the count first), or **Free RAM (all)** / **Hibernate all
inactive** for everything. The worker re-computes the list from live
state at execution time — a stale popup list can never act on the wrong
thing — and reports counts plus available RAM before → after.

| Rule | Recommended when | Reason shown |
| --- | --- | --- |
| Duplicate tab | Same page open more than once (URL compared ignoring `www`, fragment, tracking parameters, trailing slash). The most recently used copy is kept; older copies are listed. | Duplicate of a more recently used tab |
| Heavy site idle | Inactive, not audible, idle 15+ minutes on a known heavy site: YouTube, Discord, Twitch, X/Twitter, Facebook, Gmail, Reddit, Instagram, TikTok, Netflix, Notion, Figma. | Heavy site (…) idle X |
| Long idle | Tab idle past your hibernation limit (default 60 min). | Idle X (your limit Y min) |
| Many tabs, one site | More than 5 live tabs on one domain; the oldest inactive ones beyond the newest 5 are listed. | N tabs on domain — beyond the newest 5 |
| On-Demand running long | Running past your idle limit. Start time is observed when the extension starts; a pending auto-stop deadline also implies an approximate start. | On-Demand, running X (past your limit) |
| Wallet-like | Name matches a small wallet list (MetaMask, Rabby, Phantom, Coinbase/Trust/OKX/Bitget Wallet, Backpack, Keplr, Xverse, UniSat, or “wallet”) and it is On-Demand, running 15+ minutes or with unknown start. | Wallet-like On-Demand extension running … |
| On-Demand, start unknown | On-Demand and running, but it was already running before Orbit could observe its start, so no start time is invented. | On-Demand and running; start time unknown … |

**Never recommended:** the active tab, audible tabs, pinned tabs
(unless you included them), whitelisted sites, already-hibernated
tabs, internal pages,
browser-protected tabs, anything used in the last minute, and
Always-Run, Normal, locked/component extensions. Only On-Demand
extensions are ever recommended to stop. An item matching several
rules appears once with all its reasons and ranks higher
(duplicate + heavy + long-idle first).

**Saving estimate (honest).** The list shows an estimate labelled as
such. The stable browser API exposes no per-tab/per-extension RAM, so
normally the estimate is **by count, not MB** — no figure is invented.
If the browser happens to expose the dev-channel `chrome.processes`
API, Orbit sums measured process memory only where a process belongs
to exactly one recommended item (shared renderer processes are left
unattributed rather than overstated) and labels it measured. For exact
per-tab MB, use the browser's own Task Manager: **Shift+Esc**, then
sort by **Memory footprint** (works in Helium/Brave/Chromium) — that
is the inspiration for this list, minus the manual hunting.

**Brave / session-restore note (measured, Brave 1.101.66 /
Chromium 159, 8 GB Linux box, Dec 2026).** One heavy profile alone
(24–25 tabs, 5–6 wallets + Grammarly/Honey/Dark Reader, all tabs
activated) measured **6.0–6.3 GB PSS**; the extensions cost about
**2,716 MB per profile** versus Orbit-only (mostly content-script
inflation inside tab renderers), and extension service workers load
immediately on restore, unused, at roughly **0.35–1.05 GB per
profile** before any tab is touched — which is why On-Demand
stopping matters more than any browser debloat policy (measured
**~0 RAM saving** from Brave debloat policies; see the fork's Brave
debloat guide). Session restore is lazy under memory pressure, but
once RAM is free Brave progressively loads every restored tab in the
background whether used or not, so restored tabs do not stay
unloaded on their own. Hibernated (discarded) tabs are restored as
placeholders and reload only on click. In live Orbit 1.1.0 testing:
manual hibernation of one heavy tab dropped profile PSS by about
**538 MB** in that session (other tabs were also settling, so treat
it as session-level, not per-tab), **Free RAM (all)** — 4 tabs
hibernated + 2 On-Demand wallets stopped — dropped profile PSS
**2,647 → 1,579 MB** with system available RAM **4.9 → 6.0 GB**, and
1-minute auto-hibernation discarded 16 of 28 tabs while pinned and
whitelisted tabs stayed loaded. Startup hibernation exists to counter
the progressive restore load described above; its exact saving
depends on how many restored tabs the browser had already loaded in
the first minute. Windows absolute numbers will differ; the shape
(extension cost dominates, discard frees real RAM, debloat policies
do not) is what transfers.

---

## RAM and disk: what Orbit does and does not fix

- **RAM: yes.** A stopped extension has no background process and injects
  nothing into pages: 0 MB. With many profiles open, stopping heavy
  extensions (wallets, password managers) in profiles where they are idle
  is the single biggest RAM saving available without closing profiles.
- **Disk: no.** Stopping does not delete an extension's stored data.
  Example: Bitwarden installed in 37 profiles keeps its per-profile vault
  cache/storage in all 37 even while stopped (that duplication is where
  gigabytes go). To reclaim disk, **remove** the extension from profiles
  that do not need it — or, in the Helium fork, switch to the built-in
  password manager (no per-profile extension copy or process; password
  database is tiny) and remove Bitwarden.
  - Note: built-in passwords are **per profile** with no cross-profile
    sync, unlike Bitwarden's synced vault. Import (e.g. Bitwarden CSV
    export) into the profiles where you actually need them.
- Orbit itself is tiny (a few JS/HTML/CSS files + icons) and, in fork
  form, exists once inside the browser for all profiles.

---

## Permissions and privacy (security contract)

Orbit is built to be auditable at a glance:

- Base permissions are exactly **`management`** (list/start/stop
  extensions), **`alarms`** (auto-stop + hibernation timers), and
  **`storage`** (your modes/timers/hibernation settings and tab
  last-active times, stored locally). No host permissions, no content
  scripts, no scripting access.
- **Optional permissions (1.1.0): exactly `tabs` + `system.memory`**,
  declared as `optional_permissions` and requested via
  `chrome.permissions.request` only when you press **Enable Tabs & RAM**
  (or turn hibernation on). They are never requested at install or
  startup. Declining or revoking them leaves extension control fully
  working. Tab titles/URLs are read locally to render the list and are
  never stored (only last-active timestamps per tab id) or sent
  anywhere.
- **Component-form note:** in the fork's built-in (component) form,
  optional-permission prompts may behave differently from a normal
  install (component extensions are not user-managed, so the browser
  may refuse or silently deny the request). If that happens, Tabs & RAM
  simply stays in its explained off state and extension control is
  unaffected; a future fork build could grant these two permissions to
  the component copy directly (like its identity key) if live testing
  shows the prompt does not work there.
- **Zero network.** Content Security Policy:
  `default-src 'self'; connect-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' chrome: data:; object-src 'none'`
  (`chrome:` exists only so other extensions' icons can be displayed.)
  No fetch/XHR/WebSocket, no external URLs, no libraries, no build step,
  no dynamic code execution, no analytics. Everything stays on the device.
- Extension names/descriptions and tab titles/URLs are untrusted text
  and are rendered with `textContent` only — never as markup — so a
  malicious extension name or page title cannot inject HTML into Orbit.
  Tag-like text is stripped from displayed names/titles. Icon URLs are
  allow-listed to locally-held schemes (`chrome-extension:`,
  `chrome://extension-icon/`, `data:image/`, `chrome:` favicons);
  remote favicons are never fetched.
- The manifest has no `key` field; in the fork build, component-extension
  wiring assigns Orbit's identity. Loaded unpacked, the browser assigns a
  local ID from the folder path.
- A lint script in the repo enforces this contract (permissions, CSP, no
  network/dynamic-code patterns, icons, deterministic ZIP) and fails the
  build on any violation: `python3 scripts/lint_orbit_extension.py`.

---

## Limitations (honest list)

- Orbit **cannot toggle locked extensions**: built-in component
  extensions (including Orbit itself and the bundled content blocker in
  fork form), policy/force-installed extensions, and anything else the
  browser marks non-disableable. They are shown as Always On with the
  reason, not hidden.
- Orbit does not list itself, themes, or apps — extensions only.
- No in-use detection for extension timers (see the timer caveat
  above). Orbit only knows on/off, by design.
- Tab hibernation cannot see unsaved form input (no content scripts /
  host permissions). Pinned/audible/active/recently-used protections
  plus your idle time are the mitigation; pin tabs with work in them.
- Per-profile / per-tab RAM is not exposed by the browser API. Orbit
  shows system RAM and counts, and says so plainly; it never invents a
  per-tab MB figure. Recommendations are therefore rule-based
  (duplicate/heavy/idle/running-long), not measured per-tab MB; use
  Shift+Esc (Task Manager, sort by Memory footprint) for exact figures.
- Recommendation limits: Orbit cannot see activity inside a tab or
  extension, so a heavy tab you are reading in the background or a
  wallet mid-signing can be recommended once past its idle threshold —
  it is a list you confirm, never an automatic action. Extension
  start times are only known for starts Orbit observed (or implied by
  an auto-stop deadline); older running extensions say “start time
  unknown” instead of guessing.
- Hibernation is per profile (the `tabs` permission sees only this
  profile's tabs) and settings/last-active times are stored per
  profile, like modes/timers.
- Auto-stop uses `chrome.alarms`; timing follows the browser's alarm
  scheduling and can land slightly after the deadline if the browser is
  busy or was closed. Overdue timers are reconciled at next browser start:
  still-running On-Demand extensions past their deadline are stopped then.
- Always-Run auto-start at browser launch can be refused if the browser
  wants a confirmation prompt (permissions increase). The popup banner /
  Start button is the approval path.
- Settings are per profile. There is no sync of modes/timers between
  profiles or devices (that would need network/sync access Orbit refuses).
- Standalone form: manual install per profile, Developer mode required,
  possible startup reminder, folder must stay in place. Fork form removes
  all of that.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Orbit icon missing | Puzzle-piece button → pin Orbit. In fork form, existing profiles may need this one manual pin. |
| "Load unpacked" rejects the folder | Select the folder **containing `manifest.json`**, not the ZIP and not a parent folder. Re-extract if files are missing. |
| Extension won't start | Read Orbit's error message. Usually a permissions-increase approval: press Start on its row and approve, or check `helium://extensions`. |
| Timer stopped something mid-use | Expected without in-use detection. Extend with +15m next time, lengthen the timer, or use Always Run. |
| Always-Run extension found stopped | Banner → **Start it**. If it keeps stopping, check whether something else (policy, another manager extension) is disabling it. |
| Counts/list look stale | Close and reopen the popup; it also live-reloads on extension changes. |
| Orbit row missing from its own list | By design — Orbit never lists itself. |
| Tabs & RAM says permission needed | Press **Enable Tabs & RAM** and accept the browser prompt. If you declined before, press it again. In the fork's built-in form the prompt may not appear (see component-form note) — extension control still works. |
| A tab was hibernated with a half-typed form | Orbit cannot see form input (no page access). Pin such tabs or raise the idle time. The tab reloads on click; unsaved input may be lost. |
| No per-tab RAM numbers | By design — the browser API does not expose them. System RAM + counts are shown instead. |
| uBlock/content blocker has no working switch | By design — component extensions are Always On. |

---

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | MV3 manifest: popup, service worker, icons, CSP, three base permissions + two optional (`tabs`, `system.memory`). |
| `popup.html` / `popup.css` / `popup.js` | ~400px popup UI (Extensions + Tabs & RAM views), dark/light via `prefers-color-scheme`, flat/no gradients, keyboard-focus preserving, reduced-motion aware. |
| `background.js` | Service worker: arms/fires auto-stop alarms (re-checking mode + deadline), reconciles on install/startup, runs bulk Start/Stop All, tracks tab activity + hibernation alarm, runs manual hibernate/Free RAM, cleans state on stop/uninstall. |
| `shared.js` | Storage schema, mode/timer + hibernation eligibility/settings, optional-permission and RAM helpers shared by popup and worker; sanitizes stored state; serializes read-modify-write. |
| `icons/icon{16,32,48,128}.png` | Locally generated orbit icons. |
| `README.md` | This file. |

## Size, RAM, and security (measured)

- **Small:** the whole extension ZIP is about 57 KB (1.1.0 with
  Aggressive/startup/whitelist; 1.0.3 was 28,885 bytes — the growth
  is the Tabs & RAM + recommendations + aggressive code and this
  README, which alone is ~13 KB of the ZIP compressed). Comments are
  trimmed, there is no dead CSS, icons are palette PNGs, and there
  are zero dependencies; getting under ~40 KB would require deleting
  this README or minifying the code into unreadability, both of
  which would hurt auditability more than the bytes are worth.
  Icons are
  palette-optimized PNGs at exactly 16/32/48/128 px; there are no
  frameworks, fonts, images, or dependencies — plain HTML/CSS/JS.
- **Language: vanilla JS, deliberately (WASM measured and rejected).**
  Browser extensions run JS; Orbit's work is DOM + `chrome.*` APIs +
  small string/list logic over tens of tabs, with no heavy compute.
  Rust/Zig-to-WASM was benchmarked (Orbit-like scoring kernel, Node):
  WASM was ~4.5× faster on the pure numeric kernel but the absolute
  saving was ~8 µs per 100-tab run, while one cold
  compile+instantiate cost 0.18–0.23 ms — and the MV3 worker
  idle-terminates / the popup is recreated per open, so that cold cost
  is paid constantly. WASM also cannot touch DOM/`chrome.*` (JS glue
  and string marshalling stay), adds ≥64 KiB linear memory plus module
  and glue to the ZIP, ships as an unauditable binary blob, and would
  force weakening the CSP with `'wasm-unsafe-eval'`. Lean JS + alarms
  + idle-terminating worker + capped/fragment list rendering is the
  fastest, lowest-RAM, smallest option for this workload. The lint
  forbids `WebAssembly`/`wasm-unsafe-eval` so this stays decided.
  Frameworks/tooling were measured the same way (same 100-row list
  app, minified+gzip): vanilla 258 B, Preact 4.8 KB, Lit 5.9 KB,
  Solid 7.7 KB, Alpine 20.0 KB, Vue 22.5 KB, Svelte 24.6 KB,
  React 69.0 KB — every framework adds runtime parse/heap on each
  popup open and none rendered faster than vanilla fragment
  rendering; htmx needs a server (Orbit: zero network); TypeScript
  output is size/RAM-neutral but adds a build step; WXT/Plasmo/CRXJS
  change only developer workflow, not runtime, and would replace
  auditable source with bundled output in the fork. No framework, no
  bundler, no build step.
- **Low RAM:** the background service worker is event-driven only
  (management/alarm/message events, plus tab-activation events when the
  optional permission is granted) and idle-terminates like any MV3
  worker; there are no polling timers in the background — hibernation
  checks ride a periodic alarm. The popup's 1-second countdown interval
  runs only while a countdown is visible, the dashboard's 5-second
  refresh only while the popup is open on that view, icons lazy-load, lists render in one fragment, the tab list is
  render-capped at 50 rows (Show more), and rows use
  `content-visibility` so long lists scroll smoothly. Stopped extensions use 0 MB
  because the browser fully unloads them; hibernated tabs release their
  page memory until clicked.
- **Security:** base permissions are exactly `management`, `alarms`,
  `storage`; optional permissions are exactly `tabs`, `system.memory`,
  requested only on user action. No host permissions, no content
  scripts, no page access. CSP is
  `connect-src 'none'` with `default-src 'self'`; there is no
  fetch/XHR/WebSocket/eval/`innerHTML` anywhere, extension names render
  via `textContent`, icon URLs are allow-listed to
  `chrome-extension:`/`chrome://extension-icon/`/`data:image/`, runtime
  messages are accepted only from Orbit's own popup and re-validated in
  the worker, and stored state is sanitized before use. A CI lint
  enforces this contract on every build.

## Changelog

### 1.2.1 — deep bug audit fixes
- Lazy Restore first-wake detection is now actually called on worker
  wake (it was only wired to install/permission events, so a missed
  `onStartup` still meant no startup sweep); install/update mid-session
  no longer marks a startup window.
- Split storage keys (core/activity/startup) so popup and worker writes
  cannot clobber each other; activity writes are throttled/change-only.
- Discard/stop operations are serialized and re-validated at act time;
  counts never claim another run's discard. Free RAM reports failures.
- Tabs & RAM view needs only the tabs permission (`system.memory` is
  optional for the RAM line). Aggressive limit ignores pinned/internal
  tabs; auto-hibernation skips loading tabs.

### 1.2.0 — Lazy Restore startup sweep + bug hunt
- Fixed startup hibernation never firing in common installs: it relied
  solely on `runtime.onStartup` (unpacked `--load-extension`/CDP and
  component forms may never see it) and a single 1-minute alarm that
  cleared its marker before discarding, so one failed/loading tab or a
  late-created restored tab meant no retry and restored tabs stayed
  loaded for the full idle period.
- Now: session-marker first-wake detection, configurable startup grace
  (default 30s, Aggressive ≤5s), repeated sweeps for 2 minutes with
  discard-while-loading retries, parallel discard batches, explicit
  tab ids only, marker kept until the window ends, permission-missing
  warning in the popup.
- Bug hunt: corrupt/future-dated stored state sanitized (startup marker,
  grace, whitelist), duplicate startup triggers no longer reset the
  used-tab set, settings churn no longer cancels a pending startup
  sweep, tab-id-change-after-discard handled.

### 1.1.0 — tab hibernation + live Tabs & RAM dashboard

- New **Tabs & RAM** view (segmented Extensions | Tabs & RAM, same flat
  design, dark/light, fits the 600px popup): system RAM with flat bar,
  tab/extension counts, per-tab list (title, domain, state, idle time,
  Hibernate button), Refresh + 5s auto-refresh while the popup is open.
- **Tab hibernation**: automatic discard of tabs idle past a
  user-set time (default 60m, 1–1440m), on/off toggle, pinned excluded
  by default (opt-in to include), active/audible/internal/recently-used
  always protected, manual Hibernate per tab and Hibernate-all-inactive.
  Last-active tracking via tab events + local storage, periodic alarm
  check, no polling.
- **Free RAM (all)** one-click: hibernate all inactive tabs + stop
  On-Demand extensions (Always-Run respected), with before/after
  available RAM and counts. Runs in the background worker.
- **Recommended to free**: smart ranked list (duplicate tabs keeping
  the newest copy, heavy sites idle 15m+, tabs idle past your limit,
  beyond-newest-5 per domain, On-Demand extensions running past your
  limit, wallet-like On-Demand at 15m+/unknown start, On-Demand with
  unknown start) with a plain reason per item, per-item Hibernate/Stop,
  **Free recommended (N)** with two-step in-UI confirm, honest
  count-based estimate (measured process MB only where
  `chrome.processes` attribution is exact), and worker-side
  re-validation at execution. Never recommends active/audible/pinned
  (unless included)/discarded/internal tabs or Always-Run/Normal/
  locked extensions.
- **Optional permissions**: `tabs` + `system.memory` are
  `optional_permissions`, requested only when the user enables the
  feature, with plain-language explanation in the UI. Denied/revoked =
  graceful degraded mode; extension control unchanged. Base permissions
  unchanged (`management`, `alarms`, `storage`); zero network and CSP
  unchanged; no content scripts.
- Honest limits stated in UI/README: no per-profile/per-tab RAM API
  (never faked), no unsaved-form detection.
- **Aggressive hibernation**: optional preset (15m idle, heavy/duplicate
  tabs at 5m, live-tab limit default 20 discarding oldest first),
  startup hibernation of restored inactive tabs ~1 minute after launch
  (default on, only while hibernation is enabled; tabs clicked in the
  grace minute are kept), and a never-hibernate domain whitelist
  (subdomains included, sanitized, max 100). Native discard only —
  hibernated tabs use ~no RAM until clicked; Orbit never wakes them.
  Tab list renders capped (50 rows, Show more) with
  `content-visibility` for smooth scrolling with hundreds of tabs.
- Lint contract updated to allow exactly those two optional permissions
  and forbid gradients; mocked-chrome unit tests cover eligibility,
  sanitization, alarm/message handling, Free RAM, and denial paths.

### 1.0.3 — flat redesign, icon fix, heavy-extension RAM test

- Removed all gradients and decorative color: flat solid surfaces, one accent
  color, quiet status text instead of badge pills, no tagline/footer fluff,
  no version numbers in rows.
- Icon fix: extensions with no icon or a broken icon now show a clean
  letter tile, never a broken image or the Orbit logo. Tag-like text in
  extension names is stripped from display.
- Live-tested with 15 real heavy extensions; RAM measured before/after
  Stop All (see release notes / test report).

### 1.0.2 — live-test fixes + size/RAM optimization

Live-tested in Chromium with 7 real extensions (uBlock Origin Lite,
Bitwarden, Dark Reader, Tampermonkey, MetaMask, JSONVue, React Developer
Tools) plus edge-case stubs, in a fix-retest loop.

- **Fixed empty banner/message boxes showing on open** (CSS
  `display:flex` was overriding the `hidden` attribute).
- **Fixed popup layout**: header counts clipped and the popup overflowed
  Chrome's 600px height cap with a horizontal scrollbar. The popup is
  now a compact flex column — header/toolbar/footer fixed, list scrolls.
- **Smaller**: palette-optimized icons (128px icon 15.2 KB → 3.3 KB),
  trimmed code/comments; ZIP shrinks from 45,310 bytes to under 30 KB.
- **Lower RAM**: countdown interval only runs while a countdown is
  visible; lazy/async icon loading; single-fragment list render.
- **Security hardening**: icon URLs allow-listed before use.


### 1.0.1 — bug-fix release

- **Bulk runs survive popup close.** Start All / Stop All previously ran in
  popup JavaScript and were abandoned half-way if the popup closed. They
  now run in the background worker (which re-validates locked/Always-Run
  rules itself), with a popup fallback if the worker is unreachable.
- **Mode/timer/extend controls lock during a toggle or bulk run**, so a
  mode change (e.g. to Always Run) cannot race a Stop All already in
  flight.
- **Stored state is sanitized on load**: malformed modes/deadlines (old
  versions, partial writes, manual edits) are dropped instead of crashing
  the popup/worker or arming bogus alarms.
- **+15m extend no longer arms a phantom timer** if the extension was
  stopped after the popup rendered; it only extends a live countdown.
- **Popup height fits Chrome's 600px cap**: list height reduced so
  header, toolbar, and footer stay visible without scrolling the popup.

### 1.0.0

- Initial release: all-extension list with search/filters/counts,
  Start/Stop per extension, Start All / Stop All (Always-Run and locked
  excluded from Stop All), Normal / Always Run / On-Demand modes,
  auto-stop timers with countdown and +15m extend, locked-extension
  explanations, zero-network security contract with enforcing lint.
