'use strict';

const http = require('node:http');
const https = require('node:https');

// Reads Kimi For Coding quota windows from GET {upstream}/usages.
// Every window the endpoint returns is kept as a normalized record, so a window
// appearing, disappearing or changing size shows up as a structural change
// instead of being silently dropped. Shapes seen in the wild:
//   { usages: { limit_5h: { used_ratio, reset_time }, limit_month_total: {...} },
//     limits: [ { window: { duration, timeUnit }, detail: { limit, used, resetTime } } ] }
//   { kind: 'ok', quota: { usages: { limit5h: { usedRatio, resetAt } } } }
//   { usages: { limit_5h: { used_ratio | limit/used/remaining, reset_time } } }

const UNIT_SECONDS = {
  TIME_UNIT_SECOND: 1,
  TIME_UNIT_MINUTE: 60,
  TIME_UNIT_HOUR: 3600,
  TIME_UNIT_DAY: 86400,
  TIME_UNIT_WEEK: 604800,
  TIME_UNIT_MONTH: 30 * 86400,
};
const MONTH_SECONDS = 30 * 86400;
const WINDOW_LABELS = {
  '1h': '1 小时窗',
  '5h': '5 小时窗',
  '24h': '24 小时窗',
  week: '周窗',
  month_total: '月度窗',
  month_code: '月度代码窗',
};
const QUANTUM_LOG_LIMIT = 40;

function toNumber(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function toEpochMs(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const raw = typeof value === 'string' ? value.trim() : value;
  if (raw === '') return null;
  if (typeof raw === 'number' || /^\d+(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return null;
    return n >= 1e11 ? n : n * 1000;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function percentOf(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const ratio = toNumber(entry.used_ratio ?? entry.usedRatio);
  if (ratio !== null && ratio >= 0 && ratio <= 1) return ratio * 100;
  const limit = toNumber(entry.limit);
  const used = toNumber(entry.used);
  const remaining = toNumber(entry.remaining);
  if (limit !== null && limit > 0) {
    const count = used !== null ? used : remaining !== null ? limit - remaining : null;
    if (count !== null && count >= 0) return Math.min(100, Math.max(0, (count / limit) * 100));
  }
  const percent = toNumber(entry.usedPercent ?? entry.used_percent);
  if (percent !== null) return Math.min(100, Math.max(0, percent));
  return null;
}

function resetOf(entry) {
  if (!entry || typeof entry !== 'object') return null;
  return toEpochMs(entry.reset_time ?? entry.resetTime ?? entry.resetAt ?? entry.reset_at);
}

function windowLabel(id) {
  if (WINDOW_LABELS[id]) return WINDOW_LABELS[id];
  if (id === 'month') return '月度窗';
  return id.replace(/_/g, ' ');
}

// id comes from the response key (limit_5h, limit_month_total, …); the leading
// "limit_" is dropped so month_total keeps its two-part meaning.
function idFromKey(key) {
  const raw = String(key || '');
  return raw.startsWith('limit_') ? raw.slice(6).replace(/_/g, '_') : raw;
}

function secondsOf(item) {
  if (!item || typeof item !== 'object') return null;
  const w = item.window || item;
  const duration = toNumber(w.duration);
  if (duration === null) return null;
  const unit = w.timeUnit;
  if (typeof unit === 'string' && UNIT_SECONDS[unit]) return duration * UNIT_SECONDS[unit];
  if (typeof unit === 'string') return null;
  return duration;
}

// Canonical duration: month windows keep 30 days, everything else in seconds.
function durationSecondsOf(id, entry, item) {
  const fromItem = secondsOf(item);
  if (fromItem !== null) return fromItem;
  if (id.startsWith('month')) return MONTH_SECONDS;
  if (entry && typeof entry === 'object') {
    const d = toNumber(entry.durationSeconds ?? entry.duration);
    if (d !== null) return d;
  }
  if (id === '5h') return 5 * 3600;
  if (id === '1h') return 3600;
  if (id === '24h') return 86400;
  if (id === 'week') return 604800;
  return null;
}

function certaintyOf(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const c = toNumber(entry.certainty);
  return c !== null && c > 0 ? c : null;
}

function pickDetail(item) {
  const d = item.detail || item;
  return d && typeof d === 'object' ? d : null;
}

function makeWindow(id, detail, extra) {
  if (!detail) return null;
  const usedPercent = percentOf(detail);
  if (usedPercent === null) return null;
  const out = {
    id,
    label: windowLabel(id),
    durationSeconds: durationSecondsOf(id, detail, extra && extra.item),
    timeUnit: (extra && extra.timeUnit) || (detail && detail.timeUnit) || null,
    limit: toNumber(detail.limit),
    used: toNumber(detail.used),
    remaining: toNumber(detail.remaining),
    usedPercent: Number(usedPercent.toFixed(4)),
    resetAt: resetOf(detail),
    certainty: certaintyOf(extra && extra.root) || certaintyOf(detail),
  };
  return out;
}

// Appends a window unless the id is already there; order follows the response,
// with limits[] (the structural description) taking precedence over usages{}.
function addWindow(windows, win) {
  if (!win || windows.some(w => w.id === win.id)) return;
  windows.push(win);
}

function parseWindows(data) {
  if (!data || typeof data !== 'object') return [];
  const windows = [];

  if (Array.isArray(data.limits)) {
    for (const item of data.limits) {
      const detail = pickDetail(item);
      const window = item && item.window;
      if (!detail) continue;
      const durationSeconds = secondsOf(item);
      const id = window && typeof window.id === 'string' && window.id ? idFromKey(window.id)
        : durationSeconds === null ? null : describeDuration(durationSeconds);
      if (!id || id.includes('__')) continue;
      addWindow(windows, makeWindow(id, detail, { item, timeUnit: window && window.timeUnit, root: data }));
    }
  }

  const buckets = [];
  if (data.usages && typeof data.usages === 'object') buckets.push(data.usages);
  if (data.quota && data.quota.usages && typeof data.quota.usages === 'object') buckets.push(data.quota.usages);
  for (const bucket of buckets) {
    for (const [key, entry] of Object.entries(bucket)) {
      if (!entry || typeof entry !== 'object') continue;
      if (idFromKey(key).includes('__')) continue;
      const id = canonicalId(key);
      if (!id) continue;
      addWindow(windows, makeWindow(id, entry, { root: data }));
    }
  }
  return windows;
}

// limit5h (camel) and limit_5h (snake) map onto the same "5h" window.
function canonicalId(key) {
  const id = idFromKey(typeof key === 'string' ? key : '');
  if (!id) return null;
  if (id.startsWith('month')) {
    return id.startsWith('month_t') || id === 'month' ? 'month_total' : id;
  }
  const upper = id.toUpperCase();
  if (upper === '5H' || upper === '5_H' || upper === 'LIMIT5H') return '5h';
  if (upper === '1H') return '1h';
  if (upper === '24H') return '24h';
  if (upper === 'WEEK') return 'week';
  return id;
}
function describeDuration(seconds) {
  if (!Number.isFinite(seconds)) return null;
  if (seconds >= MONTH_SECONDS - 86400 * 3) return 'month_total';
  for (const [id, unit] of [['week', 604800], ['24h', 86400], ['5h', 5 * 3600], ['1h', 3600]]) {
    if (seconds === unit) return id;
  }
  return String(seconds) + 's';
}

// The 5 hour window, falling back on `limits[].window.duration`.
function fiveHourOf(windows) {
  return windows.find(w => w.id === '5h') || windows.find(w => w.id === String(5 * 3600) + 's') || null;
}

// Returns { usedPercent, resetAt } for the 5-hour window, or null. Kept for the
// gate paths that only need the short window.
function parseFiveHour(data) {
  const five = fiveHourOf(parseWindows(data));
  return five ? { usedPercent: five.usedPercent, resetAt: five.resetAt } : null;
}

function parseUsages(data) {
  const windows = parseWindows(data);
  const five = fiveHourOf(windows);
  return { windows, fiveHour: five };
}

// /usages may carry a plan name or a price hint; it is passed through to the
// ROI console when present, so no plan price is ever invented here.
function planHintOf(data) {
  if (!data || typeof data !== 'object') return null;
  const roots = [data, data.plan, data.subscription, data.membership, data.quota, data.account];
  for (const node of roots) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
    for (const key of ['planName', 'plan_name', 'tierName', 'productName', 'packageName', 'tier', 'plan', 'membership']) {
      const v = node[key];
      if (typeof v === 'string' && v.trim() && !/^[a-z_]+$/.test(v.trim())) return v.trim().slice(0, 60);
      if (v && typeof v === 'object' && typeof v.name === 'string' && v.name.trim()) return v.name.trim().slice(0, 60);
    }
    for (const key of ['monthlyPrice', 'monthly_price', 'priceCny', 'price_cny', 'price']) {
      const n = toNumber(node[key]);
      if (n !== null && n > 0) return '￥' + n + '/月';
    }
  }
  return null;
}

// Paid add-on quota (boost packs, top-ups, overage, credits) is recognised by
// name. The plan windows (5h, weekly, monthly) never match these names.
const EXTRA_NAME = /boost|top[_-]?up|add[_-]?on|overage|extra|credit|加油|增量包|补给/i;
const EXTRA_FLAG = /^(?:overage|is_overage|overage_active|overage_enabled|using_overage|in_overage|boost_active|using_boost|extra_active|using_extra)(?:_(?:active|enabled|used))?$/i;

function isExtraId(id) {
  return typeof id === 'string' && EXTRA_NAME.test(id);
}

function truthyFlag(value) {
  return value === true || value === 1 || (typeof value === 'string' && /^(?:true|1|yes|on|active)$/i.test(value.trim()));
}

// Returns the extra/boost quota records found in a /usages payload, plus any
// overage flag. A record counts as consumed when its used amount or ratio is
// above zero.
function detectExtraQuota(data, windows) {
  const records = new Map();
  const flags = [];
  const note = (name, entry) => {
    const existing = records.get(name);
    if (existing?.consumed) return;
    const usedPercent = entry && typeof entry === 'object' ? percentOf(entry) : null;
    const used = entry && typeof entry === 'object' ? toNumber(entry.used) : toNumber(entry);
    const consumed = (usedPercent !== null && usedPercent > 0) || (used !== null && used > 0);
    // A zero in a summary must not hide consumption in a later detail record.
    if (!existing || consumed) records.set(name, { id: name, usedPercent, used, consumed });
  };
  for (const w of windows || []) {
    if (isExtraId(w.id) || isExtraId(w.label)) note(w.id, w);
  }
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 5) return;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (item && typeof item === 'object') {
          const name = [item.name, item.id, item.type, item.kind, item.window && item.window.id].find(v => typeof v === 'string' && isExtraId(v));
          if (name) note(name, pickDetail(item) || item);
          visit(item, depth + 1);
        }
      }
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (EXTRA_FLAG.test(key) && truthyFlag(value)) flags.push(key);
      if (isExtraId(key)) {
        if (value && typeof value === 'object' && !Array.isArray(value)) note(key, value);
        else if (toNumber(value) !== null && toNumber(value) > 0 && /used|usage|consum/i.test(key)) note(key, value);
        else if (truthyFlag(value) && /active|using|enabled/i.test(key)) flags.push(key);
      }
      if (value && typeof value === 'object') visit(value, depth + 1);
    }
  };
  visit(data, 0);
  const found = [...records.values()];
  const consumed = found.filter(x => x.consumed);
  const uniqueFlags = [...new Set(flags)];
  return { windows: found, consumed, flags: uniqueFlags, active: consumed.length > 0 || uniqueFlags.length > 0 };
}

function monthlyGuard(windows, hardStop) {
  for (const id of ['month_total', 'month_code']) {
    const w = (windows || []).find(x => x && x.id === id);
    if (!w) continue;
    const label = id === 'month_total' ? '月度额度' : '月度代码额度';
    const exhausted = w.usedPercent >= 100 ||
      (w.limit !== null && w.limit > 0 && w.used !== null && w.used >= w.limit && w.usedPercent > 0);
    if (exhausted) return { kind: id, reason: label + '已用尽，保温心跳暂停' };
    if (w.usedPercent !== null && w.usedPercent >= hardStop) {
      return { kind: id, reason: label + '已达 ' + hardStop + '%，保温心跳暂停' };
    }
  }
  return null;
}

function fetchJson(url, headers, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request(u, { method: 'GET', headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error('HTTP ' + res.statusCode));
          return;
        }
        try { resolve(JSON.parse(body)); } catch { reject(new Error('响应不是有效 JSON')); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    req.end();
  });
}
// Non-zero jumps between polls carry the display resolution q; inference only
// kicks in once enough jumps are on hand to be meaningful.
const DEFAULTS = { quantumMin: 0.01, quantumMax: 1, quantumConfirm: 2 };

function inferQuantumFrom(samples) {
  let q = null;
  let bestHits = 0;
  for (const cand of samples) {
    if (!Number.isFinite(cand) || cand <= 0) continue;
    let hits = 0;
    for (const v of samples) {
      if (!Number.isFinite(v) || v <= 0) continue;
      const ratio = v / cand;
      if (Math.abs(ratio - Math.round(ratio)) <= 0.02 * Math.max(1, Math.round(ratio))) hits += 1;
    }
    if (hits > bestHits) { bestHits = hits; q = cand; }
  }
  return q;
}

// Detects the display resolution q (e.g. 0.01%) from non-zero jumps: a jump
// smaller than q cannot be a real reading, and a jump that looks like n*q is
// evidence for q. Returns { q, samples, source }.
function inferQuantum(jumps, options = {}) {
  const min = Number.isFinite(options.min) ? options.min : DEFAULTS.quantumMin;
  const max = Number.isFinite(options.max) ? options.max : DEFAULTS.quantumMax;
  const clean = (jumps || []).filter(v => Number.isFinite(v) && v >= min && v <= max).sort((a, b) => a - b);
  if (!clean.length) return { q: null, samples: 0, source: null };
  const smallest = clean[0];
  const integer = Math.max(min, Math.round(smallest / min) * min);
  const doubled = integer * 2;
  let hits = 0;
  for (const v of clean) {
    const r = v / integer;
    if (Math.abs(r - Math.round(r)) <= 0.08 * Math.max(1, Math.round(r))) hits += 1;
  }
  if (hits / clean.length >= 0.7) return { q: round4(integer), samples: clean.length, source: 'jumps' };
  if (hits / clean.length >= 0.4 && doubled <= max) return { q: round4(doubled), samples: clean.length, source: 'jumps' };
  const fit = inferQuantumFrom(clean);
  return { q: fit === null ? round4(integer) : round4(fit), samples: clean.length, source: 'gcd' };
}

function round4(n) { return Number(Number(n).toFixed(4)); }

// Near-zero readings are the reset edge of a window, they are not usage.
function isResetEdge(prev, next) {
  if (!prev || !next) return false;
  const drop = prev.usedPercent - next.usedPercent;
  if (drop <= 0) return false;
  if (prev.resetAt && next.resetAt && next.resetAt > prev.resetAt + 60000) return true;
  return drop >= 50 || (prev.usedPercent >= 80 && next.usedPercent < 10);
}

// Observes every successful poll, diffs it against the previous one and keeps a
// rolling log of non-zero jumps used to infer the display resolution.
class QuotaMonitor {
  constructor(options) {
    this.getConfig = options.getConfig;
    this.getAuth = options.getAuth;
    this.now = options.now || Date.now;
    this.onWindows = typeof options.onWindows === 'function' ? options.onWindows : null;
    this.timer = null;
    this.resetAccount();
  }

  resetAccount() {
    this.state = {
      windows: null,
      usedPercent: null,
      resetAt: null,
      checkedAt: null,
      source: null,
      error: null,
      planHint: null,
      extraQuota: null,
      quantum: { q: null, samples: 0, at: null },
      history: [],
    };
  }

  snapshot() {
    const cfg = this.getConfig();
    const override = cfg.quotaOverridePercent;
    const s = { ...this.state, windows: this.state.windows ? this.state.windows.map(w => ({ ...w })) : null };
    if (typeof override === 'number' && Number.isFinite(override)) {
      s.usedPercent = override;
      s.source = 'override';
      s.windows = this.overrideWindows(override, s.windows);
    }
    if (s.resetAt && s.source !== 'override' && this.now() >= s.resetAt) {
      s.usedPercent = 0;
      s.windowRolled = true;
      for (const w of s.windows || []) {
        if (w.id === '5h' || (w.resetAt && this.now() >= w.resetAt)) w.usedPercent = 0;
      }
    }
    const pct = s.usedPercent;
    s.available = pct !== null && pct !== undefined;
    s.cutoffPercent = cfg.quotaCutoffPercent;
    s.hardStopPercent = cfg.quotaHardStopPercent;
    s.gated = s.available && pct >= cfg.quotaCutoffPercent;
    // Heartbeats stop at the hard-stop line of the 5 hour window, at the same
    // line of either monthly window, and whenever paid add-on quota is in use.
    const hardStop = Number(cfg.quotaHardStopPercent);
    let stop = null;
    const extra = s.extraQuota;
    if (extra && extra.active) {
      stop = { kind: 'extra', reason: '检测到加油包或额外付费额度正在使用，保温心跳暂停' };
    }
    if (!stop) stop = monthlyGuard(s.windows, hardStop);
    if (!stop && s.available && pct >= hardStop) {
      stop = { kind: '5h', reason: '5 小时额度已达 ' + hardStop + '%，保温心跳暂停' };
    }
    if (!stop && !s.available && s.windows?.length) {
      stop = { kind: 'missing_5h', reason: '缺少 5 小时额度读数，保温心跳暂停' };
    }
    s.hardStopped = !!stop;
    s.hardStopKind = stop ? stop.kind : null;
    s.hardStopReason = stop ? stop.reason : null;
    return s;
  }

  overrideWindows(override, windows) {
    const list = windows && windows.length ? windows : [{ id: '5h', label: windowLabel('5h'), durationSeconds: 5 * 3600, limit: null, used: null, remaining: null, usedPercent: 0, resetAt: null, certainty: null }];
    return list.map(w => (w.id === '5h' ? { ...w, usedPercent: override } : { ...w }));
  }

  // Diffs the new reading against the previous one. The log is filled from
  // successful polls only, so a failed fetch never injects a fake jump.
  observe(parsed, at) {
    const st = this.state;
    if (st.windows && st.windows.length) {
      const prev = { usedPercent: st.usedPercent, resetAt: st.resetAt, windows: st.windows };
      for (const w of parsed.windows) {
        const old = prev.windows.find(x => x.id === w.id);
        if (!old || isResetEdge(old, w)) continue;
        const jump = w.usedPercent - old.usedPercent;
        if ((w.id === '5h' || w.id.startsWith('month')) && jump > 0) {
          st.history.push({ at, window: w.id, from: old.usedPercent, to: w.usedPercent, jump: round4(jump) });
        }
      }
      if (st.history.length > QUANTUM_LOG_LIMIT) st.history.splice(0, st.history.length - QUANTUM_LOG_LIMIT);
      const jumps = st.history.filter(h => h.window === '5h' && h.jump > 0 && h.jump <= 1).map(h => h.jump);
      if (jumps.length >= 4 && jumps.length !== st.quantum.samples) {
        const inf = inferQuantum(jumps, { min: Number(this.getConfig().quotaQuantumMin) || DEFAULTS.quantumMin, max: DEFAULTS.quantumMax });
        if (inf.q !== null) st.quantum = { q: inf.q, samples: inf.samples, at };
      }
    }
    st.windows = parsed.windows;
  }

  async refresh(timeoutMs) {
    const cfg = this.getConfig();
    const auth = this.getAuth() || {};
    const account = this.state;
    const headers = { Accept: 'application/json' };
    if (auth.authorization) headers.Authorization = auth.authorization;
    else if (auth.apiKey) headers.Authorization = 'Bearer ' + auth.apiKey;
    else if (cfg.quotaApiKey) headers.Authorization = 'Bearer ' + cfg.quotaApiKey;
    else {
      this.state.partial = false;
      this.state.error = '等待可识别的 Kimi Code 登录配置或经过代理的首次认证请求';
      this.state.checkedAt = this.now();
      return this.snapshot();
    }
    if (auth.userAgent) headers['User-Agent'] = auth.userAgent;
    const url = cfg.quotaUrl || cfg.upstream.replace(/\/+$/, '') + '/usages';
    try {
      const data = await fetchJson(url, headers, timeoutMs || 15000);
      if (account !== this.state) return this.snapshot();
      const at = this.now();
      this.state.planHint = planHintOf(data);
      const parsed = parseUsages(data);
      this.observe(parsed, at);
      this.state.extraQuota = detectExtraQuota(data, parsed.windows);
      this.state.checkedAt = at;
      this.state.partial = !parsed.fiveHour && parsed.windows.length > 0;
      if (!parsed.fiveHour) {
        this.state.usedPercent = this.state.resetAt = null;
        this.state.source = this.state.partial ? 'api' : null;
        this.state.error = parsed.windows.length
          ? '额度响应中没有 5 小时窗口（当前窗口：' + parsed.windows.map(w => w.id).join('、') + '）'
          : '额度响应中没有可识别的额度窗口';
        this.state.windows = parsed.windows;
      } else {
        this.state.usedPercent = parsed.fiveHour.usedPercent;
        this.state.resetAt = parsed.fiveHour.resetAt;
        this.state.source = 'api';
        this.state.error = null;
      }
      if (this.onWindows) {
        try { this.onWindows(parsed, { at, source: 'api' }); } catch { /* callers must not break polling */ }
      }
    } catch (e) {
      if (account !== this.state) return this.snapshot();
      this.state.checkedAt = this.now();
      this.state.partial = false;
      this.state.error = '额度查询失败：' + (e && e.message ? e.message : String(e));
    }
    return this.snapshot();
  }

  start() {
    const loop = async () => {
      await this.refresh();
      const sec = Math.max(10, Number(this.getConfig().quotaPollSeconds) || 60);
      this.timer = setTimeout(loop, sec * 1000);
      this.timer.unref?.();
    };
    loop();
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

module.exports = {
  QuotaMonitor,
  planHintOf,
  parseFiveHour,
  parseUsages,
  parseWindows,
  inferQuantum,
  isResetEdge,
  windowLabel,
  detectExtraQuota,
};
