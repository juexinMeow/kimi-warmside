'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { defaults, resolveDir, manage } = require('./desktop-patches');

const ids = ['whale', 'metrics'];
const defaultData = path.resolve(__dirname, '../data');
const dataDir = () => path.resolve(process.env.KEEPWARM_DATA_DIR || defaultData);
const digest = value => createHash('sha256').update(value).digest('hex');

// Keep the choices independent of the renderer so they survive a host upgrade.
function flag(id, suffix = 'enabled') {
  if (!ids.includes(id)) throw new Error('Invalid desktop component');
  return path.join(dataDir(), 'desktop-patches', id + '.' + suffix);
}

function mark(file) {
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { fs.writeFileSync(file, '', { flag: 'wx' }); }
  catch (e) { if (e.code !== 'EEXIST') throw e; }
}

function isWanted(id) {
  return fs.existsSync(flag(id)) && !fs.existsSync(flag(id, 'disabled'));
}

function remember(component, enabled) {
  for (const id of component === 'all' ? ids : [component]) {
    mark(flag(id, enabled ? 'enabled' : 'disabled'));
    fs.rmSync(flag(id, enabled ? 'disabled' : 'enabled'), { force: true });
  }
}

function targetOf(options, preferences = defaultData) {
  const paths = [options.resources, options.whaleDir, process.execPath];
  // An elevated process can lose the launching user's environment.
  if (preferences !== defaultData) paths.push(preferences);
  const key = JSON.stringify(paths.map(value => path.resolve(value)));
  return digest(process.platform === 'win32' ? key.toLowerCase() : key);
}

function canElevate(target) {
  const options = defaults({});
  if (process.platform !== 'win32' || target !== targetOf(options)) return false;
  const renderer = path.join(options.resources, 'desktop-dist');
  const exe = path.join(options.resources, '..', 'Kimi Code.exe');
  try {
    if (resolveDir(options.resources).toLowerCase() !== renderer.toLowerCase()) return false;
    return [renderer, exe, process.execPath].every(file => fs.realpathSync.native(file).toLowerCase() === file.toLowerCase())
      && fs.lstatSync(exe).isFile() && fs.lstatSync(process.execPath).isFile();
  } catch {
    return false;
  }
}

function check(confirmed, expectedTarget, wanted = false) {
  const options = defaults();
  const target = targetOf(options, dataDir());
  const { components } = manage({ ...options, action: 'status' });
  if (confirmed) {
    const selected = confirmed === 'all' ? ids : [confirmed];
    if (expectedTarget !== target || selected.some(id => !components[id]?.installed || (wanted && !isWanted(id)))) {
      throw new Error('Cannot confirm desktop installation');
    }
    if (!wanted) remember(confirmed, true);
  }
  const result = { target, canElevate: canElevate(target), customData: dataDir() !== defaultData };
  for (const id of ids) {
    let { state, error, installed } = components[id];
    // A concurrent uninstall wins over a probe that read an older renderer.
    if (installed && !fs.existsSync(flag(id, 'disabled'))) mark(flag(id));
    let repairable = false;
    if (!installed && !error) {
      try {
        manage({ ...options, action: 'install', component: id, dryRun: true });
        repairable = true;
      } catch (e) {
        if (e.code === 'EEXIST' || e.code === 'UNOWNED_FILE') state = 'conflict';
      }
    }
    result[id] = { state, wanted: isWanted(id), repairable };
    if (!installed && !repairable && state !== 'conflict') result[id].error = true;
  }
  return result;
}

function assertClosed() {
  if (process.platform !== 'win32') return;
  const tasklist = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tasklist.exe');
  const result = spawnSync(tasklist, ['/FI', 'IMAGENAME eq Kimi Code.exe', '/NH'], {
    encoding: 'utf8', windowsHide: true, timeout: 10000,
  });
  if (result.status !== 0) throw new Error('Cannot check running applications');
  if (/Kimi Code\.exe/i.test(result.stdout)) {
    throw Object.assign(new Error('请完全退出 Kimi Code（含托盘），再执行补丁操作。'), { code: 'KIMI_RUNNING' });
  }
}

function repair(component, { target, wanted, elevated }) {
  const options = elevated ? defaults({}) : defaults();
  if (targetOf(options, dataDir()) !== target || (elevated && !canElevate(target))) {
    throw new Error('Desktop target changed. Check again.');
  }
  const selected = component === 'all' ? ids : [component];
  const install = { ...options, action: 'install', component };
  manage({ ...install, dryRun: true });
  assertClosed();
  manage({
    ...install,
    beforeCommit() {
      // Recheck the selection with the renderer locked, after the process check.
      if (wanted && selected.some(id => !isWanted(id))) {
        throw new Error('Desktop component selection changed. Check again.');
      }
      if (wanted && elevated) {
        for (const id of selected) {
          const file = flag(id);
          if (!fs.lstatSync(file).isFile() || fs.realpathSync.native(file).toLowerCase() !== file.toLowerCase()) {
            throw new Error('Linked desktop component preferences are unsupported');
          }
        }
      }
    },
    afterCommit() {
      if (!elevated && !wanted) remember(component, true);
    },
  });
}

module.exports = { check, repair, remember, assertClosed, targetOf, canElevate };
