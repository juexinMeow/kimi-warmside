// ==UserScript==
// @name         月之暖面 · Kimi Code 远控指标栏
// @namespace    kimi-warmside/remote-metrics
// @version      1.0.1
// @description  在远控输入框下显示当前上下文用量，点击查看详情。不访问本机代理。
// @match        https://code-rc.kimi.com/devices/*
// @match        https://code-rc.kimi.ai/devices/*
// @run-at       document-idle
// @grant        none
// @noframes
// @license      MIT
// ==/UserScript==

(function () {
  'use strict';

  function supported(location) {
    return ['https://code-rc.kimi.com', 'https://code-rc.kimi.ai'].includes(location.origin)
      && /^\/devices\/[^/]+(?:\/|$)/.test(location.pathname);
  }

  // Read only the active main agent's numeric counters. The session list
  // initializes unknown counters to zero, so ignore an empty 0 / 0 pair.
  function counters(state) {
    const sessions = state?.['kimi.sessions'];
    const id = sessions?.activeSessionId;
    if (!id) return null;
    const usage = state['kimi.agentStates']?.bySession?.[id]?.main?.usage
      ?? sessions.sessions?.find(session => session.id === id)?.usage;
    const used = usage?.contextTokens;
    const max = usage?.contextLimit;
    if (!Number.isSafeInteger(used) || used < 0) return null;
    const validMax = Number.isSafeInteger(max) && max > 0;
    if (!validMax && !used) return null;
    return {
      used: used.toLocaleString('en-US'),
      max: validMax ? max.toLocaleString('en-US') : '—',
      remaining: validMax ? Math.max(0, max - used).toLocaleString('en-US') : '—',
      percent: validMax ? Math.min(100, Math.ceil(used / max * 100)) + '%' : '—',
    };
  }

  // Keep the displayed precision of the context ring when page state is
  // unavailable in the browser's userscript environment.
  function ring(label) {
    if (!label || label.length > 180) return null;
    const match = /(?:已用|Used)\s+([\d,.]+[KM]?)\s*·\s*(?:剩余\s*)?([\d,.]+[KM]?)\s*(?:\/|left of)\s*([\d,.]+[KM]?)\s*\((\d{1,3})%\)$/i.exec(label);
    if (!match || Number(match[4]) > 100 || !parseFloat(match[3])) return null;
    return { used: match[1], remaining: match[2], max: match[3], percent: match[4] + '%' };
  }

  if (typeof document === 'undefined') {
    if (typeof module !== 'undefined') module.exports = { supported, counters, ring };
    return;
  }
  if (!supported(location) || window.top !== window || document.getElementById('kw-remote-metrics')
    || window.KimiKeepWarmMetricsUI) return;

  const row = document.createElement('details');
  row.id = 'kw-remote-metrics';
  row.style.cssText = 'box-sizing:border-box;min-width:0;width:100%;font:12px/1.5 system-ui,sans-serif;color:inherit;font-variant-numeric:tabular-nums;overflow-wrap:anywhere';
  const summary = document.createElement('summary');
  summary.style.cssText = 'cursor:pointer;padding:7px 4px;touch-action:manipulation';
  const info = document.createElement('div');
  info.style.cssText = 'padding:0 4px 6px;white-space:pre-line';
  row.append(summary, info);

  function refresh() {
    if (window.KimiKeepWarmMetricsUI || document.querySelector('.kw-metrics-row')) {
      row.remove();
      return;
    }
    const app = supported(location) && document.getElementById('app');
    const card = app && Array.from(app.querySelectorAll('.composer-card')).find(element =>
      element.getClientRects().length && !element.closest('.empty-composer,.chat-empty,.sc,.side-chat,[aria-hidden="true"]'));
    if (!card) {
      row.open = false;
      row.remove();
      return;
    }
    let data;
    try {
      data = counters(app.__vue_app__?.config?.globalProperties?.$pinia?.state?.value);
    } catch { /* A browser may isolate the page's JavaScript objects. */ }
    data ??= ring(card.querySelector('button.ctx-trigger')?.getAttribute('aria-label'));
    const title = data ? '上下文 ' + data.used + ' / ' + data.max + ' · ' + data.percent : '上下文 —';
    const detail = (data ? '剩余 ' + data.remaining + ' tokens' : '页面未提供可用的上下文数值')
      + '\n首字耗时 — · 输出速度 — · 缓存命中 —';
    if (summary.textContent !== title) summary.textContent = title;
    if (info.textContent !== detail) info.textContent = detail;
    if (card.nextElementSibling !== row) card.after(row);
  }

  refresh();
  // A low-frequency refresh also detects SPA remounts without observing chat messages.
  window.setInterval(() => { if (!document.hidden) refresh(); }, 1000);
  document.addEventListener('visibilitychange', refresh);
})();
