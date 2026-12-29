'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/index');
const setup = require('../src/setup');
const { SessionMetadata } = require('../src/sessions-meta');
const { KimiLedger } = require('../src/kimi-ledger');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-home-'));
  const home = path.join(root, '迁移 目录');
  const keys = ['KIMI_CODE_HOME', 'KIMI_CONFIG_PATH', 'KIMI_SESSIONS_DIR', 'USERPROFILE', 'HOME'];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  delete process.env.KIMI_CONFIG_PATH;
  delete process.env.KIMI_SESSIONS_DIR;
  process.env.USERPROFILE = root;
  process.env.HOME = root;
  process.env.KIMI_CODE_HOME = home;
  const write = (config, local = {}) => {
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
    fs.writeFileSync(path.join(root, 'config.local.json'), JSON.stringify(local));
  };
  return { root, home, write };
}

test('KIMI_CODE_HOME binds both inputs and never falls back to another profile', t => {
  const { root, home } = fixture(t);
  const legacy = path.join(root, '.kimi-code');
  fs.mkdirSync(path.join(legacy, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(legacy, 'config.toml'), '');
  const config = loadConfig(root);
  const getConfig = () => config;
  const meta = new SessionMetadata({ getConfig });
  const ledger = new KimiLedger({ getConfig });
  assert.equal(config.kimiConfigPath, path.join(home, 'config.toml'));
  assert.equal(config.sessionsDir, path.join(home, 'sessions'));
  assert.equal(setup.status({ configPath: config.kimiConfigPath }).found, false);
  assert.equal(meta.resolveDir(), null);
  assert.equal(ledger.dir(), null);
  fs.mkdirSync(config.sessionsDir, { recursive: true });
  fs.writeFileSync(config.kimiConfigPath, '');
  assert.equal(setup.status({ configPath: config.kimiConfigPath }).found, true);
  assert.equal(meta.resolveDir(), config.sessionsDir);
  assert.equal(ledger.dir(), config.sessionsDir);
});

test('explicit environment paths override local and base configuration independently', t => {
  const { root, write } = fixture(t);
  write({ kimiConfigPath: 'base.toml', sessionsDir: 'base' },
    { kimiConfigPath: 'local.toml', sessionsDir: 'local' });
  assert.equal(loadConfig(root).kimiConfigPath, 'local.toml');
  assert.equal(loadConfig(root).sessionsDir, 'local');
  process.env.KIMI_CONFIG_PATH = 'env.toml';
  assert.equal(loadConfig(root).kimiConfigPath, 'env.toml');
  assert.equal(loadConfig(root).sessionsDir, 'local');
  process.env.KIMI_SESSIONS_DIR = 'env';
  assert.equal(loadConfig(root).sessionsDir, 'env');
  delete process.env.KIMI_CONFIG_PATH;
  write({ kimiConfigPath: 'base.toml', sessionsDir: 'base' });
  assert.equal(loadConfig(root).kimiConfigPath, 'base.toml');
  assert.equal(loadConfig(root).sessionsDir, 'env');
});

test('a single standard path supplies the sibling in the same profile', t => {
  const { root, write } = fixture(t);
  const other = path.join(root, 'other');
  write({}, { kimiConfigPath: path.join(other, 'config.toml') });
  assert.equal(loadConfig(root).sessionsDir, path.join(other, 'sessions'));
  write({});
  process.env.KIMI_SESSIONS_DIR = path.join(other, 'sessions') + path.sep;
  assert.equal(loadConfig(root).kimiConfigPath, path.join(other, 'config.toml'));
});

test('nonstandard paths disable the unspecified side, including ledger and setup', async t => {
  const { root, write } = fixture(t);
  write({}, { kimiConfigPath: 'custom.toml' });
  const config = loadConfig(root);
  assert.equal(config.sessionsDir, false);
  assert.equal(new KimiLedger({ getConfig: () => config }).dir(), null);
  write({ sessionsDir: 'custom' });
  const configPath = loadConfig(root).kimiConfigPath;
  assert.equal(configPath, false);
  assert.equal(setup.status({ configPath }).found, false);
  assert.equal(setup.restore({ configPath }).ok, false);
  await assert.rejects(setup.apply({ configPath }), /KIMI_CONFIG_PATH/);
});

test('disabled session scanning stays disabled and still permits config discovery', t => {
  const { root, home, write } = fixture(t);
  write({}, { sessionsDir: false });
  const config = loadConfig(root);
  assert.equal(config.sessionsDir, false);
  assert.equal(config.kimiConfigPath, path.join(home, 'config.toml'));
  assert.equal(new KimiLedger({ getConfig: () => config }).dir(), null);
});

test('absent or blank KIMI_CODE_HOME preserves existing discovery and partial overrides', t => {
  const { root, write } = fixture(t);
  delete process.env.KIMI_CODE_HOME;
  const config = loadConfig(root);
  assert.equal(config.kimiConfigPath, undefined);
  assert.equal(config.sessionsDir, undefined);
  assert.equal(setup.resolveConfigPath(), path.join(root, '.kimi', 'config.toml'));
  process.env.KIMI_CODE_HOME = '  ';
  write({ kimiConfigPath: 'custom.toml' });
  assert.equal(loadConfig(root).sessionsDir, undefined);
});
