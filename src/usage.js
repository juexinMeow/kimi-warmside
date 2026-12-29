'use strict';

// Normalizes token usage from OpenAI-style and Anthropic-style responses.
// Returns { promptTokens, cacheRead, cacheCreation, outputTokens } where
// promptTokens is the full prefix size (cached + uncached input).

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const output = num(u.completion_tokens) ?? num(u.output_tokens) ?? 0;
  if (u.prompt_tokens !== undefined || u.prompt_tokens_details) {
    const prompt = num(u.prompt_tokens) ?? 0;
    const details = u.prompt_tokens_details || {};
    const cacheRead = num(u.cached_tokens) ?? num(details.cached_tokens) ?? 0;
    const cacheCreation = num(details.cache_write_tokens) ?? num(u.cache_creation_input_tokens) ?? 0;
    return { promptTokens: prompt, cacheRead, cacheCreation, outputTokens: output };
  }
  // Responses API style
  if (u.input_tokens_details) {
    const input = num(u.input_tokens) ?? 0;
    return { promptTokens: input, cacheRead: num(u.input_tokens_details.cached_tokens) ?? 0, cacheCreation: 0, outputTokens: output };
  }
  if (u.input_tokens !== undefined || u.cache_read_input_tokens !== undefined) {
    const input = num(u.input_tokens) ?? 0;
    const cacheRead = num(u.cache_read_input_tokens) ?? 0;
    const cacheCreation = num(u.cache_creation_input_tokens) ?? 0;
    // Anthropic input_tokens counts only the uncached part.
    return { promptTokens: input + cacheRead + cacheCreation, cacheRead, cacheCreation, outputTokens: output };
  }
  // Kimi wire / native usage style
  if (u.inputCacheRead !== undefined || u.inputOther !== undefined) {
    const cacheRead = num(u.inputCacheRead) ?? 0;
    const uncached = num(u.inputOther) ?? 0;
    const cacheCreation = num(u.inputCacheCreation) ?? 0;
    return { promptTokens: uncached + cacheRead + cacheCreation, cacheRead, cacheCreation, outputTokens: num(u.output) ?? output };
  }
  return null;
}

// Incrementally extracts the latest usage object from an SSE or JSON byte stream.
class UsageSniffer {
  constructor(contentEncoding) {
    this.encoding = (contentEncoding || '').toLowerCase();
    this.chunks = [];
    this.bytes = 0;
    this.limit = 64 * 1024 * 1024;
  }
  push(chunk) {
    if (this.bytes > this.limit) return;
    this.chunks.push(chunk);
    this.bytes += chunk.length;
  }
  finish() {
    if (!this.chunks.length) return null;
    let buf = Buffer.concat(this.chunks);
    try {
      const zlib = require('node:zlib');
      if (this.encoding === 'gzip' || this.encoding === 'x-gzip') buf = zlib.gunzipSync(buf);
      else if (this.encoding === 'br') buf = zlib.brotliDecompressSync(buf);
      else if (this.encoding === 'deflate') buf = zlib.inflateSync(buf);
      else if (this.encoding === 'zstd' && zlib.zstdDecompressSync) buf = zlib.zstdDecompressSync(buf);
    } catch {
      return null;
    }
    const text = buf.toString('utf8');
    let found = null;
    const inspect = j => {
      const model = j?.model || j?.message?.model || j?.response?.model;
      if (typeof model === 'string' && model) this.model = model;
      if (j?.error || j?.type === 'error' || j?.type === 'response.failed') this.failed = true;
    };
    const trimmed = text.trimStart();
    if (trimmed.startsWith('{')) {
      try {
        const j = JSON.parse(trimmed);
        inspect(j);
        found = j.usage || j.message?.usage || j.response?.usage || null;
      } catch { /* fall through to line scan */ }
    }
    if (!found) {
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const j = JSON.parse(payload);
          inspect(j);
          const u = j.usage || j.message?.usage || j.response?.usage;
          if (u && typeof u === 'object') {
            // Anthropic splits usage across message_start and message_delta.
            found = found ? { ...found, ...u } : u;
          }
        } catch { /* ignore partial */ }
      }
    }
    return normalizeUsage(found);
  }
}

module.exports = { normalizeUsage, UsageSniffer };
