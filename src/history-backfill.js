'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LIMIT = 60;
const TAIL_BYTES = 2 * 1024 * 1024;
const cache = new Map();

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

function findWire(sessionsDir, sessionId, agentId) {
  if (!sessionsDir || !sessionId) return null;
  const agent = agentId || 'main';
  let workspaces = [];
  try { workspaces = fs.readdirSync(sessionsDir, { withFileTypes: true }); } catch { return null; }
  for (const wd of workspaces) {
    if (!wd.isDirectory() || !wd.name.startsWith('wd_')) continue;
    const base = path.join(sessionsDir, wd.name);
    const names = [sessionId, sessionId.startsWith('session_') ? sessionId : 'session_' + sessionId];
    for (const name of names) {
      const dir = path.join(base, name);
      const candidates = [
        path.join(dir, 'agents', agent, 'wire.jsonl'),
        path.join(dir, 'agents', 'main', 'wire.jsonl'),
        path.join(dir, 'wire.jsonl'),
      ];
      for (const file of candidates) {
        try { if (fs.statSync(file).isFile()) return file; } catch { /* next */ }
      }
    }
  }
  return null;
}

function parseTurnHistory(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line || line[0] !== '{') continue;
    if (!line.includes('usage.record')) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j.type !== 'usage.record' || j.usageScope !== 'turn' || !j.usage) continue;
    const cached = Math.max(0, Number(j.usage.inputCacheRead) || 0);
    const uncached = Math.max(0, Number(j.usage.inputOther) || 0);
    const output = Math.max(0, Number(j.usage.output) || 0);
    const prompt = cached + uncached;
    const total = prompt + output;
    if (prompt <= 0 && output <= 0) continue;
    rows.push({
      ts: Number(j.time) || 0,
      kind: 'real',
      cacheHitRate: prompt > 0 ? Number((cached / prompt).toFixed(4)) : 0,
      cachedTokens: cached,
      uncachedInputTokens: uncached,
      outputTokens: output,
      outputShare: Number((output / Math.max(1, total)).toFixed(4)),
      totalTokens: total,
    });
  }
  return rows.slice(-LIMIT);
}

function loadWireHistory(sessionsDir, sessionId, agentId) {
  const file = findWire(sessionsDir, sessionId, agentId);
  if (!file) return [];
  let st;
  try { st = fs.statSync(file); } catch { return []; }
  const key = file;
  const hit = cache.get(key);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.rows.map(r => ({ ...r }));
  let rows = [];
  try { rows = parseTurnHistory(readTail(file, TAIL_BYTES)); } catch { rows = []; }
  cache.set(key, { mtime: st.mtimeMs, size: st.size, rows });
  return rows.map(r => ({ ...r }));
}

module.exports = { loadWireHistory, parseTurnHistory, findWire };
