// Kimi KeepWarm desktop metrics row.
// Data sources: read-only local WebSocket JSON frames (/api/v1/ws) observed in this
// renderer, plus an optional local HTTP poll of http://127.0.0.1:18999/api/cache-rate
// for a fallback rate aggregated across local main sessions.
// Privacy boundary: frames and settings stay in renderer memory and localStorage on
// this machine only. Nothing is written to disk or sent to any remote endpoint.
(function (root) {
  'use strict';

  var Core = root.KimiKeepWarmMetricsCore;
  if (!Core && typeof module === 'object' && module.exports) {
    try { Core = require('./metrics-core'); } catch (e) {}
  }
  if (!Core || typeof Core.createTracker !== 'function') return;

  var STORAGE_KEY = 'kimi-keepwarm.metrics';
  var KEEPWARM_URL = 'http://127.0.0.1:18999/api/cache-rate';
  var DEFAULT_CFG = {
    enabled: true,
    showTtft: true,
    showSpeed: true,
    showContext: true,
    showCache: true,
  };

  function loadConfig(storage) {
    var cfg = {};
    for (var k in DEFAULT_CFG) cfg[k] = DEFAULT_CFG[k];
    try {
      var raw = storage && storage.getItem(STORAGE_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          for (var key in DEFAULT_CFG) {
            if (typeof parsed[key] === 'boolean') cfg[key] = parsed[key];
          }
        }
      }
    } catch (e) {}
    return cfg;
  }

  function saveConfig(storage, cfg) {
    try {
      if (storage) storage.setItem(STORAGE_KEY, JSON.stringify(cfg));
    } catch (e) {}
  }

  function ensureStyles(doc) {
    if (!doc || typeof doc.createElement !== 'function' || !doc.head) return;
    if (doc.getElementById && doc.getElementById('kw-metrics-style')) return;
    var style = doc.createElement('style');
    style.id = 'kw-metrics-style';
    style.textContent = [
      '.kw-metrics-row{display:flex;align-items:center;gap:6px;min-width:0;width:100%;container-type:inline-size;',
      'padding:4px 8px 2px;margin:0;font-size:var(--text-xs,12px);line-height:1.4;font-family:var(--font-ui,system-ui,sans-serif);',
      'color:var(--color-text-muted,#8a8f98);user-select:none;box-sizing:border-box;position:relative;z-index:1;}',
      '.kw-metrics-content{display:flex;flex-wrap:wrap;align-items:center;min-width:0;gap:2px 6px;font-variant-numeric:tabular-nums;}',
      '.kw-metrics-item{cursor:default;max-width:100%;overflow-wrap:anywhere;}',
      '.kw-metrics-sep{opacity:.5;}',
      '@container (max-width:520px){.kw-metrics-sep{display:none;}.kw-metrics-content{column-gap:12px;}}',
      '@container (max-width:380px){.kw-metrics-content{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));flex:1;gap:2px 6px;}}',
      '@container (max-width:255px){.kw-metrics-content{grid-template-columns:minmax(0,1fr);}}',
      '.kw-metrics-warn{color:var(--color-warning,#fb923c);}',
      '.kw-metrics-danger{color:var(--color-danger,#fb7185);}',
      '.kw-metrics-gear{display:inline-flex;align-items:center;justify-content:center;flex:none;margin-left:auto;',
      'min-width:var(--icon-button-xs,20px);height:var(--icon-button-xs,20px);border:0;background:transparent;color:inherit;',
      'font:inherit;padding:0;border-radius:var(--radius-xs,4px);cursor:pointer;}',
      '.kw-metrics-gear svg{width:var(--p-ic-sm,14px);height:var(--p-ic-sm,14px);pointer-events:none;}',
      '.kw-metrics-gear:hover,.kw-metrics-gear[aria-expanded=true],.kw-metrics-pop label:hover{color:var(--color-text,inherit);background:var(--color-hover,rgba(127,127,127,.12));}',
      '.kw-metrics-gear:focus-visible{outline:2px solid var(--color-accent,currentColor);}',
      '.kw-metrics-pop{position:fixed;z-index:99999;box-sizing:border-box;min-width:min(210px,100vw - 16px);max-width:calc(100vw - 16px);',
      'max-height:calc(100vh - 16px);overflow:auto;padding:10px 12px;border-radius:var(--radius-lg,8px);',
      'border:var(--p-hairline,1px) solid var(--color-line,#3f3f46);background:var(--color-menu-bg,var(--color-surface,#1f1f23));',
      'backdrop-filter:var(--p-menu-backdrop,none);color:var(--color-text,#e5e7eb);box-shadow:var(--shadow-menu,0 8px 24px rgba(0,0,0,.22));',
      'font-size:var(--text-sm,13px);font-family:var(--font-ui,system-ui,sans-serif);}',
      '.kw-metrics-settings{padding:var(--menu-pad,4px);}',
      '.kw-metrics-pop label{display:flex;align-items:center;gap:7px;padding:var(--menu-item-padding-block,5px) var(--menu-item-padding-inline,8px);',
      'border-radius:var(--radius-menu-item,4px);cursor:pointer;}',
      '.kw-metrics-pop input{accent-color:var(--color-accent,auto);margin:0;}',
      '.kw-metrics-detail-row{display:flex;justify-content:space-between;gap:14px;padding:2px 0;font-size:var(--text-xs,12px);}',
      '.kw-metrics-detail-val{font-family:var(--font-mono,ui-monospace,monospace);overflow-wrap:anywhere;text-align:right;}',
      '.kw-metrics-row.is-off .kw-metrics-content{display:none;}',
      '.kw-metrics-row.is-off{display:flex;justify-content:flex-end;padding:0 6px 2px;}',
      '.kw-metrics-row.is-off .kw-metrics-gear{margin-left:auto;opacity:.55;}',
      '.kw-metrics-row.is-off .kw-metrics-gear:hover{opacity:1;}',
      '@keyframes kw-metrics-fade{from{opacity:0;}to{opacity:1;}}',
      '.kw-metrics-row.kw-metrics-fade{animation:kw-metrics-fade .28s ease-out;}',
    ].join('');
    doc.head.appendChild(style);
  }

  function fmtNum(v) {
    return typeof v === 'number' && isFinite(v) ? String(Math.round(v)) : '—';
  }

  function detailRows(snap) {
    var d = snap.details || {};
    var sourceText = snap.cacheHitSource === 'usage' ? '实测' : (snap.cacheHitSource === 'keepwarm' ? '保温代理' : '');
    return [
      ['首字耗时', snap.ttftText + (snap.historicalTiming && snap.ttftMs !== null ? '（上次）' : ''), ttftLevel(snap.ttftMs)],
      ['输出速度', snap.speedText + (snap.historicalTiming && snap.speed !== null ? '（上次）' : '') + (snap.speed !== null && snap.speedEstimated ? '（估算）' : ''), speedLevel(snap.speed)],
      ['新输入 Token', fmtNum(d.inputTokens)],
      ['输出 Token', fmtNum(d.outputTokens)],
      ['缓存命中读', fmtNum(d.cacheRead)],
      ['缓存写入', fmtNum(d.cacheCreation)],
      [snap.cacheHitSource === 'keepwarm' ? '全局命中' : '缓存命中率', snap.cacheText + (sourceText ? '（' + sourceText + '）' : '')],
      ['上下文', snap.contextText + (snap.contextPercent !== null ? '（' + snap.contextPercent + '%）' : '')],
      ['窗口上限', fmtNum(snap.maxContextTokens)],
      ['模型', snap.model || '—'],
    ];
  }

  function ttftLevel(ms) {
    if (typeof ms !== 'number' || !isFinite(ms)) return null;
    if (ms > 10000) return 'danger';
    if (ms > 5000) return 'warn';
    return null;
  }

  function speedLevel(speed) {
    if (typeof speed !== 'number' || !isFinite(speed)) return null;
    if (speed < 15) return 'danger';
    if (speed < 50) return 'warn';
    return null;
  }

  function cacheLevel(rate) {
    if (typeof rate !== 'number' || !isFinite(rate) || rate < 0) return null;
    if (rate < 55) return 'danger';
    if (rate < 85) return 'warn';
    return null;
  }

  function contextLevel(used, max, pct) {
    var hasMax = typeof max === 'number' && isFinite(max) && max > 0;
    var hasUsed = typeof used === 'number' && isFinite(used) && used >= 0;
    var remaining = hasMax && hasUsed ? (max - used) : null;
    var remPct = hasMax && hasUsed
      ? ((max - used) / max) * 100
      : (typeof pct === 'number' && isFinite(pct) ? (100 - pct) : null);
    if ((remaining !== null && remaining <= 70000) || (remPct !== null && remPct <= 15)) return 'danger';
    if ((remaining !== null && remaining <= 85000) || (remPct !== null && remPct <= 20)) return 'warn';
    return null;
  }

  function levelClass(level) {
    if (level === 'danger') return ' kw-metrics-danger';
    if (level === 'warn') return ' kw-metrics-warn';
    return '';
  }

  function cacheLabel(snap) {
    return (snap.cacheHitSource === 'keepwarm' ? '全局命中 ' : '缓存命中 ') + snap.cacheText;
  }

  function buildSegments(snap, cfg) {
    var items = [];
    if (cfg.showTtft) items.push({ key: 'ttft', label: (snap.historicalTiming && snap.ttftMs !== null ? '上次首字耗时 ' : '首字耗时 ') + snap.ttftText, level: ttftLevel(snap.ttftMs) });
    if (cfg.showSpeed) items.push({ key: 'speed', label: (snap.historicalTiming && snap.speed !== null ? '上次 ' : '') + (snap.speed !== null && snap.speedEstimated ? '~' : '') + snap.speedText, level: speedLevel(snap.speed) });
    if (cfg.showContext) items.push({ key: 'context', label: '上下文 ' + snap.contextText, level: contextLevel(snap.contextTokens, snap.maxContextTokens, snap.contextPercent) });
    if (cfg.showCache) items.push({ key: 'cache', label: cacheLabel(snap), level: cacheLevel(snap.cacheHitRate) });
    return items;
  }

  function init(options) {
    var opts = options || {};
    var win = opts.window || (typeof window !== 'undefined' ? window : null);
    if (!win || !win.document) return null;
    var doc = win.document;
    var storage = opts.storage || win.localStorage || null;
    var cfg = loadConfig(storage);
    var tracker = opts.tracker || Core.createTracker({ now: function () { return Date.now(); } });
    var sessionStore = typeof Core.createSessionStore === 'function'
      ? Core.createSessionStore({ now: function () { return Date.now(); } })
      : null;
    var activeSessionId = null;
    var subscribedSessionId = null;
    var globalCacheRate = null;
    var remote = win.location && /^https:\/\/code-rc\.kimi\.(?:com|ai)$/.test(win.location.origin);
    var wasHidden = false;

    ensureStyles(doc);

    var row = doc.createElement('div');
    row.className = 'kw-metrics-row';
    if (remote) row.id = 'kw-remote-metrics';

    var contentSpan = doc.createElement('span');
    contentSpan.className = 'kw-metrics-content';
    row.appendChild(contentSpan);

    var gear = doc.createElement('button');
    gear.className = 'kw-metrics-gear';
    gear.type = 'button';
    gear.textContent = '设置';
    gear.setAttribute('aria-expanded', 'false');

    // The sidebar can mount after the composer. Reuse its artwork without its action.
    function syncGearIcon() {
      if (gear.firstElementChild || !doc.querySelector) return;
      var source = doc.querySelector('.side-footer-settings svg');
      if (!source) return;
      var icon = source.cloneNode(true);
      icon.setAttribute('aria-hidden', 'true');
      icon.setAttribute('focusable', 'false');
      gear.textContent = '';
      gear.appendChild(icon);
    }
    gear.title = '指标栏设置';
    gear.setAttribute('aria-label', '指标栏设置');
    row.appendChild(gear);

    var settingsPop = null;
    var hoverPop = null;

    function stop(ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
    }
    row.addEventListener('click', stop);
    row.addEventListener('mousedown', stop);
    row.addEventListener('pointerdown', stop);
    row.addEventListener('mouseover', function (ev) {
      if (ev && ev.target === gear) { cancelHoverClose(); closeHover(); }
    });
    row.addEventListener('mouseenter', showRowHover);
    row.addEventListener('mouseleave', scheduleHoverClose);

    function closeHover() {
      if (hoverPop && hoverPop.parentNode) hoverPop.parentNode.removeChild(hoverPop);
      hoverPop = null;
    }

    function positionPop(el, anchor) {
      if (!el.style || typeof anchor.getBoundingClientRect !== 'function') return;
      var r = anchor.getBoundingClientRect();
      var vw = win.innerWidth || 1200;
      var w = el.offsetWidth || 0;
      var left = el === settingsPop ? r.right - w : r.left;
      el.style.left = Math.max(8, Math.min(left, vw - w - 8)) + 'px';
      var h = el.offsetHeight || 0;
      var vh = win.innerHeight || 800;
      var top = r.top - h - 6;
      if (top < 8 && r.bottom + h + 14 <= vh) top = r.bottom + 6;
      el.style.top = Math.max(8, Math.min(top, vh - h - 8)) + 'px';
    }

    function reposition() {
      if (settingsPop) positionPop(settingsPop, gear);
      if (hoverPop) positionPop(hoverPop, row);
    }
    if (win.addEventListener) win.addEventListener('resize', reposition);

    function openHover(anchor) {
      closeHover();
      var el = doc.createElement('div');
      el.className = 'kw-metrics-pop kw-metrics-detail';
      var rows = detailRows(currentTracker().snapshot());
      for (var i = 0; i < rows.length; i += 1) {
        var line = doc.createElement('div');
        line.className = 'kw-metrics-detail-row';
        var k = doc.createElement('span');
        k.textContent = rows[i][0];
        var v = doc.createElement('span');
        v.className = 'kw-metrics-detail-val' + levelClass(rows[i][2]);
        v.textContent = rows[i][1];
        line.appendChild(k);
        line.appendChild(v);
        el.appendChild(line);
      }
      el.addEventListener('click', stop);
      el.addEventListener('mouseenter', cancelHoverClose);
      el.addEventListener('mouseleave', scheduleHoverClose);
      (doc.body || doc.documentElement).appendChild(el);
      positionPop(el, anchor);
      hoverPop = el;
    }

    var hoverTimer = null;
    function setTimer(fn, ms) {
      var setT = win.setTimeout || setTimeout;
      return setT(fn, ms);
    }
    function clearTimer(id) {
      var clearT = win.clearTimeout || clearTimeout;
      if (id !== null) clearT(id);
    }
    function cancelHoverClose() {
      if (hoverTimer !== null) { clearTimer(hoverTimer); hoverTimer = null; }
    }
    function scheduleHoverClose() {
      cancelHoverClose();
      hoverTimer = setTimer(function () {
        hoverTimer = null;
        closeHover();
      }, 120);
    }
    function showRowHover() {
      cancelHoverClose();
      if (settingsPop || !cfg.enabled || isHidden()) return;
      if (!hoverPop) openHover(row);
    }

    function selectedSession() {
      try {
        var app = doc.getElementById('app');
        var sessions = app?.__vue_app__?.config?.globalProperties?.$pinia?.state?.value?.['kimi.sessions'];
        if (sessions) return typeof sessions.activeSessionId === 'string' && sessions.activeSessionId || null;
      } catch (e) {}
      return subscribedSessionId;
    }

    function currentTracker() {
      if (activeSessionId !== null && sessionStore) {
        var entry = sessionStore.get(activeSessionId);
        if (entry) {
          entry.tracker.setExternalCacheRate(globalCacheRate);
          return entry.tracker;
        }
      }
      return tracker;
    }

    function isHidden() {
      if (typeof doc.querySelector === 'function') {
        try {
          if (doc.querySelector('.empty-composer') || doc.querySelector('.chat-empty')) return true;
        } catch (e) {}
      }
      if (activeSessionId !== null) {
        var started = sessionStore ? sessionStore.hasData(activeSessionId) : true;
        if (!started) return true;
      }
      return false;
    }

    function applyEnabledState() {
      row.className = 'kw-metrics-row' + (cfg.enabled ? '' : ' is-off');
      gear.setAttribute('aria-label', '指标栏设置');
      if (!cfg.enabled) {
        closeHover();
        stopLiveTicker();
        while (contentSpan.firstChild) contentSpan.removeChild(contentSpan.firstChild);
        row.title = '';
        gear.title = '指标已关闭 · 点击启用';
      } else {
        gear.title = '指标栏设置';
      }
      applyVisibility();
    }

    function applyVisibility() {
      var hidden = isHidden();
      if (hidden) {
        row.style.display = 'none';
        closeSettings();
        closeHover();
        stopLiveTicker();
        while (contentSpan.firstChild) contentSpan.removeChild(contentSpan.firstChild);
        row.title = '';
        wasHidden = true;
        return true;
      }
      row.style.display = 'flex';
      if (wasHidden) {
        row.className = 'kw-metrics-row' + (cfg.enabled ? '' : ' is-off') + ' kw-metrics-fade';
        wasHidden = false;
      }
      return false;
    }

    function renderSettings() {
      if (settingsPop) return;
      var el = doc.createElement('div');
      el.className = 'kw-metrics-pop kw-metrics-settings';
      el.addEventListener('click', stop);
      el.addEventListener('mousedown', stop);
      var entries = [
        ['enabled', '显示底部指标栏'],
        ['showTtft', '首字耗时（TTFT）'],
        ['showSpeed', '输出速度（tok/s）'],
        ['showContext', '上下文用量'],
        ['showCache', '缓存命中率'],
      ];
      for (var i = 0; i < entries.length; i += 1) {
        (function (key, label) {
          var lab = doc.createElement('label');
          var cb = doc.createElement('input');
          cb.type = 'checkbox';
          cb.checked = !!cfg[key];
          cb.addEventListener('change', function () {
            cfg[key] = !!cb.checked;
            saveConfig(storage, cfg);
            applyEnabledState();
            render();
            if (!cfg.enabled) reposition();
          });
          lab.appendChild(cb);
          var span = doc.createElement('span');
          span.textContent = label;
          lab.appendChild(span);
          el.appendChild(lab);
        })(entries[i][0], entries[i][1]);
      }
      (doc.body || doc.documentElement).appendChild(el);
      closeHover();
      gear.setAttribute('aria-expanded', 'true');
      settingsPop = el;
      positionPop(el, gear);
    }

    function closeSettings() {
      if (settingsPop && settingsPop.parentNode) settingsPop.parentNode.removeChild(settingsPop);
      settingsPop = null;
      gear.setAttribute('aria-expanded', 'false');
    }

    gear.addEventListener('click', function (ev) {
      stop(ev);
      if (settingsPop) closeSettings();
      else renderSettings();
    });

    if (typeof doc.addEventListener === 'function') {
      doc.addEventListener('click', function (ev) {
        if (!settingsPop) return;
        var target = ev && ev.target;
        if (target === gear || (target && target.parentNode === gear)) return;
        var node = target;
        while (node) {
          if (node === settingsPop) return;
          node = node.parentNode;
        }
        closeSettings();
      });
    }

    function render() {
      if (!contentSpan) return;
      var selected = selectedSession();
      if (selected !== activeSessionId) {
        closeHover();
        activeSessionId = selected;
      }
      if (applyVisibility()) return;
      if (!cfg.enabled) return;
      var snap = currentTracker().snapshot();
      row.title = (snap.historicalTiming ? '上次请求 · ' : '') + '首字 ' + snap.ttftText + ' · ' + snap.speedText + ' · 上下文 ' + snap.contextText + ' · ' + cacheLabel(snap);
      while (contentSpan.firstChild) contentSpan.removeChild(contentSpan.firstChild);
      var items = buildSegments(snap, cfg);
      for (var i = 0; i < items.length; i += 1) {
        (function (item, idx) {
          if (idx > 0) {
            var sep = doc.createElement('span');
            sep.className = 'kw-metrics-sep';
            sep.textContent = ' · ';
            contentSpan.appendChild(sep);
          }
          var span = doc.createElement('span');
          span.className = 'kw-metrics-item kw-metrics-' + item.key + levelClass(item.level);
          span.textContent = item.label;
          span.title = item.label;
          contentSpan.appendChild(span);
        })(items[i], i);
      }
      reposition();
      updateLiveTicker();
    }

    var liveTimer = null;
    function liveStreaming() {
      var snap = currentTracker().snapshot();
      return !!snap.streaming;
    }
    function updateLiveTicker() {
      var wantLive = cfg.enabled && (cfg.showSpeed || cfg.showTtft) && liveStreaming();
      if (wantLive && liveTimer === null) {
        var setT = win.setInterval || setInterval;
        liveTimer = setT(function () {
          if (!liveStreaming()) {
            stopLiveTicker();
            render();
            return;
          }
          render();
        }, 1000);
      } else if (!wantLive && liveTimer !== null) {
        stopLiveTicker();
      }
    }
    function stopLiveTicker() {
      if (liveTimer === null) return;
      var clearT = win.clearInterval || clearInterval;
      clearT(liveTimer);
      liveTimer = null;
    }

    var attachTimer = null;
    function mount() {
      if (typeof doc.querySelectorAll !== 'function') return row;
      if (selectedSession() !== activeSessionId) render();
      var cards = doc.querySelectorAll('.composer-card');
      var card = null;
      for (var i = 0; i < cards.length; i += 1) {
        var el = cards[i];
        if (el.closest && el.closest('.sc,.side-chat,.empty-composer,.chat-empty,[aria-hidden="true"]')) continue;
        if (el.getClientRects && !el.getClientRects().length) continue;
        card = el;
        break;
      }
      if (!card) {
        if (row.parentNode) row.parentNode.removeChild(row);
        closeHover();
        closeSettings();
        return row;
      }
      syncGearIcon();
      var parent = card.parentElement || card.parentNode;
      if (!parent) return row;
      if (row.parentNode !== parent || row.previousSibling !== card) {
        parent.insertBefore(row, card.nextSibling);
      }
      return row;
    }

    function scheduleMount() {
      if (attachTimer !== null) return;
      var setT = win.setTimeout || setTimeout;
      attachTimer = setT(function () {
        attachTimer = null;
        mount();
      }, 80);
    }

    function onFrame(frame) {
      if (!frame || typeof frame !== 'object') return;
      if (frame.agent_id && frame.agent_id !== 'main') return;
      if (frame.type === 'kw.session') {
        if (frame.action === 'subscribe' && typeof frame.session_id === 'string') {
          subscribedSessionId = frame.session_id;
          render();
        } else if (frame.action === 'unsubscribe' && frame.session_id === subscribedSessionId) {
          subscribedSessionId = null;
          render();
        }
        return;
      }
      if (typeof frame.session_id === 'string' && frame.session_id && sessionStore) {
        sessionStore.handleFrame(frame);
        if (subscribedSessionId === null) subscribedSessionId = frame.session_id;
        if (frame.session_id === selectedSession() || selectedSession() !== activeSessionId) {
          render();
        }
        return;
      }
      tracker.handleFrame(frame);
      render();
    }

    var unsubscribeMetrics = null;
    var NativeWS = win.WebSocket;
    if (win.__kimiKeepWarmMetrics && typeof win.__kimiKeepWarmMetrics.on === 'function') {
      unsubscribeMetrics = win.__kimiKeepWarmMetrics.on(onFrame);
    } else {
      var listeners = [];
      if (!win.__kimiKeepWarmMetricsFrames) win.__kimiKeepWarmMetricsFrames = [];
      var emit = function (frame) {
        win.__kimiKeepWarmMetricsFrames.push(frame);
        onFrame(frame);
        for (var i = 0; i < listeners.length; i += 1) listeners[i](frame);
      };
      var tapSend = function (data) {
        if (typeof data !== 'string') return;
        try {
          var m = JSON.parse(data);
          if (m && (m.type === 'subscribe' || m.type === 'unsubscribe') && typeof m.session_id === 'string') {
            emit({ type: 'kw.session', action: m.type, session_id: m.session_id });
          }
        } catch (e) {}
      };
      win.__kimiKeepWarmMetrics = {
        on: function (fn) {
          listeners.push(fn);
          return function () {
            var idx = listeners.indexOf(fn);
            if (idx >= 0) listeners.splice(idx, 1);
          };
        },
      };
      if (typeof NativeWS === 'function' && typeof Proxy === 'function') {
        win.WebSocket = new Proxy(NativeWS, {
          construct: function (Target, args) {
            var ws = new Target(...args);
            if (typeof ws.addEventListener === 'function') {
              ws.addEventListener('message', function (ev) {
                if (typeof ev.data !== 'string') return;
                try {
                  var f = JSON.parse(ev.data);
                  if (f && typeof f === 'object') emit(f);
                } catch (e) {}
              });
            }
            try {
              var origSend = ws.send;
              if (typeof origSend === 'function') {
                ws.send = function () {
                  tapSend(arguments[0]);
                  return origSend.apply(ws, arguments);
                };
              }
            } catch (e) {}
            return ws;
          },
        });
      }
    }

    applyEnabledState();
    var backlog = win.__kimiKeepWarmMetricsFrames || [];
    for (var i = 0; i < backlog.length; i += 1) onFrame(backlog[i]);
    render();
    mount();

    var Observer = win.MutationObserver || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
    var obs = null;
    if (Observer) {
      obs = new Observer(function () {
        scheduleMount();
        var hidden = isHidden();
        if ((row.style.display === 'none') !== hidden) render();
      });
      var target = doc.documentElement || doc.body;
      if (target) obs.observe(target, { childList: true, subtree: true });
    }

    var fetchFn = opts.fetch || win.fetch;
    var AbortCtor = win.AbortController || (typeof AbortController !== 'undefined' ? AbortController : null);
    var pending = null;
    function pollKeepWarm() {
      if (pending || typeof fetchFn !== 'function') return;
      var ctrl = AbortCtor ? new AbortCtor() : null;
      var setT = win.setTimeout || setTimeout;
      var clearT = win.clearTimeout || clearTimeout;
      var request = pending = {};
      function finish(rate) {
        if (pending !== request) return;
        pending = null;
        clearT(timer);
        globalCacheRate = typeof rate === 'number' && rate >= 0 && rate <= 100 ? rate : null;
        render();
      }
      var timer = setT(function () {
        if (ctrl) ctrl.abort();
        finish(null);
      }, 2000);
      var p;
      try {
        p = fetchFn(KEEPWARM_URL, { signal: ctrl ? ctrl.signal : undefined, credentials: 'omit', redirect: 'error', cache: 'no-store' });
      } catch (e) {
        finish(null);
        return;
      }
      Promise.resolve(p).then(function (res) {
        if (!res || res.ok === false || typeof res.json !== 'function') return null;
        return res.json();
      }).then(function (data) {
        finish(data && data.mainCacheHitRate);
      }).catch(function () {
        finish(null);
      });
    }
    var intervalId = null;
    if (!win.location || /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(win.location.origin)) {
      pollKeepWarm();
      intervalId = (win.setInterval || setInterval)(pollKeepWarm, 10000);
    }

    return {
      row: row,
      mount: mount,
      render: render,
      tracker: tracker,
      getConfig: function () { return cfg; },
      destroy: function () {
        if (typeof unsubscribeMetrics === 'function') { try { unsubscribeMetrics(); } catch (e) {} }
        if (win.removeEventListener) win.removeEventListener('resize', reposition);
        if (obs && typeof obs.disconnect === 'function') obs.disconnect();
        pending = null;
        if (intervalId !== null && win.clearInterval) win.clearInterval(intervalId);
        stopLiveTicker();
        if (hoverTimer !== null && win.clearTimeout) win.clearTimeout(hoverTimer);
        hoverTimer = null;
        closeHover();
        closeSettings();
        if (row.parentNode) row.parentNode.removeChild(row);
      },
    };
  }

  root.KimiKeepWarmMetricsUI = { init: init };

  if (typeof window !== 'undefined' && typeof document !== 'undefined' && !root.__KIMI_KW_UI_NO_AUTOINIT) {
    var start = function () { init({ window: window }); };
    if (document.readyState === 'loading' && document.addEventListener) {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  }
}(typeof window !== 'undefined' ? window : (typeof self !== 'undefined' ? self : globalThis)));
