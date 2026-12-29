'use strict';

const crypto = require('node:crypto');
const { buildReplayBody } = require('./json-edit');
const { normalizeText, textOf } = require('./sessions-meta');
const { loadWireHistory } = require('./history-backfill');

const SUBAGENT_MARKERS = [
  /you are a subagent/i,
  /\bsub-?agent\b.{0,40}\b(caller|parent)\b/i,
];

// A background subagent that touched its wire log within this window still
// counts as running work, so its parent session keeps the longer task cap.
const ACTIVE_AGENT_WINDOW_MS = 15 * 60000;

// One short retry after a network failure, only when it still lands inside the
// cache TTL window; a heartbeat that cannot be proven warm is never repeated.
const HEARTBEAT_RETRY_MS = 90000;

// Low cache reads can incur substantial input costs even on a one-token replay.
const CACHE_HIT_FLOOR = 0.5;

// Models served by Kimi For Coding, whose prompt cache the heartbeat reuses.
// Relay models (OpenDesignGo, DeepSeek, Qwen, ...) have no such cache.
const KIMI_CACHE_MODEL = /^(?:k3(?:\.\d+)?(?:-|$)|kimi-|moonshot-)/;

function isKimiCacheModel(model) {
  return KIMI_CACHE_MODEL.test(String(model || '').trim().toLowerCase());
}

function userTextsOf(body) {
  if (!body || typeof body !== 'object') return [];
  const out = [];
  for (const m of messagesOf(body)) {
    if (!m || m.role !== 'user') continue;
    const t = normalizeText(textOf(m.content));
    if (!t || t.startsWith('<system-reminder>')) continue;
    out.push(t);
  }
  return out;
}

function detectToolUse(body) {
  if (!body || typeof body !== 'object') return false;
  const msgs = messagesOf(body);
  for (const m of msgs) {
    if (!m) continue;
    if (m.role === 'tool' || m.role === 'function') return true;
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) return true;
    if (m.function_call) return true;
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (!part || typeof part !== 'object') continue;
      const t = String(part.type || '');
      if (t === 'tool_use' || t === 'tool_result' || t === 'function_call' || t === 'function_result') return true;
    }
  }
  return false;
}

function messagesOf(body) {
  if (!body || typeof body !== 'object') return [];
  if (Array.isArray(body.messages)) return body.messages;
  if (Array.isArray(body.input)) return body.input;
  return [];
}

function hasToolCalls(m) {
  if (!m) return false;
  if (Array.isArray(m.tool_calls) && m.tool_calls.length) return true;
  if (m.function_call) return true;
  if (!Array.isArray(m.content)) return false;
  return m.content.some(p => p && typeof p === 'object' && (p.type === 'tool_use' || p.type === 'function_call'));
}

// True when the conversation stops on an assistant turn whose tool calls have
// no result yet: the agent is mid-run and the task is still going.
function pendingToolCallsOf(body) {
  const msgs = messagesOf(body);
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m) continue;
    if (m.role === 'assistant') return hasToolCalls(m);
    return false;
  }
  return false;
}

function systemTextOf(body) {
  if (!body || typeof body !== 'object') return '';
  if (body.system !== undefined) return textOf(body.system);
  if (Array.isArray(body.messages)) {
    return body.messages.filter(m => m && (m.role === 'system' || m.role === 'developer')).map(m => textOf(m.content)).join('\n');
  }
  return '';
}

function firstUserTextOf(body) {
  if (!body || !Array.isArray(body.messages)) {
    if (body && Array.isArray(body.input)) {
      const m = body.input.find(x => x && x.role === 'user');
      return m ? textOf(m.content) : '';
    }
    return '';
  }
  for (const m of body.messages) {
    if (!m || m.role !== 'user') continue;
    const t = textOf(m.content).trim();
    if (!t || t.startsWith('<system-reminder>')) continue;
    return t;
  }
  return '';
}

function snippet(s, n = 60) {
  const t = normalizeText(s);
  return t.length > n ? t.slice(0, n) + '…' : t;
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 60000));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h > 0 ? h + 'h ' + m + 'm' : m + 'm';
}

// Chinese span for console labels: "3 小时 20 分" / "45 分钟".
function formatDurationCn(ms) {
  const total = Math.max(0, Math.round(ms / 60000));
  if (total >= 60) {
    const h = Math.floor(total / 60);
    const m = total % 60;
    return m ? h + ' 小时 ' + m + ' 分' : h + ' 小时';
  }
  return total + ' 分钟';
}

function formatTokens(n) {
  if (!Number.isFinite(n)) return '—';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(Math.round(n));
}


const HISTORY_LIMIT = 60;

// Appends one usage sample to the session's rolling history.
function recordHistory(s, kind, usage, ts) {
  if (!s || !usage) return;
  const cached = Math.max(0, usage.cacheRead || 0);
  const prompt = Math.max(0, usage.promptTokens || 0);
  const uncached = Math.max(0, prompt - cached);
  const output = Math.max(0, usage.outputTokens || 0);
  const total = prompt + output;
  if (!Array.isArray(s.history)) s.history = [];
  s.history.push({
    ts,
    kind,
    cacheHitRate: prompt > 0 ? Number((cached / prompt).toFixed(4)) : 0,
    cachedTokens: cached,
    uncachedInputTokens: uncached,
    outputTokens: output,
    outputShare: Number((output / Math.max(1, total)).toFixed(4)),
    totalTokens: total,
  });
  if (s.history.length > HISTORY_LIMIT) s.history.splice(0, s.history.length - HISTORY_LIMIT);
}

// Bind a replay to the exact credential header, destination and original request.
// Never make a previously anonymous request authenticated after a restart.
function replayBinding(upstream, path, headers, raw) {
  if (!raw || !headers || !upstream || !path) return null;
  const { authorization, 'x-api-key': apiKey } = headers;
  if (!!authorization === !!apiKey) return null;
  const hash = crypto.createHash('sha256');
  hash.update(JSON.stringify(['replay-v1', upstream, path, authorization, apiKey]));
  return hash.update(raw).digest('hex');
}

function unsafeReplayHeaders(headers) {
  return Object.keys(headers || {}).some(name =>
    /^(?:cookie|api-key|content-md5|digest|content-digest|signature|signature-input|x-amz-content-sha256)$/i.test(name)) ||
    (headers?.['content-encoding'] && !/^identity$/i.test(headers['content-encoding'])) ||
    (headers?.authorization && headers?.['x-api-key']);
}

class KeepWarmEngine {
  constructor(options) {
    this.getConfig = options.getConfig;
    this.quota = options.quota;
    this.meta = options.meta;
    this.sendReplay = options.sendReplay; // (session, bodyBuffer, headers) => Promise<{ status, usage, error }>
    this.roi = options.roi || null;
    this.now = options.now || Date.now;
    this.sessions = new Map();
    this.controllers = new Set();
    this.scheduleGeneration = 0;
    this.closed = false;
    this.events = [];
    this.paused = false;
    this.abortedAt = null;
    this.undoDeadlineAt = null;
    this.totals = { heartbeats: 0, heartbeatCost: 0, savedEstimate: 0 };
    this.timer = null;
    this.onEvent = options.onEvent;
    this.getReplayAuth = options.getReplayAuth;
    this.onChange = typeof options.onChange === 'function' ? options.onChange : null;
  }

  changed() {
    if (this.onChange) {
      try { this.onChange(); } catch { /* persistence must never break warming */ }
    }
  }

  emit(type, session, message, kind) {
    try { this.onEvent?.(type, session); } catch { /* diagnostics must not affect scheduling */ }
    const at = this.now();
    const sessionId = session ? session.id : null;
    const eventKind = kind || (type === 'heartbeat' ? 'heartbeat' : (type === 'cache_miss_warning' || type === 'cache_miss_breaker' ? 'alert' : 'state'));
    const latest = this.events[0];
    if (latest && latest.type === type && latest.sessionId === sessionId && latest.message === message) {
      latest.count = (latest.count || 1) + 1;
      if (!latest.firstTs) latest.firstTs = latest.at;
      latest.at = at;
      latest.ts = at;
      latest.kind = eventKind;
      return;
    }
    this.events.unshift({
      at,
      ts: at,
      firstTs: at,
      count: 1,
      type,
      kind: eventKind,
      sessionId,
      title: session ? session.title : null,
      message,
    });
    if (this.events.length > 100) this.events.length = 100;
  }

  fingerprint(body) {
    const model = String(body.model || '');
    const sys = normalizeText(systemTextOf(body));
    const user = normalizeText(firstUserTextOf(body));
    const basis = body.prompt_cache_key ? 'pck:' + body.prompt_cache_key + '|' + model : model + '|' + sys + '|' + user;
    return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 16);
  }

  discardReplay(s, reason) {
    s.rawBody = null;
    s.headers = null;
    s.replayBinding = null;
    s.retryScheduled = false;
    s.nextHeartbeatAt = null;
    this.emit(reason, s, '无法安全重放，等待新的有效请求');
    this.changed();
  }

  // Run on startup and credential changes. While an authenticated snapshot is
  // waiting for an identity, neither scheduled nor manual sends may bypass it.
  syncReplayAuth(auth) {
    const upstream = this.getConfig().upstream;
    for (const s of this.sessions.values()) {
      if (!s.rawBody) continue;
      if (!s.replayBinding || !s.headers || unsafeReplayHeaders(s.headers)) {
        this.discardReplay(s, 'replay_unbound');
        continue;
      }
      if (!auth) {
        delete s.headers.authorization;
        delete s.headers['x-api-key'];
        continue;
      }
      const credentials = { authorization: auth.authorization, 'x-api-key': auth.apiKey };
      if (s.replayBinding !== replayBinding(upstream, s.path, credentials, s.rawBody)) {
        this.discardReplay(s, 'replay_mismatch');
        continue;
      }
      if (auth.authorization) s.headers.authorization = auth.authorization;
      else s.headers['x-api-key'] = auth.apiKey;
    }
  }

  // Called for every real chat request that the client sends through the proxy.
  observeRequest({ rawBody, body, headers, path }) {
    const cfg = this.getConfig();
    const id = this.fingerprint(body);
    const now = this.now();
    let s = this.sessions.get(id);
    const systemText = systemTextOf(body);
    const firstUser = firstUserTextOf(body);
    const userTexts = userTextsOf(body);
    const toolUsed = detectToolUse(body);
    if (!s) {
      s = {
        id,
        model: String(body.model || ''),
        path,
        title: snippet(firstUser) || snippet(systemText, 40) || '(未命名会话)',
        firstUser: snippet(firstUser, 120),
        workspace: null,
        kind: 'main',
        parentId: null,
        localSessionId: null,
        localAgentId: null,
        profileName: null,
        createdAt: now,
        warmStartedAt: null,
        lastRealAt: now,
        lastHeartbeatAt: null,
        lastWarmAt: now,
        nextHeartbeatAt: null,
        prefixTokens: 0,
        prefixEstimated: true,
        userTexts: [],
        userMessages: 0,
        realRequests: 0,
        toolUsed: false,
        lastResponseToolCalls: false,
        skipReason: null,
        manualPromoted: false,
        manualExtended: false,
        heartbeats: 0,
        cost: 0,
        consecutiveMisses: 0,
        lastHitRate: null,
        history: [],
        lastCacheRead: null,
        status: 'tracking',
        stopReason: null,
        warmEnabled: true,
        userToggled: false,
        inFlight: false,
        rawBody: null,
        headers: null,
      };
      this.sessions.set(id, s);
      this.linkMetadata(s, systemText, firstUser);
      if (s.kind === 'subagent' && !cfg.warmSubagentsByDefault && !s.userToggled) s.warmEnabled = false;
    }
    s.model = String(body.model || s.model);
    s.path = path;
    s.lastRealAt = now;
    s.rawBody = isKimiCacheModel(s.model) && !unsafeReplayHeaders(headers) ? Buffer.from(rawBody) : null;
    s.replayBinding = replayBinding(cfg.upstream, path, headers, s.rawBody);
    s.headers = s.rawBody ? { ...headers } : null;
    s.retryScheduled = false;
    s.consecutiveErrors = 0;
    // Every real request starts a fresh keep-warm cycle with a clean budget.
    if (s.status === 'stopped') {
      if (s.stopReason === 'manual' && !s.userToggled) s.warmEnabled = true;
      s.status = 'tracking';
      s.stopReason = null;
    }
    s.cost = 0;
    s.heartbeats = 0;
    s.consecutiveMisses = 0;
    s.warmStartedAt = null;
    s.nextHeartbeatAt = this.paused || !s.warmEnabled ? null : now + cfg.intervalMinutes * 60000;
    if (!s.prefixTokens) {
      s.prefixTokens = Math.round(rawBody.length / 3.2);
      s.prefixEstimated = true;
    }
    s.userMessages = (Number(s.userMessages) || 0) + Math.max(1, userTexts.length);
    s.realRequests = (Number(s.realRequests) || 0) + 1;
    if (toolUsed) s.toolUsed = true;
    s.lastResponseToolCalls = pendingToolCallsOf(body);
    // A real request is the only thing that proves the prefix is still cached.
    s.lastWarmAt = now;
    s.consecutiveMisses = 0;
    if (s.status !== 'stopped') {
      const skip = this.skipStateOf(s);
      if (skip) {
        s.nextHeartbeatAt = null;
        s.skipReason = skip.reason;
      } else {
        s.skipReason = null;
      }
    }
    this.changed();
    return s;
  }

  // Eligibility is model and prefix size only: the session model must use the
  // Kimi prompt cache and carry at least minPrefixTokens of prefix.
  isKeepWarmWorthy(s) {
    if (!s) return false;
    if (s.status === 'stopped' || !s.warmEnabled) return false;
    return !this.skipStateOf(s);
  }

  // Why a session cannot enter keep-warm, or null when it qualifies. A manual
  // promotion lifts the prefix floor; the model check stays for every session.
  skipStateOf(s) {
    if (!s) return null;
    const cfg = this.getConfig();
    const min = Number(cfg.minPrefixTokens) || 0;
    if (!isKimiCacheModel(s.model)) return { state: 'skipped_model', reason: 'unsupported_model' };
    if (!s.manualPromoted && !(Number(s.prefixTokens) >= min)) return { state: 'skipped_small', reason: 'small_context' };
    return null;
  }

  linkMetadata(s, systemText, firstUser) {
    const heuristicSub = SUBAGENT_MARKERS.some(re => re.test(systemText));
    if (heuristicSub) s.kind = 'subagent';
    if (!this.meta) {
      if (heuristicSub) this.attachOrphanSubagent(s);
      return;
    }
    let entry = null;
    try { entry = this.meta.match(systemText, firstUser); } catch { entry = null; }
    if (!entry) {
      if (heuristicSub) this.attachOrphanSubagent(s);
      return;
    }
    s.localSessionId = entry.sessionId;
    s.localAgentId = entry.agentId;
    s.workspace = entry.cwd || entry.workspace;
    s.profileName = entry.profileName;
    if (entry.kind === 'subagent') {
      s.kind = 'subagent';
      s.title = (entry.profileName ? entry.profileName + ' · ' : '') + (snippet(entry.firstUser || firstUser, 50) || s.title);
      const parent = this.meta.findParent(entry);
      if (parent) {
        const parentTracked = [...this.sessions.values()].find(x => x.localSessionId === parent.sessionId && x.localAgentId === parent.agentId);
        s.parentId = parentTracked ? parentTracked.id : null;
        s.parentLocalSessionId = parent.sessionId;
        if (!s.parentId) s.parentTitle = parent.title;
      }
    } else {
      s.kind = 'main';
      if (entry.title) s.title = entry.title;
      // Attach orphan subagents that arrived earlier.
      for (const other of this.sessions.values()) {
        if (other.kind === 'subagent' && !other.parentId && other.parentLocalSessionId === entry.sessionId) other.parentId = s.id;
      }
    }
    if (s.kind === 'subagent' && !s.parentId) this.attachOrphanSubagent(s);
  }

  attachOrphanSubagent(s) {
    // Fall back to the most recently active main session.
    let latest = null;
    for (const x of this.sessions.values()) {
      if (x.kind !== 'main' || x.id === s.id) continue;
      if (!latest || x.lastRealAt > latest.lastRealAt) latest = x;
    }
    if (latest) s.parentId = latest.id;
  }

  observeResponse(session, usage) {
    if (!session || !usage) return;
    // The request snapshot was stored by observeRequest; usage arrives when the response completes.
    if (this.roi) {
      try { this.roi.observeReal(session, usage, this.now()); } catch { /* accounting must never break a turn */ }
    }
    recordHistory(session, 'real', usage, this.now());
    if (usage.promptTokens > 0) {
      session.prefixTokens = usage.promptTokens;
      session.prefixEstimated = false;
    }
    if (usage.promptTokens > 0) {
      session.lastCacheRead = usage.cacheRead;
      session.lastHitRate = usage.cacheRead / usage.promptTokens;
    }
    // The measured prefix can lift a session out of the small-context skip.
    if (session.status !== 'stopped') {
      const skip = this.skipStateOf(session);
      if (skip) {
        session.nextHeartbeatAt = null;
        session.skipReason = skip.reason;
      } else {
        session.skipReason = null;
        if (!this.paused && session.warmEnabled && session.nextHeartbeatAt == null && session.rawBody) {
          session.nextHeartbeatAt = this.now() + this.getConfig().intervalMinutes * 60000;
        }
      }
    }
    this.changed();
  }

  coldCost(s) {
    return s.prefixTokens; // uncached-input token equivalents
  }

  ceiling(s) {
    return this.getConfig().breakEvenFraction * this.coldCost(s);
  }

  defaultCapBudgetProgress(s) {
    const cfg = this.getConfig();
    const ceil = this.ceiling(s);
    if (!(ceil > 0)) return null;
    const capMinutes = this.capMinutes(s);
    const cadence = Math.max(1, Number(cfg.intervalMinutes) || 20);
    const beats = Math.max(1, Math.floor(capMinutes / cadence));
    const perHeartbeat = Number(s.cost) > 0 && Number(s.heartbeats) > 0
      ? Number(s.cost) / Number(s.heartbeats)
      : this.heartbeatCost(null, s);
    if (!(perHeartbeat > 0)) return null;
    return Math.min(1, (beats * perHeartbeat) / ceil);
  }

  budgetUsedRatio(s) {
    const cold = this.coldCost(s);
    return cold > 0 ? s.cost / cold : 0;
  }

  // ---- time caps ---------------------------------------------------------

  capMinutes(s) {
    return this.taskActive(s).active ? this.activeTaskCapMinutes() : this.idleCapMinutes();
  }

  idleCapMinutes() {
    const v = Number(this.getConfig().idleCapMinutes);
    return Number.isFinite(v) && v > 0 ? v : 240;
  }

  activeTaskCapMinutes() {
    const v = Number(this.getConfig().activeTaskCapMinutes);
    return Number.isFinite(v) && v > 0 ? v : 480;
  }

  cacheTtlGuardMs() {
    const v = Number(this.getConfig().cacheTtlGuardMinutes);
    return (Number.isFinite(v) && v > 0 ? v : 30) * 60000;
  }

  // Whether the work behind a session is still running. Any of these signals is
  // enough: a live background subagent on disk or in the engine, a 5 hour quota
  // gate being waited out, or a main line whose last answer still owed tool calls.
  taskActive(s) {
    if (!s) return { active: false };
    const now = this.now();
    const sub = this.subagentActive(s, now);
    if (sub.active) return { active: true, via: 'subagent', agents: sub.agents };
    if (this.quotaWaiting(now)) return { active: true, via: 'quota_gate' };
    if (s.lastResponseToolCalls) return { active: true, via: 'tool_calls' };
    const local = s.localSessionId || s.parentLocalSessionId || null;
    if (local && this.meta && typeof this.meta.mainPendingToolCalls === 'function') {
      try {
        if (this.meta.mainPendingToolCalls(local, { now })) return { active: true, via: 'tool_calls' };
      } catch { /* a broken index never blocks seasoning */ }
    }
    return { active: false };
  }

  subagentActive(s, now) {
    const agents = [];
    if (this.meta && typeof this.meta.subagentActivity === 'function') {
      const local = s.localSessionId || s.parentLocalSessionId || null;
      if (local) {
        try {
          const r = this.meta.subagentActivity(local, { now, windowMs: ACTIVE_AGENT_WINDOW_MS });
          if (r && r.active) return { active: true, agents: r.agents || [] };
          agents.push(...((r && r.agents) || []));
        } catch { /* a broken index never blocks seasoning */ }
      }
    }
    for (const other of this.sessions.values()) {
      if (other === s) continue;
      const child = other.kind === 'subagent' && other.parentId === s.id;
      const sibling = s.kind === 'subagent' && other.kind === 'subagent' && other.parentId && other.parentId === s.parentId;
      if (!child && !sibling) continue;
      const wire = agents.find(a => other.localAgentId && a.agentId === other.localAgentId);
      if (wire && !wire.unfinished && wire.mtime >= (other.lastRealAt || 0)) continue;
      const live = other.status !== 'stopped' && other.rawBody &&
        now - (other.lastRealAt || 0) <= ACTIVE_AGENT_WINDOW_MS;
      if (live) return { active: true, agents };
    }
    return { active: false, agents };
  }

  // A gated 5 hour window means the account is waiting on the quota reset; that
  // wait is treated as running work rather than idle time.
  quotaWaiting(now) {
    if (!this.quota) return false;
    let q;
    try { q = this.quota.snapshot(); } catch { return false; }
    if (!q || !q.gated) return false;
    if (q.resetAt && Number(q.resetAt) > now) return true;
    return !q.resetAt;
  }

  // Estimated stop time and its cause, or null when the session is not warming.
  // Only the caps can be projected; the cache guard ends warming earlier, but
  // each cache hit pushes it forward, so it is not a stop time to promise.
  stopEta(s) {
    if (this.paused || !s || s.status === 'stopped' || !s.warmEnabled) return null;
    if (this.skipStateOf(s)) return null;
    const now = this.now();
    const cfg = this.getConfig();
    const base = Number(s.lastRealAt) || now;
    const parts = [];
    if (!s.manualExtended) {
      const task = this.taskActive(s);
      const capMinutes = task.active ? this.activeTaskCapMinutes() : this.idleCapMinutes();
      parts.push({
        reason: task.active ? 'task_cap' : 'idle_cap',
        at: base + capMinutes * 60000,
        taskActive: task.active,
        via: task.via || null,
        capMinutes,
      });
    }
    // The break-even stop fires once the budget is spent: project it from the
    // measured cost per heartbeat, and from the last heartbeat before the first.
    const ceiling = Number(cfg.breakEvenFraction) || 0;
    const perHeartbeat = Number(s.cost) > 0 && Number(s.heartbeats) > 0
      ? Number(s.cost) / Number(s.heartbeats)
      : this.heartbeatCost(null, s);
    const remaining = ceiling * this.coldCost(s) - Number(s.cost || 0);
    const cadence = Math.max(1, Number(cfg.intervalMinutes) || 20) * 60000;
    if (remaining <= 0) {
      parts.push({ reason: 'cost_cap', at: now, taskActive: false });
    } else if (ceiling > 0 && perHeartbeat > 0) {
      const beats = Math.ceil(remaining / perHeartbeat);
      const last = Number(s.lastHeartbeatAt) || now;
      parts.push({ reason: 'cost_cap', at: last + beats * cadence, taskActive: false });
    }
    if (!parts.length) return null;
    parts.sort((a, b) => a.at - b.at);
    const first = parts[0];
    const at = Math.max(now, first.at);
    const inMs = Math.max(0, Math.round(at - now));
    return {
      reason: first.reason,
      at,
      inMs,
      label: this.stopEtaLabel(first, { manualExtended: !!s.manualExtended, inMs }),
      manualExtended: !!s.manualExtended,
    };
  }

  stopEtaLabel(part, options = {}) {
    if (!part) return '';
    const span = formatDurationCn(options.inMs || 0);
    if (part.reason === 'idle_cap') return '预计 ' + span + '后停止（4h 空闲上限）';
    if (part.reason === 'task_cap') {
      const h = Math.round((part.capMinutes || 480) / 60);
      return '后台任务中 · 预计 ' + span + '后停止（' + h + 'h 任务上限）';
    }
    return (options.manualExtended ? '手动延长 · ' : '') + '预计约 ' + span + '后达预算上限停止';
  }

  heartbeatCost(usage, s) {
    const cfg = this.getConfig();
    const ratio = Math.max(1, Number(cfg.cacheDiscountRatio) || 200);
    if (!usage) return s.prefixTokens / ratio + 1;
    const uncached = Math.max(0, usage.promptTokens - usage.cacheRead);
    return usage.cacheRead / ratio + uncached + usage.outputTokens;
  }

  stop(s, reason, message) {
    if (this.roi) {
      try { this.roi.closeWasted(s, reason, this.now()); } catch { /* accounting must never block a stop */ }
    }
    s.cycle = (s.cycle || 0) + 1;
    s.status = 'stopped';
    s.stopReason = reason;
    s.nextHeartbeatAt = null;
    s.retryScheduled = false;
    this.emit('stopped', s, message);
    this.changed();
  }

  // A stop keeps the replay snapshot so the session can be promoted again later.
  stopById(id) {
    const s = this.sessions.get(id);
    if (!s) return false;
    s.warmEnabled = false;
    this.stop(s, 'manual', '已手动结束「' + s.title + '」的保温');
    return true;
  }

  canResume(s) {
    if (this.paused || !s) return false;
    if (s.status !== 'stopped' || s.stopReason !== 'manual') return false;
    if (!s.rawBody) return false;
    if (this.cacheExpired(s)) return false;
    if (this.skipStateOf(s)) return false;
    return true;
  }

  resumeById(id, save) {
    if (this.paused) return { ok: false, error: 'paused' };
    const s = this.sessions.get(id);
    if (!s) return { ok: false, error: 'not_found' };
    if (this.cacheExpired(s)) {
      s.stopReason = 'cache_expired';
      this.changed();
      return { ok: false, error: 'cache_expired' };
    }
    if (!s.rawBody) return { ok: false, error: 'no_snapshot' };
    if (this.skipStateOf(s)) return { ok: false, error: 'ineligible' };
    const now = this.now();
    const cfg = this.getConfig();
    const intervalMs = Math.max(1, Number(cfg.intervalMinutes) || 20) * 60000;
    const lastWarm = Number(s.lastWarmAt) || Number(s.lastRealAt) || now;
    const previous = { warmEnabled: s.warmEnabled, status: s.status, stopReason: s.stopReason,
      consecutiveMisses: s.consecutiveMisses, nextHeartbeatAt: s.nextHeartbeatAt };
    s.warmEnabled = true;
    s.status = 'warming';
    s.stopReason = null;
    s.consecutiveMisses = 0;
    s.nextHeartbeatAt = Math.max(now, lastWarm + intervalMs);
    if (save && !save()) {
      Object.assign(s, previous);
      return { ok: false, error: 'state_write_failed' };
    }
    this.emit('enabled', s, '已恢复「' + s.title + '」的保温');
    if (!save) this.changed();
    if (s.nextHeartbeatAt <= now) {
      Promise.resolve().then(() => this.tick()).catch(() => {});
    }
    return { ok: true, session: this.describe(s) };
  }

  removeById(id) {
    const s = this.sessions.get(id);
    if (!s) return false;
    if (this.roi) {
      try { this.roi.closeWasted(s, 'evicted', this.now()); } catch { /* accounting must never block a removal */ }
    }
    this.sessions.delete(id);
    this.emit('removed', s, '已移除「' + s.title + '」的保温记录');
    this.changed();
    return true;
  }

  toggleById(id, enabled) {
    const s = this.sessions.get(id);
    if (!s) return null;
    const next = typeof enabled === 'boolean' ? enabled : !s.warmEnabled;
    if (this.paused && next) return null;
    s.warmEnabled = next;
    s.userToggled = true;
    if (!next) this.stop(s, 'manual', '已关闭「' + s.title + '」的保温');
    else {
      s.manualPromoted = true;
      if (s.status === 'stopped') {
        s.status = 'tracking';
        s.stopReason = null;
      }
      s.nextHeartbeatAt = s.rawBody ? this.now() + this.getConfig().intervalMinutes * 60000 : null;
      this.emit('enabled', s, '已开启「' + s.title + '」的保温');
      this.changed();
    }
    return s;
  }

  // Manual extension: the session keeps its budget and cache guards but no
  // longer stops on the 4h idle / 8h task caps.
  extendById(id, extended) {
    const s = this.sessions.get(id);
    if (!s) return null;
    const next = typeof extended === 'boolean' ? extended : !s.manualExtended;
    if (this.paused && next) return null;
    if (next && (s.status === 'stopped' || !s.warmEnabled)) return s;
    s.manualExtended = next;
    const skip = this.skipStateOf(s);
    if (!this.paused && !skip && s.status !== 'stopped' && !s.nextHeartbeatAt && s.rawBody) {
      s.nextHeartbeatAt = this.now() + this.getConfig().intervalMinutes * 60000;
    }
    this.emit('extended', s, (next ? '已延长「' : '已取消延长「') + s.title + '」的保温');
    this.changed();
    return s;
  }

  // Manual promotion: a skipped or stopped session joins the warm list at the
  // normal cadence.
  promoteById(id) {
    if (this.paused) return null;
    const s = this.sessions.get(id);
    if (!s) return null;
    s.warmEnabled = true;
    s.userToggled = true;
    s.manualPromoted = true;
    s.skipReason = null;
    if (s.status === 'stopped') {
      s.status = 'tracking';
      s.stopReason = null;
      s.cost = 0;
      s.heartbeats = 0;
      s.consecutiveMisses = 0;
      s.warmStartedAt = null;
    }
    s.nextHeartbeatAt = s.rawBody ? this.now() + this.getConfig().intervalMinutes * 60000 : null;
    s.manualExtended = false;
    if (s.rawBody && this.cacheExpired(s)) {
      // The old prefix is gone: wait for a real request instead of paying for a rebuild.
      s.nextHeartbeatAt = null;
      this.emit('enabled', s, '已提升「' + s.title + '」，但缓存已过期，等下一次真实请求后再保温');
      this.changed();
      return s;
    }
    const label = s.rawBody ? '已提升「' + s.title + '」为保温' : '已提升「' + s.title + '」，等待下一次真实请求后开始保温';
    this.emit('enabled', s, label);
    this.changed();
    return s;
  }

  async pingById(id) {
    const s = this.sessions.get(id);
    if (!s) return { ok: false, error: 'not_found' };
    if (s.status === 'stopped') return { ok: false, error: 'not_warming' };
    if (!s.rawBody) return { ok: false, error: 'no_request_snapshot' };
    return this.heartbeat(s, true);
  }

  eligible(s) {
    if (this.closed || this.paused || !s || this.sessions.get(s.id) !== s || !s.warmEnabled || !s.rawBody || s.status === 'stopped' || s.inFlight) return false;
    return this.isKeepWarmWorthy(s);
  }

  // The local age limit bounds exposure. Only the upstream knows its actual cache state.
  cacheExpired(s, now = this.now()) {
    const warm = Number(s.lastWarmAt) || Number(s.lastRealAt) || 0;
    return now - warm > this.cacheTtlGuardMs();
  }

  markCacheExpired(s) {
    this.stop(s, 'cache_expired', '「' + s.title + '」已超过本地保护时限，心跳可能触发冷重建，已停止保温');
  }

  // Called on every load and every tick: a session whose cache lapsed while the
  // proxy was down or asleep is stopped instead of being rebuilt.
  enforceCacheGuard(options = {}) {
    const now = options.now || this.now();
    let stopped = 0;
    for (const s of this.sessions.values()) {
      if (s.status === 'stopped' && s.stopReason === 'manual' && this.cacheExpired(s)) {
        s.stopReason = 'cache_expired';
        this.changed();
        continue;
      }
      if (s.status === 'stopped' || !s.warmEnabled) continue;
      if (!s.rawBody || this.skipStateOf(s)) continue;
      if (!this.cacheExpired(s, now)) continue;
      this.markCacheExpired(s);
      stopped += 1;
    }
    return stopped;
  }

  // Stop reasons that must still stop the session even under manual extension:
  // the guards exist to prevent a paid cold rebuild, not to schedule one.
  capExceeded(s, now = this.now()) {
    if (!s || s.status === 'stopped' || !s.warmEnabled || s.manualExtended) return null;
    const base = Number(s.lastRealAt) || now;
    const task = this.taskActive(s);
    const capMinutes = task.active ? this.activeTaskCapMinutes() : this.idleCapMinutes();
    if (now - base <= capMinutes * 60000) return null;
    return { reason: task.active ? 'task_cap' : 'idle_cap', capMinutes };
  }

  async heartbeat(s, manual = false) {
    if (this.closed || this.paused) return { ok: false, error: 'paused' };
    if (s?.inFlight) return { ok: false, error: 'in_flight' };
    if (!this.eligible(s)) return { ok: false, error: 'ineligible' };
    const cfg = this.getConfig();
    const cap = this.capExceeded(s);
    if (cap) {
      this.stop(s, cap.reason, '已达到保温时长上限');
      return { ok: false, error: cap.reason };
    }
    if (this.cacheExpired(s)) {
      this.markCacheExpired(s);
      return { ok: false, error: 'cache_expired' };
    }
    const q = this.quota ? this.quota.snapshot() : { hardStopped: false };
    if (q.hardStopped) {
      if (!s.hardStopAnnounced) {
        s.hardStopAnnounced = true;
        this.emit('quota_hard_stop', s, q.hardStopReason || ('5 小时额度已达 ' + cfg.quotaHardStopPercent + '%，保温心跳暂停'));
      }
      return { ok: false, error: 'quota_hard_stop' };
    }
    s.hardStopAnnounced = false;
    if (!s.rawBody || !s.headers) return { ok: false, error: 'no_request_snapshot' };
    if (this.getReplayAuth) {
      const auth = this.getReplayAuth();
      if (s.replayBinding && !auth) return { ok: false, error: 'waiting_for_auth' };
      if (auth || s.replayBinding || s.headers.authorization || s.headers['x-api-key']) {
        const active = { authorization: auth?.authorization, 'x-api-key': auth?.apiKey };
        if (!s.replayBinding || s.replayBinding !== replayBinding(cfg.upstream, s.path, active, s.rawBody) ||
            s.replayBinding !== replayBinding(cfg.upstream, s.path, s.headers, s.rawBody)) {
          this.discardReplay(s, 'replay_mismatch');
          return { ok: false, error: 'replay_mismatch' };
        }
      }
    }
    let replay;
    try {
      replay = buildReplayBody(s.rawBody, s.path);
    } catch {
      this.discardReplay(s, 'replay_build_failed');
      return { ok: false, error: 'replay_build_failed' };
    }
    s.inFlight = true;
    const snapshot = s.rawBody;
    const cycle = s.cycle;
    const generation = this.scheduleGeneration;
    const controller = new AbortController();
    this.controllers.add(controller);
    const remaining = (s.lastWarmAt || s.lastRealAt) + this.cacheTtlGuardMs() - this.now();
    const timeout = setTimeout(() => controller.abort(), Math.max(1, Math.min(30000, remaining)));
    timeout.unref?.();
    let result;
    try {
      result = await this.sendReplay(s, Buffer.from(replay, 'utf8'), s.headers, controller.signal);
    } catch (e) {
      result = { status: 0, error: e && e.message ? e.message : String(e) };
    } finally {
      clearTimeout(timeout);
      this.controllers.delete(controller);
      s.inFlight = false;
    }
    const now = this.now();
    if (this.closed || generation !== this.scheduleGeneration || this.sessions.get(s.id) !== s || snapshot !== s.rawBody ||
        cycle !== s.cycle || s.status === 'stopped' || !s.warmEnabled) {
      if (result?.status >= 200 && result.status < 300) {
        this.totals.heartbeats++;
        this.totals.heartbeatCost += this.heartbeatCost(result.usage, s);
        this.changed();
      }
      return { ok: false, error: 'superseded' };
    }
    s.lastHeartbeatAt = now;
    s.nextHeartbeatAt = now + cfg.intervalMinutes * 60000;

    if (!result || result.status < 200 || result.status >= 300) {
      // A failed send proves nothing about the cache. Retry once only when the
      // retry still lands inside the TTL window; otherwise stop right away.
      s.consecutiveErrors = (s.consecutiveErrors || 0) + 1;
      const status = result ? result.status : 0;
      this.emit('heartbeat_error', s, '「' + s.title + '」保温心跳失败（HTTP ' + status + '）');
      const guard = this.cacheTtlGuardMs();
      const warm = Number(s.lastWarmAt) || Number(s.lastRealAt) || 0;
      const retryAt = now + HEARTBEAT_RETRY_MS;
      if (!s.retryScheduled && retryAt < warm + guard) {
        s.retryScheduled = true;
        s.nextHeartbeatAt = retryAt;
        this.changed();
        return { ok: false, error: 'upstream_' + status, retryAt };
      }
      s.retryScheduled = false;
      this.markCacheExpired(s);
      return { ok: false, error: 'upstream_' + status };
    }

    s.consecutiveErrors = 0;
    s.retryScheduled = false;
    const usage = result.usage;
    const promptTokens = usage && Number(usage.promptTokens) > 0 ? Number(usage.promptTokens) : 0;
    const hitRate = promptTokens > 0 ? Number(usage.cacheRead) / promptTokens : null;
    // The response was paid for either way, so it is charged and recorded.
    if (this.roi) {
      try { this.roi.observeHeartbeat(s, usage, now); } catch { /* accounting must never break warming */ }
    }
    recordHistory(s, 'heartbeat', usage, now);
    const cost = this.heartbeatCost(usage, s);
    s.heartbeats += 1;
    this.totals.heartbeats += 1;
    this.totals.heartbeatCost += cost;
    if (!s.warmStartedAt) s.warmStartedAt = s.lastRealAt;
    if (s.status !== 'stopped') s.status = 'warming';

    if (hitRate === null) {
      s.cost += cost;
      this.stop(s, 'cache_miss', '「' + s.title + '」心跳响应缺少用量数据，已停止保温');
      return { ok: true, usage, hitRate, cacheMiss: true };
    }

    if (hitRate < CACHE_HIT_FLOOR) {
      s.consecutiveMisses = (s.consecutiveMisses || 0) + 1;
      s.lastHitRate = hitRate;
      s.lastCacheRead = usage.cacheRead;
      const rawLimit = Number(cfg.consecutiveMissLimit);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.floor(rawLimit)) : 2;
      if (s.consecutiveMisses >= limit) {
        s.cost += cost;
        this.stop(s, 'cache_miss', '「' + s.title + '」连续 ' + limit + ' 次心跳缓存未命中（请检查缓存策略和请求差异），已熔断停保');
        this.emit('cache_miss_breaker', s, '「' + s.title + '」连续 ' + limit + ' 次心跳缓存未命中（请检查缓存策略和请求差异），已熔断停保', 'alert');
        return { ok: true, usage, hitRate, cacheMiss: true, stopped: true };
      }
      // The cold rebuild this heartbeat paid for is the very cost warming exists
      // to avoid, so it stays out of the half-a-rebuild warming budget and the
      // session carries on; only a second miss in a row is a real bug.
      s.lastWarmAt = now;
      if (!s.prefixEstimated || promptTokens > s.prefixTokens) s.prefixTokens = Math.max(s.prefixTokens, promptTokens);
      this.totals.savedEstimate += Math.max(0, (usage.cacheRead || 0) * (1 - 1 / Math.max(1, cfg.cacheDiscountRatio)));
      this.emit('cache_miss_warning', s, '「' + s.title + '」第 ' + s.consecutiveMisses + ' 次心跳缓存未命中，已按重新预热处理，继续观察', 'alert');
      if (this.budgetUsedRatio(s) >= cfg.breakEvenFraction) {
        this.stop(s, 'break_even', '「' + s.title + '」保温花费已达半次冷启动成本，已自动停止保温');
      }
      this.changed();
      return { ok: true, usage, hitRate, cacheMiss: true, reWarmed: true };
    }

    s.cost += cost;
    s.lastWarmAt = now;
    s.lastHitRate = hitRate;
    s.lastCacheRead = usage.cacheRead;
    s.consecutiveMisses = 0;
    if (!s.prefixEstimated || promptTokens > s.prefixTokens) s.prefixTokens = Math.max(s.prefixTokens, promptTokens);
    this.totals.savedEstimate += Math.max(0, usage.cacheRead * (1 - 1 / Math.max(1, cfg.cacheDiscountRatio)));
    const pct = Math.round(this.budgetUsedRatio(s) * 100);
    this.emit('heartbeat', s, '「' + s.title + '」已保温 ' + formatDuration(now - s.warmStartedAt) +
      '，缓存命中 ' + Math.round(hitRate * 100) + '%（盈亏预算已用 ' + pct + '%）' + (manual ? '（手动续一口）' : ''));

    if (this.budgetUsedRatio(s) >= cfg.breakEvenFraction) {
      this.stop(s, 'break_even', '「' + s.title + '」保温花费已达半次冷启动成本，已自动停止保温');
    }
    this.changed();
    return { ok: true, usage, hitRate };
  }

  async tick() {
    if (this.closed) return;
    const now = this.now();
    for (const [id, s] of this.sessions) {
      if (!s.inFlight && this.skipStateOf(s) && now - s.lastRealAt > 24 * 3600000) {
        this.sessions.delete(id);
        this.changed();
      }
    }
    if (this.paused) return;
    const due = [];
    const cfg = this.getConfig();
    // A lapsed cache ends warming before any other rule can act on it.
    this.enforceCacheGuard({ now });
    for (const s of this.sessions.values()) {
      if (s.status === 'stopped') continue;
      const skip = this.skipStateOf(s);
      if (skip) {
        if (s.nextHeartbeatAt) s.nextHeartbeatAt = null;
        s.skipReason = skip.reason;
        continue;
      }
      s.skipReason = null;
      if (s.status !== 'stopped' && s.nextHeartbeatAt == null && s.rawBody) s.nextHeartbeatAt = now + cfg.intervalMinutes * 60000;
      if (!this.eligible(s)) continue;
      const cap = this.capExceeded(s, now);
      if (cap) {
        this.stop(s, cap.reason, '「' + s.title + '」' + (cap.reason === 'task_cap' ? '后台任务已超过 8 小时上限' : '空闲已超过 4 小时上限') + '，已停止保温');
        continue;
      }
      if (s.nextHeartbeatAt != null && now >= s.nextHeartbeatAt) {
        due.push(s);
      }
    }
    // Defer each admission so pause, stop and a newer real request can invalidate queued work.
    const generation = this.scheduleGeneration;
    let cursor = 0;
    const worker = async () => {
      while (!this.closed && !this.paused && generation === this.scheduleGeneration && cursor < due.length) {
        if (this.controllers.size >= 2) return;
        const s = due[cursor++];
        if (s.nextHeartbeatAt != null && s.nextHeartbeatAt <= this.now()) await this.heartbeat(s);
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, due.length) }, worker));
    // Drop idle snapshots of sessions that have been quiet for a long time and stopped.
    for (const [id, s] of this.sessions.entries()) {
      if (s.status === 'stopped' && now - (s.lastHeartbeatAt || s.lastRealAt) > 24 * 3600000) {
        if (this.roi) {
          try { this.roi.closeWasted(s, 'evicted', now); } catch { /* accounting must never stall the loop */ }
        }
        this.sessions.delete(id);
      }
    }
  }

  start() {
    const loop = async () => {
      try { await this.tick(); } catch { /* keep looping */ }
      if (this.closed) return;
      this.timer = setTimeout(loop, 5000);
      this.timer.unref?.();
    };
    this.timer = setTimeout(loop, 5000);
    this.timer.unref?.();
  }

  shutdown() {
    this.closed = true;
    for (const controller of this.controllers) controller.abort();
    if (this.timer) clearTimeout(this.timer);
  }

  undoDeadline() {
    const guard = this.cacheTtlGuardMs();
    let minAt = null;
    for (const s of this.sessions.values()) {
      if (!s.rawBody || s.status === 'stopped' || !s.warmEnabled || this.skipStateOf(s)) continue;
      const at = (Number(s.lastWarmAt) || Number(s.lastRealAt) || 0) + guard;
      if (minAt === null || at < minAt) minAt = at;
    }
    return minAt;
  }

  abortAll() {
    if (this.paused) return { paused: true, abortedAt: this.abortedAt, undoDeadlineAt: this.undoDeadlineAt };
    this.paused = true;
    this.abortedAt = this.now();
    // Legacy API field describes cache freshness only. It never re-enables warming.
    this.undoDeadlineAt = this.undoDeadline();
    this.scheduleGeneration++;
    for (const controller of this.controllers) controller.abort();
    for (const s of this.sessions.values()) {
      s.nextHeartbeatAt = null;
      s.retryScheduled = false;
    }
    this.emit('paused', null, '保温已停止，当前和新对话均不发送心跳，直到手动恢复', 'state');
    this.changed();
    return { paused: this.paused, abortedAt: this.abortedAt, undoDeadlineAt: this.undoDeadlineAt };
  }

  resumeAll(save) {
    if (!this.paused) return { paused: false };
    const now = this.now();
    const { abortedAt, undoDeadlineAt } = this;
    this.paused = false;
    this.abortedAt = null;
    this.undoDeadlineAt = null;
    for (const s of this.sessions.values()) {
      if (s.status === 'stopped' || !s.warmEnabled) continue;
      if (!s.rawBody || this.skipStateOf(s)) continue;
      if (this.cacheExpired(s, now)) {
        this.markCacheExpired(s);
        continue;
      }
      s.nextHeartbeatAt = now;
    }
    if (save && !save()) {
      // The store retries the current state. Keep the stop in effect until an explicit retry.
      this.paused = true;
      this.abortedAt = abortedAt;
      this.undoDeadlineAt = undoDeadlineAt;
      for (const s of this.sessions.values()) s.nextHeartbeatAt = null;
      return { paused: true, error: 'state_write_failed' };
    }
    this.emit('resumed', null, '已恢复保温，仅为符合条件且缓存未过期的会话安排心跳', 'state');
    if (!save) this.changed();
    return { paused: false };
  }

  setPaused(p, save) {
    return p ? this.abortAll() : this.resumeAll(save);
  }

  displayHistory(s) {
    const real = Array.isArray(s.history) ? s.history.filter(h => h && h.kind === 'real').map(h => ({ ...h })) : [];
    if (real.length) return real;
    if (!s.localSessionId || !this.meta) return [];
    let dir = this.meta.dir;
    if (!dir && typeof this.meta.resolveDir === 'function') dir = this.meta.resolveDir();
    if (!dir) return [];
    try { return loadWireHistory(dir, s.localSessionId, s.localAgentId || 'main'); }
    catch { return []; }
  }

  describe(s) {
    const now = this.now();
    const cfg = this.getConfig();
    const warmBase = s.warmStartedAt || null;
    const end = s.status === 'stopped' ? (s.lastHeartbeatAt || now) : (this.abortedAt ?? now);
    const warmedMs = warmBase ? Math.max(0, end - warmBase) : 0;
    let state = s.status;
    let skipReason = null;
    if (s.status === 'stopped') {
      state = 'stopped';
    } else if (!s.warmEnabled) {
      state = 'disabled';
    } else {
      // A skipped session is left cold and carries no upcoming heartbeat.
      const skip = this.skipStateOf(s);
      if (skip) {
        skipReason = skip.reason;
        state = skip.state;
      }
    }
    if (!s.rawBody && (state === 'tracking' || state === 'warming')) state = 'waiting_request';
    if (state === 'tracking' || state === 'warming') {
      if (this.paused) state = 'paused';
      else if (this.quota && this.quota.snapshot().hardStopped) state = 'quota_exhausted';
    }
    const kept = state !== 'tracking' && state !== 'warming' && state !== 'quota_exhausted';
    const scheduled = !kept && s.nextHeartbeatAt && s.status !== 'stopped' && s.warmEnabled;
    const eta = kept ? null : this.stopEta(s);
    const task = kept ? { active: false } : this.taskActive(s);
    const history = this.displayHistory(s);
    return {
      id: s.id,
      title: s.title,
      firstUser: s.firstUser,
      kind: s.kind,
      parentId: s.parentId,
      parentTitle: s.parentTitle || null,
      profileName: s.profileName,
      workspace: s.workspace,
      model: s.model,
      localSessionId: s.localSessionId,
      localAgentId: s.localAgentId,
      prefixTokens: Math.round(s.prefixTokens),
      prefixLabel: formatTokens(s.prefixTokens),
      prefixEstimated: s.prefixEstimated,
      state,
      skipReason,
      status: s.status,
      stopReason: s.stopReason,
      warmEnabled: s.warmEnabled,
      manualPromoted: !!s.manualPromoted,
      manualExtended: !!s.manualExtended,
      taskActive: !!task.active,
      taskSignal: task.via || null,
      userMessages: Number(s.userMessages) || 0,
      realRequests: Number(s.realRequests) || 0,
      toolUsed: !!s.toolUsed,
      warmedMs,
      warmedLabel: formatDuration(warmedMs),
      nextHeartbeatAt: scheduled ? s.nextHeartbeatAt : null,
      nextHeartbeatInMs: scheduled && !kept ? Math.max(0, s.nextHeartbeatAt - now) : null,
      stopEtaAt: eta ? eta.at : null,
      stopEtaInMs: eta ? eta.inMs : null,
      stopEtaReason: eta ? eta.reason : null,
      stopEtaLabel: eta ? eta.label : null,
      heartbeats: s.heartbeats,
      cost: Number(s.cost.toFixed(2)),
      ceiling: Number(this.ceiling(s).toFixed(2)),
      budgetUsedRatio: Number(this.budgetUsedRatio(s).toFixed(4)),
      budgetProgress: Number(Math.min(1, this.budgetUsedRatio(s) / cfg.breakEvenFraction).toFixed(4)),
      defaultCapMinutes: this.capMinutes(s),
      defaultCapBudgetProgress: (() => { const v = this.defaultCapBudgetProgress(s); return v === null ? null : Number(v.toFixed(4)); })(),
      lastHitRate: history.length ? history[history.length - 1].cacheHitRate : null,
      history,
      consecutiveMisses: s.consecutiveMisses,
      lastRealAt: s.lastRealAt,
      lastHeartbeatAt: s.lastHeartbeatAt,
      lastWarmAt: s.lastWarmAt || s.lastRealAt,
      hasSnapshot: !!s.rawBody,
      canResume: this.canResume(s),
      resumeDeadlineAt: this.canResume(s) ? ((Number(s.lastWarmAt) || Number(s.lastRealAt) || now) + this.cacheTtlGuardMs()) : null,
    };
  }

  listSessions() {
    const all = [...this.sessions.values()].sort((a, b) => b.lastRealAt - a.lastRealAt);
    const mains = all.filter(s => s.kind !== 'subagent' || !s.parentId || !this.sessions.has(s.parentId));
    const out = [];
    for (const m of mains) {
      const d = this.describe(m);
      d.children = all.filter(s => s.kind === 'subagent' && s.parentId === m.id).map(s => this.describe(s));
      out.push(d);
    }
    return out;
  }
}

module.exports = { KeepWarmEngine, systemTextOf, firstUserTextOf, formatDuration, formatDurationCn, isKimiCacheModel };
