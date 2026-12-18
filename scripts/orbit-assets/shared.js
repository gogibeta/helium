'use strict';

/* Helium Orbit — shared state helpers.
 * Loaded by the background service worker (importScripts) and by the popup
 * (a plain script tag before popup.js). No modules, no network, no DOM here. */

(function (global) {
  var STATE_KEY = 'orbitState';
  /* Split keys: core (modes/deadlines/settings) vs activity (lastActive)
   * vs startup window. Popup and worker are separate contexts with only
   * per-context locks; writing one part can no longer clobber another
   * part changed concurrently in the other context. Legacy single-key
   * state is still read (activity/startup fall back to embedded fields). */
  var LAST_ACTIVE_KEY = 'orbitLastActive';
  var STARTUP_KEY = 'orbitStartup';
  var SEEN_VERSION_KEY = 'orbitSeenVersion';
  var ERROR_KEY = 'orbitLastError';
  var ALARM_PREFIX = 'orbit-autostop:';
  var TIMER_OPTIONS = [0, 10, 15, 30, 60];
  var MODES = ['normal', 'always', 'ondemand'];
  var HIBERNATE_ALARM = 'orbit-hibernate-check';
  var STARTUP_ALARM = 'orbit-startup-discard';
  var OPTIONAL_PERMISSIONS = ['tabs', 'system.memory'];
  var HIBERNATE_DEFAULT_MINUTES = 60;
  var HIBERNATE_MIN_MINUTES = 1;
  var HIBERNATE_MAX_MINUTES = 1440;
  /* A tab activated in the last minute is never auto-hibernated, whatever
   * the configured idle time: protects a tab the user just switched to. */
  var RECENT_PROTECT_MS = 60000;
  var LAST_ACTIVE_MAX_ENTRIES = 2000;
  var LAST_ACTIVE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
  /* Aggressive preset: 15m idle (still user-editable), heavy/duplicate
   * tabs go after 5m, and live tabs past maxTabs are discarded oldest
   * first. Startup discard waits 1 minute (alarm) after browser launch. */
  var AGGRESSIVE_DEFAULT_MINUTES = 15;
  var AGGRESSIVE_EARLY_MINUTES = 5;
  var MAX_TABS_DEFAULT = 20;
  var MAX_TABS_MIN = 5;
  var MAX_TABS_MAX = 500;
  var WHITELIST_MAX = 100;
  /* Startup (lazy-restore) sweep: restored tabs are discarded in repeated
   * sweeps for this long after browser start, because Chromium's restore
   * loader creates/loads them progressively (up to 20 background tabs).
   * Grace = time the user gets to click tabs they want kept; default 30s
   * (alarm floor is 30s, and most restored tabs finish loading inside it,
   * so a shorter default mainly trades user intent for a lower peak).
   * Aggressive mode caps grace at 5s. */
  var STARTUP_WINDOW_MS = 120000;
  var STARTUP_GRACE_DEFAULT_SECONDS = 30;
  var STARTUP_GRACE_OPTIONS = [0, 5, 15, 30, 60, 120];
  var STARTUP_AGGRESSIVE_GRACE_SECONDS = 5;

  /* Recommendation thresholds (see computeRecommendations + README). */
  var HEAVY_IDLE_MINUTES = 15;
  var WALLET_IDLE_MINUTES = 15;
  var SAME_DOMAIN_KEEP = 5;
  /* Small, documented heavy-site list: label + host suffixes. A tab on
   * one of these, inactive and not audible for HEAVY_IDLE_MINUTES, is a
   * hibernation candidate earlier than the general idle threshold. */
  var HEAVY_SITES = [
    { label: 'YouTube', hosts: ['youtube.com', 'youtu.be'] },
    { label: 'Discord', hosts: ['discord.com'] },
    { label: 'Twitch', hosts: ['twitch.tv'] },
    { label: 'X/Twitter', hosts: ['twitter.com', 'x.com'] },
    { label: 'Facebook', hosts: ['facebook.com'] },
    { label: 'Gmail', hosts: ['mail.google.com'] },
    { label: 'Reddit', hosts: ['reddit.com'] },
    { label: 'Instagram', hosts: ['instagram.com'] },
    { label: 'TikTok', hosts: ['tiktok.com'] },
    { label: 'Netflix', hosts: ['netflix.com'] },
    { label: 'Notion', hosts: ['notion.so'] },
    { label: 'Figma', hosts: ['figma.com'] }
  ];
  /* Wallet-like extension names (word match, case-insensitive). Wallets
   * are heavy and only needed at signing time, so a running On-Demand
   * wallet idle/unknown for WALLET_IDLE_MINUTES is a stop candidate. */
  var WALLET_NAME_PATTERN =
    /\b(metamask|rabby|phantom|coinbase wallet|trust wallet|okx wallet|bitget wallet|backpack|keplr|xverse|unisat|wallet)\b/i;

  function defaultHibernate() {
    return {
      enabled: false,
      minutes: HIBERNATE_DEFAULT_MINUTES,
      includePinned: false,
      aggressive: false,
      maxTabs: MAX_TABS_DEFAULT,
      /* Default on, but it only ever acts while hibernation itself is
       * enabled and the tabs permission is granted (see README). */
      startupDiscard: true,
      startupGraceSeconds: STARTUP_GRACE_DEFAULT_SECONDS,
      whitelist: []
    };
  }

  function clampMaxTabs(value) {
    var n = typeof value === 'number' ? value : Number(value);
    if (!isFinite(n)) return MAX_TABS_DEFAULT;
    return Math.max(MAX_TABS_MIN, Math.min(MAX_TABS_MAX, Math.round(n)));
  }

  /* Whitelist input: domains separated by commas/newlines/semicolons/
   * spaces. Scheme, path, port, "*." and "www." are stripped; anything
   * that is not a plain hostname is dropped. Deduped, capped. */
  function sanitizeWhitelist(input) {
    var parts = Array.isArray(input) ? input
      : String(input == null ? '' : input).split(/[\s,;]+/);
    var out = [];
    parts.forEach(function (part) {
      var host = String(part || '').trim().toLowerCase()
        .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
        .split(/[/?#]/)[0].split(':')[0]
        .replace(/^\*\./, '').replace(/^www\./, '').replace(/\.+$/, '');
      if (!host || host.length > 253 || out.indexOf(host) !== -1) return;
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/
          .test(host)) return;
      if (out.length < WHITELIST_MAX) out.push(host);
    });
    return out;
  }

  /* Subdomain match: "example.com" also protects "mail.example.com",
   * but never "notexample.com" or "example.com.evil.test". */
  function isWhitelisted(url, whitelist) {
    var host = domainOf(url).toLowerCase();
    if (!host || !whitelist || !whitelist.length) return false;
    return whitelist.some(function (domain) {
      return host === domain ||
        host.slice(-(domain.length + 1)) === '.' + domain;
    });
  }

  function defaultState() {
    return {
      modes: {}, deadlines: {},
      hibernate: defaultHibernate(), lastActive: {}, extStarted: {},
      startup: null
    };
  }

  function clampHibernateMinutes(value) {
    var n = typeof value === 'number' ? value : Number(value);
    if (!isFinite(n)) return HIBERNATE_DEFAULT_MINUTES;
    n = Math.round(n);
    if (n < HIBERNATE_MIN_MINUTES) return HIBERNATE_MIN_MINUTES;
    if (n > HIBERNATE_MAX_MINUTES) return HIBERNATE_MAX_MINUTES;
    return n;
  }

  function clampStartupGraceSeconds(value) {
    var n = typeof value === 'number' ? value : Number(value);
    if (!isFinite(n)) return STARTUP_GRACE_DEFAULT_SECONDS;
    n = Math.round(n);
    var best = STARTUP_GRACE_OPTIONS[0];
    STARTUP_GRACE_OPTIONS.forEach(function (option) {
      if (Math.abs(option - n) < Math.abs(best - n)) best = option;
    });
    return best;
  }

  /* Effective grace: Aggressive never waits longer than 5s. */
  function startupGraceMs(cfg) {
    var seconds = clampStartupGraceSeconds(
      cfg && cfg.startupGraceSeconds);
    if (cfg && cfg.aggressive) {
      seconds = Math.min(seconds, STARTUP_AGGRESSIVE_GRACE_SECONDS);
    }
    return seconds * 1000;
  }

  function normalizeHibernate(raw) {
    var out = defaultHibernate();
    if (!isPlainObject(raw)) return out;
    out.enabled = raw.enabled === true;
    out.includePinned = raw.includePinned === true;
    out.aggressive = raw.aggressive === true;
    out.startupDiscard = raw.startupDiscard !== false;
    out.startupGraceSeconds =
      clampStartupGraceSeconds(raw.startupGraceSeconds);
    out.minutes = clampHibernateMinutes(raw.minutes);
    out.maxTabs = clampMaxTabs(raw.maxTabs);
    out.whitelist = sanitizeWhitelist(raw.whitelist);
    return out;
  }

  function normalizeLastActive(raw, now) {
    var out = {};
    if (!isPlainObject(raw)) return out;
    var at = typeof now === 'number' ? now : Date.now();
    Object.keys(raw).forEach(function (key) {
      var id = Number(key);
      var when = raw[key];
      if (!Number.isInteger(id) || id <= 0) return;
      if (typeof when !== 'number' || !isFinite(when) || when <= 0) return;
      if (when > at + 60000) return; // clock-skew / corrupt future stamp
      if (at - when > LAST_ACTIVE_MAX_AGE_MS) return;
      out[id] = when;
    });
    return pruneLastActive(out, null, at);
  }

  /* Drop entries for closed tabs (when liveIds is given), stale entries,
   * and anything past the entry cap (newest kept). Returns a new map. */
  function pruneLastActive(map, liveIds, now) {
    var at = typeof now === 'number' ? now : Date.now();
    var live = null;
    if (liveIds) {
      live = {};
      liveIds.forEach(function (id) { live[id] = true; });
    }
    var keys = Object.keys(map || {}).filter(function (key) {
      if (live && !live[key]) return false;
      return at - map[key] <= LAST_ACTIVE_MAX_AGE_MS;
    }).sort(function (a, b) { return map[b] - map[a]; });
    var out = {};
    keys.slice(0, LAST_ACTIVE_MAX_ENTRIES).forEach(function (key) {
      out[key] = map[key];
    });
    return out;
  }

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  /*
   * Stored state is untrusted input (older versions, manual edits, partial
   * writes): keep only well-formed entries so a corrupt value can never
   * crash the popup/worker or arm a bogus alarm.
   */
  function normalizeState(raw) {
    var state = defaultState();
    if (!isPlainObject(raw)) return state;
    if (isPlainObject(raw.modes)) {
      Object.keys(raw.modes).forEach(function (id) {
        var entry = raw.modes[id];
        if (!isPlainObject(entry)) return;
        if (MODES.indexOf(entry.mode) === -1 || entry.mode === 'normal') return;
        var timer = TIMER_OPTIONS.indexOf(entry.timerMinutes) !== -1
          ? entry.timerMinutes
          : 0;
        state.modes[id] = {
          mode: entry.mode,
          timerMinutes: entry.mode === 'ondemand' ? timer : 0
        };
      });
    }
    state.hibernate = normalizeHibernate(raw.hibernate);
    if (isPlainObject(raw.startup) &&
        typeof raw.startup.at === 'number' && raw.startup.at > 0 &&
        Date.now() - raw.startup.at < 10 * 60000 &&
        raw.startup.at <= Date.now() + 60000) {
      state.startup = {
        at: raw.startup.at,
        used: (Array.isArray(raw.startup.used) ? raw.startup.used : [])
          .filter(function (id) { return Number.isInteger(id) && id > 0; })
          .slice(0, 2000),
        discarded: (Number.isInteger(raw.startup.discarded) &&
          raw.startup.discarded > 0) ? raw.startup.discarded : 0
      };
    }
    state.lastActive = normalizeLastActive(raw.lastActive);
    if (isPlainObject(raw.extStarted)) {
      var nowMs = Date.now();
      Object.keys(raw.extStarted).forEach(function (id) {
        var when = raw.extStarted[id];
        var entry = state.modes[id];
        if (typeof when !== 'number' || !isFinite(when) || when <= 0) return;
        if (when > nowMs + 60000) return;
        if (nowMs - when > LAST_ACTIVE_MAX_AGE_MS) return;
        if (!entry || entry.mode !== 'ondemand') return;
        state.extStarted[id] = when;
      });
    }
    if (isPlainObject(raw.deadlines)) {
      Object.keys(raw.deadlines).forEach(function (id) {
        var deadline = raw.deadlines[id];
        var entry = state.modes[id];
        if (typeof deadline === 'number' && isFinite(deadline) &&
            deadline > 0 && entry && entry.mode === 'ondemand' &&
            entry.timerMinutes > 0) {
          state.deadlines[id] = deadline;
        }
      });
    }
    return state;
  }

  function loadState() {
    return chrome.storage.local
      .get([STATE_KEY, LAST_ACTIVE_KEY, STARTUP_KEY])
      .then(function (got) {
        got = got || {};
        var core = isPlainObject(got[STATE_KEY]) ? got[STATE_KEY] : {};
        var raw = {
          modes: core.modes, deadlines: core.deadlines,
          hibernate: core.hibernate, extStarted: core.extStarted,
          lastActive: LAST_ACTIVE_KEY in got
            ? got[LAST_ACTIVE_KEY] : core.lastActive,
          startup: STARTUP_KEY in got ? got[STARTUP_KEY] : core.startup
        };
        return normalizeState(raw);
      });
  }

  /* parts: subset of ['core','lastActive','startup']; default all. */
  function saveState(state, parts) {
    var want = parts || ['core', 'lastActive', 'startup'];
    var payload = {};
    if (want.indexOf('core') !== -1) {
      payload[STATE_KEY] = {
        modes: state.modes, deadlines: state.deadlines,
        hibernate: state.hibernate, extStarted: state.extStarted
      };
    }
    if (want.indexOf('lastActive') !== -1) {
      payload[LAST_ACTIVE_KEY] = state.lastActive;
    }
    if (want.indexOf('startup') !== -1) {
      payload[STARTUP_KEY] = state.startup;
    }
    return chrome.storage.local.set(payload);
  }

  function modeOf(state, id) {
    var entry = state && state.modes ? state.modes[id] : null;
    if (!entry || MODES.indexOf(entry.mode) === -1) {
      return { mode: 'normal', timerMinutes: 0 };
    }
    var timer = TIMER_OPTIONS.indexOf(entry.timerMinutes) !== -1
      ? entry.timerMinutes
      : 0;
    return { mode: entry.mode, timerMinutes: timer };
  }

  function alarmName(id) {
    return ALARM_PREFIX + id;
  }

  function idFromAlarmName(name) {
    if (typeof name !== 'string' || name.indexOf(ALARM_PREFIX) !== 0) return null;
    var id = name.slice(ALARM_PREFIX.length);
    return id ? id : null;
  }

  /* Serialize read-modify-write cycles within this context so a popup click
 * and a storage listener cannot clobber each other. The popup and the
 * service worker are separate contexts, so a cross-context race is still */
  var queue = Promise.resolve();
  function withLock(fn) {
    var run = queue.then(fn, fn);
    queue = run.then(function () {}, function () {});
    return run;
  }

  function ensureDefaults() {
    return withLock(function () {
      return chrome.storage.local
        .get([STATE_KEY, LAST_ACTIVE_KEY, STARTUP_KEY])
        .then(function (got) {
          got = got || {};
          if (!got[STATE_KEY]) return saveState(defaultState());
          /* Migrate legacy embedded activity/startup to split keys
           * before any core-only save can drop them. */
          var core = got[STATE_KEY];
          var parts = [];
          if (!(LAST_ACTIVE_KEY in got) && isPlainObject(core) &&
              core.lastActive) parts.push('lastActive');
          if (!(STARTUP_KEY in got) && isPlainObject(core) &&
              'startup' in core) parts.push('startup');
          if (!parts.length) return null;
          return saveState(normalizeState(core), parts);
        });
    });
  }

  /*
   * Set (or clear) the mode for one extension. Leaving On-Demand, or turning
   * its timer off, cancels any pending auto-stop. Returns the saved entry.
   */
  function setMode(id, mode, timerMinutes) {
    if (MODES.indexOf(mode) === -1) mode = 'normal';
    if (TIMER_OPTIONS.indexOf(timerMinutes) === -1) timerMinutes = 0;
    if (mode !== 'ondemand') timerMinutes = 0;
    return withLock(function () {
      return loadState().then(function (state) {
        if (mode === 'normal') {
          delete state.modes[id];
        } else {
          state.modes[id] = { mode: mode, timerMinutes: timerMinutes };
        }
        var cancel = mode !== 'ondemand' || timerMinutes === 0;
        if (cancel) delete state.deadlines[id];
        if (mode !== 'ondemand') delete state.extStarted[id];
        return saveState(state, ['core']).then(function () {
          if (cancel) return chrome.alarms.clear(alarmName(id));
          return null;
        }).then(function () {
          return { mode: mode, timerMinutes: timerMinutes };
        });
      });
    });
  }

  /* Arm an auto-stop `minutes` from now. With onlyIfNone, an existing future
 * deadline is kept (and its alarm re-asserted) instead of being reset —
 * this is what the background uses when an On-Demand extension starts, so */
  function scheduleAutoStop(id, minutes, onlyIfNone) {
    if (!minutes || minutes <= 0) return Promise.resolve(null);
    return withLock(function () {
      return loadState().then(function (state) {
        var existing = state.deadlines[id];
        var now = Date.now();
        if (onlyIfNone && typeof existing === 'number' && existing > now) {
          return chrome.alarms.create(alarmName(id), { when: existing })
            .then(function () { return existing; });
        }
        var deadline = now + minutes * 60000;
        state.deadlines[id] = deadline;
        return saveState(state, ['core']).then(function () {
          return chrome.alarms.create(alarmName(id), { when: deadline });
        }).then(function () { return deadline; });
      });
    });
  }

  /* Push a pending deadline out by extraMinutes (from the deadline, or from
   * now if it already passed). Resolves to the new deadline. */
  function extendAutoStop(id, extraMinutes) {
    return withLock(function () {
      return loadState().then(function (state) {
        if (typeof state.deadlines[id] !== 'number') return null;
        var now = Date.now();
        var base = Math.max(now, state.deadlines[id]);
        var deadline = base + extraMinutes * 60000;
        state.deadlines[id] = deadline;
        return saveState(state, ['core']).then(function () {
          return chrome.alarms.create(alarmName(id), { when: deadline });
        }).then(function () { return deadline; });
      });
    });
  }

  /* Cancel any pending auto-stop for one extension. Idempotent. */
  function cancelAutoStop(id) {
    return withLock(function () {
      return loadState().then(function (state) {
        if (Object.prototype.hasOwnProperty.call(state.deadlines, id)) {
          delete state.deadlines[id];
          return saveState(state, ['core']);
        }
        return null;
      }).then(function () {
        return chrome.alarms.clear(alarmName(id));
      }).then(function () { return null; });
    });
  }

  /* Forget all Orbit state for an extension that was uninstalled. */
  function forgetExtension(id) {
    return withLock(function () {
      return loadState().then(function (state) {
        delete state.modes[id];
        delete state.deadlines[id];
        delete state.extStarted[id];
        return saveState(state, ['core']);
      }).then(function () {
        return chrome.alarms.clear(alarmName(id));
      }).then(function () { return null; });
    });
  }

  /* Observed start time for a running On-Demand extension, used only by
 * the recommendation engine. Recorded on the real enable transition
 * (background onEnabled); an extension that was already running before */
  function recordExtensionStarted(id, now) {
    if (!id || id === chrome.runtime.id) return Promise.resolve(null);
    return withLock(function () {
      return loadState().then(function (state) {
        if (modeOf(state, id).mode !== 'ondemand') return null;
        state.extStarted[id] = typeof now === 'number' ? now : Date.now();
        return saveState(state, ['core']);
      });
    });
  }

  function clearExtensionStarted(id) {
    return withLock(function () {
      return loadState().then(function (state) {
        if (!Object.prototype.hasOwnProperty.call(state.extStarted, id)) {
          return null;
        }
        delete state.extStarted[id];
        return saveState(state, ['core']);
      });
    });
  }

  /* Drop start stamps for extensions that are gone, stopped, locked, or
   * no longer On-Demand. Never creates stamps (see above). */
  function cleanupExtensionStarts(infos) {
    var byId = {};
    (infos || []).forEach(function (info) { if (info) byId[info.id] = info; });
    return withLock(function () {
      return loadState().then(function (state) {
        var changed = false;
        Object.keys(state.extStarted).forEach(function (id) {
          var info = byId[id];
          if (!info || !info.enabled || !info.mayDisable ||
              modeOf(state, id).mode !== 'ondemand') {
            delete state.extStarted[id];
            changed = true;
          }
        });
        return changed ? saveState(state, ['core']) : null;
      });
    });
  }

  /*
   * Best available start time: the observed stamp, else derived from a
   * pending auto-stop deadline (deadline minus the timer length is when
   * the countdown was armed, i.e. approximately when it started), else
   * null = unknown.
   */
  function extensionStartedAt(info, state) {
    if (state && state.extStarted &&
        typeof state.extStarted[info.id] === 'number') {
      return state.extStarted[info.id];
    }
    var entry = modeOf(state, info.id);
    var deadline = state && state.deadlines
      ? state.deadlines[info.id] : null;
    if (entry.mode === 'ondemand' && entry.timerMinutes > 0 &&
        typeof deadline === 'number') {
      return deadline - entry.timerMinutes * 60000;
    }
    return null;
  }

  /* ---------------- optional permissions ---------------- */

  function hasOptionalPermissions(names) {
    if (!chrome.permissions || !chrome.permissions.contains) {
      return Promise.resolve(false);
    }
    return chrome.permissions.contains({
      permissions: names || OPTIONAL_PERMISSIONS
    }).then(function (granted) { return !!granted; },
            function () { return false; });
  }

  /* Must be called from a user gesture (popup click). Resolves true only
   * when the user grants; denial is a normal result, not an error. */
  function requestOptionalPermissions(names) {
    if (!chrome.permissions || !chrome.permissions.request) {
      return Promise.resolve(false);
    }
    return chrome.permissions.request({
      permissions: names || OPTIONAL_PERMISSIONS
    }).then(function (granted) { return !!granted; },
            function () { return false; });
  }

  /* ---------------- hibernation settings + tab activity ---------------- */

  function setHibernateSettings(partial) {
    return withLock(function () {
      return loadState().then(function (state) {
        var merged = {};
        Object.keys(state.hibernate).forEach(function (key) {
          merged[key] = state.hibernate[key];
        });
        if (partial) {
          Object.keys(partial).forEach(function (key) {
            merged[key] = partial[key];
          });
        }
        var next = normalizeHibernate(merged);
        state.hibernate = next;
        return saveState(state, ['core']).then(function () { return next; });
      });
    });
  }

  function recordTabActive(tabId, now, countsAsStartupUse) {
    if (!Number.isInteger(tabId) || tabId <= 0) return Promise.resolve(null);
    return withLock(function () {
      return loadState().then(function (state) {
        var at = typeof now === 'number' ? now : Date.now();
        /* Tab-update events fire in bursts for the active tab; a stamp
         * under 15s old is fresh enough for idle/protection maths, so
         * skip the storage write (and the cross-context clobber window
         * and storage-listener wake it causes) unless startup-use still
         * needs recording. */
        var prev = state.lastActive[tabId];
        var startupUsePending = countsAsStartupUse !== false &&
          state.startup && at - state.startup.at < STARTUP_WINDOW_MS &&
          state.startup.used.indexOf(tabId) === -1;
        if (typeof prev === 'number' && at - prev < 15000 &&
            at >= prev && !startupUsePending) {
          return null;
        }
        state.lastActive[tabId] = at;
        /* A tab the user actually used after browser startup is never
         * startup-discarded, even if they already switched away.
         * Tab creation (incl. session restore creating every restored
         * tab) is not user use: only activation counts, otherwise
         * startup discard would protect the whole restored session. */
        var parts = ['lastActive'];
        if (startupUsePending) {
          state.startup.used.push(tabId);
          parts.push('startup');
        }
        state.lastActive = pruneLastActive(state.lastActive, null);
        return saveState(state, parts);
      });
    });
  }

  function forgetTab(tabId) {
    return withLock(function () {
      return loadState().then(function (state) {
        if (!Object.prototype.hasOwnProperty.call(state.lastActive, tabId)) {
          return null;
        }
        delete state.lastActive[tabId];
        return saveState(state, ['lastActive']);
      });
    });
  }

  /*
   * Seed last-active stamps for tabs Orbit has not seen activated yet and
   * prune stamps for tabs that no longer exist. A tab's own lastAccessed
   * (when the browser exposes it) is used; otherwise the tab is treated as
   * active now, so enabling hibernation never discards a tab on the spot.
   */
  function seedLastActive(tabs, now) {
    var at = typeof now === 'number' ? now : Date.now();
    return withLock(function () {
      return loadState().then(function (state) {
        var liveIds = [];
        var changed = false;
        (tabs || []).forEach(function (tab) {
          if (!tab || !Number.isInteger(tab.id)) return;
          liveIds.push(tab.id);
          if (typeof state.lastActive[tab.id] !== 'number') {
            state.lastActive[tab.id] =
              (typeof tab.lastAccessed === 'number' &&
               tab.lastAccessed > 0 && tab.lastAccessed <= at)
                ? tab.lastAccessed : at;
            changed = true;
          }
          /* Keep the active tab fresh, but not with a storage write on
           * every dashboard refresh / hibernation check. */
          if (tab.active && at - state.lastActive[tab.id] >= 30000) {
            state.lastActive[tab.id] = at;
            changed = true;
          }
        });
        var pruned = pruneLastActive(state.lastActive, liveIds, at);
        if (Object.keys(pruned).length !==
            Object.keys(state.lastActive).length) changed = true;
        state.lastActive = pruned;
        if (!changed) return state;
        return saveState(state, ['lastActive'])
          .then(function () { return state; });
      });
    });
  }

  function lastActiveOf(tab, state) {
    if (state && state.lastActive &&
        typeof state.lastActive[tab.id] === 'number') {
      return state.lastActive[tab.id];
    }
    if (typeof tab.lastAccessed === 'number' && tab.lastAccessed > 0) {
      return tab.lastAccessed;
    }
    return null;
  }

  /* Older copies of a duplicated page (newest copy kept). Shared by the
   * recommendation engine and aggressive hibernation. */
  function duplicateTabIds(tabs, state) {
    var groups = {};
    (tabs || []).forEach(function (tab) {
      if (!tab || tab.discarded) return;
      var key = normalizeTabUrl(tab.url);
      if (key) (groups[key] = groups[key] || []).push(tab);
    });
    var out = {};
    Object.keys(groups).forEach(function (key) {
      var group = groups[key].slice().sort(function (a, b) {
        if (!!a.active !== !!b.active) return a.active ? -1 : 1;
        var aSince = lastActiveOf(a, state) || 0;
        var bSince = lastActiveOf(b, state) || 0;
        return aSince !== bSince ? bSince - aSince : b.id - a.id;
      });
      group.slice(1).forEach(function (tab) { out[tab.id] = true; });
    });
    return out;
  }

  function idleMsOf(tab, state, at) {
    var since = lastActiveOf(tab, state);
    return typeof since === 'number' ? at - since : null;
  }

  /* Automatic-run selection (pure; protections via tabEligibility).
 * Normal: idle past the configured minutes. Aggressive adds, in
 * priority order: heavy-site and duplicate tabs idle 5m+, then — while */
  function selectAutoDiscardTabs(tabs, state, now) {
    var at = typeof now === 'number' ? now : Date.now();
    var cfg = normalizeHibernate(state && state.hibernate);
    var dupes = cfg.aggressive ? duplicateTabIds(tabs, state) : {};
    var picked = {};
    var out = [];
    function pick(tab, priority) {
      if (!picked[tab.id]) {
        picked[tab.id] = true;
        out.push({ tab: tab, priority: priority,
                   idle: idleMsOf(tab, state, at) || 0 });
      }
    }
    var eligible = (tabs || []).filter(function (tab) {
      var idle = tab && idleMsOf(tab, state, at);
      /* Auto-hibernation never interrupts a loading tab (manual/Free
       * RAM and the startup sweep still can). */
      return tab && tab.status !== 'loading' &&
        idle !== null && idle >= RECENT_PROTECT_MS &&
        tabEligibility(tab, cfg, lastActiveOf(tab, state), at, true).eligible;
    });
    eligible.forEach(function (tab) {
      var idleMin = idleMsOf(tab, state, at) / 60000;
      if (cfg.aggressive && idleMin >= AGGRESSIVE_EARLY_MINUTES &&
          (dupes[tab.id] || heavySiteOf(tab.url))) {
        pick(tab, 0);
      } else if (idleMin >= cfg.minutes) {
        pick(tab, 1);
      }
    });
    if (cfg.aggressive) {
      /* Only tabs that could ever be hibernated count toward the
       * limit: pinned-protected and internal pages must not push
       * ordinary tabs out below the user's limit. */
      var live = (tabs || []).filter(function (tab) {
        return tab && !tab.discarded &&
          /^(https?|file):/i.test(tab.url || '') &&
          !(tab.pinned && !cfg.includePinned);
      }).length;
      var excess = live - cfg.maxTabs - Object.keys(picked).length;
      if (excess > 0) {
        eligible.slice().sort(function (a, b) {
          return idleMsOf(b, state, at) - idleMsOf(a, state, at);
        }).forEach(function (tab) {
          if (excess > 0 && !picked[tab.id]) { pick(tab, 2); excess--; }
        });
      }
    }
    return out.sort(function (a, b) {
      return a.priority - b.priority || b.idle - a.idle;
    }).map(function (entry) { return entry.tab; });
  }

  /* Startup selection (pure): every restored inactive tab except the
 * protected set (active/audible/pinned-unless-included/whitelisted
 * internal/browser-protected) and tabs used since this startup */
  function selectStartupDiscardTabs(tabs, state, now) {
    var cfg = normalizeHibernate(state && state.hibernate);
    if (!cfg.enabled || !cfg.startupDiscard || !state || !state.startup) {
      return [];
    }
    var at = typeof now === 'number' ? now : Date.now();
    return (tabs || []).filter(function (tab) {
      if (!tab || state.startup.used.indexOf(tab.id) !== -1) return false;
      /* Only explicit activation (startup.used) protects a tab here:
       * last-active stamps are also written by restore-time creation
       * and seeding, so trusting them would spare every restored tab. */
      return tabEligibility(tab, cfg, lastActiveOf(tab, state), at, true)
        .eligible;
    });
  }

  /* Discard eligibility. Never: the active tab, an audible tab, an already
 * hibernated tab, a tab the browser marks non-discardable, or an
 * internal/extension page. Pinned tabs only when includePinned is on. */
  function tabEligibility(tab, settings, lastActive, now, ignoreAge) {
    var at = typeof now === 'number' ? now : Date.now();
    var cfg = normalizeHibernate(settings);
    if (!tab || !Number.isInteger(tab.id)) {
      return { eligible: false, reason: 'unknown tab' };
    }
    if (tab.discarded) return { eligible: false, reason: 'already hibernated' };
    if (tab.active) return { eligible: false, reason: 'active tab' };
    if (tab.audible) return { eligible: false, reason: 'playing audio' };
    if (tab.autoDiscardable === false) {
      return { eligible: false, reason: 'browser protects this tab' };
    }
    if (tab.pinned && !cfg.includePinned) {
      return { eligible: false, reason: 'pinned' };
    }
    if (isWhitelisted(tab.url, cfg.whitelist)) {
      return { eligible: false, reason: 'whitelisted site' };
    }
    var url = typeof tab.url === 'string' ? tab.url : '';
    if (!/^(https?|file):/i.test(url)) {
      return { eligible: false, reason: 'internal page' };
    }
    if (!ignoreAge) {
      var since = typeof lastActive === 'number' ? lastActive : null;
      if (since === null) {
        return { eligible: false, reason: 'activity unknown yet' };
      }
      var idleMs = at - since;
      var needed = Math.max(cfg.minutes * 60000, RECENT_PROTECT_MS);
      if (idleMs < needed) return { eligible: false, reason: 'recently used' };
    }
    return { eligible: true, reason: '' };
  }

  function discardOne(tabId) {
    /* Always an explicit id: discard() with no id discards the
     * least-important tab process-wide, possibly in another profile. */
    if (!Number.isInteger(tabId) || tabId <= 0) {
      return Promise.resolve(false);
    }
    return chrome.tabs.discard(tabId).then(function (tab) {
      /* The returned tab may carry a NEW id after discard; only its
       * discarded flag matters, ids are never cached across a discard. */
      return !!(tab && tab.discarded);
    }, function () { return false; });
  }

  /* Re-check the tab at discard time: it may have become active/audible
   * (user clicked it) or already hibernated/gone since selection.
   * Returns 'discarded' | 'failed' | 'skipped' (already done/gone, so
   * counts never claim another path's discard as this run's success). */
  function discardOneChecked(tabId) {
    if (!chrome.tabs || !chrome.tabs.get) {
      return discardOne(tabId).then(function (ok) {
        return ok ? 'discarded' : 'failed';
      });
    }
    return chrome.tabs.get(tabId).then(function (tab) {
      if (!tab || tab.discarded) return 'skipped';
      if (tab.active || tab.audible) return 'failed';
      return discardOne(tabId).then(function (ok) {
        return ok ? 'discarded' : 'failed';
      });
    }, function () { return 'skipped'; });
  }

  /* Small parallel batches: sequential discards let Chromium's restore
   * loader keep loading the rest while Orbit works through the list. */
  function discardTabs(tabs) {
    var discarded = 0;
    var failed = 0;
    var list = (tabs || []).slice();
    function batch() {
      if (!list.length) {
        return Promise.resolve({ discarded: discarded, failed: failed });
      }
      return Promise.all(list.splice(0, 4).map(function (tab) {
        return discardOneChecked(tab.id).then(function (status) {
          if (status === 'discarded') discarded++;
          else if (status === 'failed') failed++;
        });
      })).then(batch);
    }
    return batch();
  }

  /* Serialize whole discard/stop operations within this context so a
   * manual Free RAM racing the timed check (or a second click) cannot
   * double-count the same tabs/extensions. Public wrappers below take
   * this lock; internal impls call each other directly. */
  var opQueue = Promise.resolve();
  function withOpLock(fn) {
    var run = opQueue.then(fn, fn);
    opQueue = run.then(function () {}, function () {});
    return run;
  }

  /* Hibernate tabs. ignoreAge=true is the manual "Hibernate all
 * inactive" / Free RAM path (every eligible tab); false is the timed
 * check (selectAutoDiscardTabs: idle limit, plus aggressive rules). */
  function discardEligibleTabsImpl(ignoreAge, now) {
    var at = typeof now === 'number' ? now : Date.now();
    return hasOptionalPermissions(['tabs']).then(function (granted) {
      if (!granted || !chrome.tabs || !chrome.tabs.query) {
        return { denied: true, discarded: 0, failed: 0, considered: 0 };
      }
      return chrome.tabs.query({}).then(function (tabs) {
        return seedLastActive(tabs, at).then(function (state) {
          var targets = ignoreAge
            ? tabs.filter(function (tab) {
                return tabEligibility(tab, state.hibernate,
                  lastActiveOf(tab, state), at, true).eligible;
              })
            : selectAutoDiscardTabs(tabs, state, at);
          return discardTabs(targets).then(function (result) {
            result.denied = false;
            result.considered = tabs.length;
            return result;
          });
        });
      });
    });
  }

  /* Mark a startup sweep window. Idempotent inside the window: duplicate
   * triggers (onStartup + onInstalled + first-wake check) must not reset
   * the used set or restart the grace clock. */
  function markStartupPending(now) {
    var at = typeof now === 'number' ? now : Date.now();
    return withLock(function () {
      return loadState().then(function (state) {
        if (state.startup && at - state.startup.at < STARTUP_WINDOW_MS &&
            state.startup.at <= at + 60000) {
          return state.startup;
        }
        state.startup = { at: at, used: [], discarded: 0 };
        return saveState(state, ['startup']).then(function () { return state.startup; });
      });
    });
  }

  function clearStartupPending() {
    return withLock(function () {
      return loadState().then(function (state) {
        if (!state.startup) return null;
        state.startup = null;
        return saveState(state, ['startup']);
      });
    });
  }

  /* One startup sweep. Called repeatedly during the window (timers,
   * alarms, tab-created/updated events): Chromium loads restored tabs
   * progressively, discarding a still-loading tab can fail or be undone,
   * and late-created restored tabs appear after the first query — so a
   * single one-shot discard misses tabs. The marker is kept until the
   * window ends; sweeps are idempotent because discarded/used/protected
   * tabs are never re-selected. Before the grace instant this is a no-op
   * (waiting:true) so tabs the user clicks are recorded as used first. */
  function runStartupDiscardImpl(now) {
    var at = typeof now === 'number' ? now : Date.now();
    return hasOptionalPermissions(['tabs']).then(function (granted) {
      if (!granted || !chrome.tabs || !chrome.tabs.query) {
        return { denied: true, discarded: 0, failed: 0, considered: 0,
                 waiting: false, done: false };
      }
      return loadState().then(function (state) {
        if (!state.startup) {
          return { denied: false, discarded: 0, failed: 0, considered: 0,
                   waiting: false, done: true };
        }
        if (at - state.startup.at >= STARTUP_WINDOW_MS) {
          return clearStartupPending().then(function () {
            return { denied: false, discarded: 0, failed: 0,
                     considered: 0, waiting: false, done: true };
          });
        }
        var graceMs = startupGraceMs(state.hibernate);
        if (at - state.startup.at < graceMs) {
          return { denied: false, discarded: 0, failed: 0, considered: 0,
                   waiting: true, done: false,
                   retryInMs: graceMs - (at - state.startup.at) };
        }
        return chrome.tabs.query({}).then(function (tabs) {
          /* Re-read state: a tab activated while the query ran is used. */
          return loadState().then(function (fresh) {
            var targets = selectStartupDiscardTabs(tabs, fresh, at);
            return discardTabs(targets).then(function (result) {
              result.denied = false;
              result.considered = tabs.length;
              result.waiting = false;
              result.done = false;
              if (!result.discarded) return result;
              return withLock(function () {
                return loadState().then(function (latest) {
                  if (latest.startup) {
                    latest.startup.discarded =
                      (latest.startup.discarded || 0) + result.discarded;
                    return saveState(latest, ['startup']);
                  }
                  return null;
                });
              }).then(function () { return result; });
            });
          });
        });
      });
    });
  }

  /* Hibernate one tab by id, re-checking eligibility (manual: age ignored,
   * active/audible/pinned/internal protections still apply). */
  function discardTabByIdImpl(tabId) {
    return hasOptionalPermissions(['tabs']).then(function (granted) {
      if (!granted || !chrome.tabs || !chrome.tabs.get) {
        return { denied: true, discarded: false, reason: 'permission needed' };
      }
      return chrome.tabs.get(tabId).then(function (tab) {
        return loadState().then(function (state) {
          var check = tabEligibility(
            tab, state.hibernate, lastActiveOf(tab, state), Date.now(), true);
          if (!check.eligible) {
            return { denied: false, discarded: false, reason: check.reason };
          }
          return discardOneChecked(tabId).then(function (status) {
            return {
              denied: false, discarded: status === 'discarded',
              reason: status === 'discarded' ? ''
                : status === 'skipped' ? 'already hibernated'
                : 'browser refused'
            };
          });
        });
      }, function () {
        return { denied: false, discarded: false, reason: 'tab is gone' };
      });
    });
  }

  /* ---------------- recommendation engine ----------------
 * Pure classifier: given tabs, extensions, stored state, and now, it
 * returns ranked "useless right now" candidates with a plain reason */

  function formatIdleMinutes(minutes) {
    if (minutes < 60) return minutes + ' min';
    var hours = Math.floor(minutes / 60);
    var rest = minutes % 60;
    return hours + 'h' + (rest ? ' ' + rest + 'm' : '');
  }

  /* Duplicate detection key: scheme-insensitive, www/fragment/tracking
   * parameters removed, remaining parameters sorted, trailing slash
   * trimmed. Returns '' for non-web or unparseable URLs. */
  var urlMemo = {};
  var urlMemoSize = 0;
  function memoUrl(kind, url, compute) {
    if (typeof url !== 'string' || url.length > 1024) return compute(url);
    var key = kind + ':' + url;
    if (Object.prototype.hasOwnProperty.call(urlMemo, key)) {
      return urlMemo[key];
    }
    var value = compute(url);
    if (urlMemoSize >= 1024) { urlMemo = {}; urlMemoSize = 0; }
    urlMemo[key] = value;
    urlMemoSize++;
    return value;
  }

  function normalizeTabUrl(url) {
    return memoUrl('n', url, normalizeTabUrlRaw);
  }

  function normalizeTabUrlRaw(url) {
    if (typeof url !== 'string' || !url) return '';
    var parsed;
    try { parsed = new URL(url); } catch (err) { return ''; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    var host = (parsed.hostname || '').toLowerCase().replace(/^www\./, '');
    if (!host) return '';
    var path = parsed.pathname || '/';
    if (path.length > 1) path = path.replace(/\/+$/, '');
    var params = [];
    parsed.searchParams.forEach(function (value, key) {
      var lower = key.toLowerCase();
      if (lower.indexOf('utm_') === 0 || lower === 'fbclid' ||
          lower === 'gclid' || lower === 'mc_cid' || lower === 'mc_eid') {
        return;
      }
      params.push(key + '=' + value);
    });
    params.sort();
    return host + (parsed.port ? ':' + parsed.port : '') + path +
      (params.length ? '?' + params.join('&') : '');
  }

  function heavySiteOf(url) {
    return memoUrl('h', url, heavySiteOfRaw);
  }

  function heavySiteOfRaw(url) {
    var host = '';
    try { host = (new URL(url).hostname || '').toLowerCase(); }
    catch (err) { return null; }
    host = host.replace(/^www\./, '');
    for (var i = 0; i < HEAVY_SITES.length; i++) {
      var site = HEAVY_SITES[i];
      for (var j = 0; j < site.hosts.length; j++) {
        if (host === site.hosts[j] ||
            host.slice(-(site.hosts[j].length + 1)) === '.' + site.hosts[j]) {
          return site.label;
        }
      }
    }
    return null;
  }

  function isWalletLikeName(name) {
    return typeof name === 'string' && WALLET_NAME_PATTERN.test(name);
  }

  function computeRecommendations(tabs, extensions, state, now, selfId) {
    var at = typeof now === 'number' ? now : Date.now();
    var cfg = normalizeHibernate(state && state.hibernate);
    var safeState = state || defaultState();
    var allTabs = (tabs || []).filter(function (tab) {
      return tab && Number.isInteger(tab.id);
    });
    var byKey = {};

    function tabEntry(tab) {
      var key = 'tab:' + tab.id;
      if (!byKey[key]) {
        byKey[key] = {
          kind: 'tab', id: tab.id, tabId: tab.id, action: 'hibernate',
          title: tab.title || domainOf(tab.url) || 'Untitled tab',
          domain: domainOf(tab.url), reasons: [], score: 0,
          idleMinutes: null
        };
      }
      return byKey[key];
    }
    function addReason(entry, text, weight) {
      if (entry.reasons.indexOf(text) === -1) entry.reasons.push(text);
      entry.score += weight;
    }
    function idleMinutesOf(tab) {
      var since = lastActiveOf(tab, safeState);
      if (typeof since !== 'number' || since > at + 60000) return null;
      return Math.max(0, Math.floor((at - since) / 60000));
    }
    /* Newest first: active tab wins, then last-active, then higher id. */
    function newestFirst(a, b) {
      if (!!a.active !== !!b.active) return a.active ? -1 : 1;
      var aSince = lastActiveOf(a, safeState) || 0;
      var bSince = lastActiveOf(b, safeState) || 0;
      if (aSince !== bSince) return bSince - aSince;
      return b.id - a.id;
    }

    var liveTabs = allTabs.filter(function (tab) { return !tab.discarded; });

    var duplicateIds = duplicateTabIds(liveTabs, safeState);

    var beyondDomainIds = {};
    var domainCounts = {};
    var domainGroups = {};
    liveTabs.forEach(function (tab) {
      var domain = domainOf(tab.url);
      if (!domain) return;
      (domainGroups[domain] = domainGroups[domain] || []).push(tab);
    });
    Object.keys(domainGroups).forEach(function (domain) {
      var group = domainGroups[domain].slice().sort(newestFirst);
      domainCounts[domain] = group.length;
      if (group.length <= SAME_DOMAIN_KEEP) return;
      group.slice(SAME_DOMAIN_KEEP).forEach(function (tab) {
        beyondDomainIds[tab.id] = true;
      });
    });

    var heavyIdleNeeded = Math.min(HEAVY_IDLE_MINUTES, cfg.minutes);
    allTabs.forEach(function (tab) {
      var check = tabEligibility(
        tab, cfg, lastActiveOf(tab, safeState), at, true);
      if (!check.eligible) return;
      var idle = idleMinutesOf(tab);
      /* Used in the last minute: never recommended, whatever the rule. */
      if (idle !== null && idle < 1) return;
      var entry = null;
      function ensure() {
        if (!entry) {
          entry = tabEntry(tab);
          entry.idleMinutes = idle;
        }
        return entry;
      }
      if (duplicateIds[tab.id]) {
        addReason(ensure(),
          'Duplicate of a more recently used tab', 50);
      }
      var heavy = heavySiteOf(tab.url);
      if (heavy && idle !== null && idle >= heavyIdleNeeded) {
        addReason(ensure(),
          'Heavy site (' + heavy + ') idle ' + formatIdleMinutes(idle), 40);
      }
      if (idle !== null && idle >= cfg.minutes) {
        var bonus = Math.min(20, Math.floor(idle / Math.max(1, cfg.minutes)) * 5);
        addReason(ensure(),
          'Idle ' + formatIdleMinutes(idle) +
            ' (your limit ' + cfg.minutes + ' min)', 30 + bonus);
      }
      if (beyondDomainIds[tab.id]) {
        var domain = domainOf(tab.url);
        addReason(ensure(),
          domainCounts[domain] + ' tabs on ' + domain +
            ' — beyond the newest ' + SAME_DOMAIN_KEEP, 25);
      }
    });

    (extensions || []).forEach(function (info) {
      if (!info || info.type !== 'extension' || !info.enabled) return;
      if (!info.mayDisable) return;               // locked / component
      if (info.installType === 'component' ||
          info.installType === 'admin') return;
      if (selfId && info.id === selfId) return;
      if (modeOf(safeState, info.id).mode !== 'ondemand') return;
      var started = extensionStartedAt(info, safeState);
      var runningMinutes = (typeof started === 'number' &&
          started <= at + 60000)
        ? Math.max(0, Math.floor((at - started) / 60000)) : null;
      var wallet = isWalletLikeName(info.name);
      var entry = null;
      function ensureExt() {
        if (!entry) {
          entry = {
            kind: 'extension', id: info.id, extensionId: info.id,
            action: 'stop', title: info.name || info.id, domain: '',
            reasons: [], score: 0, idleMinutes: runningMinutes
          };
          byKey['extension:' + info.id] = entry;
        }
        return entry;
      }
      if (runningMinutes !== null && runningMinutes >= cfg.minutes) {
        addReason(ensureExt(),
          'On-Demand, running ' + formatIdleMinutes(runningMinutes) +
            ' (past your ' + cfg.minutes + ' min limit)', 35);
      }
      if (wallet && (runningMinutes === null ||
          runningMinutes >= WALLET_IDLE_MINUTES)) {
        addReason(ensureExt(),
          'Wallet-like On-Demand extension running ' +
            (runningMinutes === null
              ? 'with unknown start time'
              : formatIdleMinutes(runningMinutes)), 30);
      } else if (runningMinutes === null) {
        addReason(ensureExt(),
          'On-Demand and running; start time unknown ' +
            '(already running before Orbit could track it)', 15);
      }
    });

    var out = Object.keys(byKey).map(function (key) {
      var entry = byKey[key];
      entry.reasonText = entry.reasons.join(' · ');
      return entry;
    }).filter(function (entry) { return entry.reasons.length > 0; });
    out.sort(function (a, b) {
      if (a.score !== b.score) return b.score - a.score;
      var aIdle = a.idleMinutes === null ? -1 : a.idleMinutes;
      var bIdle = b.idleMinutes === null ? -1 : b.idleMinutes;
      if (aIdle !== bIdle) return bIdle - aIdle;
      return String(a.title).localeCompare(String(b.title));
    });
    return out;
  }

  /* Honest saving estimate. Without chrome.processes there is no
 * per-tab/per-extension MB in the stable API, so the estimate is
 * count-based and labelled as such — never a fake MB figure. When */
  function attributeProcessMemory(recommendations, processes) {
    var byKey = {};
    var list = [];
    if (Array.isArray(processes)) list = processes;
    else if (processes && typeof processes === 'object') {
      Object.keys(processes).forEach(function (key) {
        list.push(processes[key]);
      });
    }
    var tabRecs = {};
    var extRecs = {};
    (recommendations || []).forEach(function (rec) {
      if (rec.kind === 'tab') tabRecs[rec.tabId] = rec;
      if (rec.kind === 'extension') extRecs[rec.title] = rec;
    });
    list.forEach(function (proc) {
      if (!proc || typeof proc.privateMemory !== 'number' ||
          proc.privateMemory <= 0 || !Array.isArray(proc.tasks)) return;
      var tabIds = [];
      proc.tasks.forEach(function (task) {
        if (task && Number.isInteger(task.tabId) &&
            tabIds.indexOf(task.tabId) === -1) {
          tabIds.push(task.tabId);
        }
      });
      if (tabIds.length === 1 && tabRecs[tabIds[0]]) {
        var tabKey = 'tab:' + tabIds[0];
        byKey[tabKey] = (byKey[tabKey] || 0) + proc.privateMemory;
        return;
      }
      if (proc.type === 'extension' && proc.tasks.length === 1 &&
          proc.tasks[0] && extRecs[proc.tasks[0].title]) {
        var extKey = 'extension:' + extRecs[proc.tasks[0].title].extensionId;
        byKey[extKey] = (byKey[extKey] || 0) + proc.privateMemory;
      }
    });
    var bytes = 0;
    Object.keys(byKey).forEach(function (key) { bytes += byKey[key]; });
    return {
      byKey: byKey, bytes: bytes,
      attributed: Object.keys(byKey).length,
      total: (recommendations || []).length
    };
  }

  function getRecommendationProcessMemory(recommendations) {
    if (!chrome.processes || !chrome.processes.getProcessInfo) {
      return Promise.resolve(null);
    }
    return new Promise(function (resolve) {
      try {
        chrome.processes.getProcessInfo([], true, function (processes) {
          if (chrome.runtime.lastError || !processes) { resolve(null); return; }
          resolve(attributeProcessMemory(recommendations, processes));
        });
      } catch (err) { resolve(null); }
    });
  }

  function recommendationEstimate(recommendations, attributed) {
    var tabs = 0;
    var extensions = 0;
    (recommendations || []).forEach(function (rec) {
      if (rec.kind === 'tab') tabs++; else extensions++;
    });
    if (attributed && attributed.bytes > 0) {
      return {
        tabs: tabs, extensions: extensions, measuredBytes: attributed.bytes,
        text: 'Estimate: about ' + formatBytes(attributed.bytes) +
          ' measured in processes belonging to ' + attributed.attributed +
          ' of ' + attributed.total + ' recommended item' +
          (attributed.total === 1 ? '' : 's') +
          '; the rest cannot be attributed per item.'
      };
    }
    return {
      tabs: tabs, extensions: extensions, measuredBytes: null,
      text: 'Estimate by count, not MB: ' + tabs + ' tab' +
        (tabs === 1 ? '' : 's') + ' + ' + extensions + ' extension' +
        (extensions === 1 ? '' : 's') +
        '. The browser API does not expose per-tab RAM, so no MB ' +
        'figure is invented.'
    };
  }

  /* Fresh inputs + fresh classification. Execution paths use only this,
   * never a list supplied by the popup. */
  function collectRecommendations(now) {
    var at = typeof now === 'number' ? now : Date.now();
    return hasOptionalPermissions(['tabs']).then(function (granted) {
      var tabsPromise = (granted && chrome.tabs && chrome.tabs.query)
        ? chrome.tabs.query({}) : Promise.resolve([]);
      return tabsPromise.then(function (tabs) {
        var statePromise = granted
          ? seedLastActive(tabs, at) : loadState();
        return statePromise.then(function (state) {
          return chrome.management.getAll().then(function (infos) {
            return {
              tabsDenied: !granted, tabs: tabs, extensions: infos,
              state: state,
              recommendations: computeRecommendations(
                tabs, infos, state, at, chrome.runtime.id)
            };
          });
        });
      });
    });
  }

  /* Act on one recommendation after re-checking its protections against
   * live state (tab may have become active/audible/pinned; extension
   * may have become Always-Run/locked/stopped since classification). */
  function executeRecommendation(rec) {
    if (rec.kind === 'tab') {
      if (!chrome.tabs || !chrome.tabs.get) {
        return Promise.resolve({ acted: false, reason: 'permission needed' });
      }
      return chrome.tabs.get(rec.tabId).then(function (tab) {
        return loadState().then(function (state) {
          var check = tabEligibility(
            tab, state.hibernate, lastActiveOf(tab, state), Date.now(), true);
          if (!check.eligible) {
            return { acted: false, reason: check.reason };
          }
          return discardOneChecked(rec.tabId).then(function (status) {
            return {
              acted: status === 'discarded',
              reason: status === 'discarded' ? ''
                : status === 'skipped' ? 'already hibernated'
                : 'browser refused'
            };
          });
        });
      }, function () {
        return { acted: false, reason: 'tab is gone' };
      });
    }
    return Promise.all([loadState(), chrome.management.get(rec.extensionId)
      .catch(function () { return null; })]).then(function (results) {
      var state = results[0];
      var info = results[1];
      if (!info) return { acted: false, reason: 'extension is gone' };
      if (!info.enabled) return { acted: false, reason: 'already stopped' };
      if (!info.mayDisable || info.installType === 'component' ||
          info.installType === 'admin' ||
          info.id === chrome.runtime.id) {
        return { acted: false, reason: 'locked extension' };
      }
      if (modeOf(state, info.id).mode !== 'ondemand') {
        return { acted: false, reason: 'no longer On-Demand' };
      }
      return chrome.management.setEnabled(info.id, false).then(function () {
        return cancelAutoStop(info.id).then(function () {
          return clearExtensionStarted(info.id);
        }).then(function () { return { acted: true, reason: '' }; });
      }, function () {
        return { acted: false, reason: 'browser refused' };
      });
    });
  }

  /*
   * "Free recommended": re-compute in the worker, act on exactly that
   * set, report counts + available RAM before/after. Distinct from
   * Free RAM (all inactive tabs + all On-Demand extensions).
   */
  function freeRecommendedImpl(now) {
    return getSystemMemory().then(function (before) {
      return collectRecommendations(now).then(function (collected) {
        var discarded = 0;
        var stopped = 0;
        var failed = 0;
        var chain = Promise.resolve();
        collected.recommendations.forEach(function (rec) {
          chain = chain.then(function () {
            return executeRecommendation(rec).then(function (result) {
              if (result.acted && rec.kind === 'tab') discarded++;
              else if (result.acted) stopped++;
              else failed++;
            });
          });
        });
        return chain.then(function () {
          return getSystemMemory().then(function (after) {
            return {
              before: before, after: after,
              tabsDenied: collected.tabsDenied,
              recommended: collected.recommendations.length,
              discarded: discarded, stopped: stopped, failed: failed
            };
          });
        });
      });
    });
  }

  /* One recommended item, re-validated as still recommended right now. */
  function freeRecommendedItemImpl(kind, id, now) {
    return collectRecommendations(now).then(function (collected) {
      var rec = null;
      collected.recommendations.forEach(function (candidate) {
        if (candidate.kind === kind && String(candidate.id) === String(id)) {
          rec = candidate;
        }
      });
      if (!rec) {
        return {
          acted: false, kind: kind, reason: 'no longer recommended',
          recommended: collected.recommendations.length
        };
      }
      return executeRecommendation(rec).then(function (result) {
        return {
          acted: result.acted, kind: kind, reason: result.reason,
          recommended: collected.recommendations.length
        };
      });
    });
  }

  /* Stop every running On-Demand extension (Always Run and locked
   * extensions are never touched; Normal extensions are left alone). */
  function stopOnDemandExtensionsImpl() {
    return Promise.all([loadState(), chrome.management.getAll()])
      .then(function (results) {
        var state = results[0];
        var targets = results[1].filter(function (info) {
          return info.type === 'extension' && info.enabled &&
            info.mayDisable && info.id !== chrome.runtime.id &&
            modeOf(state, info.id).mode === 'ondemand';
        });
        var stopped = 0;
        var failed = 0;
        var chain = Promise.resolve();
        targets.forEach(function (info) {
          chain = chain.then(function () {
            /* Re-check live: mode/enabled may have changed since the
             * snapshot (e.g. user just pinned it Always Run). */
            return Promise.all([loadState(),
              chrome.management.get(info.id).catch(function () {
                return null;
              })]).then(function (fresh) {
              var live = fresh[1];
              if (!live || !live.enabled || !live.mayDisable ||
                  live.id === chrome.runtime.id ||
                  modeOf(fresh[0], live.id).mode !== 'ondemand') {
                return null;
              }
              return chrome.management.setEnabled(live.id, false)
                .then(function () {
                  stopped++;
                  return cancelAutoStop(live.id).then(function () {
                    return clearExtensionStarted(live.id);
                  });
                }, function () { failed++; });
            });
          });
        });
        return chain.then(function () {
          return { stopped: stopped, failed: failed, considered: targets.length };
        });
      });
  }

  /* ---------------- RAM figures (honest, no invented numbers) ---------------- */

  /* chrome.system.memory.getInfo: { capacity, availableCapacity } bytes.
   * Callback form is used because this API is not promise-based in every
   * Chromium fork. Resolves null when permission/API is unavailable. */
  function getSystemMemory() {
    return hasOptionalPermissions(['system.memory']).then(function (granted) {
      if (!granted || !chrome.system || !chrome.system.memory ||
          !chrome.system.memory.getInfo) {
        return null;
      }
      return new Promise(function (resolve) {
        try {
          chrome.system.memory.getInfo(function (info) {
            if (chrome.runtime.lastError || !info) { resolve(null); return; }
            resolve(memorySummary(info));
          });
        } catch (err) { resolve(null); }
      });
    });
  }

  function memorySummary(info) {
    if (!info || typeof info.capacity !== 'number' || info.capacity <= 0 ||
        typeof info.availableCapacity !== 'number') {
      return null;
    }
    var total = info.capacity;
    var available = Math.max(0, Math.min(total, info.availableCapacity));
    var used = total - available;
    return {
      total: total, available: available, used: used,
      usedPct: Math.round((used / total) * 100)
    };
  }

  /* Per-profile / per-tab RAM is not exposed to normal extensions.
 * chrome.processes exists only on dev-channel Chrome (some forks expose
 * it); when present at runtime its process memory is summed and labelled */
  function getProcessMemory() {
    if (!chrome.processes || !chrome.processes.getProcessInfo) {
      return Promise.resolve(null);
    }
    return new Promise(function (resolve) {
      try {
        chrome.processes.getProcessInfo([], true, function (processes) {
          if (chrome.runtime.lastError || !processes) { resolve(null); return; }
          var total = 0;
          var count = 0;
          Object.keys(processes).forEach(function (key) {
            var proc = processes[key];
            if (proc && typeof proc.privateMemory === 'number') {
              total += proc.privateMemory;
              count++;
            }
          });
          resolve(count ? { bytes: total, processes: count } : null);
        });
      } catch (err) { resolve(null); }
    });
  }

  function formatBytes(bytes) {
    if (typeof bytes !== 'number' || !isFinite(bytes) || bytes < 0) return '—';
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var value = bytes;
    var unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    var text = unit === 0 || value >= 100
      ? String(Math.round(value))
      : value.toFixed(1).replace(/\.0$/, '');
    return text + ' ' + units[unit];
  }

  function domainOf(url) {
    return memoUrl('d', url, domainOfRaw);
  }

  function domainOfRaw(url) {
    if (typeof url !== 'string' || !url) return '';
    try {
      var host = new URL(url).hostname || '';
      return host.replace(/^www\./i, '');
    } catch (err) {
      return '';
    }
  }

  /* "Free RAM": hibernate all inactive tabs + stop On-Demand extensions,
   * with system available RAM measured before and after when the optional
   * permission allows. Each half degrades independently. */
  function freeRamImpl() {
    return getSystemMemory().then(function (before) {
      return discardEligibleTabsImpl(true).then(function (tabsResult) {
        return stopOnDemandExtensionsImpl().then(function (extResult) {
          return getSystemMemory().then(function (after) {
            return {
              before: before, after: after,
              tabsDenied: tabsResult.denied,
              discarded: tabsResult.discarded,
              discardFailed: tabsResult.failed,
              stopped: extResult.stopped,
              stopFailed: extResult.failed
            };
          });
        });
      });
    });
  }

  function discardEligibleTabs(ignoreAge, now) {
    return withOpLock(function () {
      return discardEligibleTabsImpl(ignoreAge, now);
    });
  }
  function runStartupDiscard(now) {
    return withOpLock(function () { return runStartupDiscardImpl(now); });
  }
  function discardTabById(tabId) {
    return withOpLock(function () { return discardTabByIdImpl(tabId); });
  }
  function freeRecommended(now) {
    return withOpLock(function () { return freeRecommendedImpl(now); });
  }
  function freeRecommendedItem(kind, id, now) {
    return withOpLock(function () {
      return freeRecommendedItemImpl(kind, id, now);
    });
  }
  function stopOnDemandExtensions() {
    return withOpLock(function () {
      return stopOnDemandExtensionsImpl();
    });
  }
  function freeRam() {
    return withOpLock(function () { return freeRamImpl(); });
  }

  function recordError(id, message) {
    var payload = {};
    payload[ERROR_KEY] = { id: id || null, message: String(message), at: Date.now() };
    return chrome.storage.local.set(payload).catch(function () {});
  }

  function loadError() {
    return chrome.storage.local.get(ERROR_KEY).then(function (got) {
      return got && got[ERROR_KEY] ? got[ERROR_KEY] : null;
    });
  }

  function clearError() {
    return chrome.storage.local.remove(ERROR_KEY);
  }

  global.OrbitShared = {
    STATE_KEY: STATE_KEY,
    LAST_ACTIVE_KEY: LAST_ACTIVE_KEY,
    STARTUP_KEY: STARTUP_KEY,
    SEEN_VERSION_KEY: SEEN_VERSION_KEY,
    ERROR_KEY: ERROR_KEY,
    TIMER_OPTIONS: TIMER_OPTIONS,
    MODES: MODES,
    defaultState: defaultState,
    loadState: loadState,
    saveState: saveState,
    modeOf: modeOf,
    alarmName: alarmName,
    idFromAlarmName: idFromAlarmName,
    ensureDefaults: ensureDefaults,
    setMode: setMode,
    scheduleAutoStop: scheduleAutoStop,
    extendAutoStop: extendAutoStop,
    cancelAutoStop: cancelAutoStop,
    forgetExtension: forgetExtension,
    HIBERNATE_ALARM: HIBERNATE_ALARM,
    STARTUP_ALARM: STARTUP_ALARM,
    AGGRESSIVE_DEFAULT_MINUTES: AGGRESSIVE_DEFAULT_MINUTES,
    AGGRESSIVE_EARLY_MINUTES: AGGRESSIVE_EARLY_MINUTES,
    clampMaxTabs: clampMaxTabs,
    sanitizeWhitelist: sanitizeWhitelist,
    isWhitelisted: isWhitelisted,
    selectAutoDiscardTabs: selectAutoDiscardTabs,
    selectStartupDiscardTabs: selectStartupDiscardTabs,
    markStartupPending: markStartupPending,
    clearStartupPending: clearStartupPending,
    runStartupDiscard: runStartupDiscard,
    STARTUP_WINDOW_MS: STARTUP_WINDOW_MS,
    STARTUP_GRACE_OPTIONS: STARTUP_GRACE_OPTIONS,
    clampStartupGraceSeconds: clampStartupGraceSeconds,
    startupGraceMs: startupGraceMs,
    OPTIONAL_PERMISSIONS: OPTIONAL_PERMISSIONS,
    HIBERNATE_MIN_MINUTES: HIBERNATE_MIN_MINUTES,
    HIBERNATE_MAX_MINUTES: HIBERNATE_MAX_MINUTES,
    normalizeState: normalizeState,
    normalizeHibernate: normalizeHibernate,
    clampHibernateMinutes: clampHibernateMinutes,
    pruneLastActive: pruneLastActive,
    hasOptionalPermissions: hasOptionalPermissions,
    requestOptionalPermissions: requestOptionalPermissions,
    setHibernateSettings: setHibernateSettings,
    recordTabActive: recordTabActive,
    forgetTab: forgetTab,
    seedLastActive: seedLastActive,
    lastActiveOf: lastActiveOf,
    tabEligibility: tabEligibility,
    discardEligibleTabs: discardEligibleTabs,
    discardTabById: discardTabById,
    recordExtensionStarted: recordExtensionStarted,
    clearExtensionStarted: clearExtensionStarted,
    cleanupExtensionStarts: cleanupExtensionStarts,
    extensionStartedAt: extensionStartedAt,
    HEAVY_SITES: HEAVY_SITES,
    HEAVY_IDLE_MINUTES: HEAVY_IDLE_MINUTES,
    WALLET_IDLE_MINUTES: WALLET_IDLE_MINUTES,
    SAME_DOMAIN_KEEP: SAME_DOMAIN_KEEP,
    normalizeTabUrl: normalizeTabUrl,
    heavySiteOf: heavySiteOf,
    isWalletLikeName: isWalletLikeName,
    computeRecommendations: computeRecommendations,
    attributeProcessMemory: attributeProcessMemory,
    getRecommendationProcessMemory: getRecommendationProcessMemory,
    recommendationEstimate: recommendationEstimate,
    collectRecommendations: collectRecommendations,
    freeRecommended: freeRecommended,
    freeRecommendedItem: freeRecommendedItem,
    stopOnDemandExtensions: stopOnDemandExtensions,
    getSystemMemory: getSystemMemory,
    memorySummary: memorySummary,
    getProcessMemory: getProcessMemory,
    formatBytes: formatBytes,
    domainOf: domainOf,
    freeRam: freeRam,
    recordError: recordError,
    loadError: loadError,
    clearError: clearError
  };
})(typeof self !== 'undefined' ? self : this);
