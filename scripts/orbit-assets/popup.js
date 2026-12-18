'use strict';

/* Helium Orbit — popup.
 * Lists every extension (chrome.management.getAll, type "extension", Orbit
 * itself excluded), including locked ones that cannot be turned off, and */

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
    emptyClear: document.getElementById('empty-clear'),
    viewExtensionsBtn: document.getElementById('view-extensions-btn'),
    viewTabsBtn: document.getElementById('view-tabs-btn'),
    viewExtensions: document.getElementById('view-extensions'),
    viewTabs: document.getElementById('view-tabs'),
    footerText: document.getElementById('footer-text'),
    tabsDenied: document.getElementById('tabs-denied'),
    tabsMain: document.getElementById('tabs-main'),
    enableTabs: document.getElementById('enable-tabs'),
    freeRamDenied: document.getElementById('free-ram-denied'),
    dashRefresh: document.getElementById('dash-refresh'),
    ramLine: document.getElementById('ram-line'),
    ramBarWrap: document.getElementById('ram-bar-wrap'),
    ramBarFill: document.getElementById('ram-bar-fill'),
    profileRamLine: document.getElementById('profile-ram-line'),
    dashCounts: document.getElementById('dash-counts'),
    freeRam: document.getElementById('free-ram'),
    hibernateToggle: document.getElementById('hibernate-toggle'),
    hibernateMinutes: document.getElementById('hibernate-minutes'),
    hibernatePinned: document.getElementById('hibernate-pinned'),
    hibernateAggressive: document.getElementById('hibernate-aggressive'),
    hibernateMaxTabs: document.getElementById('hibernate-max-tabs'),
    hibernateStartup: document.getElementById('hibernate-startup'),
    hibernateStartupGrace: document.getElementById('hibernate-startup-grace'),
    startupNote: document.getElementById('startup-note'),
    hibernateWhitelist: document.getElementById('hibernate-whitelist'),
    whitelistNote: document.getElementById('whitelist-note'),
    hibernateAll: document.getElementById('hibernate-all'),
    recTitle: document.getElementById('rec-title'),
    recEstimate: document.getElementById('rec-estimate'),
    recList: document.getElementById('rec-list'),
    recEmpty: document.getElementById('rec-empty'),
    freeRecommended: document.getElementById('free-recommended'),
    recConfirm: document.getElementById('rec-confirm'),
    recConfirmText: document.getElementById('rec-confirm-text'),
    recConfirmYes: document.getElementById('rec-confirm-yes'),
    recConfirmNo: document.getElementById('rec-confirm-no'),
    tabList: document.getElementById('tab-list'),
    tabShowMore: document.getElementById('tab-show-more'),
    tabEmpty: document.getElementById('tab-empty')
  };

  var extensions = [];        // ExtensionInfo[], self and non-extensions removed
  var orbitState = S.defaultState();
  var filter = 'all';
  var query = '';
  var busy = {};              // id -> true while a toggle is in flight
  var bulkBusy = false;
  var reloadTimer = null;
  var overdueReloadedFor = {}; // deadline value -> true, avoids reload loops
  var view = 'extensions';
  var tabsGranted = false;
  var dashTabs = [];
  var dashMemory = null;
  var dashProcessMemory = null;
  var dashBusy = false;
  var dashRecommendations = [];
  var dashRecAttributed = null;
  var recConfirmCount = null; // armed two-step confirm, count it showed
  var dashTimer = null;
  var tabShowLimit = 50; // render cap: long lists stay fast to open
  var popupTabListeners = false;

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
      if (icons[i].size >= 32 && safeIconUrl(icons[i].url)) return icons[i].url;
    }
    for (var j = icons.length - 1; j >= 0; j--) {
      if (safeIconUrl(icons[j].url)) return icons[j].url;
    }
    return null;
  }

  function safeIconUrl(url) {
    return typeof url === 'string' &&
      (url.indexOf('chrome-extension://') === 0 ||
       url.indexOf('chrome://extension-icon/') === 0 ||
       url.indexOf('data:image/') === 0);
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

  function statusText(info, entry) {
    var parts = [];
    if (isLocked(info)) parts.push('Always on');
    else parts.push(info.enabled ? 'Running' : 'Stopped');
    if (!isLocked(info) && entry.mode === 'always') parts.push('Always Run');
    if (!isLocked(info) && entry.mode === 'ondemand') parts.push('On-Demand');
    var kind = kindLabel(info);
    if (kind && kind !== 'Developer') parts.push(kind);
    return parts.join(' \u00b7 ');
  }

  function letterTile(info) {
    var clean = info.name.replace(/[^A-Za-z0-9]/g, '');
    return el('span', 'ext-icon ext-icon-tile',
      clean ? clean.charAt(0).toUpperCase() : '?');
  }

  function cleanName(name) {
    var cleaned = name.replace(/<[^>]*>/g, ' ').replace(/[<>]/g, '')
      .replace(/\s+/g, ' ').trim();
    return cleaned || name;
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

    var iconUrl = pickIcon(info);
    if (iconUrl) {
      var icon = el('img', 'ext-icon');
      icon.alt = '';
      icon.width = 28;
      icon.height = 28;
      icon.decoding = 'async';
      icon.addEventListener('error', function () {
        icon.replaceWith(letterTile(info));
      });
      icon.src = iconUrl;
      row.appendChild(icon);
    } else {
      row.appendChild(letterTile(info));
    }

    var main = el('div', 'ext-main');
    var titleRow = el('div', 'ext-title-row');
    var name = el('h2', 'ext-name', cleanName(info.name));
    name.title = info.name;
    titleRow.appendChild(name);
    main.appendChild(titleRow);

    if (info.description) {
      var desc = el('p', 'ext-desc', info.description);
      desc.title = info.description;
      main.appendChild(desc);
    }

    main.appendChild(el('p', 'ext-status', statusText(info, entry)));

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
    row.appendChild(side);

    return row;
  }

  function renderCounts() {
    var running = extensions.filter(function (i) { return i.enabled; }).length;
    els.counts.textContent =
      running + ' of ' + extensions.length + ' running';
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
    if (!stopped.length || view === 'tabs') {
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
    var active = document.activeElement;
    var focusKey = active && active.dataset ? active.dataset.focusKey : null;

    renderCounts();
    renderChips();
    renderBulk();
    renderBanner();

    var visible = visibleExtensions();
    var frag = document.createDocumentFragment();
    visible.forEach(function (info) { frag.appendChild(renderRow(info)); });
    els.list.textContent = '';
    els.list.appendChild(frag);
    renderEmpty(visible.length);
    syncCountdownTimer();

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
    if (busy[info.id] || bulkBusy) return;
    busy[info.id] = true;
    hideMessage();
    render();
    S.setMode(info.id, mode, mode === 'ondemand' ? timerMinutes : 0)
      .then(function () { return S.loadState(); })
      .then(function (state) {
        orbitState = state;
        if (mode === 'always' && !info.enabled && !isLocked(info)) {
          return setEnabledFriendly(info, true);
        }
        if (mode === 'ondemand' && info.enabled) {
          /* Stamp the observed start now: without it a wallet the user
           * just switched to On-Demand reads as "running, unknown
           * start" and is immediately recommended to stop. */
          return S.recordExtensionStarted(info.id)
            .then(function () { return afterStart(info); });
        }
        return null;
      })
      .catch(function (err) { showMessage(errorMessage(err), true); })
      .then(function () {
        delete busy[info.id];
        return load();
      });
  }

  function onTimerChange(info, minutes) {
    if (busy[info.id] || bulkBusy) return;
    busy[info.id] = true;
    hideMessage();
    render();
    S.setMode(info.id, 'ondemand', minutes)
      .then(function () {
        if (minutes > 0 && info.enabled) {
          return S.scheduleAutoStop(info.id, minutes, false);
        }
        if (minutes === 0) return S.cancelAutoStop(info.id);
        return null;
      })
      .catch(function (err) { showMessage(errorMessage(err), true); })
      .then(function () {
        delete busy[info.id];
        return load();
      });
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

  /* ---------------- Tabs & RAM dashboard ---------------- */

  function setView(name) {
    view = name;
    var tabs = name === 'tabs';
    els.viewExtensions.hidden = tabs;
    els.viewTabs.hidden = !tabs;
    els.viewExtensionsBtn.setAttribute('aria-pressed', tabs ? 'false' : 'true');
    els.viewTabsBtn.setAttribute('aria-pressed', tabs ? 'true' : 'false');
    els.banner.hidden = tabs || !stoppedAlwaysRun().length;
    els.footerText.textContent = tabs
      ? 'Hibernated tabs reload when clicked. Nothing leaves this device.'
      : 'Stopped extensions use no RAM. Stop All leaves Always-Run on.';
    if (tabs) {
      refreshDashboard();
      startDashTimer();
    } else {
      stopDashTimer();
      render();
    }
  }

  /* Auto-refresh only while the popup is open on this view; the interval
   * is cleared on view switch and on pagehide (popup close). */
  function startDashTimer() {
    if (dashTimer) return;
    dashTimer = setInterval(function () {
      if (view !== 'tabs' || dashBusy) return;
      var active = document.activeElement;
      if (active && (active === els.hibernateMinutes ||
          active === els.hibernateWhitelist ||
          active === els.hibernateMaxTabs ||
          active === els.hibernateStartupGrace ||
          els.tabList.contains(active) ||
          els.recList.contains(active) ||
          recConfirmCount !== null)) return;
      refreshDashboard();
    }, 5000);
  }

  function stopDashTimer() {
    if (dashTimer) { clearInterval(dashTimer); dashTimer = null; }
  }

  function registerPopupTabListeners() {
    if (popupTabListeners || !chrome.tabs || !chrome.tabs.onUpdated) return;
    popupTabListeners = true;
    var refreshTimer = null;
    var refresh = function () {
      /* Tab-update events arrive in bursts; coalesce them instead of
       * re-querying tabs/extensions/RAM on every favicon/title change. */
      if (view !== 'tabs' || dashBusy || refreshTimer) return;
      refreshTimer = setTimeout(function () {
        refreshTimer = null;
        if (view === 'tabs' && !dashBusy) refreshDashboard();
      }, 600);
    };
    chrome.tabs.onUpdated.addListener(refresh);
    chrome.tabs.onRemoved.addListener(refresh);
    chrome.tabs.onActivated.addListener(refresh);
    chrome.tabs.onCreated.addListener(refresh);
  }

  var dashRefreshPromise = null;
  var dashRefreshQueued = false;
  function refreshDashboard() {
    if (dashRefreshPromise) {
      dashRefreshQueued = true;
      return dashRefreshPromise;
    }
    dashRefreshPromise = refreshDashboardImpl().then(function (result) {
      dashRefreshPromise = null;
      if (dashRefreshQueued) {
        dashRefreshQueued = false;
        return refreshDashboard();
      }
      return result;
    }, function (err) {
      dashRefreshPromise = null;
      dashRefreshQueued = false;
      throw err;
    });
    return dashRefreshPromise;
  }

  function refreshDashboardImpl() {
    /* Gate on tabs only: system.memory is a nice-to-have for the RAM
     * line (getSystemMemory degrades to null), so revoking it alone
     * must not lock the whole Tabs & RAM view. */
    return S.hasOptionalPermissions(['tabs']).then(function (granted) {
      tabsGranted = granted;
      els.tabsDenied.hidden = granted;
      els.tabsMain.hidden = !granted;
      if (!granted) { dashTabs = []; return null; }
      registerPopupTabListeners();
      return chrome.tabs.query({}).then(function (tabs) {
        dashTabs = tabs.slice().sort(function (a, b) {
          return (a.windowId - b.windowId) || (a.index - b.index);
        });
        return S.seedLastActive(dashTabs);
      }).then(function (state) {
        orbitState = state;
        return Promise.all([
          S.getSystemMemory(), S.getProcessMemory(),
          chrome.management.getAll()
        ]);
      }).then(function (results) {
        dashMemory = results[0];
        dashProcessMemory = results[1];
        extensions = results[2].filter(function (info) {
          return info.type === 'extension' && info.id !== chrome.runtime.id;
        });
        dashRecommendations = S.computeRecommendations(
          dashTabs, extensions, orbitState, Date.now(), chrome.runtime.id);
        return S.getRecommendationProcessMemory(dashRecommendations);
      }).then(function (attributed) {
        dashRecAttributed = attributed;
        renderDashboard();
      });
    }).catch(function (err) {
      showMessage('Orbit could not read tabs/RAM: ' + errorMessage(err), true);
    });
  }

  function idleText(tab) {
    var since = S.lastActiveOf(tab, orbitState);
    if (since === null) return 'idle time unknown yet';
    var minutes = Math.floor((Date.now() - since) / 60000);
    if (minutes < 1) return 'idle under 1m';
    if (minutes < 60) return 'idle ' + minutes + 'm';
    var hours = Math.floor(minutes / 60);
    var rest = minutes % 60;
    return 'idle ' + hours + 'h' + (rest ? ' ' + rest + 'm' : '');
  }

  function tabStateText(tab) {
    var parts = [];
    if (tab.discarded) parts.push('Hibernated');
    else if (tab.active) parts.push('Active');
    else parts.push('Inactive');
    if (tab.pinned) parts.push('Pinned');
    if (tab.audible) parts.push('Playing audio');
    /* Visible protection reason (a disabled button's tooltip alone is
     * not discoverable): whitelist / internal / browser-protected. */
    if (!tab.discarded && orbitState &&
        S.isWhitelisted(tab.url, orbitState.hibernate.whitelist)) {
      parts.push('Whitelisted');
    } else if (!tab.discarded && !/^(https?|file):/i.test(tab.url || '')) {
      parts.push('Internal page');
    } else if (!tab.discarded && tab.autoDiscardable === false) {
      parts.push('Browser protects this tab');
    }
    if (!tab.discarded && !tab.active) parts.push(idleText(tab));
    return parts.join(' \u00b7 ');
  }

  function tabLetterTile(tab) {
    var domain = S.domainOf(tab.url);
    var source = domain || cleanName(tab.title || '');
    var clean = source.replace(/[^A-Za-z0-9]/g, '');
    return el('span', 'tab-icon tab-icon-tile',
      clean ? clean.charAt(0).toUpperCase() : '?');
  }

  function renderTabRow(tab) {
    var row = el('li', 'tab-row' + (tab.discarded ? ' is-hibernated' : ''));

    /* Only locally-held favicons are shown (data:/chrome:). A remote
     * favicon URL would mean a network request, breaking zero-network,
     * so other tabs get a letter tile instead. */
    var fav = tab.favIconUrl;
    if (typeof fav === 'string' &&
        (fav.indexOf('data:image/') === 0 || fav.indexOf('chrome:') === 0)) {
      var icon = el('img', 'tab-icon');
      icon.alt = '';
      icon.width = 24;
      icon.height = 24;
      icon.decoding = 'async';
      icon.addEventListener('error', function () {
        icon.replaceWith(tabLetterTile(tab));
      });
      icon.src = fav;
      row.appendChild(icon);
    } else {
      row.appendChild(tabLetterTile(tab));
    }

    var main = el('div', 'tab-main');
    var domain = S.domainOf(tab.url);
    var title = cleanName(tab.title || '') || domain || 'Untitled tab';
    var name = el('p', 'tab-name', title);
    name.title = tab.title || title;
    main.appendChild(name);
    main.appendChild(el('p', 'tab-meta',
      (domain ? domain + ' \u00b7 ' : '') + tabStateText(tab)));
    row.appendChild(main);

    var check = S.tabEligibility(
      tab, orbitState.hibernate, S.lastActiveOf(tab, orbitState),
      Date.now(), true);
    var btn = el('button', 'hibernate-btn',
      tab.discarded ? 'Hibernated' : 'Hibernate');
    btn.type = 'button';
    btn.disabled = dashBusy || !check.eligible;
    if (!check.eligible && !tab.discarded) {
      btn.title = 'Cannot hibernate: ' + check.reason;
    }
    btn.setAttribute('aria-label', 'Hibernate tab ' + title);
    btn.addEventListener('click', function () { onHibernateTab(tab); });
    row.appendChild(btn);
    return row;
  }

  function renderRecommendations() {
    dashRecommendations = S.computeRecommendations(
      dashTabs, extensions, orbitState, Date.now(), chrome.runtime.id);
    var recs = dashRecommendations;
    els.recTitle.textContent = 'Recommended to free (' + recs.length + ')';
    var attributed = (dashRecAttributed &&
      dashRecAttributed.total === recs.length) ? dashRecAttributed : null;
    els.recEstimate.textContent = recs.length
      ? S.recommendationEstimate(recs, attributed).text
      : 'Estimate: nothing to free.';
    els.recEmpty.hidden = recs.length > 0;
    els.freeRecommended.disabled = dashBusy || recs.length === 0;
    els.freeRecommended.textContent =
      'Free recommended (' + recs.length + ')';
    if (recConfirmCount !== null && recConfirmCount !== recs.length) {
      recConfirmCount = null; // list changed under the confirm: disarm
    }
    els.recConfirm.hidden = recConfirmCount === null;
    if (recConfirmCount !== null) {
      els.recConfirmText.textContent =
        'Free these ' + recConfirmCount + ' recommended item' +
        (recConfirmCount === 1 ? '' : 's') +
        '? Tabs hibernate (reload on click); On-Demand extensions ' +
        'stop. Nothing else is touched.';
      els.recConfirmYes.textContent =
        'Yes, free ' + recConfirmCount;
      els.recConfirmYes.disabled = dashBusy;
      els.recConfirmNo.disabled = dashBusy;
    }
    var frag = document.createDocumentFragment();
    recs.forEach(function (rec) {
      var row = el('li', 'rec-row');
      var main = el('div', 'rec-main');
      var title = cleanName(rec.title || '') || rec.domain || 'Untitled';
      var name = el('p', 'rec-name', title);
      name.title = rec.title || title;
      main.appendChild(name);
      main.appendChild(el('p', 'rec-reason',
        (rec.kind === 'tab' ? 'Tab' : 'Extension') +
        (rec.domain ? ' · ' + rec.domain : '') + ' · ' + rec.reasonText));
      row.appendChild(main);
      var btn = el('button', 'rec-btn',
        rec.kind === 'tab' ? 'Hibernate' : 'Stop');
      btn.type = 'button';
      btn.disabled = dashBusy;
      btn.setAttribute('aria-label',
        (rec.kind === 'tab' ? 'Hibernate recommended tab ' : 'Stop recommended extension ') +
        title);
      btn.addEventListener('click', function () {
        onFreeRecommendedItem(rec);
      });
      row.appendChild(btn);
      frag.appendChild(row);
    });
    els.recList.textContent = '';
    els.recList.appendChild(frag);
  }

  function renderDashboard() {
    if (dashMemory) {
      els.ramLine.textContent =
        S.formatBytes(dashMemory.used) + ' of ' +
        S.formatBytes(dashMemory.total) + ' used (' +
        dashMemory.usedPct + '%) \u00b7 ' +
        S.formatBytes(dashMemory.available) + ' available';
      els.ramBarFill.style.width = dashMemory.usedPct + '%';
      els.ramBarWrap.setAttribute('aria-label',
        'System memory ' + dashMemory.usedPct + '% used');
    } else {
      els.ramLine.textContent = 'System RAM unavailable in this browser.';
      els.ramBarFill.style.width = '0%';
    }

    var running = extensions.filter(function (i) { return i.enabled; }).length;
    if (dashProcessMemory) {
      els.profileRamLine.textContent =
        'Browser processes (whole browser, all profiles): ' +
        S.formatBytes(dashProcessMemory.bytes) + ' across ' +
        dashProcessMemory.processes + ' processes.';
    } else {
      els.profileRamLine.textContent =
        'Per-profile RAM not exposed by browser API. Counts below are ' +
        'the honest proxy; no per-tab MB is invented.';
    }

    var active = dashTabs.filter(function (tab) { return tab.active; }).length;
    var hibernated = dashTabs.filter(function (tab) {
      return tab.discarded;
    }).length;
    els.dashCounts.textContent =
      'Tabs: ' + dashTabs.length + ' total \u00b7 ' + active +
      ' active \u00b7 ' + hibernated + ' hibernated. Extensions: ' +
      running + ' running \u00b7 ' + (extensions.length - running) +
      ' stopped.';

    var cfg = orbitState.hibernate;
    els.hibernateToggle.setAttribute(
      'aria-checked', cfg.enabled ? 'true' : 'false');
    if (document.activeElement !== els.hibernateMinutes) {
      els.hibernateMinutes.value = String(cfg.minutes);
    }
    els.hibernatePinned.checked = cfg.includePinned;
    els.hibernateAggressive.checked = cfg.aggressive;
    els.hibernateStartup.checked = cfg.startupDiscard;
    if (document.activeElement !== els.hibernateStartupGrace) {
      els.hibernateStartupGrace.value = String(cfg.startupGraceSeconds);
    }
    if (els.startupNote && cfg.startupDiscard && !tabsGranted) {
      els.startupNote.textContent =
        'Startup hibernation is on but cannot run: Tabs & RAM ' +
        'permission is not granted. Enable it above.';
    }
    if (document.activeElement !== els.hibernateMaxTabs) {
      els.hibernateMaxTabs.value = String(cfg.maxTabs);
    }
    if (document.activeElement !== els.hibernateWhitelist) {
      els.hibernateWhitelist.value = cfg.whitelist.join(', ');
    }
    els.whitelistNote.textContent = cfg.whitelist.length
      ? cfg.whitelist.length + ' site' +
        (cfg.whitelist.length === 1 ? '' : 's') +
        ' protected (subdomains included).'
      : 'One domain per line or comma-separated; subdomains included.';
    els.freeRam.disabled = dashBusy;
    els.hibernateAll.disabled = dashBusy;
    els.dashRefresh.disabled = dashBusy;
    renderRecommendations();

    /* Render cap + one fragment: opening the popup with hundreds of
     * tabs builds at most tabShowLimit rows; "Show more" raises it. */
    var frag = document.createDocumentFragment();
    dashTabs.slice(0, tabShowLimit).forEach(function (tab) {
      frag.appendChild(renderTabRow(tab));
    });
    els.tabList.textContent = '';
    els.tabList.appendChild(frag);
    els.tabEmpty.hidden = dashTabs.length > 0;
    var hiddenTabs = dashTabs.length - tabShowLimit;
    els.tabShowMore.hidden = hiddenTabs <= 0;
    if (hiddenTabs > 0) {
      els.tabShowMore.textContent =
        'Show more tabs (' + hiddenTabs + ' hidden)';
    }
  }

  function sendWorker(message, fallback) {
    return chrome.runtime.sendMessage(message).then(function (result) {
      if (!result || result.error) {
        throw new Error(result && result.error
          ? result.error : 'No result from background worker.');
      }
      return result;
    }).catch(function () { return fallback(); });
  }

  function syncHibernateWorker() {
    return sendWorker({ type: 'orbit-hibernate-sync' }, function () {
      return { ok: true };
    });
  }

  function onEnableTabs() {
    hideMessage();
    S.requestOptionalPermissions().then(function () {
      return S.hasOptionalPermissions(['tabs']);
    }).then(function (granted) {
      if (!granted) {
        showMessage(
          'Tabs & RAM stays off: the browser permission was not granted. ' +
          'Extension control still works.', true);
        return refreshDashboard();
      }
      return syncHibernateWorker().then(refreshDashboard).then(function () {
        showMessage(
          'Tabs & RAM enabled. Tab titles/URLs stay on this device; ' +
          'zero network.', false);
      });
    });
  }

  function saveHibernateSettings(partial, doneText) {
    hideMessage();
    return S.setHibernateSettings(partial).then(function () {
      return S.loadState();
    }).then(function (state) {
      orbitState = state;
      return syncHibernateWorker();
    }).then(function () {
      if (doneText) showMessage(doneText, false);
      renderDashboard();
    }).catch(function (err) {
      showMessage(errorMessage(err), true);
      return refreshDashboard();
    });
  }

  function onHibernateToggle() {
    var turningOn = !orbitState.hibernate.enabled;
    if (!turningOn) {
      saveHibernateSettings({ enabled: false },
        'Automatic tab hibernation off.');
      return;
    }
    /* The toggle lives in the granted view, but the permission may have
     * been revoked while the popup was open: re-ask before enabling. */
    S.hasOptionalPermissions(['tabs']).then(function (granted) {
      if (granted) return true;
      return S.requestOptionalPermissions().then(function () {
        return S.hasOptionalPermissions(['tabs']);
      });
    }).then(function (granted) {
      if (!granted) {
        showMessage(
          'Hibernation stays off: the tabs permission was not granted.',
          true);
        return refreshDashboard();
      }
      return saveHibernateSettings({ enabled: true },
        'Hibernation on: tabs idle for ' + orbitState.hibernate.minutes +
        ' minutes will hibernate. Active, audible' +
        (orbitState.hibernate.includePinned ? '' : ', and pinned') +
        ' tabs are protected.');
    });
  }

  function onHibernateMinutes() {
    var minutes = S.clampHibernateMinutes(els.hibernateMinutes.value);
    els.hibernateMinutes.value = String(minutes);
    saveHibernateSettings({ minutes: minutes },
      'Idle time set to ' + minutes + ' minutes.');
  }

  function onHibernateAll() {
    if (dashBusy) return;
    dashBusy = true;
    hideMessage();
    renderDashboard();
    sendWorker({ type: 'orbit-hibernate-all' }, function () {
      return S.discardEligibleTabs(true);
    }).then(function (result) {
      dashBusy = false;
      if (result.denied) {
        showMessage('Tabs permission needed before hibernating.', true);
      } else {
        showMessage(
          'Hibernated ' + result.discarded + ' inactive tab' +
          (result.discarded === 1 ? '' : 's') +
          (result.failed
            ? '; ' + result.failed + ' could not be hibernated.' : '.'),
          !!result.failed);
      }
      return refreshDashboard();
    }).catch(function (err) {
      dashBusy = false;
      showMessage(errorMessage(err), true);
      return refreshDashboard();
    });
  }

  function onHibernateTab(tab) {
    if (dashBusy) return;
    dashBusy = true;
    hideMessage();
    sendWorker({ type: 'orbit-hibernate-tab', tabId: tab.id }, function () {
      return S.discardTabById(tab.id);
    }).then(function (result) {
      dashBusy = false;
      if (result.discarded) {
        showMessage('Tab hibernated. Click it to reload.', false);
      } else {
        showMessage('Could not hibernate that tab: ' +
          (result.reason || 'browser refused') + '.', true);
      }
      return refreshDashboard();
    }).catch(function (err) {
      dashBusy = false;
      showMessage(errorMessage(err), true);
      return refreshDashboard();
    });
  }

  /* One recommended item. The worker re-checks that it is still
   * recommended right now; the popup list is never trusted. */
  function onFreeRecommendedItem(rec) {
    if (dashBusy) return;
    dashBusy = true;
    recConfirmCount = null;
    hideMessage();
    renderDashboard();
    sendWorker({
      type: 'orbit-free-recommended-item', kind: rec.kind, id: rec.id
    }, function () {
      return S.freeRecommendedItem(rec.kind, rec.id);
    }).then(function (result) {
      dashBusy = false;
      if (result.acted) {
        showMessage(rec.kind === 'tab'
          ? 'Recommended tab hibernated. Click it to reload.'
          : 'Recommended extension stopped.', false);
      } else {
        showMessage('Not freed: ' +
          (result.reason || 'no longer recommended') + '.', true);
      }
      return load().then(refreshDashboard);
    }).catch(function (err) {
      dashBusy = false;
      showMessage(errorMessage(err), true);
      return refreshDashboard();
    });
  }

  /* Two-step confirm in the UI (no window.confirm): first click arms
   * and shows the exact count, second click runs it in the worker. */
  function onFreeRecommendedArm() {
    if (dashBusy || !dashRecommendations.length) return;
    recConfirmCount = dashRecommendations.length;
    hideMessage();
    renderDashboard();
    els.recConfirmYes.focus();
  }

  function onFreeRecommendedCancel() {
    recConfirmCount = null;
    renderDashboard();
    els.freeRecommended.focus();
  }

  function onFreeRecommended() {
    if (dashBusy || recConfirmCount === null) return;
    dashBusy = true;
    recConfirmCount = null;
    hideMessage();
    renderDashboard();
    S.getSystemMemory().then(function (before) {
      return sendWorker({ type: 'orbit-free-recommended' }, function () {
        return S.freeRecommended();
      }).then(function (result) {
        return new Promise(function (resolve) {
          setTimeout(resolve, 1200);
        }).then(function () {
          return S.getSystemMemory().then(function (after) {
            return { result: result, before: before || result.before,
                     after: after || result.after };
          });
        });
      });
    }).then(function (out) {
      dashBusy = false;
      var r = out.result;
      var text = 'Free recommended: hibernated ' + r.discarded + ' tab' +
        (r.discarded === 1 ? '' : 's') + ', stopped ' + r.stopped +
        ' extension' + (r.stopped === 1 ? '' : 's') +
        ' of ' + r.recommended + ' recommended.';
      if (r.failed) {
        text += ' ' + r.failed + ' skipped (no longer eligible).';
      }
      if (r.tabsDenied) {
        text += ' Tabs were skipped (permission not granted).';
      }
      if (out.before && out.after) {
        text += ' Available RAM ' + S.formatBytes(out.before.available) +
          ' \u2192 ' + S.formatBytes(out.after.available) + '.';
      }
      showMessage(text, !!r.failed);
      return load().then(refreshDashboard);
    }).catch(function (err) {
      dashBusy = false;
      showMessage('Free recommended failed: ' + errorMessage(err), true);
      return refreshDashboard();
    });
  }

  function onFreeRam() {
    if (dashBusy || bulkBusy) return;
    dashBusy = true;
    hideMessage();
    els.freeRam.disabled = true;
    els.freeRamDenied.disabled = true;
    els.freeRam.textContent = 'Freeing…';
    S.getSystemMemory().then(function (before) {
      return sendWorker({ type: 'orbit-free-ram' }, function () {
        return S.freeRam();
      }).then(function (result) {
        /* Give the OS a moment to actually reclaim pages before the
         * after figure; the work itself already finished in the worker,
         * so closing the popup now loses only this message. */
        return new Promise(function (resolve) {
          setTimeout(resolve, 1200);
        }).then(function () {
          return S.getSystemMemory().then(function (after) {
            return { result: result, before: before || result.before,
                     after: after || result.after };
          });
        });
      });
    }).then(function (out) {
      dashBusy = false;
      els.freeRam.textContent = 'Free RAM (all)';
      els.freeRamDenied.disabled = false;
      var r = out.result;
      var text = 'Free RAM (all): hibernated ' + r.discarded + ' tab' +
        (r.discarded === 1 ? '' : 's') + ', stopped ' + r.stopped +
        ' On-Demand extension' + (r.stopped === 1 ? '' : 's') + '.';
      var failures = (r.discardFailed || 0) + (r.stopFailed || 0);
      if (r.discardFailed) {
        text += ' ' + r.discardFailed + ' tab' +
          (r.discardFailed === 1 ? '' : 's') +
          ' could not be hibernated.';
      }
      if (r.stopFailed) {
        text += ' ' + r.stopFailed + ' extension' +
          (r.stopFailed === 1 ? '' : 's') + ' could not be stopped.';
      }
      if (r.tabsDenied) {
        text += ' Tabs were skipped (permission not granted).';
      }
      if (out.before && out.after) {
        text += ' Available RAM ' + S.formatBytes(out.before.available) +
          ' \u2192 ' + S.formatBytes(out.after.available) + '.';
      }
      showMessage(text, failures > 0);
      return load().then(refreshDashboard);
    }).catch(function (err) {
      dashBusy = false;
      els.freeRam.textContent = 'Free RAM (all)';
      els.freeRamDenied.disabled = false;
      showMessage('Free RAM (all) failed: ' + errorMessage(err), true);
      return refreshDashboard();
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
        if (view === 'tabs' && tabsGranted) renderDashboard();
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
      if (typeof stored.at !== 'number' ||
          Date.now() - stored.at > 10 * 60 * 1000) return;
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

  els.viewExtensionsBtn.addEventListener('click', function () {
    setView('extensions');
  });
  els.viewTabsBtn.addEventListener('click', function () { setView('tabs'); });
  els.enableTabs.addEventListener('click', onEnableTabs);
  els.freeRamDenied.addEventListener('click', onFreeRam);
  els.freeRam.addEventListener('click', onFreeRam);
  els.dashRefresh.addEventListener('click', function () {
    load().then(refreshDashboard);
  });
  els.hibernateToggle.addEventListener('click', onHibernateToggle);
  els.hibernateMinutes.addEventListener('change', onHibernateMinutes);
  els.hibernatePinned.addEventListener('change', function () {
    saveHibernateSettings(
      { includePinned: els.hibernatePinned.checked },
      els.hibernatePinned.checked
        ? 'Pinned tabs can now be hibernated when idle.'
        : 'Pinned tabs are protected from hibernation.');
  });
  els.hibernateAll.addEventListener('click', onHibernateAll);
  els.tabShowMore.addEventListener('click', function () {
    tabShowLimit += 100;
    renderDashboard();
  });
  els.hibernateAggressive.addEventListener('change', function () {
    if (els.hibernateAggressive.checked) {
      /* Preset: 15m idle. The minutes field stays editable after. */
      saveHibernateSettings({
        aggressive: true, minutes: S.AGGRESSIVE_DEFAULT_MINUTES
      }, 'Aggressive mode on: 15m idle, heavy/duplicate tabs after ' +
        '5m, oldest tabs past your limit go first.');
    } else {
      saveHibernateSettings({ aggressive: false },
        'Aggressive mode off. Idle time unchanged.');
    }
  });
  els.hibernateMaxTabs.addEventListener('change', function () {
    var maxTabs = S.clampMaxTabs(els.hibernateMaxTabs.value);
    els.hibernateMaxTabs.value = String(maxTabs);
    saveHibernateSettings({ maxTabs: maxTabs },
      'Aggressive tab limit set to ' + maxTabs + ' tabs.');
  });
  els.hibernateStartup.addEventListener('change', function () {
    saveHibernateSettings(
      { startupDiscard: els.hibernateStartup.checked },
      els.hibernateStartup.checked
        ? 'Restored tabs will hibernate after the startup grace ' +
          'period (while automatic hibernation is on).'
        : 'Startup hibernation off.');
  });
  els.hibernateStartupGrace.addEventListener('change', function () {
    var seconds = S.clampStartupGraceSeconds(
      els.hibernateStartupGrace.value);
    els.hibernateStartupGrace.value = String(seconds);
    saveHibernateSettings({ startupGraceSeconds: seconds },
      'Startup grace set to ' + seconds + ' seconds' +
      (orbitState.hibernate.aggressive && seconds > 5
        ? ' (Aggressive caps it at 5).' : '.'));
  });
  els.hibernateWhitelist.addEventListener('change', function () {
    var list = S.sanitizeWhitelist(els.hibernateWhitelist.value);
    els.hibernateWhitelist.value = list.join(', ');
    saveHibernateSettings({ whitelist: list },
      list.length
        ? 'Whitelist saved: ' + list.length + ' site' +
          (list.length === 1 ? '' : 's') + ' will never hibernate.'
        : 'Whitelist cleared.');
  });
  els.freeRecommended.addEventListener('click', onFreeRecommendedArm);
  els.recConfirmYes.addEventListener('click', onFreeRecommended);
  els.recConfirmNo.addEventListener('click', onFreeRecommendedCancel);
  window.addEventListener('pagehide', stopDashTimer);
  if (chrome.permissions && chrome.permissions.onRemoved) {
    chrome.permissions.onRemoved.addListener(function () {
      if (view === 'tabs') refreshDashboard();
    });
  }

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
    S.loadState().then(function (state) {
      orbitState = state;
      var active = document.activeElement;
      var inListControl = active && els.list.contains(active) &&
        (active.tagName === 'SELECT' || active.tagName === 'BUTTON');
      if (view === 'tabs') {
        if (tabsGranted && active !== els.hibernateMinutes &&
            active !== els.hibernateWhitelist &&
            active !== els.hibernateMaxTabs) {
          renderDashboard();
        }
      } else if (!inListControl) render();
      else tickCountdowns();
    }).catch(function () {});
  });

  var countdownTimer = null;
  function syncCountdownTimer() {
    var needed = !!els.list.querySelector('[data-countdown-for]');
    if (needed && !countdownTimer) {
      countdownTimer = setInterval(tickCountdowns, 1000);
    } else if (!needed && countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  }

  load().then(showStoredBackgroundError);
})();
