'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('../src/server');

test('setup refuses stale revisions and changes during model sync, preserving originals and backups', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-conflict-'));
  const file = path.join(dir, 'config.toml');
  const secret = 'synthetic-canary-only';
  const initial = '[providers."managed:kimi-code"]\napi_key = "' + secret + '"\n';
  const edited = initial + '# external edit\n';
  fs.writeFileSync(file, initial);
  let calls = 0;
  const mock = http.createServer((req, res) => {
    if (req.url === '/models') {
      calls++;
      fs.appendFileSync(file, '# during sync\n');
    }
    res.end('[]');
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  const upstream = 'http://127.0.0.1:' + mock.address().port;
  const app = createApp({port:0, upstream, modelsUrl:upstream + '/models', quotaUrl:upstream + '/usage',
    dataDir:null, sessionsDir:false, kimiConfigPath:file, quotaPollSeconds:60, intervalMinutes:20 });
  app.quota.refresh = async () => app.quota.snapshot();
  const base = 'http://127.0.0.1:' + (await app.listen()).port;
  t.after(async () => {
    await app.shutdown();
    await new Promise(resolve => mock.close(resolve));
    fs.rmSync(dir, {recursive:true,force:true});
  });
  async function request(route, body, expected = 200) {
    const response = await fetch(base + '/api/' + route, body ? { method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify(body) } : {});
    const text = await response.text();
    assert.equal(text.includes(secret), false);
    assert.equal(response.status, expected);
    return JSON.parse(text);
  }
  const before = await request('setup/status');
  assert.equal(typeof before.revision, 'string');
  assert.equal((await request('status')).setup.revision, before.revision);
  fs.writeFileSync(file, edited);
  const changed = await request('setup/status');
  assert.notEqual(changed.revision, before.revision);
  assert.deepEqual({...changed, revision:null},{...before, revision:null});
  const conflict = await request('setup/apply', {expectedRevision:before.revision}, 409);
  assert.equal(conflict.code, 'setup_conflict');
  assert.equal(JSON.stringify(conflict).includes(before.revision), false);
  assert.equal(calls,0);
  assert.equal(fs.readFileSync(file,'utf8'),edited);
  await request('setup/apply', {expectedRevision:changed.revision}, 409);
  assert.equal(calls,1);
  assert.equal(fs.readFileSync(file,'utf8'),edited+'# during sync\n');
  await request('setup/apply', {syncModels:true}, 409);
  assert.equal(calls,2);
  assert.deepEqual(fs.readdirSync(dir), ['config.toml']);
  const current = await request('setup/status');
  const original = fs.readFileSync(file);
  const ok = await request('setup/apply',{expectedRevision:current.revision,syncModels:false});
  assert.equal(ok.ok,true);
  const legacy = await request('setup/apply',{syncModels:false});
  assert.notEqual(legacy.backupPath,ok.backupPath);
  assert.deepEqual(fs.readFileSync(ok.backupPath),original);
});
