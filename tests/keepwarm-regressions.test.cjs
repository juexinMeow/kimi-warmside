'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { KeepWarmEngine } = require('../src/keepwarm');
const { StateStore } = require('../src/persist');
const { FitStore } = require('../src/forecast');
const cfg = require('../config.json');
const good = { status: 200, usage: { promptTokens: 20000, cacheRead: 20000, outputTokens: 1 } };
const getConfig = () => cfg;
function add(engine, key) {
  const body = { model:'k3.1-pro', prompt_cache_key:key, messages:[{ role:'user', content:'x'.repeat(30000) }] };
  return engine.observeRequest({ body, rawBody:Buffer.from(JSON.stringify(body)), headers:{}, path:'/chat/completions' });
}

test('a bounded queue progresses around a stalled heartbeat, then pauses before admitting more work', async () => {
  let now = Date.now();
  const releases = [];
  const engine = new KeepWarmEngine({ getConfig, now: () => now,
    sendReplay: () => new Promise(resolve => releases.push(resolve)) });
  const s = add(engine, 'a');
  add(engine, 'b');
  add(engine, 'c');
  now += 20 * 60000;
  const running = engine.tick();
  assert.equal(releases.length, 2);
  assert.equal((await engine.pingById(s.id)).error, 'in_flight');
  engine.abortAll();
  assert.equal((await engine.pingById(s.id)).error, 'paused');
  for (const release of releases) release(good);
  await running;
  assert.equal(releases.length, 2);
  assert.equal(engine.totals.heartbeats, 2);
});

test('a late heartbeat cannot update a newly replaced, stopped or removed session', async () => {
  for (const action of ['replace', 'stop', 'remove']) {
    let release;
    const engine = new KeepWarmEngine({ getConfig, sendReplay: () => new Promise(resolve => { release = resolve; }) });
    const s = add(engine, 'a');
    const pending = engine.pingById(s.id);
    if (action === 'replace') add(engine, 'a');
    else if (action === 'stop') engine.stopById(s.id);
    else engine.removeById(s.id);
    release(good);
    assert.equal((await pending).error, 'superseded');
    assert.equal(s.cost, 0);
    assert.equal(s.heartbeats, 0);
    assert.equal(engine.totals.heartbeats, 1);
  }
});

test('state and fit writers recover from a directory collision and preserve the latest data', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kw-io-')), 'state');
  fs.writeFileSync(dir, 'occupied');
  const engine = new KeepWarmEngine({ getConfig });
  const state = new StateStore({ dir, getConfig, engine, limits:{ debounceMs:1, maxPayloadBytes:50 } });
  const fit = new FitStore({ dir, debounceMs:1 });
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  state.markDirty();
  fit.markDirty({ n:1 });
  await wait(100);
  for (const store of [state, fit]) {
    assert.ok(store.dirty && store.lastError && store.timer);
  }
  fs.unlinkSync(dir);
  const s = add(engine, 'latest');
  state.markDirty();
  fit.markDirty({ n:2 });
  for (let i = 0; i < 50 && (state.dirty || fit.dirty); i++) await wait(50);
  assert.equal(fit.load().n, 2);
  assert.equal(state.dirty, false);
  assert.equal(state.lastError, null);
  const restored = new KeepWarmEngine({ getConfig });
  new StateStore({ dir, getConfig, engine:restored }).load();
  const result = restored.describe(restored.sessions.get(s.id));
  assert.equal(result.nextHeartbeatAt, null);
  assert.equal(result.state, 'waiting_request');
  assert.equal(result.hasSnapshot, false);
  state.close();
  fit.close();
});

test('the console opens by hover, focus and touch click, preserves detail during polling and closes with Escape', () => {
  const vm = require('node:vm');
  const text = fs.readFileSync(path.join(__dirname, '../src/ui.html'), 'utf8').split('<script>')[1].split('</script>')[0];
  new vm.Script(text);
  const element = () => ({
    style:{}, addEventListener(name, cb) { this[name] = cb; },
    setAttribute(k,v) { this[k] = v; }, contains() { return false; },
    getBoundingClientRect() { return { bottom:50 }; },
  });
  const info = element(), badge = element(), detail = element(), document = element();
  const context = { window:element(), document, innerHeight:700, time:String,
    $: id => ({ forecastInfo:info, forecastBadge:badge, forecastDetail:detail })[id] };
  vm.runInNewContext(text.slice(text.indexOf('const forecastInfo ='), text.indexOf('function renderForecast(fp)')), context);
  const item = { badge:'用量高于本地预测', at:100, window:'5h', kind:'cut',
    detail:{ evidence:[{ startTs:10, endTs:100, actual:2, predicted:1, ratio:2 }] } };
  const fp = { events:[item], warnings:[item] };
  context.renderForecastHistory(fp);
  info.pointerenter({ pointerType:'mouse' });
  assert.equal(detail.hidden, false);
  assert.match(detail.textContent, /实测 2，预测 1，2 倍，偏差 \+100.0%/);
  info.pointerleave();
  assert.equal(detail.hidden, true);
  badge.focus();
  assert.equal(detail.hidden, false);
  document.keydown({ key:'Escape' });
  assert.equal(detail.hidden, true);
  badge.click();
  context.renderForecastHistory(fp);
  info.pointerleave();
  assert.equal(detail.hidden, false);
  document.pointerdown({ target:{} });
  assert.equal(detail.hidden, true);
  context.renderForecastHistory({ events:[item], warnings:[] });
  assert.equal(badge.textContent, '用量历史');
  context.renderForecastHistory({ warnings:[item] });
  assert.equal(badge.textContent, '用量历史');
});
