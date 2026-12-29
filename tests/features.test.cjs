'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('../src/server');
const { MainCacheHitRate } = require('../src/main-cache');
const setup = require('../src/setup');

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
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

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'keepwarm-feat-')); }

test('main-agent cache hit rate uses proxy history and ignores subagents', () => {
  const engine = {
    sessions: new Map([
      ['main', { id: 'main', kind: 'main', parentId: null, history: [
        { kind: 'real', cachedTokens: 90, uncachedInputTokens: 10 },
        { kind: 'heartbeat', cachedTokens: 0, uncachedInputTokens: 100 },
      ] }],
      ['sub', { id: 'sub', kind: 'subagent', parentId: 'main', history: [
        { kind: 'real', cachedTokens: 0, uncachedInputTokens: 1000 },
      ] }],
    ]),
  };
  const calc = new MainCacheHitRate({ engine, getConfig: () => ({ sessionsDir: false }) });
  const r = calc.compute();
  assert.equal(r.mainCacheHitSource, 'proxy');
  assert.equal(r.mainCacheHitRate, 90);
});

test('wire.jsonl fallback reads main agent logs and skips subagent agents directories', () => {
  const dir = tmp();
  const session = path.join(dir, 'wd_demo_1', 'session_a');
  fs.mkdirSync(path.join(session, 'agents', 'main'), { recursive: true });
  fs.mkdirSync(path.join(session, 'agents', 'agent-2'), { recursive: true });
  fs.writeFileSync(path.join(session, 'agents', 'main', 'wire.jsonl'), [
    JSON.stringify({ type: 'usage.record', agentId: 'main', usageScope: 'turn', usage: { inputOther: 20, inputCacheRead: 80 } }),
    JSON.stringify({ type: 'usage.record', agentId: 'main', usageScope: 'session', usage: { inputOther: 0, inputCacheRead: 9999 } }),
  ].join('\n'));
  fs.writeFileSync(path.join(session, 'agents', 'agent-2', 'wire.jsonl'),
    JSON.stringify({ type: 'usage.record', agentId: 'agent-2', usageScope: 'turn', usage: { inputOther: 1000, inputCacheRead: 0 } }) + '\n');
  const calc = new MainCacheHitRate({ engine: { sessions: new Map() }, getConfig: () => ({ sessionsDir: dir }) });
  const r = calc.compute();
  assert.equal(r.mainCacheHitSource, 'sessions_log');
  assert.equal(r.mainCacheHitRate, 80);
});

test('default quota cutoff is 90 percent', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
  assert.equal(cfg.quotaCutoffPercent, 90);
  const index = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8');
  assert.match(index, /quotaCutoffPercent:\s*90/);
});

async function startQuotaMock() {
  const state = { usageHits: 0, quotaPercent: 86, extraUsages: null };
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      if (req.url.includes('/usages')) {
        state.usageHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ usages: { limit_5h: { used_ratio: state.quotaPercent / 100 }, ...(state.extraUsages || {}) } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ usage: { prompt_tokens: 20000, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 19000 } } }));
    });
  });
  const port = await listen(server);
  return { state, port, close: () => new Promise(r => server.close(r)) };
}

test('finished chat requests refresh quota at most once per 5 seconds', async () => {
  const mock = await startQuotaMock();
  const app = createApp({
    port: 0,
    upstream: 'http://127.0.0.1:' + mock.port + '/coding/v1',
    intervalMinutes: 20,
    minPrefixTokens: 1,
    quotaCutoffPercent: 90,
    quotaHardStopPercent: 99,
    quotaPollSeconds: 3600,
    sessionsDir: false,
  });
  const addr = await app.listen();
  try {
    const body = JSON.stringify({ model: 'k3', messages: [{ role: 'user', content: 'hello cache' }], max_tokens: 8 });
    const headers = { 'content-type': 'application/json', authorization: 'Bearer sk-test' };
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers, body });
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers, body });
    await new Promise(r => setTimeout(r, 300));
    const afterBurst = mock.state.usageHits;
    assert.ok(afterBurst <= 2, 'burst of requests does not fan out quota checks, hits=' + afterBurst);
    await new Promise(r => setTimeout(r, 5200));
    assert.ok(mock.state.usageHits <= afterBurst + 1);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('high-water quota is refreshed before the gate when the reading is stale', async () => {
  const mock = await startQuotaMock();
  mock.state.quotaPercent = 86;
  const app = createApp({
    port: 0,
    upstream: 'http://127.0.0.1:' + mock.port + '/coding/v1',
    intervalMinutes: 20,
    minPrefixTokens: 1,
    quotaCutoffPercent: 90,
    quotaHardStopPercent: 99,
    quotaPollSeconds: 3600,
    sessionsDir: false,
  });
  const addr = await app.listen();
  try {
    app.quota.state.usedPercent = 86;
    app.quota.state.checkedAt = Date.now() - 20000;
    app.quota.state.source = 'api';
    mock.state.quotaPercent = 91;
    const before = mock.state.usageHits;
    const body = JSON.stringify({ model: 'k3', messages: [{ role: 'user', content: 'near cutoff' }], max_tokens: 8 });
    const res = await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-test' },
      body,
    });
    assert.ok(mock.state.usageHits > before, 'stale high-water reading triggers a refresh');
    assert.equal(res.status, 429);
  } finally {
    await app.close();
    await mock.close();
  }
});

function fixture() {
  const dir = tmp();
  const file = path.join(dir, 'config.toml');
  fs.writeFileSync(file, [
    'default_model = "kimi-code/k3"',
    '',
    '[providers."managed:kimi-code"]',
    'base_url = "https://api.kimi.com/coding/v1"',
    'type = "kimi"',
    'api_key = ""',
    '',
    '[providers."managed:kimi-code".oauth]',
    'storage = "file"',
    'key = "oauth/kimi-code"',
    '',
    '[models."kimi-code/k3"]',
    'provider = "managed:kimi-code"',
    'model = "k3"',
    'max_context_size = 262144',
    'capabilities = [ "thinking", "tool_use" ]',
    'display_name = "K3"',
    '',
    '[models."kimi-code/k3".overrides]',
    'max_context_size = 262144',
    '',
  ].join('\n'));
  return file;
}

test('setup apply backs up, syncs models, switches default, hides official models, and restore returns the backup', async () => {
  const file = fixture();
  const before = setup.status({ configPath: file, port: 18999 });
  assert.equal(before.configured, false);
  assert.equal(before.hasApiKey, false);
  const applied = await setup.apply({
    configPath: file,
    port: 18999,
    apiKey: 'sk-fixture',
    modelsUrl: 'http://127.0.0.1:9/models',
    switchDefaultModel: true,
    hideOfficialModels: true,
  });
  assert.equal(applied.ok, true);
  assert.ok(fs.existsSync(applied.backupPath));
  assert.match(path.basename(applied.backupPath), /^config\.toml\.keepwarm-\d{8}-\d{6}\.bak$/);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /\[providers\."managed:kimi-code"\]/);
  assert.match(text, /\[providers\."managed:kimi-code"\.oauth\]/);
  assert.match(text, /\[models\."Kimi For Coding\/k3"\]/);
  assert.match(text, /dynamically_loaded_tools/);
  assert.match(text, /default_model = "Kimi For Coding\/k3"/);
  assert.equal(text.includes('[models."kimi-code/k3"]'), false);
  assert.equal(applied.hiddenOfficialModelsCount, 1);
  const restored = setup.restore({ configPath: file });
  assert.equal(restored.ok, true);
  const back = fs.readFileSync(file, 'utf8');
  assert.match(back, /default_model = "kimi-code\/k3"/);
  assert.match(back, /\[models\."kimi-code\/k3"\]/);
});

test('GET /api/forecast returns an ETA payload and /api/status carries its summary', async () => {
  const mock = await startQuotaMock();
  mock.state.quotaPercent = 45;
  const app = createApp({
    port: 0,
    upstream: 'http://127.0.0.1:' + mock.port + '/coding/v1',
    intervalMinutes: 20,
    minPrefixTokens: 1,
    quotaCutoffPercent: 90,
    quotaHardStopPercent: 99,
    quotaPollSeconds: 3600,
    sessionsDir: false,
  });
  const addr = await app.listen();
  try {
    // The monitor needs an Authorization header captured from a real proxied
    // request before it will poll /usages at all.
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-test' },
      body: JSON.stringify({ model: 'k3', messages: [{ role: 'user', content: 'forecast probe' }], max_tokens: 8 }),
    });
    await app.quota.refresh();
    const forecast = JSON.parse((await request(addr.port, 'GET', '/api/forecast')).text);
    assert.equal(forecast.usedPercent, mock.state.quotaPercent);
    assert.equal(forecast.ok, true);
    for (const key of ['status', 'etaToCutoffMinutes', 'etaToFullMinutes', 'survivesUntilReset',
      'estimatedTurnsLeft', 'coldCacheEtaMinutes', 'activeConcurrency', 'dutyCyclePercent', 'fitSamples', 'monthly', 'warnings']) {
      assert.ok(key in forecast, 'forecast missing ' + key);
    }
    assert.equal(forecast.usedPercent, 45);
    const status = JSON.parse((await request(addr.port, 'GET', '/api/status')).text);
    assert.equal(status.ok, true);
    assert.equal(status.forecast.ok, true);
    assert.equal(status.forecast.cutoffPercent, 90);
    assert.equal(status.quota.usedPercent, 45);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('/api/status carries the monthly windows for the tray split bar', async () => {
  const mock = await startQuotaMock();
  mock.state.quotaPercent = 45;
  mock.state.extraUsages = {
    limit_month_total: { used_ratio: 0.6155, reset_time: '2027-01-22T00:00:00Z' },
    limit_month_code: { used_ratio: 0.42, reset_time: '2027-01-22T00:00:00Z' },
  };
  const app = createApp({
    port: 0,
    upstream: 'http://127.0.0.1:' + mock.port + '/coding/v1',
    intervalMinutes: 20,
    minPrefixTokens: 1,
    quotaCutoffPercent: 90,
    quotaHardStopPercent: 99,
    quotaPollSeconds: 3600,
    sessionsDir: false,
  });
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-test' },
      body: JSON.stringify({ model: 'k3', messages: [{ role: 'user', content: 'month probe' }], max_tokens: 8 }),
    });
    await app.quota.refresh();
    const status = JSON.parse((await request(addr.port, 'GET', '/api/status')).text);
    assert.equal(status.monthTotalPercent, 61.55);
    assert.equal(status.monthCodePercent, 42);
    assert.equal(status.monthResetAt, Date.parse('2027-01-22T00:00:00Z'));

    const forecast = JSON.parse((await request(addr.port, 'GET', '/api/forecast')).text);
    assert.deepEqual(forecast.windows.map(w => w.id).sort(), ['5h', 'month_code', 'month_total']);
  } finally {
    await app.close();
    await mock.close();
  }
});
