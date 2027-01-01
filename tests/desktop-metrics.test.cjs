'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const {
  START_MARKER,
  END_MARKER,
  BACKUP_NAME,
  CORE_FILE,
  UI_FILE,
  PATCH_VERSION,
  INLINE_HOOK,
  install,
  uninstall,
  status,
  formatTtft,
  formatSpeed,
  formatContext,
  formatCacheRate,
} = require('../src/desktop-metrics');
const Core = require('../desktop-metrics/metrics-core');

const WHALE = '<!-- whale-quota:start --><script defer src="/whale-quota.js"></script><!-- whale-quota:end -->';
const MODULE_TAG = '<script type="module" crossorigin src="/assets/main-B_0gKMB3.js"></script>';

function makeHtml(nl = '\n') {
  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '  <head>',
    '    <meta charset="UTF-8">',
    '    <title>Kimi Code</title>',
    '    ' + WHALE,
    '  </head>',
    '  <body>',
    '    <div id="root"></div>',
    '    ' + MODULE_TAG,
    '  </body>',
    '</html>',
    '',
  ].join(nl).replace('</head>', '    ' + MODULE_TAG + nl + '  </head>');
}

function makeDist(nl = '\n') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-dm-test-'));
  fs.writeFileSync(path.join(dir, 'index.html'), makeHtml(nl), 'utf8');
  return dir;
}

test('fresh install injects block before module script and preserves whale-quota', t => {
  const dir = makeDist();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const st = install(dir);
  assert.equal(st.installed, true);
  assert.equal(st.blockCount, 1);
  assert.equal(st.version, PATCH_VERSION);
  assert.equal(st.whaleQuotaPresent, true);

  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const original = fs.readFileSync(path.join(dir, BACKUP_NAME), 'utf8');
  assert.equal(original, makeHtml('\n'));
  assert.ok(html.includes(WHALE));
  assert.ok(html.indexOf(START_MARKER) < html.indexOf('<script type="module"'));
  assert.ok(html.indexOf(START_MARKER) > html.indexOf(WHALE));
  assert.ok(fs.existsSync(path.join(dir, CORE_FILE)));
  assert.ok(fs.existsSync(path.join(dir, UI_FILE)));
});

test('repeated install is byte-identical and version upgrade only touches block', t => {
  const dir = makeDist();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  install(dir);
  const once = fs.readFileSync(path.join(dir, 'index.html'));
  install(dir);
  const twice = fs.readFileSync(path.join(dir, 'index.html'));
  assert.deepEqual(once, twice);

  install(dir, { version: '9.9.9-test' });
  const upgraded = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const onceStr = once.toString('utf8');
  const b1 = onceStr.indexOf(START_MARKER);
  const e1 = onceStr.indexOf(END_MARKER) + END_MARKER.length;
  const b2 = upgraded.indexOf(START_MARKER);
  const e2 = upgraded.indexOf(END_MARKER) + END_MARKER.length;
  assert.equal(upgraded.slice(0, b2), onceStr.slice(0, b1));
  assert.equal(upgraded.slice(e2), onceStr.slice(e1));
  assert.equal(status(dir).version, '9.9.9-test');
  assert.equal(status(dir).blockCount, 1);
});

test('uninstall restores exact original bytes and removes injected assets and backup', t => {
  const dir = makeDist();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  install(dir);
  uninstall(dir);
  const restored = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  assert.equal(restored, makeHtml('\n'));
  assert.ok(restored.includes(WHALE));
  assert.equal(fs.existsSync(path.join(dir, CORE_FILE)), false);
  assert.equal(fs.existsSync(path.join(dir, UI_FILE)), false);
  assert.equal(fs.existsSync(path.join(dir, BACKUP_NAME)), false);
  assert.equal(status(dir).installed, false);
});

test('CRLF line endings are preserved outside the marker block and after uninstall', t => {
  const dir = makeDist('\r\n');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  install(dir);
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const blockBody = html.slice(html.indexOf(START_MARKER), html.indexOf(END_MARKER) + END_MARKER.length);
  const outside = html.replace(blockBody, '');
  assert.equal(outside.replace(/\r\n/g, '').includes('\n'), false);

  uninstall(dir);
  const restored = fs.readFileSync(path.join(dir, 'index.html'), 'latin1');
  assert.equal(restored, makeHtml('\r\n'));
});

test('missing index.html, missing directory and CLI errors produce readable failures', t => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-dm-empty-'));
  t.after(() => fs.rmSync(emptyDir, { recursive: true, force: true }));
  assert.throws(() => install(emptyDir), /index\.html not found/);
  assert.throws(() => status(path.join(emptyDir, 'does-not-exist')), /dist directory not found/);

  const res = spawnSync(process.execPath, [
    path.join(__dirname, '..', 'src', 'desktop-metrics.js'),
    'install',
    '--dir',
    path.join(emptyDir, 'missing'),
  ], { encoding: 'utf8' });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Error: dist directory not found/);
});

test('formatter boundaries', () => {
  assert.equal(formatTtft(3500), '3.5s');
  assert.equal(formatTtft(0), '0.0s');
  assert.equal(formatTtft(null), '—');
  assert.equal(formatTtft(NaN), '—');
  assert.equal(formatTtft(-1), '—');

  assert.equal(formatSpeed(42.14), '42.1 tok/s');
  assert.equal(formatSpeed(0), '0.0 tok/s');
  assert.equal(formatSpeed(undefined), '— tok/s');
  assert.equal(formatSpeed(Infinity), '— tok/s');

  assert.equal(formatContext(999), '999');
  assert.equal(formatContext(0), '0');
  assert.equal(formatContext(26500), '26.5K');
  assert.equal(formatContext(1500000), '1.5M');
  assert.equal(formatContext(null), '—');
  assert.equal(formatContext(undefined), '—');

  assert.equal(formatCacheRate(99.38), '99.38%');
  assert.equal(formatCacheRate(99.376), '99.38%');
  assert.equal(formatCacheRate(0), '0.00%');
  assert.equal(formatCacheRate(null), '—');
});

test('tracker: TTFT from debug.timing and exact speed after step completion', () => {
  let now = 100000;
  const tr = Core.createTracker({ now: () => now });
  tr.handleFrame({ type: 'turn.started', turn: { turn_id: 't1', started_at: now } });
  tr.handleFrame({ type: 'turn.updated', turn_id: 't1', step: { index: 0, started_at: now } });
  now += 2000;
  tr.handleFrame({
    type: 'turn.updated',
    turn_id: 't1',
    step: {
      index: 0,
      started_at: 100000,
      ended_at: now + 10000,
      usage: { input_other: 10, output: 420, input_cache_read: 981, input_cache_creation: 9 },
      debug: { timing: { first_token_ms: 3500, stream_ms: 10000 }, provider: 'kimi', model: 'kimi-for-coding' },
    },
  });
  const s = tr.snapshot();
  assert.equal(s.ttftText, '3.5s');
  assert.equal(s.speedText, '42.0 tok/s');
  assert.equal(s.speedEstimated, false);
  assert.equal(s.provider, 'kimi');
  assert.equal(s.model, 'kimi-for-coding');
});

test('tracker: TTFT from client first frame, live estimated speed, context frame and usage fallback', () => {
  let now = 5000;
  const tr = Core.createTracker({ now: () => now });
  tr.handleFrame({ type: 'turn.started', turn: { turn_id: 't1', started_at: 4000 } });
  tr.handleFrame({ type: 'item.started', turn_id: 't1', item: { item_id: 'i1', type: 'assistant_message', step_index: 0, created_at: 5500 } });
  let s = tr.snapshot();
  assert.equal(s.ttftMs, 1500);
  assert.equal(s.speedText, '— tok/s');

  now = 6500;
  tr.handleFrame({ type: 'item.delta', turn_id: 't1', item_id: 'i1', field: 'text', delta: '你好世界 hello' });
  now = 7500;
  tr.handleFrame({ type: 'item.delta', turn_id: 't1', item_id: 'i1', field: 'text', delta: ' continued output text here' });
  now = 8500;
  s = tr.snapshot();
  assert.equal(s.speed, null);
  assert.equal(s.speedText, '— tok/s');
  assert.equal(s.speedEstimated, false);

  tr.handleFrame({ type: 'context', contextTokens: 26500, contextLimit: 200000 });
  s = tr.snapshot();
  assert.equal(s.contextText, '26.5K');
  assert.equal(s.contextTokens, 26500);

  const tr2 = Core.createTracker({ now: () => 1000 });
  tr2.handleFrame({ type: 'turn.updated', turn_id: 'x', step: { index: 0, started_at: 900, ended_at: 2000, usage: { input_other: 7, output: 10, input_cache_read: 1262, input_cache_creation: 0 } } });
  s = tr2.snapshot();
  assert.equal(s.contextTokens, 1269);
  assert.equal(s.cacheHitRate, Number(((1262 / 1269) * 100).toFixed(2)));
});

test('tracker: cache hit rate to 2 decimals, keepwarm fallback, missing data and turn reset', () => {
  let now = 10000;
  const tr = Core.createTracker({ now: () => now });
  assert.equal(tr.snapshot().speedText, '— tok/s');
  assert.equal(tr.snapshot().ttftText, '—');
  assert.equal(tr.snapshot().contextText, '—');
  assert.equal(tr.snapshot().cacheText, '—');

  tr.setExternalCacheRate(88.5);
  assert.equal(tr.snapshot().cacheText, '88.50%');
  assert.equal(tr.snapshot().cacheHitSource, 'keepwarm');

  tr.handleFrame({
    type: 'turn.updated',
    turn_id: 't1',
    step: {
      index: 0,
      started_at: 9000,
      ended_at: 12000,
      usage: { input_other: 20, output: 120, input_cache_read: 1580.8, input_cache_creation: 0 },
    },
  });
  assert.equal(tr.snapshot().cacheHitSource, 'usage');
  assert.equal(tr.snapshot().cacheText, tr.snapshot().cacheHitRate.toFixed(2) + '%');

  tr.handleFrame({
    type: 'turn.updated',
    turn_id: 't2',
    step: { index: 0, started_at: 15000, usage: { input_other: 62, output: 0, input_cache_read: 9938, input_cache_creation: 0 } },
  });
  assert.equal(tr.snapshot().cacheText, '99.38%');

  tr.handleFrame({ type: 'turn.started', turn: { turn_id: 't3', started_at: 20000 } });
  const s = tr.snapshot();
  assert.equal(s.ttftMs, null);
  assert.equal(s.ttftText, '—');
  assert.equal(s.speedText, '— tok/s');
  assert.equal(s.cacheText, '88.50%');
  assert.equal(s.cacheHitSource, 'keepwarm');

  tr.handleFrame({ type: 'turn.ended', turn: { usage: { input_other: 3, output: 0, input_cache_read: 997, input_cache_creation: 0 } } });
  assert.equal(tr.snapshot().cacheText, Number(((997 / 1000) * 100).toFixed(2)).toFixed(2) + '%');
  assert.equal(tr.snapshot().cacheHitRate.toFixed(2), '99.70');
});

test('tracker: out-of-order, duplicate and malformed frames never throw', () => {
  const tr = Core.createTracker();
  const frames = [
    null, undefined, 42, 'str', {}, { type: 'unknown' },
    { type: 'item.delta' },
    { type: 'item.delta', delta: 123, field: 'text' },
    { type: 'item.ended' },
    { type: 'turn.updated', step: null },
    { type: 'turn.updated', step: { index: 3 } },
    { type: 'item.started', item: { type: 'tool_call', created_at: 'not-a-date' } },
    { type: 'context', context_tokens: 'bad', max_context_tokens: -5 },
    { type: 'agent' },
    { type: 'turn.ended', turn: {} },
    { type: 'turn.ended' },
  ];
  for (const f of frames) {
    assert.doesNotThrow(() => tr.handleFrame(f));
  }
  const s = tr.snapshot();
  assert.equal(typeof s.text, 'string');
});

test('tracker: long tool execution stays out of the generation window', () => {
  let now = 100000;
  const tr = Core.createTracker({ now: () => now });

  tr.handleFrame({ type: 'turn.started', turn: { turn_id: 't1', started_at: now } });
  tr.handleFrame({ type: 'item.started', item: { item_id: 'a1', type: 'assistant_message', step_index: 1, created_at: now } });
  for (let i = 0; i < 12; i += 1) {
    now += 100;
    tr.handleFrame({ type: 'item.delta', item_id: 'a1', field: 'text', delta: 'streaming answer text ' });
  }
  now += 100;
  tr.handleFrame({ type: 'item.ended', item: { item_id: 'a1', type: 'assistant_message', ended_at: now } });

  // tool_call arguments stream briefly, then the tool runs for ten seconds.
  tr.handleFrame({ type: 'item.started', item: { item_id: 'c1', type: 'tool_call', step_index: 1, created_at: now } });
  for (let i = 0; i < 8; i += 1) {
    now += 100;
    tr.handleFrame({ type: 'item.delta', item_id: 'c1', field: 'input_text', delta: '{"path":"src/index.js"}' });
  }
  now += 100;
  tr.handleFrame({ type: 'item.updated', item_id: 'c1', set: { stage: 'executing' } });
  now += 10000;
  tr.handleFrame({ type: 'item.delta', item_id: 'c1', field: 'output', delta: 'x'.repeat(4000) });
  tr.handleFrame({ type: 'item.ended', item: { item_id: 'c1', type: 'tool_call', ended_at: now } });

  const s = tr.snapshot();
  // Generation spans cover roughly 1.3s of streaming plus the 8 argument
  // deltas, and exclude the ten second tool run.
  assert.equal(s.speed, null, 'no live estimated speed before usage arrives');

  now += 100;
  tr.handleFrame({
    type: 'turn.updated',
    turn_id: 't1',
    step: { index: 1, started_at: 100000, ended_at: now, usage: { input_other: 100, output: 300, input_cache_read: 0, input_cache_creation: 0 } },
  });
  const settled = tr.snapshot();
  assert.equal(settled.speedEstimated, false);
  assert.ok(settled.speed > 20, 'settled speed stays above the tool-diluted value: ' + settled.speedText);
});

test('tracker: tool output deltas never enter estimated tokens or live speed', () => {
  let now = 200000;
  const tr = Core.createTracker({ now: () => now });
  tr.handleFrame({ type: 'turn.started', turn: { turn_id: 't2', started_at: now } });

  tr.handleFrame({ type: 'item.started', item: { item_id: 'tool-1', type: 'tool_call', step_index: 1, created_at: now } });
  for (let i = 0; i < 6; i += 1) {
    now += 100;
    tr.handleFrame({ type: 'item.delta', item_id: 'tool-1', field: 'input_text', delta: '{"command":"npm test"}' });
  }
  now += 100;
  tr.handleFrame({ type: 'item.updated', item_id: 'tool-1', set: { stage: 'executing' } });

  for (let i = 0; i < 20; i += 1) {
    now += 50;
    tr.handleFrame({ type: 'item.delta', item_id: 'tool-1', field: 'output', delta: 'stdout line with lots of text '.repeat(20) });
  }

  const live = tr.snapshot();
  assert.equal(live.streaming, false, 'tool output does not keep the stream alive');

  tr.handleFrame({ type: 'turn.updated', turn_id: 't2', step: { index: 1, started_at: 200000, ended_at: now } });
  const s = tr.snapshot();
  assert.equal(s.details.outputTokens, null);
  // Without usage.output, speed stays unsettled rather than emitting a noisy text estimate.
  assert.equal(s.speed, null);
  assert.equal(s.speedEstimated, false);
});

test('tracker: buffered first packet cannot produce a several-hundred tok/s spike', () => {
  let now = 300000;
  const tr = Core.createTracker({ now: () => now });
  tr.handleFrame({ type: 'turn.started', turn: { turn_id: 't3', started_at: now } });
  tr.handleFrame({ type: 'item.started', item: { item_id: 'm1', type: 'assistant_message', step_index: 1, created_at: now } });

  // A large buffered burst arrives inside 40ms.
  now += 2000;
  tr.handleFrame({ type: 'item.delta', item_id: 'm1', field: 'text', delta: 'A'.repeat(600) });
  now += 20;
  tr.handleFrame({ type: 'item.delta', item_id: 'm1', field: 'text', delta: 'B'.repeat(600) });

  let s = tr.snapshot();
  assert.equal(s.speed, null, 'no estimate under the minimum generation window');

  // Steady streaming continues for several seconds, so a sane estimate appears.
  for (let i = 0; i < 80; i += 1) {
    now += 100;
    tr.handleFrame({ type: 'item.delta', item_id: 'm1', field: 'text', delta: 'C'.repeat(40) });
  }
  s = tr.snapshot();
  assert.equal(s.speed, null, 'no live estimated speed before usage arrives');

  now += 100;
  tr.handleFrame({ type: 'item.ended', item: { item_id: 'm1', type: 'assistant_message', ended_at: now } });
  tr.handleFrame({
    type: 'turn.updated',
    turn_id: 't3',
    step: { index: 1, started_at: 300000, ended_at: now, usage: { input_other: 50, output: 900, input_cache_read: 0, input_cache_creation: 0 } },
  });
  s = tr.snapshot();
  assert.equal(s.details.outputTokens, 900);
  assert.equal(s.speedEstimated, false);
  assert.ok(s.speed > 0 && s.speed < 200, 'settled usage-based speed is sane: ' + s.speedText);
});

test('tracker: usage.output pairs with its own step window, and turn totals pair with turn generation', () => {
  let now = 400000;
  const tr = Core.createTracker({ now: () => now });
  tr.handleFrame({ type: 'turn.started', turn: { turn_id: 't4', started_at: now } });
  tr.handleFrame({ type: 'turn.updated', turn_id: 't4', step: { index: 1, started_at: now } });

  // Step 1: 2s of decode, no usage yet, followed by a 10s tool run.
  now += 300;
  tr.handleFrame({ type: 'item.started', item: { item_id: 's1a', type: 'assistant_message', step_index: 1, created_at: now } });
  for (let i = 0; i < 20; i += 1) {
    now += 100;
    tr.handleFrame({ type: 'item.delta', item_id: 's1a', field: 'text', delta: 'assistant text chunk ' });
  }
  tr.handleFrame({ type: 'item.ended', item: { item_id: 's1a', type: 'assistant_message', ended_at: now } });
  tr.handleFrame({ type: 'item.started', item: { item_id: 's1t', type: 'tool_call', step_index: 1, created_at: now } });
  for (let i = 0; i < 5; i += 1) {
    now += 100;
    tr.handleFrame({ type: 'item.delta', item_id: 's1t', field: 'input_text', delta: '{"query":"grep"}' });
  }
  now += 10000;
  tr.handleFrame({ type: 'item.ended', item: { item_id: 's1t', type: 'tool_call', ended_at: now } });

  const step1End = now;
  tr.handleFrame({
    type: 'turn.updated',
    turn_id: 't4',
    step: {
      index: 1,
      started_at: 400000,
      ended_at: step1End,
      usage: { input_other: 40, output: 200, input_cache_read: 0, input_cache_creation: 0 },
      debug: { timing: { stream_ms: 2500 } },
    },
  });
  const step1 = tr.snapshot();
  assert.equal(step1.details.outputTokens, 200);
  assert.equal(step1.speedText, '80.0 tok/s');

  // Step 2: another decode burst with its own usage.
  now += 500;
  tr.handleFrame({ type: 'turn.updated', turn_id: 't4', step: { index: 2, started_at: now } });
  tr.handleFrame({ type: 'item.started', item: { item_id: 's2a', type: 'assistant_message', step_index: 2, created_at: now } });
  for (let i = 0; i < 15; i += 1) {
    now += 100;
    tr.handleFrame({ type: 'item.delta', item_id: 's2a', field: 'text', delta: 'second step answer text' });
  }
  tr.handleFrame({ type: 'item.ended', item: { item_id: 's2a', type: 'assistant_message', ended_at: now } });
  tr.handleFrame({
    type: 'turn.updated',
    turn_id: 't4',
    step: {
      index: 2,
      started_at: now - 1500,
      ended_at: now,
      usage: { input_other: 60, output: 100, input_cache_read: 0, input_cache_creation: 0 },
      debug: { timing: { stream_ms: 1000 } },
    },
  });
  const step2 = tr.snapshot();
  assert.equal(step2.details.outputTokens, 100);
  assert.equal(step2.speedText, '100.0 tok/s');

  // The turn total covers 300 output tokens over 3.5s of decode, while the
  // wall clock spans roughly 14s including the tool run.
  tr.handleFrame({
    type: 'turn.ended',
    turn: {
      turn_id: 't4',
      ended_at: now,
      usage: { input_other: 100, output: 300, input_cache_read: 0, input_cache_creation: 0 },
    },
  });
  const turn = tr.snapshot();
  assert.equal(turn.details.outputTokens, 300);
  assert.equal(turn.speedText, '85.7 tok/s');
  assert.equal(turn.speedEstimated, false);
});

test('tracker: tool_result items and output fields never add tokens or generation time', () => {
  let now = 500000;
  const tr = Core.createTracker({ now: () => now });
  tr.handleFrame({ type: 'turn.started', turn: { turn_id: 't5', started_at: now } });
  tr.handleFrame({ type: 'item.started', item: { item_id: 'r1', type: 'tool_result', step_index: 1, created_at: now } });
  for (let i = 0; i < 10; i += 1) {
    now += 100;
    tr.handleFrame({ type: 'item.delta', item_id: 'r1', field: 'text', delta: 'tool stdout that must be ignored '.repeat(10) });
  }
  tr.handleFrame({ type: 'item.ended', item: { item_id: 'r1', type: 'tool_result', ended_at: now } });
  tr.handleFrame({ type: 'turn.updated', turn_id: 't5', step: { index: 1, started_at: 500000, ended_at: now } });

  const s = tr.snapshot();
  assert.equal(s.speed, null, 'no speed from tool_result text: ' + s.speedText);
  assert.equal(s.details.outputTokens, null);
});

class StubElement {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.style = {};
    this.attributes = {};
    this.listeners = {};
    this.className = '';
    this.id = '';
    this.type = '';
    this.checked = false;
    this._text = '';
  }

  get parentElement() { return this.parentNode; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx > 0 ? this.parentNode.children[idx - 1] : null;
  }
  get firstElementChild() { return this.firstChild; }
  get firstChild() { return this.children[0] || null; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() {
    if (!this.children.length) return this._text;
    return this._text + this.children.map(c => c.textContent).join('');
  }

  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  insertBefore(child, ref) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
    return child;
  }

  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }
  removeEventListener() {}
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getBoundingClientRect() { return { left: 10, top: 300, right: 400, bottom: 324 }; }
}

function createDomStub() {
  const doc = {
    readyState: 'complete',
    createElement: tag => new StubElement(tag, doc),
    addEventListener: () => {},
    querySelectorAll: sel => {
      const cls = sel.startsWith('.') ? sel.slice(1) : sel;
      const out = [];
      const walk = node => {
        for (const c of node.children) {
          if (c.className.split(/\s+/).includes(cls)) out.push(c);
          walk(c);
        }
      };
      walk(doc.documentElement);
      return out;
    },
    querySelector: sel => doc.querySelectorAll(sel)[0] || null,
    getElementById: id => {
      let found = null;
      const walk = node => {
        for (const c of node.children) {
          if (c.id === id) found = c;
          walk(c);
        }
      };
      walk(doc.documentElement);
      return found;
    },
  };
  doc.documentElement = new StubElement('html', doc);
  doc.head = new StubElement('head', doc);
  doc.body = new StubElement('body', doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  return doc;
}

test('runtime scripts parse as JavaScript and UI inserts row after .composer-card and updates on frames', () => {
  const coreSrc = fs.readFileSync(path.join(__dirname, '..', 'desktop-metrics', 'metrics-core.js'), 'utf8');
  const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'desktop-metrics', 'metrics-ui.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(coreSrc));
  assert.doesNotThrow(() => new vm.Script(uiSrc));

  const doc = createDomStub();
  const composer = doc.createElement('div');
  composer.className = 'composer';
  const card = doc.createElement('div');
  card.className = 'composer-card';
  const after = doc.createElement('div');
  after.className = 'usage-ring';
  composer.appendChild(card);
  composer.appendChild(after);
  doc.body.appendChild(composer);

  const store = new Map();
  const socketInstances = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      socketInstances.push(this);
    }
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    }
    emit(type, data) {
      for (const fn of this.listeners[type] || []) fn({ data });
    }
  }

  const sandbox = {
    __KIMI_KW_UI_NO_AUTOINIT: true,
    window: null,
    self: null,
    document: doc,
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) },
    WebSocket: FakeWebSocket,
    MutationObserver: class { constructor() {} observe() {} },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    Promise,
    console,
    Proxy,
    JSON,
    Date,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.fetch = () => Promise.reject(new Error('offline'));
  vm.runInNewContext(coreSrc, sandbox);
  vm.runInNewContext(uiSrc, sandbox);

  const ctrl = sandbox.KimiKeepWarmMetricsUI.init({ window: sandbox, fetch: sandbox.fetch });
  assert.ok(ctrl, 'ui controller created');
  assert.equal(card.nextSibling, ctrl.row);
  assert.equal(ctrl.row.nextSibling, after);
  assert.equal(ctrl.row.parentNode, composer);

  assert.match(ctrl.row.textContent, /— tok\/s/);
  const ws = new sandbox.WebSocket('ws://127.0.0.1:1/api/v1/ws');
  assert.ok(ws instanceof FakeWebSocket);
  assert.equal(socketInstances.length, 1);
  ws.emit('message', JSON.stringify({ type: 'turn.started', turn: { turn_id: 't1', started_at: Date.now() } }));
  ws.emit('message', JSON.stringify({ type: 'turn.updated', turn_id: 't1', step: { index: 0, started_at: Date.now(), ended_at: Date.now() + 5000, usage: { input_other: 20, output: 210, input_cache_read: 9958, input_cache_creation: 0 }, debug: { timing: { first_token_ms: 3500, stream_ms: 5000 } } } }));

  assert.match(ctrl.row.textContent, /首字耗时 3\.5s/);
  assert.match(ctrl.row.textContent, /42\.0 tok\/s/);
  assert.match(ctrl.row.textContent, /99\.80%/);

  composer.insertBefore(ctrl.row, card);
  ctrl.mount();
  assert.equal(card.nextSibling, ctrl.row);
  ctrl.destroy();
  assert.equal(ctrl.row.parentNode, null);
});

function setupUi(options = {}) {
  const doc = createDomStub();
  const composer = doc.createElement('div');
  composer.className = 'composer';
  const card = doc.createElement('div');
  card.className = 'composer-card';
  composer.appendChild(card);
  doc.body.appendChild(composer);

  if (options.emptyClass) {
    const empty = doc.createElement('div');
    empty.className = options.emptyClass;
    doc.body.appendChild(empty);
  }

  const socketInstances = [];
  const intervals = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      this.sent = [];
      socketInstances.push(this);
    }
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    }
    emit(type, data) {
      for (const fn of this.listeners[type] || []) fn({ data });
    }
    send(data) {
      this.sent.push(data);
    }
  }

  const fetchImpl = options.fetch || (() => Promise.reject(new Error('offline')));
  const sandbox = {
    __KIMI_KW_UI_NO_AUTOINIT: true,
    location: options.location,
    window: null,
    self: null,
    document: doc,
    localStorage: { getItem: () => null, setItem: () => {} },
    WebSocket: FakeWebSocket,
    MutationObserver: class { constructor() {} observe() {} disconnect() {} },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: fn => { intervals.push(fn); return intervals.length; },
    clearInterval: () => {},
    Promise,
    console,
    Proxy,
    JSON,
    Date,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.fetch = (...args) => fetchImpl(...args);

  const coreSrc = fs.readFileSync(path.join(__dirname, '..', 'desktop-metrics', 'metrics-core.js'), 'utf8');
  const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'desktop-metrics', 'metrics-ui.js'), 'utf8');
  vm.runInNewContext(coreSrc, sandbox);
  vm.runInNewContext(uiSrc, sandbox);

  const ctrl = sandbox.KimiKeepWarmMetricsUI.init({ window: sandbox, fetch: sandbox.fetch });
  return { doc, composer, card, ctrl, sandbox, socketInstances, intervals };
}

function flushMicrotasks() {
  return new Promise(resolve => setImmediate(resolve));
}

test('inline hook is single-line, idempotent and taps ws.send subscribe/unsubscribe', t => {
  assert.doesNotThrow(() => new vm.Script(INLINE_HOOK));
  assert.equal(INLINE_HOOK.includes('\n'), false);

  const dir = makeDist();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  install(dir);
  install(dir);
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const m = html.match(/<script>(\(function\(\)\{[\s\S]*?\}\)\(\));<\/script>/);
  assert.ok(m, 'inline hook script present in installed html');
  assert.doesNotThrow(() => new vm.Script(m[1]));

  const sent = [];
  class FakeWS {
    constructor() { this.listeners = {}; }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    send(data) { sent.push(data); return 'sent'; }
  }
  const win = { WebSocket: FakeWS };
  const ctx = vm.createContext({ window: win, Proxy, JSON });
  vm.runInContext(INLINE_HOOK, ctx);
  const firstProxy = win.WebSocket;
  vm.runInContext(INLINE_HOOK, ctx);
  assert.equal(win.WebSocket, firstProxy, 'hook stays idempotent on window');

  const frames = [];
  win.__kimiKeepWarmMetrics.on(f => frames.push(f));
  const ws = new win.WebSocket('ws://local/api/v1/ws');
  assert.equal(ws.send(JSON.stringify({ type: 'subscribe', session_id: 's1', agent_ids: ['a'] })), 'sent');
  ws.send(JSON.stringify({ type: 'unsubscribe', session_id: 's1' }));
  ws.send(JSON.stringify({ type: 'ping' }));
  ws.send('not-json');
  assert.equal(sent.length, 4);
  assert.deepEqual(JSON.parse(JSON.stringify(frames.slice(0, 2))), [
    { type: 'kw.session', action: 'subscribe', session_id: 's1' },
    { type: 'kw.session', action: 'unsubscribe', session_id: 's1' },
  ]);
  assert.equal(frames.length, 2);
});

test('metrics settings reuse the late-mounted sidebar SVG and align the popup to the button', t => {
  const { ctrl, doc } = setupUi();
  t.after(() => ctrl.destroy());
  const gear = ctrl.row.children[1];
  assert.equal(gear.textContent, '设置');
  const query = doc.querySelector;
  const source = { cloneNode: deep => {
    assert.equal(deep, true);
    return doc.createElement('svg');
  } };
  doc.querySelector = sel => sel === '.side-footer-settings svg' ? source : query(sel);
  ctrl.mount();
  const icon = gear.firstChild;
  assert.equal(icon.tagName, 'SVG');
  assert.equal(icon.attributes['aria-hidden'], 'true');
  assert.equal(icon.attributes.focusable, 'false');
  ctrl.mount();
  assert.equal(gear.firstChild, icon);
  const create = doc.createElement;
  doc.createElement = tag => Object.assign(create(tag), { offsetWidth: 210, offsetHeight: 180 });
  const click = () => gear.listeners.click.forEach(fn => fn({ stopPropagation() {} }));
  click();
  assert.equal(gear.attributes['aria-expanded'], 'true');
  const pop = doc.querySelector('.kw-metrics-settings');
  assert.equal(pop.style.left, '190px');
  assert.equal(pop.style.top, '114px');
  click();
  assert.equal(gear.attributes['aria-expanded'], 'false');
  assert.equal(pop.parentNode, null);
});

test('Chinese labels cover settings, gear, detail rows, inline segments and tooltip', t => {
  const { doc, ctrl, sandbox } = setupUi();
  t.after(() => ctrl.destroy());

  const gear = ctrl.row.children[1];
  assert.equal(gear.title, '指标栏设置');
  assert.equal(gear.attributes['aria-label'], '指标栏设置');

  gear.listeners.click.forEach(fn => fn({ stopPropagation() {} }));
  const settings = doc.body.children.find(el => el.className.includes('kw-metrics-settings'));
  assert.ok(settings);
  assert.deepEqual(settings.children.map(lab => lab.textContent), [
    '显示底部指标栏',
    '首字耗时（TTFT）',
    '输出速度（tok/s）',
    '上下文用量',
    '缓存命中率',
  ]);
  const settingsText = settings.textContent;
  for (const stale of ['Enable metrics row', 'time to first token', 'Streaming speed', 'Context usage', 'Cache hit rate']) {
    assert.equal(settingsText.includes(stale), false);
  }

  const enabledCb = settings.children[0].children[0];
  enabledCb.checked = false;
  enabledCb.listeners.change.forEach(fn => fn());
  assert.equal(gear.title, '指标已关闭 · 点击启用');
  assert.equal(gear.attributes['aria-label'], '指标栏设置');
  enabledCb.checked = true;
  enabledCb.listeners.change.forEach(fn => fn());
  assert.equal(gear.title, '指标栏设置');

  gear.listeners.click.forEach(fn => fn({ stopPropagation() {} }));
  const ws = new sandbox.WebSocket('ws://local/api/v1/ws');
  ws.emit('message', JSON.stringify({ type: 'turn.updated', session_id: 'zh-session', step: { index: 0, started_at: 1000, ended_at: 6000, usage: { input_other: 20, output: 210, input_cache_read: 9980, input_cache_creation: 0 }, debug: { timing: { first_token_ms: 3500, stream_ms: 5000 } } } }));
  assert.match(ctrl.row.textContent, /首字耗时 3\.5s/);
  assert.match(ctrl.row.textContent, /42\.0 tok\/s/);
  assert.match(ctrl.row.textContent, /上下文 10\.0K/);
  assert.match(ctrl.row.textContent, /缓存命中 99\.80%/);
  assert.match(ctrl.row.title, /^首字 3\.5s · 42\.0 tok\/s · 上下文 10\.0K · 缓存命中 99\.80%$/);

  ctrl.row.listeners.mouseenter.forEach(fn => fn());
  const detail = doc.body.children.find(el => el.className.includes('kw-metrics-detail'));
  assert.ok(detail);
  assert.deepEqual(detail.children.map(r => r.children[0].textContent), [
    '首字耗时',
    '输出速度',
    '新输入 Token',
    '输出 Token',
    '缓存命中读',
    '缓存写入',
    '缓存命中率',
    '上下文',
    '窗口上限',
    '模型',
  ]);
  assert.equal(detail.children[6].children[1].textContent, '99.80%（实测）');
  const allText = settingsText + ctrl.row.title + ctrl.row.textContent + detail.children.map(r => r.textContent).join(' ');
  for (const stale of ['First token', 'Output speed', 'Input tokens', 'Cache hit', 'Window limit', '(est.)', '(usage)']) {
    assert.equal(allText.includes(stale), false);
  }
});

test('row hides on empty markers and on subscribed session before its first data frame', async t => {
  const emptyFetch = () => Promise.resolve({ json: () => Promise.resolve({ mainCacheHitRate: 88.5 }) });
  const { doc, ctrl, sandbox, intervals } = setupUi({ emptyClass: 'empty-composer', fetch: emptyFetch });
  t.after(() => ctrl.destroy());

  assert.equal(ctrl.row.style.display, 'none');
  const emptyEl = doc.querySelector('.empty-composer');
  emptyEl.parentNode.removeChild(emptyEl);
  ctrl.render();
  assert.equal(ctrl.row.style.display, 'flex');

  const ws = new sandbox.WebSocket('ws://local/api/v1/ws');
  ws.send(JSON.stringify({ type: 'subscribe', request_id: 'r1', session_id: 's-new', agent_ids: ['a'] }));
  assert.equal(ctrl.row.style.display, 'none');
  assert.equal(ctrl.row.textContent.includes('10.0K'), false);

  intervals[0]();
  await flushMicrotasks();
  await flushMicrotasks();

  ws.emit('message', JSON.stringify({ type: 'context', session_id: 's-new', contextTokens: 22200, contextLimit: 200000 }));
  assert.notEqual(ctrl.row.style.display, 'none');
  assert.match(ctrl.row.textContent, /上下文 22\.2K/);
  assert.match(ctrl.row.textContent, /全局命中 88\.50%/);

  const chatEmpty = doc.createElement('div');
  chatEmpty.className = 'chat-empty';
  doc.body.appendChild(chatEmpty);
  ctrl.render();
  assert.equal(ctrl.row.style.display, 'none');
  chatEmpty.parentNode.removeChild(chatEmpty);
  ctrl.render();
  assert.notEqual(ctrl.row.style.display, 'none');
});

test('the current main session takes precedence over the global rate, including an explicit zero', async t => {
  let rate = 87;
  const { ctrl, sandbox, intervals, doc } = setupUi({
    fetch: async () => ({ json: async () => ({ mainCacheHitRate: rate }) }),
  });
  t.after(() => ctrl.destroy());
  await flushMicrotasks();
  const ws = new sandbox.WebSocket('ws://local/api/v1/ws');
  const send = frame => ws.emit('message', JSON.stringify(frame));
  send({ type: 'context', session_id: 'first', context_tokens: 20 });
  assert.match(ctrl.row.title, /全局命中 87\.00%/);
  ctrl.row.listeners.mouseenter.forEach(fn => fn());
  const detail = doc.body.children.find(el => el.className.includes('kw-metrics-detail'));
  assert.equal(detail.children[6].textContent, '全局命中87.00%（保温代理）');
  send({ type: 'turns', session_id: 'first', agent_id: 'main', turns: [{
    status: 'ended', kind: 'agent', usage: { input_other: 20, input_cache_read: 0, input_cache_creation: 80 },
  }] });
  assert.match(ctrl.row.title, /缓存命中 0\.00%/);
  assert.doesNotMatch(ctrl.row.textContent, /全局命中/);
  ws.send(JSON.stringify({ type: 'subscribe', session_id: 'second' }));
  send({ type: 'context', session_id: 'second', context_tokens: 32 });
  assert.match(ctrl.row.textContent, /全局命中 87\.00%/);
  rate = null;
  intervals[0]();
  await flushMicrotasks();
  assert.match(ctrl.row.textContent, /缓存命中 —/);
  ws.send(JSON.stringify({ type: 'subscribe', session_id: 'first' }));
  assert.match(ctrl.row.textContent, /缓存命中 0\.00%/);
});

test('missing and unreliable counters cannot turn into a measured cache miss', () => {
  const usage = { input_other: 12, input_cache_read: 3, input_cache_creation: 5 };
  for (const patch of [
    { input_cache_read: undefined }, { input_other: undefined }, { input_cache_creation: undefined },
    { input_cache_read: -1 }, { source: 'estimated' }, { source: 'partial' }, { cacheReported: false },
  ]) {
    const tr = Core.createTracker();
    const snap = tr.handleFrame({ type: 'turn.ended', turn: { usage: { ...usage, ...patch } } });
    assert.equal(snap.cacheText, '—');
    assert.equal(snap.cacheHitSource, null);
  }
});

test('remote renderer follows the selected main session and never polls the phone loopback', t => {
  let requests = 0;
  const { ctrl, sandbox, doc, card } = setupUi({
    location: { origin: 'https://code-rc.kimi.com', pathname: '/devices/abc/' },
    fetch: async () => { requests++; },
  });
  t.after(() => ctrl.destroy());
  const app = doc.createElement('div');
  app.id = 'app';
  const sessions = { activeSessionId: 'a' };
  const state = { 'kimi.sessions': sessions };
  app.__vue_app__ = { config: { globalProperties: { $pinia: { state: { value: state } } } } };
  doc.body.appendChild(app);
  const ws = new sandbox.WebSocket('wss://code-rc.kimi.com/devices/abc/api/v1/ws');
  const send = frame => ws.emit('message', JSON.stringify(frame));
  send({ type: 'turns', session_id: 'a', agent_id: 'main', turns: [{
    status: 'ended', kind: 'agent', usage: { input_other: 10, input_cache_read: 70, input_cache_creation: 20 },
  }] });
  send({ type: 'context', session_id: 'a', agent_id: 'main', context_tokens: 42 });
  ws.send(JSON.stringify({ type: 'subscribe', session_id: 'b' }));
  send({ type: 'context', session_id: 'b', agent_id: 'main', context_tokens: 78 });
  send({ type: 'context', session_id: 'a', agent_id: 'sub', context_tokens: 999 });
  assert.equal(requests, 0);
  assert.equal(card.nextSibling, ctrl.row);
  assert.match(ctrl.row.textContent, /上下文 42 · 缓存命中 70\.00%/);
  sessions.activeSessionId = 'b';
  ctrl.mount();
  assert.match(ctrl.row.textContent, /上下文 78 · 缓存命中 —/);
  sessions.activeSessionId = undefined;
  ctrl.mount();
  assert.doesNotMatch(ctrl.row.textContent, /78|70\.00%/);
});

test('session switching isolates trackers, updates passive sessions without stealing focus', t => {
  const { ctrl, sandbox } = setupUi();
  t.after(() => ctrl.destroy());
  const ws = new sandbox.WebSocket('ws://local/api/v1/ws');
  const usageA = { input_other: 20, output: 210, input_cache_read: 9980, input_cache_creation: 0 };

  ws.emit('message', JSON.stringify({ type: 'turn.updated', session_id: 'A', step: { index: 0, started_at: 1000, ended_at: 6000, usage: usageA, debug: { timing: { first_token_ms: 3500, stream_ms: 5000 } } } }));
  assert.notEqual(ctrl.row.style.display, 'none');
  assert.match(ctrl.row.textContent, /上下文 10\.0K/);

  ws.send(JSON.stringify({ type: 'subscribe', session_id: 'B', agent_ids: ['a'] }));
  assert.equal(ctrl.row.style.display, 'none');
  assert.equal(ctrl.row.textContent.includes('10.0K'), false);
  assert.equal(ctrl.row.textContent.includes('99.80%'), false);

  ws.emit('message', JSON.stringify({ type: 'context', session_id: 'B', contextTokens: 22200, contextLimit: 200000 }));
  assert.notEqual(ctrl.row.style.display, 'none');
  assert.match(ctrl.row.textContent, /上下文 22\.2K/);
  assert.equal(ctrl.row.textContent.includes('99.80%'), false);

  ws.emit('message', JSON.stringify({ type: 'context', session_id: 'A', contextTokens: 33300, contextLimit: 200000 }));
  assert.match(ctrl.row.textContent, /上下文 22\.2K/);
  assert.equal(ctrl.row.textContent.includes('33.3K'), false);

  ws.send(JSON.stringify({ type: 'subscribe', session_id: 'A', agent_ids: ['a'] }));
  assert.notEqual(ctrl.row.style.display, 'none');
  assert.match(ctrl.row.textContent, /上下文 33\.3K/);
  assert.match(ctrl.row.textContent, /缓存命中 99\.80%/);
});

test('tracker: retains previous measured speed and TTFT while next step streams without usage', () => {
  let now = 600000;
  const tr = Core.createTracker({ now: () => now });
  tr.handleFrame({ type: 'turn.started', turn: { turn_id: 't_keep1', started_at: now } });
  tr.handleFrame({
    type: 'turn.updated',
    turn_id: 't_keep1',
    step: {
      index: 1,
      started_at: now,
      ended_at: now + 5000,
      debug: { timing: { first_token_ms: 2400, stream_ms: 2000 } },
      usage: { input_other: 100, output: 160, input_cache_read: 0, input_cache_creation: 0 },
    },
  });
  let s = tr.snapshot();
  assert.equal(s.ttftText, '2.4s');
  assert.equal(s.speedText, '80.0 tok/s');
  assert.equal(s.speedEstimated, false);

  // Next turn starts and streams without usage or first_token_ms yet: retain previous measured values.
  now += 6000;
  tr.handleFrame({ type: 'turn.started', turn: { turn_id: 't_keep2', started_at: now } });
  tr.handleFrame({ type: 'item.started', turn_id: 't_keep2', item: { item_id: 'k2', type: 'assistant_message', step_index: 1, created_at: now } });
  now += 1500;
  tr.handleFrame({ type: 'item.delta', item_id: 'k2', field: 'text', delta: 'Streaming text without usage yet.' });
  s = tr.snapshot();
  assert.equal(s.ttftText, '2.4s');
  assert.equal(s.speedText, '80.0 tok/s');
  assert.equal(s.speedEstimated, false);
});

test('UI applies red (danger) and orange (warn) thresholds across all four metrics', t => {
  const { ctrl } = setupUi();
  t.after(() => ctrl.destroy());

  // 1) Danger (red): TTFT > 10s, TPS < 15, cache < 55%, context remaining <= 70K (on 256K window, 195K used -> 67K left)
  ctrl.tracker.handleFrame({
    type: 'context',
    session_id: 's_lvl',
    context_tokens: 195000,
    max_context_tokens: 262144,
  });
  ctrl.tracker.handleFrame({
    type: 'turn.updated',
    session_id: 's_lvl',
    step: {
      index: 1,
      started_at: 1000,
      ended_at: 15000,
      debug: { timing: { first_token_ms: 12500, stream_ms: 2000 } },
      usage: { input_other: 500, output: 20, input_cache_read: 500, input_cache_creation: 0 },
    },
  });
  ctrl.render();
  const findSeg = k => ctrl.row.children[0].children.find(c => c.className && c.className.includes('kw-metrics-' + k));
  assert.ok(findSeg('ttft').className.includes('kw-metrics-danger'), 'TTFT 12.5s -> danger');
  assert.ok(findSeg('speed').className.includes('kw-metrics-danger'), 'TPS 10 -> danger');
  assert.ok(findSeg('context').className.includes('kw-metrics-danger'), '256K ctx with 67K left -> danger');
  assert.ok(findSeg('cache').className.includes('kw-metrics-danger'), 'cache 50% -> danger');

  // 2) Warn (orange): TTFT 6s (5..10s), TPS 30 (15..50), cache 75% (55..85%), context on 1M window with 810K used (19% left <= 20%, > 85K)
  ctrl.tracker.handleFrame({
    type: 'context',
    session_id: 's_lvl',
    context_tokens: 810000,
    max_context_tokens: 1000000,
  });
  ctrl.tracker.handleFrame({
    type: 'turn.updated',
    session_id: 's_lvl',
    step: {
      index: 2,
      started_at: 20000,
      ended_at: 28000,
      debug: { timing: { first_token_ms: 6000, stream_ms: 2000 } },
      usage: { input_other: 250, output: 60, input_cache_read: 750, input_cache_creation: 0 },
    },
  });
  ctrl.render();
  assert.ok(findSeg('ttft').className.includes('kw-metrics-warn'), 'TTFT 6s -> warn');
  assert.ok(findSeg('speed').className.includes('kw-metrics-warn'), 'TPS 30 -> warn');
  assert.ok(findSeg('context').className.includes('kw-metrics-warn'), '1M ctx with 19% left -> warn');
  assert.ok(findSeg('cache').className.includes('kw-metrics-warn'), 'cache 75% -> warn');

  // 3) Normal (no warning class): TTFT 2s, TPS 80, cache 92%, context 50% on 256K (131K left)
  ctrl.tracker.handleFrame({
    type: 'context',
    session_id: 's_lvl',
    context_tokens: 131000,
    max_context_tokens: 262144,
  });
  ctrl.tracker.handleFrame({
    type: 'turn.updated',
    session_id: 's_lvl',
    step: {
      index: 3,
      started_at: 30000,
      ended_at: 34000,
      debug: { timing: { first_token_ms: 2000, stream_ms: 2000 } },
      usage: { input_other: 80, output: 160, input_cache_read: 920, input_cache_creation: 0 },
    },
  });
  ctrl.render();
  for (const k of ['ttft', 'speed', 'context', 'cache']) {
    const cls = findSeg(k).className;
    assert.ok(!cls.includes('kw-metrics-warn') && !cls.includes('kw-metrics-danger'), k + ' should be normal: ' + cls);
  }
});

test('history: only the last completed main request contributes measured timing', () => {
  const tr = Core.createTracker();
  const debug = { timing: { first_token_ms: 820, stream_ms: 3000 }, usage: { output: 180 } };
  const item = { type: 'assistant_message', step_index: 2, debug };
  const turn = { status: 'ended', turn_id: 't1', steps: [{ index: 2 }], usage: { output: 5000 },
    items: [item, { type: 'tool_result', debug: { timing: { first_token_ms: 9999 } } }] };
  const frame = { type: 'turns', agent_id: 'main', turns: [turn] };
  tr.handleFrame({ type: 'context', context_tokens: 189200 });
  const s = tr.handleFrame(frame);
  assert.equal(s.ttftMs, 820);
  assert.equal(s.speed, 60);
  assert.equal(s.historicalTiming, true);
  assert.equal(s.contextTokens, 189200);
  assert.equal(tr.handleFrame({ ...frame, agent_id: 'agent-1', turns: [] }).speed, 60);
  assert.equal(tr.handleFrame({ ...frame, before_ordinal: 10, turns: [] }).speed, 60);
  const live = tr.handleFrame({ type: 'turn.started', turn: { turn_id: 't2', started_at: 10000 } });
  assert.equal(live.historicalTiming, false);
  assert.equal(live.ttftMs, null);
  assert.equal(live.speed, null);
  assert.equal(tr.handleFrame(frame).speed, null);
});

test('history: missing and ambiguous measurements never borrow turn totals or previous requests', () => {
  const debug = { timing: { first_token_ms: 10, stream_ms: 1000 }, usage: { output: 50 } };
  const previous = { status: 'completed', steps: [{ index: 0, debug }] };
  for (const latest of [
    { status: 'running', items: [{ type: 'assistant_message', debug }] },
    { status: 'completed', items: [{ type: 'tool_result', debug }] },
    { status: 'ended', steps: [{ index: 1 }], items: [{ type: 'reasoning', step_index: 0, debug }] },
    { status: 'ended', usage: { output: 900 }, steps: [{ index: 1, debug: { timing: { stream_ms: 200 } } }] },
    { status: 'ended', steps: [{ index: 1, debug: { timing: { first_token_ms: -1, stream_ms: 49 }, usage: { output: 500 } } }] },
    { status: 'ended', started_at: 500, ended_at: 1500, usage: { output: 200 } },
  ]) {
    const s = Core.createTracker().handleFrame({ type: 'turns', turns: [previous, latest] });
    assert.equal(s.ttftMs, null);
    assert.equal(s.speed, null);
  }
});

test('completed request timing can recover from the final frame without a delta clock', () => {
  const debug = { timing: { first_token_ms: 450, stream_ms: 2000 }, usage: { output: 80 } };
  const item = { type: 'assistant_message', step_index: 0, debug };
  for (const frame of [
    { type: 'turn.ended', turn: { items: [item] } },
    { type: 'item.ended', item },
    { type: 'turns', turns: [{ status: 'completed', steps: [{ index: 0, debug }] }] },
  ]) {
    const s = Core.createTracker().handleFrame(frame);
    assert.equal(s.ttftMs, 450);
    assert.equal(s.speed, 40);
    assert.equal(s.historicalTiming, frame.type === 'turns');
  }
});

test('UI labels restored request timing and drops it on a new live turn', t => {
  const { ctrl, sandbox } = setupUi();
  t.after(() => ctrl.destroy());
  const ws = new sandbox.WebSocket('ws://local/api/v1/ws');
  const debug = { timing: { first_token_ms: 800, stream_ms: 1000 }, usage: { output: 50 } };
  ws.emit('message', JSON.stringify({ type: 'turns', session_id: 'a', turns: [{ status: 'ended', items: [{ type: 'reasoning', debug }] }] }));
  assert.match(ctrl.row.textContent, /上次首字耗时 0\.8s/);
  assert.match(ctrl.row.textContent, /上次 50\.0 tok\/s/);
  ws.emit('message', JSON.stringify({ type: 'turn.started', session_id: 'a', turn: { turn_id: 'next' } }));
  assert.doesNotMatch(ctrl.row.textContent, /上次|50\.0|0\.8s/);
});

test('late final frames cannot resurrect a previous turn after the next one starts', () => {
  const tr = Core.createTracker();
  const debug = { timing: { first_token_ms: 800, stream_ms: 1000 }, usage: { output: 50 } };
  const item = { type: 'assistant_message', debug };
  tr.handleFrame({ type: 'turn.started', turn: { turn_id: 'new' } });
  tr.handleFrame({ type: 'item.ended', turn_id: 'old', item });
  const s = tr.handleFrame({ type: 'turn.ended', turn: { turn_id: 'old', items: [item] } });
  assert.equal(s.ttftMs, null);
  assert.equal(s.speed, null);
  const current = tr.handleFrame({ type: 'turn.updated', turn_id: 'new', step: { index: 0, ended_at: 4000, debug } });
  assert.equal(current.ttftMs, 800);
  assert.equal(current.speed, 50);
});
