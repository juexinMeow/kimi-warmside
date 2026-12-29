'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('../src/server');
const { KeepWarmEngine, isKimiCacheModel } = require('../src/keepwarm');
const { StateStore } = require('../src/persist');

const MIN = 60000;
const HOUR = 3600000;

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'keepwarm-rules-')); }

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

// Upstream whose answer is scripted per call: usage, status or missing usage.
async function startMock() {
  const state = {
    promptTokens: 100000,
    cacheRead: 100000,
    omitUsage: false,
    failNext: 0,
    failStatus: 502,
  };
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      calls.push({ url: req.url, raw: Buffer.concat(chunks).toString('utf8') });
      if (req.url.startsWith('/coding/v1/usages')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ usages: { limit_5h: { used_ratio: 0.1 } } }));
        return;
      }
      if (state.failNext > 0) {
        state.failNext -= 1;
        res.writeHead(state.failStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'upstream down' }));
        return;
      }
      if (state.omitUsage) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: {
          prompt_tokens: state.promptTokens,
          completion_tokens: 1,
          prompt_tokens_details: { cached_tokens: state.cacheRead },
        },
      }));
    });
  });
  const port = await listen(server);
  return { port, calls, state, close: () => new Promise(r => server.close(r)) };
}

function chatCalls(mock) { return mock.calls.filter(c => !c.url.startsWith('/coding/v1/usages')); }

function baseConfig(mockPort, extra = {}) {
  return {
    port: 0,
    upstream: 'http://127.0.0.1:' + mockPort + '/coding/v1',
    intervalMinutes: 20,
    minPrefixTokens: 8000,
    cacheDiscountRatio: 200,
    breakEvenFraction: 0.5,
    quotaCutoffPercent: 90,
    quotaHardStopPercent: 99,
    quotaPollSeconds: 3600,
    consecutiveMissLimit: 2,
    warmSubagentsByDefault: false,
    sessionsDir: false,
    idleCapMinutes: 240,
    activeTaskCapMinutes: 480,
    cacheTtlGuardMinutes: 30,
    ...extra,
  };
}

const AUTH = { 'content-type': 'application/json', authorization: 'Bearer sk-rules' };

function bodyWith(extra) {
  return JSON.stringify({
    model: 'k3.2-flash',
    messages: [{ role: 'system', content: 'You are Kimi Code.' }, { role: 'user', content: '迁移缓存策略' }],
    max_tokens: 32000,
    stream: false,
    ...extra,
  });
}

async function status(port) {
  return JSON.parse((await request(port, 'GET', '/api/status')).text);
}

// Advances the clock and keeps the prefix provably warm, as heartbeats would.
function advance(app, id, ms) {
  const s = app.engine.sessions.get(id);
  s.lastWarmAt = (s.lastWarmAt || s.lastRealAt) + ms;
  app.engine.meta && app.engine.meta.taskCache && app.engine.meta.taskCache.clear();
}

function flat(st) {
  const out = [];
  for (const s of st.sessions) { out.push(s); for (const c of s.children || []) out.push(c); }
  return out;
}

// ---------- model gate ----------

test('only Kimi cache models qualify, relay models are reported as unsupported', () => {
  for (const m of ['k3.1-pro', 'k3.2-flash', 'k3', 'kimi-for-coding', 'moonshot-v1-128k']) {
    assert.equal(isKimiCacheModel(m), true, m);
  }
  for (const m of ['OpenDesignGo/K3.2-Flash', 'deepseek-v4.1-flash', 'qwen3-coder', 'gpt-4o', '', null]) {
    assert.equal(isKimiCacheModel(m), false, String(m));
  }
});

test('a relay model is skipped as unsupported even with a large prefix', async () => {
  const mock = await startMock();
  const app = createApp(baseConfig(mock.port));
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: AUTH,
      body: bodyWith({ model: 'OpenDesignGo/K3.2-Flash' }),
    });
    const s = flat(await status(addr.port))[0];
    assert.equal(s.state, 'skipped_model');
    assert.equal(s.skipReason, 'unsupported_model');
    assert.equal(s.nextHeartbeatAt, null);

    const before = chatCalls(mock).length;
    app.engine.sessions.get(s.id).nextHeartbeatAt = 0;
    await app.engine.tick();
    assert.equal(chatCalls(mock).length, before, 'no heartbeat for a relay model');
  } finally {
    await app.close();
    await mock.close();
  }
});

// ---------- time caps ----------

test('an idle session stops at the 4 hour cap with an idle_cap reason', async () => {
  const mock = await startMock();
  let now = 1_700_000_000_000;
  const app = createApp(baseConfig(mock.port), { now: () => now });
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    const id = flat(await status(addr.port))[0].id;
    const s0 = flat(await status(addr.port))[0];
    assert.equal(s0.stopEtaReason, 'idle_cap');
    assert.ok(s0.stopEtaInMs > 3 * HOUR && s0.stopEtaInMs <= 4 * HOUR);
    assert.match(s0.stopEtaLabel, /^预计 .+后停止（4h 空闲上限）$/);

    now += 3 * HOUR;
    advance(app, id, 3 * HOUR);
    let s = flat(await status(addr.port))[0];
    assert.equal(s.status !== 'stopped', true, 'still warm before the cap');
    assert.ok(s.stopEtaInMs <= 1 * HOUR + 1000);

    now += 1 * HOUR + 1000;
    advance(app, id, 1 * HOUR);
    app.engine.sessions.get(id).nextHeartbeatAt = now + 1;
    await app.engine.tick();
    s = flat(await status(addr.port))[0];
    assert.equal(s.status, 'stopped');
    assert.equal(s.stopReason, 'idle_cap');
    assert.equal(s.nextHeartbeatAt, null);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('a session whose last answer still owes tool calls keeps the 8 hour cap', async () => {
  const mock = await startMock();
  let now = 1_700_000_000_000;
  const app = createApp(baseConfig(mock.port), { now: () => now });
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: AUTH,
      body: bodyWith({
        messages: [
          { role: 'system', content: 'You are Kimi Code.' },
          { role: 'user', content: '迁移缓存策略' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
        ],
      }),
    });
    const s0 = flat(await status(addr.port))[0];
    assert.equal(s0.taskActive, true);
    assert.equal(s0.taskSignal, 'tool_calls');
    assert.equal(s0.stopEtaReason, 'task_cap');
    assert.match(s0.stopEtaLabel, /后台任务中 · 预计 .+（8h 任务上限）/);

    const id = s0.id;
    now += 5 * HOUR;
    advance(app, id, 5 * HOUR);
    const s1 = flat(await status(addr.port))[0];
    assert.equal(s1.status !== 'stopped', true, 'past 4h but inside the task cap');

    now += 3 * HOUR + 1000;
    advance(app, id, 3 * HOUR);
    app.engine.sessions.get(id).nextHeartbeatAt = now + 1;
    await app.engine.tick();
    const s2 = flat(await status(addr.port))[0];
    assert.equal(s2.status, 'stopped');
    assert.equal(s2.stopReason, 'task_cap');
  } finally {
    await app.close();
    await mock.close();
  }
});

test('a five hour quota gate keeps the task cap and a live background agent does too', async () => {
  const dir = tmpDir();
  const sessionDir = path.join(dir, 'wd_demo_1', 'session_live');
  fs.mkdirSync(path.join(sessionDir, 'agents', 'main'), { recursive: true });
  fs.mkdirSync(path.join(sessionDir, 'agents', 'agent-0'), { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'agents', 'agent-0', 'wire.jsonl'),
    JSON.stringify({ type: 'context.append_loop_event', event: { type: 'step.begin', step: 1 } }) + '\n');

  const mock = await startMock();
  let now = 1_700_000_000_000;
  const app = createApp(baseConfig(mock.port, { sessionsDir: dir }), { now: () => now });
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    const id = flat(await status(addr.port))[0].id;
    assert.equal(flat(await status(addr.port))[0].stopEtaReason, 'idle_cap');

    // A gated 5 hour window means waiting on the reset, i.e. the task runs on.
    await request(addr.port, 'POST', '/api/config', { body: JSON.stringify({ quotaOverridePercent: 95 }) });
    const gated = flat(await status(addr.port))[0];
    assert.equal(gated.taskActive, true);
    assert.equal(gated.taskSignal, 'quota_gate');
    assert.equal(gated.stopEtaReason, 'task_cap');
    await request(addr.port, 'POST', '/api/config', { body: JSON.stringify({ quotaOverridePercent: null }) });

    // The same holds while a Tower background agent is mid-run on disk.
    const engineSession = app.engine.sessions.get(id);
    engineSession.localSessionId = 'session_live';
    app.engine.meta.dir = dir;
    app.engine.meta.taskCache.clear();
    const live = flat(await status(addr.port))[0];
    assert.equal(live.taskActive, true);
    assert.equal(live.taskSignal, 'subagent');
    assert.equal(live.stopEtaReason, 'task_cap');

    // A finished agent log with an old mtime drops back to the idle cap.
    const wire = path.join(sessionDir, 'agents', 'agent-0', 'wire.jsonl');
    fs.writeFileSync(wire, JSON.stringify({ type: 'turn.ended', turnId: 0 }) + '\n');
    const old = new Date(now - 2 * HOUR);
    fs.utimesSync(wire, old, old);
    app.engine.meta.taskCache.clear();
    const idle = flat(await status(addr.port))[0];
    assert.equal(idle.taskActive, false);
    assert.equal(idle.stopEtaReason, 'idle_cap');
  } finally {
    await app.close();
    await mock.close();
  }
});

// ---------- manual extension ----------

test('extend toggle with extended true bypasses 4h idle cap and extended false restores idle_cap', async () => {
  const mock = await startMock();
  let now = 1_700_000_000_000;
  const app = createApp(baseConfig(mock.port), { now: () => now });
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    const id = flat(await status(addr.port))[0].id;
    assert.equal(flat(await status(addr.port)).find(x => x.id === id).stopEtaReason, 'idle_cap');
    const extended = await request(addr.port, 'POST', '/api/sessions/' + id + '/extend', { body: JSON.stringify({ extended: true }) });
    assert.equal(extended.status, 200);
    let s = flat(JSON.parse(extended.text)).find(x => x.id === id);
    assert.equal(s.manualExtended, true);
    assert.equal(s.stopEtaReason, 'cost_cap');
    assert.match(s.stopEtaLabel, /^手动延长 · 预计约 .+后达预算上限停止$/);

    now += 6 * HOUR;
    advance(app, id, 6 * HOUR);
    app.engine.sessions.get(id).nextHeartbeatAt = now + 1;
    await app.engine.tick();
    s = flat(await status(addr.port)).find(x => x.id === id);
    assert.equal(s.status !== 'stopped', true, 'the 4h idle cap does not apply');

    const back = await request(addr.port, 'POST', '/api/sessions/' + id + '/extend', { body: JSON.stringify({ extended: false }) });
    assert.equal(back.status, 200);
    s = flat(JSON.parse(back.text)).find(x => x.id === id);
    assert.equal(s.manualExtended, false);
    assert.equal(s.stopEtaReason, 'idle_cap');
  } finally {
    await app.close();
    await mock.close();
  }
});

// ---------- cache guard ----------

test('a restart after more than 30 minutes stops every session as cache_expired, extension included', async () => {
  const dir = tmpDir();
  const mock = await startMock();
  try {
    let now = 1_700_000_000_000;
    const app = createApp(baseConfig(mock.port, { dataDir: dir }), { now: () => now });
    const addr = await app.listen();
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    const id = flat(await status(addr.port))[0].id;
    await request(addr.port, 'POST', '/api/sessions/' + id + '/extend', { body: '{}' });
    await request(addr.port, 'POST', '/api/sessions/' + id + '/ping', { body: '{}' });
    app.store.writeNow();
    await app.close();

    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    const rec = saved.sessions.find(x => x.id === id);
    assert.equal(rec.manualExtended, true);
    assert.equal(typeof rec.lastWarmAt, 'number');

    const app2 = createApp(baseConfig(mock.port, { dataDir: dir }), { now: () => now + 31 * MIN });
    const addr2 = await app2.listen();
    try {
      const s = flat(await status(addr2.port)).find(x => x.id === id);
      assert.equal(s.status, 'stopped');
      assert.equal(s.stopReason, 'cache_expired');
      const before = chatCalls(mock).length;
      await app2.engine.tick();
      assert.equal(chatCalls(mock).length, before, 'no heartbeat is sent into a cold cache');
    } finally {
      await app2.close();
    }
  } finally {
    await mock.close();
  }
});

test('old persisted sessions migrate lastWarmAt from the latest known warm moment', () => {
  const dir = tmpDir();
  const now = Date.now();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    version: 1,
    savedAt: now,
    sessions: [{
      id: 'legacy1', title: 'legacy', status: 'warming', model: 'k3.1-pro',
      createdAt: now - 20 * MIN, lastRealAt: now - 10 * MIN, lastHeartbeatAt: now - 5 * MIN,
      prefixTokens: 50000, heartbeats: 3, cost: 1, history: [], headers: null,
    }],
  }));
  const engine = { sessions: new Map(), paused: false, totals: { heartbeats: 0, heartbeatCost: 0, savedEstimate: 0 }, roi: null };
  const store = new StateStore({ dir, engine, getConfig: () => ({}), now: () => now, limits: { debounceMs: 0 } });
  store.load();
  const s = engine.sessions.get('legacy1');
  assert.equal(s.lastWarmAt, now - 5 * MIN);
  assert.equal(s.manualExtended, false);
});

test('the ticker stops a session whose cache lapsed while it was idle', async () => {
  const mock = await startMock();
  let now = 1_700_000_000_000;
  const app = createApp(baseConfig(mock.port), { now: () => now });
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    const id = flat(await status(addr.port))[0].id;
    now += 31 * MIN;
    const before = chatCalls(mock).length;
    await app.engine.tick();
    assert.equal(chatCalls(mock).length, before, 'the heartbeat is skipped');
    const s = flat(await status(addr.port))[0];
    assert.equal(s.status, 'stopped');
    assert.equal(s.stopReason, 'cache_expired');
    assert.equal(app.engine.sessions.get(id).status, 'stopped');
  } finally {
    await app.close();
    await mock.close();
  }
});

test('consecutiveMissLimit 1 trips the cache_miss breaker on a single low hit rate heartbeat', async () => {
  const mock = await startMock();
  const app = createApp(baseConfig(mock.port, { consecutiveMissLimit: 1 }));
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    const id = flat(await status(addr.port))[0].id;
    mock.state.cacheRead = 20000; // 20% of the 100000 prefix
    const before = chatCalls(mock).length;
    const r = await app.engine.pingById(id);
    assert.equal(r.ok, true);
    assert.equal(r.cacheMiss, true);
    assert.equal(r.stopped, true);
    assert.equal(r.reWarmed, undefined);
    const st = await status(addr.port);
    const s = flat(st)[0];
    assert.equal(s.status, 'stopped');
    assert.equal(s.stopReason, 'cache_miss');
    assert.equal(s.consecutiveMisses, 1);
    const breaker = st.recentEvents.find(e => e.type === 'cache_miss_breaker');
    assert.ok(breaker);
    assert.equal(breaker.kind, 'alert');
    assert.equal(breaker.sessionId, id);
    await app.engine.pingById(id);
    assert.equal(chatCalls(mock).length, before + 1, 'no further heartbeat after the breaker stops warming');
  } finally {
    await app.close();
    await mock.close();
  }
});

test('a heartbeat with hit rate >= 0.5 or any real request resets consecutiveMisses', async () => {
  const mock = await startMock();
  const app = createApp(baseConfig(mock.port));
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    const id = flat(await status(addr.port))[0].id;
    const internal = app.engine.sessions.get(id);

    mock.state.cacheRead = 20000;
    await app.engine.pingById(id);
    assert.equal(internal.consecutiveMisses, 1);
    assert.equal(internal.cost, 0, 'first miss is excluded from session cost');

    mock.state.cacheRead = 90000; // 90% hit rate
    const hit = await app.engine.pingById(id);
    assert.equal(hit.hitRate, 0.9);
    assert.equal(internal.consecutiveMisses, 0);
    assert.ok(internal.cost > 0, 'hit heartbeat is charged into session cost');
    assert.notEqual(internal.status, 'stopped');

    mock.state.cacheRead = 20000;
    await app.engine.pingById(id);
    assert.equal(internal.consecutiveMisses, 1);

    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    assert.equal(internal.consecutiveMisses, 0, 'a real request resets the streak even before cache is proven');

    await app.engine.pingById(id);
    assert.equal(internal.consecutiveMisses, 1, 'streak restarts from 1 after the reset');
    assert.notEqual(internal.status, 'stopped');
  } finally {
    await app.close();
    await mock.close();
  }
});

test('engine displayHistory and lastHitRate ignore heartbeats when no real sample exists', async () => {
  const engine = new KeepWarmEngine({
    getConfig: () => ({
      minPrefixTokens: 8000,
      intervalMinutes: 20,
      cacheDiscountRatio: 200,
      breakEvenFraction: 0.5,
      cacheTtlGuardMinutes: 30,
      consecutiveMissLimit: 2,
    }),
    sendReplay: async () => ({ status: 200, usage: { promptTokens: 100000, cacheRead: 99000, outputTokens: 1 } }),
  });
  const body = { model: 'k3.2-flash', messages: [{ role: 'user', content: '只有心跳没有真实响应样本' }] };
  const rawBody = Buffer.from(JSON.stringify(body));
  const s = engine.observeRequest({ rawBody, body, headers: { 'content-type': 'application/json' }, path: '/coding/v1/chat/completions' });
  assert.equal(s.localSessionId, null);
  s.prefixTokens = 100000;

  const r = await engine.heartbeat(s);
  assert.equal(r.hitRate, 0.99);
  assert.equal(s.history.length, 1);
  assert.equal(s.history[0].kind, 'heartbeat');
  assert.equal(engine.displayHistory(s).length, 0);
  assert.equal(engine.describe(s).history.length, 0);
  assert.equal(engine.describe(s).lastHitRate, null, '99% heartbeat alone leaves card lastHitRate null');

  engine.observeResponse(s, { promptTokens: 100000, cacheRead: 80000, outputTokens: 5 });
  assert.equal(engine.describe(s).lastHitRate, 0.8);
  assert.equal(engine.describe(s).history.length, 1);
  assert.equal(engine.describe(s).history[0].kind, 'real');
});

test('POST /api/abort pauses heartbeats with a min TTL undo deadline and POST /api/undo catches up immediately', async () => {
  const mock = await startMock();
  let now = 1_700_000_000_000;
  const app = createApp(baseConfig(mock.port), { now: () => now });
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    const id = flat(await status(addr.port))[0].id;
    const internal = app.engine.sessions.get(id);
    const warmAt = internal.lastWarmAt;

    now += 5 * MIN;
    const aborted = await request(addr.port, 'POST', '/api/abort', { body: '{}' });
    assert.equal(aborted.status, 200);
    const ab = JSON.parse(aborted.text);
    assert.equal(ab.paused, true);
    assert.equal(ab.abortedAt, now);
    assert.equal(ab.undoDeadlineAt, warmAt + 30 * MIN, 'undo deadline is min(lastWarmAt + 30min)');
    assert.equal(ab.activeWarmingCount, 0);
    assert.equal(flat(ab)[0].state, 'paused');
    const pauseEv = ab.recentEvents[0];
    assert.equal(pauseEv.type, 'paused');
    assert.equal(pauseEv.kind, 'state');
    assert.equal(pauseEv.sessionId, null);

    const before = chatCalls(mock).length;
    const dueBefore = internal.nextHeartbeatAt;
    await app.engine.tick();
    assert.equal(chatCalls(mock).length, before, 'no heartbeats while paused');
    assert.equal(internal.nextHeartbeatAt, dueBefore);

    now += 2 * MIN;
    const undone = await request(addr.port, 'POST', '/api/undo', { body: '{}' });
    assert.equal(undone.status, 200);
    const un = JSON.parse(undone.text);
    assert.equal(un.paused, false);
    assert.equal(un.abortedAt, null);
    assert.equal(un.undoDeadlineAt, null);
    assert.ok(internal.nextHeartbeatAt <= now, 'due heartbeat is scheduled immediately');
    assert.equal(internal.nextHeartbeatAt, now);
    assert.ok(un.recentEvents.some(e => e.type === 'resumed' && e.kind === 'state'));

    await app.engine.tick();
    assert.equal(chatCalls(mock).length, before + 1, 'tick sends the catch-up heartbeat');
    assert.equal(internal.lastWarmAt, now);

    const p1 = JSON.parse((await request(addr.port, 'POST', '/api/pause', { body: JSON.stringify({ paused: true }) })).text);
    assert.equal(p1.paused, true);
    const p2 = JSON.parse((await request(addr.port, 'POST', '/api/pause', { body: JSON.stringify({ paused: false }) })).text);
    assert.equal(p2.paused, false);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('aborting past the 30 minute cache guard turns the session cache_expired on status and undo never replays it', async () => {
  const mock = await startMock();
  let now = 1_700_000_000_000;
  const app = createApp(baseConfig(mock.port), { now: () => now });
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    const id = flat(await status(addr.port))[0].id;
    const ab = JSON.parse((await request(addr.port, 'POST', '/api/abort', { body: '{}' })).text);
    assert.equal(ab.undoDeadlineAt, now + 30 * MIN);
    const before = chatCalls(mock).length;

    now += 31 * MIN;
    await app.engine.tick();
    assert.equal(chatCalls(mock).length, before, 'paused tick does not send into an expired cache');

    const st = await status(addr.port);
    const s = flat(st).find(x => x.id === id);
    assert.equal(s.status, 'stopped');
    assert.equal(s.stopReason, 'cache_expired');
    assert.equal(st.paused, true);

    const undone = JSON.parse((await request(addr.port, 'POST', '/api/undo', { body: '{}' })).text);
    assert.equal(undone.paused, false);
    await app.engine.tick();
    assert.equal(chatCalls(mock).length, before, 'undo marks expired cache and never replays it');
    assert.equal(flat(await status(addr.port)).find(x => x.id === id).stopReason, 'cache_expired');
  } finally {
    await app.close();
    await mock.close();
  }
});

test('events carry kind and sessionId across heartbeat, alert and state transitions and recentEvents caps at 60', async () => {
  const mock = await startMock();
  const app = createApp(baseConfig(mock.port));
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    const id = flat(await status(addr.port))[0].id;

    await app.engine.pingById(id); // hitRate 1 heartbeat
    let st = await status(addr.port);
    const hbEv = st.recentEvents.find(e => e.type === 'heartbeat' && e.sessionId === id);
    assert.ok(hbEv);
    assert.equal(hbEv.kind, 'heartbeat');
    assert.equal(typeof hbEv.at, 'number');
    assert.equal(typeof hbEv.ts, 'number');
    assert.equal(typeof hbEv.firstTs, 'number');
    assert.ok(hbEv.count >= 1);

    mock.state.cacheRead = 20000;
    await app.engine.pingById(id);
    st = await status(addr.port);
    const warn = st.recentEvents.find(e => e.type === 'cache_miss_warning');
    assert.equal(warn.kind, 'alert');
    assert.equal(warn.sessionId, id);

    await app.engine.pingById(id);
    st = await status(addr.port);
    const breaker = st.recentEvents.find(e => e.type === 'cache_miss_breaker');
    assert.equal(breaker.kind, 'alert');
    assert.equal(breaker.sessionId, id);
    const stoppedMiss = st.recentEvents.find(e => e.type === 'stopped' && e.sessionId === id);
    assert.equal(stoppedMiss.kind, 'state');
    assert.equal(stoppedMiss.sessionId, id);

    await request(addr.port, 'POST', '/api/sessions/' + id + '/promote', { body: '{}' });
    await request(addr.port, 'POST', '/api/sessions/' + id + '/stop', { body: '{}' });
    st = await status(addr.port);
    assert.equal(st.recentEvents[0].type, 'stopped');
    assert.equal(st.recentEvents[0].kind, 'state');
    assert.equal(st.recentEvents[0].sessionId, id);

    for (let i = 0; i < 80; i++) app.engine.emit('notice_' + i, app.engine.sessions.get(id), '自定义事件 ' + i);
    st = await status(addr.port);
    assert.equal(st.recentEvents.length, 60);
    for (const e of st.recentEvents) {
      assert.ok(['heartbeat', 'state', 'alert'].includes(e.kind), 'valid kind ' + e.kind);
      assert.ok('sessionId' in e);
    }
  } finally {
    await app.close();
    await mock.close();
  }
});

test('a network failure close to the TTL edge stops at once; far from it, retries once', async () => {
  const mock = await startMock();
  let now = 1_700_000_000_000;
  const app = createApp(baseConfig(mock.port), { now: () => now });
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    const id = flat(await status(addr.port))[0].id;

    // Early in the window: one retry is allowed.
    mock.state.failNext = 1;
    now += 5 * MIN;
    let r = await app.engine.pingById(id);
    assert.equal(r.ok, false);
    let s = flat(await status(addr.port))[0];
    assert.equal(s.status !== 'stopped', true);
    assert.equal(s.nextHeartbeatAt, now + 90000, 'a short retry is scheduled');
    assert.equal(flat(await status(addr.port))[0].stopReason, null);

    // The retry succeeds and re-proves the cache.
    const ok = await app.engine.pingById(id);
    assert.equal(ok.ok, true);

    // Near the TTL edge, a failure cannot be retried inside the window.
    mock.state.failNext = 1;
    now += 29 * MIN;
    r = await app.engine.pingById(id);
    assert.equal(r.ok, false);
    s = flat(await status(addr.port))[0];
    assert.equal(s.status, 'stopped');
    assert.equal(s.stopReason, 'cache_expired');
  } finally {
    await app.close();
    await mock.close();
  }
});

test('a heartbeat replay is not allowed once the cache window has passed', async () => {
  const mock = await startMock();
  let now = 1_700_000_000_000;
  const app = createApp(baseConfig(mock.port), { now: () => now });
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    const id = flat(await status(addr.port))[0].id;
    const before = chatCalls(mock).length;
    now += 30 * MIN + 1;
    const r = await app.engine.heartbeat(app.engine.sessions.get(id), true);
    assert.equal(r.error, 'cache_expired');
    assert.equal(chatCalls(mock).length, before);
  } finally {
    await app.close();
    await mock.close();
  }
});

// ---------- console ----------

test('the console exposes session ETA and current controls, PCCS tokens and removed-label contract', async () => {
  const mock = await startMock();
  const app = createApp(baseConfig(mock.port));
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    const st = await status(addr.port);
    const s = flat(st)[0];
    for (const k of ['stopEtaAt', 'stopEtaInMs', 'stopEtaReason', 'stopEtaLabel', 'manualExtended', 'consecutiveMisses', 'taskActive']) assert.ok(k in s, k);
    assert.equal(typeof s.stopEtaLabel, 'string');

    const ui = await request(addr.port, 'GET', '/');
    assert.equal(ui.status, 200);
    for (const needle of [
      '已手动停止 / 跳过',
      '已失温',
      '恢复保温',
      '执行中',
      '停止保温',
      '重启代理后仍保持停止',
      '确认恢复',
      '持续续期',
      '结束保温',
      '消息将保温至',
      '--hit:#00A1FF',
      '--out:#FFD1D4',
      '--mint:#B3F4A8',
      '#B3F4A8',
      '/api/abort',
      '/api/undo',
      'DELETE',
      'abortModal',
      'data-stopeta',
      'idleCapMinutes',
    ]) {
      assert.ok(ui.text.includes(needle), 'expected HTML to contain ' + needle);
    }
    for (const needle of [
      '撤销中止',
      '等待下一次新对话',
      '立即续一口',
      '提升保温',
      '算省钱',
      '暂停保温',
      '已跳过 / 已结束',
      'roiPrice',
      'moneySavedCny',
      'monthlyPlanPriceCny',
      '/api/settings',
    ]) {
      assert.ok(!ui.text.includes(needle), 'expected HTML not to contain ' + needle);
    }
  } finally {
    await app.close();
    await mock.close();
  }
});

test('console exposes all 8 accent presets with localStorage persistence and default fallback', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui.html'), 'utf8');
  for (const hex of ['#00A1FF', '#007CFF', '#A0DAF7', '#00F6FF', '#DFC8F5', '#FFD1D4', '#B3F4A8', '#F4F9A7']) {
    assert.ok(ui.includes(hex), 'missing preset ' + hex);
  }
  assert.ok(ui.includes("'kimi-keepwarm:accent'"), 'missing localStorage key');
  assert.ok(ui.includes("localStorage.getItem(THEME_STORAGE_KEY)"), 'missing stored accent read');
  assert.ok(ui.includes('catch (e) { return DEFAULT_ACCENT; }'), 'missing fallback to default accent');
  assert.ok(ui.includes("const DEFAULT_ACCENT = '#00A1FF'"), 'default accent must be Kimi blue');
});

test('console budget and quota bars use >80% red gradient, default-cap scaling, and lightweight CSS bubbles', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui.html'), 'utf8');
  assert.match(html, /\.bar\s*\{[^}]*container-type:inline-size/);
  assert.match(html, /\.bar > i::before\s*\{[^}]*width:100cqi[^}]*linear-gradient/);
  assert.match(html, /@keyframes bblDrift/);
  assert.match(html, /defaultCapBudgetProgress/);
});

test('a new real message resets session budget cost and heartbeats to zero for the new cycle', async () => {
  const mock = await startMock();
  const app = createApp(baseConfig(mock.port));
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    let st = await status(addr.port);
    const id = flat(st)[0].id;
    await request(addr.port, 'POST', '/api/sessions/' + id + '/ping', { body: '{}' });
    st = await status(addr.port);
    assert.ok(flat(st)[0].budgetProgress > 0, 'heartbeat consumed budget');
    assert.equal(flat(st)[0].heartbeats, 1);

    // Send a new real message on the same session: budget resets to 0
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    st = await status(addr.port);
    assert.equal(flat(st)[0].budgetProgress, 0);
    assert.equal(flat(st)[0].heartbeats, 0);
    assert.equal(flat(st)[0].cost, 0);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('manual stop within 30 min exposes canResume and POST /resume restores warming, expired refuses', async () => {
  const mock = await startMock();
  let fakeNow = Date.now();
  const app = createApp(baseConfig(mock.port), { now: () => fakeNow });
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: AUTH, body: bodyWith() });
    let st = await status(addr.port);
    const id = flat(st)[0].id;

    await request(addr.port, 'POST', '/api/sessions/' + id + '/stop', { body: '{}' });
    st = await status(addr.port);
    assert.equal(flat(st)[0].stopReason, 'manual');
    assert.equal(flat(st)[0].canResume, true);

    // Resume within 30 min succeeds
    const r1 = await request(addr.port, 'POST', '/api/sessions/' + id + '/resume', { body: '{}' });
    assert.equal(r1.status, 200);
    st = await status(addr.port);
    assert.equal(flat(st)[0].state, 'warming');
    assert.equal(flat(st)[0].canResume, false);

    // Stop again and advance past 30 min: canResume flips false and resume returns 409
    await request(addr.port, 'POST', '/api/sessions/' + id + '/stop', { body: '{}' });
    fakeNow += 31 * 60000;
    st = await status(addr.port);
    assert.equal(flat(st)[0].canResume, false);
    const r2 = await request(addr.port, 'POST', '/api/sessions/' + id + '/resume', { body: '{}' });
    assert.equal(r2.status, 409);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('subagentActivity clears immediately on turn end, prompt.aborted, and trailing housekeeping events', () => {
  const { SessionMetadata } = require('../src/sessions-meta');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-sub-end-'));
  const sDir = path.join(dir, 'wd_proj', 'session_done');
  const a1 = path.join(sDir, 'agents', 'agent-1');
  const a2 = path.join(sDir, 'agents', 'agent-2');
  const a3 = path.join(sDir, 'agents', 'agent-3');
  fs.mkdirSync(a1, { recursive: true });
  fs.mkdirSync(a2, { recursive: true });
  fs.mkdirSync(a3, { recursive: true });
  fs.writeFileSync(path.join(sDir, 'state.json'), JSON.stringify({ id: 'session_done', cwd: 'C:/proj', title: 'Done' }));
  // Recently completed agent (mtime = now) must not stay active
  fs.writeFileSync(path.join(a1, 'wire.jsonl'),
    JSON.stringify({ type: 'turn.ended' }) + '\n' +
    JSON.stringify({ type: 'prompt.completed' }) + '\n');
  // Aborted agent must count as ended
  fs.writeFileSync(path.join(a2, 'wire.jsonl'),
    JSON.stringify({ type: 'turn.ended' }) + '\n' +
    JSON.stringify({ type: 'prompt.aborted' }) + '\n');
  // Trailing housekeeping event after prompt.completed must still count as ended
  fs.writeFileSync(path.join(a3, 'wire.jsonl'),
    JSON.stringify({ type: 'turn.ended' }) + '\n' +
    JSON.stringify({ type: 'prompt.completed' }) + '\n' +
    JSON.stringify({ type: 'mcp.tools_discovered' }) + '\n');

  const meta = new SessionMetadata({ getConfig: () => ({ sessionsDir: dir }) });
  const res = meta.subagentActivity('session_done', { now: Date.now() });
  assert.equal(res.agents.length, 3);
  assert.deepEqual(res.agents.map(a => a.agentId).sort(), ['agent-1', 'agent-2', 'agent-3']);
  for (const a of res.agents) assert.equal(a.unfinished, false);
  const wire = path.join(a1, 'wire.jsonl');
  fs.appendFileSync(wire, '{"type":"turn.started"}\n');
  const at = fs.statSync(wire).mtimeMs;
  const engine = new KeepWarmEngine({ now: () => at, getConfig: () => ({}), meta });
  const main = { id: 'main', localSessionId: 'session_done' };
  engine.sessions.set('child', { kind: 'subagent', parentId: 'main', rawBody: Buffer.from('x'),
    localAgentId: 'agent-1', lastRealAt: at - 1 });
  assert.equal(engine.taskActive(main).active, true);
  assert.equal(meta.subagentActivity('session_done', { now: at + 28800000 }).active, true);
  assert.equal(meta.subagentActivity('session_done', { now: at + 28800001 }).active, false);
  fs.appendFileSync(wire, '{"type":"turn.ended"}\n{"type":"file_history.checkpoint"}\n');
  assert.equal(engine.taskActive(main).active, false);
  fs.appendFileSync(wire, '{"type":"turn.started"}\n');
  assert.equal(engine.taskActive(main).active, true);
  assert.equal(res.active, false);
});
