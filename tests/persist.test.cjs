'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('../src/server');
const { StateStore, readApiKeyFromConfig } = require('../src/persist');

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function startMock() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, raw: Buffer.concat(chunks).toString('utf8') });
      if (req.url.startsWith('/coding/v1/usages')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ usages: { limit_5h: { used_ratio: 0.1 } } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ usage: { prompt_tokens: 50000, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 49000 } } }));
    });
  });
  const port = await listen(server);
  return { server, port, seen, close: () => new Promise(r => server.close(r)) };
}

function baseConfig(mockPort, dataDir, extra = {}) {
  return {
    port: 0,
    upstream: 'http://127.0.0.1:' + mockPort + '/coding/v1',
    intervalMinutes: 20,
    minPrefixTokens: 8000,
    cacheDiscountRatio: 200,
    breakEvenFraction: 0.5,
    quotaCutoffPercent: 95,
    quotaHardStopPercent: 99,
    quotaPollSeconds: 3600,
    consecutiveMissLimit: 2,
    warmSubagentsByDefault: false,
    sessionsDir: false,
    dataDir,
    persistLimits: { debounceMs: 300 },
    ...extra,
  };
}

function request(port, method, pathname, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const AUTH = 'Bearer sk-persist-secret-value';

function chatBody(user) {
  return JSON.stringify({
    model: 'kimi-for-coding',
    messages: [
      { role: 'system', content: 'You are Kimi Code.' },
      { role: 'user', content: user },
    ],
    max_tokens: 32000,
    stream: false,
  });
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'keepwarm-persist-'));
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

test('state file omits credentials and status polls do not rewrite it', async () => {
  const mock = await startMock();
  const dir = tmpDir();
  const app = createApp(baseConfig(mock.port, dir));
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: { 'content-type': 'application/json', authorization: AUTH, 'x-api-key': 'sk-header-secret' },
      body: chatBody('持久化会话'),
    });
    await sleep(450);
    const file = path.join(dir, 'state.json');
    assert.ok(fs.existsSync(file), 'state written after a real request');
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.includes('sk-persist-secret-value'), false);
    assert.equal(text.includes('sk-header-secret'), false);
    assert.equal(/authorization/i.test(text), false);
    const before = fs.statSync(file).mtimeMs;
    const writes = app.store.writes;
    for (let i = 0; i < 5; i++) await request(addr.port, 'GET', '/api/status');
    await sleep(450);
    assert.equal(app.store.writes, writes);
    assert.equal(fs.statSync(file).mtimeMs, before);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('writes are coalesced to the debounce window', async () => {
  const mock = await startMock();
  const dir = tmpDir();
  const app = createApp(baseConfig(mock.port, dir, { persistLimits: { debounceMs: 400 } }));
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: { 'content-type': 'application/json', authorization: AUTH },
      body: chatBody('第一次'),
    });
    await sleep(500);
    const writesAfterFirst = app.store.writes;
    assert.ok(writesAfterFirst >= 1);
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: { 'content-type': 'application/json', authorization: AUTH },
      body: chatBody('第二次'),
    });
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: { 'content-type': 'application/json', authorization: AUTH },
      body: chatBody('第三次'),
    });
    assert.equal(app.store.writes, writesAfterFirst, 'no immediate extra write inside the debounce window');
    await sleep(550);
    assert.equal(app.store.writes, writesAfterFirst + 1, 'pending changes flush once');
  } finally {
    await app.close();
    await mock.close();
  }
});

test('restart restores sessions, history and matching replay auth from config.toml', async () => {
  const mock = await startMock();
  const dir = tmpDir();
  const cfgFile = path.join(dir, 'config.toml');
  fs.writeFileSync(cfgFile, [
    '[providers."managed:kimi-code"]',
    'base_url = "https://api.kimi.com/coding/v1"',
    'api_key = ""',
    '',
    '[providers."Kimi For Coding"]',
    'base_url = "http://127.0.0.1:18999/coding/v1"',
    'api_key = "sk-from-config-toml"',
    '',
  ].join('\n'));
  assert.equal(readApiKeyFromConfig(cfgFile, 18999), 'sk-from-config-toml');

  const app = createApp(baseConfig(mock.port, dir));
  const addr = await app.listen();
  await request(addr.port, 'POST', '/coding/v1/chat/completions', {
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-from-config-toml' },
    body: chatBody('重启恢复'),
  });
  const id = [...app.engine.sessions.keys()][0];
  const ping = await app.engine.pingById(id);
  assert.equal(ping.ok, true);
  const historyLen = app.engine.sessions.get(id).history.length;
  assert.ok(historyLen >= 1);
  await app.close();

  const saved = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
  assert.equal(saved.includes('sk-from-config-toml'), false);

  const app2 = createApp(baseConfig(mock.port, dir, { kimiConfigPath: cfgFile, port: 18999 }));
  try {
    const restored = app2.engine.sessions.get(id);
    assert.ok(restored, 'session restored');
    assert.equal(restored.history.length, historyLen);
    assert.ok(restored.rawBody && restored.rawBody.length > 0);
    assert.equal(restored.headers.authorization, 'Bearer sk-from-config-toml');
    const again = await app2.engine.pingById(id);
    assert.equal(again.ok, true);
    const replay = mock.seen.filter(x => x.url === '/coding/v1/chat/completions').at(-1);
    assert.equal(replay.headers.authorization, 'Bearer sk-from-config-toml');
  } finally {
    await app2.close();
    await mock.close();
  }
});

test('persistence caps sessions, prunes stale ones, and drops oversized replay bodies', () => {
  const dir = tmpDir();
  const now = Date.now();
  const sessions = new Map();
  for (let i = 0; i < 20; i++) {
    sessions.set('s' + i, {
      id: 's' + i,
      title: 's' + i,
      status: 'warming',
      createdAt: now - i * 1000,
      lastRealAt: now - i * 1000,
      lastHeartbeatAt: now - i * 1000,
      history: Array.from({ length: 70 }, (_, n) => ({ ts: n })),
      rawBody: Buffer.from('{"model":"kimi","n":' + i + '}'),
      headers: { authorization: AUTH, 'content-type': 'application/json' },
    });
  }
  sessions.set('old', {
    id: 'old', title: 'old', status: 'warming', createdAt: now - 7 * 3600000,
    lastRealAt: now - 7 * 3600000, lastHeartbeatAt: null, history: [],
    rawBody: Buffer.from('{}'), headers: { authorization: AUTH },
  });
  sessions.set('stopped', {
    id: 'stopped', title: 'stopped', status: 'stopped', createdAt: now - 3 * 3600000,
    lastRealAt: now - 3 * 3600000, lastHeartbeatAt: now - 3 * 3600000, history: [],
    rawBody: null, headers: null,
  });
  sessions.set('big', {
    id: 'big', title: 'big', status: 'warming', createdAt: now + 10,
    lastRealAt: now + 10, lastHeartbeatAt: now + 10, history: [],
    rawBody: Buffer.alloc(2 * 1024 * 1024 + 10, 97), headers: { authorization: AUTH },
  });

  const engine = { sessions, paused: false, totals: { heartbeats: 0, heartbeatCost: 0, savedEstimate: 0 } };
  const store = new StateStore({ dir, engine, getConfig: () => ({}), limits: { debounceMs: 30000 } });
  const doc = JSON.parse(store.snapshot());
  assert.ok(doc.sessions.length <= 16);
  assert.equal(doc.sessions.some(s => s.id === 'old'), false);
  assert.equal(doc.sessions.some(s => s.id === 'stopped'), false);
  const big = doc.sessions.find(s => s.id === 'big');
  assert.ok(big, 'oversized session metadata is kept');
  assert.equal(big.replayBody, null);
  assert.equal(big.title, 'big');
  for (const s of doc.sessions) {
    assert.ok((s.history || []).length <= 60);
    assert.equal(JSON.stringify(s.headers || {}).includes('sk-persist-secret-value'), false);
  }
  assert.ok(Buffer.byteLength(JSON.stringify(doc)) <= 16 * 1024 * 1024);
});

test('console html is read from disk on each request', async () => {
  const mock = await startMock();
  const app = createApp(baseConfig(mock.port, null));
  const addr = await app.listen();
  try {
    const res = await request(addr.port, 'GET', '/');
    assert.equal(res.status, 200);
    assert.match(res.text, /Kimi Code/);
    const disk = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui.html'), 'utf8');
    assert.equal(res.text, disk);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('global stop persists immediately with no sessions and covers later requests across restarts', async () => {
  const mock = await startMock();
  const dir = tmpDir();
  const cfg = baseConfig(mock.port, dir, { kimiConfigPath: path.join(dir, 'config.toml') });
  fs.writeFileSync(cfg.kimiConfigPath, '');
  let now = 1700000000000;
  let app = createApp(cfg, { now: () => now });
  const disk = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  try {
    let { port } = await app.listen();
    const toggle = async endpoint => JSON.parse((await request(port, 'POST', '/api/' + endpoint, { body: '{}' })).text);
    const chat = user => request(port, 'POST', '/coding/v1/chat/completions', {
      headers: { authorization: AUTH }, body: chatBody(user),
    });
    const stopped = await toggle('abort');
    assert.equal(stopped.paused, true);
    assert.match(stopped.recentEvents[0].message, /直到手动恢复/);
    assert.equal(disk().paused, true);
    assert.equal((await request(port, 'POST', '/api/pause', { body: '{}' })).status, 400);
    for (const user of ['first', 'first', 'second']) assert.equal((await chat(user)).status, 200);
    await app.close();
    app = createApp(cfg, { now: () => now });
    ({ port } = await app.listen());
    assert.equal(app.engine.paused, true);
    assert.equal((await chat('third')).status, 200);
    now += 21 * 60000;
    await app.engine.tick();
    const status = JSON.parse((await request(port, 'GET', '/api/status')).text);
    assert.equal(status.activeWarmingCount, 0);
    assert.equal(status.sessions.length, 3);
    assert.ok(status.sessions.every(s => s.state === 'paused' && s.nextHeartbeatAt == null && s.stopEtaAt == null));
    const id = status.sessions[0].id;
    for (const action of ['ping', 'resume', 'toggle', 'extend', 'promote']) {
      const r = await request(port, 'POST', '/api/sessions/' + id + '/' + action, { body: '{}' });
      assert.equal(r.status, 409);
      assert.equal(JSON.parse(r.text).ok, false);
    }
    const count = () => mock.seen.filter(r => r.url.endsWith('/chat/completions')).length;
    assert.equal(count(), 4);
    await toggle('undo');
    assert.equal(disk().paused, false);
    await app.engine.tick();
    assert.equal(count(), 7);
    await toggle('undo');
    await app.engine.tick();
    assert.equal(count(), 7);
  } finally { await app.close(); await mock.close(); }
});

test('a failed global state write reports a retryable failure without restarting warming', async () => {
  const mock = await startMock();
  const dir = tmpDir();
  const dataDir = path.join(dir, 'blocked');
  fs.writeFileSync(dataDir, 'occupied');
  const app = createApp(baseConfig(mock.port, dataDir));
  try {
    const { port } = await app.listen();
    const first = await request(port, 'POST', '/api/abort', { body: '{}' });
    assert.equal(first.status, 503);
    const body = JSON.parse(first.text);
    assert.equal(body.paused, true);
    assert.equal(body.ok, false);
    assert.ok(body.persistence.state.error);
    assert.equal(app.store.dirty, true);
    fs.unlinkSync(dataDir);
    const retry = await request(port, 'POST', '/api/abort', { body: '{}' });
    assert.equal(retry.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).paused, true);
  } finally { await app.close(); await mock.close(); }
});

test('unknown or different replay owner, upstream or body cannot inherit a credential', async () => {
  const mock = await startMock();
  const dir = tmpDir();
  const cfg = baseConfig(mock.port, dir, { kimiConfigPath: path.join(dir, 'config.toml') });
  const app = createApp(cfg);
  const { port } = await app.listen();
  const url = '/coding/v1/chat/completions';
  const calls = () => mock.seen.filter(req => req.url === url);
  try {
    await request(port, 'POST', url, { headers: { authorization: AUTH }, body: chatBody('account A') });
    const [id] = app.engine.sessions.keys();
    const initial = app.store.snapshot();
    await request(port, 'GET', '/models', { headers: { authorization: 'Bearer fixture-B' } });
    assert.equal((await app.engine.pingById(id)).ok, false);
    await app.close();
    for (const mode of ['legacy', 'changed-key', 'changed-upstream', 'changed-body', 'waiting', 'late-mismatch']) {
      const saved = JSON.parse(initial);
      if (mode === 'legacy') delete saved.sessions[0].replayBinding;
      if (mode === 'changed-body') saved.sessions[0].replayBody = Buffer.from(chatBody('replacement')).toString('base64');
      fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(saved));
      const key = mode === 'changed-key' ? 'fixture-B' : AUTH.slice(7);
      fs.writeFileSync(cfg.kimiConfigPath, ['waiting', 'late-mismatch'].includes(mode) ? '' :
        '[providers.local]\nbase_url = "http://localhost:18999"\napi_key = "' + key + '"');
      const next = createApp({ ...cfg, upstream: cfg.upstream + (mode === 'changed-upstream' ? '/other' : '') });
      try {
        const addr = await next.listen();
        assert.equal((await next.engine.pingById(id)).ok, false, mode);
        if (mode === 'late-mismatch' || mode === 'legacy') {
          await request(addr.port, 'GET', '/models', { headers: { authorization: 'Bearer fixture-B' } });
          assert.equal((await next.engine.pingById(id)).ok, false);
        }
        assert.equal(calls().length, 1, mode);
      } finally { await next.close(); }
    }
    assert.equal(mock.seen.filter(req => req.raw).length, 1);
  } finally { await app.close(); await mock.close(); }
});

test('ordinary and heartbeat requests preserve missing Content-Type, encoding, identity and query', async () => {
  const mock = await startMock();
  const app = createApp(baseConfig(mock.port, null));
  try {
    const { port } = await app.listen();
    for (const route of ['/chat/completions', '/messages', '/responses']) {
      const headers = { authorization: AUTH, 'user-agent': 'fixture', 'accept-encoding': 'gzip', 'x-custom': 'test' };
      const url = route + '?a=x%2By&a=z';
      const body = { model: 'kimi-for-coding', prompt_cache_key: route, [route === '/responses' ? 'input' : 'messages']: [
        { role: 'user', content: '示例' }], tools: [{ stream: true, max_tokens: 22 }], stream: true, stream_options: {} };
      const raw = JSON.stringify(body, null, 2);
      await request(port, 'POST', url, { headers, body: raw });
      const id = app.engine.fingerprint(body);
      assert.equal((await app.engine.pingById(id)).ok, true);
      const posts = mock.seen.filter(req => req.url === '/coding/v1' + url);
      assert.equal(posts.length, 2);
      assert.equal(posts[0].raw, raw);
      for (const post of posts) {
        assert.equal(post.headers['content-type'], undefined);
        for (const k in headers) assert.equal(post.headers[k], headers[k]);
        assert.equal(post.headers['content-length'], String(Buffer.byteLength(post.raw)));
      }
      delete body.stream_options;
      body.stream = false;
      body[route === '/responses' ? 'max_output_tokens' : 'max_tokens'] = 1;
      assert.deepEqual(JSON.parse(posts[1].raw), body);
    }
    const raw = chatBody('duplicate').replace('"stream":false', '"stream":false,"stream":true');
    await request(port, 'POST', '/messages', { headers: { authorization: AUTH }, body: raw });
    const id = app.engine.fingerprint(JSON.parse(raw));
    assert.equal((await app.engine.pingById(id)).ok, false);
    assert.equal((await app.engine.pingById(id)).ok, false);
    assert.equal(mock.seen.filter(req => req.url === '/coding/v1/messages').length, 1);
    assert.equal(mock.seen.find(req => req.url === '/coding/v1/messages').raw, raw);
  } finally { await app.close(); await mock.close(); }
});
