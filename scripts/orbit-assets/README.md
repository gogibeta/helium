# Helium Orbit — Extension Control

**Every extension. One switch.**

Version 1.0.3 · Manifest V3 · Zero network · Permissions: `management`, `alarms`, `storage` only

Orbit lists **every** extension in the profile — wallets, password
managers, blockers, everything — and lets you start and stop each one from
a single popup. Heavy extensions run only when you want them to and sit at
**0 MB RAM** the rest of the time.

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

- Permissions are exactly **`management`** (list/start/stop extensions),
  **`alarms`** (auto-stop timers), and **`storage`** (your modes/timers,
  stored locally). No host permissions, no optional permissions, no
  content scripts, no tab/scripting access.
- **Zero network.** Content Security Policy:
  `default-src 'self'; connect-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' chrome: data:; object-src 'none'`
  (`chrome:` exists only so other extensions' icons can be displayed.)
  No fetch/XHR/WebSocket, no external URLs, no libraries, no build step,
  no dynamic code execution, no analytics. Everything stays on the device.
- Extension names/descriptions are untrusted text and are rendered with
  `textContent` only — never as markup — so a malicious extension name
  cannot inject HTML into Orbit.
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
- No in-use detection (see the timer caveat above). Orbit only knows
  on/off, by design.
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
| uBlock/content blocker has no working switch | By design — component extensions are Always On. |

---

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | MV3 manifest: popup, service worker, icons, CSP, the three permissions. |
| `popup.html` / `popup.css` / `popup.js` | ~400px popup UI, dark/light via `prefers-color-scheme`, keyboard-focus preserving, reduced-motion aware. |
| `background.js` | Service worker: arms/fires auto-stop alarms (re-checking mode + deadline), reconciles on install/startup, runs bulk Start/Stop All, cleans state on stop/uninstall. |
| `shared.js` | Storage schema and mode/timer helpers shared by popup and worker; sanitizes stored state; serializes read-modify-write. |
| `icons/icon{16,32,48,128}.png` | Locally generated orbit icons. |
| `README.md` | This file. |

## Size, RAM, and security (measured)

- **Small:** the whole extension ZIP is under 30 KB. Icons are
  palette-optimized PNGs at exactly 16/32/48/128 px; there are no
  frameworks, fonts, images, or dependencies — plain HTML/CSS/JS.
- **Low RAM:** the background service worker is event-driven only
  (management/alarm/message events) and idle-terminates like any MV3
  worker; there are no polling timers in the background. The popup's
  1-second countdown interval runs only while a countdown is actually
  visible, icons lazy-load, and the list renders in one fragment.
  Stopped extensions use 0 MB because the browser fully unloads them.
- **Security:** permissions are exactly `management`, `alarms`, `storage`.
  No host permissions, no content scripts, no tab/page access. CSP is
  `connect-src 'none'` with `default-src 'self'`; there is no
  fetch/XHR/WebSocket/eval/`innerHTML` anywhere, extension names render
  via `textContent`, icon URLs are allow-listed to
  `chrome-extension:`/`chrome://extension-icon/`/`data:image/`, runtime
  messages are accepted only from Orbit's own popup and re-validated in
  the worker, and stored state is sanitized before use. A CI lint
  enforces this contract on every build.

## Changelog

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
