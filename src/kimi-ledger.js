'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Incrementally scans Kimi Code's own wire logs
// (sessions/wd_*/session_*/agents/<agent>/wire.jsonl) and turns usage records
// into normalized samples. Every per-agent file keeps a byte cursor so a poll
// only parses what was appended since the previous one.
//
// Only Kimi's own subscription models count: kimi-code/*, Kimi For Coding/*,
// bare k3 / k3.1-pro / k3.2-flash etc. Third-party resellers such as
// OpenDesignGo/*, DeepSeek/*, 千问TokenPlan/* are skipped, as are the upstream
// model aliases the resellers borrow (kimi-k3.2-flash, k3-256k).

const OFFICIAL_RE = /^(kimi-code|kimi\s+for\s+coding|moonshot)\//i;
// Official aliases are exactly k3 / k3.x / k3.x-pro / k3.x-flash and the
// kimi-for-coding pair. Suffixed variants such as k3-256k are reseller aliases
// and stay out.
const BARE_OFFICIAL_RE = /^(k3(\.\d+)?(-pro|-highspeed)?|k3\.\d+-flash(-highspeed)?|kimi-for-coding(-highspeed)?)$/i;

const KIND_TURN = 'turn';
const KIND_STEP = 'step';

function isKimiOfficialModel(model) {
  if (typeof model !== 'string') return false;
  const m = model.trim();
  if (!m) return false;
  if (OFFICIAL_RE.test(m)) return true;
  return BARE_OFFICIAL_RE.test(m);
}

function canonicalModel(raw) {
  const m = String(raw || '').trim();
  if (!m) return null;
  const base = (m.lastIndexOf('/') >= 0 ? m.slice(m.lastIndexOf('/') + 1) : m).toLowerCase();
  if (base === 'kimi-for-coding' || base === 'kimi-for-coding-highspeed') return 'k3';
  if (base === 'k3.1-pro' || base === 'k3.1-pro-highspeed') return 'k3.1-pro';
  if (base === 'k3' || base === 'k3.2-flash' || base.startsWith('k3.')) return base;
  return base;
}

function tokensOf(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const cacheRead = Math.max(0, Number(usage.inputCacheRead) || 0);
  const uncached = Math.max(0, Number(usage.inputOther) || 0);
  const cacheWrite = Math.max(0, Number(usage.inputCacheCreation) || 0);
  const output = Math.max(0, Number(usage.output) || 0);
  const prompt = uncached + cacheRead + cacheWrite;
  if (prompt <= 0 && output <= 0) return null;
  return { promptTokens: prompt, uncachedInputTokens: uncached, cacheRead, cacheWrite, outputTokens: output };
}

// Reads the appended bytes of a file starting at `from`, keeping only whole
// lines. Returns { text, start, next, size, mtimeMs, reset }; `reset` marks a
// cursor that no longer matches because the file shrank (rotation or trim).
function readWireChunk(file, from, maxBytes = 8 * 1024 * 1024) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  if (!st.isFile()) return null;
  let start = from || 0;
  let reset = false;
  if (start > st.size) { start = 0; reset = true; }
  if (st.size - start > maxBytes) start = Math.max(0, st.size - maxBytes);
  const len = st.size - start;
  if (len <= 0) return { text: '', start, next: start, size: st.size, mtimeMs: st.mtimeMs, reset };
  const fd = fs.openSync(file, 'r');
  let text;
  try {
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    text = buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
  const lastNl = text.lastIndexOf('\n');
  if (lastNl < 0) return { text: '', start, next: start, size: st.size, mtimeMs: st.mtimeMs, reset };
  const whole = text.slice(0, lastNl + 1);
  return { text: whole, start, next: start + Buffer.byteLength(whole), size: st.size, mtimeMs: st.mtimeMs, reset };
}

// Parses a chunk of wire text into usage samples. `base` supplies the agent
// identity and the file's model alias for records that omit their own model.
function parseWireChunk(text, base) {
  const samples = [];
  if (!text) return samples;
  const seenStep = new Set();
  for (const line of text.split('\n')) {
    if (!line || line[0] !== '{' || line.indexOf('usage') < 0) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    const agentId = typeof j.agentId === 'string' && j.agentId ? j.agentId : base.agentId;
    if (j.type === 'usage.record' && j.usageScope === 'turn' && j.usage) {
      const model = j.model || base.model;
      if (!isKimiOfficialModel(model)) continue;
      const tok = tokensOf(j.usage);
      if (!tok) continue;
      samples.push({
        ...tok,
        agentId,
        sessionId: base.sessionId,
        model: canonicalModel(model),
        rawModel: model,
        kind: KIND_TURN,
        ts: Number(j.time) || base.mtimeMs,
        streamMs: null,
        requestId: j.requestId || null,
      });
    } else if (j.type === 'context.append_loop_event' && j.event && j.event.type === 'step.end') {
      const model = (typeof j.event.model === 'string' && j.event.model) || base.model;
      if (!isKimiOfficialModel(model)) continue;
      const tok = tokensOf(j.event.usage);
      if (!tok) continue;
      const key = String(j.event.requestId || '') + '|' + String(j.event.turnId ?? '') + '|' + String(j.event.step ?? '');
      if (seenStep.has(key)) continue;
      seenStep.add(key);
      samples.push({
        ...tok,
        agentId,
        sessionId: base.sessionId,
        model: canonicalModel(model),
        rawModel: model,
        kind: KIND_STEP,
        ts: Number(j.time) || base.mtimeMs,
        streamMs: Number(j.event.llmStreamDurationMs) || null,
        requestId: j.event.requestId || null,
      });
    }
  }
  return samples;
}

function listAgentWireFiles(sessionsDir, maxFiles = 40) {
  const out = [];
  let workspaces = [];
  try { workspaces = fs.readdirSync(sessionsDir, { withFileTypes: true }); } catch { return out; }
  for (const wd of workspaces) {
    if (!wd.isDirectory() || !wd.name.startsWith('wd_')) continue;
    const wdPath = path.join(sessionsDir, wd.name);
    let sessions = [];
    try { sessions = fs.readdirSync(wdPath, { withFileTypes: true }); } catch { continue; }
    for (const sd of sessions) {
      if (!sd.isDirectory() || !sd.name.startsWith('session_')) continue;
      const sPath = path.join(wdPath, sd.name);
      const agentsPath = path.join(sPath, 'agents');
      let agents = [];
      try { agents = fs.readdirSync(agentsPath, { withFileTypes: true }); } catch { agents = []; }
      if (!agents.length) {
        const flat = path.join(sPath, 'wire.jsonl');
        try { if (fs.statSync(flat).isFile()) out.push({ file: flat, mtimeMs: fs.statSync(flat).mtimeMs, sessionId: sd.name, agentId: 'main' }); } catch { /* none */ }
        continue;
      }
      for (const a of agents) {
        if (!a.isDirectory()) continue;
        const file = path.join(agentsPath, a.name, 'wire.jsonl');
        try {
          const st = fs.statSync(file);
          if (st.isFile()) out.push({ file, mtimeMs: st.mtimeMs, sessionId: sd.name, agentId: a.name });
        } catch { /* none */ }
      }
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out.slice(0, maxFiles);
}

// Resolves the model alias of a file from profile.bind or the first step.end.
function scanFileModel(text) {
  for (const line of text.split('\n')) {
    if (line.indexOf('"model"') < 0 && line.indexOf('modelAlias') < 0) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j.type === 'profile.bind' && typeof j.modelAlias === 'string' && j.modelAlias) return j.modelAlias;
    if (j.type === 'context.append_loop_event' && j.event && typeof j.event.model === 'string' && j.event.model) return j.event.model;
  }
    return null;
}

class KimiLedger {
  constructor(options = {}) {
    this.getConfig = options.getConfig || (() => ({}));
    this.sessionsDir = options.sessionsDir || null;
    this.now = options.now || Date.now;
    this.maxFiles = options.maxFiles || 40;
    this.tailBytes = options.tailBytes || 6 * 1024 * 1024;
    this.cap = options.cap || 6000;
    this.scanEveryMs = options.scanEveryMs || 20000;
    this.cursors = new Map();
    this.samples = [];
    this.lastScanAt = 0;
    this.files = 0;
    this.lastFresh = [];
    this.ignoredModels = new Map();
  }

  dir() {
    if (this.sessionsDir) return this.sessionsDir;
    try {
      const { SessionMetadata } = require('./sessions-meta');
      return new SessionMetadata({ getConfig: this.getConfig }).resolveDir();
    } catch { return null; }
  }

  // Returns the samples appended since the previous scan; callers treat them
  // as newly observed steps. An empty result with force=false means "not due".
  poll(force = false) {
    const now = this.now();
    if (!force && now - this.lastScanAt < this.scanEveryMs) return [];
    this.lastScanAt = now;
    const dir = this.dir();
    if (!dir) { this.lastFresh = []; return []; }
    const fresh = [];
    for (const item of listAgentWireFiles(dir, this.maxFiles)) {
      const cur = this.cursors.get(item.file) || { next: 0, model: null, size: 0 };
      let chunk;
      try { chunk = readWireChunk(item.file, cur.next, this.tailBytes); } catch { continue; }
      if (!chunk || !chunk.text) { this.cursors.set(item.file, { ...cur, size: chunk ? chunk.size : cur.size }); continue; }
      this.files += 1;
      const model = cur.model || scanFileModel(chunk.text);
      const parsed = parseWireChunk(chunk.text, { sessionId: item.sessionId, agentId: item.agentId, model, mtimeMs: chunk.mtimeMs });
      for (const s of parsed) {
        if (!s.model) continue;
        fresh.push(s);
        this.samples.push(s);
      }
      this.cursors.set(item.file, { next: chunk.next, model, size: chunk.size });
    }
    if (this.samples.length > this.cap) this.samples.splice(0, this.samples.length - this.cap);
    this.lastFresh = fresh;
    return fresh;
  }

  recent(windowMs, at) {
    const now = at || this.now();
    return this.samples.filter(s => now - s.ts <= windowMs);
  }

  stepsFrom(from, to = Infinity) {
    const out = [];
    for (const s of this.samples) {
      if (s.kind !== KIND_STEP) continue;
      if (s.ts < from || s.ts >= to) continue;
      out.push(s);
    }
    return out;
  }

  // The agent ids seen in the last `windowMs`, newest first.
  activeAgents(windowMs, at) {
    const now = at || this.now();
    const last = new Map();
    for (const s of this.samples) {
      if (now - s.ts > windowMs) continue;
      const key = s.agentId;
      const prev = last.get(key);
      if (!prev || s.ts > prev.ts) last.set(key, s);
    }
    return [...last.entries()].map(([agentId, s]) => ({ agentId, lastTs: s.ts, model: s.model }));
  }
}

module.exports = {
  KimiLedger,
  isKimiOfficialModel,
  canonicalModel,
  tokensOf,
  parseWireChunk,
  readWireChunk,
  listAgentWireFiles,
  scanFileModel,
  KIND_TURN,
  KIND_STEP,
};
