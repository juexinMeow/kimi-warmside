'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('../src/server');
const { RoiLedger, bucketOf, priceBucket } = require('../src/roi');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'keepwarm-roi-')); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function request(port, method, pathname, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const AUTH = 'Bearer sk-roi-secret';

function chatBody(user) {
  return JSON.stringify({
    model: 'k3.1-pro',
    messages: [
      { role: 'system', content: 'You are Kimi Code.' },
      { role: 'user', content: user },
    ],
    max_tokens: 32000,
    stream: false,
  });
}

// Upstream whose usage per call is scripted by the test.
async function startMock() {
  const state = { promptTokens: 100000, cacheRead: 0, outputTokens: 10, calls: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      state.calls += 1;
      if (req.url.startsWith('/coding/v1/usages')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ usages: { limit_5h: { used_ratio: 0.1 } } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        usage: {
          prompt_tokens: state.promptTokens,
          completion_tokens: state.outputTokens,
          prompt_tokens_details: { cached_tokens: state.cacheRead },
        },
      }));
    });
  });
  const port = await listen(server);
  return { state, port, close: () => new Promise(r => server.close(r)) };
}

function baseConfig(mockPort, dataDir) {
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
    dataDir,
    persistLimits: { debounceMs: 200 },
  };
}

// ---------- ledger-level accounting ----------

test('usage buckets normalize prompt, cache read and output', () => {
  assert.deepEqual(bucketOf({ promptTokens: 1000, cacheRead: 900, outputTokens: 7 }), { cached: 900, uncached: 100, output: 7, prompt: 1000 });
  assert.deepEqual(bucketOf({ cachedTokens: 500, uncachedInputTokens: 20, outputTokens: 1 }), { cached: 500, uncached: 20, output: 1, prompt: 520 });
  assert.equal(bucketOf(null), null);
});

test('price is charged per token class, cache read far cheaper than a miss', () => {
  const coef = { miss: 5, hit: 0.05, out: 40 };
  const miss = priceBucket(coef, { cached: 0, uncached: 1e6, output: 0, prompt: 1e6 });
  const hit = priceBucket(coef, { cached: 1e6, uncached: 0, output: 0, prompt: 1e6 });
  assert.equal(miss, 5);
  assert.equal(Number(hit.toFixed(6)), 0.05);
});

test('a cycle closed by a cache-hit real request counts as effective and saves the kept prefix', () => {
  const now = 1_000;
  const ledger = new RoiLedger({ now: () => now, getConfig: () => ({}), getFit: () => null });
  const s = { id: 's1', title: 't', model: 'k3.1-pro', prefixTokens: 100000 };
  ledger.observeHeartbeat(s, { promptTokens: 100000, cacheRead: 99000, outputTokens: 1 }, now);
  ledger.observeHeartbeat(s, { promptTokens: 100000, cacheRead: 99000, outputTokens: 1 }, now + 1);
  const closed = ledger.observeReal(s, { promptTokens: 120000, cacheRead: 119000, outputTokens: 400 }, now + 2);
  assert.equal(closed.outcome, 'effective');
  // Saved tokens are capped at the kept prefix (100000), not the whole new prompt.
  assert.equal(closed.savedTokens, 100000);
  const r = ledger.summary();
  assert.equal(r.effective, 1);
  assert.equal(r.wasted, 0);
  assert.equal(r.cycles, 1);
  assert.equal(r.effectivePercent, 100);
  assert.equal(r.heartbeats, 2);
  assert.equal(r.grossSavedPct, null);
  assert.equal(r.netSavedPct, null);
  assert.equal(r.heartbeatCostPct, null);
  assert.equal(r.pricing.source, 'learning');
});

test('a real request that misses the cache turns the cycle into waste', () => {
  const ledger = new RoiLedger({ now: () => 1, getConfig: () => ({}), getFit: () => null });
  const s = { id: 's2', model: 'k3.1-pro', prefixTokens: 50000 };
  ledger.observeHeartbeat(s, { promptTokens: 50000, cacheRead: 49000, outputTokens: 1 }, 1);
  ledger.observeReal(s, { promptTokens: 50000, cacheRead: 1000, outputTokens: 20 }, 2);
  const r = ledger.summary();
  assert.equal(r.effective, 0);
  assert.equal(r.wasted, 1);
  assert.equal(r.wastedReasons.real_miss, 1);
  assert.equal(r.grossSavedPct, null);
  assert.equal(r.heartbeatCostPct, null);
  assert.equal(r.netSavedPct, null);
  assert.equal(ledger.totals.byModel['k3.1-pro'].cached, 49000);
});

test('stops and evictions close open cycles as waste and keep their cost', () => {
  const ledger = new RoiLedger({ now: () => 10, getConfig: () => ({}), getFit: () => null });
  const a = { id: 'a', model: 'k3', prefixTokens: 30000 };
  const b = { id: 'b', model: 'k3', prefixTokens: 30000 };
  ledger.observeHeartbeat(a, { promptTokens: 30000, cacheRead: 29000, outputTokens: 1 }, 1);
  ledger.observeHeartbeat(b, { promptTokens: 30000, cacheRead: 29000, outputTokens: 1 }, 1);
  ledger.closeWasted(a, 'break_even', 5);
  ledger.closeWasted(b, 'evicted', 6);
  const r = ledger.summary();
  assert.equal(r.wasted, 2);
  assert.equal(r.wastedReasons.break_even, 1);
  assert.equal(r.wastedReasons.evicted, 1);
  assert.equal(r.effectivePercent, 0);
  assert.equal(r.openCycles, 0);
  assert.equal(r.heartbeatCostPct, null);
  assert.equal(ledger.totals.byModel.k3.cached, 58000);
});

test('dual window roi prices 5 hour windows from fitted 5h coefficients and reports conversion ratio', () => {
  const fit = {
    samples: 120,
    windows: {
      '5h': {
        regions: 12,
        coef: { 'k3.1-pro|miss': 67.58, 'k3.1-pro|hit': 0.324, 'k3.1-pro|out': 525.6 },
      },
      month_total: {
        coef: { 'k3.1-pro|miss': 5.62, 'k3.1-pro|hit': 0.027, 'k3.1-pro|out': 43.8 },
      },
    },
  };
  const ledger = new RoiLedger({ now: () => 1, getConfig: () => ({}), getFit: () => fit });
  ledger.observeHeartbeat({ id: 's', model: 'k3.1-pro', prefixTokens: 100000 }, { promptTokens: 100000, cacheRead: 99000, outputTokens: 2 }, 1);
  const r = ledger.summary();
  const costs = (miss, hit, out) => (1000 * miss + 99000 * hit + 2 * out) / 1e6;
  const monthlyCost = costs(5.62, 0.027, 43.8);
  const shortCost = costs(67.58, 0.324, 525.6);
  assert.equal(r.netSavedPct, Number((-monthlyCost).toFixed(4)));
  assert.equal(r.netSaved5hPct, Number((-shortCost).toFixed(4)));
  assert.equal(r.fiveHourWindows, Number((-shortCost / 100).toFixed(2)));
  assert.equal(r.percentPerFiveHourWindow, Number((100 * monthlyCost / shortCost).toFixed(4)));
  assert.equal(r.fiveHourFit.available, true);
  assert.equal(r.fiveHourFit.samples, 12);
  assert.equal(r.pricing.windowId, 'month_total');
  assert.equal(r.pricing.source, 'fit');
  assert.equal(r.pricing.fitSamples, 120);
  assert.equal(r.pricing.fiveHourWindowId, '5h');
  assert.equal(r.pricing.fiveHourSource, 'fit');
  assert.equal(r.pricing.fitSamples5h, 12);
  assert.equal(r.pricing.models['k3.1-pro'].miss, 5.62);
  assert.equal(r.pricing.models['k3.1-pro'].hit, 0.027);
  assert.equal(r.pricing.fiveHourModels['k3.1-pro'].miss, 67.58);
  assert.ok(!('monthlyPlanPriceCny' in r));
  assert.ok(!('moneySavedCny' in r));
  assert.ok(!('fiveHourWindowsPerMonth' in r));

  const live = new RoiLedger({ now: () => 1, getConfig: () => ({}), getFit: () => fit });
  live.observeHeartbeat({ id: 'h1', model: 'k3.1-pro', prefixTokens: 100000 }, { promptTokens: 100000, cacheRead: 99000, outputTokens: 2 }, 1);
  assert.equal(live.summary().netSaved5hPct, Number((-shortCost).toFixed(4)));

  const monthOnly = new RoiLedger({
    now: () => 1,
    getConfig: () => ({}),
    getFit: () => ({ samples: 30, windows: { month_total: fit.windows.month_total } }),
  });
  monthOnly.observeHeartbeat({ id: 'h', model: 'k3.1-pro' }, { promptTokens: 100000, cacheRead: 99000, outputTokens: 2 });
  const m = monthOnly.summary();
  assert.equal(m.netSavedPct, Number((-monthlyCost).toFixed(4)));
  assert.equal(m.netSaved5hPct, null);
  assert.equal(m.fiveHourWindows, null);
  assert.equal(m.percentPerFiveHourWindow, null);
  assert.equal(m.fiveHourFit.available, false);
  assert.equal(m.pricing.fiveHourWindowId, null);
  assert.equal(m.pricing.fiveHourSource, null);
  assert.equal(m.pricing.fiveHourModels && Object.keys(m.pricing.fiveHourModels).length, 0);
});

test('pricing follows the online fit once it carries monthly coefficients', () => {
  const fit = {
    samples: 81,
    windows: {
      month_total: {
        coef: {
          'k3.1-pro|miss': 7.5, 'k3.1-pro|hit': 0.05, 'k3.1-pro|out': 60,
          'k3.2-flash|miss': 1.2, 'k3.2-flash|hit': 0.01, 'k3.2-flash|out': 30,
          'k3|miss': 6, 'k3|hit': 0.03, 'k3|out': 50,
        },
      },
    },
  };
  const ledger = new RoiLedger({ now: () => 1, getConfig: () => ({}), getFit: () => fit });
  const s = { id: 'f1', model: 'k3.1-pro', prefixTokens: 1000000 };
  ledger.observeHeartbeat(s, { promptTokens: 1000000, cacheRead: 990000, outputTokens: 0 }, 1);
  ledger.observeReal(s, { promptTokens: 1000000, cacheRead: 990000, outputTokens: 0 }, 2);
  const r = ledger.summary();
  assert.equal(r.pricing.source, 'fit');
  assert.equal(r.pricing.fitSamples, 81);
  assert.equal(r.pricing.models['k3.1-pro'].miss, 7.5);
  // Only the tokens actually served from cache can be saved: 990000 * (7.5 - 0.05) / 1e6.
  assert.equal(r.grossSavedPct, Number((990000 * (7.5 - 0.05) / 1e6).toFixed(4)));
});

test('restart keeps the ledger and turns a lost open cycle into waste', () => {
  const dir = tmpDir();
  const ledger = new RoiLedger({ now: () => 1, getConfig: () => ({}), getFit: () => null });
  const s = { id: 'kept', model: 'k3.1-pro', prefixTokens: 80000 };
  ledger.observeHeartbeat(s, { promptTokens: 80000, cacheRead: 79000, outputTokens: 1 }, 1);
  ledger.observeReal(s, { promptTokens: 80000, cacheRead: 79000, outputTokens: 30 }, 2);
  ledger.observeHeartbeat({ id: 'lost', model: 'k3', prefixTokens: 20000 }, { promptTokens: 20000, cacheRead: 19000, outputTokens: 1 }, 3);
  const before = ledger.summary();

  const { StateStore } = require('../src/persist');
  const engine = { sessions: new Map(), paused: false, totals: { heartbeats: 0, heartbeatCost: 0, savedEstimate: 0 }, roi: ledger };
  const store = new StateStore({ dir, engine, getConfig: () => ({}), limits: { debounceMs: 0 } });
  store.writeNow();

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(saved.roi.totals.effective, 1);
  assert.equal(saved.roi.open.length, 1);

  const engine2 = { sessions: new Map(), paused: false, totals: { heartbeats: 0, heartbeatCost: 0, savedEstimate: 0 } };
  engine2.roi = new RoiLedger({ now: () => 100, getConfig: () => ({}), getFit: () => null });
  const store2 = new StateStore({ dir, engine: engine2, getConfig: () => ({}), limits: { debounceMs: 0 } });
  store2.load();
  const after = engine2.roi.summary();
  assert.equal(after.effective, before.effective);
  assert.equal(after.wasted, 1, 'the cycle whose session disappeared is wasted');
  assert.equal(after.wastedReasons.restart, 1);
  assert.equal(after.grossSavedPct, before.grossSavedPct);
  assert.equal(after.openCycles, 0);
});

// ---------- through the proxy ----------

test('proxy counts an effective cycle, then a wasted stop, and exposes roi in /api/status', async () => {
  const mock = await startMock();
  const dir = tmpDir();
  const app = createApp(baseConfig(mock.port, dir));
  const addr = await app.listen();
  try {
    // Cold real request: establishes the prefix, opens no cycle.
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: { 'content-type': 'application/json', authorization: AUTH }, body: chatBody('ROI 场景') });
    let st = JSON.parse((await request(addr.port, 'GET', '/api/status')).text);
    assert.equal(st.roi.cycles, 0);

    const id = st.sessions[0].id;
    mock.state.cacheRead = 99000;
    await app.engine.pingById(id);
    mock.state.cacheRead = 99500;
    await app.engine.pingById(id);

    // A real turn on a warm cache: effective. Same prompt keeps the session id.
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: { 'content-type': 'application/json', authorization: AUTH }, body: chatBody('ROI 场景') });
    st = JSON.parse((await request(addr.port, 'GET', '/api/status')).text);
    assert.equal(st.roi.ok, true);
    assert.equal(st.roi.effective, 1);
    assert.equal(st.roi.cycles, 1);
    assert.equal(st.roi.heartbeats, 2);
    assert.ok(st.roi.savedTokens > 0);
    assert.equal(st.roi.netSavedPct, null);
    assert.equal(st.roi.pricing.source, 'learning');
    assert.equal(st.roi.netSaved5hPct, null);
    assert.equal(st.roi.fiveHourWindows, null);
    assert.equal(st.roi.percentPerFiveHourWindow, null);
    assert.equal(st.roi.fiveHourFit.available, false);

    // A second cycle, ended by hand: wasted.
    await app.engine.pingById(id);
    await request(addr.port, 'POST', '/api/sessions/' + id + '/stop', { body: '{}' });
    st = JSON.parse((await request(addr.port, 'GET', '/api/status')).text);
    assert.equal(st.roi.effective, 1);
    assert.equal(st.roi.wasted, 1);
    assert.equal(st.roi.wastedReasons.manual, 1);
    assert.equal(st.roi.cycles, 2);
    assert.equal(st.roi.effectivePercent, 50);

    // The session resumes on the next real turn, and a stop after a heartbeat
    // wastes that third cycle too.
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: { 'content-type': 'application/json', authorization: AUTH }, body: chatBody('ROI 场景') });
    mock.state.cacheRead = 99000;
    await app.engine.pingById(id);
    app.engine.stopById(id);
    st = JSON.parse((await request(addr.port, 'GET', '/api/status')).text);
    assert.equal(st.roi.cycles, 3);
    assert.equal(st.roi.effective, 1);
    assert.equal(st.roi.wasted, 2);
    assert.equal(st.roi.effectivePercent, 33.33);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('settings route returns 404 and roi ledger survives a restart without plan fields', async () => {
  const mock = await startMock();
  const dir = tmpDir();
  const app = createApp(baseConfig(mock.port, dir));
  const addr = await app.listen();
  let gross = 0;
  try {
    const gone = await request(addr.port, 'POST', '/api/settings', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ monthlyPlanPriceCny: 199 }) });
    assert.equal(gone.status, 404);
    assert.deepEqual(JSON.parse(gone.text), { ok: false, error: 'not_found' });

    const cfg = JSON.parse((await request(addr.port, 'POST', '/api/config', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ monthlyPlanPriceCny: 199 }) })).text);
    assert.ok(!('monthlyPlanPriceCny' in cfg.config));
    assert.ok(!('monthlyPlanPriceCny' in cfg.roi));

    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: { 'content-type': 'application/json', authorization: AUTH }, body: chatBody('累计结算') });
    const id = JSON.parse((await request(addr.port, 'GET', '/api/status')).text).sessions[0].id;
    mock.state.cacheRead = 99000;
    await app.engine.pingById(id);
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: { 'content-type': 'application/json', authorization: AUTH }, body: chatBody('累计结算') });
    const st = JSON.parse((await request(addr.port, 'GET', '/api/status')).text);
    gross = st.roi.grossSavedPct;
    assert.equal(st.roi.effective, 1);
    await sleep(250);
  } finally {
    await app.close();
    await mock.close();
  }

  const app2 = createApp({ ...baseConfig(mock.port, dir), quotaApiKey: AUTH.slice(7) });
  const addr2 = await app2.listen();
  try {
    const st = JSON.parse((await request(addr2.port, 'GET', '/api/status')).text);
    assert.equal(st.roi.effective, 1);
    assert.equal(st.roi.grossSavedPct, gross);
    assert.ok(!('monthlyPlanPriceCny' in st.roi));
    assert.ok(!('moneySavedCny' in st.roi));
    assert.equal(st.roi.fiveHourWindows, null);
  } finally {
    await app2.close();
    await mock.close();
  }
});

test('DELETE /api/sessions/:id removes the session, closes its open ROI cycle as evicted without permitting cross-origin deletion', async () => {
  const mock = await startMock();
  const app = createApp(baseConfig(mock.port, tmpDir()));
  const addr = await app.listen();
  try {
    await request(addr.port, 'POST', '/coding/v1/chat/completions', { headers: { 'content-type': 'application/json', authorization: AUTH }, body: chatBody('待移除会话') });
    mock.state.cacheRead = 99000;
    let st = JSON.parse((await request(addr.port, 'GET', '/api/status')).text);
    const id = st.sessions[0].id;
    await app.engine.pingById(id);
    st = JSON.parse((await request(addr.port, 'GET', '/api/status')).text);
    assert.equal(st.roi.openCycles, 1);

    const preflight = await request(addr.port, 'OPTIONS', '/api/sessions/' + id);
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);
    assert.equal(preflight.headers['access-control-allow-methods'], undefined);

    const del = await request(addr.port, 'DELETE', '/api/sessions/' + id);
    assert.equal(del.status, 200);
    assert.deepEqual(JSON.parse(del.text), { ok: true, id });
    assert.equal(del.headers['access-control-allow-origin'], undefined);
    assert.equal(del.headers['access-control-allow-methods'], undefined);

    st = JSON.parse((await request(addr.port, 'GET', '/api/status')).text);
    const ids = [];
    for (const s of st.sessions) { ids.push(s.id); for (const c of s.children || []) ids.push(c.id); }
    assert.ok(!ids.includes(id), 'removed id disappears from /api/status sessions');
    assert.equal(st.roi.openCycles, 0);
    assert.equal(st.roi.wasted, 1);
    assert.equal(st.roi.wastedReasons.evicted, 1);
    assert.equal(st.roi.recent[0].outcome, 'wasted');
    assert.equal(st.roi.recent[0].reason, 'evicted');
    assert.ok(st.recentEvents.some(e => e.type === 'removed' && e.sessionId === id && e.kind === 'state'));

    const missing = await request(addr.port, 'DELETE', '/api/sessions/' + id);
    assert.equal(missing.status, 404);
    assert.deepEqual(JSON.parse(missing.text), { ok: false, error: 'not_found' });
    assert.equal(app.engine.removeById(id), false);
  } finally {
    await app.close();
    await mock.close();
  }
});

test('console renders the roi row from window metrics without plan price controls', async () => {
  const mock = await startMock();
  const app = createApp(baseConfig(mock.port, tmpDir()));
  const addr = await app.listen();
  try {
    const ui = await request(addr.port, 'GET', '/');
    assert.equal(ui.status, 200);
    for (const needle of ['id="roiRow"', 'id="roiText"', 'id="roiHelp"', '净节约', '个 5 小时窗口', 'fiveHourWindows', 'percentPerFiveHourWindow']) {
      assert.ok(ui.text.includes(needle), 'expected HTML to contain ' + needle);
    }
    for (const needle of ['roiPrice', 'moneySavedCny', 'monthlyPlanPriceCny', '/api/settings', '算省钱']) {
      assert.ok(!ui.text.includes(needle), 'expected HTML not to contain ' + needle);
    }
  } finally {
    await app.close();
    await mock.close();
  }
});

test('pricing requires model coverage, revalues raw history and separates local accounts', () => {
  const { accountKeyOf } = require('../src/forecast');
  let fit, auth = { authorization: 'Bearer fixture-A' };
  const getAccountKey = () => accountKeyOf(auth);
  const create = () => new RoiLedger({ getAccountKey, getFit: () => fit });
  const old = { version: 1, totals: { savedTokens: 5000, grossSavedPct: 999 } };
  const ledger = create().load(old);
  const session = { id: 's', model: 'k3', headers: auth };
  const usage = { promptTokens: 1000, cacheRead: 900, outputTokens: 1 };
  ledger.observeHeartbeat(session, usage);
  ledger.observeReal(session, usage);
  assert.equal(ledger.summary().savedTokens, 900);
  assert.equal(ledger.summary().netSavedPct, null);
  const coef = { 'k3|miss': 20, 'k3|hit': 1, 'k3|out': 500 };
  fit = { windows: { month_total: { coef } } };
  assert.equal(ledger.summary().grossSavedPct, 0.0171);
  assert.equal(ledger.summary().netSavedPct, 0.0137);
  auth = { authorization: 'Bearer fixture-B' };
  ledger.observeHeartbeat(session, usage);
  assert.equal(ledger.summary().heartbeats, 0);
  ledger.observeHeartbeat({ ...session, model: 'kimi-for-coding', headers: auth }, usage);
  assert.equal(ledger.summary().netSavedPct, null);
  const doc = ledger.doc();
  assert.deepEqual(doc.legacy, old);
  assert.ok(!JSON.stringify(doc).includes('fixture-'));
  auth = session.headers;
  const again = create().load(doc);
  assert.equal(again.summary().heartbeats, 1);
  assert.equal(again.summary().savedTokens, 900);
  assert.ok(!JSON.stringify(again.summary()).includes(getAccountKey()));
});
