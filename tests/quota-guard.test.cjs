'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { QuotaMonitor, detectExtraQuota, parseUsages } = require('../src/quota');

const DEFAULT_HARD_STOP = 97;

function monitor(payload, cfg = {}) {
  const config = { quotaCutoffPercent: 90, quotaHardStopPercent: DEFAULT_HARD_STOP, ...cfg };
  const m = new QuotaMonitor({ getConfig: () => config, getAuth: () => ({}) });
  const parsed = parseUsages(payload);
  m.observe(parsed, Date.now());
  m.state.extraQuota = detectExtraQuota(payload, parsed.windows);
  if (parsed.fiveHour) m.state.usedPercent = parsed.fiveHour.usedPercent;
  return m.snapshot();
}

const plan = extra => ({
  usages: {
    limit_5h: { used_ratio: 0.2 },
    limit_month_total: { used_ratio: 0.5 },
    limit_month_code: { used_ratio: 0.4 },
    ...(extra || {}),
  },
});

test('default hard-stop line is 97% in config.json and src/index.js', () => {
  const root = path.join(__dirname, '..');
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
  assert.equal(cfg.quotaHardStopPercent, 97);
  const index = fs.readFileSync(path.join(root, 'src', 'index.js'), 'utf8');
  assert.match(index, /quotaHardStopPercent:\s*97,/);
});

test('preview uses the default hard stop only when absent and keeps real readings untouched', () => {
  const vm = require('node:vm');
  const html = fs.readFileSync(path.join(__dirname, '../src/ui.html'), 'utf8');
  const code = html.slice(html.indexOf('const PREVIEW_MODE ='), html.indexOf('function render(raw)'));
  const load = search => vm.runInNewContext(code + '\nwithPreview', { URLSearchParams, location: { search } });
  const preview = load('?preview=1');
  const raw = Object.freeze({ quota: Object.freeze({ available: false }) });
  assert.equal(preview(raw).quota.hardStopPercent, DEFAULT_HARD_STOP);
  const card = preview(raw).sessions[0];
  assert.equal(card.history.length, 10);
  for (const point of card.history) {
    const input = point.cachedTokens + point.uncachedInputTokens;
    assert.ok(input > 0 && point.uncachedInputTokens > 0);
    assert.equal(point.cacheHitRate, point.cachedTokens / input);
    assert.equal(point.totalTokens, input + point.outputTokens);
    assert.equal(point.outputShare, point.outputTokens / point.totalTokens);
  }
  assert.equal(card.lastHitRate, card.history.at(-1).cacheHitRate);
  assert.equal(preview({ quota: { hardStopPercent: null } }).quota.hardStopPercent, DEFAULT_HARD_STOP);
  for (const hardStopPercent of [0, 99]) {
    assert.equal(preview({ quota: { available: true, usedPercent: 3, hardStopPercent } }).quota.hardStopPercent, hardStopPercent);
  }
  const live = { available: true, usedPercent: 45, hardStopPercent: 95 };
  assert.equal(preview({ quota: live }).quota, live);
  assert.equal(load('')(raw), raw);
});

test('5 hour window stops heartbeats at the 97% default', () => {
  assert.equal(monitor({ usages: { limit_5h: { used_ratio: 0.969 } } }).hardStopped, false);
  const s = monitor({ usages: { limit_5h: { used_ratio: 0.97 } } });
  assert.equal(s.hardStopped, true);
  assert.equal(s.hardStopKind, '5h');
  assert.equal(s.hardStopReason, '5 小时额度已达 97%，保温心跳暂停');
});

test('monthly windows stop heartbeats at 97% or when used up', () => {
  const ok = monitor(plan({ limit_month_total: { used_ratio: 0.969 } }));
  assert.equal(ok.hardStopped, false);
  const total = monitor(plan({ limit_month_total: { used_ratio: 0.97 } }));
  assert.equal(total.hardStopped, true);
  assert.equal(total.hardStopKind, 'month_total');
  assert.equal(total.hardStopReason, '月度额度已达 97%，保温心跳暂停');
  const code = monitor(plan({ limit_month_code: { used_ratio: 0.985 } }));
  assert.equal(code.hardStopped, true);
  assert.equal(code.hardStopKind, 'month_code');
  assert.match(code.hardStopReason, /^月度代码额度已达 97%/);
  const full = monitor(plan({ limit_month_total: { limit: 200, used: 200 } }));
  assert.equal(full.hardStopped, true);
  assert.equal(full.hardStopReason, '月度额度已用尽，保温心跳暂停');
});

test('custom hard-stop override still applies to monthly windows', () => {
  const s = monitor(plan({ limit_month_total: { used_ratio: 0.98 } }), { quotaHardStopPercent: 99 });
  assert.equal(s.hardStopped, false);
});

test('boost pack, top-up and overage usage stop heartbeats', () => {
  const idle = monitor(plan({ limit_boost_pack: { used_ratio: 0 } }));
  assert.equal(idle.hardStopped, false);
  const boost = monitor(plan({ limit_boost_pack: { used: 3, limit: 100 } }));
  assert.equal(boost.hardStopped, true);
  assert.equal(boost.hardStopKind, 'extra');
  assert.equal(boost.hardStopReason, '检测到加油包或额外付费额度正在使用，保温心跳暂停');
  const topup = monitor({ ...plan(), top_up: { used_ratio: 0.05 } });
  assert.equal(topup.hardStopKind, 'extra');
  const list = monitor({ ...plan(), limits: [{ window: { id: 'overage' }, detail: { limit: 50, used: 1 } }] });
  assert.equal(list.hardStopKind, 'extra');
  const flag = monitor({ ...plan(), overage_active: true });
  assert.equal(flag.hardStopped, true);
  assert.equal(flag.hardStopKind, 'extra');
  const plain = monitor(plan());
  assert.equal(plain.hardStopped, false);
  assert.equal(plain.hardStopReason, null);
});

test('paid usage takes priority over zero duplicates, monthly windows and the 5h line', () => {
  const payload = plan({
    limit_5h: { used_ratio: 0.97 },
    limit_month_total: { used_ratio: 0.97 },
    limit_month_code: { used_ratio: 1 },
  });
  const idle = { id: 'credit', detail: { used: 0, limit: 100 } };
  const spent = { id: 'credit', detail: { used: 1, limit: 100 } };
  for (const limits of [[idle, spent], [spent, idle]]) {
    const q = monitor({ ...payload, limits });
    assert.equal(q.gated, true);
    assert.equal(q.hardStopKind, 'extra');
  }
  assert.equal(monitor({ ...payload, limits: [idle] }).hardStopKind, 'month_total');
  delete payload.usages.limit_month_total;
  assert.equal(monitor(payload).hardStopKind, 'month_code');
  delete payload.usages.limit_month_code;
  assert.equal(monitor(payload).hardStopKind, '5h');
  for (const percent of [89.99, 90, 96.99, 97]) {
    const q = monitor(plan({ limit_5h: { used_percent: percent } }));
    assert.equal(q.gated, percent >= 90);
    assert.equal(q.hardStopped, percent >= 97);
  }
});
