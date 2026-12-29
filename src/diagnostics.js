'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');

const EVENT_LIMIT = 256;
const SESSION_LIMIT = 100;
const EVENTS = [
  'chat', 'replay', 'restored', 'stopped', 'enabled', 'removed', 'extended', 'paused', 'resumed',
  'heartbeat', 'heartbeat_error', 'cache_miss_warning', 'cache_miss_breaker', 'quota_hard_stop',
  'replay_unbound', 'replay_mismatch', 'replay_build_failed',
  'pause', 'abort', 'undo', 'config', 'refresh', 'apply', 'restore', 'stop', 'ping', 'toggle',
  'promote', 'extend', 'resume', 'remove', 'quota_poll', 'forecast_error', 'scan_error',
  'state_write_failed', 'state_write_recovered',
];
const HARD_STOPS = ['5h', 'month_total', 'month_code', 'extra', 'missing_5h'];
const REASONS = [
  'small_context', 'unsupported_model', 'manual', 'break_even', 'cache_expired', 'cache_miss',
  'idle_cap', 'task_cap', 'errors', 'quota_hard_stop', 'gated', 'paused', 'ineligible',
  'replay_unbound', 'replay_mismatch',
  'in_flight', 'not_found', 'not_warming', 'no_snapshot', 'no_request_snapshot', 'superseded',
  'replay_build_failed', 'missing_usage', 'stream_failed', 'bad_payload', 'state_write_failed',
  'network', 'timeout', 'aborted', 'disconnected', 'refused', 'dns', 'tls', 'auth', 'rate_limit',
  'upstream_error', 'request_error', 'internal', 'conflict', 'unknown',
];

function pick(v, allowed) { return allowed.includes(v) ? v : null; }
function count(v, max = 1e9) { return Number.isInteger(v) && v >= 0 && v <= max ? v : null; }
function numeric(v, max = 1e9) {
  return Number.isFinite(v) && v >= 0 && v <= max ? Number(v.toFixed(4)) : null;
}
function seconds(ms) { return Number.isFinite(ms) ? count(Math.max(0, Math.round(ms / 1000))) : null; }
function ago(now, t) { return Number.isFinite(t) && t > 0 ? seconds(now - t) : null; }
function until(now, t) { return Number.isFinite(t) && t > 0 ? seconds(t - now) : null; }

function buildId() {
  // Hash only the distributed runtime sources. Never walk the installation or data directory.
  try {
    const hash = crypto.createHash('sha256');
    for (const file of ['index.js', 'server.js', 'diagnostics.js', 'ui.html', 'keepwarm.js', 'proxy.js',
      'usage.js', 'json-edit.js', 'persist.js', 'quota.js', 'forecast.js', 'roi.js', 'sessions-meta.js',
      'main-cache.js', 'kimi-ledger.js', 'setup.js', 'history-backfill.js']) {
      hash.update(file).update('\0').update(fs.readFileSync(path.join(__dirname, file))).update('\0');
    }
    return hash.digest('hex').slice(0, 16);
  } catch { return null; }
}

const version = require('../package.json').version;
const runtime = {
  version: /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-(?:alpha|beta|rc)\.\d{1,4})?$/.test(version) ? version : null,
  buildId: buildId(), node: process.versions.node, platform: process.platform, arch: process.arch,
};

function networkReason(err) {
  switch (err?.code) {
    case 'ECONNRESET': case 'EPIPE': return 'disconnected';
    case 'ECONNREFUSED': return 'refused';
    case 'ENOTFOUND': case 'EAI_AGAIN': return 'dns';
    case 'ETIMEDOUT': return 'timeout';
    case 'ABORT_ERR': return 'aborted';
    case 'CERT_HAS_EXPIRED': case 'ERR_TLS_CERT_ALTNAME_INVALID': case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE': return 'tls';
    default: return 'network';
  }
}

function httpReason(status) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status === 409) return 'conflict';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'upstream_error';
  if (status >= 400) return 'request_error';
  return null;
}

// Do not format console arguments, paths, error messages or stack frames in tray logs.
function safeLogEvent(args) {
  if (args[0] === '保温状态保存失败') return 'state_write_failed';
  if (args[0] === '额度预测保存失败') return 'fit_write_failed';
  if (args[0] === '月之暖面 Keep Mi Warm 已启动') return 'started';
  if (typeof args[0] === 'string' && args[0].startsWith('端口 ')) return 'port_unavailable';
  const code = pick(args[0]?.code, ['EACCES', 'EADDRINUSE', 'EPERM', 'ENOSPC', 'ENOENT', 'EINVAL']);
  return code || 'runtime_error';
}

function modelGroup(model) {
  if (typeof model === 'string') {
    for (const k of ['k3.1', 'k3.2', 'kimi', 'moonshot']) if (model.toLowerCase().startsWith(k + '-')) return k;
  }
  return 'other';
}

function counters(usage) {
  if (!usage) return null;
  const prompt = count(usage.promptTokens);
  const read = count(usage.cacheRead);
  return {
    prompt, read, write: count(usage.cacheCreation), output: count(usage.outputTokens),
    hitRate: prompt && read !== null ? numeric(read / prompt, 1) : null,
  };
}

function errorCategory(code) {
  if (!code) return null;
  if (['EPERM', 'EACCES'].includes(code)) return 'access_denied';
  if (['EBUSY', 'ETXTBSY'].includes(code)) return 'busy';
  if (['ENOSPC', 'EDQUOT'].includes(code)) return 'no_space';
  if (['EEXIST', 'ENOTDIR', 'EISDIR', 'ENOENT'].includes(code)) return 'path_conflict';
  if (code === 'EROFS') return 'read_only';
  if (['EMFILE', 'ENFILE'].includes(code)) return 'file_limit';
  if (code === 'EIO') return 'io_error';
  return 'unknown';
}

function persistence(store, now) {
  if (!store) return { enabled: false };
  return {
    enabled: true, dirty: !!store.dirty, writeFailed: !!store.lastError, lastWriteAgoSec: ago(now, store.lastWriteAt),
    errorCategory: errorCategory(store.lastError),
  };
}

function advice(health, timeline, sessions) {
  const signs = new Set(timeline.flatMap(e => [e.reason, e.type]).concat(sessions.flatMap(s => [s.stop, s.skip])));
  const hints = [];
  if (signs.has('replay_unbound') || signs.has('replay_mismatch') || signs.has('replay_build_failed'))
    hints.push('用两个虚构凭据分别模拟重启恢复和身份切换，检查回放是否因未绑定、凭据不符或构建失败而被阻止。');
  if (health.state.writeFailed || health.fit.writeFailed || signs.has('state_write_failed'))
    hints.push('检查状态目录的可写性和剩余空间。用临时目录模拟写入失败并检查重试，保留原有状态文件。');
  if (health.paused || signs.has('paused')) hints.push('从最后一次 paused 或 resumed 开始追踪调度，暂停期间不应新发心跳。');
  if (health.quota.gated || signs.has('gated') || signs.has('quota_hard_stop'))
    hints.push('区分本地 gated 与上游 rate_limit。模拟额度跨过主请求阈值、心跳阈值，检查窗口刷新后的恢复。');
  if (health.quota.failed || signs.has('auth')) hints.push('在本机检查凭据来源及额度窗口是否有效。只用虚构授权头和模拟响应复现。');
  if (signs.has('missing_usage') || signs.has('stream_failed') || signs.has('cache_miss'))
    hints.push('检查流式结束帧、用量字段与回放体。分别模拟用量缺失、连续低命中和恢复命中，核对熔断次数。');
  if (signs.has('cache_expired') || signs.has('heartbeat_error'))
    hints.push('用可控时钟模拟休眠和重试，核对最后一次有效命中到重试的间隔，过期后应停止回放。');
  if (signs.has('unsupported_model') || signs.has('small_context'))
    hints.push('核对模型类别和实测前缀的准入条件，在最小 token 数上下各构造一次请求。');
  if (timeline.some(e => (e.type === 'chat' || e.type === 'replay') && e.reason && !e.httpStatus))
    hints.push('检查连接、证书和取消信号。用本机模拟上游断开连接，核对计费和重试。');
  return hints;
}

function createDiagnostics(now = Date.now) {
  const started = now();
  const events = [];
  let dropped = 0;

  // Only engine-generated fingerprints are used as internal join keys. No request or session object is retained.
  const key = id => typeof id === 'string' && /^[a-f0-9]{16}$/.test(id) ? id : null;
  function record(type, fields = {}) {
    if (!EVENTS.includes(type)) return;
    const at = now();
    const status = fields.status >= 100 ? count(fields.status, 599) : null;
    const reason = pick(fields.reason, REASONS) || httpReason(status) || (fields.reason ? 'unknown' : null);
    const event = { at, id: key(fields.id), type, reason };
    if (type === 'state_write_failed' || type === 'state_write_recovered') {
      event.stage = pick(fields.stage, ['snapshot', 'mkdir', 'write', 'rename']);
      event.errorCategory = errorCategory(fields.code);
    }
    if (type === 'quota_hard_stop' || type === 'quota_poll') {
      event.hardStopKind = pick(fields.hardStopKind, HARD_STOPS);
    }
    if (status) event.httpStatus = status;
    if (Number.isFinite(fields.start)) event.durationMs = count(at - fields.start, 86400000);
    if (type === 'chat' || type === 'replay') {
      event.protocol = pick(fields.protocol, ['messages', 'completions', 'responses']);
      event.modelGroup = modelGroup(fields.model);
      event.tokens = counters(fields.usage);
      if (typeof fields.stream === 'boolean') event.stream = fields.stream;
    }
    if (events.length === EVENT_LIMIT) { events.shift(); dropped++; }
    events.push(event);
  }

  function report({ engine, quota, config, store, fit }) {
    const at = now();
    const labels = new Map();
    function label(id) {
      const k = key(id);
      if (!k) return null;
      if (!labels.has(k)) labels.set(k, 's-' + crypto.randomBytes(6).toString('hex'));
      return labels.get(k);
    }
    const timeline = events.map(({ at: ts, id, ...safe }) => ({ agoSec: ago(at, ts), session: label(id), ...safe }));
    const all = Array.from(engine.sessions.values()).sort((a, b) => (b.lastRealAt || 0) - (a.lastRealAt || 0));
    const sessions = all.slice(0, SESSION_LIMIT).map(s => ({
      session: label(s.id), parent: label(s.parentId), kind: pick(s.kind, ['main', 'subagent']),
      modelGroup: modelGroup(s.model), state: pick(s.status, ['tracking', 'warming', 'stopped']),
      skip: pick(engine.skipStateOf(s)?.reason, REASONS), stop: pick(s.stopReason, REASONS),
      enabled: !!s.warmEnabled, snapshotAvailable: !!s.rawBody, inFlight: !!s.inFlight, retry: !!s.retryScheduled,
      promoted: !!s.manualPromoted, extended: !!s.manualExtended, prefixTokens: count(s.prefixTokens),
      estimated: !!s.prefixEstimated, requests: count(s.realRequests), heartbeats: count(s.heartbeats),
      consecutiveErrors: count(s.consecutiveErrors), consecutiveMisses: count(s.consecutiveMisses),
      lastRead: count(s.lastCacheRead), lastHitRate: numeric(s.lastHitRate, 1),
      lastRealAgoSec: ago(at, s.lastRealAt), lastWarmAgoSec: ago(at, s.lastWarmAt),
      lastHeartbeatAgoSec: ago(at, s.lastHeartbeatAt), nextHeartbeatInSec: until(at, s.nextHeartbeatAt),
    }));
    const q = quota.snapshot();
    const health = {
      uptimeSec: seconds(at - started), paused: !!engine.paused, schedulerRunning: !!engine.timer,
      state: persistence(store, at), fit: persistence(fit?.file ? fit : null, at),
      quota: {
        available: !!q.available, source: pick(q.source, ['api', 'override']), failed: !!q.error,
        gated: !!q.gated, hardStopped: !!q.hardStopped, checkedAgoSec: ago(at, q.checkedAt),
        hardStopKind: pick(q.hardStopKind, HARD_STOPS),
        usedPercent: numeric(q.usedPercent, 100), resetInSec: until(at, q.resetAt),
        windows: ['5h', 'month_total', 'month_code'].map(id => {
          const w = q.windows?.find(v => v?.id === id);
          return { id, available: !!w, usedPercent: numeric(w?.usedPercent, 100), resetInSec: until(at, w?.resetAt) };
        }),
      },
    };
    const settings = { warmSubagentsByDefault: !!config.warmSubagentsByDefault };
    for (const k of ['intervalMinutes', 'minPrefixTokens', 'cacheDiscountRatio', 'breakEvenFraction',
      'quotaCutoffPercent', 'quotaHardStopPercent', 'quotaPollSeconds', 'idleCapMinutes',
      'activeTaskCapMinutes', 'cacheTtlGuardMinutes', 'consecutiveMissLimit']) settings[k] = numeric(config[k]);
    return {
      schema: 'kimi-keepwarm.diagnostics.v1', runtime, health, settings,
      coverage: { eventLimit: EVENT_LIMIT, eventsDropped: dropped, sessionLimit: SESSION_LIMIT, sessionsOmitted: all.length - sessions.length },
      timeline, sessions, hints: advice(health, timeline, sessions),
      investigation: [
        '按 timeline 数组从旧到新读取。agoSec 为距导出时的秒数，同秒按数组顺序。匿名 session 仅在本文件内关联。null 表示缺失或不适用。历史可能截断，当前设置可能与故障时不同。',
        '按相同 session 找到首个异常与前一条成功记录。区分 chat 主请求、replay 心跳传输及调度事件。HTTP 成功还需核对 tokens、停止原因和调度状态。',
        '在匹配版本的隔离副本中，以合成对话、本机模拟上游和可控时钟重建请求顺序、状态码、缓存计数及间隔。禁用真实会话扫描，勿访问真实账号或索取凭据。',
        '先写失败回归，再做最小修复并运行完整测试。报告证据、推断、复现条件、预期和实际差异、测试结果及缺失信息。未复现时保留不确定性。',
      ],
    };
  }
  return { record, report, reset() { events.length = 0; dropped = 0; } };
}

module.exports = { createDiagnostics, networkReason, safeLogEvent };
