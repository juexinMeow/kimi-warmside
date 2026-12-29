'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { KeepWarmEngine } = require('../src/keepwarm');

const js = fs.readFileSync(path.join(__dirname, '../src/ui.html'), 'utf8').split('<script>')[1].split('</script>')[0];
const start = new Date(2026, 0, 1, 0, 59, 4).getTime();

function fixture() {
  const nodes = {};
  const document = { getElementById: id => nodes[id] ||= { dataset: {} } };
  const ui = { document };
  vm.runInNewContext([
    js.slice(0, js.indexOf('function countdown(')),
    js.match(/function hms\(ts\).*$/m)[0],
    js.slice(js.indexOf('const EVENT_PREVIEW'), js.indexOf('let statusGeneration')),
  ].join('\n'), ui);
  let now = start;
  const engine = new KeepWarmEngine({ getConfig: () => ({ intervalMinutes: 20, breakEvenFraction: 0.5 }), now: () => now });
  for (const id of ['a', 'b']) {
    engine.sessions.set(id, { id, title: '同名<&>', model: 'k3.1-pro', prefixTokens: 20000,
      status: 'warming', warmEnabled: true, cost: 0, heartbeats: 0, history: [], rawBody: Buffer.from('{}'), lastWarmAt: start });
  }
  return {
    engine,
    click(ms, id = 'a') { now = start + ms; engine.extendById(id); },
    items() { return Array.from(ui.buildEventItems(engine.events)); },
    render() { ui.renderEvents(engine.events); return nodes.events.innerHTML; },
  };
}

test('rapid extension changes show the last action and timestamp once across repeated polls', () => {
  const { click, engine, render } = fixture();
  for (const ms of [0, 2000, 2000, 5000, 5000]) click(ms);
  assert.equal(engine.events.length, 5);
  const original = structuredClone(engine.events);
  const html = render();
  assert.equal((html.match(/<li\b/g) || []).length, 1);
  assert.match(html, /00:59:09.*已延长「同名&lt;&amp;&gt;」的保温.*5 次/);
  assert.doesNotMatch(html, /取消延长/);
  assert.equal(render(), html);
  assert.deepEqual(engine.events, original);
  click(5000);
  assert.match(render(), /已取消延长.*6 次/);
});

test('extension groups use consecutive gaps and the inclusive ten-second boundary', () => {
  const { click, items } = fixture();
  for (const ms of [0, 10000, 20000, 30001]) click(ms);
  assert.deepEqual(items().map(i => [i.at, i.event.count]), [[start + 30001, 1], [start + 20000, 3]]);
});

test('an intervening session splits a burst even when both titles and timestamps match', () => {
  const { click, items } = fixture();
  for (const id of ['a', 'b', 'b', 'a']) click(0, id);
  assert.deepEqual(items().map(i => [i.event.sessionId, i.event.count]), [['a', 1], ['b', 2], ['a', 1]]);
});

test('alerts, errors, heartbeats and other state changes stay separate and interrupt a burst', () => {
  const { click, engine, items, render } = fixture();
  const session = engine.sessions.get('a');
  click(0);
  for (const type of ['heartbeat_error', 'cache_miss_warning', 'heartbeat', 'removed']) {
    engine.emit(type, session, type);
    click(1 + engine.events.length);
  }
  const rows = items();
  assert.equal(rows.length, 9);
  assert.equal(rows.filter(i => i.type === 'hb').length, 1);
  assert.equal(rows.filter(i => i.type === 'alert').length, 1);
  assert.match(render(), /ev-alert/);
});

test('the count includes pre-aggregated engine events exactly once', () => {
  const { click, engine, render } = fixture();
  click(0);
  engine.extendById('a', true);
  click(100);
  assert.deepEqual(engine.events.map(e => e.count), [1, 2]);
  assert.match(render(), /已取消延长.*3 次/);
});

test('global and per-session controls group independently and preserve automatic stops', () => {
  const { engine, click, items } = fixture();
  const session = engine.sessions.get('a');
  click(0);
  engine.toggleById('a', false);
  engine.toggleById('a', true);
  engine.stopById('a');
  assert.ok(engine.resumeById('a').ok);
  engine.stop(session, 'cache_expired', '缓存过期');
  engine.abortAll();
  engine.resumeAll();
  assert.deepEqual(items().map(i => [i.event.type, i.event.count]),
    [['resumed', 2], ['stopped', 1], ['enabled', 2], ['enabled', 2], ['extended', 1]]);
});
