'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { KeepWarmEngine } = require('../src/keepwarm');

test('global stop cancels replays and invalidates delayed responses even after a quick restart', async () => {
  const getConfig = () => ({ minPrefixTokens: 1, intervalMinutes: 20, breakEvenFraction: 0.5 });
  const sent = [];
  let now = 1700000000000;
  const engine = new KeepWarmEngine({ getConfig, now: () => now,
    sendReplay: (s, raw, headers, signal) => new Promise(resolve => sent.push({ resolve, signal })) });
  function chat(key) {
    const body = { model: 'k3', prompt_cache_key: key, messages: [{ role: 'user', content: 'message' }] };
    const s = engine.observeRequest({ body, rawBody: Buffer.from(JSON.stringify(body)), headers: {}, path: '/messages' });
    engine.observeResponse(s, { promptTokens: 25000, cacheRead: 24000 });
    return s;
  }
  const a = chat('a'), b = chat('b');
  chat('c');
  now += 20 * 60000;
  const running = engine.tick();
  assert.equal(sent.length, 2);
  a.status = 'warming';
  engine.abortAll();
  assert.equal(engine.describe(a).state, 'paused');
  assert.ok(sent.every(r => r.signal.aborted));
  engine.stopById(b.id);
  assert.equal(engine.resumeById(b.id).error, 'paused');
  assert.equal(chat('c').nextHeartbeatAt, null);
  assert.equal(chat('d').nextHeartbeatAt, null);
  engine.resumeAll();
  sent[0].resolve({ status: 200, usage: { promptTokens: 25000, cacheRead: 24000 } });
  sent[1].resolve({ status: 503 });
  await running;
  assert.equal(sent.length, 2);
  assert.equal(a.nextHeartbeatAt, now);
  assert.equal(a.heartbeats, 0);
  assert.equal(b.stopReason, 'manual');
  assert.equal(b.nextHeartbeatAt, null);
  assert.equal(b.retryScheduled, false);
});

test('console removes old forecasts when the next account has insufficient history', () => {
  const js = fs.readFileSync(path.join(__dirname, '../src/ui.html'), 'utf8').split('<script>')[1].split('</script>')[0];
  new vm.Script(js);
  const nodes = {};
  const context = { $: id => nodes[id] ||= {}, renderForecastHistory() {} };
  vm.runInNewContext(js.slice(js.indexOf('function renderForecast(fp)'), js.indexOf('function minutesLabel(min)')), context);
  context.renderForecast({ ok: true, status: 'cutoff', fitSamples: 42, etaToCutoffMinutes: 0, windows: [{ id: '5h', fitSamples: 42 }] });
  assert.match(nodes.etaTip.textContent, /42 条/);
  context.renderForecast({ ok: true, learning: true, status: 'learning', fitSamples: 1, minSamples: 4,
    windows: [{ id: '5h', learning: true, fitSamples: 1, minSamples: 4 },
      { id: 'month_total', learning: true }, { id: 'month_code', learning: true }] });
  assert.match(nodes.etaText.textContent, /学习中.*1\/4/);
  assert.match(nodes.etaTip.textContent, /月总额度学习中.*月 Coding 额度学习中/s);
  assert.doesNotMatch(nodes.etaTip.textContent, /预计|单价|42 条/);
});

test('status summary keeps the learning state for every quota pool shown by the console', () => {
  const { Forecaster } = require('../src/forecast');
  const ids = ['5h', 'month_total', 'month_code'];
  const quota = { snapshot: () => ({ usedPercent: 12, windows: ids.map(id => ({ id, usedPercent: 12 })) }) };
  const forecaster = new Forecaster({ quota, getConfig: () => ({}) });
  const summary = forecaster.summary();
  assert.deepEqual(summary.windows.map(w => w.id), ids);
  assert.ok(summary.windows.every(w => w.learning && w.fitSamples === 0 && w.etaToFullMinutes === null));
  forecaster.close();
});
