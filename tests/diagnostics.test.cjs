'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { createApp } = require('../src/server');
const { createDiagnostics, safeLogEvent } = require('../src/diagnostics');

const secret = 'CANARY_敏感_8de713';
const headers = { 'x-kimi-diagnostics': 'export' };
function request(port, method, target, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: target, headers }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', c => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, data: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function fixture(t, persistent = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diagnostics-'));
  let calls = 0;
  let now = 1789000000000;
  const upstream = http.createServer((req, res) => {
    calls++;
    req.resume();
    res.setHeader('content-type', 'application/json');
    if (req.url.includes('fail')) {
      res.writeHead(503);
      res.end(JSON.stringify({ error: { message: secret } }));
    } else {
      res.end(JSON.stringify({ model: secret, choices: [{ message: { content: secret } }],
        usage: { prompt_tokens: 10000, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 9000 }, text: secret } }));
    }
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const app = createApp({
    dataDir: persistent ? path.join(dir, secret) : null,
    port: 0, sessionsDir: false, kimiConfigPath: path.join(dir, secret + '.toml'),
    upstream: 'http://127.0.0.1:' + upstream.address().port + '/CANARY',
    intervalMinutes: 20, cacheDiscountRatio: 200, breakEvenFraction: 0.5, minPrefixTokens: 8000,
    quotaCutoffPercent: 90, quotaHardStopPercent: 99, quotaPollSeconds: 60,
  }, { now: () => now });
  app.quota.refresh = async () => app.quota.snapshot();
  const { port } = await app.listen();
  t.after(async () => {
    await app.shutdown();
    await new Promise(resolve => upstream.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { port, app, calls: () => calls, advance(ms = 5000) { now += ms; } };
}

test('failed state writes and their recovery remain diagnosable without revealing error text', async t => {
  const { port, app } = await fixture(t, true);
  const post = target => request(port, 'POST', '/api/' + target, headers);
  const original = fs.renameSync;
  const blocker = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to !== app.store.file) return original(from, to);
    throw Object.assign(new Error(secret), { code: 'EPERM', path: to });
  });
  assert.equal((await post('abort')).status, 503);
  const failed = await post('diagnostics');
  assert.equal(failed.data.health.state.writeFailed, true);
  assert.equal(failed.data.health.state.errorCategory, 'access_denied');
  assert.doesNotMatch(failed.text, /CANARY|EPERM/);
  blocker.mock.restore();
  assert.equal(app.store.flush(), true);
  const restored = await post('diagnostics');
  assert.equal(restored.data.health.state.writeFailed, false);
  assert.equal(restored.data.health.state.errorCategory, null);
  assert.doesNotMatch(restored.text, /CANARY|EPERM/);
  const events = restored.data.timeline.filter(e => e.type.startsWith('state_write_'));
  assert.deepEqual(events.map(e => [e.type, e.stage, e.errorCategory]), [
    ['state_write_failed', 'rename', 'access_denied'], ['state_write_recovered', null, null],
  ]);
  assert.ok(restored.data.timeline.some(e => e.type === 'abort' && e.reason === 'state_write_failed'));
  app.quota.state.extraQuota = { active: true };
  app.quota.onWindows({ windows: [] }, { source: 'api' });
  app.quota.state.extraQuota = null;
  const later = await post('diagnostics');
  assert.equal(later.data.health.quota.hardStopKind, null);
  assert.equal(later.data.timeline.find(e => e.type === 'quota_poll').hardStopKind, 'extra');
});

test('manual stop and recovery only admit heartbeats after a successful state write', async t => {
  const { port, app, advance, calls } = await fixture(t, true);
  const post = target => request(port, 'POST', '/api/' + target, headers);
  await request(port, 'POST', '/chat/completions', { authorization: 'Bearer CANARY_AUTH' },
    JSON.stringify({ model: 'kimi-test', messages: [{ role: 'user', content: secret }] }));
  const [s] = app.engine.sessions.values();
  const disk = () => JSON.parse(fs.readFileSync(app.store.file, 'utf8'));
  const control = 'sessions/' + s.id + '/';
  assert.equal((await post(control + 'stop')).status, 200);
  assert.equal(disk().sessions[0].status, 'stopped');
  advance(19 * 60000);
  const original = fs.renameSync;
  const blocker = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to !== app.store.file) return original(from, to);
    throw Object.assign(new Error(secret), { code: 'EBUSY' });
  });
  const failed = await post(control + 'resume');
  assert.equal(failed.status, 503);
  assert.equal(s.status, 'stopped');
  await app.engine.tick();
  assert.equal(calls(), 1);
  blocker.mock.restore();
  assert.equal(app.store.flush(), true);
  assert.equal(disk().sessions[0].status, 'stopped');
  assert.equal((await post(control + 'resume')).status, 200);
  assert.equal(disk().sessions[0].status, 'warming');
  advance(2 * 60000);
  await app.engine.tick();
  assert.equal(calls(), 2);
  assert.equal((await post('abort')).status, 200);
  const locked = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to !== app.store.file) return original(from, to);
    throw Object.assign(new Error(secret), { code: 'EBUSY' });
  });
  const undo = await post('undo');
  assert.equal(undo.status, 503);
  assert.equal(undo.data.paused, true);
  advance(20 * 60000);
  await app.engine.tick();
  assert.equal(calls(), 2);
  locked.mock.restore();
  assert.equal(app.store.flush(), true);
  assert.equal(disk().paused, true);
  assert.equal((await post('undo')).status, 200);
  assert.equal(disk().paused, false);
  await app.engine.tick();
  assert.equal(calls(), 3);
  const report = await post('diagnostics');
  assert.doesNotMatch(report.text, /CANARY|EBUSY/);
  assert.ok(report.data.timeline.some(e => e.type === 'state_write_failed' && e.errorCategory === 'busy'));
  assert.equal(report.data.timeline.filter(e => e.type === 'resumed').length, 1);
  assert.equal(report.data.timeline.filter(e => e.type === 'enabled').length, 1);
});

test('private APIs require a local host and same origin, public summaries remain minimal', async t => {
  const { port, app, calls } = await fixture(t);
  const origin = 'http://127.0.0.1:' + port;
  for (const extra of [
    { origin: 'https://example.invalid' }, { origin: 'null' }, { origin: origin + '.invalid' },
    { host: 'example.invalid:' + port }, { host: 'localhost:1' }, { 'sec-fetch-site': 'same-site' },
    { 'sec-fetch-site': 'cross-site' },
  ]) {
    for (const [method, target] of [
      ['POST', '/api/diagnostics'], ['OPTIONS', '/api/diagnostics'], ['GET', '/api/status'],
      ['POST', '/api/abort'], ['POST', '/api/setup/apply'], ['GET', '/api/forecast'],
      ['OPTIONS', '/api/sessions/0123456789abcdef'], ['DELETE', '/api/sessions/0123456789abcdef'],
    ]) {
      const r = await request(port, method, target, { ...headers, ...extra });
      assert.equal(r.status, 403);
      assert.equal(r.headers['access-control-allow-origin'], undefined);
      assert.deepEqual(r.data, { ok: false });
    }
  }
  assert.equal(app.engine.paused, false);
  assert.equal((await request(port, 'GET', '/api/diagnostics', headers)).status, 403);
  assert.equal((await request(port, 'POST', '/api/diagnostics')).status, 403);
  const exported = await request(port, 'POST', '/api/diagnostics', { ...headers, origin, 'sec-fetch-site': 'same-origin' });
  assert.equal(exported.status, 200);
  assert.equal(exported.headers['access-control-allow-origin'], undefined);
  assert.equal(exported.headers['cache-control'], 'no-store');
  assert.match(exported.headers['content-disposition'], /^attachment/);
  assert.ok((await request(port, 'GET', '/api/status')).data.ok);
  const cross = { origin: 'null', 'sec-fetch-site': 'cross-site' };
  const summary = await request(port, 'GET', '/api/cache-rate', cross);
  assert.equal(summary.headers['access-control-allow-origin'], '*');
  assert.deepEqual(Object.keys(summary.data), ['mainCacheHitRate']);
  const quota = await request(port, 'GET', '/api/quota', cross);
  assert.equal(quota.headers['access-control-allow-origin'], '*');
  assert.equal(quota.data.sessions, undefined);
  assert.equal(calls(), 0);
});

test('real proxy, replay and pause traces correlate only within one export and never reuse raw content', async t => {
  const { app, port, calls, advance } = await fixture(t);
  const body = JSON.stringify({ model: 'kimi-' + secret, messages: [
    { role: 'system', content: secret }, { role: 'user', content: secret },
  ], tools: [{ function: { name: secret } }], metadata: { private: { message: secret } } });
  const auth = { authorization: 'Bearer CANARY_CREDENTIAL', 'x-extra': 'CANARY_HEADER' };
  await request(port, 'POST', '/chat/completions?private=CANARY_QUERY', auth, body);
  const s = [...app.engine.sessions.values()][0];
  assert.ok(s);
  advance();
  await request(port, 'POST', '/api/sessions/' + s.id + '/ping');
  await request(port, 'POST', '/fail/chat/completions', auth, body);
  await request(port, 'POST', '/api/abort');
  app.engine.emit('stopped', s, secret);
  app.quota.state.error = secret;
  app.quota.state.windows = [{ id: secret, usedPercent: 45 }, { id: 'month_code', label: secret, usedPercent: 77 }];
  const before = calls();
  const first = await request(port, 'POST', '/api/diagnostics', headers);
  const second = await request(port, 'POST', '/api/diagnostics', headers);
  assert.equal(calls(), before);
  assert.equal(first.status, 200);
  assert.doesNotMatch(first.text, /CANARY|Bearer|https?:|178900000|[a-z]:\\\\|\/chat\/|\.toml|metadataDir|rawBody|prompt_tokens|authorization/i);
  assert.ok(!first.text.includes(s.id));
  const { timeline, sessions, runtime, health } = first.data;
  assert.ok(runtime.version);
  assert.match(runtime.buildId, /^[a-f0-9]{16}$/);
  assert.equal(health.paused, true);
  assert.equal(health.quota.failed, true);
  assert.equal(health.quota.windows[2].usedPercent, 77);
  assert.notEqual(sessions[0].session, second.data.sessions[0].session);
  const chat = timeline.find(e => e.type === 'chat');
  assert.equal(chat.session, sessions[0].session);
  assert.equal(chat.tokens.hitRate, 0.9);
  assert.equal(chat.agoSec, 5);
  assert.ok(timeline.some(e => e.type === 'replay' && e.session === chat.session && e.httpStatus === 200));
  assert.ok(timeline.some(e => e.httpStatus === 503 && e.reason === 'upstream_error'));
  assert.ok(timeline.some(e => e.type === 'abort'));
});

test('diagnostic projections reject nested fields, limit size, and fail closed on report errors', async t => {
  const diag = createDiagnostics();
  const dirty = { code: secret, body: secret, user: secret, stack: secret };
  for (let i = 0; i < 260; i++) diag.record('chat', { ...dirty, reason: secret, protocol: dirty, id: secret,
    status: '200', model: secret, usage: { promptTokens: dirty, cacheRead: secret, cacheCreation: 1e20 } });
  diag.record(secret, dirty);
  const engine = { sessions: new Map(), skipStateOf: () => ({ reason: secret }) };
  for (let i = 0; i < 105; i++) engine.sessions.set(i, { id: secret, model: secret, stopReason: secret, kind: secret,
    title: secret, rawBody: dirty, lastCacheRead: dirty, lastHitRate: secret, headers: dirty, status: secret, history: [dirty] });
  const data = diag.report({ engine, quota: { snapshot: () => ({ source: secret, error: dirty, hardStopKind: secret, windows: [dirty] }) },
    config: { upstream: secret, minPrefixTokens: dirty }, store: { lastError: dirty }, fit: { file: secret, lastError: dirty } });
  assert.doesNotMatch(JSON.stringify(data), /CANARY/);
  assert.equal(data.health.state.errorCategory, 'unknown');
  assert.equal(data.health.quota.hardStopKind, null);
  assert.equal(data.timeline.length, 256);
  assert.equal(data.coverage.eventsDropped, 4);
  assert.equal(data.coverage.sessionsOmitted, 5);
  assert.equal(safeLogEvent(['月之暖面 Keep Mi Warm 已启动']), 'started');
  assert.equal(safeLogEvent([dirty]), 'runtime_error');
  assert.equal(safeLogEvent([new Error(secret)]), 'runtime_error');
  assert.equal(safeLogEvent(['保温状态保存失败', dirty]), 'state_write_failed');
  const { app, port } = await fixture(t);
  app.quota.snapshot = () => { throw new Error(secret); };
  const failed = await request(port, 'POST', '/api/diagnostics', headers);
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.data, { ok: false, error: 'diagnostics_unavailable' });
});
