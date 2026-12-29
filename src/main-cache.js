'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { SessionMetadata } = require('./sessions-meta');

const SCAN_TTL_MS = 5 * 60 * 1000;
const MAX_FILES = 10;
const TAIL_BYTES = 2 * 1024 * 1024;

function isMainSession(s) {
  return s && s.kind !== 'subagent' && !s.parentId;
}

function sumHistory(sessions, onlyReal) {
  let cached = 0;
  let uncached = 0;
  let samples = 0;
  for (const s of sessions) {
    for (const h of s.history || []) {
      if (onlyReal && h.kind !== 'real') continue;
      const c = Math.max(0, Number(h.cachedTokens) || 0);
      const u = Math.max(0, Number(h.uncachedInputTokens) || 0);
      if (c + u <= 0) continue;
      cached += c;
      uncached += u;
      samples += 1;
    }
  }
  return { cached, uncached, samples };
}

function rateOf(sum) {
  const total = sum.cached + sum.uncached;
  if (!sum.samples || total <= 0) return null;
  return Number(((sum.cached / total) * 100).toFixed(2));
}

function readTail(file, maxBytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    let text = buf.toString('utf8');
    if (len < size) {
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

// Main-agent wire logs live at session_*/agents/main/wire.jsonl.
// Other agents/* directories are subagents and are never read.
function listMainWireFiles(sessionsDir) {
  const found = [];
  let workspaces = [];
  try { workspaces = fs.readdirSync(sessionsDir, { withFileTypes: true }); } catch { return found; }
  for (const wd of workspaces) {
    if (!wd.isDirectory() || !wd.name.startsWith('wd_')) continue;
    const wdPath = path.join(sessionsDir, wd.name);
    let sessions = [];
    try { sessions = fs.readdirSync(wdPath, { withFileTypes: true }); } catch { continue; }
    for (const sd of sessions) {
      if (!sd.isDirectory() || !sd.name.startsWith('session_')) continue;
      const sPath = path.join(wdPath, sd.name);
      for (const candidate of [path.join(sPath, 'wire.jsonl'), path.join(sPath, 'agents', 'main', 'wire.jsonl')]) {
        try {
          const st = fs.statSync(candidate);
          if (st.isFile()) found.push({ file: candidate, mtime: st.mtimeMs });
        } catch { /* absent */ }
      }
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return found.slice(0, MAX_FILES);
}

function sumWire(text) {
  let cached = 0;
  let uncached = 0;
  let samples = 0;
  let stepCached = 0;
  let stepUncached = 0;
  let stepSamples = 0;
  for (const line of text.split('\n')) {
    if (!line || line[0] !== '{') continue;
    if (!line.includes('usage')) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j.agentId && j.agentId !== 'main') continue;
    let usage = null;
    let bucket = null;
    if (j.type === 'usage.record' && j.usageScope === 'turn' && j.usage) {
      usage = j.usage;
      bucket = 'turn';
    } else if (j.type === 'context.append_loop_event' && j.event && j.event.type === 'step.end' && j.event.usage) {
      usage = j.event.usage;
      bucket = 'step';
    }
    if (!usage) continue;
    const c = Math.max(0, Number(usage.inputCacheRead ?? usage.cache_read_input_tokens ?? usage.cached_tokens) || 0);
    const u = Math.max(0, Number(usage.inputOther ?? usage.input_tokens ?? 0) || 0);
    if (c + u <= 0) continue;
    if (bucket === 'turn') {
      cached += c;
      uncached += u;
      samples += 1;
    } else {
      stepCached += c;
      stepUncached += u;
      stepSamples += 1;
    }
  }
  if (samples) return { cached, uncached, samples };
  return { cached: stepCached, uncached: stepUncached, samples: stepSamples };
}

class MainCacheHitRate {
  constructor(options = {}) {
    this.getConfig = options.getConfig || (() => ({}));
    this.engine = options.engine;
    this.now = options.now || Date.now;
    this.scanCache = { at: 0, rate: null, files: 0 };
  }

  sessionsDir() {
    const cfg = this.getConfig();
    if (cfg.sessionsDir === false) return null;
    const candidates = cfg.sessionsDir ? [cfg.sessionsDir] : new SessionMetadata().resolveDir ? null : null;
    if (cfg.sessionsDir) {
      try { if (fs.statSync(cfg.sessionsDir).isDirectory()) return cfg.sessionsDir; } catch { return null; }
      return null;
    }
    const meta = new SessionMetadata({ getConfig: this.getConfig });
    return meta.resolveDir();
  }

  fromProxy() {
    const mains = [...this.engine.sessions.values()].filter(isMainSession);
    const real = sumHistory(mains, true);
    const realRate = rateOf(real);
    if (realRate !== null) return realRate;
    return rateOf(sumHistory(mains, false));
  }

  fromSessionsLog() {
    const now = this.now();
    if (this.scanCache.at && now - this.scanCache.at < SCAN_TTL_MS) return this.scanCache.rate;
    const dir = this.sessionsDir();
    let rate = null;
    let files = 0;
    if (dir) {
      const total = { cached: 0, uncached: 0, samples: 0 };
      for (const item of listMainWireFiles(dir)) {
        files += 1;
        let text = '';
        try { text = readTail(item.file, TAIL_BYTES); } catch { continue; }
        const part = sumWire(text);
        total.cached += part.cached;
        total.uncached += part.uncached;
        total.samples += part.samples;
      }
      rate = rateOf(total);
    }
    this.scanCache = { at: now, rate, files };
    return rate;
  }

  compute() {
    const proxy = this.fromProxy();
    if (proxy !== null) return { mainCacheHitRate: proxy, mainCacheHitSource: 'proxy' };
    const log = this.fromSessionsLog();
    if (log !== null) return { mainCacheHitRate: log, mainCacheHitSource: 'sessions_log' };
    return { mainCacheHitRate: null, mainCacheHitSource: null };
  }
}

module.exports = { MainCacheHitRate, isMainSession, listMainWireFiles, sumWire };
