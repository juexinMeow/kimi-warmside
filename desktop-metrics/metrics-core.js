(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.KimiKeepWarmMetricsCore = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Item types whose deltas are model output. Mirrors the item union in the
  // desktop app's WebSocket schema: user_message, assistant_message, reasoning,
  // tool_call, notification, system.
  var GEN_ITEM_TYPES = {
    assistant_message: true,
    reasoning: true,
    text: true,
    tool_call: true,
  };

  var NON_GEN_ITEM_TYPES = {
    tool_result: true,
    tool_use: true,
    user_message: true,
    notification: true,
    system: true,
    file: true,
    image: true,
    video: true,
    audio: true,
    context: true,
  };

  // A live estimate needs at least this much observed generation time, so a
  // buffered first packet cannot divide a large token count by a few dozen ms.
  var LIVE_MIN_GEN_MS = 600;
  // Silence longer than this closes a generation span; the idle gap is not
  // model decode time.
  var SPAN_IDLE_MS = 3000;
  // Streaming flag decays when no delta has arrived for this long.
  var LIVE_IDLE_MS = 4000;

  function formatTtft(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '—';
    return (ms / 1000).toFixed(1) + 's';
  }

  function formatSpeed(tokPerSec) {
    if (typeof tokPerSec !== 'number' || !isFinite(tokPerSec) || tokPerSec < 0) return '— tok/s';
    return tokPerSec.toFixed(1) + ' tok/s';
  }

  function formatContext(tokens) {
    if (typeof tokens !== 'number' || !isFinite(tokens) || tokens < 0) return '—';
    if (tokens < 1000) return String(Math.round(tokens));
    if (tokens < 1e6) return (tokens / 1e3).toFixed(1) + 'K';
    return (tokens / 1e6).toFixed(1) + 'M';
  }

  function formatCacheRate(rate) {
    if (typeof rate !== 'number' || !isFinite(rate) || rate < 0) return '—';
    return rate.toFixed(2) + '%';
  }

  function num(v) {
    return typeof v === 'number' && isFinite(v) ? v : null;
  }

  function toMs(v, fallback) {
    if (typeof v === 'number' && isFinite(v)) return v;
    if (typeof v === 'string') {
      var t = Date.parse(v);
      if (!isNaN(t)) return t;
    }
    return fallback;
  }

  function pick(obj, keys) {
    if (!obj || typeof obj !== 'object') return undefined;
    for (var i = 0; i < keys.length; i += 1) {
      if (obj[keys[i]] !== undefined && obj[keys[i]] !== null) return obj[keys[i]];
    }
    return undefined;
  }

  function estimateTokens(text) {
    if (typeof text !== 'string' || !text) return 0;
    var cjk = 0;
    var other = 0;
    for (var i = 0; i < text.length; i += 1) {
      var code = text.charCodeAt(i);
      if ((code >= 0x3000 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xff00 && code <= 0xffef)) {
        cjk += 1;
      } else {
        other += 1;
      }
    }
    return cjk * 0.6 + other / 3.8;
  }

  function normalizeUsage(usage) {
    if (!usage || typeof usage !== 'object') return null;
    var inputOther = num(pick(usage, ['input_other', 'inputOther']));
    var output = num(pick(usage, ['output', 'output_tokens', 'outputTokens']));
    var cacheRead = num(pick(usage, ['input_cache_read', 'inputCacheRead', 'cache_read_input_tokens', 'cached_tokens']));
    var cacheCreation = num(pick(usage, ['input_cache_creation', 'inputCacheCreation', 'cache_creation_input_tokens']));
    if (inputOther === null && cacheCreation !== null) inputOther = num(pick(usage, ['input_tokens', 'inputTokens']));
    if (usage.source === 'estimated' || usage.source === 'partial' || usage.cacheReported === false ||
        usage.cache_reported === false) cacheRead = null;
    if (inputOther < 0) inputOther = null;
    if (cacheRead < 0) cacheRead = null;
    if (cacheCreation < 0) cacheCreation = null;
    return { inputOther: inputOther, output: output, cacheRead: cacheRead, cacheCreation: cacheCreation };
  }

  function isGenerationItemType(type) {
    if (type === null || type === undefined) return true;
    if (GEN_ITEM_TYPES[type]) return true;
    if (NON_GEN_ITEM_TYPES[type]) return false;
    return true;
  }

  // Generation timing model.
  //
  // Each model-output item owns one or more spans. A span opens on its first
  // generation delta and closes when the item ends, when a tool_call leaves the
  // argument stage, or when the delta stream goes quiet. Spans are merged before
  // they are summed, so overlapping items never double count, and tool execution
  // plus the wait for a tool result fall outside every span.
  function createTracker(options) {
    var opts = options || {};
    var nowFn = typeof opts.now === 'function' ? opts.now : function () { return Date.now(); };

    var state;
    var externalCacheRate = null;
    var lastMeasuredSpeed = null;
    var lastMeasuredTtftMs = null;
    var history = null;
    var receivedLiveFrame = false;

    function resetTurn(turnId, startedAt) {
      state = {
        turnId: turnId || null,
        turnStartedAt: startedAt,
        stepIndex: null,
        stepStartedAt: null,
        stepEndedAt: null,
        stepSettled: false,
        requestTiming: null,
        generationDeltas: 0,
        speedUnavailable: false,
        turnSteps: [],
        items: {},
        firstTokenAt: null,
        lastDeltaAt: null,
        ttftMs: null,
        streamMs: null,
        speed: null,
        speedEstimated: false,
        streaming: false,
        estTokens: 0,
        steadyTokens: 0,
        outputTokens: null,
        usage: null,
        contextTokens: null,
        maxContextTokens: null,
        cacheHitRate: null,
        cacheSource: null,
        provider: null,
        model: null,
        agentStatus: null,
      };
    }

    resetTurn(null, null);

    function itemRecord(itemId, type) {
      if (typeof itemId !== 'string' || !itemId) return null;
      var rec = state.items[itemId];
      if (!rec) {
        rec = state.items[itemId] = { type: null, spans: [], open: null, lastDeltaAt: null, deltas: 0, tokens: 0 };
      }
      if (type && !rec.type) rec.type = type;
      return rec;
    }

    function spanEndFor(rec, at) {
      if (rec.lastDeltaAt === null) return at;
      var cap = rec.lastDeltaAt + SPAN_IDLE_MS;
      return at < cap ? at : cap;
    }

    function closeSpan(rec, at) {
      if (!rec || !rec.open) return;
      var end = spanEndFor(rec, at);
      if (end > rec.open.start) rec.spans.push({ start: rec.open.start, end: end });
      rec.open = null;
    }

    function closeStaleSpans(at) {
      for (var id in state.items) {
        var rec = state.items[id];
        if (rec && rec.open && rec.lastDeltaAt !== null && at - rec.lastDeltaAt > SPAN_IDLE_MS) {
          closeSpan(rec, rec.lastDeltaAt);
        }
      }
    }

    function closeAllSpans(at) {
      for (var id in state.items) closeSpan(state.items[id], at);
    }

    function mergedGenerationMs(at) {
      var spans = [];
      var id;
      for (id in state.items) {
        var rec = state.items[id];
        if (!rec) continue;
        var i;
        for (i = 0; i < rec.spans.length; i += 1) spans.push(rec.spans[i]);
        if (rec.open) {
          var end = spanEndFor(rec, at);
          if (end > rec.open.start) spans.push({ start: rec.open.start, end: end });
        }
      }
      if (!spans.length) return 0;
      spans.sort(function (a, b) { return a.start - b.start; });
      var total = 0;
      var start = spans[0].start;
      var stop = spans[0].end;
      for (var j = 1; j < spans.length; j += 1) {
        if (spans[j].start <= stop) {
          if (spans[j].end > stop) stop = spans[j].end;
        } else {
          total += stop - start;
          start = spans[j].start;
          stop = spans[j].end;
        }
      }
      return total + (stop - start);
    }

    function streamingNow(at) {
      if (!state.streaming) return false;
      for (var id in state.items) {
        var rec = state.items[id];
        if (!rec || !rec.open) continue;
        if (rec.lastDeltaAt === null || at - rec.lastDeltaAt <= LIVE_IDLE_MS) return true;
      }
      return false;
    }

    function countsAsGeneration(type, field) {
      if (field === 'output') return false;
      if (!isGenerationItemType(type)) return false;
      return true;
    }

    function currentSpeed() {
      if (state.speedUnavailable) return null;
      return state.speed !== null ? state.speed : lastMeasuredSpeed;
    }

    function applyUsage(usage) {
      var u = normalizeUsage(usage);
      if (!u) return;
      state.usage = u;
      if (u.output !== null) state.outputTokens = u.output;
      if (u.inputOther === null || u.cacheRead === null || u.cacheCreation === null) return;
      var denom = u.inputOther + u.cacheRead + u.cacheCreation;
      if (denom > 0 && isFinite(denom)) {
        state.cacheHitRate = Number(((u.cacheRead / denom) * 100).toFixed(2));
        state.cacheSource = 'usage';
        if (state.contextTokens === null) state.contextTokens = denom;
      }
    }

    function applyTiming(dbg, useStream) {
      if (!dbg || typeof dbg !== 'object') return;
      if (dbg.provider && !state.provider) state.provider = String(dbg.provider);
      if (dbg.model && !state.model) state.model = String(dbg.model);
      var timing = dbg.timing && typeof dbg.timing === 'object' ? dbg.timing : null;
      if (!timing) return;
      var firstTokenMs = num(timing.first_token_ms);
      if (firstTokenMs !== null) { state.ttftMs = firstTokenMs; lastMeasuredTtftMs = firstTokenMs; }
      if (useStream) {
        var streamMs = num(timing.stream_ms);
        if (streamMs !== null && streamMs > 0) state.streamMs = streamMs;
      }
    }

    // Settle the speed of the step that just ended. usage.output is paired with
    // the server decode window when it exists, otherwise with the merged
    // generation spans of that same step.
    function settleStepSpeed(denom) {
      var tokens = state.outputTokens;
      state.speedUnavailable = denom === null;
      if (tokens !== null && tokens > 0 && denom > 0) {
        state.speed = tokens / (denom / 1000);
        state.speedEstimated = false;
        lastMeasuredSpeed = state.speed;
      }
      state.streaming = false;
    }

    function finalizeStep(at) {
      // One buffered packet only measures the delay until item closure.
      var genMs = state.streamMs !== null ? state.streamMs :
        (state.generationDeltas === 1 ? null : mergedGenerationMs(at));
      settleStepSpeed(genMs);
      if (state.stepSettled) {
        var last = state.turnSteps[state.turnSteps.length - 1];
        if (last.genMs === null && genMs > 0) last.genMs = genMs;
        return;
      }
      state.stepSettled = true;
      var tokens = state.outputTokens !== null ? state.outputTokens : (state.estTokens > 0 ? state.estTokens : null);
      state.turnSteps.push({ genMs: genMs, tokens: tokens });
    }

    function turnGenerationMs() {
      var total = 0;
      for (var i = 0; i < state.turnSteps.length; i += 1) {
        if (state.turnSteps[i].genMs === null) return null;
        total += state.turnSteps[i].genMs;
      }
      return total;
    }

    // Pair the turn's output tokens with the sum of its step decode windows.
    // For a single-step turn that is the step window; for a multi-step turn it
    // is the whole decode budget, so a per-step token count is never divided by
    // the whole turn and a turn total is never divided by one step.
    function settleTurnSpeed() {
      if (state.outputTokens === null) return;
      var genMs = turnGenerationMs();
      state.speedUnavailable = genMs === null;
      if (genMs <= 0) return;
      state.speed = state.outputTokens / (genMs / 1000);
      state.speedEstimated = false;
      lastMeasuredSpeed = state.speed;
    }

    function ensureStep(stepIndex, startedAt, at) {
      if (stepIndex !== undefined && stepIndex !== null) {
        if (state.stepIndex !== null && stepIndex !== state.stepIndex) {
          var startAt = startedAt !== null && startedAt !== undefined ? startedAt : at;
          resetStep(stepIndex, startAt);
          return;
        }
        if (state.stepIndex === null) state.stepIndex = stepIndex;
      }
      if (state.stepStartedAt === null) {
        state.stepStartedAt = startedAt !== null && startedAt !== undefined ? startedAt : (state.turnStartedAt !== null ? state.turnStartedAt : at);
      }
    }

    function resetStep(stepIndex, startedAt) {
      closeAllSpans(startedAt !== null && startedAt !== undefined ? startedAt : nowFn());
      state.requestTiming = null;
      state.stepIndex = stepIndex !== undefined ? stepIndex : null;
      state.stepStartedAt = startedAt;
      state.stepEndedAt = null;
      state.stepSettled = false;
      state.generationDeltas = 0;
      state.speedUnavailable = false;
      state.items = {};
      state.firstTokenAt = null;
      state.lastDeltaAt = null;
      state.ttftMs = null;
      state.streamMs = null;
      state.speed = null;
      state.speedEstimated = false;
      state.streaming = true;
      state.estTokens = 0;
      state.steadyTokens = 0;
      state.outputTokens = null;
      state.usage = null;
    }

    function markFirstToken(at, debugTiming) {
      var ft = debugTiming && typeof debugTiming === 'object' ? num(debugTiming.first_token_ms) : null;
      if (state.firstTokenAt === null) {
        state.firstTokenAt = at;
        if (state.ttftMs === null) {
          if (ft !== null) state.ttftMs = ft;
          else if (state.stepStartedAt !== null && at > state.stepStartedAt) state.ttftMs = at - state.stepStartedAt;
        }
        if (state.ttftMs !== null) lastMeasuredTtftMs = state.ttftMs;
      } else if (ft !== null) {
        state.ttftMs = ft;
        lastMeasuredTtftMs = ft;
      }
      state.streaming = true;
    }

    function handleDelta(frame, at) {
      ensureStep(null, null, at);
      var itemId = typeof frame.item_id === 'string' && frame.item_id ? frame.item_id : null;
      var rec = itemRecord(itemId, null);
      var type = rec ? rec.type : null;
      var field = frame.field;
      var text = typeof frame.delta === 'string' ? frame.delta : '';

      if (!countsAsGeneration(type, field)) {
        // Tool output (field === 'output'), tool_result items and other
        // non-model text never enter token counts or generation time.
        if (rec) closeSpan(rec, at);
        return;
      }

      var added = estimateTokens(text);
      if (text) state.generationDeltas += 1;
      markFirstToken(at, null);
      state.lastDeltaAt = at;
      state.estTokens += added;
      if (rec) {
        if (!rec.open) rec.open = { start: at };
        rec.deltas += 1;
        rec.tokens += added;
        rec.lastDeltaAt = at;
        // The first delta of an item is dropped from the live numerator: it
        // often carries a buffered burst generated during TTFT, and pairing it
        // with the post-arrival window inflates the rate.
        if (rec.deltas > 1) state.steadyTokens += added;
      } else {
        state.steadyTokens += added;
      }
    }

    // A snapshot has no delta timeline. Use only the last model request's
    // own timing and output, never the turn duration or the tool result.
    function requestTiming(debug, usage) {
      if (!debug || !debug.timing) return null;
      var first = num(debug.timing.first_token_ms);
      var ms = num(debug.timing.stream_ms);
      var tokens = num((debug.usage || usage || {}).output);
      var speed = ms >= 50 && tokens > 0 ? tokens * 1000 / ms : null;
      if (first !== null && first < 0) first = null;
      if (speed !== null && !isFinite(speed)) speed = null;
      return first === null && speed === null ? null : { ttftMs: first, speed: speed };
    }

    function lastRequest(turn) {
      if (!turn || turn.status === 'running') return null;
      var steps = Array.isArray(turn.steps) ? turn.steps : [];
      var step = steps[steps.length - 1];
      var items = Array.isArray(turn.items) ? turn.items : [];
      for (var i = items.length - 1; i >= 0; i -= 1) {
        var item = items[i];
        if (!item || GEN_ITEM_TYPES[item.type] !== true) continue;
        if (step && item.step_index !== step.index) break;
        if (item.debug && item.debug.timing) return requestTiming(item.debug);
        if (!step) break;
      }
      return step ? requestTiming(step.debug, step.usage) : null;
    }

    function handleFrame(frame) {
      if (!frame || typeof frame !== 'object') return snapshot();
      try {
        var type = frame.type;
        if (frame.agent_id && frame.agent_id !== 'main') return snapshot();
        if (type === 'turns') {
          if (!receivedLiveFrame && Array.isArray(frame.turns) && frame.before_ordinal == null) {
            var latest = frame.turns[frame.turns.length - 1];
            var ended = latest && latest.kind !== 'system' && (latest.status === 'ended' ||
              latest.status === 'completed' || toMs(latest.ended_at, null) !== null);
            history = ended ? lastRequest(latest) : null;
            state.cacheHitRate = null;
            state.usage = null;
            if (ended) {
              var steps = latest.steps;
              var step = Array.isArray(steps) && steps[steps.length - 1];
              applyUsage(latest.usage || (step && step.usage));
            }
          }
          return snapshot();
        }
        var frameTurnId = frame.turn_id || (frame.turn && frame.turn.turn_id);
        if (type !== 'turn.started' && state.turnId && frameTurnId && state.turnId !== frameTurnId &&
            typeof type === 'string' && /^(turn|item)\./.test(type)) return snapshot();
        if (typeof type === 'string' && /^(turn|item)\./.test(type)) {
          receivedLiveFrame = true;
          history = null;
        }
        var at = toMs(frame.event_created_at, nowFn());
        var turn = frame.turn && typeof frame.turn === 'object' ? frame.turn : null;

        closeStaleSpans(at);

        if (type === 'turn.started') {
          resetTurn(frame.turn_id || (turn && turn.turn_id) || null, turn ? toMs(turn.started_at, at) : at);
          if (frame.model && !state.model) state.model = String(frame.model);
        } else if (type === 'turn.ended') {
          var endAt = turn ? toMs(turn.ended_at, nowFn()) : nowFn();
          closeAllSpans(endAt);
          applyTiming(frame.debug, true);
          // Settle the last step against its own usage before turn-level usage
          // replaces the output count.
          finalizeStep(endAt);
          applyUsage((turn && turn.usage) || frame.usage);
          settleTurnSpeed();
          var completed = lastRequest(turn);
          if (completed) state.requestTiming = completed;
          if (state.stepStartedAt !== null && state.ttftMs === null && state.firstTokenAt !== null && state.firstTokenAt > state.stepStartedAt) {
            state.ttftMs = state.firstTokenAt - state.stepStartedAt;
          }
          state.stepEndedAt = endAt;
          state.streaming = false;
        } else if (type === 'turn.updated') {
          var step = frame.step;
          if (step && typeof step === 'object') {
            ensureStep(step.index, toMs(step.started_at, null), at);
            if (step.usage) applyUsage(step.usage);
            else if (step.debug && step.debug.usage) applyUsage(step.debug.usage);
            if (step.ended_at !== undefined && step.ended_at !== null) {
              var stepEnd = toMs(step.ended_at, nowFn());
              closeAllSpans(stepEnd);
              state.stepEndedAt = stepEnd;
              applyTiming(step.debug, true);
              finalizeStep(stepEnd);
            }
          }
        } else if (type === 'item.started') {
          var item = frame.item && typeof frame.item === 'object' ? frame.item : {};
          ensureStep(item.step_index, null, at);
          var created = toMs(item.created_at, at);
          if (state.stepStartedAt === null) state.stepStartedAt = created;
          var itemType = typeof item.type === 'string' ? item.type : null;
          itemRecord(item.item_id || item.id || null, itemType);
          if (isGenerationItemType(itemType)) markFirstToken(created, item.debug && item.debug.timing);
          applyTiming(item.debug, false);
          if (item.usage) applyUsage(item.usage);
        } else if (type === 'item.delta') {
          handleDelta(frame, at);
        } else if (type === 'item.updated') {
          var set = frame.set && typeof frame.set === 'object' ? frame.set : null;
          if (set) {
            var updatedId = typeof frame.item_id === 'string' ? frame.item_id : null;
            if (typeof set.type === 'string') itemRecord(updatedId, set.type);
            var updatedRec = updatedId && state.items[updatedId] ? state.items[updatedId] : null;
            if (updatedRec && (set.stage === 'executing' || set.stage === 'awaiting_approval' || set.status === 'ended' || typeof set.output === 'string')) {
              closeSpan(updatedRec, at);
            }
            applyTiming(set.debug, false);
            if (set.usage) applyUsage(set.usage);
          }
        } else if (type === 'item.ended') {
          var endedItem = frame.item && typeof frame.item === 'object' ? frame.item : null;
          var endedId = (endedItem && (endedItem.item_id || endedItem.id)) || (typeof frame.item_id === 'string' ? frame.item_id : null);
          var endedRec = itemRecord(endedId, endedItem && typeof endedItem.type === 'string' ? endedItem.type : null);
          if (endedItem) {
            if (GEN_ITEM_TYPES[endedItem.type] === true &&
                (state.stepIndex === null || endedItem.step_index === state.stepIndex)) {
              var timing = requestTiming(endedItem.debug);
              if (timing) state.requestTiming = timing;
            }
            if (state.stepIndex === null || endedItem.step_index == null || endedItem.step_index === state.stepIndex) {
              applyTiming(endedItem.debug, false);
            }
            if (endedItem.usage) applyUsage(endedItem.usage);
          }
          closeSpan(endedRec, endedItem ? toMs(endedItem.ended_at, at) : at);
        } else if (type === 'item.removed') {
          var removedId = typeof frame.item_id === 'string' ? frame.item_id : null;
          if (removedId && state.items[removedId]) {
            closeSpan(state.items[removedId], at);
            delete state.items[removedId];
          }
        } else if (type === 'context') {
          var ctx = num(pick(frame, ['context_tokens', 'contextTokens']));
          var maxCtx = num(pick(frame, ['max_context_tokens', 'contextLimit', 'maxContextTokens', 'context_limit']));
          if (ctx !== null) state.contextTokens = ctx;
          if (maxCtx !== null && maxCtx > 0) state.maxContextTokens = maxCtx;
        } else if (type === 'agent') {
          if (frame.model) state.model = String(frame.model);
          if (frame.provider) state.provider = String(frame.provider);
          if (frame.status) state.agentStatus = String(frame.status);
        }
      } catch (e) {}
      return snapshot();
    }

    function setExternalCacheRate(rate) {
      var r = num(rate);
      externalCacheRate = r !== null && r >= 0 && r <= 100 ? r : null;
      return snapshot();
    }

    function snapshot() {
      var nowAt = nowFn();
      var recorded = history || state.requestTiming;
      var liveSpeed = currentSpeed(nowAt);
      if (recorded && recorded.speed !== null && state.speed === null) liveSpeed = recorded.speed;
      var hasSpeed = liveSpeed !== null && isFinite(liveSpeed) && liveSpeed >= 0;
      var effectiveTtftMs = state.ttftMs !== null ? state.ttftMs : lastMeasuredTtftMs;
      if (recorded && recorded.ttftMs !== null && state.ttftMs === null) effectiveTtftMs = recorded.ttftMs;
      var ttftText = formatTtft(effectiveTtftMs);
      var speedText = hasSpeed ? formatSpeed(liveSpeed) : '— tok/s';
      var contextText = state.contextTokens !== null ? formatContext(state.contextTokens) : '—';
      var cacheRate = state.cacheHitRate !== null ? state.cacheHitRate : externalCacheRate;
      var cacheSource = state.cacheHitRate !== null ? 'usage' : (externalCacheRate !== null ? 'keepwarm' : null);
      var cacheText = formatCacheRate(cacheRate);
      var ctxPercent = state.contextTokens !== null && state.maxContextTokens ? Number(((state.contextTokens / state.maxContextTokens) * 100).toFixed(1)) : null;
      var streaming = streamingNow(nowAt);
      return {
        historicalTiming: !!history,
        ttftMs: effectiveTtftMs,
        ttftText: ttftText,
        speed: hasSpeed ? liveSpeed : null,
        speedText: speedText,
        speedEstimated: state.speedEstimated,
        streaming: streaming,
        contextTokens: state.contextTokens,
        maxContextTokens: state.maxContextTokens,
        contextPercent: ctxPercent,
        contextText: contextText,
        cacheHitRate: cacheRate !== undefined ? cacheRate : null,
        cacheHitSource: cacheSource,
        cacheText: cacheText,
        model: state.model,
        provider: state.provider,
        details: {
          inputTokens: state.usage ? state.usage.inputOther : null,
          outputTokens: state.outputTokens,
          cacheRead: state.usage ? state.usage.cacheRead : null,
          cacheCreation: state.usage ? state.usage.cacheCreation : null,
          contextTokens: state.contextTokens,
          maxContextTokens: state.maxContextTokens,
          contextPercent: ctxPercent,
          provider: state.provider,
          model: state.model,
          turnId: state.turnId,
          streaming: streaming,
        },
        text: 'TTFT ' + ttftText + ' · ' + speedText + ' · 上下文 ' + contextText + ' · ' +
          (cacheSource === 'keepwarm' ? '全局命中 ' : '缓存命中 ') + cacheText,
      };
    }

    return {
      handleFrame: handleFrame,
      snapshot: snapshot,
      setExternalCacheRate: setExternalCacheRate,
    };
  }

  function createSessionStore(options) {
    var opts = options || {};
    var entries = Object.create(null);

    function get(sessionId) {
      if (typeof sessionId !== 'string' || !sessionId) return null;
      if (!entries[sessionId]) {
        entries[sessionId] = { sessionId: sessionId, tracker: createTracker(opts), dataFrames: 0 };
      }
      return entries[sessionId];
    }

    function handleFrame(frame) {
      if (!frame || typeof frame !== 'object') return null;
      var entry = get(frame.session_id);
      if (!entry) return null;
      if (frame.type !== 'kw.session') entry.dataFrames += 1;
      entry.tracker.handleFrame(frame);
      return entry;
    }

    function hasData(sessionId) {
      return typeof sessionId === 'string' && !!entries[sessionId] && entries[sessionId].dataFrames > 0;
    }

    return { get: get, handleFrame: handleFrame, hasData: hasData };
  }

  return {
    createTracker: createTracker,
    createSessionStore: createSessionStore,
    formatTtft: formatTtft,
    formatSpeed: formatSpeed,
    formatContext: formatContext,
    formatCacheRate: formatCacheRate,
  };
}));
