'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { createApp } = require('../src/server');
const { readApiKeyFromConfig } = require('../src/persist');

const official = 'https://api.kimi.com/coding/v1';
const local = 'http://127.0.0.1:18999/coding/v1';
const provider = (key, url = official, name = 'managed:kimi-code') =>
  '[providers."' + name + '"]\nbase_url = "' + url + '"\napi_key = "' + key + '"\n';
const managed = 'default_model = "kimi-code/k3"\n[models."kimi-code/k3"]\nprovider = "managed:kimi-code"\n';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-start-'));
  const file = path.join(root, 'config.toml');
  const calls = [];
  const reply = { usages: { limit_5h: { used_ratio: 0, reset_time: 2200000000 }, limit_month_total: { used_ratio: 0.4 } } };
  const original = https.request;
  https.request = (url, options, respond) => {
    calls.push({ url: url.href, auth: options.headers.Authorization, method: options.method });
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.end = () => respond(Object.assign(Readable.from([Buffer.from(JSON.stringify(reply))]), { statusCode: reply.status || 200 }));
    return req;
  };
  const apps = [];
  t.after(async () => {
    try { for (const app of apps) await app.close(); }
    finally { https.request = original; fs.rmSync(root, { recursive: true, force: true }); }
  });
  const app = (extra = {}) => {
    const a = createApp({ dataDir: path.join(root, 'data'), kimiConfigPath: file, sessionsDir: false, port: 0,
      upstream: official, quotaCutoffPercent: 90, quotaHardStopPercent: 97, ...extra });
    apps.push(a);
    return a;
  };
  return { file, calls, reply, app, write: text => fs.writeFileSync(file, text) };
}

test('first launch reads official quota with no chat or state and exposes a read-only desktop summary', async t => {
  const f = fixture(t);
  f.write(managed + provider('fixture-one'));
  const app = f.app();
  const { port } = await app.listen();
  await app.quota.refresh();
  assert.deepEqual(f.calls, [{ url: official + '/usages', method: 'GET', auth: 'Bearer fixture-one' }]);
  const origin = 'http://127.0.0.1:' + port;
  const headers = { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' };
  const get = async () => {
    const res = await fetch(origin + '/api/quota', { headers });
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const data = await res.json();
    assert.doesNotMatch(JSON.stringify(data), /fixture-one|sessions|api_key|config\.toml/);
    return data;
  };
  assert.equal((await fetch(origin + '/api/quota', { method: 'OPTIONS', headers })).status, 204);
  assert.equal((await fetch(origin + '/api/status', { headers })).status, 403);
  const first = await get();
  assert.equal(first.quota.available, true);
  assert.equal(first.quota.usedPercent, 0);
  assert.equal(first.quota.resetAt, 2200000000000);
  assert.equal(first.monthTotalPercent, 40);
  assert.equal(f.calls.length, 1);
  assert.equal(app.engine.sessions.size, 0);
  f.reply.usages = { limit_month_code: { used_ratio: 0.23 } };
  await app.quota.refresh();
  const partial = await get();
  assert.equal(partial.quota.available, false);
  assert.equal(partial.quota.usedPercent, null);
  assert.equal(partial.quota.stale, false);
  assert.equal(partial.quota.hardStopped, true);
  assert.equal(partial.monthCodePercent, 23);
  f.reply.status = 503;
  await app.quota.refresh();
  assert.equal((await get()).quota.stale, true);
});

test('before any chat, login, key rotation and logout take effect on the next poll', async t => {
  const f = fixture(t);
  const a = f.app();
  assert.equal((await a.quota.refresh()).available, false);
  f.write(managed + provider('first'));
  assert.equal((await a.quota.refresh()).available, true);
  f.write(managed + provider('next'));
  f.reply.status = 401;
  const changed = await a.quota.refresh();
  assert.equal(changed.available, false);
  assert.equal(changed.windows, null);
  f.write(managed + provider(''));
  assert.equal((await a.quota.refresh()).available, false);
  assert.deepEqual(f.calls.map(c => c.auth), ['Bearer first', 'Bearer next']);
});

test('automatic lookup requires the selected provider, exact endpoint and port, and one unambiguous identity', t => {
  const f = fixture(t);
  const read = text => { f.write(text); return readApiKeyFromConfig(f.file, 18999); };
  assert.equal(read(provider('local', local, 'Kimi For Coding')), 'local');
  for (const url of [local.replace('18999', '1899'), local.replace('127.0.0.1', 'localhost.invalid'),
    local.replace('127.0.0.1', '127.0.0.1.invalid'), local + '?other', local + '/other']) {
    assert.equal(read(provider('x', url, 'Kimi For Coding')), null);
  }
  assert.equal(read(provider('x', local, 'unrelated')), null);
  assert.equal(read(provider('x', 'https://other.invalid/api.kimi.com/coding/v1')), null);
  assert.equal(read(provider('x', 'http://api.kimi.com/coding/v1')), null);
  assert.equal(read(provider('x', 'http://localhost:189990/coding/v1', 'Kimi For Coding')), null);
  const both = provider('A') + provider('B', local, 'Kimi For Coding');
  assert.equal(read(both), null);
  assert.equal(read(managed + both), 'A');
  assert.equal(read(managed + provider('B', local, 'Kimi For Coding')), null);
});

test('disabled discovery and custom destinations never receive implicit account credentials', async t => {
  const f = fixture(t);
  f.write(managed + provider('implicit'));
  for (const cfg of [{ kimiConfigPath: false }, { upstream: 'https://other.invalid' },
    { quotaUrl: official + '/usages?other=1' }, { quotaUrl: 'https://api.kimi.com.invalid/coding/v1/usages' }]) {
    assert.equal((await f.app(cfg).quota.refresh()).available, false);
  }
  assert.equal(f.calls.length, 0);
  await f.app({ quotaApiKey: 'selected' }).quota.refresh();
  assert.deepEqual(f.calls.map(c => c.auth), ['Bearer selected']);
});


const thirdParty = 'default_model = "other/standard"\n[models."other/standard"]\nprovider = "Other"\n' +
  provider('not-for-kimi', 'https://third-party.invalid/v1', 'Other');
const loginOnly = provider('') + '[providers."managed:kimi-code".oauth]\nstorage = "file"\nkey = "unavailable"\n';
const exactBinding = provider('bound-account', local, 'Kimi For Coding');

test('an unrelated default can use a single explicit local Kimi binding for quota only', async t => {
  const f = fixture(t);
  f.write(thirdParty + loginOnly + exactBinding);
  const a = f.app({ port: 18999 });
  assert.equal((await a.quota.refresh()).available, true);
  assert.deepEqual(f.calls, [{ url: official + '/usages', method: 'GET', auth: 'Bearer bound-account' }]);
  assert.equal(a.engine.getReplayAuth(), null);
  f.write(thirdParty + loginOnly);
  assert.equal((await a.quota.refresh()).available, false);
  assert.equal(f.calls.length, 1);
});

test('no implicit fallback from an unresolved or Kimi default, another account or an untrusted destination', async t => {
  const f = fixture(t);
  const selected = name => 'default_model = "model"\n[models.model]\nprovider = "' + name + '"\n';
  for (const text of [
    managed + loginOnly + exactBinding,
    'default_model = "unresolved"\n' + exactBinding,
    selected('Unknown') + exactBinding,
    selected('other-kimi') + provider('', 'https://third-party.invalid/v1', 'other-kimi') + exactBinding,
    selected('Other') + provider('', official, 'Other') + exactBinding,
    selected('Other') + provider('', 'https://third-party.invalid/v1', 'Other') + 'type = "kimi"\n' + exactBinding,
    thirdParty + provider('different') + exactBinding,
    thirdParty + exactBinding + provider('other', local, 'OtherBinding'),
    thirdParty + exactBinding.replace(':18999/', ':18998/'),
    thirdParty + exactBinding.replace('/coding/v1', '/elsewhere'),
    thirdParty + loginOnly,
  ]) {
    f.write(text);
    assert.equal((await f.app({ port: 18999 }).quota.refresh()).available, false);
  }
  f.write(thirdParty + loginOnly + exactBinding);
  for (const cfg of [{ upstream: 'https://other.invalid' }, { quotaUrl: 'https://other.invalid/usages' }, { kimiConfigPath: false }]) {
    const a = f.app({ port: 18999, ...cfg });
    assert.equal((await a.quota.refresh()).available, false);
    assert.equal(a.engine.getReplayAuth(), null);
  }
  assert.equal(f.calls.length, 0);
});
