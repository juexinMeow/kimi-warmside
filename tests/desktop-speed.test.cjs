'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTracker } = require('../desktop-metrics/metrics-core');

function tracker() {
  const tr = createTracker({ now: () => 1023 });
  tr.handleFrame({ type: 'turn.started', turn: { started_at: 0 } });
  return tr;
}

function singlePacket(tr, index, streamMs) {
  tr.handleFrame({ type: 'item.started', item: { item_id: 'call', type: 'tool_call', step_index: index, created_at: 1000 } });
  tr.handleFrame({ type: 'item.delta', item_id: 'call', field: 'input_text', delta: 'a'.repeat(424), event_created_at: 1000 });
  tr.handleFrame({ type: 'item.updated', item_id: 'call', set: { stage: 'executing' }, event_created_at: 1023 });
  tr.handleFrame({ type: 'item.delta', item_id: 'call', field: 'output', delta: 'tool output' });
  return tr.handleFrame({ type: 'turn.updated', step: {
    index, ended_at: 1023, usage: { output: 106 }, debug: { timing: { stream_ms: streamMs } },
  } });
}

function finish(tr, output, streamMs) {
  return tr.handleFrame({ type: 'turn.ended', turn: { ended_at: 3000, usage: { output } },
    debug: { timing: { stream_ms: streamMs } } });
}

test('single buffered packet cannot measure decode time from the 23 ms until tool execution', () => {
  const tr = tracker();
  const step = singlePacket(tr, 0);
  assert.equal(step.details.outputTokens, 106);
  assert.equal(step.speedText, '— tok/s');
  assert.equal(finish(tr, 106).speed, null);
});

test('a single packet with server timing still yields a measured speed', () => {
  const tr = tracker();
  assert.equal(singlePacket(tr, 0, 2000).speedText, '53.0 tok/s');
  assert.equal(finish(tr, 106).speedText, '53.0 tok/s');
});

test('late server timing restores the speed of a single-step turn', () => {
  const tr = tracker();
  singlePacket(tr, 0);
  assert.equal(finish(tr, 106, 2000).speedText, '53.0 tok/s');
});

for (const missing of [0, 1]) {
  test('turn speed needs timing for every step, missing step ' + missing, () => {
    const tr = tracker();
    for (const index of [0, 1]) {
      if (index === missing) {
        assert.equal(singlePacket(tr, index, 0).speedText, '— tok/s');
      } else {
        const s = tr.handleFrame({ type: 'turn.updated', step: {
          index, ended_at: index ? 3000 : 800, usage: { output: 40 }, debug: { timing: { stream_ms: 500 } },
        } });
        assert.equal(s.speedText, '80.0 tok/s');
      }
    }
    assert.equal(finish(tr, 146).speedText, '— tok/s');
  });
}
