'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { isChatPath, upstreamUrl, forwardHeaders, readBody, sendUpstream } = require('./proxy');
const { KeepWarmEngine } = require('./keepwarm');
const { QuotaMonitor } = require('./quota');
const { SessionMetadata } = require('./sessions-meta');
const { StateStore, readProviderAuth, defaultConfigPath } = require('./persist');
const { MainCacheHitRate } = require('./main-cache');
const { KimiLedger } = require('./kimi-ledger');
const { Forecaster, accountKeyOf } = require('./forecast');
const { RoiLedger } = require('./roi');
const setup = require('./setup');
const { createDiagnostics, networkReason } = require('./diagnostics');

const UI_PATH = path.join(__dirname, 'ui.html');

function pad2(n) { return String(n).padStart(2, '0'); }

function hhmm(ms) {
  if (!ms) return '窗口结束时';
  const d = new Date(ms);
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function localRequest(req, publicRead = false) {
  const { remoteAddress, localPort } = req.socket;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remoteAddress)) return false;
  const host = req.headers.host;
  const suffix = localPort === 80 ? '' : ':' + localPort;
  if (!['127.0.0.1', 'localhost', '[::1]'].some(name => host === name + suffix)) return false;
  if (publicRead) return true;
  const site = req.headers['sec-fetch-site'];
  const origin = req.headers.origin;
  return (origin === undefined || origin === 'http://' + host) && (site === undefined || site === 'same-origin');
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff' });
  res.end(body);
}

function createApp(config, options = {}) {
  const state = { config: { ...config } };
  const getConfig = () => state.config;
  const nowMs = options.now || Date.now;
  const diagnostics = createDiagnostics(nowMs);
  let capturedAuth = null;
  const dataDir = state.config.dataDir || null;
  const canDiscover = dataDir && state.config.kimiConfigPath !== false && !state.config.quotaApiKey;
  const official = 'https://api.kimi.com/coding/v1';
  const officialQuota = state.config.upstream?.replace(/\/+$/, '') === official &&
    (!state.config.quotaUrl || state.config.quotaUrl === official + '/usages');
  let requestAuth = false;
  function configuredAuth() {
    const info = readProviderAuth(state.config.kimiConfigPath || defaultConfigPath(), state.config.port);
    if (!info || (info.quotaOnly && !officialQuota)) return null;
    return { authorization: 'Bearer ' + info.key, quotaOnly: info.quotaOnly };
  }
  const replayAuth = () => capturedAuth?.quotaOnly ? null : capturedAuth;
  // Existing snapshots can resume only after the replay binding check. Never
  // send a discovered credential to a custom quota endpoint automatically.
  if (canDiscover && (officialQuota || fs.existsSync(path.join(dataDir, 'state.json')))) {
    capturedAuth = configuredAuth();
  }
  const getAccountKey = () => accountKeyOf(capturedAuth || { apiKey: state.config.quotaApiKey });
  const requestKey = headers => accountKeyOf({ authorization: headers?.authorization, apiKey: headers?.['x-api-key'] });

  const quota = new QuotaMonitor({
    getConfig,
    getAuth: () => {
      if (canDiscover && !requestAuth) {
        if (!officialQuota) return null;
        const next = configuredAuth();
        if (next?.authorization !== capturedAuth?.authorization || next?.quotaOnly !== capturedAuth?.quotaOnly) replaceAuth(next);
      }
      if (capturedAuth) return capturedAuth;
      if (state.config.quotaApiKey) return { apiKey: state.config.quotaApiKey };
      return null;
    },
    now: options.now,
  });
  const meta = new SessionMetadata({ getConfig });

  const forecasterRef = { current: null };
  const roi = new RoiLedger({
    getAccountKey,
    getConfig,
    now: options.now,
    getFit: () => (forecasterRef.current ? forecasterRef.current.fits : null),
    getPlanHint: () => (quota.snapshot() || {}).planHint || null,
  });

  // Every chat response the proxy answers is one usage sample for the
  // forecaster: timestamp, model and token bucket.
  const proxySamples = [];
  const PROXY_SAMPLE_CAP = 2000;
  function recordProxyUsage(item) {
    if (!item?.usage || item.accountKey !== getAccountKey()) return;
    proxySamples.push({
      ts: (options.now || Date.now)(),
      accountKey: item.accountKey,
      model: String(item.model || '').split('/').pop() || 'unknown',
      rawModel: String(item.rawModel || item.model || ''),
      uncachedInputTokens: Math.max(0, item.usage.promptTokens - item.usage.cacheRead - (item.usage.cacheCreation || 0)),
      cacheRead: Math.max(0, item.usage.cacheRead || 0),
      cacheWrite: Math.max(0, item.usage.cacheCreation || 0),
      outputTokens: Math.max(0, item.usage.outputTokens || 0),
      streamMs: Number(item.streamMs) > 0 ? Number(item.streamMs) : null,
      kind: 'step',
      agentId: item.agentId || 'main',
      sessionId: item.sessionId || null,
    });
    if (proxySamples.length > PROXY_SAMPLE_CAP) proxySamples.splice(0, proxySamples.length - PROXY_SAMPLE_CAP);
  }

  let store = null;
  const engine = new KeepWarmEngine({
    getConfig,
    getReplayAuth: replayAuth,
    onEvent: (type, session) => diagnostics.record(type, {
      id: session?.id, reason: type === 'stopped' ? session?.stopReason : null,
      hardStopKind: type === 'quota_hard_stop' ? quota.snapshot().hardStopKind : null,
    }),
    quota,
    roi,
    meta: state.config.sessionsDir === false ? null : meta,
    now: options.now,
    onChange: () => { if (store) store.markDirty(); },
    sendReplay: async (session, body, headers, signal) => {
      const h = { ...headers };
      delete h['content-length'];
      h['content-length'] = String(body.length);
      const event = { id: session.id, start: nowMs(), model: session.model, stream: false,
        protocol: session.path.split('?')[0].split('/').filter(Boolean).pop() };
      const account = getAccountKey();
      try {
        const target = upstreamUrl(state.config.upstream, session.path);
        const result = await sendUpstream(target, 'POST', h, body, null, signal);
        event.status = result.status;
        event.usage = result.usage;
        if (result.failed && result.status >= 200 && result.status < 300) { event.reason = 'stream_failed'; return { status: 502 }; }
        if (result.status >= 200 && result.status < 300 && !(result.usage?.promptTokens > 0)) event.reason = 'missing_usage';
        return { status: result.status, usage: result.usage };
      } catch (err) {
        event.reason = networkReason(err);
        throw err;
      } finally {
        if (account === getAccountKey()) diagnostics.record('replay', event);
      }
    },
  });

  if (dataDir) {
    store = new StateStore({
      dir: dataDir,
      engine,
      getConfig,
      now: options.now,
      limits: state.config.persistLimits,
      onWrite: (stage, code) => diagnostics.record(code ? 'state_write_failed' : 'state_write_recovered', { stage, code }),
    });
    const loaded = store.load();
    if (loaded && loaded.restored) {
      engine.syncReplayAuth(replayAuth());
      // A restart, a sleep or an offline spell leaves the old prefixes cold.
      const expired = typeof engine.enforceCacheGuard === 'function' ? engine.enforceCacheGuard() : 0;
      engine.emit('restored', null, '已从本地状态恢复 ' + loaded.restored + ' 个会话' +
        (expired ? '，其中 ' + expired + ' 个缓存已过期，已停止保温' : ''));
    }
  }

  function replaceAuth(next) {
    const previous = getAccountKey();
    capturedAuth = next;
    if (previous !== getAccountKey()) {
      diagnostics.reset();
      proxySamples.length = 0;
      quota.resetAccount();
      forecaster.syncAccount();
      roi.syncAccount();
    }
    engine.syncReplayAuth(replayAuth());
  }

  let pendingGateCheck = null;
  function captureAuth(headers) {
    const authorization = headers.authorization;
    const apiKey = headers['x-api-key'];
    if (!authorization && !apiKey) return;
    const next = { authorization, apiKey, userAgent: headers['user-agent'] };
    const changed = !capturedAuth || capturedAuth.quotaOnly || capturedAuth.authorization !== authorization || capturedAuth.apiKey !== apiKey;
    const previousQuota = changed ? quota.snapshot() : null;
    requestAuth = true;
    if (changed) {
      replaceAuth(next);
      // Resetting account history must not let a near-cutoff request race
      // the new reading. Only the new credential's result may decide the gate.
      const nearLimit = previousQuota.available && previousQuota.source !== 'override' &&
        previousQuota.usedPercent >= Math.max(0, Number(state.config.quotaCutoffPercent) - 5);
      const poll = quota.refresh(nearLimit ? 3000 : undefined).catch(() => {});
      pendingGateCheck = nearLimit ? poll : null;
      poll.finally(() => { if (pendingGateCheck === poll) pendingGateCheck = null; });
    } else capturedAuth = next;
  }

  const mainCache = new MainCacheHitRate({ getConfig, engine });

  const ledger = new KimiLedger({ getConfig });
  const forecaster = new Forecaster({
    getAccountKey,
    getConfig,
    quota,
    ledger,
    dataDir: state.config.dataDir || null,
    getProxySamples: () => proxySamples,
    getSessions: () => {
      const out = [];
      for (const s of engine.sessions.values()) out.push({ accountKey: requestKey(s.headers), model: s.model, prefixTokens: s.prefixTokens, status: s.status });
      return out;
    },
    isPaused: () => !!engine.paused,
    now: options.now,
  });
  forecasterRef.current = forecaster;
  forecaster.load();
  // Quota polls only record the window list here; the wire scan runs on its own
  // timer so a streaming request never waits for JSONL parsing.
  quota.onWindows = (parsed, info) => {
    diagnostics.record('quota_poll', { hardStopKind: quota.snapshot().hardStopKind });
    try {
      forecaster.observe({
        windows: parsed.windows,
        usedPercent: parsed.fiveHour ? parsed.fiveHour.usedPercent : null,
        resetAt: parsed.fiveHour ? parsed.fiveHour.resetAt : null,
        checkedAt: info.at,
        quantum: quota.snapshot().quantum,
        cutoffPercent: state.config.quotaCutoffPercent,
        hardStopPercent: state.config.quotaHardStopPercent,
      }, { at: info.at });
    } catch { diagnostics.record('forecast_error', { reason: 'internal' }); }
  };
  const scanAndForecast = () => {
    try {
      ledger.poll();
      const snapshot = quota.snapshot();
      if (snapshot.checkedAt && !snapshot.error && snapshot.source === 'api') {
        forecaster.observe(snapshot, { at: snapshot.checkedAt });
      }
    } catch { diagnostics.record('scan_error', { reason: 'internal' }); }
  };
  let forecastTimer = null;
  // The scan timer only exists while the app is serving, and the first wire
  // scan is deferred so it cannot delay a request that is already streaming.
  const startForecast = () => {
    if (forecastTimer) return;
    forecastTimer = setInterval(scanAndForecast, 60000);
    forecastTimer.unref?.();
    setTimeout(() => { try { ledger.poll(true); } catch { /* ignore */ } }, 10000).unref?.();
  };

  let quotaRefreshTimer = null;
  let lastQuotaRefreshScheduledAt = 0;
  function scheduleQuotaRefresh() {
    const now = Date.now();
    if (quotaRefreshTimer) return;
    const wait = Math.max(0, 5000 - (now - lastQuotaRefreshScheduledAt));
    quotaRefreshTimer = setTimeout(() => {
      quotaRefreshTimer = null;
      lastQuotaRefreshScheduledAt = Date.now();
      quota.refresh().catch(() => {});
    }, wait);
    quotaRefreshTimer.unref?.();
  }

  async function refreshQuotaIfStaleHighWater() {
    const q = quota.snapshot();
    if (!q.available || q.usedPercent === null) return;
    const cutoff = Number(state.config.quotaCutoffPercent);
    const highWater = Math.max(0, cutoff - 5);
    if (q.usedPercent < highWater) return;
    const checkedAt = q.checkedAt || 0;
    if (Date.now() - checkedAt <= 8000) return;
    try {
      await Promise.race([
        quota.refresh(3000),
        new Promise(resolve => setTimeout(resolve, 3000)),
      ]);
    } catch { /* keep the previous reading */ }
  }

  function isLoopback(req) {
    const remote = req.socket.remoteAddress || '';
    return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote);
  }

  function cutoffBody() {
    const q = quota.snapshot();
    const pct = q.usedPercent === null ? state.config.quotaCutoffPercent : q.usedPercent;
    if (engine.paused) {
      const message = '当前 5 小时额度已达 ' + pct.toFixed(1) + '%，主对话触发额度保护。保温已手动停止。';
      return JSON.stringify({ error: { type: 'rate_limit_error', message } });
    }
    const message = '[缓存保温已保护] 当前 5 小时额度已达 ' + pct.toFixed(1) + '%，已暂停主对话并留出余量维持缓存。预计 ' +
      hhmm(q.resetAt) + ' 窗口刷新，届时点击右侧「继续」即可无损接着跑。（控制台：http://127.0.0.1:' + state.config.port + '）';
    return JSON.stringify({ error: { type: 'rate_limit_error', message } });
  }

  function statusPayload() {
    const q = quota.snapshot();
    const sessions = engine.listSessions();
    const flat = [];
    for (const s of sessions) { flat.push(s); for (const c of s.children || []) flat.push(c); }
    const active = engine.paused || q.hardStopped ? [] : flat.filter(s => s.hasSnapshot && s.warmEnabled && s.status !== 'stopped' && s.state !== 'skipped_small' && s.state !== 'skipped_model');
    const windows = Array.isArray(q.windows) ? q.windows : [];
    const windowOf = id => windows.find(w => w && w.id === id) || null;
    const percentOf = w => (w && Number.isFinite(Number(w.usedPercent)) ? Number(Number(w.usedPercent).toFixed(2)) : null);
    const monthTotal = windowOf('month_total');
    const monthCode = windowOf('month_code');
    const monthResetAt = [monthTotal, monthCode]
      .map(w => (w ? Number(w.resetAt) : null))
      .find(v => Number.isFinite(v) && v > 0) || null;
    return {
      ok: true,
      version: 1,
      now: engine.now(),
      port: state.config.port,
      paused: engine.paused,
      abortedAt: engine.abortedAt || null,
      undoDeadlineAt: engine.paused ? (engine.undoDeadlineAt || engine.undoDeadline()) : null,
      quota: {
        available: q.available,
        usedPercent: q.usedPercent === null || q.usedPercent === undefined ? null : Number(q.usedPercent.toFixed(2)),
        resetAt: q.resetAt,
        resetLabel: q.resetAt ? hhmm(q.resetAt) : null,
        cutoffPercent: q.cutoffPercent,
        hardStopPercent: q.hardStopPercent,
        gated: !!q.gated,
        hardStopped: !!q.hardStopped,
        hardStopKind: q.hardStopKind || null,
        hardStopReason: q.hardStopReason || null,
        source: q.source,
        error: q.error,
        checkedAt: q.checkedAt,
      },
      quotaPercent: q.usedPercent === null || q.usedPercent === undefined ? null : Number(q.usedPercent.toFixed(2)),
      monthTotalPercent: percentOf(monthTotal),
      monthCodePercent: percentOf(monthCode),
      monthResetAt,
      gated: !!q.gated,
      activeWarmingCount: active.length,
      totals: {
        heartbeats: engine.totals.heartbeats,
        heartbeatCost: Number(engine.totals.heartbeatCost.toFixed(2)),
        savedEstimate: Math.round(engine.totals.savedEstimate),
      },
      config: {
        intervalMinutes: state.config.intervalMinutes,
        minPrefixTokens: state.config.minPrefixTokens,
        cacheDiscountRatio: state.config.cacheDiscountRatio,
        breakEvenFraction: state.config.breakEvenFraction,
        quotaCutoffPercent: state.config.quotaCutoffPercent,
        quotaHardStopPercent: state.config.quotaHardStopPercent,
        idleCapMinutes: Number(state.config.idleCapMinutes) || 240,
        activeTaskCapMinutes: Number(state.config.activeTaskCapMinutes) || 480,
        cacheTtlGuardMinutes: Number(state.config.cacheTtlGuardMinutes) || 30,
        consecutiveMissLimit: Number(state.config.consecutiveMissLimit) || 2,
        upstream: state.config.upstream,
      },
      sessions,
      warmedMs: active.length ? Math.max(...active.map(s => s.warmedMs)) : 0,
      warmedLabel: active.length ? active.reduce((a, b) => (b.warmedMs > a.warmedMs ? b : a)).warmedLabel : '0m',
      recentEvents: engine.events.slice(0, 60),
      metadataDir: meta.dir,
      forecast: forecaster.summary(),
      persistence: {
        state: store && { dirty: store.dirty, lastWriteAt: store.lastWriteAt, error: store.lastError },
        fit: forecaster.store.file && { dirty: forecaster.store.dirty, lastWriteAt: forecaster.store.lastWriteAt, error: forecaster.store.lastError },
      },
      roi: roi.summary(),
      ...mainCache.compute(),
      setup: setup.status({ configPath: state.config.kimiConfigPath, port: state.config.port }),
    };
  }

  async function handleApi(req, res, url) {
    if (!url.pathname.startsWith('/api/')) return false;
    // Only the two read-only summaries are used by cross-origin desktop widgets.
    const publicRead = ['/api/quota', '/api/cache-rate'].includes(url.pathname) && ['GET', 'OPTIONS'].includes(req.method);
    if (!localRequest(req, publicRead)) { sendJson(res, 403, { ok: false }); return true; }
    if (publicRead) {
      res.setHeader('access-control-allow-origin', '*');
      res.setHeader('access-control-allow-methods', 'GET,OPTIONS');
      res.setHeader('access-control-allow-headers', 'content-type');
    } else {
      res.setHeader('cross-origin-resource-policy', 'same-origin');
    }
    if (url.pathname === '/api/diagnostics') {
      if (req.method !== 'POST' || req.headers['x-kimi-diagnostics'] !== 'export') {
        sendJson(res, 403, { ok: false }); return true;
      }
      try {
        const report = diagnostics.report({ engine, quota, config: state.config, store, fit: forecaster.store });
        res.setHeader('content-disposition', 'attachment; filename="kimi-keepwarm-diagnostics.json"');
        sendJson(res, 200, report);
      } catch {
        sendJson(res, 500, { ok: false, error: 'diagnostics_unavailable' });
      }
      return true;
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return true; }
    if (url.pathname === '/api/cache-rate' && req.method === 'GET') {
      sendJson(res, 200, { mainCacheHitRate: mainCache.compute().mainCacheHitRate });
      return true;
    }
    const control = url.pathname.match(/^\/api\/(?:sessions\/([a-f0-9]{16})(?:\/(\w+))?|(?:setup\/|quota\/)?(\w+))$/);
    const operation = {};
    if (control && ['POST', 'DELETE'].includes(req.method)) {
      const start = nowMs();
      const action = req.method === 'DELETE' ? 'remove' : control[2] || control[3];
      res.once('finish', () => diagnostics.record(action, {
        id: control[1], status: res.statusCode, start, reason: operation.reason,
      }));
    }
    if (url.pathname === '/api/status' && req.method === 'GET') {
      if (typeof engine.enforceCacheGuard === 'function') engine.enforceCacheGuard();
      sendJson(res, 200, statusPayload());
      return true;
    }
    if (url.pathname === '/api/quota' && req.method === 'GET') {
      const q = quota.snapshot();
      const { available, usedPercent, resetAt, cutoffPercent, hardStopPercent, gated, hardStopped, source, checkedAt } = q;
      const windows = (q.windows || []).map(({ id, usedPercent, resetAt }) => ({ id, usedPercent, resetAt }));
      const month = id => windows.find(w => w.id === id);
      sendJson(res, 200, { ok: true, quotaPercent: usedPercent,
        monthTotalPercent: month('month_total')?.usedPercent ?? null,
        monthCodePercent: month('month_code')?.usedPercent ?? null,
        monthResetAt: month('month_total')?.resetAt || month('month_code')?.resetAt || null,
        quota: { available, usedPercent, resetAt, cutoffPercent, hardStopPercent,
          gated, hardStopped, hardStopKind: q.hardStopKind || null, hardStopReason: q.hardStopReason || null, source, checkedAt, windows, stale: !!q.error && !q.partial, windowRolled: !!q.windowRolled,
          monthTotalPercent: month('month_total')?.usedPercent ?? null,
        monthCodePercent: month('month_code')?.usedPercent ?? null,
        monthResetAt: month('month_total')?.resetAt || month('month_code')?.resetAt || null } });
      return true;
    }
    if (url.pathname === '/api/forecast' && req.method === 'GET') { sendJson(res, 200, forecaster.value()); return true; }
    if (url.pathname === '/api/quota/refresh' && req.method === 'POST') { await quota.refresh(); sendJson(res, 200, statusPayload()); return true; }
    if (req.method === 'POST' && ['/api/pause', '/api/abort', '/api/undo'].includes(url.pathname)) {
      let paused = url.pathname === '/api/abort';
      if (url.pathname === '/api/pause') {
        let body;
        try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { /* reject implicit toggles */ }
        if (typeof body?.paused !== 'boolean') {
          sendJson(res, 400, { ok: false, error: 'paused_boolean_required' });
          return true;
        }
        paused = body.paused;
      }
      const result = engine.setPaused(paused, store ? () => store.writeNow() : undefined);
      // Acknowledge the manual switch only after the atomic state write.
      const saved = !result.error && (!store || !store.dirty || store.flush());
      if (!saved) operation.reason = 'state_write_failed';
      sendJson(res, saved ? 200 : 503, { ...statusPayload(), ...(saved ? {} : { ok: false, error: 'state_write_failed' }) });
      return true;
    }
    if (url.pathname === '/api/config' && req.method === 'POST') {
      let body = {};
      try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { sendJson(res, 400, { ok: false, error: 'invalid_json' }); return true; }
      const allowed = ['intervalMinutes', 'minPrefixTokens', 'cacheDiscountRatio', 'breakEvenFraction', 'quotaCutoffPercent',
        'quotaHardStopPercent', 'quotaOverridePercent', 'warmSubagentsByDefault', 'quotaPollSeconds',
        'idleCapMinutes', 'activeTaskCapMinutes', 'cacheTtlGuardMinutes'];
      for (const k of allowed) {
        if (!(k in body)) continue;
        if (k === 'quotaOverridePercent' && (body[k] === null || body[k] === '')) { delete state.config.quotaOverridePercent; continue; }
        const v = k === 'warmSubagentsByDefault' ? !!body[k] : Number(body[k]);
        if (typeof v === 'number' && !Number.isFinite(v)) continue;
        state.config[k] = v;
      }
      if (store && 'quotaOverridePercent' in body) store.markDirty();
      sendJson(res, 200, statusPayload());
      return true;
    }
    if (url.pathname === '/api/shutdown' && req.method === 'POST') {
      const remote = req.socket.remoteAddress || '';
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) { sendJson(res, 403, { ok: false }); return true; }
      sendJson(res, 200, { ok: true });
      setImmediate(() => { shutdown().finally(() => process.exit(0)); });
      return true;
    }
    const m = url.pathname.match(/^\/api\/sessions\/([a-f0-9]+)\/(stop|ping|toggle|promote|extend|resume)$/);
    if (m && req.method === 'POST') {
      const [, id, action] = m;
      if (engine.paused && action !== 'stop' && engine.sessions.has(id)) {
        operation.reason = 'paused';
        sendJson(res, 409, { ...statusPayload(), ok: false, error: 'paused' });
        return true;
      }
      if (action === 'stop') {
        const ok = engine.stopById(id);
        if (ok && store && !store.flush()) operation.reason = 'state_write_failed';
        sendJson(res, operation.reason ? 503 : ok ? 200 : 404, {
          ...statusPayload(), ok: ok && !operation.reason, ...(operation.reason ? { error: operation.reason } : {}),
        });
      } else if (action === 'ping') {
        const r = await engine.pingById(id);
        operation.reason = r.error;
        sendJson(res, r.ok ? 200 : 409, { ...statusPayload(), ...r });
      } else if (action === 'resume') {
        const r = engine.resumeById(id, store ? () => store.writeNow() : undefined);
        operation.reason = r.error;
        const status = r.ok ? 200 : r.error === 'not_found' ? 404 : r.error === 'state_write_failed' ? 503 : 409;
        sendJson(res, status, { ...statusPayload(), ...r });
      } else if (action === 'promote') {
        const s = engine.promoteById(id);
        sendJson(res, s ? 200 : 404, { ok: !!s, ...statusPayload() });
      } else if (action === 'extend') {
        let body = {};
        try { const raw = await readBody(req); if (raw.length) body = JSON.parse(raw.toString('utf8')); } catch { body = {}; }
        const s = engine.extendById(id, typeof body.extended === 'boolean' ? body.extended : undefined);
        sendJson(res, s ? 200 : 404, { ok: !!s, ...statusPayload() });
      } else {
        let body = {};
        try { const raw = await readBody(req); if (raw.length) body = JSON.parse(raw.toString('utf8')); } catch { body = {}; }
        const s = engine.toggleById(id, typeof body.enabled === 'boolean' ? body.enabled : undefined);
        sendJson(res, s ? 200 : 404, { ok: !!s, ...statusPayload() });
      }
      return true;
    }
    const mSession = url.pathname.match(/^\/api\/sessions\/([a-f0-9]+)$/);
    if (mSession && req.method === 'DELETE') {
      const id = mSession[1];
      const ok = engine.removeById(id);
      if (!ok) sendJson(res, 404, { ok: false, error: 'not_found' });
      else sendJson(res, 200, { ok: true, id });
      return true;
    }
    if (url.pathname === '/api/setup/status' && req.method === 'GET') {
      if (!isLoopback(req)) { sendJson(res, 403, { ok: false }); return true; }
      sendJson(res, 200, { ok: true, ...setup.status({ configPath: state.config.kimiConfigPath, port: state.config.port }) });
      return true;
    }
    if (url.pathname === '/api/setup/apply' && req.method === 'POST') {
      if (!isLoopback(req)) { sendJson(res, 403, { ok: false }); return true; }
      let body = {};
      try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { sendJson(res, 400, { ok: false, error: 'invalid_json' }); return true; }
      try {
        const result = await setup.apply({
          expectedRevision: body.expectedRevision,
          configPath: body.configPath || state.config.kimiConfigPath,
          apiKey: typeof body.apiKey === 'string' && body.apiKey ? body.apiKey : undefined,
          switchDefaultModel: body.switchDefaultModel !== false,
          hideOfficialModels: !!body.hideOfficialModels,
          syncModels: body.syncModels !== false,
          port: state.config.port,
          modelsUrl: state.config.modelsUrl,
        });
        sendJson(res, 200, result);
      } catch (e) {
        if (e.code === 'setup_conflict') sendJson(res, 409, { ok: false, code: e.code, error: e.message });
        else sendJson(res, 500, { ok: false, error: '无法应用接入配置，请检查配置文件及写入权限。' });
      }
      return true;
    }
    if (url.pathname === '/api/setup/restore' && req.method === 'POST') {
      if (!isLoopback(req)) { sendJson(res, 403, { ok: false }); return true; }
      let body = {};
      try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { body = {}; }
      try { sendJson(res, 200, setup.restore({ configPath: body.configPath || state.config.kimiConfigPath })); }
      catch (e) { sendJson(res, 500, { ok: false, error: String(e && e.message || e) }); }
      return true;
    }
    if (url.pathname.startsWith('/api/')) { sendJson(res, 404, { ok: false, error: 'not_found' }); return true; }
    return false;
  }

  // Keep ordering only while requests for this fingerprint overlap.
  const requests = new Map();
  let sequence = 0;
  async function handleProxy(req, res) {
    const order = ++sequence;
    const start = nowMs();
    const url = new URL(req.url, 'http://127.0.0.1');
    const body = await readBody(req);
    const headers = forwardHeaders(req.headers);
    const accountKey = requestKey(req.headers);
    captureAuth(req.headers);

    let parsed = null;
    const chat = req.method === 'POST' && isChatPath(url.pathname);
    if (chat && body.length) {
      try { parsed = JSON.parse(body.toString('utf8')); } catch { parsed = null; }
    }

    const id = chat && parsed && typeof parsed === 'object' ? engine.fingerprint(parsed) : null;
    const event = chat ? { start, id, model: parsed?.model, stream: !!parsed?.stream,
      protocol: url.pathname.split('/').filter(Boolean).pop() } : null;
    const pending = id && (requests.get(id) || { count: 0, committed: 0 });
    if (pending) {
      requests.set(id, pending);
      pending.count++;
    }
    try {
      if (id) {
        if (pendingGateCheck) await pendingGateCheck;
        else await refreshQuotaIfStaleHighWater();
        const q = quota.snapshot();
        if (q.gated) {
          event.status = 429;
          event.reason = 'gated';
          engine.emit('gated', engine.sessions.get(id), '5 小时额度已达 ' + Number(q.usedPercent).toFixed(1) + '%，已拦截新请求' +
            (engine.paused ? '，保温已手动停止' : '，余量留给保温'));
          res.writeHead(429, { 'content-type': 'application/json; charset=utf-8', 'retry-after': '60' });
          res.end(cutoffBody());
          return;
        }
      }
      if (res.destroyed) { if (event) event.reason = 'disconnected'; return; }
      const target = upstreamUrl(state.config.upstream, req.url);
      const result = await sendUpstream(target, req.method, headers, body, res);
      if (event) {
        event.status = result.status;
        event.usage = result.usage;
        if (!id) event.reason = 'bad_payload';
        else if (result.failed && result.status >= 200 && result.status < 300) event.reason = 'stream_failed';
        else if (result.status >= 200 && result.status < 300 && !(result.usage?.promptTokens > 0)) event.reason = 'missing_usage';
      }
      if (!id || engine.closed || result.failed || result.status < 200 || result.status >= 300) return;
      scheduleQuotaRefresh();
      // Missing usage cannot establish that this prefix was processed.
      if (!(result.usage?.promptTokens > 0)) return;
      let session = engine.sessions.get(id);
      if (accountKey && accountKey !== getAccountKey()) return;
      if (order > pending.committed) {
        pending.committed = order;
        session = engine.observeRequest({ rawBody: body, body: parsed, headers, path: url.pathname + url.search });
        engine.observeResponse(session, result.usage);
        event.reason = session.skipReason;
      } else {
        event.reason = 'superseded';
      }
      const model = parsed.model === 'kimi-for-coding' && result.model ? result.model : parsed.model;
      recordProxyUsage({ model, rawModel: parsed.model, accountKey, usage: result.usage, sessionId: session?.localSessionId, agentId: session?.localAgentId || 'main' });
    } catch (err) {
      if (event) event.reason = networkReason(err);
      throw err;
    } finally {
      if (event && (!accountKey || accountKey === getAccountKey())) diagnostics.record('chat', event);
      if (pending && --pending.count === 0) requests.delete(id);
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (!localRequest(req, true)) { sendJson(res, 403, { ok: false }); return; }
      res.setHeader('x-frame-options', 'DENY');
      res.setHeader('content-security-policy', "frame-ancestors 'none'; base-uri 'none'; connect-src 'self'");
      fs.readFile(UI_PATH, (err, data) => {
        if (err) { res.writeHead(500); res.end('ui missing'); return; }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(data);
      });
      return;
    }
    handleApi(req, res, url).then(done => {
      if (!done) return handleProxy(req, res);
    }).catch(err => {
      if (!res.headersSent && !res.destroyed) sendJson(res, 500, { ok: false, error: String(err && err.message || err) });
    });
  });

  function shutdown() {
    if (quotaRefreshTimer) clearTimeout(quotaRefreshTimer);
    if (forecastTimer) clearInterval(forecastTimer);
    engine.shutdown();
    quota.stop();
    try { forecaster.close(); } catch { /* best effort */ }
    if (store && !store.close()) console.error('保温状态保存失败', store.lastError);
    if (forecaster.store.dirty) console.error('额度预测保存失败', forecaster.store.lastError);
    return new Promise(resolve => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  return {
    server,
    engine,
    quota,
    meta,
    forecaster,
    ledger,
    config: state.config,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(state.config.port, '127.0.0.1', () => {
          startForecast();
          resolve(server.address());
        });
      });
    },
    store,
    shutdown,
    close() {
      if (forecastTimer) clearInterval(forecastTimer);
      engine.shutdown();
      quota.stop();
      try { forecaster.close(); } catch { /* best effort */ }
      if (store && !store.close()) console.error('保温状态保存失败', store.lastError);
      if (forecaster.store.dirty) console.error('额度预测保存失败', forecaster.store.lastError);
      return new Promise(resolve => server.close(() => resolve()));
    },
  };
}

module.exports = { createApp };
