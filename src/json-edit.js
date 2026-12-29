'use strict';

// Top-level JSON surgery that keeps every untouched byte of the original body.
// Used to build keep-warm replays that differ from the real request only in
// output limits and streaming options.

// JSON.parse accepts repeated names. Compare decoded names in each object,
// including escaped spellings, before making any changes to the body.
function validateObject(s) {
  const value = JSON.parse(s);
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('expected JSON object');
  const parents = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '{') parents.push(new Set());
    else if (s[i] === '}') parents.pop();
    else if (s[i] === '"') {
      const end = scanString(s, i);
      if (s[skipWs(s, end)] === ':') {
        const key = JSON.parse(s.slice(i, end));
        const names = parents.at(-1);
        if (names.has(key)) throw new Error('duplicate JSON key');
        names.add(key);
      }
      i = end - 1;
    }
  }
}

function skipWs(s, i) {
  while (i < s.length && (s[i] === ' ' || s[i] === '\n' || s[i] === '\r' || s[i] === '\t')) i++;
  return i;
}

function scanString(s, i) {
  // s[i] === '"'
  let j = i + 1;
  while (j < s.length) {
    const c = s[j];
    if (c === '\\') { j += 2; continue; }
    if (c === '"') return j + 1;
    j++;
  }
  throw new Error('unterminated string');
}

function scanValue(s, i) {
  i = skipWs(s, i);
  const c = s[i];
  if (c === '"') return scanString(s, i);
  if (c === '{' || c === '[') {
    let depth = 0;
    let j = i;
    while (j < s.length) {
      const ch = s[j];
      if (ch === '"') { j = scanString(s, j); continue; }
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) return j + 1;
      }
      j++;
    }
    throw new Error('unterminated container');
  }
  let j = i;
  while (j < s.length && !',}] \n\r\t'.includes(s[j])) j++;
  if (j === i) throw new Error('empty value');
  return j;
}

// Returns [{ key, keyStart, valueStart, valueEnd }] for top-level members.
function topLevelMembers(s) {
  let i = skipWs(s, 0);
  if (s[i] !== '{') throw new Error('body is not a JSON object');
  i++;
  const members = [];
  for (;;) {
    i = skipWs(s, i);
    if (s[i] === '}') return members;
    if (s[i] !== '"') throw new Error('expected key');
    const keyStart = i;
    const keyEnd = scanString(s, i);
    const key = JSON.parse(s.slice(keyStart, keyEnd));
    i = skipWs(s, keyEnd);
    if (s[i] !== ':') throw new Error('expected colon');
    i = skipWs(s, i + 1);
    const valueStart = i;
    const valueEnd = scanValue(s, i);
    members.push({ key, keyStart, valueStart, valueEnd });
    i = skipWs(s, valueEnd);
    if (s[i] === ',') { i++; continue; }
    if (s[i] === '}') return members;
    throw new Error('expected comma or end');
  }
}

function setTopLevel(raw, updates) {
  let s = raw;
  for (const [key, literal] of Object.entries(updates)) {
    const members = topLevelMembers(s);
    const m = members.find(x => x.key === key);
    if (m) {
      s = s.slice(0, m.valueStart) + literal + s.slice(m.valueEnd);
    } else if (literal !== undefined) {
      const close = s.lastIndexOf('}');
      const before = s.slice(0, close);
      const hasMembers = members.length > 0;
      s = before + (hasMembers ? ',' : '') + JSON.stringify(key) + ':' + literal + s.slice(close);
    }
  }
  return s;
}

// Build the replay body: identical bytes except output caps set to 1 and stream disabled.
function buildReplayBody(raw, path) {
  if (Buffer.isBuffer(raw)) raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
  validateObject(raw);
  const members = topLevelMembers(raw);
  const keys = new Set(members.map(m => m.key));
  const updates = {};
  const limits = ['max_tokens', 'max_completion_tokens', 'max_output_tokens'].filter(key => keys.has(key));
  const route = String(path || '').split('?', 1)[0];
  const responses = /\/responses\/?$/.test(route);
  if (limits.length && route) {
    const supported = responses ? ['max_output_tokens'] :
      /\/messages\/?$/.test(route) ? ['max_tokens'] : ['max_tokens', 'max_completion_tokens'];
    if (!limits.some(key => supported.includes(key))) throw new Error('unrecognized output limit for endpoint');
  }
  if (!limits.length) {
    limits.push(responses ? 'max_output_tokens' : 'max_tokens');
  }
  for (const key of limits) updates[key] = '1';
  if (keys.has('stream')) updates.stream = 'false';
  let s = raw;
  // Remove stream_options entirely (only valid with stream: true).
  if (keys.has('stream_options')) {
    const m = topLevelMembers(s).find(x => x.key === 'stream_options');
    let start = m.keyStart;
    let end = m.valueEnd;
    let after = skipWs(s, end);
    if (s[after] === ',') {
      end = after + 1;
    } else {
      let before = start - 1;
      while (before > 0 && /\s/.test(s[before])) before--;
      if (s[before] === ',') start = before;
    }
    s = s.slice(0, start) + s.slice(end);
  }
  return setTopLevel(s, updates);
}

module.exports = { topLevelMembers, setTopLevel, buildReplayBody };
