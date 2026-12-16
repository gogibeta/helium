# Helium Orbit — Extension Control

**Every extension. One switch.**

Orbit is a small Manifest V3 extension bundled with the Helium Windows fork
(it is also shipped as a standalone ZIP fallback). It lists **every**
extension in the profile — not just wallets — and lets you start and stop
each one from a single popup, so heavy extensions only run when you want
them to and sit at 0 MB the rest of the time.

## What it does

- **All extensions, one list.** Search, plus filter chips: All, Running,
  Stopped, Always-On, On-Demand. Counts in the header.
- **Start / Stop per extension**, with a switch on every row.
- **Start All / Stop All.** Stop All never touches Always-Run extensions or
  locked Always-On ones.
- **Locked extensions are shown, not hidden.** Built-in component
  extensions (for example the bundled content blocker), policy-installed
  extensions, and anything else the browser refuses to disable appear as
  **Always On** with an explanation, and their switch is disabled.
- **Three modes per extension**, stored locally:
  - **Normal** — manual start/stop, nothing automatic.
  - **Always Run** — pinned on. Excluded from Stop All, never
    auto-stopped, started when the browser opens, and if Orbit finds it
    stopped the popup offers to start it (choosing Always Run in the popup
    starts it immediately).
  - **On-Demand** — stays stopped until you press Start. Optional
    auto-stop timer: Off, 10, 15, 30, or 60 minutes. The popup shows a
    live countdown with a **+15m** extend button. A manual Stop or a mode
    change cancels the timer.
- **Status badges**: Running, Stopped — 0 MB, Always On, Always Run,
  On-Demand.

## Honest limitations

Orbit talks only to the `chrome.management` API, which can say whether an
extension is on or off and nothing more. Within that contract:

- Orbit **cannot see tabs, pages, hosts, or activity** inside other
  extensions — that would need tab/host/scripting permissions, which Orbit
  deliberately does not request. So there is no "in use right now"
  detection: an On-Demand timer stops its extension when time runs out
  even if it was used a second ago. Use the +15m extend button, or pick a
  longer timer.
- Always-Run extensions are never auto-stopped, and manual Stop always
  works (including on Always-Run and On-Demand extensions; Orbit respects
  a manual stop of an Always-Run extension until the next browser start
  or until you press Start in the popup).
- Starting an extension can be refused by the browser when it needs a
  user confirmation, for example after a permissions increase. Orbit
  surfaces that error in the popup; pressing Start there is the approval
  path. The background worker cannot show that prompt.
- Themes and apps are not listed, and Orbit does not list itself.
- Auto-stop uses `chrome.alarms`, so timing follows the browser's alarm
  scheduling and can land a little after the exact deadline if the
  browser is busy or was closed; overdue timers are reconciled on the
  next browser start.

## Security contract

Orbit is built to be auditable at a glance:

- Permissions are exactly `management`, `alarms`, and `storage`. No host
  permissions, no optional permissions, no content scripts, no tab or
  scripting access.
- Content Security Policy for extension pages:
  `default-src 'self'; connect-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' chrome: data:; object-src 'none'`
  (`chrome:` is only so other extensions' icons can be shown.)
- Vanilla JavaScript, no libraries, no build step. No network requests of
  any kind, no external URLs anywhere in the code, no dynamic code
  execution. Extension names/descriptions are rendered as text, never as
  markup.
- Icons are local PNGs generated programmatically (orbit rings); there
  are no external assets.
- The manifest intentionally has no `key` field; the component-extension
  wiring in the Helium build assigns Orbit's identity.
- All state (modes, deadlines) stays in `chrome.storage.local` on the
  device.

The contract is enforced by the lint script (see below), which fails on
any extra permission, host permission, content script, CSP change,
external URL, network/dynamic-code API, inline script, or missing file.

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | MV3 manifest: popup, service worker, icons, CSP, the three permissions. |
| `popup.html` / `popup.css` / `popup.js` | The ~400px popup UI. Dark and light via `prefers-color-scheme`. |
| `background.js` | Service worker: arms auto-stop alarms, fires them after re-checking mode and deadline, reconciles on install/startup. |
| `shared.js` | Storage schema and mode/timer helpers shared by popup and background. |
| `icons/icon{16,32,48,128}.png` | Locally generated orbit icons. |

## Lint and packaging

From the `helium-windows` repo root:

```sh
python3 scripts/lint_orbit_extension.py
python3 scripts/lint_orbit_extension.py --zip-out helium-orbit.zip
```

The lint validates the manifest contract, greps the code for forbidden
patterns, checks the icon PNGs, and exits nonzero on any violation.
`--zip-out` additionally writes a deterministic ZIP (sorted entries, fixed
timestamps) suitable for the release fallback, and prints its SHA-256.
`--dir PATH` lints a copy of the extension elsewhere.

## Trying it unpacked

Open the browser's extensions page, enable Developer mode, choose
"Load unpacked", and select this folder.
