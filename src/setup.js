'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');

const { createHmac, randomBytes } = require('node:crypto');
const PROVIDER = 'Kimi For Coding';

// A per-process key keeps local configuration revisions opaque across restarts.
const revisionKey = randomBytes(32);
function revisionOf(file, bytes) {
  return createHmac('sha256', revisionKey).update(path.resolve(file)).update('\0').update(bytes).digest('base64url');
}

function configChanged() {
  return Object.assign(new Error('配置已被修改，请重新读取配置并确认接入。'), { code: 'setup_conflict' });
}

function readForApply(file, expected) {
  let bytes;
  try { bytes = fs.readFileSync(file); }
  catch (error) {
    if (expected !== undefined) throw configChanged();
    throw error;
  }
  if (expected !== undefined && revisionOf(file, bytes) !== expected) throw configChanged();
  return bytes;
}

function backupOriginal(configPath, original) {
  const base = configPath + '.keepwarm-' + stamp();
  for (let i = 0; ; i++) {
    const file = base + (i ? '-' + i : '') + '.bak';
    try {
      fs.writeFileSync(file, original, { flag: 'wx', mode: 0o600 });
      return file;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

function candidatePaths(explicit) {
  // Never fall back to another account when an explicit profile is unavailable.
  if (explicit || process.env.KIMI_CONFIG_PATH) return [explicit || process.env.KIMI_CONFIG_PATH];
  const home = process.env.USERPROFILE || os.homedir();
  return [path.join(home, '.kimi', 'config.toml'), path.join(home, '.kimi-code', 'config.toml')];
}

function resolveConfigPath(explicit) {
  if (explicit === false) return null;
  for (const p of candidatePaths(explicit)) {
    try { if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return candidatePaths(explicit)[0] || null;
}

function splitLines(text) {
  return text.split(/\r?\n/);
}

function sectionName(line) {
  const m = line.trim().match(/^\[\[?(.+?)\]\]?$/);
  return m ? m[1].trim() : null;
}

function unquote(name) {
  return name.replace(/^["']|["']$/g, '');
}

// Split a dotted table name, respecting quoted segments.
function tableParts(name) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (const ch of name) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '.') { parts.push(cur); cur = ''; }
    else cur += ch;
  }
  parts.push(cur);
  return parts.map(p => p.trim());
}

function parseStringValue(line, key) {
  const re = new RegExp('^\\s*' + key + '\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|\'([^\']*)\')');
  const m = line.match(re);
  if (!m) return null;
  return m[1] !== undefined ? m[1].replace(/\\"/g, '"') : m[2];
}

function sections(text) {
  const lines = splitLines(text);
  const out = [];
  let current = { name: null, start: 0, end: lines.length };
  for (let i = 0; i < lines.length; i++) {
    const name = sectionName(lines[i]);
    if (name === null) continue;
    current.end = i;
    out.push(current);
    current = { name, start: i, end: lines.length };
  }
  out.push(current);
  return { lines, sections: out };
}

function providerKey(text, providerName) {
  const { lines, sections: secs } = sections(text);
  for (const s of secs) {
    if (!s.name) continue;
    const parts = tableParts(s.name);
    if (parts[0] !== 'providers' || parts[1] !== providerName || parts.length !== 2) continue;
    for (let i = s.start + 1; i < s.end; i++) {
      const v = parseStringValue(lines[i], 'api_key');
      if (v) return v;
    }
  }
  return null;
}

function providerBaseUrl(text, providerName) {
  const { lines, sections: secs } = sections(text);
  for (const s of secs) {
    if (!s.name) continue;
    const parts = tableParts(s.name);
    if (parts[0] !== 'providers' || parts[1] !== providerName || parts.length !== 2) continue;
    for (let i = s.start + 1; i < s.end; i++) {
      const v = parseStringValue(lines[i], 'base_url');
      if (v) return v;
    }
  }
  return null;
}

function topLevelString(text, key) {
  const { lines, sections: secs } = sections(text);
  const head = secs[0];
  for (let i = head.start; i < head.end; i++) {
    const v = parseStringValue(lines[i], key);
    if (v !== null) return v;
  }
  return null;
}

function modelTables(text, providerName) {
  const { sections: secs } = sections(text);
  const ids = [];
  for (const s of secs) {
    if (!s.name) continue;
    const parts = tableParts(s.name);
    if (parts[0] === 'models' && parts[1] && parts[1].startsWith(providerName + '/') && parts.length === 2) {
      ids.push(parts[1].slice(providerName.length + 1));
    }
  }
  return ids;
}

function listBackups(configPath) {
  const dir = path.dirname(configPath);
  const base = path.basename(configPath) + '.keepwarm-';
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .filter(n => n.startsWith(base) && n.endsWith('.bak'))
    .map(n => ({ file: path.join(dir, n), mtime: fs.statSync(path.join(dir, n)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
}

function status(options = {}) {
  const configPath = resolveConfigPath(options.configPath);
  let bytes;
  if (configPath) {
    try { bytes = fs.readFileSync(configPath); } catch { /* unavailable */ }
  }
  if (!bytes) {
    return { configPath, found: false, configured: false, hasApiKey: false, defaultModel: null, officialModelsCount: 0, backupAvailable: false };
  }
  const text = bytes.toString('utf8');
  const base = providerBaseUrl(text, PROVIDER);
  const port = options.port || 18999;
  const configured = !!base && /127\.0\.0\.1|localhost/.test(base) && base.includes(':' + port);
  const key = providerKey(text, PROVIDER) || providerKey(text, 'managed:kimi-code');
  return {
    configPath,
    revision: revisionOf(configPath, bytes),
    found: true,
    configured,
    hasApiKey: !!key,
    defaultModel: topLevelString(text, 'default_model'),
    officialModelsCount: modelTables(text, 'kimi-code').length,
    keepWarmModelsCount: modelTables(text, PROVIDER).length,
    backupAvailable: listBackups(configPath).length > 0,
  };
}

function stamp(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function fetchModels(url, apiKey, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { resolve(null); return; }
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request(u, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'KimiCLI/1.0', Authorization: 'Bearer ' + apiKey },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) { resolve(null); return; }
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const arr = Array.isArray(data) ? data : Array.isArray(data.data) ? data.data : Array.isArray(data.models) ? data.models : null;
          if (!arr) { resolve(null); return; }
          resolve(arr.map(m => (typeof m === 'string' ? { id: m } : m)).filter(m => m && (m.id || m.name)));
        } catch { resolve(null); }
      });
    });
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end();
  });
}

function tomlString(v) {
  return '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function tomlArray(arr) {
  return '[ ' + arr.map(tomlString).join(', ') + ' ]';
}

const DEFAULT_CAPS = ['thinking', 'always_thinking', 'image_in', 'video_in', 'tool_use', 'dynamically_loaded_tools'];

function extractModelBlock(text, fullId) {
  const { lines, sections: secs } = sections(text);
  const want = 'models.' ; 
  for (const s of secs) {
    if (!s.name) continue;
    const parts = tableParts(s.name);
    if (parts[0] === 'models' && parts[1] === fullId && parts.length === 2) {
      return lines.slice(s.start + 1, s.end).join('\n');
    }
  }
  return null;
}

function fieldFromBlock(block, key) {
  if (!block) return null;
  for (const line of block.split('\n')) {
    const str = parseStringValue(line, key);
    if (str !== null) return str;
    const num = line.match(new RegExp('^\\s*' + key + '\\s*=\\s*(\\d+)'));
    if (num) return Number(num[1]);
    const arr = line.match(new RegExp('^\\s*' + key + '\\s*=\\s*\\[(.*)\\]'));
    if (arr) return [...arr[1].matchAll(/"([^"]*)"/g)].map(m => m[1]);
  }
  return null;
}

function removeSections(text, predicate) {
  const { lines, sections: secs } = sections(text);
  const drop = new Set();
  let removed = 0;
  for (const s of secs) {
    if (!s.name) continue;
    if (predicate(tableParts(s.name))) {
      for (let i = s.start; i < s.end; i++) drop.add(i);
      if (tableParts(s.name).length === 2) removed += 1;
    }
  }
  return { text: lines.filter((_, i) => !drop.has(i)).join('\n'), removed };
}

function upsertProvider(text, port, apiKey) {
  const { lines, sections: secs } = sections(text);
  const existing = secs.find(s => {
    if (!s.name) return false;
    const p = tableParts(s.name);
    return p[0] === 'providers' && p[1] === PROVIDER && p.length === 2;
  });
  const baseUrl = 'http://127.0.0.1:' + port + '/coding/v1';
  if (!existing) {
    const block = ['', '[providers."' + PROVIDER + '"]', 'display_name = "保温 Kimi For Coding"', 'base_url = ' + tomlString(baseUrl), 'type = "kimi"'];
    if (apiKey) block.push('api_key = ' + tomlString(apiKey));
    return text.replace(/\s*$/, '\n') + block.join('\n') + '\n';
  }
  const body = lines.slice(existing.start + 1, existing.end);
  const set = (key, value) => {
    const idx = body.findIndex(l => new RegExp('^\\s*' + key + '\\s*=').test(l));
    if (idx >= 0) body[idx] = key + ' = ' + value;
    else body.push(key + ' = ' + value);
  };
  set('base_url', tomlString(baseUrl));
  set('type', '"kimi"');
  if (apiKey && !body.some(l => /^\s*api_key\s*=/.test(l))) body.push('api_key = ' + tomlString(apiKey));
  const next = [...lines.slice(0, existing.start + 1), ...body, ...lines.slice(existing.end)];
  return next.join('\n');
}

function renderModel(id, templateText, remote) {
  const official = extractModelBlock(templateText, 'kimi-code/' + id);
  const caps = fieldFromBlock(official, 'capabilities') || (remote && Array.isArray(remote.capabilities) ? remote.capabilities : DEFAULT_CAPS);
  const capsList = Array.isArray(caps) ? [...caps] : [...DEFAULT_CAPS];
  if (!capsList.includes('dynamically_loaded_tools')) capsList.push('dynamically_loaded_tools');
  const display = fieldFromBlock(official, 'display_name') || (remote && (remote.display_name || remote.displayName)) || id;
  const context = fieldFromBlock(official, 'max_context_size') || (remote && (remote.context_length || remote.max_context_size)) || 262144;
  const efforts = fieldFromBlock(official, 'support_efforts');
  const defEffort = fieldFromBlock(official, 'default_effort');
  const lines = [
    '',
    '[models."' + PROVIDER + '/' + id + '"]',
    'provider = "' + PROVIDER + '"',
    'model = ' + tomlString(id),
    'max_context_size = ' + Number(context),
    'capabilities = ' + tomlArray(capsList),
    'display_name = ' + tomlString(display),
  ];
  if (Array.isArray(efforts) && efforts.length) lines.push('support_efforts = ' + tomlArray(efforts));
  if (defEffort) lines.push('default_effort = ' + tomlString(defEffort));
  lines.push('');
  lines.push('[models."' + PROVIDER + '/' + id + '".overrides]');
  lines.push('display_name = ' + tomlString('🔥' + String(display).replace(/^🔥/, '')));
  return lines.join('\n');
}

async function apply(options = {}) {
  const configPath = resolveConfigPath(options.configPath);
  if (!configPath) throw new Error('请先指定 KIMI_CONFIG_PATH 或 kimiConfigPath。');
  const original = readForApply(configPath, options.expectedRevision);
  const revision = revisionOf(configPath, original);
  const text = original.toString('utf8');
  const port = options.port || 18999;
  const apiKey = options.apiKey || providerKey(text, PROVIDER) || providerKey(text, 'managed:kimi-code');

  let remote = null;
  if (options.syncModels !== false && apiKey) {
    const modelsUrl = options.modelsUrl || 'https://api.kimi.com/coding/v1/models';
    remote = await fetchModels(modelsUrl, apiKey, options.timeoutMs || 8000);
  }
  const officialIds = modelTables(text, 'kimi-code');
  const remoteIds = remote ? remote.map(m => String(m.id || m.name).replace(/^kimi-code\//, '')) : [];
  const ids = [...new Set([...(remoteIds.length ? remoteIds : officialIds), ...officialIds])];

  let next = upsertProvider(text, port, options.apiKey || null);
  const existing = new Set(modelTables(next, PROVIDER));
  const addedModels = [];
  let append = '';
  for (const id of ids) {
    if (existing.has(id)) continue;
    const remoteModel = remote ? remote.find(m => String(m.id || m.name).replace(/^kimi-code\//, '') === id) : null;
    append += '\n' + renderModel(id, text, remoteModel) + '\n';
    addedModels.push(PROVIDER + '/' + id);
  }
  if (append) next = next.replace(/\s*$/, '\n') + append;

  let defaultModel = topLevelString(next, 'default_model');
  if (options.switchDefaultModel !== false && defaultModel && defaultModel.startsWith('kimi-code/')) {
    const id = defaultModel.slice('kimi-code/'.length);
    const replacement = PROVIDER + '/' + id;
    next = next.replace(/^(\s*default_model\s*=\s*)"[^"]*"/m, '$1' + tomlString(replacement));
    defaultModel = replacement;
  }

  let hiddenOfficialModelsCount = 0;
  if (options.hideOfficialModels) {
    const r = removeSections(next, parts => parts[0] === 'models' && parts[1] && parts[1].startsWith('kimi-code/'));
    next = r.text;
    hiddenOfficialModelsCount = r.removed;
  }

  // Model sync may have yielded to an editor or another setup request.
  const verify = () => {
    if (resolveConfigPath(options.configPath) !== configPath) throw configChanged();
    readForApply(configPath, revision);
  };
  verify();
  const tmp = configPath + '.keepwarm-' + randomBytes(12).toString('hex') + '.tmp';
  let backupPath;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, next); } finally { fs.closeSync(fd); }
    backupPath = backupOriginal(configPath, original);
    verify();
    fs.renameSync(tmp, configPath);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* renamed or already removed */ }
  }
  return { ok: true, backupPath, addedModels, defaultModel, hiddenOfficialModelsCount };
}

function restore(options = {}) {
  const configPath = resolveConfigPath(options.configPath);
  if (!configPath) return { ok: false, error: 'no_config_path' };
  const backups = listBackups(configPath);
  if (!backups.length) return { ok: false, error: 'no_backup' };
  fs.copyFileSync(backups[0].file, configPath);
  return { ok: true, restoredFrom: backups[0].file, configPath };
}

module.exports = { status, apply, restore, resolveConfigPath, modelTables, providerKey };
