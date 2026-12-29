'use strict';

const http = require('node:http');
const https = require('node:https');
const { UsageSniffer } = require('./usage');

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host',
]);

function isChatPath(pathname) {
  return /\/(chat\/completions|messages|responses)\/?$/.test(pathname);
}

// Map the local request path onto the upstream base.
// upstream https://api.kimi.com/coding/v1 + /chat/completions        -> .../coding/v1/chat/completions
// upstream https://api.kimi.com/coding/v1 + /coding/v1/chat/completions -> .../coding/v1/chat/completions
function upstreamUrl(upstream, reqUrl) {
  const base = new URL(upstream);
  const incoming = new URL(reqUrl, 'http://127.0.0.1');
  const basePath = base.pathname.replace(/\/+$/, '');
  let p = incoming.pathname;
  if (basePath && (p === basePath || p.startsWith(basePath + '/'))) p = p.slice(basePath.length);
  const joined = (basePath + p).replace(/\/{2,}/g, '/');
  return new URL(base.origin + joined + incoming.search);
}

function forwardHeaders(reqHeaders) {
  const out = {};
  for (const [k, v] of Object.entries(reqHeaders)) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

function responseHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

function readBody(req, limit = 256 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Sends a request upstream and streams the response to clientRes (if given).
function sendUpstream(target, method, headers, body, clientRes, signal) {
  return new Promise((resolve, reject) => {
    const lib = target.protocol === 'http:' ? http : https;
    const h = { ...headers };
    if (body && body.length !== undefined) h['content-length'] = String(body.length);
    const up = lib.request(target, { method, headers: h, signal }, upRes => {
      const sniffer = new UsageSniffer(upRes.headers['content-encoding']);
      if (clientRes) {
        clientRes.writeHead(upRes.statusCode, responseHeaders(upRes.headers));
        if (typeof clientRes.flushHeaders === 'function') clientRes.flushHeaders();
      }
      upRes.on('data', chunk => {
        sniffer.push(chunk);
        if (clientRes) {
          const ok = clientRes.write(chunk);
          if (!ok) upRes.pause();
        }
      });
      if (clientRes) clientRes.on('drain', () => upRes.resume());
      upRes.on('end', () => {
        if (clientRes) clientRes.end();
        resolve({ status: upRes.statusCode, headers: upRes.headers, usage: sniffer.finish(), model: sniffer.model, failed: sniffer.failed });
      });
      upRes.on('error', err => {
        if (clientRes) clientRes.destroy(err);
        reject(err);
      });
    });
    up.on('error', err => {
      if (clientRes && !clientRes.headersSent) {
        clientRes.writeHead(502, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({ error: { type: 'upstream_error', message: '保温代理无法连接上游：' + err.message } }));
      } else if (clientRes) clientRes.destroy(err);
      reject(err);
    });
    if (clientRes) clientRes.on('close', () => { if (!clientRes.writableEnded) up.destroy(new Error('client disconnected')); });
    if (body && body.length) up.end(body); else up.end();
  });
}

module.exports = { isChatPath, upstreamUrl, forwardHeaders, readBody, sendUpstream };
