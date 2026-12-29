'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// Read-only index of Kimi Code local sessions.
// Layout: <sessionsDir>/wd_<workspace>_<hash>/session_<uuid>/state.json
//   state.json: { id, cwd, title, lastPrompt, agents: { main: {type:'main'},
//                 'agent-N': { type:'sub', parentAgentId, labels:{ profileName } } } }
//   agents/<agentId>/wire.jsonl: profile.bind (systemPrompt), context.append_message (first user message)

function defaultSessionsDirs() {
  const home = os.homedir();
  return [
    path.join(home, '.kimi-code', 'sessions'),
    path.join(home, '.kimi', 'sessions'),
  ];
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(p => (typeof p === 'string' ? p : p && typeof p.text === 'string' ? p.text : '')).join('');
  }
  return '';
}

function normalizeText(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function readHead(file, maxBytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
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

// Wire events that close a turn (normal completion, abort, cancel, or failure).
const WIRE_END_TYPES = new Set([
  'turn.ended', 'turn.aborted', 'turn.failed', 'turn.cancelled', 'turn.error',
  'prompt.completed', 'prompt.aborted', 'prompt.failed', 'prompt.cancelled', 'prompt.error',
  'session.idle', 'session.ended', 'agent.ended',
]);

// Housekeeping events that Kimi Code may append after turn.ended / prompt.completed.
const WIRE_HOUSEKEEPING_TYPES = new Set([
  'mcp.tools_discovered', 'file_history.checkpoint', 'session.metadata', 'profile.bind',
]);

// Finishers that mean the model asked for tools the turn still has to run.
const TOOL_CALL_FINISH = new Set(['tool_calls', 'tool_use', 'function_call']);

function scanWire(file) {
  const out = { systemPrompt: null, firstUser: null, model: null };
  let text;
  try { text = readHead(file, 4 * 1024 * 1024); } catch { return out; }
  const lines = text.split('\n');
  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j.type === 'profile.bind' && !out.systemPrompt) {
      out.systemPrompt = typeof j.systemPrompt === 'string' ? j.systemPrompt : null;
      out.model = j.modelAlias || null;
    } else if (j.type === 'context.append_message' && !out.firstUser && j.message?.role === 'user') {
      const t = textOf(j.message.content).trim();
      if (t && !t.startsWith('<system-reminder>')) out.firstUser = t;
    } else if (j.type === 'turn.prompt' && !out.firstUser) {
      const t = textOf(j.input).trim();
      if (t) out.firstUser = t;
    }
    if (out.systemPrompt && out.firstUser) break;
  }
  return out;
}

class SessionMetadata {
  constructor(options = {}) {
    this.getConfig = options.getConfig || (() => ({}));
    this.entries = [];
    this.loadedAt = 0;
    this.dir = null;
    this.taskCache = new Map();
  }

  resolveDir() {
    const cfg = this.getConfig();
    if (cfg.sessionsDir === false) return null;
    const candidates = cfg.sessionsDir ? [cfg.sessionsDir] : defaultSessionsDirs();
    for (const d of candidates) {
      try { if (d && fs.statSync(d).isDirectory()) return d; } catch { /* next */ }
    }
    return null;
  }

  refresh(force = false) {
    if (!force && Date.now() - this.loadedAt < 15000) return this.entries;
    this.loadedAt = Date.now();
    const dir = this.resolveDir();
    this.dir = dir;
    const entries = [];
    if (!dir) { this.entries = entries; return entries; }
    let workspaces = [];
    try { workspaces = fs.readdirSync(dir, { withFileTypes: true }); } catch { workspaces = []; }
    for (const wd of workspaces) {
      if (!wd.isDirectory() || !wd.name.startsWith('wd_')) continue;
      const wdPath = path.join(dir, wd.name);
      let sessions = [];
      try { sessions = fs.readdirSync(wdPath, { withFileTypes: true }); } catch { continue; }
      for (const sd of sessions) {
        if (!sd.isDirectory() || !sd.name.startsWith('session_')) continue;
        const sPath = path.join(wdPath, sd.name);
        let state;
        try { state = JSON.parse(fs.readFileSync(path.join(sPath, 'state.json'), 'utf8')); } catch { continue; }
        const agents = state.agents && typeof state.agents === 'object' ? state.agents : { main: { type: 'main' } };
        for (const [agentId, info] of Object.entries(agents)) {
          const wire = path.join(sPath, 'agents', agentId, 'wire.jsonl');
          const w = fs.existsSync(wire) ? scanWire(wire) : { systemPrompt: null, firstUser: null, model: null };
          const isSub = info && (info.type === 'sub' || (agentId !== 'main' && info.parentAgentId));
          entries.push({
            sessionId: state.id || sd.name,
            agentId,
            kind: isSub ? 'subagent' : 'main',
            parentAgentId: isSub ? (info.parentAgentId || info.labels?.parentAgentId || 'main') : null,
            profileName: info?.labels?.profileName || null,
            title: typeof state.title === 'string' ? state.title : null,
            cwd: typeof state.cwd === 'string' ? state.cwd : null,
            workspace: wd.name,
            updatedAt: state.updatedAt || null,
            systemPrompt: w.systemPrompt,
            firstUser: w.firstUser,
            modelAlias: w.model,
          });
        }
      }
    }
    this.entries = entries;
    return entries;
  }

  // Match a live request (system text + first user text) to a local agent record.
  match(systemText, firstUserText) {
    this.refresh();
    const sys = normalizeText(systemText);
    const user = normalizeText(firstUserText);
    if (!user && !sys) return null;
    let best = null;
    let bestScore = 0;
    for (const e of this.entries) {
      let score = 0;
      const eUser = normalizeText(e.firstUser);
      if (user && eUser) {
        if (eUser === user) score += 3;
        else if (user.startsWith(eUser.slice(0, 80)) || eUser.startsWith(user.slice(0, 80))) score += 2;
      }
      const eSys = normalizeText(e.systemPrompt);
      if (sys && eSys && sys === eSys) score += 2;
      if (score > bestScore || (score === bestScore && best && score > 0 && (e.updatedAt || 0) > (best.updatedAt || 0))) {
        best = e;
        bestScore = score;
      }
    }
    return bestScore >= 2 ? best : null;
  }

  findParent(entry) {
    if (!entry || entry.kind !== 'subagent') return null;
    return this.entries.find(e => e.sessionId === entry.sessionId && e.agentId === (entry.parentAgentId || 'main')) || null;
  }

  // Local directory of one session, found by id across workspaces.
  findSessionDir(sessionId) {
    if (!sessionId) return null;
    const dir = this.dir || this.resolveDir();
    if (!dir) return null;
    const names = sessionId.startsWith('session_') ? [sessionId] : [sessionId, 'session_' + sessionId];
    let workspaces = [];
    try { workspaces = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const wd of workspaces) {
      if (!wd.isDirectory() || !wd.name.startsWith('wd_')) continue;
      for (const name of names) {
        const p = path.join(dir, wd.name, name);
        try { if (fs.statSync(p).isDirectory()) return p; } catch { /* next */ }
      }
    }
    return null;
  }

  // Whether a background subagent of this local session is still running.
  // A wire log touched recently counts, and so does a log whose last event is
  // not a turn terminator: Tower mains end their turn right after spawning.
  subagentActivity(sessionId, options = {}) {
    const now = options.now || Date.now();
    const windowMs = Number(options.windowMs) > 0 ? Number(options.windowMs) : 15 * 60000;
    if (!sessionId) return { active: false, agents: [] };
    // Check file metadata on every lookup. Reuse tail parsing only for unchanged logs.
    const cached = this.taskCache.get(sessionId);
    const files = new Map();
    const sessionDir = options.sessionDir || this.findSessionDir(sessionId);
    const agents = [];
    if (sessionDir) {
      let dirs = [];
      try { dirs = fs.readdirSync(path.join(sessionDir, 'agents'), { withFileTypes: true }); } catch { dirs = []; }
      for (const d of dirs) {
        if (!d.isDirectory() || !/^agent-/.test(d.name)) continue;
        const wire = path.join(sessionDir, 'agents', d.name, 'wire.jsonl');
        let st;
        try { st = fs.statSync(wire); } catch { continue; }
        const ageMs = now - st.mtimeMs;
        const staleLimitMs = 8 * 60 * 60000;
        const recent = ageMs <= windowMs;
        const last = cached?.files?.get(wire);
        const unfinished = last && last.mtime === st.mtimeMs && last.size === st.size &&
          now >= last.at && now - last.at < 10000 ? last.unfinished : !wireRunEnded(wire);
        files.set(wire, { mtime: st.mtimeMs, size: st.size, at: last && last.mtime === st.mtimeMs &&
          last.size === st.size && now - last.at < 10000 ? last.at : now, unfinished });
        const live = unfinished && ageMs <= staleLimitMs;
        agents.push({ agentId: d.name, mtime: st.mtimeMs, recent, unfinished, live });
      }
    }
    const result = { active: agents.some(a => a.live), agents };
    this.taskCache.set(sessionId, { files });
    return result;
  }

  // Whether the main agent's last answer ended on tool calls that are still
  // waiting for results: the turn is mid-run, not finished.
  mainPendingToolCalls(sessionId, options = {}) {
    const now = options.now || Date.now();
    if (!sessionId) return false;
    const key = 'main:' + sessionId;
    const cached = this.taskCache.get(key);
    if (cached && now - cached.at < 10000 && now - cached.at >= 0) return cached.result;
    const sessionDir = options.sessionDir || this.findSessionDir(sessionId);
    let pending = false;
    if (sessionDir) {
      let text = '';
      try { text = readTail(path.join(sessionDir, 'agents', 'main', 'wire.jsonl'), 256 * 1024); } catch { text = ''; }
      pending = wireTailPendingToolCalls(text);
    }
    this.taskCache.set(key, { at: now, result: pending });
    return pending;
  }
}

// Whether the last step of an agent log finished by asking for tools, with no
// turn terminator after it.
function wireTailPendingToolCalls(text) {
  const lines = String(text || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || line[0] !== '{') continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    const type = String(j.type || '');
    if (WIRE_END_TYPES.has(type)) return false;
    if (type !== 'context.append_loop_event') continue;
    const event = j.event && typeof j.event === 'object' ? j.event : null;
    if (!event || String(event.type || '') !== 'step.end') continue;
    return TOOL_CALL_FINISH.has(String(event.finishReason || ''));
  }
  return false;
}


// Reads the tail of an agent wire log and reports whether its last turn-lifecycle
// event closed the turn, skipping trailing housekeeping events like mcp.tools_discovered.
function wireRunEnded(file) {
  let text;
  try { text = readTail(file, 256 * 1024); } catch { return true; }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || line[0] !== '{') continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    const type = String(j.type || '');
    if (WIRE_HOUSEKEEPING_TYPES.has(type)) continue;
    return WIRE_END_TYPES.has(type);
  }
  return true;
}

module.exports = { SessionMetadata, normalizeText, textOf, wireRunEnded };
