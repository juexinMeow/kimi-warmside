'use strict';

// Both components share index.html. Only this module commits changes to a renderer.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Script } = require('node:vm');
const metrics = require('./desktop-metrics');

const INDEX = 'index.html';
const WHALE = 'whale-quota.js';
const START = '<!-- whale-quota:start -->';
const END = '<!-- whale-quota:end -->';
const BLOCK = START + '<script defer src="/whale-quota.js"></script>' + END;
const PARTS = {
  whale: { start: START, end: END, files: [WHALE], backup: INDEX + '.whale-backup' },
  metrics: { start: metrics.START_MARKER, end: metrics.END_MARKER,
    files: [metrics.CORE_FILE, metrics.UI_FILE], backup: metrics.BACKUP_NAME },
};
const hash = data => createHash('sha256').update(data).digest('hex');
const same = (a, b) => a === b || (Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.equals(b));
const selected = part => part === 'all' ? Object.keys(PARTS) : [part];
const newline = html => html.includes('\r\n') ? '\r\n' : '\n';

function read(dir, name) {
  const file = path.join(dir, name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(name + ' must be a regular file');
  return fs.readFileSync(file);
}

function defaults(env = process.env) {
  return {
    resources: env.KIMI_CODE_RESOURCES || path.join(env.ProgramFiles || 'C:\\Program Files', 'Kimi Code', 'resources'),
    whaleDir: env.WHALE_QUOTA_DIR || path.resolve(__dirname,
      fs.existsSync(path.join(__dirname, '../runtime')) ? '../whale-quota' : '../../whale-quota'),
  };
}

function resolveDir(given) {
  if (!given || !given.trim()) throw new Error('Missing resources directory');
  const root = path.resolve(given);
  const child = path.join(root, 'desktop-dist');
  const dir = fs.existsSync(path.join(child, INDEX)) ? child : root;
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || !fs.existsSync(path.join(dir, INDEX))) {
    throw new Error('Expected a regular desktop-dist/index.html. Archive-only or linked renderers are unsupported.');
  }
  return dir;
}

// Read data only. Never execute build scripts supplied via WHALE_QUOTA_DIR.
function source(id, opts) {
  const files = {};
  let version;
  if (id === 'whale') {
    const file = 'whale-kimi-desktop.js';
    const dist = path.join(opts.whaleDir, 'dist');
    const manifest = JSON.parse(fs.readFileSync(path.join(dist, 'whale-kimi-desktop.json'), 'utf8'));
    version = manifest.version;
    const data = fs.readFileSync(path.join(dist, file));
    if (manifest.target !== 'kimi-desktop' || manifest.file !== file ||
        !Array.isArray(manifest.assets) || !manifest.assets.every(x => typeof x === 'string') ||
        manifest.bytes !== data.length || manifest.sha256 !== hash(data) ||
        data.toString('utf8').split(/\r?\n/, 1)[0] !== '// whale-kimi-desktop v' + version) {
      throw new Error('Invalid Kimi Desktop build or manifest. Run npm run build in whale-quota.');
    }
    const pkg = read(opts.whaleDir, 'package.json');
    if (pkg && JSON.parse(pkg).version !== version) throw new Error('Stale whale build. Run npm run build in whale-quota.');
    files[WHALE] = data;
  } else {
    version = opts.metricsVersion || metrics.PATCH_VERSION;
    for (const name of PARTS.metrics.files) {
      files[name] = fs.readFileSync(path.join(__dirname, '../desktop-metrics', name.slice('kimi-keepwarm-'.length)));
      if (!files[name].includes('KimiKeepWarmMetricsCore')) throw new Error('Invalid ' + name);
    }
  }
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) {
    throw new Error('Invalid ' + id + ' version');
  }
  for (const [name, data] of Object.entries(files)) new Script(data.toString('utf8'), { filename: name });
  return { files, version };
}

function locate(html, id) {
  const { start, end, files } = PARTS[id];
  const a = html.indexOf(start);
  const b = html.indexOf(end);
  const missing = a === -1 && b === -1;
  if (!missing && (a < 0 || b <= a || a !== html.lastIndexOf(start) || b !== html.lastIndexOf(end))) {
    throw new Error('Ambiguous ' + id + ' markers');
  }
  const to = b + end.length;
  const block = missing ? '' : html.slice(a, to);
  const outside = missing ? html : html.slice(0, a) + html.slice(to);
  if (files.some(name => outside.includes('/' + name))) throw new Error('Unmanaged reference to ' + id);
  const version = /<!-- kimi-keepwarm-metrics-version:\s*([\w.+-]+)\s*-->/.exec(block)?.[1];
  if (block && (id === 'whale' ? block !== BLOCK : !version || block !== metrics.buildBlock(newline(block), version))) {
    throw new Error('Unknown or modified ' + id + ' block. Review index.html first.');
  }
  return { a, to, block, version };
}

function remove(html, id) {
  const loc = locate(html, id);
  if (!loc.block) return html;
  let { a, to } = loc;
  if (id === 'whale') {
    const line = html.lastIndexOf('\n', a) + 1;
    // Legacy whale installers own a complete indented line. New inline tags own no whitespace.
    if (/^[ \t]+$/.test(html.slice(line, a)) && /^\r?\n/.test(html.slice(to))) {
      a = line;
      to += html[to] === '\r' ? 2 : 1;
    }
  } else {
    to += /^\r?\n/.exec(html.slice(to))?.[0].length || 0;
  }
  return html.slice(0, a) + html.slice(to);
}

function add(html, id, version) {
  const old = locate(html, id);
  const nl = newline(html);
  const block = id === 'whale' ? BLOCK : metrics.buildBlock(nl, version);
  if (old.block) {
    if (id === 'whale' || old.a < moduleIndex(html)) {
      return html.slice(0, old.a) + block + html.slice(old.to);
    }
    html = remove(html, id);
  }
  const head = html.search(/<\/head>/i);
  const at = id === 'whale' ? head : moduleIndex(html);
  return html.slice(0, at) + block + (id === 'metrics' ? nl : '') + html.slice(at);
}

function moduleIndex(html) {
  const at = html.search(/<script\b[^>]*\btype\s*=\s*["']module["']/i);
  return at === -1 ? html.search(/<\/head>/i) : at;
}

function describe(id, html, state, build) {
  const part = PARTS[id];
  const files = part.files.map(name => ({
    name, sha256: state[name] ? hash(state[name]) : null,
    matches: build.files ? same(state[name], build.files[name]) : null,
  }));
  let loc;
  try { loc = locate(html, id); } catch (e) {
    return { state: 'conflict', error: e.message, files, installed: false };
  }
  const version = id === 'whale'
    ? /^\/\/ whale-kimi-desktop v([^\s]+)/.exec(state[WHALE]?.toString('utf8', 0, 128))?.[1]
    : loc.version;
  const ordered = id === 'whale' || loc.a < moduleIndex(html);
  const absent = !loc.block && !part.files.some(name => state[name]);
  const complete = !!loc.block && ordered && part.files.every(name => state[name]?.length);
  const matches = complete && files.every(f => f.matches) && version === build.version;
  const status = absent ? 'absent' : !complete ? 'partial' : build.error ? 'unverified' :
    matches ? 'current' : version && version !== build.version ? 'outdated' : 'mismatch';
  return { state: status, installed: status === 'current', version: version || null, expected: build.version || null,
    error: build.error, backup: !!state[part.backup], files };
}

// Keep all originals until read-back verification finishes, including the removed files.
function commit(dir, before, after) {
  const names = Object.keys(after).filter(name => !same(before[name], after[name]));
  if (!names.length) return;
  const stage = fs.mkdtempSync(path.join(dir, '.kimi-stage-'));
  const applied = [];
  let keep = false;
  try {
    for (const name of names) {
      for (const [prefix, data] of [['old-', before[name]], ['new-', after[name]]]) {
        if (data === null) continue;
        const file = path.join(stage, prefix + name);
        fs.writeFileSync(file, data, { flag: 'wx' });
        if (!same(data, fs.readFileSync(file))) throw new Error('Staging failed: ' + name);
      }
    }
    // Publish assets before references and drop obsolete assets after references.
    const rank = name => name === INDEX ? 1 : after[name] === null ? 2 : 0;
    for (const name of names.sort((a, b) => rank(a) - rank(b))) {
      if (!same(read(dir, name), before[name])) throw new Error('Concurrent change: ' + name);
      const file = path.join(dir, name);
      if (after[name] === null) fs.unlinkSync(file);
      else fs.renameSync(path.join(stage, 'new-' + name), file);
      applied.push(name);
    }
    for (const name of Object.keys(after)) {
      if (!same(read(dir, name), after[name])) throw new Error('Read-back failed: ' + name);
    }
  } catch (error) {
    const failures = [];
    for (const name of applied.reverse()) {
      try {
        const file = path.join(dir, name);
        if (before[name] === null) fs.rmSync(file, { force: true });
        else fs.renameSync(path.join(stage, 'old-' + name), file);
        if (!same(read(dir, name), before[name])) throw new Error('Restore failed');
      } catch { failures.push(name); }
    }
    if (failures.length) {
      keep = true;
      throw new Error(error.message + '; rollback incomplete: ' + failures.join(', ') + '. Recovery files: ' + stage);
    }
    throw error;
  } finally {
    if (!keep) fs.rmSync(stage, { recursive: true, force: true });
  }
}

function manage(options) {
  const opts = { ...defaults(), component: 'all', ...options };
  const { action, component } = opts;
  if (!['install', 'restore', 'status'].includes(action) || !['all', 'metrics', 'whale'].includes(component)) {
    throw new Error('Invalid action or component');
  }
  const dir = resolveDir(opts.resources);
  const ids = selected(component);
  const lock = path.join(dir, '.kimi-desktop-patch.lock');
  const write = action !== 'status' && !opts.dryRun;
  if (write) fs.mkdirSync(lock);
  else if (action === 'install' && fs.lstatSync(lock, { throwIfNoEntry: false })) {
    throw Object.assign(new Error('Desktop patch write lock exists'), { code: 'EEXIST' });
  }
  try {
    const before = { [INDEX]: read(dir, INDEX) };
    let html = before[INDEX].toString('utf8');
    if (!before[INDEX].equals(Buffer.from(html)) || !/<html\b/i.test(html) ||
        !/<\/head>/i.test(html) || !/boot\.js|Kimi Code/i.test(html)) {
      throw new Error('Unsupported Kimi Code renderer page');
    }
    const builds = {};
    const components = {};
    for (const id of ids) {
      try { builds[id] = source(id, opts); } catch (e) { builds[id] = { error: e.message }; }
      const { files, backup } = PARTS[id];
      try {
        for (const name of [...files, backup]) before[name] = read(dir, name);
        components[id] = describe(id, html, before, builds[id]);
      } catch (e) {
        components[id] = { state: 'conflict', error: e.message, installed: false };
      }
    }
    const result = { action, dir, component, components, dryRun: !!opts.dryRun };
    if (action === 'status') {
      result.code = ids.some(id => components[id].error) ? 1 : ids.every(id => components[id].installed) ? 0 : 2;
      return result;
    }
    const after = { ...before };
    for (const id of ids) {
      const { files, backup } = PARTS[id];
      const build = builds[id];
      const st = components[id];
      if (st.state === 'conflict' || (action === 'install' && build.error)) {
        throw new Error(id + ': ' + st.error);
      }
      if (!locate(html, id).block) {
        for (const name of files) {
          const data = before[name];
          if (data && !same(data, build.files?.[name]) && !(id === 'whale'
            ? /^(?:\/\/ whale-kimi-desktop v|\/\/ ==UserScript==[\s\S]{0,500}local\.whale-quota)/.test(data.toString('utf8', 0, 640))
            : data.includes('KimiKeepWarmMetricsCore'))) {
            throw Object.assign(new Error('Unowned file: ' + name), { code: 'UNOWNED_FILE' });
          }
        }
      }
      if (action === 'install') {
        if (!before[backup] && !locate(html, id).block) after[backup] = before[INDEX];
        Object.assign(after, build.files);
        html = add(html, id, build.version);
      } else {
        html = remove(html, id);
        for (const name of files) after[name] = null;
      }
    }
    after[INDEX] = Buffer.from(html);
    for (const id of ids) {
      const { backup } = PARTS[id];
      if (action === 'restore' && same(after[backup], after[INDEX])) after[backup] = null;
      components[id] = describe(id, html, after, builds[id]);
      if (components[id].state !== (action === 'restore' ? 'absent' : 'current')) {
        throw new Error('Invalid planned ' + id + ' state');
      }
    }
    result.changes = Object.keys(after).filter(name => !same(before[name], after[name]));
    if (write) {
      opts.beforeCommit?.();
      commit(dir, before, after);
      opts.afterCommit?.();
    }
    result.code = 0;
    return result;
  } finally {
    if (write) fs.rmdirSync(lock);
  }
}

module.exports = { manage, defaults, resolveDir };
