'use strict';

/*
 * Helium Orbit — shared state helpers.
 *
 * Loaded by the background service worker (importScripts) and by the popup
 * (a plain script tag before popup.js). No modules, no network, no DOM here.
 *
 * Storage schema (chrome.storage.local):
 *   orbitState: {
 *     modes:     { [extensionId]: { mode, timerMinutes } },
 *     deadlines: { [extensionId]: epochMs }   // pending auto-stop time
 *   }
 *   orbitLastError: { id, message, at }        // last background failure
 *
 * mode is one of "normal" | "always" | "ondemand".
 * timerMinutes is one of 0 | 10 | 15 | 30 | 60 (0 = auto-stop off).
 * A missing modes entry means Normal. Deadlines only exist for On-Demand
 * extensions with a timer that are currently running.
 */

(function (global) {
  var STATE_KEY = 'orbitState';
  var ERROR_KEY = 'orbitLastError';
  var ALARM_PREFIX = 'orbit-autostop:';
  var TIMER_OPTIONS = [0, 10, 15, 30, 60];
  var MODES = ['normal', 'always', 'ondemand'];

  function defaultState() {
    return { modes: {}, deadlines: {} };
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
    return chrome.storage.local.get(STATE_KEY).then(function (got) {
      return normalizeState(got ? got[STATE_KEY] : null);
    });
  }

  function saveState(state) {
    var payload = {};
    payload[STATE_KEY] = state;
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

  /*
   * Serialize read-modify-write cycles within this context so a popup click
   * and a storage listener cannot clobber each other. The popup and the
   * service worker are separate contexts, so a cross-context race is still
   * theoretically possible; every mutation is idempotent and the background
   * reconciles deadlines against alarms on startup, which bounds the harm
   * to a timer being re-armed at a near-identical deadline.
   */
  var queue = Promise.resolve();
  function withLock(fn) {
    var run = queue.then(fn, fn);
    queue = run.then(function () {}, function () {});
    return run;
  }

  function ensureDefaults() {
    return withLock(function () {
      return chrome.storage.local.get(STATE_KEY).then(function (got) {
        if (!got || !got[STATE_KEY]) return saveState(defaultState());
        return null;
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
        return saveState(state).then(function () {
          if (cancel) return chrome.alarms.clear(alarmName(id));
          return null;
        }).then(function () {
          return { mode: mode, timerMinutes: timerMinutes };
        });
      });
    });
  }

  /*
   * Arm an auto-stop `minutes` from now. With onlyIfNone, an existing future
   * deadline is kept (and its alarm re-asserted) instead of being reset —
   * this is what the background uses when an On-Demand extension starts, so
   * an extension that was already running keeps its original countdown.
   * Resolves to the deadline epoch ms, or null if minutes is not positive.
   */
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
        return saveState(state).then(function () {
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
        // Only extend a live countdown. If the extension was stopped (or
        // its timer cancelled) after the popup rendered, arming a fresh
        // deadline here would leave a phantom timer behind.
        if (typeof state.deadlines[id] !== 'number') return null;
        var now = Date.now();
        var base = Math.max(now, state.deadlines[id]);
        var deadline = base + extraMinutes * 60000;
        state.deadlines[id] = deadline;
        return saveState(state).then(function () {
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
          return saveState(state);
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
        return saveState(state);
      }).then(function () {
        return chrome.alarms.clear(alarmName(id));
      }).then(function () { return null; });
    });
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
    recordError: recordError,
    loadError: loadError,
    clearError: clearError
  };
})(typeof self !== 'undefined' ? self : this);
