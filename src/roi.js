'use strict';

const { accountKeyOf, coefficientOf, isKnownModel, TOKEN_CLASSES } = require('./forecast');

// Cumulative return-on-investment accounting for keep-warm heartbeats.
//
// A warming cycle opens on the first heartbeat a session sends after its last
// real request and closes on the next real request of that session:
//   * effective — the real request reused the kept prefix (cache hit rate >= 0.5
//     with cached tokens), so the cold rebuild was avoided. The tokens that
//     would have been re-sent at the miss price are the gross saving.
//   * wasted — the cycle ended without such a request: break-even stop, manual
//     stop, consecutive cache misses, session eviction, restart, or a real
//     request that missed the cache.
// Every heartbeat is charged at the model's price, so the wasted cycles stay in
// the cost column.
//
// Keep raw token totals by model. Reprice them only when this account has
// identified all coefficients for the relevant pool. This includes cycles
// that completed before calibration and avoids treating missing costs as free.

function modelKey(value) {
  const name = String(value || '').split('/').pop().toLowerCase();
  return isKnownModel(name) ? name : 'unknown';
}

const RECENT_CAP = 20;
const OPEN_CAP = 24;
const WASTED_REASONS = ['break_even', 'manual', 'cache_miss', 'cache_expired', 'idle_cap', 'task_cap', 'errors', 'evicted', 'restart', 'real_miss', 'other'];

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function round(v, d) {
  if (!Number.isFinite(v)) return null;
  return Number(Number(v).toFixed(d));
}

function emptyTotals(since) {
  return {
    since,
    heartbeats: 0,
    effective: 0,
    wasted: 0,
    byModel: {},
    savedTokens: 0,
    cachedTokens: 0,
    wastedReasons: {},
  };
}

// Normalizes the usage shapes used inside the proxy into one token bucket.
function bucketOf(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const cacheRead = num(usage.cacheRead ?? usage.cachedTokens ?? usage.cached_tokens);
  const cacheWrite = num(usage.cacheCreation ?? usage.cacheWrite ?? usage.cache_write_tokens);
  let uncached;
  if (usage.uncachedInputTokens !== undefined) uncached = num(usage.uncachedInputTokens);
  else if (usage.promptTokens !== undefined) uncached = Math.max(0, num(usage.promptTokens) - cacheRead - cacheWrite);
  else uncached = 0;
  const prompt = usage.promptTokens !== undefined
    ? Math.max(num(usage.promptTokens), cacheRead + uncached)
    : cacheRead + cacheWrite + uncached;
  return {
    cached: Math.max(0, cacheRead),
    uncached: Math.max(0, uncached + cacheWrite),
    output: Math.max(0, num(usage.outputTokens ?? usage.completion_tokens)),
    prompt,
  };
}

function priceBucket(coef, bucket) {
  if (!coef || !bucket) return 0;
  return (bucket.uncached * num(coef.miss) + bucket.cached * num(coef.hit) + bucket.output * num(coef.out)) / 1e6;
}

function modelTable(fit, id) {
  const models = {};
  for (const column of Object.keys(fit?.windows?.[id]?.coef || {})) {
    const model = column.split('|')[0];
    if (!isKnownModel(model)) continue;
    const c = coefficientOf(fit, id, model);
    if (TOKEN_CLASSES.every(key => Number.isFinite(c[key]))) models[model] = c;
  }
  return models;
}

function priceTotals(byModel, models) {
  if (!Object.keys(models).length) return null;
  let cost = 0, gross = 0;
  for (const [model, totals] of Object.entries(byModel)) {
    const c = models[model];
    if (!c || totals.missingUsage) return null;
    cost += priceBucket(c, totals);
    gross += num(totals.savedTokens) * Math.max(0, c.miss - c.hit) / 1e6;
  }
  return { cost, gross, net: gross - cost };
}

class RoiLedger {
  constructor(options = {}) {
    this.now = options.now || Date.now;
    this.getConfig = options.getConfig || (() => ({}));
    this.getFit = options.getFit || (() => null);
    this.getPlanHint = options.getPlanHint || (() => null);
    this.getAccountKey = options.getAccountKey;
    this.profiles = new Map();
    this.accountKey = this.getAccountKey?.();
    this.clearLedger();
  }

  clearLedger() {
    this.totals = emptyTotals(this.now());
    this.openCycles = new Map();
    this.recent = [];
  }

  syncAccount() {
    if (!this.getAccountKey) return;
    const next = this.getAccountKey();
    if (next === this.accountKey) return;
    if (this.accountKey) this.profiles.set(this.accountKey, this.profileDoc());
    this.clearLedger();
    this.accountKey = next;
    this.loadProfile(this.profiles.get(next), { hasSession: this.hasSession });
  }

  belongsToAccount(session) {
    this.syncAccount();
    return !this.getAccountKey || (this.accountKey && accountKeyOf(session?.headers) === this.accountKey);
  }

  modelTotals(model) {
    return this.totals.byModel[model] ||= { cached: 0, uncached: 0, output: 0, savedTokens: 0 };
  }

  pricing() {
    const fit = this.getFit();
    const id = fit?.windows?.month_total ? 'month_total' : fit?.windows?.month_code ? 'month_code' : 'month_total';
    const models = modelTable(fit, id);
    const fiveHourModels = modelTable(fit, '5h');
    const monthly = priceTotals(this.totals.byModel, models);
    const five = priceTotals(this.totals.byModel, fiveHourModels);
    return {
      windowId: id, source: monthly ? 'fit' : 'learning', models, monthly, five,
      fitSamples: fit?.windows?.[id]?.regions ?? fit?.samples ?? 0,
      fiveHourWindowId: five ? '5h' : null,
      fiveHourSource: five ? 'fit' : null,
      fiveHourModels, fitSamples5h: fit?.windows?.['5h']?.regions || 0,
    };
  }

  openCycleFor(session, ts) {
    const id = session && session.id;
    if (!id) return null;
    let cycle = this.openCycles.get(id);
    if (cycle) return cycle;
    cycle = {
      sessionId: id,
      title: (session && session.title) || null,
      model: modelKey(session.model),
      startedAt: ts,
      heartbeats: 0,
      cached: 0,
      uncached: 0,
      output: 0,
      costPct: null,
      cost5hPct: null,
      prefixTokens: Math.max(0, num(session && session.prefixTokens)),
      priceSource: null,
    };
    this.openCycles.set(id, cycle);
    if (this.openCycles.size > OPEN_CAP) {
      const oldest = [...this.openCycles.entries()].sort((a, b) => a[1].startedAt - b[1].startedAt)[0];
      if (oldest && oldest[0] !== id) this.openCycles.delete(oldest[0]);
    }
    return cycle;
  }

  closeCycle(cycle, patch) {
    if (!cycle) return null;
    const closed = {
      ...cycle,
      ...patch,
      costPct: round(cycle.costPct, 6),
      cost5hPct: round(cycle.cost5hPct, 6),
      closedAt: patch.closedAt || this.now(),
    };
    this.openCycles.delete(cycle.sessionId);
    this.recent.unshift(closed);
    if (this.recent.length > RECENT_CAP) this.recent.length = RECENT_CAP;
    return closed;
  }

  // One successful heartbeat is one more payment on the open cycle.
  observeHeartbeat(session, usage, ts) {
    if (!this.belongsToAccount(session)) return null;
    const at = ts || this.now();
    const cycle = this.openCycleFor(session, at);
    if (!cycle) return null;
    cycle.heartbeats += 1;
    this.totals.heartbeats += 1;
    const bucket = bucketOf(usage);
    const totals = this.modelTotals(cycle.model);
    if (bucket) {
      for (const k of ['cached', 'uncached', 'output']) {
        cycle[k] += bucket[k];
        totals[k] += bucket[k];
      }
      cycle.prefixTokens = Math.max(cycle.prefixTokens, bucket.prompt, bucket.cached);
      this.totals.cachedTokens += bucket.cached;
      const table = this.pricing();
      cycle.priceSource = table.source;
      cycle.costPct = priceTotals({ [cycle.model]: cycle }, table.models)?.cost ?? null;
      cycle.cost5hPct = priceTotals({ [cycle.model]: cycle }, table.fiveHourModels)?.cost ?? null;
    } else {
      totals.missingUsage = true;
      cycle.missingUsage = true;
    }
    if (!cycle.costPct && session && session.prefixTokens) cycle.prefixTokens = Math.max(cycle.prefixTokens, num(session.prefixTokens));
    return cycle;
  }

  // A real request arrived: the open cycle either paid off or did not.
  observeReal(session, usage, ts) {
    if (!this.belongsToAccount(session)) return null;
    const at = ts || this.now();
    const cycle = session && this.openCycles.get(session.id);
    if (!cycle) return null;
    const bucket = bucketOf(usage);
    const cached = bucket ? bucket.cached : 0;
    const prompt = bucket ? bucket.prompt : 0;
    const hit = cached > 0 && (prompt > 0 ? cached / prompt >= 0.5 : true);
    if (!hit) {
      this.totals.wasted += 1;
      const key = 'real_miss';
      this.totals.wastedReasons[key] = (this.totals.wastedReasons[key] || 0) + 1;
      return this.closeCycle(cycle, { outcome: 'wasted', reason: key, realCachedTokens: cached, closedAt: at });
    }
    const kept = cycle.prefixTokens || Math.max(0, num(session && session.prefixTokens));
    const savedTokens = Math.max(0, kept > 0 ? Math.min(cached, kept) : cached);
    const model = cycle.model;
    this.modelTotals(model).savedTokens += savedTokens;
    const table = this.pricing();
    const row = { [model]: { ...cycle, savedTokens } };
    const grossPct = priceTotals(row, table.models)?.gross ?? null;
    const gross5hPct = priceTotals(row, table.fiveHourModels)?.gross ?? null;
    this.totals.effective += 1;
    this.totals.savedTokens += savedTokens;
    return this.closeCycle(cycle, {
      outcome: 'effective',
      model,
      savedTokens,
      grossSavedPct: round(grossPct, 6),
      grossSaved5hPct: gross5hPct === null ? null : round(gross5hPct, 6),
      realCachedTokens: cached,
      closedAt: at,
    });
  }

  // The cycle ended without a cache-hit request: its heartbeats were spent for
  // nothing, so it counts as wasted while staying in the cost total.
  closeWasted(session, reason, ts) {
    if (session?.headers && !this.belongsToAccount(session)) return null;
    const cycle = session && this.openCycles.get(session.id);
    if (!cycle) return null;
    const key = WASTED_REASONS.includes(reason) ? reason : 'other';
    this.totals.wasted += 1;
    this.totals.wastedReasons[key] = (this.totals.wastedReasons[key] || 0) + 1;
    return this.closeCycle(cycle, { outcome: 'wasted', reason: key, closedAt: ts || this.now() });
  }

  closeAll(reason, ts) {
    for (const cycle of [...this.openCycles.values()]) this.closeWasted({ id: cycle.sessionId }, reason, ts);
  }

  doc() {
    if (!this.getAccountKey) return this.profileDoc();
    this.syncAccount();
    if (this.accountKey) this.profiles.set(this.accountKey, this.profileDoc());
    return { version: 3, profiles: Object.fromEntries(this.profiles), legacy: this.legacy };
  }

  profileDoc() {
    return {
      version: 2,
      totals: { ...this.totals, byModel: structuredClone(this.totals.byModel) },
      open: [...this.openCycles.values()].map(c => ({ ...c })),
      recent: this.recent.slice(0, RECENT_CAP).map(c => ({ ...c })),
    };
  }

  load(doc, options = {}) {
    this.hasSession = options.hasSession;
    if (!this.getAccountKey) return this.loadProfile(doc, options);
    if (doc?.version === 3) {
      this.profiles = new Map(Object.entries(doc.profiles || {}));
      this.legacy = doc.legacy;
    } else {
      // Keep unscoped historical totals intact without assigning an owner.
      this.legacy = doc;
    }
    return this.loadProfile(this.profiles.get(this.accountKey), options);
  }

  loadProfile(doc, options = {}) {
    if (!doc || typeof doc !== 'object') return this;
    const hasSession = typeof options.hasSession === 'function' ? options.hasSession : () => false;
    const t = doc.totals;
    if (t && typeof t === 'object') {
      const restored = emptyTotals(Number(t.since) || this.now());
      restored.heartbeats = num(t.heartbeats);
      restored.effective = num(t.effective);
      restored.wasted = num(t.wasted);
      restored.byModel = structuredClone(t.byModel || {});
      restored.savedTokens = num(t.savedTokens);
      restored.cachedTokens = num(t.cachedTokens);
      if (t.wastedReasons && typeof t.wastedReasons === 'object') {
        for (const [k, v] of Object.entries(t.wastedReasons)) {
          if (WASTED_REASONS.includes(k)) restored.wastedReasons[k] = num(v);
        }
      }
      this.totals = restored;
    }
    if (Array.isArray(doc.recent)) {
      this.recent = doc.recent.filter(c => c && c.sessionId).slice(0, RECENT_CAP).map(c => ({ ...c }));
    }
    const now = this.now();
    for (const cycle of Array.isArray(doc.open) ? doc.open : []) {
      if (!cycle || typeof cycle.sessionId !== 'string') continue;
      if (hasSession(cycle.sessionId)) {
        this.openCycles.set(cycle.sessionId, { ...cycle });
        continue;
      }
      // The session is gone with the restart: its heartbeats bought nothing.
      this.totals.wasted += 1;
      this.totals.wastedReasons.restart = (this.totals.wastedReasons.restart || 0) + 1;
      this.recent.unshift({ ...cycle, outcome: 'wasted', reason: 'restart', closedAt: now });
      if (this.recent.length > RECENT_CAP) this.recent.length = RECENT_CAP;
    }
    return this;
  }

  summary() {
    this.syncAccount();
    const t = this.totals;
    const cycles = t.effective + t.wasted;
    const pricing = this.pricing();
    const { monthly, five } = pricing;
    const has5h = !!five;
    const perFive = monthly && five && five.cost > 0 ? 100 * monthly.cost / five.cost : null;
    const hint = this.getPlanHint ? this.getPlanHint() : null;
    return {
      ok: true,
      since: t.since,
      heartbeats: t.heartbeats,
      effective: t.effective,
      wasted: t.wasted,
      cycles,
      effectivePercent: cycles ? round((t.effective / cycles) * 100, 2) : null,
      wastedReasons: { ...t.wastedReasons },
      heartbeatCostPct: round(monthly?.cost, 4),
      grossSavedPct: round(monthly?.gross, 4),
      netSavedPct: round(monthly?.net, 4),
      netSaved5hPct: has5h ? round(five.net, 4) : null,
      savedTokens: Math.round(t.savedTokens),
      fiveHourWindows: has5h ? round(five.net / 100, 2) : null,
      percentPerFiveHourWindow: round(perFive, 4),
      fiveHourFit: {
        available: has5h,
        samples: pricing.fitSamples5h,
      },
      openCycles: this.openCycles.size,
      pricing: {
        windowId: pricing.windowId,
        source: pricing.source,
        fitSamples: pricing.fitSamples,
        models: pricing.models,
        fiveHourWindowId: pricing.fiveHourWindowId,
        fiveHourSource: pricing.fiveHourSource,
        fiveHourModels: pricing.fiveHourModels,
        fitSamples5h: pricing.fitSamples5h,
        planHint: hint || null,
      },
      recent: this.recent.slice(0, 5).map(c => ({
        sessionId: c.sessionId,
        model: c.model || null,
        heartbeats: c.heartbeats,
        outcome: c.outcome,
        reason: c.reason || null,
        savedTokens: c.savedTokens || 0,
        grossSavedPct: round(priceTotals({ [c.model]: c }, pricing.models)?.gross, 6),
        costPct: round(priceTotals({ [c.model]: c }, pricing.models)?.cost, 6),
        closedAt: c.closedAt,
      })),
    };
  }
}

module.exports = { RoiLedger, bucketOf, priceBucket, WASTED_REASONS, RECENT_CAP };
