'use strict';

/* Helium Orbit — background service worker.
 * Jobs:
 * 1. When an On-Demand extension with a timer starts, arm its auto-stop. */

importScripts('shared.js');

var S = self.OrbitShared;

function errorMessage(err) {
  if (!err) return 'Unknown error.';
  return err.message ? err.message : String(err);
}

/*
 * Start one extension, swallowing failures into the stored last-error slot
 * so the popup can surface them. Enabling can be rejected when the browser
 * wants a user confirmation (for example a permissions increase); a service
 * worker cannot show that prompt, so the popup offers a manual Start.
 */
function startExtension(info) {
  return chrome.management.setEnabled(info.id, true).catch(function (err) {
    return S.recordError(
      info.id,
      'Could not start "' + info.name + '": ' + errorMessage(err) +
        ' Open Orbit and press Start to approve it manually.'
    );
  });
}

/*
 * Fire an auto-stop for one extension after re-checking everything: the mode
 * must still be On-Demand with a timer, the stored deadline must have been
 * reached (an Extend may have pushed it out after the alarm was set), and
 * the extension must still be running and stoppable.
 */
function runAutoStop(id) {
  return S.loadState().then(function (state) {
    var entry = S.modeOf(state, id);
    var deadline = state.deadlines[id];
    if (entry.mode !== 'ondemand' || entry.timerMinutes === 0 ||
        typeof deadline !== 'number') {
      return S.cancelAutoStop(id);
    }
    var now = Date.now();
    if (deadline > now + 1000) {
      return chrome.alarms.create(S.alarmName(id), { when: deadline });
    }
    return chrome.management.get(id).then(function (info) {
      if (!info || !info.enabled) return S.cancelAutoStop(id);
      if (!info.mayDisable) return S.cancelAutoStop(id);
      return chrome.management.setEnabled(id, false).then(function () {
        return S.cancelAutoStop(id);
      }, function (err) {
        return S.recordError(
          id,
          'Auto-stop could not stop "' + info.name + '": ' + errorMessage(err)
        ).then(function () { return S.cancelAutoStop(id); });
      });
    }, function () {
      return S.forgetExtension(id);
    });
  });
}

/*
 * Reconcile stored state with reality. Runs on install and browser startup:
 * stale deadlines are cleared, overdue ones fire immediately, future ones
 * get their alarm re-asserted, and Always-Run extensions found stopped are
 * started (they are pinned on; the popup also offers this manually).
 */
function reconcile() {
  return Promise.all([S.loadState(), chrome.management.getAll()])
    .then(function (results) {
      var state = results[0];
      var byId = {};
      results[1].forEach(function (info) { byId[info.id] = info; });
      var now = Date.now();
      var jobs = [];

      Object.keys(state.deadlines).forEach(function (id) {
        var info = byId[id];
        var entry = S.modeOf(state, id);
        if (!info) {
          jobs.push(S.forgetExtension(id));
        } else if (entry.mode !== 'ondemand' || entry.timerMinutes === 0 ||
                   !info.enabled || !info.mayDisable) {
          jobs.push(S.cancelAutoStop(id));
        } else if (state.deadlines[id] <= now) {
          jobs.push(runAutoStop(id));
        } else {
          jobs.push(chrome.alarms.create(S.alarmName(id), {
            when: state.deadlines[id]
          }));
        }
      });

      Object.keys(state.modes).forEach(function (id) {
        var info = byId[id];
        if (!info) {
          jobs.push(S.forgetExtension(id));
          return;
        }
        if (S.modeOf(state, id).mode === 'always' &&
            !info.enabled && info.mayDisable &&
            id !== chrome.runtime.id) {
          jobs.push(startExtension(info));
        }
      });

      jobs.push(S.cleanupExtensionStarts(results[1]));
      return Promise.all(jobs);
    })
    .then(syncHibernateAlarm)
    .then(seedTabActivity);
}

/* Bulk Start All / Stop All runs here, not in the popup: popup JavaScript
 * dies the moment the popup closes, which used to abandon a bulk run
 * half-way. The worker processes ids sequentially, re-checking each */
function runBulk(enabled, ids) {
  var failures = [];
  var succeeded = 0;
  var chain = Promise.resolve();
  ids.forEach(function (id) {
    chain = chain.then(function () {
      return S.loadState().then(function (state) {
        return chrome.management.get(id).catch(function () {
          return null; // uninstalled between listing and bulk run: skip
        }).then(function (info) {
          if (!info || info.id === chrome.runtime.id) return null;
          if (!info.mayDisable) return null;
          if (info.enabled === enabled) { succeeded++; return null; }
          if (!enabled && S.modeOf(state, id).mode === 'always') return null;
          return chrome.management.setEnabled(id, enabled).then(function () {
            succeeded++;
            var entry = S.modeOf(state, id);
            if (enabled && entry.mode === 'ondemand' &&
                entry.timerMinutes > 0) {
              return S.scheduleAutoStop(id, entry.timerMinutes, true);
            }
            if (!enabled) return S.cancelAutoStop(id);
            return null;
          });
        });
      }).catch(function (err) {
        failures.push(errorMessage(err));
      });
    });
  });
  return chain.then(function () {
    if (failures.length) {
      return S.recordError(null,
        'Bulk ' + (enabled ? 'start' : 'stop') + ': ' + failures.length +
        ' extension(s) could not be ' + (enabled ? 'started' : 'stopped') +
        '. ' + failures[0] +
        (enabled ? ' Open Orbit and press Start to approve manually.' : ''))
        .then(function () {
          return { succeeded: succeeded, failures: failures };
        });
    }
    return { succeeded: succeeded, failures: failures };
  });
}

/* Popup -> worker messages. Bulk extension runs, manual hibernation, and
 * Free RAM live here so closing the popup cannot abandon them half-way.
 * Only Orbit's own pages may send these, and every rule (locked, */
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (!message || typeof message.type !== 'string') return false;

  function reply(promise) {
    promise.then(sendResponse).catch(function (err) {
      sendResponse({ error: errorMessage(err) });
    });
    return true; // async sendResponse
  }

  if (message.type === 'orbit-bulk') {
    if (!Array.isArray(message.ids)) return false;
    return reply(runBulk(!!message.enabled, message.ids.slice(0, 500))
      .catch(function (err) {
        return { succeeded: 0, failures: [errorMessage(err)] };
      }));
  }
  if (message.type === 'orbit-hibernate-all') {
    return reply(S.discardEligibleTabs(true));
  }
  if (message.type === 'orbit-hibernate-tab') {
    if (!Number.isInteger(message.tabId)) return false;
    return reply(S.discardTabById(message.tabId));
  }
  if (message.type === 'orbit-free-ram') {
    return reply(S.freeRam());
  }
  if (message.type === 'orbit-free-recommended') {
    /* No list is accepted from the popup: the worker re-computes the
     * recommendations from live tabs/extensions/state and acts only on
     * that set, so closing the popup cannot abandon the run and a stale
     * popup list can never hibernate/stop the wrong thing. */
    return reply(S.freeRecommended());
  }
  if (message.type === 'orbit-free-recommended-item') {
    if ((message.kind !== 'tab' && message.kind !== 'extension') ||
        (message.kind === 'tab' && !Number.isInteger(message.id)) ||
        (message.kind === 'extension' && typeof message.id !== 'string')) {
      return false;
    }
    return reply(S.freeRecommendedItem(message.kind, message.id));
  }
  if (message.type === 'orbit-hibernate-sync') {
    return reply(syncHibernateAlarm().then(seedTabActivity)
      .then(function () { return { ok: true }; }));
  }
  return false;
});

/* ---- startup (lazy-restore) sweep scheduling ----
 * Chromium progressively loads up to 20 restored background tabs, so one
 * discard pass misses late/loading tabs. Sweeps run at the grace instant,
 * then every 2s to 30s and every 10s to 120s after browser start (timers
 * while this worker lives), with a 30s-period alarm as backup if the
 * worker is terminated mid-window. Tab-created/updated events during the
 * window also trigger a debounced sweep (retry discard-while-loading). */
var startupSweepTimer = null;
var startupSweepDeadline = null;
var startupSweepRunning = false;
var startupAlarmArmed = false;

/* Keep the earliest requested sweep: a tab finishing loading (500ms)
 * must not be stuck behind an earlier 10s permission-retry timer. */
function scheduleStartupSweep(delayMs) {
  var deadline = Date.now() + Math.max(0, delayMs);
  if (startupSweepTimer !== null && startupSweepDeadline <= deadline) {
    return;
  }
  if (startupSweepTimer !== null) clearTimeout(startupSweepTimer);
  startupSweepDeadline = deadline;
  startupSweepTimer = setTimeout(function () {
    startupSweepTimer = null;
    startupSweepDeadline = null;
    runStartupSweep();
  }, Math.max(0, delayMs));
}

/* Arm the 30s backup alarm once. Re-creating it on every 2s sweep
 * reset its period each time (so it could never fire while sweeps ran)
 * and churned alarm storage for the whole window. */
function ensureStartupAlarm() {
  if (startupAlarmArmed) return;
  startupAlarmArmed = true;
  var create = function () {
    return chrome.alarms.create(S.STARTUP_ALARM, { periodInMinutes: 0.5 });
  };
  var job = (chrome.alarms.get
    ? chrome.alarms.get(S.STARTUP_ALARM).then(function (existing) {
        return existing ? null : create();
      })
    : create());
  job.catch(function () { startupAlarmArmed = false; });
}

function clearStartupAlarm() {
  startupAlarmArmed = false;
  return chrome.alarms.clear(S.STARTUP_ALARM);
}

function runStartupSweep() {
  if (startupSweepRunning) { scheduleStartupSweep(1000); return; }
  startupSweepRunning = true;
  Promise.all([S.loadState(), S.hasOptionalPermissions(['tabs'])])
    .then(function (results) {
      var state = results[0];
      var cfg = state.hibernate;
      if (!state.startup || !cfg.enabled || !cfg.startupDiscard) {
        return clearStartupAlarm();
      }
      var age = Date.now() - state.startup.at;
      if (age >= S.STARTUP_WINDOW_MS) {
        return S.clearStartupPending()
          .then(function () { return clearStartupAlarm(); });
      }
      /* Alarm backup (30s floor) in case this worker dies mid-window. */
      ensureStartupAlarm();
      if (!results[1]) {
        /* Permission not granted: keep the window; the popup prompts to
         * enable Tabs & RAM, and permissions.onAdded re-runs the sweep. */
        scheduleStartupSweep(10000);
        return null;
      }
      return S.runStartupDiscard().then(function (result) {
        var ageNow = Date.now() - state.startup.at;
        if (result && result.waiting) {
          scheduleStartupSweep(Math.min(result.retryInMs || 1000, 2000));
        } else if (ageNow < S.STARTUP_WINDOW_MS) {
          scheduleStartupSweep(ageNow < 30000 ? 2000 : 10000);
        }
        return null;
      });
    })
    .catch(function (err) {
      S.recordError(null, 'Startup tab discard failed: ' + errorMessage(err));
    })
    .then(function () { startupSweepRunning = false; });
}

/* Begin (or join) the startup window and arm sweeps. Mark first, so tabs
 * used during the grace period are recorded and protected. */
function beginStartupWindow() {
  return S.markStartupPending()
    .then(function () { scheduleStartupSweep(0); });
}

chrome.runtime.onInstalled.addListener(function (details) {
  var reason = details && details.reason;
  S.ensureDefaults()
    .then(reconcile)
    .then(function () {
      /* Install/update mid-session is not a browser start: marking a
       * startup window here would discard the user's inactive tabs
       * after the grace period. Record the session/version instead;
       * a genuine launch still arrives via onStartup / first wake. */
      if (reason === 'install' || reason === 'update' ||
          reason === 'chrome_update') {
        return markSessionSeen().then(resumeStartupWindow);
      }
      return detectBrowserSessionStart(true);
    })
    .catch(function (err) { S.recordError(null, errorMessage(err)); });
});

chrome.runtime.onStartup.addListener(function () {
  beginStartupWindow()
    .then(reconcile)
    .catch(function (err) { S.recordError(null, errorMessage(err)); });
});

/* onStartup alone is not reliable detection: an unpacked extension loaded
 * with --load-extension / CDP loadUnpacked, or a component extension,
 * may never see it for a launch, and a missed event used to mean restored
 * tabs stayed loaded for the full idle period. chrome.storage.session is
 * cleared when the browser closes, so "no session marker" on a worker
 * wake means this is the first Orbit wake of this browser session.
 * Mid-session updates keep the marker, so they never trigger a sweep;
 * and the sweep itself still requires hibernation + startup-discard on
 * plus the tabs permission, with grace + used-tab protection. */
var sessionDetectPromise = null;

function currentVersion() {
  try {
    var manifest = chrome.runtime.getManifest();
    return manifest && manifest.version ? String(manifest.version) : '';
  } catch (err) { return ''; }
}

function markSessionSeen() {
  var jobs = [];
  if (chrome.storage.session) {
    jobs.push(chrome.storage.session
      .set({ orbitSessionSeen: Date.now() }).catch(function () {}));
  }
  var payload = {};
  payload[S.SEEN_VERSION_KEY] = currentVersion();
  jobs.push(chrome.storage.local.set(payload).catch(function () {}));
  return Promise.all(jobs);
}

function resumeStartupWindow() {
  return S.loadState().then(function (state) {
    if (state.startup &&
        Date.now() - state.startup.at < S.STARTUP_WINDOW_MS) {
      scheduleStartupSweep(0);
    }
    return null;
  });
}

function detectBrowserSessionStart(force) {
  if (sessionDetectPromise && !force) return sessionDetectPromise;
  sessionDetectPromise = (function () {
    if (!chrome.storage.session) return beginStartupWindow();
    return chrome.storage.session.get('orbitSessionSeen')
      .then(function (got) {
        if (got && got.orbitSessionSeen) {
          /* Same browser session: only resume a window already in
           * flight (worker was terminated mid-sweep). */
          return markSessionSeen().then(resumeStartupWindow);
        }
        return chrome.storage.local.get(S.SEEN_VERSION_KEY)
          .then(function (seen) {
            var seenVersion = seen ? seen[S.SEEN_VERSION_KEY] : null;
            if (seenVersion !== currentVersion()) {
              /* First wake of a new/updated Orbit version with no
               * session marker: install/update mid-session looks
               * exactly like this, so do not discard anything. The
               * next genuine browser start sweeps normally (and
               * onStartup, when it fires, sweeps this launch too). */
              return markSessionSeen().then(resumeStartupWindow);
            }
            return markSessionSeen().then(beginStartupWindow);
          });
      })
      .catch(function () { return beginStartupWindow(); });
  })();
  return sessionDetectPromise;
}

chrome.management.onEnabled.addListener(function (info) {
  if (!info || info.id === chrome.runtime.id) return;
  S.loadState().then(function (state) {
    var entry = S.modeOf(state, info.id);
    if (entry.mode !== 'ondemand') return null;
    /* Observed start, for the recommendation engine's running-long
     * rule. Extensions already running before Orbit could observe them
     * keep an honest unknown start (no stamp is invented). */
    return S.recordExtensionStarted(info.id).then(function () {
      if (entry.timerMinutes > 0) {
        return S.scheduleAutoStop(info.id, entry.timerMinutes, true);
      }
      return null;
    });
  }).catch(function (err) { S.recordError(info.id, errorMessage(err)); });
});

chrome.management.onDisabled.addListener(function (info) {
  if (!info || info.id === chrome.runtime.id) return;
  S.cancelAutoStop(info.id)
    .then(function () { return S.clearExtensionStarted(info.id); })
    .catch(function () {});
});

chrome.management.onUninstalled.addListener(function (id) {
  S.forgetExtension(id).catch(function () {});
});

/* ---------------- tab hibernation (optional "tabs" permission) ---------------- */

var tabListenersRegistered = false;
var hibernateSignature = null;

function hibernatePeriodMinutes(cfg) {
  /* Aggressive rules act at 5 idle minutes / a tab limit, so check
   * every minute or they can lag a full extra period. */
  if (cfg.aggressive) return 1;
  return Math.max(1, Math.min(5, cfg.minutes));
}

/* Keep the periodic check alarm in step with the settings: created only
 * while hibernation is enabled AND the tabs permission is granted, period
 * min(configured minutes, 5), or 1 minute in Aggressive mode, so */
var syncHibernateQueue = Promise.resolve();
function syncHibernateAlarm() {
  var run = syncHibernateQueue.then(
    syncHibernateAlarmImpl, syncHibernateAlarmImpl);
  syncHibernateQueue = run.then(function () {}, function () {});
  return run;
}

function syncHibernateAlarmImpl() {
  return Promise.all([S.loadState(), S.hasOptionalPermissions(['tabs'])])
    .then(function (results) {
      var cfg = results[0].hibernate;
      var signature = [cfg.enabled, cfg.minutes, cfg.includePinned,
        cfg.aggressive, cfg.maxTabs, cfg.startupDiscard,
        cfg.startupGraceSeconds, cfg.whitelist.join(','),
        results[1]].join(':');
      if (signature === hibernateSignature) return null;
      hibernateSignature = signature;
      if (!cfg.enabled) {
        return Promise.all([
          chrome.alarms.clear(S.HIBERNATE_ALARM),
          clearStartupAlarm()
        ]);
      }
      if (!results[1]) {
        /* No tabs permission yet: keep any startup window/alarm so
         * granting it during the window still sweeps (popup prompts). */
        return chrome.alarms.clear(S.HIBERNATE_ALARM);
      }
      return chrome.alarms.create(S.HIBERNATE_ALARM, {
        periodInMinutes: hibernatePeriodMinutes(cfg),
        delayInMinutes: hibernatePeriodMinutes(cfg)
      });
    })
    .catch(function () {
      /* Do not keep the signature of a failed alarm write: the next
       * sync must retry instead of believing the alarm exists. */
      hibernateSignature = null;
    });
}

function seedTabActivity() {
  return S.hasOptionalPermissions(['tabs']).then(function (granted) {
    if (!granted || !chrome.tabs || !chrome.tabs.query) return null;
    return chrome.tabs.query({}).then(function (tabs) {
      return S.seedLastActive(tabs);
    });
  }).catch(function () {});
}

function runHibernateCheck() {
  return S.loadState().then(function (state) {
    if (!state.hibernate.enabled) return null;
    return S.discardEligibleTabs(false);
  });
}

/*
 * chrome.tabs only exists while the optional permission is granted, so
 * listeners are registered lazily and exactly once: synchronously at
 * worker start when the namespace is already present, otherwise from
 * permissions.onAdded when the user grants it in the popup.
 */
function registerTabListeners() {
  if (tabListenersRegistered) return;
  if (!chrome.tabs || !chrome.tabs.onActivated) return;
  tabListenersRegistered = true;

  chrome.tabs.onActivated.addListener(function (info) {
    if (info && Number.isInteger(info.tabId)) {
      S.recordTabActive(info.tabId).catch(function () {});
    }
  });
  chrome.tabs.onUpdated.addListener(function (tabId, changeInfo, tab) {
    if (tab && tab.active) {
      S.recordTabActive(tabId).catch(function () {});
    }
    /* A restored tab finishing loading during the startup window is a
     * retry point for a discard that failed while it was loading. */
    if (changeInfo && changeInfo.status === 'complete') {
      scheduleStartupSweep(500);
    }
  });
  chrome.tabs.onCreated.addListener(function (tab) {
    if (tab && Number.isInteger(tab.id)) {
      /* Creation is not use (session restore creates every tab). */
      S.recordTabActive(tab.id, undefined, false).catch(function () {});
      /* Late-created restored tab: sweep soon (grace still applies). */
      scheduleStartupSweep(500);
    }
  });
  chrome.tabs.onRemoved.addListener(function (tabId) {
    S.forgetTab(tabId).catch(function () {});
  });
}

if (chrome.permissions && chrome.permissions.onAdded) {
  chrome.permissions.onAdded.addListener(function () {
    registerTabListeners();
detectBrowserSessionStart(true).catch(function () {});
    hibernateSignature = null;
    syncHibernateAlarm().then(seedTabActivity)
      .then(function () { scheduleStartupSweep(0); });
  });
  chrome.permissions.onRemoved.addListener(function (removed) {
    var names = (removed && removed.permissions) || [];
    if (names.indexOf('tabs') !== -1) {
      /* Revoking tab access turns hibernation off, so a later re-grant
       * never silently resumes discarding tabs. */
      S.setHibernateSettings({ enabled: false }).catch(function () {});
    }
    hibernateSignature = null;
    syncHibernateAlarm();
  });
}

/* Settings edits from the popup arrive via storage; only a changed
 * hibernation signature re-arms the alarm (last-active writes must not
 * keep resetting its period). */
chrome.storage.onChanged.addListener(function (changes, area) {
  if (area !== 'local' || !changes[S.STATE_KEY]) return;
  syncHibernateAlarm();
});

registerTabListeners();

/* First wake of this worker instance: if this is also the first Orbit
 * wake of the browser session (no session marker), begin the startup
 * window even when onStartup never fired (component/unpacked loads).
 * Mid-session worker restarts see the marker and only resume. */
detectBrowserSessionStart().catch(function () {});

chrome.alarms.onAlarm.addListener(function (alarm) {
  if (alarm && alarm.name === S.STARTUP_ALARM) {
    runStartupSweep();
    return;
  }
  if (alarm && alarm.name === S.HIBERNATE_ALARM) {
    runHibernateCheck().catch(function (err) {
      S.recordError(null, 'Tab hibernation check failed: ' +
        errorMessage(err));
    });
    return;
  }
  var id = S.idFromAlarmName(alarm && alarm.name);
  if (!id) return;
  runAutoStop(id).catch(function (err) { S.recordError(id, errorMessage(err)); });
});
