'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { manage } = require('../src/desktop-patches');
const metrics = require('../src/desktop-metrics');

const PAGE = '\uFEFF<html>\r\n  <head>\r\n    <title>Kimi Code A</title>\r\n    <script type="module" src="/boot.js"></script>\r\n  </head>\r\n</html>\r\n';
const START = '<!-- whale-quota:start -->';
const JS = 'whale-quota.js';
const FILE = 'whale-kimi-desktop.js';
const MANIFEST = 'whale-kimi-desktop.json';
const sha = data => createHash('sha256').update(data).digest('hex');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), '补丁 测试 '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resources = path.join(root, '自定义 resources');
  const dir = path.join(resources, 'desktop-dist');
  const whaleDir = path.join(root, '小鲸鱼 源');
  const dist = path.join(whaleDir, 'dist');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(dist, { recursive: true });
  function build(version = '1.2.27') {
    const data = Buffer.from('// whale-kimi-desktop v' + version + '\nvoid 0;\n');
    fs.writeFileSync(path.join(dist, FILE), data);
    fs.writeFileSync(path.join(dist, MANIFEST), JSON.stringify({ target: 'kimi-desktop', version, file: FILE,
      bytes: data.length, sha256: sha(data), assets: [] }));
  }
  build();
  const file = name => path.join(dir, name);
  const html = file('index.html');
  fs.writeFileSync(html, PAGE);
  fs.writeFileSync(file('boot.js'), 'void 0;');
  const snapshot = () => Object.fromEntries(fs.readdirSync(dir).map(name => [
    name, fs.statSync(file(name)).isFile() ? sha(fs.readFileSync(file(name))) : 'dir',
  ]));
  const run = (action, component = 'all', opts = {}) => manage({ resources, whaleDir, action, component, ...opts });
  const page = () => fs.readFileSync(html, 'utf8');
  return { run, page, snapshot, file, html, dist, dir, build, whaleDir, resources };
}

for (const first of ['metrics', 'whale']) for (const removed of ['metrics', 'whale']) {
  test('install ' + first + ' first, repeat, upgrade and remove ' + removed + ' first', t => {
    const f = fixture(t);
    const other = id => id === 'whale' ? 'metrics' : 'whale';
    f.run('install', first);
    f.run('install', other(first));
    const once = f.snapshot();
    assert.deepEqual(f.run('install').changes, []);
    assert.deepEqual(f.snapshot(), once);
    assert.equal(f.run('status').code, 0);
    assert.equal(f.page().split(START).length, 2);
    assert.ok(f.page().indexOf(metrics.START_MARKER) < f.page().indexOf('<script type="module"'));
    f.build('1.3.0');
    assert.equal(f.run('status').components.whale.state, 'outdated');
    assert.deepEqual(f.run('install').changes, [JS]);
    fs.appendFileSync(f.html, '<!-- third party -->');
    f.run('restore', removed);
    assert.equal(f.run('status', other(removed)).code, 0);
    assert.equal(f.run('status', removed).components[removed].state, 'absent');
    f.run('restore', other(removed));
    assert.equal(f.page(), PAGE + '<!-- third party -->');
    assert.deepEqual(f.run('restore').changes, []);
  });
}

test('a same-version change in metrics files is detected and repaired', t => {
  const f = fixture(t);
  f.run('install', 'metrics');
  const original = f.snapshot();
  fs.appendFileSync(f.file(metrics.UI_FILE), '\n// older build\n');
  const result = f.run('status', 'metrics').components.metrics;
  assert.equal(result.version, result.expected);
  assert.equal(result.state, 'mismatch');
  assert.deepEqual(f.run('install', 'metrics').changes, [metrics.UI_FILE]);
  assert.deepEqual(f.snapshot(), original);
  assert.equal(f.run('status', 'metrics').components.metrics.state, 'current');
});

test('joint install and uninstall are reversible, dry run and status write nothing', t => {
  const f = fixture(t);
  const before = f.snapshot();
  assert.equal(f.run('status').code, 2);
  assert.equal(f.run('install', 'all', { dryRun: true }).changes.length, 6);
  assert.deepEqual(f.snapshot(), before);
  f.run('install');
  f.run('restore');
  assert.deepEqual(f.snapshot(), before);
});

test('a host update remains authoritative and old backups remain intact', t => {
  const f = fixture(t);
  f.run('install');
  const replacement = PAGE.replace('Code A', 'Code B');
  fs.writeFileSync(f.html, replacement);
  assert.equal(f.run('status').components.whale.state, 'partial');
  f.run('install');
  f.run('restore');
  assert.equal(f.page(), replacement);
  for (const backup of ['index.html.whale-backup', metrics.BACKUP_NAME]) {
    assert.equal(fs.readFileSync(f.file(backup), 'utf8'), PAGE);
  }
});

test('legacy script and block migrate without losing the adjacent metrics tag', t => {
  const f = fixture(t);
  metrics.install(f.dir);
  const old = '    ' + START + '<script defer src="/whale-quota.js"></script><!-- whale-quota:end -->\n';
  fs.writeFileSync(f.html, f.page().replace('  </head>', old + '  </head>'));
  fs.writeFileSync(f.file(JS), '// ==UserScript==\n// @namespace local.whale-quota\n');
  f.run('install');
  assert.equal(f.run('status').code, 0);
  f.run('restore', 'whale');
  assert.equal(metrics.status(f.dir).installed, true);
  metrics.uninstall(f.dir);
  assert.equal(f.page(), PAGE);
});

test('missing source or incorrect hash stops both installs and never blocks restore', t => {
  const f = fixture(t);
  f.run('install');
  const before = f.snapshot();
  fs.appendFileSync(path.join(f.dist, FILE), 'tamper');
  assert.throws(() => f.run('install'), /manifest/);
  fs.unlinkSync(path.join(f.dist, MANIFEST));
  assert.equal(f.run('status').code, 1);
  assert.equal(f.run('status').components.metrics.state, 'current');
  assert.throws(() => f.run('install'), /ENOENT/);
  assert.deepEqual(f.snapshot(), before);
  f.run('restore');
  assert.equal(f.page(), PAGE);
  f.run('install', 'metrics');
  assert.equal(f.run('status', 'metrics').code, 0);
});

test('missing and truncated assets cause nonzero status and can be repaired', t => {
  const f = fixture(t);
  f.run('install');
  fs.truncateSync(f.file(metrics.CORE_FILE), 5);
  fs.unlinkSync(f.file(JS));
  assert.equal(f.run('status').code, 2);
  assert.equal(f.run('status').components.metrics.state, 'mismatch');
  assert.equal(metrics.status(f.dir).installed, false);
  assert.equal(f.run('status').components.whale.state, 'partial');
  f.run('install');
  fs.unlinkSync(f.file(metrics.UI_FILE));
  assert.equal(f.run('status').components.metrics.state, 'partial');
  f.run('install');
  assert.equal(f.run('status').code, 0);
});

for (const action of ['install', 'restore']) test(action + ' refuses directory collisions without partial changes', t => {
  const f = fixture(t);
  if (action === 'restore') {
    f.run('install');
    fs.unlinkSync(f.file(metrics.UI_FILE));
  }
  fs.mkdirSync(f.file(metrics.UI_FILE));
  const before = f.snapshot();
  assert.equal(f.run('status').components.metrics.state, 'conflict');
  assert.throws(() => f.run(action), /regular file/);
  assert.deepEqual(f.snapshot(), before);
});

for (const action of ['install', 'upgrade', 'restore']) test('rollback after a mid-' + action + ' failure', t => {
  const f = fixture(t);
  if (action !== 'install') f.run('install');
  f.build('1.3.0');
  const before = f.snapshot();
  const method = action === 'restore' ? 'unlinkSync' : 'renameSync';
  const original = fs[method];
  let failed = false;
  fs[method] = (...args) => {
    if (!failed && args.at(-1) === (action === 'restore' ? f.file(metrics.CORE_FILE) : f.html)) {
      failed = true;
      throw new Error('simulated I/O failure');
    }
    return original(...args);
  };
  try {
    assert.throws(() => f.run(action === 'restore' ? action : 'install', 'all', { metricsVersion: '1.1.0' }), /simulated/);
  } finally { fs[method] = original; }
  assert.equal(failed, true);
  assert.deepEqual(f.snapshot(), before);
});

test('invalid or duplicated markers, unknown targets, unrelated files and concurrent writers are protected', t => {
  const f = fixture(t);
  for (const page of [PAGE + START, PAGE + START + START, PAGE + metrics.END_MARKER, '<html></html>']) {
    fs.writeFileSync(f.html, page);
    const before = f.snapshot();
    assert.throws(() => f.run('install'));
    assert.deepEqual(f.snapshot(), before);
  }
  fs.writeFileSync(f.html, PAGE);
  fs.writeFileSync(f.file(JS), 'local file');
  assert.throws(() => f.run('install'), /Unowned/);
  assert.throws(() => f.run('restore'), /Unowned/);
  fs.mkdirSync(f.file('.kimi-desktop-patch.lock'));
  assert.throws(() => f.run('install'), /EEXIST/);
  assert.equal(fs.existsSync(f.file('.kimi-desktop-patch.lock')), true);
});

test('CLI resolves both environment overrides and explicit paths, preserving exit codes', t => {
  const f = fixture(t);
  const env = { ...process.env, KIMI_CODE_RESOURCES: f.resources, WHALE_QUOTA_DIR: f.whaleDir,
    KEEPWARM_DATA_DIR: path.join(f.dir, '..', 'data') };
  const cli = (...args) => spawnSync(process.execPath, [path.resolve(__dirname, '../scripts/desktop-patches.cjs'), ...args],
    { env, encoding: 'utf8' });
  assert.equal(cli('--status', '--no-pause').status, 2);
  assert.equal(cli('--dir').status, 1);
  assert.equal(cli('--component', 'missing').status, 1);
  assert.equal(cli('--status', '--restore').status, 1);
  assert.equal(cli('--no-pause').status, 0);
  env.KIMI_CODE_RESOURCES = path.join(f.dir, 'missing');
  env.WHALE_QUOTA_DIR = env.KIMI_CODE_RESOURCES;
  assert.equal(cli('--status').status, 1);
  const result = cli('--check', '--dir', f.dir, '--whale-dir', f.whaleDir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).dir, f.dir);
  assert.equal(cli('--restore', '--dir', f.resources).status, 0);
  assert.equal(f.page(), PAGE);
});

test('legacy metrics executable can install, inspect and uninstall independently', t => {
  const f = fixture(t);
  const cli = action => spawnSync(process.execPath, [path.resolve(__dirname, '../src/desktop-metrics.js'),
    action, '--dir', f.dir], { encoding: 'utf8', env: { ...process.env, KIMI_CODE_RESOURCES: f.resources,
      KEEPWARM_DATA_DIR: path.join(f.dir, '..', 'data') } });
  for (const action of ['install', 'status', 'uninstall']) {
    const result = cli(action);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    if (action === 'status') assert.equal(JSON.parse(result.stdout).installed, true);
  }
  assert.equal(f.page(), PAGE);
});

function recoveryFixture(t) {
  const f = fixture(t);
  const data = path.join(f.resources, '..', 'data');
  const env = { ...process.env, KIMI_CODE_RESOURCES: f.resources, WHALE_QUOTA_DIR: f.whaleDir,
    KEEPWARM_DATA_DIR: data };
  const mock = path.join(f.resources, '..', 'mock-windows.cjs');
  // A user's running Kimi session must not affect isolated renderer tests.
  fs.writeFileSync(mock, `
    const fs = require('node:fs');
    const cp = require('node:child_process');
    const path = require('node:path');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    cp.spawnSync = (file) => {
      if (path.basename(file) !== 'tasklist.exe') throw new Error('Unexpected process');
      if (process.env.TEST_UNINSTALL_DURING_REPAIR) {
        const src = path.resolve(path.dirname(process.argv[1]), '../src');
        require(path.join(src, 'desktop-patches')).manage({ action: 'restore', component: 'whale',
          afterCommit: () => require(path.join(src, 'desktop-recovery')).remember('whale', false) });
      }
      return { status: process.env.TEST_TASKLIST === 'failed' ? 1 : 0,
        stdout: process.env.TEST_TASKLIST === 'running' ? 'Kimi Code.exe 123' : '' };
    };
    const mkdir = fs.mkdirSync;
    const write = fs.writeFileSync;
    fs.writeFileSync = (file, ...args) => {
      if (process.env.TEST_UNINSTALL_DURING_CHECK && path.basename(file) === 'whale.enabled') {
        const src = path.resolve(path.dirname(process.argv[1]), '../src');
        require(path.join(src, 'desktop-patches')).manage({ action: 'restore', component: 'whale' });
        require(path.join(src, 'desktop-recovery')).remember('whale', false);
      }
      return write(file, ...args);
    };
    fs.mkdirSync = (dir, ...args) => {
      if (process.env.TEST_DENIED === '1' && path.basename(dir) === '.kimi-desktop-patch.lock') {
        throw Object.assign(new Error('Simulated access denied'), { code: 'EACCES' });
      }
      return mkdir(dir, ...args);
    };
  `);
  const invoke = (script, ...args) => spawnSync(process.execPath, [
    '--require', mock, path.resolve(__dirname, '../scripts', script + '.cjs'), ...args,
  ], { encoding: 'utf8', env });
  const check = (...args) => {
    const result = invoke('desktop-recovery', 'check', ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim().split('\n').length, 1);
    return JSON.parse(result.stdout);
  };
  const repair = (id, target, ...args) => invoke('desktop-recovery', 'repair', id, '--target', target, ...args);
  const install = (...args) => invoke('desktop-patches', ...args);
  return { ...f, check, repair, install, data, env };
}

test('recovery learns installed components and distinguishes a fresh renderer from a host upgrade', t => {
  const f = recoveryFixture(t);
  const original = f.snapshot();
  const first = f.check();
  assert.deepEqual(first.whale, { state: 'absent', wanted: false, repairable: true });
  assert.deepEqual(first.metrics, first.whale);
  assert.deepEqual(f.snapshot(), original);
  assert.equal(fs.existsSync(f.data), false);
  assert.equal(f.install('--dry-run').status, 0);
  assert.equal(fs.existsSync(f.data), false);
  f.run('install', 'whale');
  const installed = f.snapshot();
  assert.deepEqual(f.check().whale, { state: 'current', wanted: true, repairable: false });
  assert.deepEqual(f.snapshot(), installed);
  fs.rmSync(f.dir, { recursive: true });
  fs.mkdirSync(f.dir);
  fs.writeFileSync(f.html, PAGE.replace('Code A', 'Code B'));
  const updated = f.check();
  assert.deepEqual(updated.whale, { state: 'absent', wanted: true, repairable: true });
  assert.equal(updated.metrics.wanted, false);
  assert.equal(f.repair('both', updated.target, '--wanted').status, 1);
  assert.equal(f.repair('whale', updated.target, '--wanted').status, 0);
  assert.equal(f.run('status').components.metrics.state, 'absent');
  assert.equal(f.repair('metrics', updated.target).status, 0);
  assert.equal(f.run('status').code, 0);
});

test('explicit uninstall suppresses future reminders and prevents stale repair requests', t => {
  const f = recoveryFixture(t);
  assert.equal(f.install().status, 0);
  fs.rmSync(f.file(JS));
  const before = f.check();
  assert.equal(before.whale.state, 'partial');
  assert.equal(before.whale.wanted, true);
  assert.equal(f.install('--restore', '--component', 'whale').status, 0);
  const after = f.check();
  assert.equal(after.whale.wanted, false);
  assert.equal(after.metrics.wanted, true);
  assert.equal(f.repair('whale', before.target, '--wanted').status, 1);
  assert.equal(f.repair('whale', before.target, '--wanted', '--wanted').status, 1);
  assert.equal(f.run('status').components.whale.state, 'absent');
  assert.equal(f.repair('whale', after.target).status, 0);
  assert.equal(f.check().whale.wanted, true);
});

test('recovery refuses conflicts, unowned files, bad builds and stale or overridden targets', t => {
  const f = recoveryFixture(t);
  const { target, canElevate } = f.check();
  assert.equal(canElevate, false);
  assert.equal(f.repair('both', target, '--elevated').status, 1);
  assert.equal(f.repair('both', target, '--wanted', '--elevated').status, 1);
  assert.equal(f.repair('both', target, '--elevated', '--wanted', '--elevated').status, 1);
  assert.equal(f.repair('both', target, '--elevated', '--wanted', '--dir', f.dir).status, 1);
  assert.equal(f.check().customData, true);
  delete f.env.KEEPWARM_DATA_DIR;
  assert.equal(f.repair('metrics', target).status, 1);
  f.env.KEEPWARM_DATA_DIR = f.data;
  assert.equal(f.install('--elevated-child', target).status, 1);
  assert.equal(f.repair('both', 'a'.repeat(64)).status, 1);
  assert.equal(f.repair('both', target, '--dir', f.dir).status, 1);
  fs.appendFileSync(f.html, START);
  assert.equal(f.check().whale.state, 'conflict');
  assert.equal(f.check().whale.repairable, false);
  fs.writeFileSync(f.html, PAGE);
  fs.writeFileSync(f.file(JS), 'unowned');
  assert.deepEqual(f.check().whale, { state: 'conflict', wanted: false, repairable: false });
  fs.rmSync(f.file(JS));
  fs.appendFileSync(path.join(f.dist, FILE), 'corrupt');
  assert.equal(f.check().whale.repairable, false);
  assert.equal(f.check().whale.error, true);
  const snapshot = f.snapshot();
  assert.equal(f.repair('both', target).status, 1);
  assert.deepEqual(f.snapshot(), snapshot);
  assert.equal(f.repair('metrics', target).status, 0);
  assert.equal(f.check().metrics.state, 'current');
});

test('a pending writer and unowned files block repair even with historical backups', t => {
  const f = recoveryFixture(t);
  assert.equal(f.install().status, 0);
  fs.writeFileSync(f.html, PAGE.replace('Code A', 'Code B'));
  fs.writeFileSync(f.file(JS), 'unrelated file');
  const lock = f.file('.kimi-desktop-patch.lock');
  fs.mkdirSync(lock);
  const before = f.snapshot();
  const blocked = f.check();
  for (const id of ['whale', 'metrics']) {
    assert.deepEqual(blocked[id], { state: 'conflict', wanted: true, repairable: false });
  }
  assert.equal(f.repair('both', blocked.target, '--wanted').status, 1);
  assert.deepEqual(f.snapshot(), before);
  fs.rmdirSync(lock);
  const unlocked = f.check();
  assert.equal(unlocked.metrics.repairable, true);
  assert.equal(unlocked.whale.state, 'conflict');
  assert.equal(f.repair('whale', unlocked.target, '--wanted').status, 1);
  assert.equal(fs.readFileSync(f.file(JS), 'utf8'), 'unrelated file');
});

test('a concurrent uninstall during the process check invalidates a quick repair', t => {
  const f = recoveryFixture(t);
  assert.equal(f.install().status, 0);
  fs.writeFileSync(f.html, PAGE.replace('Code A', 'Code B'));
  const update = f.check();
  f.env.TEST_UNINSTALL_DURING_REPAIR = '1';
  assert.equal(f.repair('both', update.target, '--wanted').status, 1);
  delete f.env.TEST_UNINSTALL_DURING_REPAIR;
  const after = f.check();
  assert.deepEqual(after.whale, { state: 'absent', wanted: false, repairable: true });
  assert.equal(after.metrics.state, 'partial');
  assert.equal(f.repair('whale', after.target).status, 0);
  assert.equal(f.check().whale.wanted, true);
});

test('running host, failed process check and denied writes never create recovery preferences', t => {
  const f = recoveryFixture(t);
  const { target } = f.check();
  const clean = f.snapshot();
  f.env.TEST_TASKLIST = 'running';
  assert.equal(f.repair('both', target).status, 2);
  f.env.TEST_TASKLIST = 'failed';
  assert.equal(f.repair('both', target).status, 1);
  delete f.env.TEST_TASKLIST;
  f.env.TEST_DENIED = '1';
  assert.equal(f.repair('both', target).status, 3);
  assert.equal(f.install('--interactive').status, 1);
  assert.deepEqual(f.snapshot(), clean);
  assert.equal(fs.existsSync(f.data), false);
});

test('a stale probe cannot undo a concurrent uninstall and verified elevation can opt back in', t => {
  const f = recoveryFixture(t);
  f.run('install', 'whale');
  f.env.TEST_UNINSTALL_DURING_CHECK = '1';
  const stale = f.check();
  delete f.env.TEST_UNINSTALL_DURING_CHECK;
  assert.equal(stale.whale.wanted, false);
  assert.equal(f.check().whale.wanted, false);
  assert.equal(f.repair('whale', stale.target, '--wanted').status, 1);
  assert.equal(f.repair('both', stale.target, '--wanted').status, 1);
  f.run('install', 'whale');
  assert.equal(f.check().whale.wanted, false);
  assert.equal(f.install('--status').status, 2);
  assert.equal(f.check().whale.wanted, false);
  const confirmation = f.check('--confirmed', 'whale', '--target', stale.target);
  assert.equal(confirmation.whale.wanted, true);
  assert.equal(f.check().metrics.wanted, false);
});
