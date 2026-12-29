'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_DIST_DIR = 'C:\\Program Files\\Kimi Code\\resources\\desktop-dist';
const START_MARKER = '<!-- kimi-keepwarm-metrics:start -->';
const END_MARKER = '<!-- kimi-keepwarm-metrics:end -->';
const BACKUP_NAME = 'index.html.kimi-keepwarm-backup';
const CORE_FILE = 'kimi-keepwarm-metrics-core.js';
const UI_FILE = 'kimi-keepwarm-metrics-ui.js';
const PATCH_VERSION = require('../package.json').version;

const INLINE_HOOK = '(function(){if(window.__kimiKeepWarmMetrics)return;var q=window.__kimiKeepWarmMetricsFrames=window.__kimiKeepWarmMetricsFrames||[];var ls=[];window.__kimiKeepWarmMetrics={on:function(fn){if(typeof fn!=="function")return function(){};ls.push(fn);return function(){var i=ls.indexOf(fn);if(i>=0)ls.splice(i,1);};}};function emit(f){if(!f||typeof f!=="object")return;q.push(f);if(q.length>1000)q.splice(0,q.length-1000);for(var i=0;i<ls.length;i++){try{ls[i](f);}catch(e){}}}function tap(d){if(typeof d!=="string")return;var f;try{f=JSON.parse(d);}catch(e){return;}emit(f);}function sendTap(d){if(typeof d!=="string")return;try{var m=JSON.parse(d);if(m&&(m.type==="subscribe"||m.type==="unsubscribe")&&typeof m.session_id==="string")emit({type:"kw.session",action:m.type,session_id:m.session_id});}catch(e){}}var O=window.WebSocket;if(!O||typeof Proxy!=="function")return;window.WebSocket=new Proxy(O,{construct:function(T,a){var ws=new T(...a);ws.addEventListener("message",function(ev){tap(ev.data);});try{var os=ws.send;if(typeof os==="function")ws.send=function(){sendTap(arguments[0]);return os.apply(ws,arguments);};}catch(e){}return ws;}});})();';

function formatTtft(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  return (ms / 1000).toFixed(1) + 's';
}

function formatSpeed(tokPerSec) {
  if (typeof tokPerSec !== 'number' || !Number.isFinite(tokPerSec) || tokPerSec < 0) return '— tok/s';
  return tokPerSec.toFixed(1) + ' tok/s';
}

function formatContext(tokens) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) return '—';
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 1e6) return (tokens / 1e3).toFixed(1) + 'K';
  return (tokens / 1e6).toFixed(1) + 'M';
}

function formatCacheRate(rate) {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) return '—';
  return rate.toFixed(2) + '%';
}

function buildBlock(newline, version) {
  return [
    START_MARKER,
    '<!-- kimi-keepwarm-metrics-version: ' + version + ' -->',
    '<script>' + INLINE_HOOK + '</script>',
    '<script defer src="/' + CORE_FILE + '"></script>',
    '<script defer src="/' + UI_FILE + '"></script>',
    END_MARKER,
  ].join(newline);
}

function assertDistReady(distDir) {
  if (typeof distDir !== 'string' || !distDir) {
    throw new Error('dist directory is required');
  }
  let stat;
  try {
    stat = fs.statSync(distDir);
  } catch {
    throw new Error('dist directory not found: ' + distDir);
  }
  if (!stat.isDirectory()) {
    throw new Error('dist path is not a directory: ' + distDir);
  }
  const indexPath = path.join(distDir, 'index.html');
  if (!fs.existsSync(indexPath)) {
    throw new Error('index.html not found in dist directory: ' + indexPath);
  }
  return indexPath;
}

function perform(distDir, action, options = {}) {
  assertDistReady(distDir);
  const { manage } = require('./desktop-patches');
  const result = manage({
    resources: distDir, component: 'metrics', action, metricsVersion: options.version,
    afterCommit: options.afterCommit,
  });
  const html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
  return {
    ...result.components.metrics,
    blockCount: html.split(START_MARKER).length - 1,
    whaleQuotaPresent: html.includes('whale-quota:start') || html.includes('whale-quota.js'),
    backupPath: path.join(distDir, BACKUP_NAME),
    code: result.code,
  };
}

function install(dir, options) { return perform(dir, 'install', options); }
function uninstall(dir) { return perform(dir, 'restore'); }
function status(dir) { return perform(dir, 'status'); }

function runCli(argv) {
  const args = argv.slice(2);
  const command = args.shift();
  if (!['install', 'uninstall', 'status'].includes(command)) {
    console.error('Usage: node src/desktop-metrics.js install|uninstall|status [--dir <path>]');
    process.exitCode = 1;
    return;
  }
  try {
    let dir;
    if (!args.length) {
      const { resolveDir, defaults } = require('./desktop-patches');
      dir = resolveDir(defaults().resources);
    } else if (args.length === 2 && args[0] === '--dir') dir = args[1];
    else if (args.length === 1 && args[0].startsWith('--dir=')) dir = args[0].slice(6);
    if (!dir || dir.startsWith('--')) throw new Error('Expected --dir <desktop-dist>');
    const action = command === 'uninstall' ? 'restore' : command;
    const result = perform(dir, action, {
      afterCommit: () => require('./desktop-recovery').remember('metrics', action === 'install'),
    });
    if (command === 'status') {
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.code;
    } else {
      console.log('Keep Mi Warm metrics ' + (command === 'install' ? 'installed' : 'uninstalled') + ': ' + dir);
      console.log('Restart Kimi Code to apply changes.');
    }
  } catch (err) {
    const code = err && err.code;
    if (code === 'EACCES' || code === 'EPERM') {
      console.error('Error: permission denied. Please run as Administrator (re-run this script with administrator privileges).');
    } else {
      console.error('Error: ' + (err && err.message ? err.message : String(err)));
    }
    process.exitCode = 1;
  }
}

module.exports = {
  DEFAULT_DIST_DIR,
  START_MARKER,
  END_MARKER,
  BACKUP_NAME,
  CORE_FILE,
  UI_FILE,
  PATCH_VERSION,
  INLINE_HOOK,
  buildBlock,
  install,
  uninstall,
  status,
  formatTtft,
  formatSpeed,
  formatContext,
  formatCacheRate,
  runCli,
};

if (require.main === module) runCli(process.argv);
