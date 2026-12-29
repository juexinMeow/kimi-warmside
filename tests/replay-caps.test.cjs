'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildReplayBody } = require('../src/json-edit');

test('replay modifies existing output limits without introducing another field', () => {
  const prefix = '{ "input": [{"role":"user","content":"原文"}], "tools": [{"max_tokens":25}], ';
  for (const cap of ['max_output_tokens', 'max_completion_tokens', 'max_tokens']) {
    const route = cap === 'max_output_tokens' ? '/responses' : '/chat/completions';
    const raw = prefix + '"' + cap + '": 8192, "stream": true }';
    assert.equal(buildReplayBody(raw, route), prefix + '"' + cap + '": 1, "stream": false }');
  }
  const both = '{"max_tokens":8,"max_completion_tokens":9}';
  assert.equal(buildReplayBody(both, '/chat/completions'), '{"max_tokens":1,"max_completion_tokens":1}');
});

test('replay adds one endpoint-specific limit only if every output limit is absent', () => {
  const raw = '{"model":"k3","meta":{"max_tokens":22}}';
  for (const route of ['/responses', '/coding/v1/responses/?a=1', '/v1/responses?x=y']) {
    assert.equal(buildReplayBody(raw, route), '{"model":"k3","meta":{"max_tokens":22},"max_output_tokens":1}');
  }
  for (const route of ['/messages', '/chat/completions?x=/responses', undefined]) {
    assert.equal(buildReplayBody(raw, route), '{"model":"k3","meta":{"max_tokens":22},"max_tokens":1}');
  }
});

test('duplicate keys, invalid encodings and incompatible caps fail closed', () => {
  for (const raw of [
    '{"max_tokens":90,"max_tokens":400,"stream":true,"stream":true}',
    '{"max_tokens":9,"max_\\u0074okens":8}',
    '{"tools":[{"x":1,"x":2}]}',
    '{"stream_options":{},"stream_options":{}}',
    '{"max_output_tokens":5}',
    '{"stream":false,}', '{"ok":0}garbage', '[]',
    Buffer.concat([Buffer.from('{"x":"'), Buffer.from([0xff]), Buffer.from('"}')]),
  ]) assert.throws(() => buildReplayBody(raw, '/messages'));
});

test('escaped keys and string literals keep the original formatting and nested semantics', () => {
  const raw = ' { "max_\\u0074okens" : 77, "stream":true, "stream_options":{}, "tools":[{"stream":true},{"stream":"\\\"{}"}] } \n';
  assert.equal(buildReplayBody(Buffer.from(raw), '/chat/completions'),
    raw.replace('77', '1').replace('true', 'false').replace('"stream_options":{},', ''));
  assert.equal(buildReplayBody('{ "a":0  }'), '{ "a":0  ,"max_tokens":1}');
  for (const raw of ['{"stream_options":{}}', '{"x":1,"stream_options":{"include_usage":true} }']) {
    const result = JSON.parse(buildReplayBody(raw));
    assert.equal(result.max_tokens, 1);
    assert.equal('stream_options' in result, false);
  }
});

test('Responses cached tokens are already included in input, unlike Anthropic cache reads', () => {
  const { normalizeUsage } = require('../src/usage');
  const expected = { promptTokens: 50000, cacheRead: 49999, cacheCreation: 0, outputTokens: 1 };
  assert.deepEqual(normalizeUsage({ input_tokens: 50000, input_tokens_details: { cached_tokens: 49999 }, output_tokens: 1 }), expected);
  assert.deepEqual(normalizeUsage({ input_tokens: 1, cache_read_input_tokens: 49999, output_tokens: 1 }), expected);
});
