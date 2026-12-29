'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('../src/server');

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

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'keepwarm-elig-')); }

// Upstream that answers every call with a large warm prefix.
async function startMock() {
  const state = { promptTokens: 100000, cacheRead: 100000 };
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      calls.push({ url: req.url, raw });
      if (req.url.startsWith('/coding/v1/usages')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ usages: { limit_5h: { used_ratio: 0.1 } } }));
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

function baseConfig(mockPort) {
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
  };
}

const AUTH = { 'content-type': 'application/json', authorization: 'Bearer sk-elig' };

function bodyWith(extra) {
  return JSON.stringify({
    model: 'k3.2-flash',
    messages: [{ role: 'system', content: 'You are Kimi Code.' }, { role: 'user', content: '你好' }],
    max_tokens: 32000,
    stream: false,
    ...extra,
  });
}

const SPEC_PROMPT = [
  '请按下面的步骤改造日志模块 src/log/rotate.js 和 src/log/writer.js：',
  '',
  '1. 抽出按大小轮转的通用函数，保留原有的 1MB 阈值；',
  '2. 写入前先检查目录是否存在，否则递归创建；',
  '3. 为轮转失败补一条错误日志，并加上单元测试；',
  '4. 最后跑 node --test tests/*.test.cjs 确认全部通过，再在 main 上提交一次。',
].join('\n');

async function status(port) {
  return JSON.parse((await request(port, 'GET', '/api/status')).text);
}

function onlySession(st) {
  const flat = [];
  for (const s of st.sessions) { flat.push(s); for (const c of s.children || []) flat.push(c); }
  assert.equal(flat.length, 1, 'one tracked session');
  return flat[0];
}

test('a single short chit-chat turn is warmed once its prefix is large enough', async () => {
  const mock = await startMock();
  const app = createApp(baseConfig(mock.port));
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: AUTH,
      body: bodyWith({ messages: [{ role: 'system', content: 'You are Kimi Code.' }, { role: 'user', content: '请从 1 数到 3000，只用数字和逗号。' }] }),
    });
    const s = onlySession(await status(addr.port));
    // Eligibility reads the model and the prefix size only: one turn is enough.
    assert.equal(s.state, 'tracking');
    assert.equal(s.prefixTokens, 100000);
    assert.ok(s.nextHeartbeatAt > 0);
    assert.ok(s.nextHeartbeatInMs > 0);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('an active background subagent raises the cap to 8 hours', async () => {
  const dir = tmpDir();
  const sessionDir = path.join(dir, 'wd_demo_1', 'session_tower');
  fs.mkdirSync(path.join(sessionDir, 'agents', 'main'), { recursive: true });
  fs.mkdirSync(path.join(sessionDir, 'agents', 'agent-0'), { recursive: true });
  // The subagent is mid-turn: its last event is not a turn terminator.
  fs.writeFileSync(path.join(sessionDir, 'agents', 'agent-0', 'wire.jsonl'),
    JSON.stringify({ type: 'context.append_loop_event', event: { type: 'step.begin', step: 3 } }) + '\n');

  let now = 1_000_000;
  const mock = await startMock();
  const app = createApp({ ...baseConfig(mock.port), sessionsDir: dir });
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: AUTH,
      body: bodyWith({ messages: [{ role: 'system', content: 'You are Kimi Code.' }, { role: 'user', content: '派一个后台 Agent 去查日志' }] }),
    });
    const id = onlySession(await status(addr.port)).id;
    app.engine.sessions.get(id).localSessionId = 'session_tower';
    app.engine.meta.taskCache.clear();
    now = app.engine.sessions.get(id).lastRealAt + 5 * 3600000;
    app.engine.now = () => now;
    const s = app.engine.describe(app.engine.sessions.get(id));
    assert.equal(s.taskActive, true);
    assert.equal(s.taskSignal, 'subagent');
    assert.equal(s.stopEtaReason, 'task_cap');
    assert.ok(s.stopEtaInMs > 2 * 3600000, 'still inside the 8h task cap');
    assert.match(s.stopEtaLabel, /后台任务中 · 预计 .*（8h 任务上限）/);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('one line prompt that triggered a tool call keeps the session warm', async () => {
  const mock = await startMock();
  const app = createApp(baseConfig(mock.port));
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: AUTH,
      body: bodyWith({
        messages: [
          { role: 'system', content: 'You are Kimi Code.' },
          { role: 'user', content: '看看缓存策略' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'c1', content: '{}' },
        ],
      }),
    });
    const s = onlySession(await status(addr.port));
    assert.equal(s.toolUsed, true);
    assert.equal(s.state, 'tracking');
    assert.ok(typeof s.nextHeartbeatAt === 'number' && s.nextHeartbeatAt > 0);
    assert.ok(s.nextHeartbeatInMs > 0);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('one long or multi-step prompt keeps the session warm', async () => {
  const mock = await startMock();
  const app = createApp(baseConfig(mock.port));
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: AUTH,
      body: bodyWith({ messages: [{ role: 'system', content: 'You are Kimi Code.' }, { role: 'user', content: SPEC_PROMPT }] }),
    });
    const s = onlySession(await status(addr.port));
    assert.equal(s.userMessages, 1);
    assert.equal(s.realRequests, 1);
    assert.equal(s.state, 'tracking');
    assert.ok(s.nextHeartbeatInMs > 0);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('prompt length and turn count do not gate eligibility, prefix size does', async () => {
  const mock = await startMock();
  mock.state.promptTokens = 4000;
  mock.state.cacheRead = 4000;
  const app = createApp(baseConfig(mock.port));
  const addr = await app.listen();
  try {
    const first = { role: 'system', content: 'You are Kimi Code.' };
    const user = '请从 1 数到 3000，只用数字和逗号。';
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: AUTH,
      body: bodyWith({ messages: [first, { role: 'user', content: user }] }),
    });
    let s = onlySession(await status(addr.port));
    assert.equal(s.state, 'skipped_small');
    assert.equal(s.realRequests, 1);
    assert.equal(s.nextHeartbeatAt, null);

    mock.state.promptTokens = 120000;
    mock.state.cacheRead = 120000;
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: AUTH,
      body: bodyWith({
        messages: [first, { role: 'user', content: user }, { role: 'assistant', content: '1,2,3…' }, { role: 'user', content: '继续' }],
      }),
    });
    s = onlySession(await status(addr.port));
    assert.equal(s.realRequests, 2);
    assert.equal(s.state, 'tracking');
    assert.ok(s.nextHeartbeatInMs > 0);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('stopped sessions expose no heartbeat countdown and can be promoted back', async () => {
  const mock = await startMock();
  const app = createApp(baseConfig(mock.port));
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: AUTH,
      body: bodyWith({
        messages: [
          { role: 'system', content: 'You are Kimi Code.' },
          { role: 'user', content: '看看缓存策略' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'c1', content: '{}' },
        ],
      }),
    });
    const id = onlySession(await status(addr.port)).id;
    await request(addr.port, 'POST', '/api/sessions/' + id + '/stop', { body: '{}' });
    let s = onlySession(await status(addr.port));
    assert.equal(s.state, 'stopped');
    assert.equal(s.nextHeartbeatAt, null);
    assert.equal(s.nextHeartbeatInMs, null);

    const promoted = await request(addr.port, 'POST', '/api/sessions/' + id + '/promote', { body: '{}' });
    assert.equal(promoted.status, 200);
    s = onlySession(JSON.parse(promoted.text));
    assert.equal(s.state, 'tracking');
    assert.equal(s.warmEnabled, true);
    assert.equal(s.manualPromoted, true);
    assert.ok(s.nextHeartbeatInMs > 0);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('a manual promotion of a skipped session starts warming it', async () => {
  const mock = await startMock();
  mock.state.promptTokens = 1200;
  mock.state.cacheRead = 1200;
  const app = createApp(baseConfig(mock.port));
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: AUTH,
      body: bodyWith({ messages: [{ role: 'system', content: 'You are Kimi Code.' }, { role: 'user', content: '随便聊两句。' }] }),
    });
    const skipped = onlySession(await status(addr.port));
    assert.equal(skipped.state, 'skipped_small');

    const before = chatCalls(mock).length;
    await request(addr.port, 'POST', '/api/sessions/' + skipped.id + '/promote', { body: '{}' });
    const engineSession = app.engine.sessions.get(skipped.id);
    engineSession.nextHeartbeatAt = 0;
    await app.engine.tick();
    assert.equal(chatCalls(mock).length, before + 1, 'promoted session heartbeats on schedule');
    const warmed = onlySession(await status(addr.port));
    assert.equal(warmed.state, 'warming');
    assert.equal(warmed.heartbeats, 1);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('a long prompt with a tiny tracked prefix is skipped as a small context', async () => {
  const mock = await startMock();
  mock.state.promptTokens = 3000;
  mock.state.cacheRead = 3000;
  const app = createApp(baseConfig(mock.port));
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', {
      headers: AUTH,
      body: bodyWith({ messages: [{ role: 'system', content: 'You are Kimi Code.' }, { role: 'user', content: SPEC_PROMPT }] }),
    });
    const s = onlySession(await status(addr.port));
    assert.equal(s.state, 'skipped_small');
    assert.equal(s.prefixTokens, 3000);
    assert.equal(s.nextHeartbeatAt, null);
    assert.equal(s.nextHeartbeatInMs, null);
  } finally {
    await app.close();
    await mock.close();
  }
});
