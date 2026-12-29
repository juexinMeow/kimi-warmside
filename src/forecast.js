'use strict';

const fs = require('node:fs');
const { scheduleRetry } = require('./persist');
const path = require('node:path');

const { createHash } = require('node:crypto');
const { isKimiOfficialModel } = require('./kimi-ledger');

// A digest is used only for local storage and request attribution. Unidentified
// traffic must not contribute to an authenticated profile.
function accountKeyOf(auth) {
  const key = String(auth?.authorization || auth?.apiKey || auth?.['x-api-key'] || '').trim().replace(/^Bearer\s+/i, '');
  return key ? createHash('sha256').update('kimi-quota-v3\0' + key).digest('hex') : null;
}

const TOKEN_CLASSES = ['miss', 'hit', 'out'];
const MIN_SAMPLES = 6;
const HALF_LIFE_DAYS = 7;
const REGION_CAP = 200;
const EVENT_CAP = 20;
const WRITE_DEBOUNCE_MS = 5 * 60 * 1000;
const MIN_DELTA = 0.02;
const ACTIVITY_WINDOW_MS = 10 * 60 * 1000;
const FUSE_TAU_MS = 4 * 60 * 1000;
const OBS_WINDOW_MS = 5 * 60 * 1000;
const RATIO_JUMP_THRESHOLD = 0.25;
const MAX_GAP_MS = 30 * 60000;

// A routing alias (including kimi-for-coding) does not identify a backend.
// Exclude the entire mixed observation instead of treating unknown usage as free.
function unpricedModels(r) {
  return [...new Set([r.tokens, r.leakTokens].flatMap(buckets =>
    Object.entries(buckets || {}).filter(([model, bucket]) =>
      !isKnownModel(model) && tokensTotal({ bucket }) > 0
    ).map(([model]) => model)))];
}
const HEARTBEATS_PER_MIN = 1 / 20; // one keep-warm replay every 20 minutes
const SNAPSHOT_RETENTION_MS = 6 * 3600 * 1000;

function isKnownModel(model) {
  return isKimiOfficialModel(model) && /^k3(?:\.\d+)?(?:-(?:pro|flash))?(?:-highspeed)?$/i.test(model);
}

function isFiveHourWindow(id) {
  return id === '5h';
}

function isMonthlyWindow(id) {
  return typeof id === 'string' && (id.startsWith('month') || id === 'monthly');
}

function isShortWindow(id, durationSeconds) {
  return isFiveHourWindow(id) || (Number(durationSeconds) > 0 && Number(durationSeconds) <= 86400);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function round(v, d) {
  if (!Number.isFinite(v)) return null;
  return Number(Number(v).toFixed(d));
}

// Non-negative coordinate descent with a ridge toward a prior per column.
//   columns: [{ key, prior, ridge }]
//   rows:    [{ weight, y, x: { key: number } }]
function nnlsFit(columns, rows, options = {}) {
  const maxIter = options.maxIter || 240;
  const tol = options.tol || 1e-7;
  if (!columns.length || !rows.length) return { coef: {}, iterations: 0, residual: null };
  const keys = columns.map(c => c.key);
  const coef = {};
  for (const c of columns) coef[c.key] = Number(c.prior) || 0;
  const xs = rows.map(r => ({
    weight: Number(r.weight) || 1,
    y: Number(r.y) || 0,
    vec: keys.map(k => Number(r.x && r.x[k]) || 0),
  }));
  const diag = keys.map((k, j) => xs.reduce((s, r) => s + r.weight * r.vec[j] * r.vec[j], 0));
  const col = columns.map(c => ({ prior: Number(c.prior) || 0, ridge: Math.max(1e-9, Number(c.ridge) || 1e-6) }));

  const residuals = xs.map(r => r.y - keys.reduce((sum, k, i) => sum + coef[k] * r.vec[i], 0));
  let iterations = 0;
  for (let iter = 0; iter < maxIter; iter++) {
    iterations = iter + 1;
    let maxDelta = 0;
    for (let j = 0; j < keys.length; j++) {
      let num = diag[j] * coef[keys[j]];
      for (let i = 0; i < xs.length; i++) num += xs[i].weight * residuals[i] * xs[i].vec[j];
      const den = diag[j] + col[j].ridge;
      const next = den > 0 ? Math.max(0, (num + col[j].ridge * col[j].prior) / den) : 0;
      const step = next - coef[keys[j]];
      for (let i = 0; i < xs.length; i++) residuals[i] -= step * xs[i].vec[j];
      const delta = Math.abs(step);
      if (delta > maxDelta) maxDelta = delta;
      coef[keys[j]] = next;
    }
    if (maxDelta < tol) break;
  }
  return { coef, iterations, residual: residualOf(xs, coef, keys) };
}

function residualOf(xs, coef, keys) {
  let sum = 0;
  let weight = 0;
  for (const r of xs) {
    let pred = 0;
    for (let k = 0; k < keys.length; k++) pred += coef[keys[k]] * r.vec[k];
    const err = r.y - pred;
    sum += r.weight * err * err;
    weight += r.weight;
  }
  return weight > 0 ? Number(Math.sqrt(sum / weight).toFixed(6)) : null;
}

// Price of a token bucket in percentage points. Tokens are raw counts,
// coefficients are %/MTok.
function priceOf(coef, bucket) {
  if (!coef || !bucket) return 0;
  const miss = Math.max(0, Number(bucket.uncachedInputTokens) || 0) + Math.max(0, Number(bucket.cacheWrite) || 0);
  const hit = Math.max(0, Number(bucket.cacheRead) || 0);
  const out = Math.max(0, Number(bucket.outputTokens) || 0);
  return (miss * (coef.miss || 0) + hit * (coef.hit || 0) + out * (coef.out || 0)) / 1e6;
}

function emptyBucket() {
  return { uncachedInputTokens: 0, cacheRead: 0, cacheWrite: 0, outputTokens: 0 };
}

function addTokens(target, sample) {
  const t = target || emptyBucket();
  t.uncachedInputTokens += Math.max(0, Number(sample.uncachedInputTokens) || 0);
  t.cacheRead += Math.max(0, Number(sample.cacheRead) || 0);
  t.cacheWrite += Math.max(0, Number(sample.cacheWrite) || 0);
  t.outputTokens += Math.max(0, Number(sample.outputTokens) || 0);
  return t;
}

// Per-model buckets from a flat sample list.
function bucketsOf(samples) {
  const out = Object.create(null);
  for (const s of samples) {
    const model = isKnownModel(s.model) ? s.model.toLowerCase() : 'unknown';
    out[model] = addTokens(out[model], s);
  }
  return out;
}

function tokensTotal(tokens) {
  let sum = 0;
  for (const t of Object.values(tokens || {})) {
    sum += (Number(t.uncachedInputTokens) || 0) + (Number(t.cacheRead) || 0) + (Number(t.cacheWrite) || 0) + (Number(t.outputTokens) || 0);
  }
  return sum;
}

function coefficientOf(fit, windowId, model) {
  const win = fit?.windows?.[windowId];
  const result = {};
  for (const cls of TOKEN_CLASSES) {
    const value = win?.coef?.[model + '|' + cls];
    if (Number.isFinite(value)) result[cls] = value;
  }
  return result;
}

function features(tokens) {
  const result = {};
  for (const [model, t] of Object.entries(tokens || {})) {
    const values = [Number(t.uncachedInputTokens || 0) + Number(t.cacheWrite || 0), t.cacheRead, t.outputTokens];
    values.forEach((value, i) => {
      if (value > 0) result[model + '|' + TOKEN_CLASSES[i]] = value / 1e6;
    });
  }
  return result;
}

function qualityOf(r) {
  if (unpricedModels(r).length) return 'unpriced';
  if (!(r.endTs > r.startTs) || !Number.isFinite(r.delta) || r.delta <= 0 || r.delta > 100 ||
      !tokensTotal(r.tokens) || Object.values(r.tokens).some(t => Object.values(t).some(n => !Number.isFinite(n) || n < 0))) return 'invalid';
  if (!(r.resetAt > r.endTs)) return 'unknown_epoch';
  if (r.endTs - r.startTs > MAX_GAP_MS) return 'gap';
  // Wire data has no reliable account identity. Do not assign bypass traffic
  // to this account or guess its price using the interval being measured.
  if (tokensTotal(r.leakTokens) || r.leakPct) return 'unattributed';
  if (r.delta + 1e-8 < (Number(r.quantum) || 0)) return 'below_resolution';
  return 'ok';
}

// Learn on normalized token columns so a rare output token is not penalized
// more heavily than a cache hit. A tiny numerical ridge is centered on zero.
// The orthogonal basis also checks if a new token mix can be priced at all.
// E.g. an identical warm prompt repeated six times cannot price a cold prompt.
function trainWindow(list, now) {
  const rows = list.map(r => ({
    weight: Math.pow(2, -(now - r.endTs) / (86400000 * HALF_LIFE_DAYS)),
    y: r.delta, x: features(r.tokens),
  }));
  const keys = [...new Set(rows.flatMap(r => Object.keys(r.x)))];
  const scale = {}, support = {};
  for (const key of keys) {
    scale[key] = Math.max(...rows.map(r => r.x[key] || 0));
    support[key] = rows.filter(r => r.x[key] > 0).length;
  }
  const basis = [];
  for (const row of rows) {
    for (const k of Object.keys(row.x)) row.x[k] /= scale[k];
    const vec = keys.map(k => row.x[k] || 0);
    const norm = orthogonalize(vec, basis);
    if (norm > 1e-3) basis.push(vec.map(v => v / norm));
  }
  const win = { regions: list.length, updatedAt: now, coef: {}, keys, basis, scale, support, rates: {}, residual: null };
  if (list.length < MIN_SAMPLES) return win;
  const fit = nnlsFit(keys.map(key => ({ key, ridge: 1e-8 })), rows, { maxIter: 80 });
  win.residual = fit.residual;
  for (const key of keys) {
    if (support[key] < 3) continue;
    win.rates[key] = fit.coef[key] / scale[key];
    if (canEstimate(win, { [key]: 1 })) win.coef[key] = win.rates[key];
  }
  return win;
}

function orthogonalize(vec, basis) {
  for (const b of basis) {
    const dot = b.reduce((sum, v, i) => sum + v * vec[i], 0);
    for (let i = 0; i < b.length; i++) vec[i] -= b[i] * dot;
  }
  return Math.hypot(...vec);
}

function canEstimate(win, x) {
  if (!win || !Object.keys(x).length || !Object.keys(x).every(k => Number.isFinite((win.rates || win.coef)[k]))) return false;
  if (!win.basis || win.basis.length === win.keys.length) return true;
  const vec = win.keys.map(k => (x[k] || 0) / win.scale[k]);
  const norm = Math.hypot(...vec);
  return orthogonalize(vec, win.basis) < 0.02 * norm;
}

function predict(win, tokens) {
  const x = features(tokens);
  if (!canEstimate(win, x)) return null;
  const result = Object.entries(x).reduce((sum, [k, v]) => sum + v * (win.rates || win.coef)[k], 0);
  return result > 0 && Number.isFinite(result) ? result : null;
}

function fitCoefficients(regions, now = Date.now()) {
  const groups = new Map();
  for (const r of regions) {
    if (!r?.window || r.suspect || r.quality === 'below_resolution' || r.endTs > now || qualityOf(r) !== 'ok') continue;
    if (!groups.has(r.window)) groups.set(r.window, []);
    groups.get(r.window).push(r);
  }
  const out = { windows: Object.create(null), samples: 0, residual: null };
  for (const [id, list] of groups) {
    const win = trainWindow(list, now);
    out.windows[id] = win;
    out.samples += list.length;
    if (win.residual != null) out.residual = Math.max(out.residual || 0, win.residual);
  }
  return out;
}

// ---------- snapshots and regions ----------

function snapshotWindows(snapshot) {
  const list = [];
  if (snapshot && Array.isArray(snapshot.windows)) {
    for (const w of snapshot.windows) {
      if (!w || !w.id || w.usedPercent == null || !Number.isFinite(Number(w.usedPercent))) continue;
      list.push({
        id: w.id,
        usedPercent: Number(w.usedPercent),
        resetAt: Number(w.resetAt) || null,
        durationSeconds: Number(w.durationSeconds) || null,
        limit: Number(w.limit) || null,
      });
    }
  }
  if (snapshot && snapshot.usedPercent !== null && snapshot.usedPercent !== undefined && Number.isFinite(Number(snapshot.usedPercent))) {
    if (!list.some(w => w.id === '5h')) {
      list.push({ id: '5h', usedPercent: Number(snapshot.usedPercent), resetAt: Number(snapshot.resetAt) || null, durationSeconds: 5 * 3600, limit: null });
    }
  }
  return list;
}

function fingerprintOf(w) {
  return [w.id, w.durationSeconds, w.limit].join(':');
}

// ---------- two-sided CUSUM ----------

function cusumStep(prev, ratio, options = {}) {
  const threshold = Number(options.threshold) || 0.25;
  const drift = Number(options.drift) || 0.06;
  const limit = Number(options.limit) || 3;
  const deviation = Number.isFinite(ratio) && ratio > 0 ? ratio - 1 : 0;
  const plus = Math.max(0, (prev ? prev.plus : 0) + (deviation > 0 ? deviation - drift : 0));
  const minus = Math.max(0, (prev ? prev.minus : 0) + (deviation < 0 ? -deviation - drift : 0));
  const streakUp = deviation > threshold ? (prev ? prev.streakUp : 0) + 1 : 0;
  const streakDown = deviation < -threshold ? (prev ? prev.streakDown : 0) + 1 : 0;
  let verdict = null;
  if (streakUp >= limit) verdict = { direction: 'shrunk', consecutive: streakUp, deviation };
  else if (streakDown >= limit) verdict = { direction: 'expanded', consecutive: streakDown, deviation };
  return {
    plus: round(Math.min(plus, 200), 4),
    minus: round(Math.min(minus, 200), 4),
    streakUp,
    streakDown,
    verdict,
  };
}

'use strict';

// From here on: judgement, ETA, storage, and the running forecaster.

// ---------- judgement ----------

const STATUS_BADGE = {
  window_added: { kind: 'window', label: '窗口更新' },
  window_removed: { kind: 'window', label: '窗口更新' },
  window_resized: { kind: 'window', label: '窗口调整' },
  window_limit_changed: { kind: 'window', label: '窗口调整' },
  window_jump: { kind: 'window', label: '窗口跳变' },
  quota_shrunk: { kind: 'cut', label: '用量高于本地预测' },
  quota_expanded: { kind: 'expand', label: '用量低于本地预测' },
};

// The signature of a window as far as the user can see it: id, duration and
// limit. A change means Kimi resized the window (cut or expansion) or started
// reporting a different duration, which is recorded and shown as an event.
function structureEvents(prevWindows, nextWindows, at) {
  const events = [];
  const prev = new Map((prevWindows || []).map(w => [w.id, w]));
  const next = new Map((nextWindows || []).map(w => [w.id, w]));
  for (const [id, w] of next) {
    const p = prev.get(id);
    if (!p) {
      events.push({ at, type: 'window_added', window: id, from: null, to: w.limit });
      continue;
    }
    if (differs(p.durationSeconds, w.durationSeconds)) events.push({ at, type: 'window_resized', window: id, from: p.durationSeconds, to: w.durationSeconds });
    if (p.limit !== null && w.limit !== null && differs(p.limit, w.limit)) events.push({ at, type: 'window_limit_changed', window: id, from: p.limit, to: w.limit });
    if (p.resetAt && w.resetAt && Math.abs(p.resetAt - w.resetAt) > 86400000) events.push({ at, type: 'window_jump', window: id, from: p.resetAt, to: w.resetAt });
  }
  for (const [id] of prev) {
    if (!next.has(id)) events.push({ at, type: 'window_removed', window: id, from: null, to: null });
  }
  return events;
}

function differs(a, b) {
  if (a === null || b === null || a === undefined || b === undefined) return false;
  return Math.abs(Number(a) - Number(b)) > Math.max(1, Math.abs(Number(a)) * 0.01);
}

// Compare each interval with prices learned strictly before it opened.
function judgeRegions(regions, _fit, now = Infinity, options = {}) {
  const state = new Map();
  const out = [];
  for (const r of [...regions].sort((a, b) => a.endTs - b.endTs)) {
    const id = r.window;
    const older = out.filter(item => item.window === id && item.endTs <= r.startTs);
    const missing = unpricedModels(r);
    let quality = r.endTs > now ? 'future' : qualityOf(r);
    const reference = quality === 'ok' && older.length >= MIN_SAMPLES ?
      fitCoefficients(older, r.startTs).windows[id] : null;
    const predicted = predict(reference, r.tokens);
    const actual = r.delta;
    const ratio = predicted > 0 ? actual / predicted : null;
    const quantum = Number(r.quantum) || (isFiveHourWindow(id) ? 1 : 0.01);
    if (quality === 'ok') {
      if (ratio === null) quality = 'learning';
      else if (predicted + 1e-6 < quantum) quality = 'below_resolution';
    }
    const prev = state.get(id);
    const adjacent = prev && prev.resetAt === r.resetAt && prev.epoch === r.epoch &&
      r.startTs === prev.endTs && r.endTs - prev.endTs <= MAX_GAP_MS;
    // Allow for display rounding as well as residual variation in the user's
    // own history. Hold out the first outlier so it cannot move the baseline.
    const margin = Math.max(quantum / 2, 2 * (reference?.residual || 0));
    const comparable = quality === 'ok' && Math.abs(actual - predicted) > margin;
    const cusum = cusumStep(adjacent ? prev.cusum : null, comparable ? ratio : null, options);
    const item = { ...r, predicted: round(predicted, 6), actual: round(actual, 6),
      ratio: round(ratio, 4), missing, quality, cusum,
      suspect: !!r.suspect || !!(cusum.streakUp || cusum.streakDown) };
    state.set(id, item);
    out.push(item);
  }
  return out;
}

// ---------- pace ----------

function meanStreamOf(samples) {
  const withStream = (samples || []).filter(s => Number(s.streamMs) > 0);
  if (!withStream.length) return 0;
  return withStream.reduce((sum, s) => sum + Number(s.streamMs), 0) / withStream.length;
}

// Steps per minute from the mean gap, with the streaming bound underneath: a
// serial agent cannot exceed 60/meanStream steps per minute, and the mean gap
// already includes tool calls, thinking and idle time.
function paceOf(samples, windowMs) {
  if (!samples || !samples.length) return { steps: 0, perMin: 0, meanGapMs: 0, meanStreamMs: 0, streamPerMin: 0 };
  const ts = samples.map(s => s.ts).sort((a, b) => a - b);
  const first = ts[0];
  const last = ts[ts.length - 1];
  const span = Math.max(60000, Math.min(windowMs || ACTIVITY_WINDOW_MS, Math.max(last - first, 60000)));
  const meanGap = samples.length > 1 ? (last - first) / (samples.length - 1) : 0;
  const meanStream = meanStreamOf(samples);
  const byGap = (samples.length / span) * 60000;
  const byStream = meanStream > 0 ? 60000 / Math.max(1000, meanStream) : Infinity;
  return {
    steps: samples.length,
    perMin: Math.min(byGap, byStream),
    meanGapMs: Math.round(meanGap),
    meanStreamMs: Math.round(meanStream),
    streamPerMin: meanStream > 0 ? byStream : 0,
  };
}

// One representative step per agent: the mean bucket of its recent steps is
// what each future step of that agent costs at its current context.
function representativeBucket(samples) {
  if (!samples || !samples.length) return null;
  const sum = emptyBucket();
  for (const s of samples) addTokens(sum, s);
  const n = samples.length;
  const bucket = {
    uncachedInputTokens: sum.uncachedInputTokens / n,
    cacheRead: sum.cacheRead / n,
    cacheWrite: sum.cacheWrite / n,
    outputTokens: sum.outputTokens / n,
    model: samples[samples.length - 1].model || 'unknown',
  };
  bucket.hitRate = bucket.cacheRead / Math.max(1, bucket.cacheRead + bucket.uncachedInputTokens + bucket.cacheWrite);
  return bucket;
}

function groupByAgent(samples, now, windowMs) {
  const byAgent = new Map();
  for (const s of samples || []) {
    if (s.ts > now || now - Number(s.ts) > windowMs) continue;
    const id = s.sessionId ? JSON.stringify([s.sessionId, s.agentId || 'main']) : s.agentId || 'main';
    const list = byAgent.get(id) || [];
    list.push(s);
    byAgent.set(id, list);
  }
  return byAgent;
}

// Proxied steps and wire steps describe the same calls, so per agent the wire
// sample wins and only proxy samples newer than the newest wire sample are
// added; a proxied request is never counted twice.
function activitySamples(wireSamples, proxySamples, now, windowMs = ACTIVITY_WINDOW_MS) {
  const out = [];
  const wire = groupByAgent(wireSamples, now, windowMs);
  const proxy = groupByAgent(proxySamples, now, windowMs);
  for (const [agentId, list] of wire) {
    const newest = Math.max(...list.map(s => s.ts));
    for (const s of list) out.push({ ...s, agentId });
    for (const p of proxy.get(agentId) || []) {
      if (p.ts > newest) out.push({ ...p, agentId });
    }
  }
  for (const [agentId, list] of proxy) {
    if (wire.has(agentId)) continue;
    for (const s of list) out.push({ ...s, agentId });
  }
  return out;
}

function activeAgentsOf(samples, now, windowMs = ACTIVITY_WINDOW_MS) {
  const byAgent = new Map();
  for (const s of samples || []) {
    if (s.ts > now || now - Number(s.ts) > windowMs) continue;
    if (sampleTokens(s) <= 0) continue;
    const list = byAgent.get(s.agentId) || [];
    list.push(s);
    byAgent.set(s.agentId, list);
  }
  const out = [];
  for (const [agentId, list] of byAgent) {
    list.sort((a, b) => a.ts - b.ts);
    out.push({ agentId, samples: list, lastTs: list[list.length - 1].ts, model: list[list.length - 1].model });
  }
  out.sort((a, b) => b.lastTs - a.lastTs);
  return out;
}

function sampleTokens(s) {
  if (!s) return 0;
  return (Number(s.uncachedInputTokens) || 0) + (Number(s.cacheRead) || 0) + (Number(s.cacheWrite) || 0) + (Number(s.outputTokens) || 0);
}

// ---------- ETA ----------

// Slope of one window's reading over the trailing minutes. A reset inside the
// span invalidates the stretch, and fewer than two points is no evidence.
function observedRate(series, now, windowMs = OBS_WINDOW_MS) {
  if (!series || series.length < 2) return null;
  const usable = series.filter(p => Number.isFinite(p.at) && Number.isFinite(p.usedPercent) && p.at <= now && p.at >= now - windowMs);
  if (usable.length < 2) return null;
  let gain = 0;
  let span = 0;
  for (let i = 1; i < usable.length; i++) {
    const a = usable[i - 1];
    const b = usable[i];
    if (b.usedPercent < a.usedPercent) { gain = 0; span = 0; continue; }
    gain += b.usedPercent - a.usedPercent;
    span += (b.at - a.at) / 60000;
  }
  if (span <= 0) return null;
  return { perMin: gain / span, spanMin: span, samples: usable.length, lastAt: usable[usable.length - 1].at };
}

// The observed slope decays with a 4 minute half-life: the model rate leads
// (so a change in concurrency shows up at once) while the observed slope keeps
// the number honest through a tool pause of a few minutes.
function fuseRates(modelRate, obs, now, tauMs = FUSE_TAU_MS) {
  if (!obs || !Number.isFinite(obs.perMin)) {
    return { rate: Math.max(0, modelRate), alpha: 0, source: modelRate > 0 ? 'model' : 'idle' };
  }
  if (!(modelRate > 0)) return { rate: Math.max(0, obs.perMin), alpha: 1, source: 'observed' };
  const age = Math.max(0, now - (obs.lastAt || now));
  const alpha = clamp(Math.pow(0.5, age / tauMs), 0.2, 0.85);
  return { rate: modelRate * (1 - alpha) + obs.perMin * alpha, alpha: round(alpha, 3), source: 'fused' };
}

function statusOf(used, cutoff, hardStop, paused) {
  if (used >= hardStop) return 'exhausted';
  if (used >= cutoff) return 'cutoff';
  if (paused) return 'paused';
  return 'ok';
}

// Estimates every field the UI, the tray card and the API expose.
function estimateEta(input) {
  const now = input.now;
  const snapshot = input.snapshot || {};
  const used = clamp(Number(input.usedPercent ?? snapshot.usedPercent ?? 0), 0, 100);
  const cutoff = Number(input.cutoffPercent ?? 90);
  const hardStop = Number(input.hardStopPercent ?? 97);
  const resetAt = Number(input.resetAt) || null;
  const resetInMin = resetAt ? (resetAt - now) / 60000 : null;
  const fit = input.fit || { windows: {} };
  const windowId = input.windowId || '5h';
  const agents = input.agents || [];

  const packets = [];
  const windowFit = fit.windows?.[windowId];
  let unpriced = false;
  let learning = !(windowFit?.regions >= MIN_SAMPLES);
  let modelRate = 0;
  let dutyMs = 0;
  for (const a of agents) {
    const bucket = representativeBucket(a.samples);
    if (!bucket) continue;
    const pace = paceOf(a.samples, ACTIVITY_WINDOW_MS);
    if (a.samples.some(sample => !isKnownModel(sample.model))) unpriced = true;
    const totalCost = predict(windowFit, bucketsOf(a.samples));
    const stepCost = totalCost === null ? null : totalCost / a.samples.length;
    if (stepCost === null) learning = true;
    const rate = stepCost === null ? null : pace.perMin * stepCost;
    modelRate += rate || 0;
    dutyMs += a.samples.reduce((s, x) => s + (Number(x.streamMs) || 0), 0);
    packets.push({
      agentId: a.agentId,
      model: bucket.model,
      stepsPerMin: round(pace.perMin, 2),
      stepCost,
      ratePerMin: rate,
      hitRate: round(bucket.hitRate * 100, 2),
      meanStreamMs: pace.meanStreamMs,
      meanGapMs: pace.meanGapMs,
      steps: pace.steps,
      contextTokens: Math.round(bucket.cacheRead + bucket.uncachedInputTokens + bucket.cacheWrite),
      outputTokens: Math.round(bucket.outputTokens),
    });
  }
  learning ||= unpriced;
  const heartbeat = sampleTokens(input.heartbeatBucket) && isShortWindow(windowId, input.durationSeconds)
    ? predict(windowFit, { [input.heartbeatBucket.model]: input.heartbeatBucket }) : null;
  if (heartbeat) modelRate += heartbeat * HEARTBEATS_PER_MIN;

  const obs = observedRate(input.series, now, input.obsWindowMs || OBS_WINDOW_MS);
  const fused = learning ? { rate: null, alpha: 0, source: 'learning' } : fuseRates(modelRate, obs, now);
  const rate = fused.rate;

  let status = statusOf(used, cutoff, hardStop, !!input.paused);
  if (status === 'ok' && learning) status = 'learning';
  const toCutoff = Math.max(0, cutoff - used);
  const toFull = Math.max(0, 100 - used);
  const etaToCutoffMinutes = toCutoff <= 0 ? 0 : (rate > 0 ? toCutoff / rate : null);
  const etaToFullMinutes = toFull <= 0 ? 0 : (rate > 0 ? toFull / rate : null);
  const survivesUntilReset = learning || resetInMin === null ? null : (rate <= 0 ? true : resetInMin * rate < toFull);

  // Typical step: the average of every active agent's representative step.
  let typicalCost = 0;
  let typicalModel = null;
  for (const p of packets) {
    typicalCost += p.stepCost;
    typicalModel = typicalModel || p.model;
  }
  if (packets.length) typicalCost /= packets.length;
  if (learning) typicalCost = null;
  if (!typicalModel) typicalModel = dominantModel(input.buckets);

  // Cold-cache comparison: an agent still sends the same mean prompt every
  // step; only the prefix is no longer cached. Steps per minute are the same,
  // so the cold step cost replaces the warm one directly.
  const contextTokens = Math.max(0, Number(input.contextTokens) || 0) || meanPromptTokens(packets);
  const stepsPerMin = packets.reduce((s, p) => s + p.stepsPerMin, 0);
  const coldStepCost = !learning && contextTokens > 0 ? priceOf(coefficientOf(fit, windowId, typicalModel), { uncachedInputTokens: contextTokens, cacheRead: 0, cacheWrite: 0, outputTokens: 0 }) : 0;
  const coldCacheEtaMinutes = toCutoff > 0 && coldStepCost > 0 && stepsPerMin > 0
    ? round(toCutoff / (coldStepCost * stepsPerMin), 1)
    : null;

  const totalSpanMs = Math.max(ACTIVITY_WINDOW_MS, ...agents.map(a => now - a.samples[0].ts));
  return {
    ok: true,
    status,
    learning,
    unpriced,
    minSamples: MIN_SAMPLES,
    fitSamples: windowFit?.regions || 0,
    usedPercent: round(used, 2),
    cutoffPercent: cutoff,
    hardStopPercent: hardStop,
    resetAt,
    resetInMinutes: resetInMin === null ? null : round(resetInMin, 1),
    ratePerMin: round(rate, 4),
    modelRatePerMin: learning ? null : round(modelRate, 4),
    observedRatePerMin: obs ? round(obs.perMin, 4) : null,
    heartbeatPerMin: heartbeat ? round(heartbeat * HEARTBEATS_PER_MIN, 4) : null,
    fusedWeight: fused.alpha,
    source: fused.source,
    etaToCutoffMinutes: etaToCutoffMinutes === null ? null : round(etaToCutoffMinutes, 1),
    etaToFullMinutes: etaToFullMinutes === null ? null : round(etaToFullMinutes, 1),
    survivesUntilReset,
    estimatedTurnsLeft: typicalCost > 0 ? Math.floor(toCutoff / typicalCost) : null,
    coldCacheEtaMinutes,
    typicalModel,
    typicalStepCost: round(typicalCost, 4),
    contextTokens,
    activeConcurrency: packets.length,
    dutyCyclePercent: round(clamp(dutyMs / Math.max(60000, totalSpanMs), 0, 1) * 100, 1),
    agents: packets,
  };
}

function dominantModel(buckets) {
  let best = null;
  let bestTotal = 0;
  for (const [model, b] of Object.entries(buckets || {})) {
    const total = tokensTotal({ b });
    if (total > bestTotal) { bestTotal = total; best = model; }
  }
  return best || 'unknown';
}

// Mean prompt size of the active steps, used as the context when no explicit
// context size is known.
function meanPromptTokens(packets) {
  let sum = 0;
  let n = 0;
  for (const p of packets) {
    if (!(p.contextTokens > 0)) continue;
    sum += p.contextTokens;
    n += 1;
  }
  return n ? sum / n : 0;
}

// ---------- storage ----------

function atomicWriteJson(file, doc, maxBytes) {
  const text = JSON.stringify(doc);
  if (maxBytes && Buffer.byteLength(text) > maxBytes) throw new Error('fit document exceeds ' + maxBytes + ' bytes');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  return Buffer.byteLength(text);
}

// The file changes at most once per debounce window: a quota poll every 60
// seconds must not rewrite it each time, and every write is atomic. The latest
// document is kept here so the debounced write does not need one handed in.
class FitStore {
  constructor(options = {}) {
    this.dir = options.dir || null;
    this.file = this.dir ? path.join(this.dir, 'fit.json') : null;
    this.now = options.now || Date.now;
    this.debounceMs = options.debounceMs || WRITE_DEBOUNCE_MS;
    this.dirty = false;
    this.timer = null;
    this.lastWriteAt = 0;
    this.writes = 0;
    this.lastBytes = 0;
    this.lastError = null;
    this.pending = null;
  }

  load() {
    if (!this.file) return null;
    let doc;
    try { doc = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return null; }
    return doc && typeof doc === 'object' ? doc : null;
  }

  // `doc` is optional: when given it replaces the pending document, otherwise
  // the last one handed in is written.
  markDirty(doc) {
    if (doc) this.pending = doc;
    if (!this.file || this.closed) return;
    this.dirty = true;
    if (this.timer) return;
    const wait = Math.max(0, this.debounceMs - (this.now() - this.lastWriteAt));
    this.timer = setTimeout(() => { this.timer = null; this.writePending(); }, wait);
    this.timer.unref?.();
  }

  writePending() {
    if (!this.pending) { this.dirty = false; return 0; }
    return this.flush(this.pending);
  }

  flush(doc) {
    if (doc) this.pending = doc;
    const target = this.pending;
    if (!target) return 0;
    if (!this.file) { this.dirty = false; return 0; }
    try {
      const bytes = atomicWriteJson(this.file, target, FIT_LIMITS.bytes);
      this.lastBytes = bytes;
      this.writes += 1;
      this.lastWriteAt = this.now();
      this.lastError = null;
      this.failures = 0;
      this.dirty = false;
      return bytes;
    } catch (e) {
      this.lastError = e.code || "write_failed";
      scheduleRetry(this, () => this.writePending());
      return 0;
    }
  }

  close(doc) {
    this.closed = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (doc) this.pending = doc;
    if (this.pending) this.flush(this.pending);
  }
}

// ---------- the running forecaster ----------

// Each window keeps its own open span. A span accumulates the reading delta,
// the wire tokens and the proxied tokens until it is long enough to be a
// region; then it closes, becomes a region, and a new span starts. Tokens are
// attributed by timestamp, so a sample belongs to exactly one span even when
// several polls arrive within the same minute.
class Forecaster {
  constructor(options = {}) {
    this.getConfig = options.getConfig || (() => ({}));
    this.quota = options.quota || null;
    this.ledger = options.ledger || null;
    this.getProxySamples = options.getProxySamples || (() => []);
    this.getSessions = options.getSessions || (() => []);
    this.isPaused = options.isPaused || (() => false);
    this.now = options.now || Date.now;
    const cfg = this.getConfig() || {};
    this.dataDir = options.dataDir !== undefined ? options.dataDir : (cfg.dataDir || null);
    this.getAccountKey = options.getAccountKey;
    this.resetProfile(this.getAccountKey ? this.getAccountKey() : 'standalone');
  }

  resetProfile(key) {
    this.accountKey = key;
    const dir = key && this.dataDir ? path.join(this.dataDir, 'profiles', accountKeyOf({ apiKey: key })) : null;
    this.store = new FitStore({ dir, now: this.now });
    this.structure = null;
    this.startedAt = 0;
    this.regions = [];
    this.events = [];
    this.warnings = [];
    this.epochs = new Map();
    this.fits = { windows: {}, samples: 0 };
    this.spans = new Map();
    this.readings = [];
    this.judged = [];
    this.lastAt = 0;
  }

  syncAccount() {
    if (!this.getAccountKey) return;
    const key = this.getAccountKey();
    if (this.accountKey === key) return;
    this.store.close();
    this.resetProfile(key);
    this.load();
    // No span or warning may bridge an intervening account.
    this.spans.clear();
    this.readings = [];
    this.warnings = [];
    for (const w of this.structure?.windows || []) this.epochs.set(w.id, this.now());
  }

  cfg() { return this.getConfig() || {}; }

  minDelta() {
    const v = Number(this.cfg().forecastMinDelta);
    return Number.isFinite(v) && v > 0 ? v : MIN_DELTA;
  }

  ratioThreshold() {
    const v = Number(this.cfg().forecastRatioThreshold);
    return Number.isFinite(v) && v > 0 ? v : RATIO_JUMP_THRESHOLD;
  }

  // ---- persistence ----

  load() {
    const doc = this.store.load();
    if (!doc || doc.version !== 3) return this;
    if (Array.isArray(doc.regions)) this.regions = doc.regions.filter(r => r && r.window && Number.isFinite(r.delta)).map(r => ({ ...r, suspect: !!r.suspect }));
    if (Array.isArray(doc.events)) this.events = doc.events.slice(0, FIT_LIMITS.events).map(e => ({ ...e }));
    for (const old of (Array.isArray(doc.warnings) ? doc.warnings : [])) {
      if (!this.events.some(e => e.at === old.at && e.type === old.type && e.window === old.window)) this.events.push(old);
    }
    this.events.sort((a, b) => b.at - a.at);
    this.events.length = Math.min(this.events.length, FIT_LIMITS.events);
    if (doc.structure && typeof doc.structure === 'object') this.structure = doc.structure;
    for (const [id, epoch] of Object.entries(doc.epochs || {})) this.epochs.set(id, epoch);
    if (Array.isArray(doc.spans)) {
      for (const s of doc.spans) {
        if (!s || typeof s.window !== 'string' || !Number.isFinite(s.at)) continue;
        this.spans.set(s.window, {
          window: s.window,
          startAt: Number(s.startAt) || Number(s.at),
          at: Number(s.at),
          usedPercent: Number(s.usedPercent),
          resetAt: Number(s.resetAt) || null,
          delta: Number(s.delta) || 0,
          wire: s.wire || {},
          proxy: s.proxy || {},
        });
      }
    }
    this.lastAt = Number(doc.lastAt) || 0;
    if (Array.isArray(doc.readings)) this.readings = doc.readings.filter(r => Number.isFinite(r.at) && Number.isFinite(r.usedPercent)).map(r => ({ ...r }));
    this.trim(this.now());
    this.recompute(this.now(), false);
    return this;
  }

  trim(now) {
    if (this.regions.length > FIT_LIMITS.regions) this.regions.splice(0, this.regions.length - FIT_LIMITS.regions);
    const stale = now - SNAPSHOT_RETENTION_MS;
    if (this.readings.length && this.readings[0].at < stale) this.readings = this.readings.filter(r => r.at >= stale);
  }

  doc() {
    return {
      version: 3,
      epochs: Object.fromEntries(this.epochs),
      savedAt: this.now(),
      regions: this.regions.slice(-FIT_LIMITS.regions),
      events: this.events.slice(0, FIT_LIMITS.events),
      warnings: this.warnings.slice(0, 4),
      structure: this.structure,
      spans: [...this.spans.values()].map(s => ({ ...s })),
      readings: this.readings.slice(-FIT_LIMITS.snapshots),
      lastAt: this.lastAt,
    };
  }

  flush() { return this.store.flush(this.doc()); }

  close() { this.store.close(this.doc()); }

  // ---- ingestion ----

  // Called after every successful /usages poll with the full window list.
  observe(snapshot, options = {}) {
    this.syncAccount();
    if (!this.accountKey || snapshot?.error || snapshot?.source === 'override') return this.value();
    const at = Number(options.at) || Number(snapshot && snapshot.checkedAt) || this.now();
    const windows = snapshotWindows(snapshot);
    if (at <= this.lastAt || at > this.now()) return this.value();
    if (!this.startedAt) this.startedAt = at;
    if (this.getAccountKey && this.startedAt === at) this.spans.clear();
    if (!windows.length) {
      for (const id of this.spans.keys()) this.epochs.set(id, at);
      this.spans.clear();
      this.warnings = [];
      this.lastAt = at;
      this.store.markDirty(this.doc());
      return this.value();
    }
    this.lastAt = at;
    for (const w of windows) {
      const old = this.structure?.windows?.find(v => v.id === w.id);
      const changed = old && fingerprintOf(old) !== fingerprintOf(w);
      if (changed) {
        this.regions = this.regions.filter(r => r.window !== w.id);
        this.spans.delete(w.id);
        this.epochs.set(w.id, at);
      }
      if (changed || this.resetBetween(this.spans.get(w.id), w, at)) {
        this.readings = this.readings.filter(r => r.window !== w.id);
      }
      this.readings.push({ at, window: w.id, usedPercent: w.usedPercent, resetAt: w.resetAt || null });
    }
    if (this.readings.length > FIT_LIMITS.snapshots) this.readings.splice(0, this.readings.length - FIT_LIMITS.snapshots);

    if (this.structure && Array.isArray(this.structure.windows)) {
      for (const ev of structureEvents(this.structure.windows, windows, at)) {
        this.recordEvent(ev);
        this.spans.delete(ev.window);
        this.epochs.set(ev.window, at);
      }
    }
    const live = new Set(windows.map(w => w.id));
    this.regions = this.regions.filter(r => live.has(r.window));
    this.structure = { at, windows: windows.map(w => ({ id: w.id, durationSeconds: w.durationSeconds, limit: w.limit, resetAt: w.resetAt })) };

    for (const w of windows) {
      const prev = this.spans.get(w.id);
      if (this.resetBetween(prev, w, at) || (prev && at - prev.startAt > MAX_GAP_MS)) {
        this.epochs.set(w.id, at);
        this.spans.set(w.id, this.openSpan(w, at, at));
        continue;
      }
      const delta = w.usedPercent - (prev ? prev.usedPercent : w.usedPercent);
      if (delta < 0) {
        this.epochs.set(w.id, at);
        this.spans.set(w.id, this.openSpan(w, at, at));
        continue;
      }
      const next = this.extendedSpan(prev, w, at, delta);
      const enough = Number(next.delta) >= this.minDelta();
      if (!enough) {
        // Too small to price: keep accumulating, but the reading moves on so
        // the next poll diffs against it.
        this.spans.set(w.id, { ...next, at });
        continue;
      }
      const region = this.closeSpan(next, at);
      this.spans.set(w.id, this.openSpan(w, at, at));
      if (region) {
        region.quantum = isFiveHourWindow(w.id) ? Number(snapshot.quantum?.q) || 1 : 0.01;
        this.regions.push(region);
      } else this.epochs.set(w.id, at);
    }

    this.trim(at);
    this.recompute(at);
    this.store.markDirty(this.doc());
    return this.value();
  }

  resetBetween(prev, w, at) {
    if (!prev) return false;
    if ((prev.resetAt || null) !== (w.resetAt || null)) return true;
    if (prev.resetAt && at >= prev.resetAt + 30000) return true;
    return false;
  }

  openSpan(w, startAt, at) {
    return { window: w.id, startAt, at, usedPercent: w.usedPercent, resetAt: w.resetAt || null, delta: 0, wire: {}, proxy: {} };
  }

  // Adds the tokens seen between the previous reading and now. Wire is the
  // official total; proxy is the subset this process answered.
  extendedSpan(prev, w, at, delta) {
    const from = prev ? prev.at : at;
    const wire = this.bucketsSince(from, at, this.officialSamples());
    const proxy = this.bucketsSince(from, at, this.currentProxySamples());
    return {
      window: w.id,
      startAt: prev ? prev.startAt : at,
      at,
      usedPercent: w.usedPercent,
      resetAt: w.resetAt || (prev ? prev.resetAt : null),
      delta: (prev ? prev.delta : 0) + delta,
      wire: mergeBuckets(prev ? prev.wire : {}, wire),
      proxy: mergeBuckets(prev ? prev.proxy : {}, proxy),
    };
  }

  bucketsSince(from, to, samples) {
    return bucketsOf((samples || []).filter(s => Number(s.ts) > from && Number(s.ts) <= to));
  }

  closeSpan(span, at) {
    if (!tokensValue(span.proxy)) return null;
    const leakTokens = Object.create(null);
    for (const [model, w] of Object.entries(span.wire || {})) {
      const p = span.proxy[model] || {};
      const diff = emptyBucket();
      for (const k of Object.keys(diff)) diff[k] = Math.max(0, w[k] - (p[k] || 0));
      if (sampleTokens(diff)) leakTokens[model] = diff;
    }
    return {
      window: span.window, resetAt: span.resetAt, epoch: this.epochs.get(span.window),
      startTs: span.startAt, endTs: at, delta: round(span.delta, 4),
      tokens: span.proxy, leakTokens, suspect: false,
    };
  }

  officialSamples() {
    return this.ledger ? this.ledger.samples : [];
  }

  currentProxySamples() {
    try {
      return (this.getProxySamples() || []).filter(s => !this.getAccountKey ||
        (this.accountKey && s.accountKey === this.accountKey && this.startedAt && s.ts > this.startedAt));
    } catch { return []; }
  }

  // ---- fitting and judging ----

  recompute(now, record = true) {
    this.regions.sort((a, b) => a.endTs - b.endTs);
    const judged = judgeRegions(this.regions, null, now, { threshold: this.ratioThreshold() });
    this.judged = judged;
    const latest = new Map();
    for (const [i, r] of judged.entries()) {
      const source = this.regions[i];
      source.suspect = r.suspect;
      source.quality = r.quality;
      latest.set(r.window, r);
    }
    this.fits = fitCoefficients(this.regions, now);
    this.warnings = [];
    for (const r of latest.values()) {
      const verdict = r.cusum.verdict;
      if (!verdict || !this.current(r, now)) continue;
      const type = verdict.direction === 'shrunk' ? 'quota_shrunk' : 'quota_expanded';
      const evidence = judged.filter(v => v.window === r.window).slice(-3).map(
        ({ startTs, endTs, actual, predicted, ratio, quality }) => ({ startTs, endTs, actual, predicted, ratio, quality }));
      let item = this.events.find(e => e.type === type && e.window === r.window &&
        e.detail?.epoch === r.epoch && e.detail?.resetAt === r.resetAt &&
        e.at >= judged.filter(v => v.window === r.window).at(-verdict.consecutive).endTs && e.at <= r.endTs);
      if (record && !item) {
        this.recordEvent({ at: r.endTs, type, window: r.window, ratio: r.ratio, deviation: verdict.deviation,
          consecutive: verdict.consecutive, evidence, resetAt: r.resetAt, epoch: r.epoch });
        item = this.events[0];
      }
      if (item) this.warnings.push({ ...item, endTs: r.endTs, resetAt: r.resetAt,
        epoch: r.epoch, detail: { ...item.detail, evidence, ratio: r.ratio, deviation: verdict.deviation,
          consecutive: verdict.consecutive }, message: this.messageOf({ type, window: r.window, ratio: r.ratio,
          consecutive: verdict.consecutive }) });
    }
    return judged;
  }

  current(r, now) {
    return r.epoch === this.epochs.get(r.window) && r.resetAt > now &&
      r.endTs <= now && now - r.endTs <= MAX_GAP_MS;
  }

  recordEvent(ev) {
    if (!ev || !ev.type) return;
    const badge = STATUS_BADGE[ev.type] || { kind: 'window', label: '窗口更新' };
    const item = {
      at: Number(ev.at) || this.now(),
      type: ev.type,
      window: ev.window || null,
      badge: badge.label,
      kind: badge.kind,
      message: ev.message || this.messageOf(ev),
      detail: { resetAt: ev.resetAt, epoch: ev.epoch, evidence: ev.evidence, ratio: ev.ratio ?? null, deviation: ev.deviation ?? null, consecutive: ev.consecutive ?? null, from: ev.from ?? null, to: ev.to ?? null },
    };
    this.events.unshift(item);
    if (this.events.length > FIT_LIMITS.events) this.events.length = FIT_LIMITS.events;
    this.store.markDirty(this.doc());
  }

  messageOf(ev) {
    const labels = {
      window_added: '新增额度窗口', window_removed: '额度窗口消失', window_resized: '窗口时长变更',
      window_limit_changed: '窗口上限变更', window_jump: '窗口读数跳变', quota_shrunk: '用量高于本地预测', quota_expanded: '用量低于本地预测',
    };
    const base = labels[ev.type] || '窗口变动';
    const w = ev.window ? '（' + ev.window + '）' : '';
    if (ev.ratio != null) return base + w + '：实测/预测 ' + Number(ev.ratio).toFixed(2) + '，连续 ' + (ev.consecutive || 3) + ' 个区间偏离超过 ' + Math.round(this.ratioThreshold() * 100) + '%';
    if (ev.from != null && ev.to != null) return base + w + '：' + ev.from + ' → ' + ev.to;
    return base + w;
  }

  // ---- read side ----

  quotaSnapshot() {
    return this.quota && typeof this.quota.snapshot === 'function' ? this.quota.snapshot() : { usedPercent: null, windows: null, cutoffPercent: this.cfg().quotaCutoffPercent, hardStopPercent: this.cfg().quotaHardStopPercent };
  }

  recentBuckets() {
    return bucketsOf(this.currentProxySamples().filter(s => s.ts <= this.now() && this.now() - s.ts < ACTIVITY_WINDOW_MS));
  }

  heartbeatBucket() {
    const sum = emptyBucket();
    let model = null;
    for (const s of (this.getSessions() || []).filter(s => !this.getAccountKey || (this.accountKey && this.accountKey === s.accountKey))) {
      const h = Number(s.prefixTokens) || 0;
      if (h <= 0) continue;
      const next = String(s.model || '').split('/').pop();
      if (!isKnownModel(next) || (model && model !== next)) return null;
      sum.cacheRead += h;
      sum.outputTokens += 1;
      if (s.model) model = String(s.model).split('/').pop();
    }
    if (sum.cacheRead > 0) sum.model = model || 'unknown';
    return sum;
  }

  contextTokens() {
    let max = 0;
    for (const s of (this.getSessions() || []).filter(s => !this.getAccountKey || (this.accountKey && this.accountKey === s.accountKey))) max = Math.max(max, Number(s.prefixTokens) || 0);
    return max;
  }

  value() {
    const now = this.now();
    this.syncAccount();
    const q = this.quotaSnapshot();
    const five = (q.windows || []).find(w => w.id === '5h');
    // Fall back to the newest persisted reading when no live snapshot exists yet
    // (right after a restart, or when the monitor has not polled).
    const lastFive = this.lastReadingOf('5h');
    const used = Number(q.usedPercent ?? (five && five.usedPercent) ?? (lastFive && lastFive.usedPercent) ?? 0);
    const resetAt = Number(q.resetAt ?? (five && five.resetAt) ?? (lastFive && lastFive.resetAt)) || null;
    const agents = activeAgentsOf(activitySamples([], this.currentProxySamples(), now), now);
    const eta = estimateEta({
      now,
      snapshot: q,
      usedPercent: used,
      resetAt,
      durationSeconds: five ? five.durationSeconds : 5 * 3600,
      cutoffPercent: Number(q.cutoffPercent ?? this.cfg().quotaCutoffPercent ?? 90),
      hardStopPercent: Number(q.hardStopPercent ?? this.cfg().quotaHardStopPercent ?? 97),
      paused: !!(this.isPaused ? this.isPaused() : this.cfg().forecastPaused),
      fit: this.fits,
      series: this.series('5h'),
      agents,
      heartbeatBucket: this.heartbeatBucket(),
      contextTokens: this.contextTokens(),
      buckets: this.recentBuckets(),
    });
    const windows = (q.windows || []).map(w => {
      const prediction = w.id === '5h' ? eta : estimateEta({
        now, usedPercent: w.usedPercent, resetAt: w.resetAt, windowId: w.id, durationSeconds: w.durationSeconds,
        agents, fit: this.fits, series: this.series(w.id),
      });
      return { id: w.id, usedPercent: w.usedPercent, resetAt: w.resetAt,
        etaToFullMinutes: prediction.etaToFullMinutes, learning: prediction.learning,
        fitSamples: prediction.fitSamples, minSamples: MIN_SAMPLES };
    });
    return {
      ...eta,
      window: '5h',
      monthly: windows.find(w => w.id === 'month_total') || windows.find(w => isMonthlyWindow(w.id)) || null,
      windows,
      quantum: q.quantum ? q.quantum.q : null,
      regions: this.regions.length,
      leakPct: null,
      warnings: this.warnings.filter(w => this.current(w, now) &&
        !(w.window === '5h' && resetAt && w.resetAt !== resetAt)),
      events: this.events.slice(0, 6),
      at: now,
    };
  }

  // Readings of one window from the persisted poll log, which is what the
  // observed slope is measured against.
  series(windowId) {
    const out = [];
    for (const r of this.readings) {
      if (windowId && r.window !== windowId) continue;
      out.push({ at: r.at, usedPercent: r.usedPercent });
    }
    return out;
  }

  lastReadingOf(windowId) {
    for (let i = this.readings.length - 1; i >= 0; i--) {
      if (this.readings[i].window === windowId) return this.readings[i];
    }
    return null;
  }

  // Compact payload for /api/status and the tray card.
  summary() {
    const v = this.value();
    return {
      ok: true,
      status: v.status,
      cutoffPercent: v.cutoffPercent,
      resetAt: v.resetAt,
      resetInMinutes: v.resetInMinutes,
      etaToCutoffMinutes: v.etaToCutoffMinutes,
      etaToFullMinutes: v.etaToFullMinutes,
      survivesUntilReset: v.survivesUntilReset,
      estimatedTurnsLeft: v.estimatedTurnsLeft,
      coldCacheEtaMinutes: v.coldCacheEtaMinutes,
      activeConcurrency: v.activeConcurrency,
      dutyCyclePercent: v.dutyCyclePercent,
      ratePerMin: v.ratePerMin,
      observedRatePerMin: v.observedRatePerMin,
      learning: v.learning,
      minSamples: MIN_SAMPLES,
      fitSamples: v.fitSamples,
      regions: v.regions,
      monthly: v.monthly,
      windows: v.windows,
      unpriced: v.unpriced,
      warnings: v.warnings,
      events: v.events,
      at: v.at,
    };
  }
}

// ---------- bucket helpers ----------

function mergeBuckets(a, b) {
  const out = Object.create(null);
  for (const [model, v] of Object.entries(a || {})) out[model] = { ...emptyBucket(), ...v };
  for (const [model, v] of Object.entries(b || {})) {
    const t = out[model] || emptyBucket();
    t.uncachedInputTokens += Number(v.uncachedInputTokens) || 0;
    t.cacheRead += Number(v.cacheRead) || 0;
    t.cacheWrite += Number(v.cacheWrite) || 0;
    t.outputTokens += Number(v.outputTokens) || 0;
    out[model] = t;
  }
  return out;
}

function tokensValue(tokens) {
  for (const t of Object.values(tokens || {})) {
    if ((Number(t.uncachedInputTokens) || 0) + (Number(t.cacheRead) || 0) + (Number(t.cacheWrite) || 0) + (Number(t.outputTokens) || 0) > 0) return true;
  }
  return false;
}
const FIT_LIMITS = { regions: REGION_CAP, events: EVENT_CAP, snapshots: 1500, bytes: 4 * 1024 * 1024 };

module.exports = {
  accountKeyOf,
  isKnownModel,
  MIN_SAMPLES,
  TOKEN_CLASSES,
  FIT_LIMITS,
  RATIO_JUMP_THRESHOLD,
  MIN_DELTA,
  ACTIVITY_WINDOW_MS,
  OBS_WINDOW_MS,
  FUSE_TAU_MS,
  isFiveHourWindow,
  isMonthlyWindow,
  isShortWindow,
  clamp,
  round,
  nnlsFit,
  priceOf,
  coefficientOf,
  fitCoefficients,
  snapshotWindows,
  structureEvents,
  cusumStep,
  judgeRegions,
  paceOf,
  representativeBucket,
  activeAgentsOf,
  activitySamples,
  observedRate,
  fuseRates,
  estimateEta,
  FitStore,
  Forecaster,
  emptyBucket,
  addTokens,
  bucketsOf,
  tokensTotal,
  mergeBuckets,
  tokensValue,
  atomicWriteJson,
};
