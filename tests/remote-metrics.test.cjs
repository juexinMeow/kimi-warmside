const test = require('node:test');
const assert = require('node:assert/strict');
const { supported, counters, ring } = require('../desktop-metrics/remote-metrics.user.js');

test('only domestic and global HTTPS device pages', () => {
  for (const suffix of ['com', 'ai']) {
    const origin = 'https://code-rc.kimi.' + suffix;
    for (const pathname of ['/devices/x/', '/devices/x', '/devices/x/chat']) {
      assert.equal(supported({ origin, pathname }), true);
    }
    for (const pathname of ['/', '/login/', '/devices/', '/devices//chat']) {
      assert.equal(supported({ origin, pathname }), false);
    }
  }
  assert.equal(supported(new URL('https://code-rc.kimi.com.example.org/devices/x/')), false);
});

test('active agent counters only, with no access to prompts, credentials or other session usage', () => {
  const state = {
    get 'kimi.auth'() { throw Error('auth'); },
    'kimi.sessions': {
      activeSessionId: 'a',
      sessions: [
        { id: 'b', get usage() { throw Error('other session'); } },
        { id: 'a', usage: { contextTokens: 42, contextLimit: 128 }, get lastPrompt() { throw Error('prompt'); } },
      ],
    },
    'kimi.agentStates': { bySession: { a: { main: { usage: { contextTokens: 121, contextLimit: 1000 } } } } },
  };
  assert.deepEqual(counters(state), { used: '121', max: '1,000', remaining: '879', percent: '13%' });
  delete state['kimi.agentStates'];
  assert.equal(counters(state).used, '42');
  state['kimi.sessions'].activeSessionId = 'missing';
  assert.equal(counters(state), null);
});

test('missing and malformed values never become a fabricated zero', () => {
  const read = (contextTokens, contextLimit) => counters({
    'kimi.sessions': { activeSessionId: 'a', sessions: [{ id: 'a', usage: { contextTokens, contextLimit } }] },
  });
  for (const n of [undefined, NaN, -1, Infinity, '42', 0]) assert.equal(read(n, 0), null);
  assert.equal(read(0, 100).percent, '0%');
  assert.equal(read(2, undefined).percent, '—');
  assert.equal(read(201, 200).remaining, '0');
  assert.equal(counters(null), null);
});

test('localized context ring preserves displayed precision', () => {
  for (const label of ['已用 32.5K · 剩余 95.5K / 128K (26%)', 'Used 32.5K · 95.5K left of 128K (26%)']) {
    assert.deepEqual(ring(label), { used: '32.5K', max: '128K', remaining: '95.5K', percent: '26%' });
  }
  for (const label of [null, '0 / 0', '已用 0 · 剩余 0 / 0 (0%)', 'Used 32K · 9K left of 41K (101%)']) {
    assert.equal(ring(label), null);
  }
});
