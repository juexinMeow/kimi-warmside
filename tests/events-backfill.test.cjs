'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { KeepWarmEngine } = require('../src/keepwarm');
const { loadWireHistory } = require('../src/history-backfill');
const { normalizeUsage } = require('../src/usage');

test('consecutive identical events are aggregated with a count', () => {
  const engine = new KeepWarmEngine({ getConfig: () => ({}), sendReplay: async () => ({ status: 200 }) });
  const session = { id: 'abc', title: 'demo' };
  engine.emit('quota_hard_stop', session, '5 小时额度已达 99%，保温心跳暂停');
  engine.emit('quota_hard_stop', session, '5 小时额度已达 99%，保温心跳暂停');
  engine.emit('quota_hard_stop', session, '5 小时额度已达 99%，保温心跳暂停');
  assert.equal(engine.events.length, 1);
  assert.equal(engine.events[0].count, 3);
  assert.ok(engine.events[0].firstTs);
  engine.emit('heartbeat', session, 'other');
  assert.equal(engine.events.length, 2);
  assert.equal(engine.events[0].count, 1);
});

test('empty session history is backfilled from the matched main wire log', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keepwarm-wire-'));
  const wireDir = path.join(dir, 'wd_demo_1', 'session_abc', 'agents', 'main');
  fs.mkdirSync(wireDir, { recursive: true });
  const lines = [];
  for (let i = 0; i < 3; i++) {
    lines.push(JSON.stringify({
      type: 'usage.record',
      agentId: 'main',
      usageScope: 'turn',
      usage: { inputOther: 10, output: 2, inputCacheRead: 90, inputCacheCreation: 0 },
      time: 1000 + i,
    }));
  }
  lines.push(JSON.stringify({
    type: 'usage.record', agentId: 'main', usageScope: 'session',
    usage: { inputOther: 0, output: 0, inputCacheRead: 9999 }, time: 2000,
  }));
  fs.writeFileSync(path.join(wireDir, 'wire.jsonl'), lines.join('\n') + '\n');
  const subDir = path.join(dir, 'wd_demo_1', 'session_abc', 'agents', 'agent-2');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, 'wire.jsonl'), JSON.stringify({
    type: 'usage.record', agentId: 'agent-2', usageScope: 'turn',
    usage: { inputOther: 100, inputCacheRead: 0, output: 1 }, time: 1,
  }) + '\n');

  const rows = loadWireHistory(dir, 'session_abc', 'main');
  assert.equal(rows.length, 3);
  assert.equal(rows[0].kind, 'real');
  assert.equal(rows[0].cachedTokens, 90);
  assert.equal(rows[0].uncachedInputTokens, 10);
  assert.equal(rows[0].cacheHitRate, 0.9);

  const engine = new KeepWarmEngine({
    getConfig: () => ({ minPrefixTokens: 1, breakEvenFraction: 0.5 }),
    meta: { dir, resolveDir: () => dir },
    sendReplay: async () => ({ status: 200 }),
  });
  engine.sessions.set('s1', {
    id: 's1', title: 'main', kind: 'main', parentId: null,
    localSessionId: 'session_abc', localAgentId: 'main',
    history: [], lastHitRate: null, prefixTokens: 100, cost: 0,
    status: 'tracking', warmEnabled: true, heartbeats: 0,
  });
  const described = engine.describe(engine.sessions.get('s1'));
  assert.equal(described.history.length, 3);
  assert.equal(described.lastHitRate, 0.9);
});

test('Kimi native usage fields normalize into prompt and cache tokens', () => {
  const u = normalizeUsage({ inputOther: 20, inputCacheRead: 80, inputCacheCreation: 0, output: 3 });
  assert.equal(u.promptTokens, 100);
  assert.equal(u.cacheRead, 80);
  assert.equal(u.outputTokens, 3);
});
