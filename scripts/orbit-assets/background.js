'use strict';

/*
 * Helium Orbit — background service worker.
 *
 * Jobs:
 *   1. When an On-Demand extension with a timer starts, arm its auto-stop.
 *   2. When an auto-stop alarm fires, re-check the mode and deadline, then
 *      stop the extension. Always-Run extensions are never auto-stopped.
 *   3. On install / browser startup, reconcile stored deadlines with real
 *      alarms and start any Always-Run extension found stopped.
 *   4. Clean up state when an extension stops or is uninstalled.
 *
 * Orbit only ever asks chrome.management whether an extension is on or off.
 * It cannot see tabs, pages, or activity inside other extensions, so a
 * timer stops its extension when time runs out even if it was just used.
 * Manual Stop from the popup always works and cancels the timer.
 */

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
      // Extended after this alarm was armed; wait for the real deadline.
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
      // Extension no longer exists.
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

      return Promise.all(jobs);
    });
}

/*
 * Bulk Start All / Stop All runs here, not in the popup: popup JavaScript
 * dies the moment the popup closes, which used to abandon a bulk run
 * half-way. The worker processes ids sequentially, re-checking each
 * extension (locked and Always-Run rules are re-verified here, never
 * trusted from the message), arms/cancels timers, and reports failures.
 * Enabling from the worker can be refused when the browser wants a user
 * confirmation (permissions increase); those failures are returned and
 * stored so the popup can offer a manual Start.
 */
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

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== 'orbit-bulk' ||
      !Array.isArray(message.ids)) {
    return false;
  }
  // Only Orbit's own popup may ask; ids are re-validated in runBulk.
  if (!sender || sender.id !== chrome.runtime.id) return false;
  runBulk(!!message.enabled, message.ids.slice(0, 500))
    .then(sendResponse)
    .catch(function (err) {
      sendResponse({ succeeded: 0, failures: [errorMessage(err)] });
    });
  return true; // async sendResponse
});

chrome.runtime.onInstalled.addListener(function () {
  S.ensureDefaults()
    .then(reconcile)
    .catch(function (err) { S.recordError(null, errorMessage(err)); });
});

chrome.runtime.onStartup.addListener(function () {
  reconcile().catch(function (err) { S.recordError(null, errorMessage(err)); });
});

chrome.management.onEnabled.addListener(function (info) {
  if (!info || info.id === chrome.runtime.id) return;
  S.loadState().then(function (state) {
    var entry = S.modeOf(state, info.id);
    if (entry.mode === 'ondemand' && entry.timerMinutes > 0) {
      // Keep an existing countdown if there is one; otherwise start fresh.
      return S.scheduleAutoStop(info.id, entry.timerMinutes, true);
    }
    return null;
  }).catch(function (err) { S.recordError(info.id, errorMessage(err)); });
});

chrome.management.onDisabled.addListener(function (info) {
  if (!info || info.id === chrome.runtime.id) return;
  // A manual stop (or our own auto-stop) cancels any pending timer.
  // Always-Run extensions are deliberately not restarted here: if the user
  // stopped one by hand, Orbit respects that until the next browser start
  // or until they press Start in the popup, where it is offered up front.
  S.cancelAutoStop(info.id).catch(function () {});
});

chrome.management.onUninstalled.addListener(function (id) {
  S.forgetExtension(id).catch(function () {});
});

chrome.alarms.onAlarm.addListener(function (alarm) {
  var id = S.idFromAlarmName(alarm && alarm.name);
  if (!id) return;
  runAutoStop(id).catch(function (err) { S.recordError(id, errorMessage(err)); });
});
