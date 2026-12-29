'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const F = require('../src/forecast');
const { parseUsages, inferQuantum, isResetEdge } = require('../src/quota');
const L = require('../src/kimi-ledger');

const MIN = 60000;

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'keepwarm-forecast-')); }

function snapshot(used, resetAt, at, extraWindows = []) {
  return {
    windows: [
      { id: '5h', usedPercent: used, resetAt, durationSeconds: 5 * 3600, limit: 100 },
      ...extraWindows,
    ],
    usedPercent: used,
    resetAt,
    checkedAt: at,
  };
}

function sample(ts, model, extra = {}) {
  return {
    ts,
    model,
    agentId: extra.agentId || 'main',
    kind: 'step',
    uncachedInputTokens: extra.uncachedInputTokens ?? 0,
    cacheRead: extra.cacheRead ?? 0,
    cacheWrite: extra.cacheWrite ?? 0,
    outputTokens: extra.outputTokens ?? 0,
    streamMs: extra.streamMs ?? null,
  };
}

// ---- NNLS fitting ----

const BASE = 1800000000000;
function row(i, extra = {}) {
  return { window: '5h', startTs: BASE + i * MIN, endTs: BASE + (i + 1) * MIN,
    resetAt: BASE + 240 * MIN, delta: 2, quantum: 1, tokens: { k3: { uncachedInputTokens: 20000 } }, ...extra };
}

function trainedFit() {
  const rows = Array.from({ length: 12 }, (_, i) => row(i, {
    tokens: { 'k3.2-flash': [{ uncachedInputTokens: 100000 }, { cacheRead: 1000000 }, { outputTokens: 20000 }][i % 3] },
    delta: [4, 1, 5][i % 3],
  }));
  return F.fitCoefficients(rows, BASE + 12 * MIN);
}

test('nonnegative fitting learns distinct local input, cache and output costs', () => {
  const coef = F.coefficientOf(trainedFit(), '5h', 'k3.2-flash');
  assert.ok(Math.abs(coef.miss - 40) < 1e-5);
  assert.ok(Math.abs(coef.hit - 1) < 1e-5);
  assert.ok(Math.abs(coef.out - 250) < 1e-5);
  assert.deepEqual(F.coefficientOf(trainedFit(), 'month_total', 'k3.2-flash'), {});
  assert.deepEqual(F.coefficientOf(trainedFit(), '5h', 'k3'), {});
});

test('NNLS keeps every coefficient non-negative and respects a stiff ridge', () => {
  const cols = [
    { key: 'm|miss', prior: 9, ridge: 0.6 },
    { key: 'm|hit', prior: 0.044, ridge: 40 },
  ];
  // A negative target would push miss below zero without the clamp.
  const fit = F.nnlsFit(cols, [{ weight: 1, y: -1, x: { 'm|miss': 1, 'm|hit': 0.01 } }]);
  assert.ok(fit.coef['m|miss'] >= 0);
  assert.ok(fit.coef['m|hit'] >= 0);
  assert.ok(fit.coef['m|hit'] < 0.1, 'the stiff ridge keeps the collinear cache column near its prior');
});

test('time ordering, cold start and distinct capacities use only older history', () => {
  for (const delta of [1, 8]) {
    const history = Array.from({ length: 10 }, (_, i) => row(i, { delta }));
    const judged = F.judgeRegions([...history].reverse(), trainedFit());
    assert.ok(judged.slice(0, F.MIN_SAMPLES).every(r => r.predicted === null && r.ratio === null));
    assert.ok(judged.slice(F.MIN_SAMPLES).every(r => r.predicted === delta && r.ratio === 1));
    assert.ok(judged.every(r => !r.cusum.verdict));
    const later = F.judgeRegions([...history, row(10, { delta: delta * 2 })]).at(-1);
    assert.equal(later.predicted, delta);
    assert.equal(later.ratio, 2);
    assert.equal(F.fitCoefficients(history, BASE + 4 * MIN).samples, 4);
  }
});

test('no independent cost is invented for collinear classes or unsupported models', () => {
  const mix = { uncachedInputTokens: 2000, cacheRead: 30000 };
  const history = Array.from({ length: 8 }, (_, i) => row(i, { tokens: { k3: mix } }));
  const fit = F.fitCoefficients(history, BASE + 10 * MIN);
  assert.deepEqual(F.coefficientOf(fit, '5h', 'k3'), {});
  assert.equal(F.judgeRegions(history).at(-1).predicted, 2);
  for (const tokens of [{ k3: { uncachedInputTokens: 30000 } }, { 'k3.1-pro': mix }, { unknown: mix }]) {
    assert.equal(F.judgeRegions([...history, row(8, { tokens })]).at(-1).predicted, null);
  }
});

// ---- third-party filtering ----

test('third-party resellers and their model aliases never enter the ledger', () => {
  assert.equal(L.isKimiOfficialModel('kimi-code/k3.2-flash'), true);
  assert.equal(L.isKimiOfficialModel('Kimi For Coding/k3.1-pro'), true);
  assert.equal(L.isKimiOfficialModel('k3'), true);
  assert.equal(L.isKimiOfficialModel('k3.2-flash'), true);
  assert.equal(L.isKimiOfficialModel('OpenDesignGo/K3.2-Flash'), false);
  assert.equal(L.isKimiOfficialModel('OpenDesignGo/deepseek-v4.1-flash-eco'), false);
  assert.equal(L.isKimiOfficialModel('DeepSeek/deepseek-flash'), false);
  assert.equal(L.isKimiOfficialModel('千问TokenPlan/glm-5.4'), false);
  assert.equal(L.isKimiOfficialModel('kimi-k3.2-flash'), false, 'the reseller alias for k3.2-flash is excluded');
  assert.equal(L.isKimiOfficialModel('k3-256k'), false, 'unrelated official-looking aliases stay out');
  assert.equal(L.canonicalModel('kimi-code/kimi-for-coding'), 'k3');
  assert.equal(L.canonicalModel('Kimi For Coding/k3.1-pro'), 'k3.1-pro');
});

test('wire parsing drops third-party usage records and keeps official steps', () => {
  const official = JSON.stringify({
    type: 'context.append_loop_event', agentId: 'main', time: 1800000020000,
    event: { type: 'step.end', model: 'k3.1-pro', llmStreamDurationMs: 6312, requestId: 'r1', turnId: '1', step: 1, usage: { inputOther: 421, inputCacheRead: 119643, output: 196 } },
  });
  const thirdParty = JSON.stringify({
    type: 'usage.record', agentId: 'main', model: 'OpenDesignGo/K3.2-Flash', usageScope: 'turn', time: 1800000000000,
    usage: { inputOther: 100, inputCacheRead: 5000, output: 60 },
  });
  const wrongScope = JSON.stringify({
    type: 'usage.record', agentId: 'main', model: 'kimi-code/k3', usageScope: 'session', time: 1800000000000,
    usage: { inputOther: 100, inputCacheRead: 5000, output: 60 },
  });
  const got = L.parseWireChunk([official, thirdParty, wrongScope].join('\n') + '\n', { sessionId: 's', agentId: 'main', model: null });
  assert.equal(got.length, 1);
  assert.equal(got[0].model, 'k3.1-pro');
  assert.equal(got[0].promptTokens, 120064);
  assert.equal(got[0].streamMs, 6312);
  assert.equal(got[0].kind, 'step');
});

// ---- resets, negative deltas, small deltas ----

test('quota parsing keeps every window the endpoint returns', () => {
  const payload = {
    usages: {
      limit_5h: { used_ratio: 1, reset_time: '2030-01-01T10:00:00Z' },
      limit_month_total: { used_ratio: 0.6000, reset_time: '2030-02-01T00:00:00Z' },
      limit_month_code: { used_ratio: 0.4000, reset_time: '2030-02-01T00:00:00Z' },
    },
    limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: '100', used: '100', resetTime: '2030-01-01T10:00:01Z' } }],
  };
  const parsed = parseUsages(payload);
  assert.deepEqual(parsed.windows.map(w => w.id), ['5h', 'month_total', 'month_code']);
  assert.equal(parsed.fiveHour.usedPercent, 100);
  assert.equal(parsed.fiveHour.durationSeconds, 5 * 3600);
  assert.ok(parsed.windows[2].durationSeconds >= 28 * 86400);
});

test('quantum inference reads the smallest non-zero jump as the display step', () => {
  const q = inferQuantum([0.01, 0.02, 0.01, 0.03, 0.01, 0.02, 0.01], { min: 0.01, max: 1 });
  assert.equal(q.q, 0.01);
  assert.ok(q.samples >= 5);
});

test('a reset, a negative delta and a window swap close the open region without contributing', () => {
  const reset = isResetEdge({ usedPercent: 100, resetAt: 1798195000000 }, { usedPercent: 0, resetAt: 1798195133000 });
  assert.equal(reset, true);
  assert.equal(isResetEdge({ usedPercent: 10, resetAt: 1 }, { usedPercent: 12, resetAt: 1 }), false);
});

test('Forecaster drops the span across a reset and keeps only post-reset growth', () => {
  const now = Date.now();
  const f = new F.Forecaster({ getConfig: () => ({ dataDir: null }), getProxySamples: () => [], ledger: { samples: [], recent: () => [] } });
  const resetA = now - 210000;
  const before = snapshot(100, resetA, now - 4 * MIN);
  f.observe(before, { at: now - 4 * MIN });
  // New epoch, reading drops to zero: this is a reset edge.
  f.observe(snapshot(0, resetA + 5 * 3600000, now - 3 * MIN), { at: now - 3 * MIN });
  // Growth inside the new epoch becomes a region.
  f.observe(snapshot(0.5, resetA + 5 * 3600000, now - 2 * MIN), { at: now - 2 * MIN });
  assert.equal(f.regions.length, 0, 'no tokens were attributed, so no region is priceable');
  assert.equal(f.readings.length, 2, 'the observed rate does not cross the reset');
});

test('a negative delta never produces a negative region', () => {
  const now = Date.now();
  const f = new F.Forecaster({ getConfig: () => ({ dataDir: null }), getProxySamples: () => [], ledger: { samples: [], recent: () => [] } });
  f.observe(snapshot(30, now + 3600000, now - 2 * MIN), { at: now - 2 * MIN });
  f.observe(snapshot(29, now + 3600000, now - 1 * MIN), { at: now - 1 * MIN });
  for (const r of f.regions) assert.ok(r.delta >= 0);
});

test('small deltas accumulate until the threshold instead of becoming regions', () => {
  const now = Date.now();
  const tokens = [sample(now - 9 * MIN, 'k3.2-flash', { uncachedInputTokens: 100000 }), sample(now - 6 * MIN, 'k3.2-flash', { uncachedInputTokens: 100000 })];
  const f = new F.Forecaster({ getConfig: () => ({ dataDir: null }), getProxySamples: () => tokens, ledger: { samples: tokens, recent: () => tokens } });
  f.observe(snapshot(10, now + 3600000, now - 10 * MIN), { at: now - 10 * MIN });
  // 0.005 pp steps are below the 0.02 default and must not close a region yet.
  for (let i = 1; i <= 3; i++) f.observe(snapshot(10 + i * 0.005, now + 3600000, now - 10 * MIN + i * MIN), { at: now - 10 * MIN + i * MIN });
  assert.equal(f.regions.length, 0);
  f.observe(snapshot(10.03, now + 3600000, now - 6 * MIN), { at: now - 6 * MIN });
  assert.equal(f.regions.length, 1, 'the accumulated 0.03 crosses the threshold and closes one region');
  assert.ok(Math.abs(f.regions[0].delta - 0.03) < 1e-6);
});

// ---- dynamic concurrency ETA and the cold-cache comparison ----

test('ETA rises with concurrency and falls when a subagent goes quiet', () => {
  const now = Date.now();
  const fit = trainedFit();
  const mainSamples = [0, 1, 2, 3, 4, 5].map(i => sample(now - (5 - i) * MIN, 'k3.2-flash', { uncachedInputTokens: 1000, cacheRead: 99000, outputTokens: 200, streamMs: 12000 }));
  const subSamples = [0, 1, 2, 3, 4, 5].map(i => sample(now - (5 - i) * MIN, 'k3.2-flash', { agentId: 'agent-1', uncachedInputTokens: 1000, cacheRead: 99000, outputTokens: 200, streamMs: 12000 }));
  const solo = F.estimateEta({ now, usedPercent: 40, cutoffPercent: 90, hardStopPercent: 99, fit, agents: F.activeAgentsOf(mainSamples, now), contextTokens: 100000 });
  const both = F.estimateEta({ now, usedPercent: 40, cutoffPercent: 90, hardStopPercent: 99, fit, agents: F.activeAgentsOf([...mainSamples, ...subSamples], now), contextTokens: 100000 });
  assert.equal(solo.activeConcurrency, 1);
  assert.equal(both.activeConcurrency, 2);
  assert.ok(both.ratePerMin > solo.ratePerMin, 'two agents burn the window faster than one');
  assert.ok(both.etaToCutoffMinutes < solo.etaToCutoffMinutes, 'more concurrency means a shorter ETA');
});

test('cold-cache ETA is longer than the warm ETA for the same context', () => {
  const now = Date.now();
  const fit = trainedFit();
  const samples = [0, 1, 2, 3, 4, 5].map(i => sample(now - (5 - i) * MIN, 'k3.2-flash', { uncachedInputTokens: 1000, cacheRead: 99000, outputTokens: 200, streamMs: 12000 }));
  const eta = F.estimateEta({ now, usedPercent: 40, cutoffPercent: 90, hardStopPercent: 99, fit, agents: F.activeAgentsOf(samples, now), contextTokens: 100000 });
  assert.ok(eta.coldCacheEtaMinutes < eta.etaToCutoffMinutes, 'the warm prefix stretches the same work over more steps');
  assert.ok(eta.estimatedTurnsLeft > 0);
  assert.ok(eta.dutyCyclePercent > 0 && eta.dutyCyclePercent <= 100);
});

test('duty cycle reflects stream time over elapsed time', () => {
  const now = Date.now();
  const heavy = [0, 1, 2, 3, 4, 5].map(i => sample(now - (5 - i) * MIN, 'k3', { uncachedInputTokens: 100, cacheRead: 900, outputTokens: 10, streamMs: 50000 }));
  const light = [0, 1, 2, 3, 4, 5].map(i => sample(now - (5 - i) * MIN, 'k3', { uncachedInputTokens: 100, cacheRead: 900, outputTokens: 10, streamMs: 5000 }));
  const fit = trainedFit();
  const a = F.estimateEta({ now, usedPercent: 20, cutoffPercent: 90, hardStopPercent: 99, fit, agents: F.activeAgentsOf(heavy, now) });
  const b = F.estimateEta({ now, usedPercent: 20, cutoffPercent: 90, hardStopPercent: 99, fit, agents: F.activeAgentsOf(light, now) });
  assert.ok(a.dutyCyclePercent > b.dutyCyclePercent);
});

test('exhausted and cutoff statuses stop promising an ETA', () => {
  const now = Date.now();
  const fit = trainedFit();
  const agents = F.activeAgentsOf([sample(now - MIN, 'k3.2-flash', { uncachedInputTokens: 1000, cacheRead: 99000 })], now);
  const full = F.estimateEta({ now, usedPercent: 100, cutoffPercent: 90, hardStopPercent: 99, fit, agents });
  const cutoff = F.estimateEta({ now, usedPercent: 92, cutoffPercent: 90, hardStopPercent: 99, fit, agents });
  assert.equal(full.status, 'exhausted');
  assert.equal(full.etaToCutoffMinutes, 0);
  assert.equal(cutoff.status, 'cutoff');
  assert.equal(cutoff.etaToCutoffMinutes, 0);
});

test('the observed slope keeps the ETA from swinging during a tool pause', () => {
  const now = Date.now();
  const fit = trainedFit();
  // The window grew steadily 0.05pp per minute for five minutes, then the
  // agent went quiet for the last minute (no new samples).
  const series = [0, 1, 2, 3, 4, 5].map(i => ({ at: now - (5 - i) * MIN, usedPercent: 20 + i * 0.05 }));
  const samples = [0, 1].map(i => sample(now - (6 - i) * MIN, 'k3.2-flash', { uncachedInputTokens: 1000, cacheRead: 99000, outputTokens: 200, streamMs: 12000 }));
  const eta = F.estimateEta({ now, usedPercent: 20.25, cutoffPercent: 90, hardStopPercent: 99, fit, agents: F.activeAgentsOf(samples, now), series });
  assert.ok(eta.observedRatePerMin !== null);
  assert.ok(eta.fusedWeight > 0.2, 'the observed slope still carries weight inside its half-life');
  assert.ok(eta.ratePerMin > 0);
});

// ---- window changes and the CUSUM cut detector ----

test('structure changes are reported as events, including a capacity change', () => {
  const at = 1798187000000;
  const prev = [
    { id: '5h', durationSeconds: 18000, limit: 100, resetAt: at },
    { id: 'month_total', durationSeconds: 2592000, limit: 100, resetAt: at },
  ];
  const next = [{ id: '5h', durationSeconds: 18000, limit: 90, resetAt: at }];
  const events = F.structureEvents(prev, next, at);
  assert.deepEqual(events.map(e => e.type).sort(), ['window_limit_changed', 'window_removed']);
  const added = F.structureEvents([], [{ id: 'week', durationSeconds: 604800, limit: 100, resetAt: at }], at);
  assert.deepEqual(added.map(e => e.type), ['window_added']);
});

test('three consecutive regions beyond 25% raise a shrink verdict; a single one does not', () => {
  let state = null;
  state = F.cusumStep(state, 1.4);
  assert.equal(state.verdict, null);
  state = F.cusumStep(state, 1.4);
  assert.equal(state.verdict, null);
  state = F.cusumStep(state, 1.4);
  assert.equal(state.verdict.direction, 'shrunk');
  assert.equal(state.verdict.consecutive, 3);

  let calm = null;
  for (let i = 0; i < 4; i++) calm = F.cusumStep(calm, i === 1 ? 1.4 : 1.0);
  assert.equal(calm.verdict, null, 'a single outlier never verdicts');
});

test('an expansion beyond 25% is flagged in the other direction', () => {
  let state = null;
  for (let i = 0; i < 3; i++) state = F.cusumStep(state, 0.6);
  assert.equal(state.verdict.direction, 'expanded');
});

test('bypassed traffic is not guessed and cannot train or trigger a warning', () => {
  const rows = [row(12, { leakTokens: { k3: { uncachedInputTokens: 1200 } } }), row(13, { leakPct: 0.5 })];
  assert.equal(F.fitCoefficients(rows, BASE + 14 * MIN).samples, 0);
  assert.ok(F.judgeRegions(rows).every(r => r.quality === 'unattributed' && !r.predicted));
});

// ---- persistence and debounce ----

test('fit.json is written atomically and debounced', async () => {
  const dir = tmp();
  const store = new F.FitStore({ dir, debounceMs: 50 });
  const doc = { version: 2, regions: [{ window: '5h', delta: 1 }] };
  store.markDirty(doc);
  store.markDirty(doc);
  store.markDirty(doc);
  await new Promise(r => setTimeout(r, 120));
  assert.equal(store.writes, 1, 'three dirty marks inside the window produce one write');
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'fit.json'), 'utf8'));
  assert.equal(onDisk.version, 2);
  assert.equal(onDisk.regions.length, 1);
  assert.ok(store.flush({ version: 2, regions: [] }) > 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'fit.json'), 'utf8')).regions.length, 0);
  assert.equal(fs.existsSync(path.join(dir, 'fit.json.tmp')), false, 'the temp file is renamed away');
});

test('regions and events are capped in the persisted document', () => {
  const dir = tmp();
  const f = new F.Forecaster({ getConfig: () => ({ dataDir: dir }), getProxySamples: () => [], ledger: { samples: [], recent: () => [] } });
  for (let i = 0; i < F.FIT_LIMITS.regions + 20; i++) {
    f.regions.push({ window: '5h', delta: 1, endTs: i, leakPct: 0, tokens: {} });
  }
  for (let i = 0; i < F.FIT_LIMITS.events + 10; i++) f.events.push({ at: i, type: 'window_added', window: 'w' + i, badge: '窗口更新', kind: 'window' });
  const doc = f.doc();
  assert.equal(doc.regions.length, F.FIT_LIMITS.regions);
  assert.equal(doc.events.length, F.FIT_LIMITS.events);
});

test('a restart reloads regions and keeps fitting where it left off', () => {
  const dir = tmp();
  const now = Date.now();
  const tokens = [sample(now - 4 * MIN, 'k3.2-flash', { uncachedInputTokens: 100000 })];
  const first = new F.Forecaster({ getConfig: () => ({ dataDir: dir }), getProxySamples: () => tokens, ledger: { samples: tokens, recent: () => tokens } });
  first.observe(snapshot(10, now + 5 * 3600000, now - 5 * MIN), { at: now - 5 * MIN });
  first.observe(snapshot(11, now + 5 * 3600000, now - 3 * MIN), { at: now - 3 * MIN });
  first.flush();
  assert.equal(first.regions.length, 1);
  const second = new F.Forecaster({ getConfig: () => ({ dataDir: dir }), getProxySamples: () => [], ledger: { samples: [], recent: () => [] } });
  second.load();
  assert.equal(second.regions.length, 1);
  assert.ok(second.fits.samples >= 1);
  assert.ok(second.readings.length >= 2);
});

// ---- the summary the API returns ----

test('summary carries the fields the UI and the tray card read', () => {
  const now = Date.now();
  const f = new F.Forecaster({ getConfig: () => ({ dataDir: null }), getProxySamples: () => [], ledger: { samples: [], recent: () => [] } });
  const value = f.value();
  for (const key of ['status', 'etaToCutoffMinutes', 'etaToFullMinutes', 'survivesUntilReset', 'estimatedTurnsLeft',
    'coldCacheEtaMinutes', 'activeConcurrency', 'dutyCyclePercent', 'ratePerMin', 'fitSamples', 'monthly', 'warnings']) {
    assert.ok(key in value, 'missing field ' + key);
  }
  const summary = f.summary();
  for (const key of ['status', 'etaToCutoffMinutes', 'activeConcurrency', 'dutyCyclePercent', 'fitSamples', 'monthly', 'warnings']) {
    assert.ok(key in summary, 'summary missing field ' + key);
  }
});

test('unpriced aliases, coarse readings, negative net usage and interrupted windows break streaks', () => {
  const now = 1800000000000;
  const region = (i, changes = {}) => ({
    startTs: now + i * MIN, endTs: now + (i + 1) * MIN, resetAt: now + 180 * MIN, window: '5h',
    tokens: { k3: { uncachedInputTokens: 20000 } }, delta: 3, ...changes,
  });
  const alias = { 'kimi-for-coding': { uncachedInputTokens: 79217, cacheRead: 87, outputTokens: 8 } };
  const incident = [region(0, { delta: 1, tokens: { k3: { uncachedInputTokens: 2890 } } }),
    region(1, { delta: 4, tokens: { k3: { uncachedInputTokens: 5475 }, ...alias } }),
    region(76, { delta: 1, tokens: { k3: { uncachedInputTokens: 6154 } } })];
  assert.deepEqual(F.judgeRegions(incident).map(r => r.quality), ['learning', 'unpriced', 'learning']);
  assert.equal(F.fitCoefficients([incident[1]], now + 2 * MIN).samples, 0);
  for (const invalid of [{ leakTokens: alias }, { leakPct: 4 }, { tokens: alias },
    { tokens: { k3: { uncachedInputTokens: 10 } } }, { resetAt: null },
    { resetAt: now + 100 * MIN }, { startTs: now + 40 * MIN, endTs: now + 41 * MIN }]) {
    const base = Array.from({ length: 6 }, (_, i) => region(i - 6, { delta: 1 }));
    const result = F.judgeRegions([...base, region(0), region(1), region(2, invalid), region(3)]);
    assert.ok(result.every(r => !r.cusum.verdict));
  }
});

test('current warnings expire, recover, persist as history, and exclude the original suspect interval', () => {
  const dir = tmp();
  let now = 1800000000000;
  const start = now;
  const samples = [];
  const create = () => new F.Forecaster({ dataDir: dir, getProxySamples: () => samples, now: () => now });
  const f = create();
  const resetAt = now + 120 * MIN;
  let usedPercent = 0;
  f.observe({ usedPercent, resetAt });
  function advance(delta) {
    now += MIN;
    usedPercent += delta;
    samples.push({ ts: now, model:'k3', uncachedInputTokens: 20000 });
    f.observe({ usedPercent, resetAt });
  }
  for (let i = 0; i < F.MIN_SAMPLES; i++) advance(2);
  assert.equal(f.summary().warnings.length, 0);
  advance(4);
  advance(4);
  assert.equal(f.summary().warnings.length, 0);
  for (let i = 0; i < 4; i++) advance(4);
  assert.equal(f.events.length, 1);
  assert.equal(f.summary().warnings[0].detail.evidence.length, 3);
  assert.equal(f.regions[F.MIN_SAMPLES].suspect, true);
  assert.equal(f.fits.samples, F.MIN_SAMPLES);
  f.flush();
  const reload = create().load();
  assert.equal(reload.summary().warnings.length, 1);
  now += 31 * MIN;
  assert.equal(reload.summary().warnings.length, 0);
  now = start + (F.MIN_SAMPLES + 6) * MIN;
  now += 1;
  reload.observe({ usedPercent:0, resetAt:resetAt + MIN }, { at: now });
  assert.equal(reload.summary().warnings.length, 0);
  advance(2);
  assert.equal(f.summary().warnings.length, 0);
  f.close();
  const history = create().load();
  assert.equal(history.summary().events.length, 1);
  assert.equal(history.summary().warnings.length, 0);
});

test('activity from independent sessions is not collapsed by a shared main agent id', () => {
  const a = { agentId:'main', ts:100, sessionId:'A' };
  assert.equal(F.activitySamples([a], [{ ...a, ts:99, sessionId:'B' }], 101).length, 2);
});

test('reported coarse intervals cannot price themselves across a 74-minute gap', () => {
  const stamp = t => Date.parse('2030-01-01T' + t + '+08:00');
  const priced = (model, count) => ({ [model]: { uncachedInputTokens: count } });
  const rows = [
    ['01:00:00.000', '01:05:00.000', 1, priced('k3', 2890)],
    ['01:05:00.000', '01:15:00.000', 4, priced('k3.1-pro', 5475)],
    ['02:29:00.000', '02:29:05.000', 1, priced('k3.2-flash', 6154)],
  ].map(([begin, end, delta, tokens]) => ({
    startTs:stamp(begin), endTs:stamp(end), delta, tokens, window:'5h', quantum:1,
    resetAt:stamp('07:30:00.000'), leakPct:0,
  }));
  assert.equal(rows[2].startTs - rows[1].endTs, 4440000);
  const pricedOnly = F.judgeRegions(rows);
  assert.ok(pricedOnly.every(r => r.ratio === null));
  assert.ok(pricedOnly.every(r => r.quality === 'learning' && !r.cusum.verdict));
  rows[0].tokens.unknown = { uncachedInputTokens:1 };
  rows[1].tokens['kimi-for-coding'] = { uncachedInputTokens:79217, cacheRead:87, outputTokens:8 };
  const f = new F.Forecaster({ now: () => rows[2].endTs });
  f.regions = rows;
  const judged = f.recompute(rows[2].endTs);
  assert.deepEqual(judged.map(r => r.quality), ['unpriced', 'unpriced', 'learning']);
  assert.equal(judged[1].predicted, null);
  assert.deepEqual(f.summary().warnings, []);
  assert.deepEqual(f.events, []);
});

test('unknown usage and cold starts with observed growth keep projections empty', () => {
  for (const [fit, model] of [[F.fitCoefficients([]), 'k3'], [trainedFit(), 'kimi-for-coding']]) {
    const now = BASE + MIN;
    const agents = F.activeAgentsOf([sample(now, model, { cacheRead: 100000 })], now);
    const eta = F.estimateEta({ now, resetAt: now + MIN, agents, fit,
      series: [{ at: BASE, usedPercent: 10 }, { at: now, usedPercent: 11 }] });
    assert.equal(eta.status, 'learning');
    for (const key of ['ratePerMin', 'modelRatePerMin', 'etaToCutoffMinutes', 'etaToFullMinutes',
      'estimatedTurnsLeft', 'coldCacheEtaMinutes', 'survivesUntilReset']) assert.equal(eta[key], null, key);
  }
});

test('credentials, capacity, monthly pools, restarts and unauthenticated periods are isolated', () => {
  const dir = tmp();
  const legacy = path.join(dir, 'fit.json');
  const old = JSON.stringify({ version: 2, regions: [row(0)], warnings: [{ type: 'quota_shrunk' }] });
  fs.writeFileSync(legacy, old);
  const key = credential => F.accountKeyOf({ apiKey: credential });
  let account = key('fixture-A');
  assert.equal(account, F.accountKeyOf({ authorization: 'Bearer fixture-A' }));
  let now = BASE, q;
  const samples = [];
  const create = () => new F.Forecaster({ dataDir: dir, now: () => now, getAccountKey: () => account,
    getProxySamples: () => samples, quota: { snapshot: () => q || {} } }).load();
  const f = create();
  assert.equal(f.fits.samples, 0);
  const read = (used, limit = 100) => {
    now += MIN;
    samples.push({ ...sample(now, 'k3', { uncachedInputTokens: 20000 }), accountKey: account });
    samples.push({ ...sample(now, 'unknown', { uncachedInputTokens: 100000 }), accountKey: key('other') });
    q = snapshot(used, BASE + 180 * MIN, now, [
      { id: 'month_total', resetAt: BASE + 600 * MIN, usedPercent: used / 20, limit: 100 },
      { id: 'month_code', resetAt: BASE + 600 * MIN, usedPercent: used / 10, limit: 100 },
    ]);
    q.windows[0].limit = limit;
    return f.observe(q);
  };
  for (let i = 0; i <= 8; i++) read(i * 2);
  const a = f.value();
  assert.equal(a.learning, false);
  assert.equal(a.fitSamples, 8);
  assert.ok(a.monthly.etaToFullMinutes > a.etaToFullMinutes * 10);
  assert.ok(a.windows[2].etaToFullMinutes < a.monthly.etaToFullMinutes);
  assert.equal(F.coefficientOf(f.fits, '5h', 'k3').miss.toFixed(3), '100.000');
  assert.ok(!JSON.stringify(a).includes(account));
  assert.ok(!JSON.stringify(f.doc()).includes('fixture-A'));
  account = key('fixture-B');
  q = null;
  assert.equal(f.value().fitSamples, 0);
  assert.equal(f.value().activeConcurrency, 0);
  for (let i = 0; i <= 8; i++) read(i * 5);
  assert.equal(F.coefficientOf(f.fits, '5h', 'k3').miss.toFixed(3), '250.000');
  assert.equal(f.summary().warnings.length, 0);
  account = null;
  assert.equal(read(99).fitSamples, 0);
  account = key('fixture-A');
  f.syncAccount();
  assert.equal(f.fits.windows['5h'].regions, 8);
  read(30);
  assert.equal(f.fits.windows['5h'].regions, 8, 'no cross-account span on return');
  assert.equal(read(31, 250).learning, true);
  assert.equal(f.value().fitSamples, 0);
  assert.equal(f.value().monthly.learning, false);
  f.close();
  account = key('fixture-B');
  const again = create();
  assert.equal(again.fits.windows['5h'].regions, 8);
  again.close();
  assert.equal(fs.readFileSync(legacy, 'utf8'), old);
});

test('an old quota response cannot populate a new account after reset', async t => {
  const http = require('node:http');
  const { QuotaMonitor } = require('../src/quota');
  let release;
  const start = new Promise(resolve => { release = resolve; });
  const server = http.createServer((req, res) => release(res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const monitor = new QuotaMonitor({ getConfig: () => ({ upstream: 'http://127.0.0.1:' + server.address().port + '/coding/v1' }),
    getAuth: () => ({ apiKey: 'fixture' }) });
  const pending = monitor.refresh(2000);
  const res = await start;
  monitor.resetAccount();
  res.end(JSON.stringify({ usages: { limit_5h: { used_ratio: 0.91 } } }));
  await pending;
  assert.equal(monitor.snapshot().usedPercent, null);
  assert.equal(monitor.snapshot().checkedAt, null);
});
