'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../src/server');
const { buildReplayBody } = require('../src/json-edit');

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// Mock upstream that records requests and serves OpenAI-style or Anthropic-style answers.
async function startMock(opts = {}) {
  const seen = [];
  const state = { quotaPercent: 10, resetAt: Date.now() + 3600000, cacheRead: null, delayChunkMs: opts.delayChunkMs || 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: req.method, url: req.url, headers: req.headers, raw });
      if (req.url.startsWith('/coding/v1/usages')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ usages: { limit_5h: { used_ratio: state.quotaPercent / 100, reset_time: new Date(state.resetAt).toISOString() } } }));
        return;
      }
      let body = {};
      try { body = JSON.parse(raw); } catch { body = {}; }
      const prompt = opts.promptTokens ?? 100000;
      const cached = state.cacheRead !== null ? state.cacheRead : (opts.cacheRead ?? prompt);
      if (req.url.includes('/messages')) {
        const usage = { input_tokens: prompt - cached, cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: 1 };
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('event: message_start\ndata: ' + JSON.stringify({ type: 'message_start', message: { usage: { ...usage, output_tokens: 0 } } }) + '\n\n');
          res.write('event: message_delta\ndata: ' + JSON.stringify({ type: 'message_delta', usage: { output_tokens: 1 } }) + '\n\n');
          res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'ok' }], usage }));
        }
        return;
      }
      const usage = { prompt_tokens: prompt, completion_tokens: 1, prompt_tokens_details: { cached_tokens: cached } };
      if (state.omitUsage) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
        return;
      }
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '你' } }] }) + '\n\n');
        if (state.delayChunkMs) await new Promise(r => setTimeout(r, state.delayChunkMs));
        res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage }) + '\n\n');
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }], usage }));
      }
    });
  });
  const port = await listen(server);
  return { server, port, seen, state, close: () => new Promise(r => server.close(r)) };
}

async function startProxy(mockPort, overrides = {}) {
  const app = createApp({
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
    ...overrides,
  });
  const addr = await app.listen();
  return { app, port: addr.port, close: () => app.close() };
}

function request(port, method, pathname, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, res => {
      const chunks = [];
      const arrivals = [];
      res.on('data', c => { chunks.push(c); arrivals.push(Date.now()); });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8'), arrivals }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const UA = 'KimiCLI/1.8.0';
const AUTH = 'Bearer sk-test-local-only';

function chatBody(extra = {}) {
  return JSON.stringify({
    model: 'k3.2-flash',
    thinking: { type: 'enabled', effort: 'high' },
    messages: [
      { role: 'system', content: 'You are Kimi Code, an interactive general AI agent.' },
      { role: 'user', content: extra.firstUser || '帮我分析这个仓库的缓存策略' },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '继续' },
    ],
    tools: [{ type: 'function', function: { name: 'Read', parameters: { type: 'object' } } }],
    max_tokens: 32000,
    stream: true,
    ...extra.fields,
  });
}

function clientHeaders(extra = {}) {
  return { 'content-type': 'application/json', 'user-agent': UA, authorization: AUTH, 'x-custom-probe': 'keep-me', ...extra };
}

async function status(port) {
  return JSON.parse((await request(port, 'GET', '/api/status')).text);
}

function flatSessions(s) {
  const out = [];
  for (const x of s.sessions) { out.push(x); for (const c of x.children || []) out.push(c); }
  return out;
}

test('transparent SSE pass-through keeps headers verbatim and streams chunk by chunk', async () => {
  const mock = await startMock({ delayChunkMs: 150 });
  const proxy = await startProxy(mock.port);
  try {
    const body = chatBody();
    const res = await request(proxy.port, 'POST', '/coding/v1/chat/completions', { headers: clientHeaders(), body });
    assert.equal(res.status, 200);
    assert.match(res.text, /data: \[DONE\]/);
    assert.ok(res.arrivals.length >= 2, 'chunks arrive separately');
    assert.ok(res.arrivals[res.arrivals.length - 1] - res.arrivals[0] >= 100, 'first chunk is delivered before the stream ends');
    const up = mock.seen.find(x => x.url === '/coding/v1/chat/completions');
    assert.ok(up);
    assert.equal(up.raw, body, 'body forwarded byte-for-byte');
    assert.equal(up.headers['user-agent'], UA);
    assert.equal(up.headers.authorization, AUTH);
    assert.equal(up.headers['x-custom-probe'], 'keep-me');

    const plain = await request(proxy.port, 'POST', '/chat/completions', { headers: clientHeaders(), body: chatBody({ fields: { stream: false } }) });
    assert.equal(plain.status, 200);
    assert.match(plain.text, /"content":"ok"/);
    const s = await status(proxy.port);
    const sess = flatSessions(s)[0];
    assert.equal(sess.prefixTokens, 100000);
    assert.equal(sess.prefixEstimated, false);
  } finally {
    await proxy.close();
    await mock.close();
  }
});

test('anthropic-style /messages works and usage is read', async () => {
  const mock = await startMock({ promptTokens: 50000, cacheRead: 49000 });
  const proxy = await startProxy(mock.port);
  try {
    const body = JSON.stringify({ model: 'k3', system: 'sys', messages: [{ role: 'user', content: 'anthropic path' }], max_tokens: 100, stream: true });
    const res = await request(proxy.port, 'POST', '/coding/v1/messages', { headers: clientHeaders({ 'anthropic-version': '2023-06-01' }), body });
    assert.equal(res.status, 200);
    const up = mock.seen.find(x => x.url === '/coding/v1/messages');
    assert.equal(up.headers['anthropic-version'], '2023-06-01');
    const sess = flatSessions(await status(proxy.port))[0];
    assert.equal(sess.prefixTokens, 50000);
  } finally {
    await proxy.close();
    await mock.close();
  }
});

test('replay is byte-exact except max_tokens and stream', async () => {
  const raw = '{ "model": "k3",\n "thinking": {"type":"enabled","effort":"max"}, "system": "S", "tools": [{"name":"X"}], "messages": [{"role":"user","content":"hi quote"}], "max_tokens": 64000, "stream": true, "prompt_cache_key": "abc" }';
  const replay = buildReplayBody(raw);
  const a = JSON.parse(raw);
  const b = JSON.parse(replay);
  assert.equal(b.max_tokens, 1);
  assert.equal(b.stream, false);
  for (const k of ['model', 'thinking', 'system', 'tools', 'messages', 'prompt_cache_key']) assert.deepEqual(b[k], a[k]);
  // Every byte outside the changed values is preserved.
  const strip = s => s.replace(/"max_tokens":\s*\d+/, '"max_tokens":?').replace(/"stream":\s*(true|false)/, '"stream":?');
  assert.equal(strip(replay), strip(raw));

  const mock = await startMock();
  const proxy = await startProxy(mock.port);
  try {
    await request(proxy.port, 'POST', '/coding/v1/chat/completions', { headers: clientHeaders(), body: raw });
    const id = flatSessions(await status(proxy.port))[0].id;
    const ping = await request(proxy.port, 'POST', '/api/sessions/' + id + '/ping', { body: '{}' });
    assert.equal(ping.status, 200);
    const hb = mock.seen.filter(x => x.url === '/coding/v1/chat/completions')[1];
    assert.equal(hb.raw, replay);
    assert.equal(hb.headers['user-agent'], UA);
    assert.equal(hb.headers.authorization, AUTH);
  } finally {
    await proxy.close();
    await mock.close();
  }
});

test('half cold-rebuild ceiling stops warming; small contexts are skipped', async () => {
  const mock = await startMock({ promptTokens: 20000, cacheRead: 20000 });
  const proxy = await startProxy(mock.port);
  try {
    await request(proxy.port, 'POST', '/coding/v1/chat/completions', { headers: clientHeaders(), body: chatBody() });
    const id = flatSessions(await status(proxy.port))[0].id;
    // Each hit heartbeat costs 20000/200 + 1 = 101; ceiling = 0.5 * 20000 = 10000 -> stops after 100 heartbeats.
    let s;
    for (let i = 0; i < 120; i++) {
      await proxy.app.engine.pingById(id);
      s = flatSessions(await status(proxy.port)).find(x => x.id === id);
      if (s.status === 'stopped') break;
    }
    assert.equal(s.status, 'stopped');
    assert.equal(s.stopReason, 'break_even');
    assert.ok(s.budgetUsedRatio >= 0.5);
    assert.ok(s.heartbeats >= 99 && s.heartbeats <= 100, 'heartbeats=' + s.heartbeats);
  } finally {
    await proxy.close();
    await mock.close();
  }

  const small = await startMock({ promptTokens: 3000, cacheRead: 3000 });
  const p2 = await startProxy(small.port);
  try {
    await request(p2.port, 'POST', '/coding/v1/chat/completions', { headers: clientHeaders(), body: chatBody({ firstUser: '短对话' }) });
    const sess = flatSessions(await status(p2.port))[0];
    assert.ok(sess.state === 'skipped_small' || sess.state === 'skipped_single', 'skipped state=' + sess.state);
    assert.equal(sess.nextHeartbeatAt, null);
    const before = small.seen.length;
    p2.app.engine.sessions.get(sess.id).nextHeartbeatAt = 0;
    await p2.app.engine.tick();
    assert.equal(small.seen.length, before, 'no heartbeat for a skipped session');
  } finally {
    await p2.close();
    await small.close();
  }
});

test('a first cache miss re-warms and only a second one in a row trips the breaker', async () => {
  const mock = await startMock({ promptTokens: 50000, cacheRead: 50000 });
  const proxy = await startProxy(mock.port);
  try {
    await request(proxy.port, 'POST', '/coding/v1/chat/completions', { headers: clientHeaders(), body: chatBody({ fields: { stream: false } }) });
    const id = flatSessions(await status(proxy.port))[0].id;
    const internal = proxy.app.engine.sessions.get(id);
    const warmBefore = internal.lastWarmAt;
    const costBefore = internal.cost;
    mock.state.cacheRead = 2000; // 4% hit rate, kept low for two heartbeats in a row

    const first = await proxy.app.engine.pingById(id);
    assert.equal(first.ok, true);
    assert.equal(first.cacheMiss, true);
    assert.equal(first.reWarmed, true);
    let st = await status(proxy.port);
    let s = flatSessions(st).find(x => x.id === id);
    assert.notEqual(s.status, 'stopped');
    assert.equal(s.stopReason, null);
    assert.equal(s.consecutiveMisses, 1);
    assert.equal(s.lastWarmAt, internal.lastHeartbeatAt);
    assert.ok(s.lastWarmAt >= warmBefore, 'lastWarmAt moves forward on re-warm');
    assert.equal(internal.cost, costBefore, 'first cold rebuild cost stays out of the warming budget');
    assert.equal(internal.heartbeats, 1);
    assert.ok(proxy.app.engine.totals.heartbeatCost > 0, 'miss still counts into total heartbeat cost');
    assert.ok(st.totals.heartbeatCost > 0);
    assert.ok(s.history.length > 0 && s.history.every(h => h.kind === 'real'), 'miss heartbeat stays out of displayed history');
    assert.equal(internal.history.filter(h => h.kind === 'heartbeat').length, 1, 'engine history keeps the heartbeat');
    const warning = st.recentEvents.find(e => e.type === 'cache_miss_warning');
    assert.ok(warning);
    assert.equal(warning.kind, 'alert');
    assert.equal(warning.sessionId, id);

    const second = await proxy.app.engine.pingById(id);
    assert.equal(second.ok, true);
    assert.equal(second.cacheMiss, true);
    assert.equal(second.stopped, true);
    st = await status(proxy.port);
    s = flatSessions(st).find(x => x.id === id);
    assert.equal(s.status, 'stopped');
    assert.equal(s.stopReason, 'cache_miss');
    assert.equal(s.consecutiveMisses, 2);
    assert.ok(internal.cost > costBefore, 'the breaker miss is charged into the session budget');
    const breaker = st.recentEvents.find(e => e.type === 'cache_miss_breaker');
    assert.ok(breaker);
    assert.equal(breaker.kind, 'alert');
    assert.equal(breaker.sessionId, id);
    assert.ok(st.recentEvents.some(e => e.type === 'stopped' && e.kind === 'state' && e.sessionId === id));

    const calls = mock.seen.filter(x => x.url.includes('chat/completions')).length;
    const again = await proxy.app.engine.pingById(id);
    assert.equal(again.ok, false);
    assert.equal(again.error, 'not_warming');
    await proxy.app.engine.tick();
    assert.equal(mock.seen.filter(x => x.url.includes('chat/completions')).length, calls, 'no heartbeat after the breaker stops warming');
  } finally {
    await proxy.close();
    await mock.close();
  }
});

test('a heartbeat whose usage cannot be parsed stops warming as a cache miss', async () => {
  const mock = await startMock({ promptTokens: 50000, cacheRead: 50000 });
  const proxy = await startProxy(mock.port);
  try {
    await request(proxy.port, 'POST', '/coding/v1/chat/completions', { headers: clientHeaders(), body: chatBody() });
    const id = flatSessions(await status(proxy.port))[0].id;
    mock.state.omitUsage = true;
    const r = await proxy.app.engine.pingById(id);
    assert.equal(r.ok, true);
    assert.equal(r.hitRate, null);
    assert.equal(r.cacheMiss, true);
    const s = flatSessions(await status(proxy.port)).find(x => x.id === id);
    assert.equal(s.status, 'stopped');
    assert.equal(s.stopReason, 'cache_miss');
  } finally {
    await proxy.close();
    await mock.close();
  }
});

test('95% quota cutoff returns Kimi-style 429 while heartbeats continue until 99%', async () => {
  const mock = await startMock();
  const proxy = await startProxy(mock.port);
  try {
    await request(proxy.port, 'POST', '/coding/v1/chat/completions', { headers: clientHeaders(), body: chatBody() });
    const id = flatSessions(await status(proxy.port))[0].id;
    await request(proxy.port, 'POST', '/api/config', { body: JSON.stringify({ quotaOverridePercent: 96 }) });
    const before = mock.seen.filter(x => x.url.includes('chat/completions')).length;
    const blocked = await request(proxy.port, 'POST', '/coding/v1/chat/completions', { headers: clientHeaders(), body: chatBody() });
    assert.equal(blocked.status, 429);
    const j = JSON.parse(blocked.text);
    assert.equal(j.error.type, 'rate_limit_error');
    assert.match(j.error.message, /^\[缓存保温已保护\] 当前 5 小时额度已达 96\.0%/);
    assert.match(j.error.message, /「继续」/);
    assert.equal(mock.seen.filter(x => x.url.includes('chat/completions')).length, before, 'blocked request never reaches upstream');

    const ping = await request(proxy.port, 'POST', '/api/sessions/' + id + '/ping', { body: '{}' });
    assert.equal(ping.status, 200);
    assert.equal(mock.seen.filter(x => x.url.includes('chat/completions')).length, before + 1, 'heartbeat still goes upstream');
    let s = await status(proxy.port);
    assert.equal(s.gated, true);

    await request(proxy.port, 'POST', '/api/config', { body: JSON.stringify({ quotaOverridePercent: 99.2 }) });
    const hard = await proxy.app.engine.pingById(id);
    assert.equal(hard.ok, false);
    assert.equal(hard.error, 'quota_hard_stop');

    await request(proxy.port, 'POST', '/api/config', { body: JSON.stringify({ quotaOverridePercent: null }) });
    s = await status(proxy.port);
    assert.equal(s.quota.source !== 'override', true);
  } finally {
    await proxy.close();
    await mock.close();
  }
});

test('quota endpoint is polled with the captured Authorization header', async () => {
  const mock = await startMock();
  mock.state.quotaPercent = 42;
  const proxy = await startProxy(mock.port);
  try {
    await request(proxy.port, 'POST', '/coding/v1/chat/completions', { headers: clientHeaders(), body: chatBody() });
    await proxy.app.quota.refresh();
    const u = mock.seen.find(x => x.url.startsWith('/coding/v1/usages'));
    assert.ok(u);
    assert.equal(u.headers.authorization, AUTH);
    assert.equal(u.headers['user-agent'], UA);
    const s = await status(proxy.port);
    assert.equal(s.quotaPercent, 42);
  } finally {
    await proxy.close();
    await mock.close();
  }
});

test('manual stop releases the snapshot; subagents nest under their parent and stay off by default', async () => {
  const mock = await startMock();
  const proxy = await startProxy(mock.port);
  try {
    await request(proxy.port, 'POST', '/coding/v1/chat/completions', { headers: clientHeaders(), body: chatBody() });
    const subBody = JSON.stringify({
      model: 'k3.2-flash',
      messages: [
        { role: 'system', content: 'You are Kimi Code. You are a subagent; the main agent is your caller.' },
        { role: 'user', content: '子任务：统计文件数量' },
      ],
      max_tokens: 1000,
    });
    await request(proxy.port, 'POST', '/coding/v1/chat/completions', { headers: clientHeaders(), body: subBody });
    let s = await status(proxy.port);
    assert.equal(s.sessions.length, 1);
    const parent = s.sessions[0];
    assert.equal(parent.kind, 'main');
    assert.equal(parent.children.length, 1);
    const child = parent.children[0];
    assert.equal(child.kind, 'subagent');
    assert.equal(child.parentId, parent.id);
    assert.equal(child.warmEnabled, false);

    const on = JSON.parse((await request(proxy.port, 'POST', '/api/sessions/' + child.id + '/toggle', { body: JSON.stringify({ enabled: true }) })).text);
    assert.equal(flatSessions(on).find(x => x.id === child.id).warmEnabled, true);

    const stopped = await request(proxy.port, 'POST', '/api/sessions/' + parent.id + '/stop', { body: '{}' });
    assert.equal(stopped.status, 200);
    s = await status(proxy.port);
    const p = flatSessions(s).find(x => x.id === parent.id);
    assert.equal(p.status, 'stopped');
    assert.equal(p.stopReason, 'manual');
    // A stop keeps the replay snapshot so the session can be promoted again.
    assert.equal(p.hasSnapshot, true);
    const ping = await request(proxy.port, 'POST', '/api/sessions/' + parent.id + '/ping', { body: '{}' });
    assert.equal(ping.status, 409);
    const promoted = await request(proxy.port, 'POST', '/api/sessions/' + parent.id + '/promote', { body: '{}' });
    assert.equal(promoted.status, 200);
    assert.equal(flatSessions(JSON.parse(promoted.text)).find(x => x.id === parent.id).state, 'tracking');

    const cors = await request(proxy.port, 'GET', '/api/status');
    assert.equal(cors.headers['access-control-allow-origin'], undefined);
    assert.ok(Array.isArray(s.recentEvents));
    assert.equal(typeof s.warmedLabel, 'string');

    const ui = await request(proxy.port, 'GET', '/');
    assert.equal(ui.status, 200);
    assert.match(ui.text, /月之暖面 Keep Mi Warm/);
    assert.match(ui.text, /Kimi Code 缓存保温与额度助手/);
  } finally {
    await proxy.close();
    await mock.close();
  }
});

test('status history and lastHitRate show only real requests while engine history keeps heartbeats', async () => {
  const mock = await startMock({ promptTokens: 100000, cacheRead: 97000 });
  const proxy = await startProxy(mock.port);
  try {
    await request(proxy.port, 'POST', '/coding/v1/chat/completions', { headers: clientHeaders(), body: chatBody({ fields: { stream: false } }) });
    let sess = flatSessions(await status(proxy.port))[0];
    assert.equal(sess.history.length, 1);
    assert.deepEqual(
      { ...sess.history[0], ts: 0 },
      { ts: 0, kind: 'real', cacheHitRate: 0.97, cachedTokens: 97000, uncachedInputTokens: 3000, outputTokens: 1, outputShare: Number((1 / 100001).toFixed(4)), totalTokens: 100001 },
    );
    assert.ok(sess.history[0].ts > 0);
    assert.equal(sess.lastHitRate, 0.97);

    mock.state.cacheRead = 99000;
    const ping = await request(proxy.port, 'POST', '/api/sessions/' + sess.id + '/ping', { body: '{}' });
    assert.equal(ping.status, 200);
    sess = flatSessions(await status(proxy.port)).find(x => x.id === sess.id);
    assert.equal(sess.history.length, 1, 'heartbeat does not appear in /api/status history');
    assert.ok(sess.history.every(h => h.kind === 'real'));
    assert.equal(sess.lastHitRate, 0.97, '99% heartbeat does not move card hit rate');

    const internal = proxy.app.engine.sessions.get(sess.id);
    const heartbeats = internal.history.filter(h => h.kind === 'heartbeat');
    assert.equal(heartbeats.length, 1);
    const hb = heartbeats[0];
    assert.equal(hb.kind, 'heartbeat');
    assert.equal(hb.cacheHitRate, 0.99);
    assert.equal(hb.cachedTokens, 99000);
    assert.equal(hb.uncachedInputTokens, 1000);
    assert.equal(hb.outputTokens, 1);
    assert.equal(hb.totalTokens, 100001);
    assert.equal(hb.outputShare, Number((1 / 100001).toFixed(4)));
  } finally {
    await proxy.close();
    await mock.close();
  }
});

test('a blocked request cannot create or replace a snapshot and /api/quota stays read only', async () => {
  const mock = await startMock();
  const proxy = await startProxy(mock.port, { quotaOverridePercent:96 });
  const post = body => request(proxy.port, 'POST', '/chat/completions', { body });
  try {
    const app = proxy.app;
    assert.equal((await post(chatBody())).status, 429);
    assert.equal(app.engine.sessions.size, 0);
    assert.equal(mock.seen.length, 0);
    app.config.quotaOverridePercent = 0;
    await post(chatBody());
    const [s] = app.engine.sessions.values();
    const previous = s.rawBody;
    s.cost = 9;
    s.lastWarmAt = 1;
    app.config.quotaOverridePercent = 96;
    assert.equal((await post(chatBody().replace('继续', 'blocked'))).status, 429);
    const data = JSON.parse((await request(proxy.port, 'GET', '/api/quota')).text);
    assert.equal(data.quota.usedPercent, 96);
    assert.ok(!('sessions' in data));
    assert.equal(typeof data.quota.stale, 'boolean');
    assert.equal(data.quota.windowRolled, false);
    app.config.quotaOverridePercent = null;
    Object.assign(app.quota.state, { usedPercent: 96, resetAt: Date.now() - 1000, error: 'timeout', source:'api' });
    const stale = JSON.parse((await request(proxy.port, 'GET', '/api/quota')).text);
    assert.equal(stale.quota.stale, true);
    assert.equal(stale.quota.windowRolled, true);
    assert.equal(stale.quota.usedPercent, 0);
    assert.ok(!('error' in stale.quota));
    assert.equal(s.rawBody, previous);
    assert.equal(s.cost, 9);
    assert.equal(s.lastWarmAt, 1);
    assert.equal(s.status, 'tracking');
  } finally { await proxy.close(); await mock.close(); }
});

test('only successful measured responses commit, in request order, and an alias follows explicit response model', async () => {
  let release, ready;
  const started = new Promise(r => { ready = r; });
  const upstream = http.createServer((req, res) => {
    req.resume();
    const send = () => res.end(JSON.stringify({ model:'k3.1-pro', usage:{ prompt_tokens:20000 } }));
    if (req.url.endsWith('old')) { release = send; ready(); return; }
    if (req.url.endsWith('empty')) return res.end('{}');
    if (req.url.endsWith('failure')) res.statusCode = 500;
    send();
  });
  const proxy = await startProxy(await listen(upstream));
  const post = key => request(proxy.port, 'POST', '/chat/completions?' + key, {
    body: JSON.stringify({ ...JSON.parse(chatBody()), model:'kimi-for-coding' }),
  });
  try {
    const old = post('old');
    await started;
    await post('new');
    release();
    await old;
    await post('failure');
    await post('empty');
    const [s] = proxy.app.engine.sessions.values();
    assert.equal(s.path, '/chat/completions?new');
    assert.equal(s.realRequests, 1);
    const samples = proxy.app.forecaster.getProxySamples();
    assert.deepEqual(samples.map(s => s.model), ['k3.1-pro', 'k3.1-pro']);
    assert.deepEqual(samples.map(s => s.rawModel), ['kimi-for-coding', 'kimi-for-coding']);
    assert.deepEqual(proxy.app.forecaster.currentProxySamples(), [], 'unsigned requests do not train an account');
  } finally { await proxy.close(); upstream.close(); }
});

test('authenticated requests enter only the active account after the first quota reading', async () => {
  const mock = await startMock({ promptTokens: 20000, cacheRead: 15000 });
  const proxy = await startProxy(mock.port, { quotaApiKey: AUTH.slice('Bearer '.length) });
  try {
    await proxy.app.quota.refresh();
    await new Promise(resolve => setTimeout(resolve, 5));
    const response = await request(proxy.port, 'POST', '/chat/completions', { headers: clientHeaders(), body: chatBody() });
    assert.equal(response.status, 200);
    await request(proxy.port, 'GET', '/api/status');
    const samples = proxy.app.forecaster.currentProxySamples();
    assert.deepEqual(samples.map(s => s.model), ['k3.2-flash']);
    await request(proxy.port, 'GET', '/models', { headers: clientHeaders({ authorization: 'Bearer fixture-other' }) });
    const status = JSON.parse((await request(proxy.port, 'GET', '/api/status')).text);
    assert.deepEqual(proxy.app.forecaster.currentProxySamples(), []);
    assert.equal(status.forecast.learning, true);
    assert.equal(status.forecast.fitSamples, 0);
    assert.ok(!('accountKey' in status.forecast));
  } finally { await proxy.close(); await mock.close(); }
});
