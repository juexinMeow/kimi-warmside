'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LIMITS = {
  maxSessions: 16,
  inactiveMs: 6 * 3600000,
  stoppedMs: 2 * 3600000,
  maxPayloadBytes: 2 * 1024 * 1024,
  maxFileBytes: 16 * 1024 * 1024,
  debounceMs: 30000,
  historyLimit: 60,
};

const SECRET_HEADERS = new Set(['authorization', 'x-api-key', 'api-key', 'cookie', 'proxy-authorization']);

function lastActiveAt(s) {
  return Math.max(s.lastRealAt || 0, s.lastHeartbeatAt || 0, s.createdAt || 0);
}

function stripSecrets(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (SECRET_HEADERS.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

// A first quota poll may precede every chat. Resolve the configured model's
// provider first and never guess between accounts or unrelated local services.
function readProviderAuth(file, port) {
  let text;
  try { text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { return null; }
  const providers = new Map(), models = new Map();
  const root = Object.create(null);
  let current = root;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith('[')) {
      const m = t.match(/^\[(providers|models)\.(?:"([^"]+)"|'([^']+)'|([\w-]+))\]\s*(?:#.*)?$/);
      current = null;
      if (!m) continue;
      const table = m[1] === 'providers' ? providers : models;
      const name = m[2] ?? m[3] ?? m[4];
      if (table.has(name)) return null;
      current = Object.create(null);
      table.set(name, current);
      continue;
    }
    if (!current) continue;
    // Credentials of other providers and nested OAuth tables are never candidates.
    if (/^api_key\s*=/.test(t) && current !== providers.get('managed:kimi-code') &&
        current !== providers.get('Kimi For Coding')) continue;
    const kv = t.match(/^(default_model|provider|type|base_url|api_key)\s*=\s*(?:"([^"\\]*)"|'([^']*)')\s*(?:#.*)?$/);
    if (!kv) continue;
    if (kv[1] in current) return null;
    current[kv[1]] = kv[2] ?? kv[3];
  }
  const selected = root.default_model ? models.get(root.default_model)?.provider : null;
  if (root.default_model && !selected) return null;
  const matchesLocal = base => Number(port) > 0 && ['127.0.0.1', 'localhost', '[::1]']
    .some(host => base === 'http://' + host + ':' + port + '/coding/v1');
  if (selected && selected !== 'managed:kimi-code' && selected !== 'Kimi For Coding') {
    // Setup supports keeping a non-Kimi default. Its only independent source
    // is this proxy's unique explicit binding, never another account's key.
    const other = providers.get(selected);
    const bound = providers.get('Kimi For Coding');
    if (!other?.base_url || !bound?.api_key || /\s/.test(bound.api_key) ||
        !matchesLocal(bound.base_url?.replace(/\/$/, '')) ||
        (bound.type && bound.type !== 'kimi') || providers.get('managed:kimi-code')?.api_key) return null;
    let endpoint;
    try { endpoint = new URL(other.base_url); } catch { return null; }
    if (!['http:', 'https:'].includes(endpoint.protocol) || /kimi|moonshot/i.test(root.default_model)) return null;
    for (const [name, p] of providers) {
      if (name === 'managed:kimi-code' || name === 'Kimi For Coding') continue;
      if (/kimi|moonshot/i.test(name + ' ' + (p.type || '') + ' ' + (p.base_url || ''))) return null;
      if (p.base_url) {
        try {
          const url = new URL(p.base_url);
          if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && Number(url.port) === Number(port)) return null;
        } catch { return null; }
      }
    }
    return { key: bound.api_key, quotaOnly: true };
  }
  const keys = new Set();
  for (const [name, p] of providers) {
    if (selected && selected !== name) continue;
    if (!p.api_key || /\s/.test(p.api_key) || !p.base_url) continue;
    const base = p.base_url.replace(/\/$/, '');
    const managed = name === 'managed:kimi-code' && base === 'https://api.kimi.com/coding/v1';
    const local = name === 'Kimi For Coding' && matchesLocal(base);
    if (managed || local) keys.add(p.api_key);
  }
  return keys.size === 1 ? { key: [...keys][0], quotaOnly: false } : null;
}

function readApiKeyFromConfig(file, port) {
  const auth = readProviderAuth(file, port);
  return auth && !auth.quotaOnly ? auth.key : null;
}

function defaultConfigPath() {
  return require('./setup').resolveConfigPath();
}

// Retain dirty data after an I/O failure. Retry at 1, 2, 4, ... up to 60 seconds.
function scheduleRetry(store, write) {
  store.dirty = true;
  if (store.closed || store.timer) return;
  store.failures = Math.min(7, (store.failures || 0) + 1);
  store.timer = setTimeout(() => {
    store.timer = null;
    if (store.dirty && !store.closed) write();
  }, Math.min(60000, 1000 * 2 ** (store.failures - 1)));
  store.timer.unref?.();
}

class StateStore {
  constructor(options) {
    this.dir = options.dir;
    this.file = path.join(this.dir, 'state.json');
    this.engine = options.engine;
    this.getConfig = options.getConfig;
    this.limits = { ...LIMITS, ...(options.limits || {}) };
    this.now = options.now || Date.now;
    this.dirty = false;
    this.lastWriteAt = 0;
    this.timer = null;
    this.writes = 0;
    this.closed = false;
    this.lastError = null;
    this.onWrite = options.onWrite;
  }

  markDirty() {
    if (this.closed) return;
    this.dirty = true;
    if (this.timer) return;
    // Group a burst arriving just after a quiet period into a single write.
    const wait = this.limits.debounceMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.dirty) this.writeNow();
    }, wait);
    this.timer.unref?.();
  }

  snapshot() {
    const now = this.now();
    const cfg = this.getConfig();
    const candidates = [...this.engine.sessions.values()].filter(s => {
      const idle = now - lastActiveAt(s);
      if (idle > this.limits.inactiveMs) return false;
      if (s.status === 'stopped' && now - (s.lastHeartbeatAt || s.lastRealAt || s.createdAt || 0) > this.limits.stoppedMs) return false;
      return true;
    }).sort((a, b) => lastActiveAt(b) - lastActiveAt(a)).slice(0, this.limits.maxSessions);

    const sessions = candidates.map(s => {
      const rec = {};
      for (const [k, v] of Object.entries(s)) {
        if (k === 'rawBody' || k === 'headers' || k === 'inFlight') continue;
        rec[k] = v;
      }
      rec.history = Array.isArray(s.history) ? s.history.slice(-this.limits.historyLimit) : [];
      rec.headers = s.headers ? stripSecrets(s.headers) : null;
      rec.replayBody = null;
      if (s.rawBody && s.rawBody.length <= this.limits.maxPayloadBytes) rec.replayBody = s.rawBody.toString('base64');
      return rec;
    });

    const doc = {
      version: 1,
      savedAt: now,
      paused: !!this.engine.paused,
      abortedAt: this.engine.abortedAt || null,
      undoDeadlineAt: this.engine.undoDeadlineAt || null,
      totals: { ...this.engine.totals },
      quotaOverridePercent: typeof cfg.quotaOverridePercent === 'number' ? cfg.quotaOverridePercent : null,
      roi: this.engine.roi ? this.engine.roi.doc() : null,
      sessions,
    };
    let text = JSON.stringify(doc);
    // Keep the file under the total cap by dropping replay bodies, least recently active first.
    for (let i = sessions.length - 1; i >= 0 && Buffer.byteLength(text) > this.limits.maxFileBytes; i--) {
      if (sessions[i].replayBody) {
        sessions[i].replayBody = null;
        text = JSON.stringify(doc);
      }
    }
    while (sessions.length && Buffer.byteLength(text) > this.limits.maxFileBytes) {
      sessions.pop();
      text = JSON.stringify(doc);
    }
    return text;
  }

  writeNow() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const recovering = !!this.lastError;
    let stage = 'snapshot';
    try {
      const text = this.snapshot();
      stage = 'mkdir';
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = this.file + '.tmp';
      stage = 'write';
      fs.writeFileSync(tmp, text);
      stage = 'rename';
      fs.renameSync(tmp, this.file);
      this.dirty = false;
      this.lastError = null;
      this.failures = 0;
      this.lastWriteAt = this.now();
      this.writes += 1;
    } catch (err) {
      this.lastError = err.code || 'write_failed';
      scheduleRetry(this, () => this.writeNow());
      try { this.onWrite?.(stage, this.lastError); } catch { /* diagnostics are best effort */ }
      return false;
    }
    if (recovering) {
      try { this.onWrite?.(null, null); } catch { /* diagnostics are best effort */ }
    }
    return true;
  }

  flush() {
    return this.dirty && this.writeNow();
  }

  close() {
    this.closed = true;
    this.flush();
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    return !this.dirty;
  }

  load() {
    let doc;
    try { doc = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return null; }
    if (!doc || !Array.isArray(doc.sessions)) return null;
    const now = this.now();
    let restored = 0;
    for (const rec of doc.sessions.slice(0, this.limits.maxSessions)) {
      if (!rec || typeof rec.id !== 'string' || this.engine.sessions.has(rec.id)) continue;
      const idle = now - lastActiveAt(rec);
      if (idle > this.limits.inactiveMs) continue;
      if (rec.status === 'stopped' && now - (rec.lastHeartbeatAt || rec.lastRealAt || rec.createdAt || 0) > this.limits.stoppedMs) continue;
      const s = { ...rec };
      delete s.replayBody;
      s.rawBody = rec.replayBody ? Buffer.from(rec.replayBody, 'base64') : null;
      s.headers = rec.headers ? { ...rec.headers } : (s.rawBody ? {} : null);
      s.history = Array.isArray(rec.history) ? rec.history.slice(-this.limits.historyLimit) : [];
      s.inFlight = false;
      // Records written before the cache guard existed carry no lastWarmAt;
      // the latest moment the prefix is known to have been warm stands in.
      if (!Number.isFinite(Number(s.lastWarmAt)) || Number(s.lastWarmAt) <= 0) {
        s.lastWarmAt = Math.max(Number(rec.lastRealAt) || 0, Number(rec.lastHeartbeatAt) || 0);
      }
      if (typeof s.manualExtended !== 'boolean') s.manualExtended = false;
      if (!s.rawBody) { s.headers = null; s.nextHeartbeatAt = null; }
      if (doc.paused === true) { s.nextHeartbeatAt = null; s.retryScheduled = false; }
      this.engine.sessions.set(s.id, s);
      restored += 1;
    }
    if (doc.totals && typeof doc.totals === 'object') {
      for (const k of ['heartbeats', 'heartbeatCost', 'savedEstimate']) {
        if (typeof doc.totals[k] === 'number') this.engine.totals[k] = doc.totals[k];
      }
    }
    if (typeof doc.paused === 'boolean') this.engine.paused = doc.paused;
    this.engine.abortedAt = typeof doc.abortedAt === 'number' ? doc.abortedAt : null;
    this.engine.undoDeadlineAt = typeof doc.undoDeadlineAt === 'number' ? doc.undoDeadlineAt : null;
    if (this.engine.paused === true) {
      if ((!this.engine.undoDeadlineAt || this.engine.undoDeadlineAt <= now) && typeof this.engine.undoDeadline === 'function') {
        this.engine.undoDeadlineAt = this.engine.undoDeadline();
      }
    } else {
      this.engine.abortedAt = null;
      this.engine.undoDeadlineAt = null;
    }
    if (typeof doc.quotaOverridePercent === 'number') this.getConfig().quotaOverridePercent = doc.quotaOverridePercent;
    if (this.engine.roi && doc.roi) {
      this.engine.roi.load(doc.roi, { hasSession: id => this.engine.sessions.has(id) });
    }
    this.lastWriteAt = 0;
    return { restored, savedAt: doc.savedAt };
  }
}

module.exports = { scheduleRetry, StateStore, LIMITS, stripSecrets, readApiKeyFromConfig, readProviderAuth, defaultConfigPath };
