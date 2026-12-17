'use strict';

/*
 * Helium Orbit — popup.
 *
 * Lists every extension (chrome.management.getAll, type "extension", Orbit
 * itself excluded), including locked ones that cannot be turned off, and
 * offers Start/Stop per extension plus Start All / Stop All. Modes
 * (Normal / Always Run / On-Demand with an optional auto-stop timer) live in
 * chrome.storage.local via shared.js; the background worker owns the alarms.
 *
 * Extension names and descriptions are untrusted text, so the list is built
 * with DOM APIs and textContent only.
 */

(function () {
  var S = window.OrbitShared;

  var els = {
    counts: document.getElementById('counts'),
    search: document.getElementById('search'),
    chips: document.getElementById('chips'),
    startAll: document.getElementById('start-all'),
    stopAll: document.getElementById('stop-all'),
    banner: document.getElementById('banner'),
    bannerText: document.getElementById('banner-text'),
    bannerAction: document.getElementById('banner-action'),
    message: document.getElementById('message'),
    messageText: document.getElementById('message-text'),
    messageDismiss: document.getElementById('message-dismiss'),
    list: document.getElementById('extension-list'),
    empty: document.getElementById('empty-state'),
    emptyTitle: document.getElementById('empty-title'),
    emptyBody: document.getElementById('empty-body'),
    emptyClear: document.getElementById('empty-clear')
  };

  var extensions = [];        // ExtensionInfo[], self and non-extensions removed
  var orbitState = S.defaultState();
  var filter = 'all';
  var query = '';
  var busy = {};              // id -> true while a toggle is in flight
  var bulkBusy = false;
  var reloadTimer = null;
  var overdueReloadedFor = {}; // deadline value -> true, avoids reload loops

  /* ---------------- small helpers ---------------- */

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function entryFor(info) {
    return S.modeOf(orbitState, info.id);
  }

  function isLocked(info) {
    return !info.mayDisable;
  }

  function errorMessage(err) {
    if (!err) return 'Unknown error.';
    return err.message ? err.message : String(err);
  }

  function showMessage(text, isError) {
    els.messageText.textContent = text;
    els.message.classList.toggle('is-error', !!isError);
    els.message.hidden = false;
  }

  function hideMessage() {
    els.message.hidden = true;
    els.messageText.textContent = '';
  }

  function formatCountdown(msLeft) {
    var totalSeconds = Math.max(0, Math.ceil(msLeft / 1000));
    var minutes = Math.floor(totalSeconds / 60);
    var seconds = totalSeconds % 60;
    return minutes + ':' + (seconds < 10 ? '0' : '') + seconds;
  }

  function pickIcon(info) {
    var icons = (info.icons || []).slice().sort(function (a, b) {
      return a.size - b.size;
    });
    for (var i = 0; i < icons.length; i++) {
      if (icons[i].size >= 32) return icons[i].url;
    }
    if (icons.length) return icons[icons.length - 1].url;
    return 'icons/icon48.png';
  }

  function kindLabel(info) {
    if (info.installType === 'component') return 'Bundled with Helium';
    if (info.installType === 'admin') return 'Managed by policy';
    if (info.installType === 'development') return 'Developer';
    if (info.installType === 'sideload') return 'Sideloaded';
    return null;
  }

  function lockedExplanation(info) {
    if (info.installType === 'component') {
      return 'Built into Helium, so it is always on and cannot be turned ' +
        'off here.';
    }
    if (info.installType === 'admin') {
      return 'Installed by policy, so it is always on and cannot be ' +
        'turned off here.';
    }
    return 'The browser does not allow this extension to be turned off, ' +
      'so it stays always on.';
  }

  /* ---------------- filtering ---------------- */

  function matchesFilter(info) {
    var entry = entryFor(info);
    if (filter === 'running') return info.enabled;
    if (filter === 'stopped') return !info.enabled;
    if (filter === 'always-on') {
      return isLocked(info) || entry.mode === 'always';
    }
    if (filter === 'on-demand') return entry.mode === 'ondemand';
    return true;
  }

  function matchesQuery(info) {
    if (!query) return true;
    var haystack = (info.name + ' ' + (info.description || '') + ' ' + info.id)
      .toLowerCase();
    return haystack.indexOf(query) !== -1;
  }

  function visibleExtensions() {
    return extensions.filter(function (info) {
      return matchesFilter(info) && matchesQuery(info);
    }).sort(function (a, b) {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  function filterCount(name) {
    var saved = filter;
    filter = name;
    var count = extensions.filter(matchesFilter).length;
    filter = saved;
    return count;
  }

  /* ---------------- rendering ---------------- */

  function badge(text, className) {
    return el('span', 'badge ' + className, text);
  }

  function renderBadges(info, entry) {
    var wrap = el('div', 'badges');
    if (isLocked(info)) {
      wrap.appendChild(badge('Always On', 'badge-always-on'));
      if (!info.enabled) {
        wrap.appendChild(badge('Stopped — 0 MB', 'badge-stopped'));
      }
    } else {
      wrap.appendChild(info.enabled
        ? badge('Running', 'badge-running')
        : badge('Stopped — 0 MB', 'badge-stopped'));
      if (entry.mode === 'always') {
        wrap.appendChild(badge('Always Run', 'badge-always-run'));
      } else if (entry.mode === 'ondemand') {
        wrap.appendChild(badge('On-Demand', 'badge-on-demand'));
      }
    }
    var kind = kindLabel(info);
    if (kind) wrap.appendChild(badge(kind, 'badge-kind'));
    return wrap;
  }

  function renderModeControls(info, entry) {
    var controls = el('div', 'ext-controls');

    var modeSelect = el('select');
    modeSelect.dataset.focusKey = 'mode:' + info.id;
    modeSelect.setAttribute('aria-label', 'Mode for ' + info.name);
    if (isLocked(info)) {
      var lockedOption = el('option', null, 'Always On');
      lockedOption.value = 'always-on';
      modeSelect.appendChild(lockedOption);
      modeSelect.value = 'always-on';
      modeSelect.disabled = true;
      modeSelect.title = lockedExplanation(info);
    } else {
      [['normal', 'Normal'], ['always', 'Always Run'],
       ['ondemand', 'On-Demand']].forEach(function (pair) {
        var option = el('option', null, pair[1]);
        option.value = pair[0];
        modeSelect.appendChild(option);
      });
      modeSelect.value = entry.mode;
      // Locked while a toggle/bulk run is in flight: changing mode mid-run
      // (e.g. to Always Run during Stop All) must not race the run.
      modeSelect.disabled = !!busy[info.id] || bulkBusy;
      modeSelect.addEventListener('change', function () {
        onModeChange(info, modeSelect.value, entry.timerMinutes);
      });
    }
    controls.appendChild(modeSelect);

    if (!isLocked(info) && entry.mode === 'ondemand') {
      var timerSelect = el('select');
      timerSelect.dataset.focusKey = 'timer:' + info.id;
      timerSelect.setAttribute(
        'aria-label', 'Auto-stop timer for ' + info.name);
      S.TIMER_OPTIONS.forEach(function (minutes) {
        var option = el('option', null,
          minutes === 0 ? 'Auto-stop: Off' : 'Auto-stop: ' + minutes + 'm');
        option.value = String(minutes);
        timerSelect.appendChild(option);
      });
      timerSelect.value = String(entry.timerMinutes);
      timerSelect.disabled = !!busy[info.id] || bulkBusy;
      timerSelect.addEventListener('change', function () {
        onTimerChange(info, Number(timerSelect.value));
      });
      controls.appendChild(timerSelect);

      var deadline = orbitState.deadlines[info.id];
      if (info.enabled && entry.timerMinutes > 0 &&
          typeof deadline === 'number') {
        var countdown = el('span', 'countdown');
        countdown.dataset.countdownFor = info.id;
        countdown.dataset.deadline = String(deadline);
        countdown.textContent =
          'Stops in ' + formatCountdown(deadline - Date.now());
        controls.appendChild(countdown);

        var extend = el('button', 'extend-btn', '+15m');
        extend.type = 'button';
        extend.dataset.focusKey = 'extend:' + info.id;
        extend.disabled = !!busy[info.id] || bulkBusy;
        extend.setAttribute(
          'aria-label', 'Extend auto-stop for ' + info.name + ' by 15 minutes');
        extend.addEventListener('click', function () { onExtend(info); });
        controls.appendChild(extend);
      }
    }
    return controls;
  }

  function renderRow(info) {
    var entry = entryFor(info);
    var locked = isLocked(info);

    var row = el('li', 'ext-row' + (info.enabled ? '' : ' is-stopped'));

    var icon = el('img', 'ext-icon');
    icon.src = pickIcon(info);
    icon.alt = '';
    icon.width = 34;
    icon.height = 34;
    icon.addEventListener('error', function () {
      if (icon.src.indexOf('icons/icon48.png') === -1) {
        icon.src = 'icons/icon48.png';
      }
    });
    row.appendChild(icon);

    var main = el('div', 'ext-main');
    var titleRow = el('div', 'ext-title-row');
    var name = el('h2', 'ext-name', info.name);
    name.title = info.name;
    titleRow.appendChild(name);
    if (info.version) {
      titleRow.appendChild(el('span', 'ext-version', 'v' + info.version));
    }
    main.appendChild(titleRow);

    if (info.description) {
      var desc = el('p', 'ext-desc', info.description);
      desc.title = info.description;
      main.appendChild(desc);
    }

    main.appendChild(renderBadges(info, entry));

    if (locked) {
      main.appendChild(el('p', 'ext-note', lockedExplanation(info)));
    } else if (!info.enabled &&
               info.disabledReason === 'permissions_increase') {
      main.appendChild(el('p', 'ext-note',
        'Stopped because it asked for new permissions. Press Start to ' +
        'review and approve them.'));
    } else if (entry.mode === 'always' && !info.enabled) {
      main.appendChild(el('p', 'ext-note',
        'Always Run is on, but this extension is stopped. Press Start ' +
        'to run it now; Orbit also starts it when the browser opens.'));
    } else if (entry.mode === 'ondemand' && !info.enabled) {
      main.appendChild(el('p', 'ext-note',
        entry.timerMinutes > 0
          ? 'Stays stopped until you press Start, then auto-stops after ' +
            entry.timerMinutes + ' minutes.'
          : 'Stays stopped until you press Start.'));
    }

    main.appendChild(renderModeControls(info, entry));
    row.appendChild(main);

    var side = el('div', 'ext-side');
    var toggle = el('button', 'switch' + (locked ? ' is-locked' : ''));
    toggle.type = 'button';
    toggle.dataset.focusKey = 'toggle:' + info.id;
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-checked', info.enabled ? 'true' : 'false');
    toggle.setAttribute('aria-label',
      (info.enabled ? 'Stop ' : 'Start ') + info.name);
    toggle.appendChild(el('span', 'knob'));
    if (locked) {
      toggle.disabled = true;
      toggle.title = lockedExplanation(info);
    } else if (busy[info.id] || bulkBusy) {
      toggle.disabled = true;
    } else {
      toggle.addEventListener('click', function () { onToggle(info); });
    }
    side.appendChild(toggle);
    side.appendChild(el('span', 'switch-label',
      locked ? 'Always On' : (info.enabled ? 'Stop' : 'Start')));
    row.appendChild(side);

    return row;
  }

  function renderCounts() {
    var running = extensions.filter(function (i) { return i.enabled; }).length;
    var stopped = extensions.length - running;
    els.counts.textContent =
      extensions.length + ' extensions\n' +
      running + ' running · ' + stopped + ' stopped';
  }

  function renderChips() {
    var labels = {
      'all': 'All', 'running': 'Running', 'stopped': 'Stopped',
      'always-on': 'Always-On', 'on-demand': 'On-Demand'
    };
    Array.prototype.forEach.call(els.chips.children, function (chip) {
      var name = chip.dataset.filter;
      chip.textContent = labels[name] + ' (' + filterCount(name) + ')';
      chip.setAttribute('aria-pressed', filter === name ? 'true' : 'false');
    });
  }

  function renderBulk() {
    var startable = extensions.some(function (i) {
      return !i.enabled && !isLocked(i);
    });
    var stoppable = extensions.some(function (i) {
      return i.enabled && !isLocked(i) && entryFor(i).mode !== 'always';
    });
    els.startAll.disabled = bulkBusy || !startable;
    els.stopAll.disabled = bulkBusy || !stoppable;
    els.startAll.textContent = bulkBusy ? 'Working…' : 'Start All';
    els.stopAll.textContent = bulkBusy ? 'Working…' : 'Stop All';
  }

  function stoppedAlwaysRun() {
    return extensions.filter(function (info) {
      return !info.enabled && !isLocked(info) &&
        entryFor(info).mode === 'always';
    });
  }

  function renderBanner() {
    var stopped = stoppedAlwaysRun();
    if (!stopped.length) {
      els.banner.hidden = true;
      return;
    }
    els.bannerText.textContent = stopped.length === 1
      ? '"' + stopped[0].name + '" is set to Always Run but is stopped.'
      : stopped.length + ' Always-Run extensions are stopped.';
    els.bannerAction.textContent =
      stopped.length === 1 ? 'Start it' : 'Start them';
    els.banner.hidden = false;
  }

  function renderEmpty(visibleCount) {
    if (visibleCount > 0) {
      els.empty.hidden = true;
      return;
    }
    els.empty.hidden = false;
    if (extensions.length === 0) {
      els.emptyTitle.textContent = 'No other extensions yet';
      els.emptyBody.textContent =
        'When you install extensions, they will all show up here — ' +
        'including built-in ones that stay always on.';
      els.emptyClear.hidden = true;
    } else if (query) {
      els.emptyTitle.textContent = 'No matches for "' + els.search.value + '"';
      els.emptyBody.textContent =
        'Try a different search, or clear the search and filters.';
      els.emptyClear.hidden = false;
    } else {
      els.emptyTitle.textContent = 'Nothing in this view';
      els.emptyBody.textContent =
        'No extensions match this filter right now.';
      els.emptyClear.hidden = false;
    }
  }

  function render() {
    // Preserve keyboard focus across re-renders.
    var active = document.activeElement;
    var focusKey = active && active.dataset ? active.dataset.focusKey : null;

    renderCounts();
    renderChips();
    renderBulk();
    renderBanner();

    var visible = visibleExtensions();
    els.list.textContent = '';
    visible.forEach(function (info) {
      els.list.appendChild(renderRow(info));
    });
    renderEmpty(visible.length);

    if (focusKey) {
      var replacement = els.list.querySelector(
        '[data-focus-key="' + focusKey + '"]');
      if (replacement && !replacement.disabled) replacement.focus();
    }
  }

  /* ---------------- actions ---------------- */

  function setEnabledFriendly(info, enabled) {
    return chrome.management.setEnabled(info.id, enabled).catch(function (err) {
      throw new Error(
        'Could not ' + (enabled ? 'start' : 'stop') + ' "' + info.name +
        '": ' + errorMessage(err) +
        (enabled
          ? ' The browser may need you to approve its permissions first.'
          : ''));
    });
  }

  function afterStart(info) {
    var entry = entryFor(info);
    if (entry.mode === 'ondemand' && entry.timerMinutes > 0) {
      // The background also arms this on the enabled event; onlyIfNone makes
      // the two agree on one deadline. Arming here too means the countdown
      // shows immediately instead of after a storage round-trip.
      return S.scheduleAutoStop(info.id, entry.timerMinutes, true);
    }
    return Promise.resolve(null);
  }

  function onToggle(info) {
    if (busy[info.id] || bulkBusy || isLocked(info)) return;
    busy[info.id] = true;
    hideMessage();
    render();
    var turningOn = !info.enabled;
    setEnabledFriendly(info, turningOn)
      .then(function () {
        return turningOn ? afterStart(info) : S.cancelAutoStop(info.id);
      })
      .catch(function (err) { showMessage(errorMessage(err), true); })
      .then(function () {
        delete busy[info.id];
        return load();
      });
  }

  function onModeChange(info, mode, timerMinutes) {
    hideMessage();
    S.setMode(info.id, mode, mode === 'ondemand' ? timerMinutes : 0)
      .then(function () { return S.loadState(); })
      .then(function (state) {
        orbitState = state;
        if (mode === 'always' && !info.enabled && !isLocked(info)) {
          // Choosing Always Run is an explicit instruction: start it now,
          // in this click's context, so any approval prompt can appear.
          return setEnabledFriendly(info, true);
        }
        if (mode === 'ondemand' && info.enabled) {
          return afterStart(info);
        }
        return null;
      })
      .catch(function (err) { showMessage(errorMessage(err), true); })
      .then(load);
  }

  function onTimerChange(info, minutes) {
    hideMessage();
    S.setMode(info.id, 'ondemand', minutes)
      .then(function () {
        if (minutes > 0 && info.enabled) {
          // A new timer length restarts the countdown from now.
          return S.scheduleAutoStop(info.id, minutes, false);
        }
        if (minutes === 0) return S.cancelAutoStop(info.id);
        return null;
      })
      .catch(function (err) { showMessage(errorMessage(err), true); })
      .then(load);
  }

  function onExtend(info) {
    S.extendAutoStop(info.id, 15)
      .then(load)
      .catch(function (err) { showMessage(errorMessage(err), true); });
  }

  function runBulk(targets, enabled, doneText) {
    if (bulkBusy || !targets.length) return;
    bulkBusy = true;
    hideMessage();
    render();
    // The background worker owns the run: popup JS dies when the popup
    // closes, which would abandon a bulk run half-way. If the worker is
    // unreachable, fall back to running it here.
    chrome.runtime.sendMessage({
      type: 'orbit-bulk',
      enabled: enabled,
      ids: targets.map(function (info) { return info.id; })
    }).then(function (result) {
      if (!result || typeof result.succeeded !== 'number') {
        throw new Error('No result from background worker.');
      }
      return result;
    }).catch(function () {
      var failures = [];
      var chain = Promise.resolve();
      targets.forEach(function (info) {
        chain = chain.then(function () {
          return setEnabledFriendly(info, enabled)
            .then(function () {
              return enabled ? afterStart(info) : S.cancelAutoStop(info.id);
            })
            .catch(function (err) { failures.push(errorMessage(err)); });
        });
      });
      return chain.then(function () {
        return {
          succeeded: targets.length - failures.length,
          failures: failures
        };
      });
    }).then(function (result) {
      bulkBusy = false;
      var failures = result.failures || [];
      if (failures.length) {
        showMessage(
          doneText(result.succeeded, targets.length) + ' ' + failures[0] +
          (failures.length > 1
            ? ' (and ' + (failures.length - 1) + ' more like it)'
            : ''),
          true);
      } else {
        showMessage(doneText(result.succeeded, targets.length), false);
      }
      return load();
    });
  }

  function onStartAll() {
    runBulk(
      extensions.filter(function (i) { return !i.enabled && !isLocked(i); }),
      true,
      function (ok, total) {
        return ok === total
          ? 'Started all ' + total + ' stopped extension' +
            (total === 1 ? '' : 's') + '.'
          : 'Started ' + ok + ' of ' + total + '.';
      });
  }

  function onStopAll() {
    runBulk(
      extensions.filter(function (i) {
        return i.enabled && !isLocked(i) && entryFor(i).mode !== 'always';
      }),
      false,
      function (ok, total) {
        return ok === total
          ? 'Stopped ' + total + ' extension' + (total === 1 ? '' : 's') +
            '. Always-Run and Always-On extensions were left running.'
          : 'Stopped ' + ok + ' of ' + total + '.';
      });
  }

  function onBannerAction() {
    runBulk(stoppedAlwaysRun(), true, function (ok, total) {
      return ok === total
        ? 'Always-Run extension' + (total === 1 ? ' is' : 's are') +
          ' running again.'
        : 'Started ' + ok + ' of ' + total + ' Always-Run extensions.';
    });
  }

  /* ---------------- loading + live updates ---------------- */

  function load() {
    return Promise.all([chrome.management.getAll(), S.loadState()])
      .then(function (results) {
        extensions = results[0].filter(function (info) {
          return info.type === 'extension' && info.id !== chrome.runtime.id;
        });
        orbitState = results[1];
        render();
      })
      .catch(function (err) {
        showMessage('Orbit could not list extensions: ' +
          errorMessage(err), true);
      });
  }

  function scheduleReload() {
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(function () {
      reloadTimer = null;
      load();
    }, 150);
  }

  function tickCountdowns() {
    var nodes = els.list.querySelectorAll('[data-countdown-for]');
    Array.prototype.forEach.call(nodes, function (node) {
      var deadline = Number(node.dataset.deadline);
      var left = deadline - Date.now();
      if (left > 0) {
        node.textContent = 'Stops in ' + formatCountdown(left);
      } else {
        node.textContent = 'Stopping…';
        // The background stops it and the disabled event reloads the list.
        // If that somehow does not arrive, reload once to show the truth.
        if (!overdueReloadedFor[deadline]) {
          overdueReloadedFor[deadline] = true;
          setTimeout(load, 2500);
        }
      }
    });
  }

  function showStoredBackgroundError() {
    S.loadError().then(function (stored) {
      if (!stored || !stored.message) return;
      // Only surface recent failures; older ones are stale news.
      if (Date.now() - stored.at > 10 * 60 * 1000) return;
      showMessage(stored.message, true);
    }).catch(function () {});
  }

  /* ---------------- wiring ---------------- */

  els.search.addEventListener('input', function () {
    query = els.search.value.trim().toLowerCase();
    render();
  });

  els.chips.addEventListener('click', function (event) {
    var chip = event.target.closest('[data-filter]');
    if (!chip) return;
    filter = chip.dataset.filter;
    render();
  });

  els.startAll.addEventListener('click', onStartAll);
  els.stopAll.addEventListener('click', onStopAll);
  els.bannerAction.addEventListener('click', onBannerAction);
  els.messageDismiss.addEventListener('click', function () {
    hideMessage();
    S.clearError().catch(function () {});
  });
  els.emptyClear.addEventListener('click', function () {
    els.search.value = '';
    query = '';
    filter = 'all';
    render();
    els.search.focus();
  });

  chrome.management.onEnabled.addListener(scheduleReload);
  chrome.management.onDisabled.addListener(scheduleReload);
  chrome.management.onInstalled.addListener(scheduleReload);
  chrome.management.onUninstalled.addListener(scheduleReload);

  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== 'local' || !changes[S.STATE_KEY]) return;
    // Our own writes also land here. Refresh the cached state and the
    // countdowns, but do not rebuild the list under a focused control —
    // the action that wrote the state reloads the list itself.
    S.loadState().then(function (state) {
      orbitState = state;
      var active = document.activeElement;
      var inListControl = active && els.list.contains(active) &&
        (active.tagName === 'SELECT' || active.tagName === 'BUTTON');
      if (!inListControl) render();
      else tickCountdowns();
    }).catch(function () {});
  });

  setInterval(tickCountdowns, 1000);

  load().then(showStoredBackgroundError);
})();
