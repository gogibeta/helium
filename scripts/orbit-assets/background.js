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

chrome.runtime.onInstalled.addListener(function () {
  S.ensureDefaults()
    .then(reconcile)
    .catch(function (err) { S.recordError(null, errorMessage(err)); });
});

chrome.runtime.onStartup.addListener(function () {
  /* Mark first, so tabs used during the grace minute are recorded and
   * protected; then reconcile and arm the one-shot startup discard.
   * A plain service-worker restart never runs this, so it can never
   * re-discard tabs the user has since used. */
  S.markStartupPending()
    .then(reconcile)
    .then(scheduleStartupDiscard)
    .catch(function (err) { S.recordError(null, errorMessage(err)); });
});

/* One-shot, ~1 minute after launch: discard restored inactive tabs
 * (Vivaldi-style lazy load, after the fact) when hibernation +
 * startup-discard are on and the tabs permission is granted. The */
function scheduleStartupDiscard() {
  return Promise.all([S.loadState(), S.hasOptionalPermissions(['tabs'])])
    .then(function (results) {
      var cfg = results[0].hibernate;
      if (!cfg.enabled || !cfg.startupDiscard || !results[1]) return null;
      return chrome.alarms.create(S.STARTUP_ALARM, { delayInMinutes: 1 });
    })
    .catch(function () {});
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
function syncHibernateAlarm() {
  return Promise.all([S.loadState(), S.hasOptionalPermissions(['tabs'])])
    .then(function (results) {
      var cfg = results[0].hibernate;
      var signature = [cfg.enabled, cfg.minutes, cfg.includePinned,
        cfg.aggressive, cfg.maxTabs, cfg.startupDiscard,
        cfg.whitelist.join(','), results[1]].join(':');
      if (signature === hibernateSignature) return null;
      hibernateSignature = signature;
      if (!cfg.enabled || !results[1]) {
        return Promise.all([
          chrome.alarms.clear(S.HIBERNATE_ALARM),
          chrome.alarms.clear(S.STARTUP_ALARM)
        ]);
      }
      return chrome.alarms.create(S.HIBERNATE_ALARM, {
        periodInMinutes: hibernatePeriodMinutes(cfg),
        delayInMinutes: hibernatePeriodMinutes(cfg)
      });
    })
    .catch(function () {});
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
  });
  chrome.tabs.onCreated.addListener(function (tab) {
    if (tab && Number.isInteger(tab.id)) {
      /* Creation is not use (session restore creates every tab). */
      S.recordTabActive(tab.id, undefined, false).catch(function () {});
    }
  });
  chrome.tabs.onRemoved.addListener(function (tabId) {
    S.forgetTab(tabId).catch(function () {});
  });
}

if (chrome.permissions && chrome.permissions.onAdded) {
  chrome.permissions.onAdded.addListener(function () {
    registerTabListeners();
    hibernateSignature = null;
    syncHibernateAlarm().then(seedTabActivity);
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

chrome.alarms.onAlarm.addListener(function (alarm) {
  if (alarm && alarm.name === S.STARTUP_ALARM) {
    S.runStartupDiscard().catch(function (err) {
      S.recordError(null, 'Startup tab discard failed: ' +
        errorMessage(err));
    });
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
