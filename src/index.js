'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('./server');

const ROOT = path.join(__dirname, '..');

// When launched from the tray, KIMI_LOG_FILE receives console output (rotated at 1 MB).
function installFileLog() {
  const file = process.env.KIMI_LOG_FILE;
  if (!file) return;
  const { safeLogEvent } = require('./diagnostics');
  const limit = 1024 * 1024;
  const append = (level, args) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        if (fs.statSync(file).size > limit) {
          const bak = file + '.1';
          try { fs.unlinkSync(bak); } catch {}
          fs.renameSync(file, bak);
        }
      } catch {}
      const text = safeLogEvent(args);
      if (level === 'INFO' && text !== 'started') return;
      fs.appendFileSync(file, new Date().toISOString() + ' ' + level + ' ' + text + '\n');
    } catch {}
  };
  const origLog = console.log.bind(console);
  const origErr = console.error.bind(console);
  console.log = (...args) => { append('INFO', args); if (process.stdout.isTTY) origLog(...args); };
  console.error = (...args) => { append('ERROR', args); if (process.stderr.isTTY) origErr(...args); };
  process.on('uncaughtException', err => { append('ERROR', [err]); process.exit(1); });
  process.on('unhandledRejection', err => { append('ERROR', [err]); });
}

installFileLog();

const DEFAULTS = {
  port: 18999,
  upstream: 'https://api.kimi.com/coding/v1',
  intervalMinutes: 20,
  minPrefixTokens: 8000,
  cacheDiscountRatio: 200,
  breakEvenFraction: 0.5,
  quotaCutoffPercent: 90,
  quotaHardStopPercent: 97,
  quotaPollSeconds: 60,
  idleCapMinutes: 240,
  activeTaskCapMinutes: 480,
  cacheTtlGuardMinutes: 30,
  consecutiveMissLimit: 2,
  warmSubagentsByDefault: false,
};

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw new Error('无法读取 ' + path.basename(file) + '，请检查权限和 JSON 格式。');
  }
}

function applyKimiHome(config, home) {
  const { kimiConfigPath, sessionsDir } = config;
  if (!home) return;
  if (sessionsDir === false) {
    config.kimiConfigPath ??= path.join(home, 'config.toml');
    return;
  }
  if (kimiConfigPath === false) {
    config.sessionsDir ??= path.join(home, 'sessions');
    return;
  }
  if (kimiConfigPath && sessionsDir) return;

  // A single explicit path may belong to a different profile than KIMI_CODE_HOME.
  // Only infer a sibling for the standard layout. Otherwise disable the missing side.
  if (kimiConfigPath) {
    config.sessionsDir = path.basename(kimiConfigPath).toLowerCase() === 'config.toml'
      ? path.join(path.dirname(kimiConfigPath), 'sessions') : false;
  } else if (sessionsDir) {
    config.kimiConfigPath = path.basename(sessionsDir).toLowerCase() === 'sessions'
      ? path.join(path.dirname(sessionsDir), 'config.toml') : false;
  } else {
    config.kimiConfigPath = path.join(home, 'config.toml');
    config.sessionsDir = path.join(home, 'sessions');
  }
}

function loadConfig(root = ROOT) {
  const cfg = { ...DEFAULTS, ...readJson(path.join(root, 'config.json')), ...readJson(path.join(root, 'config.local.json')) };
  if (process.env.PORT) cfg.port = Number(process.env.PORT);
  if (process.env.KEEPWARM_UPSTREAM) cfg.upstream = process.env.KEEPWARM_UPSTREAM;
  if (process.env.KIMI_CODE_API_KEY && !cfg.quotaApiKey) cfg.quotaApiKey = process.env.KIMI_CODE_API_KEY;
  if (process.env.KIMI_SESSIONS_DIR) cfg.sessionsDir = process.env.KIMI_SESSIONS_DIR;
  cfg.dataDir = process.env.KEEPWARM_DATA_DIR || path.join(root, 'data');
  if (process.env.KIMI_CONFIG_PATH) cfg.kimiConfigPath = process.env.KIMI_CONFIG_PATH;
  applyKimiHome(cfg, process.env.KIMI_CODE_HOME?.trim());
  return cfg;
}

async function main() {
  const cfg = loadConfig();
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
    throw new Error('端口必须是 1 到 65535 之间的整数。');
  }
  const app = createApp(cfg);
  try {
    await app.listen();
  } catch (e) {
    if (e && e.code === 'EADDRINUSE') {
      console.error('端口 ' + cfg.port + ' 已被占用，本次启动已取消。请关闭冲突程序或调整 config.local.json 的 port。');
      process.exit(1);
    }
    throw e;
  }
  let shuttingDown = false;
  const stop = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.shutdown().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);

  if (process.argv.includes('--tray')) {
    // Closing the private pipe stops only the child started by this tray.
    process.stdin.once('end', stop);
    process.stdin.once('error', stop);
    process.stdin.resume();
    process.stdout.write('ready ' + cfg.port + '\n');
  }
  app.engine.start();
  app.quota.start();
  const url = 'http://127.0.0.1:' + cfg.port;
  console.log('月之暖面 Keep Mi Warm 已启动');
  console.log('  控制台：       ' + url + '/');
  console.log('  自定义供应商 base_url：' + url + '/coding/v1');
  console.log('  心跳间隔：     ' + cfg.intervalMinutes + ' 分钟；熔断线：' + cfg.quotaCutoffPercent + '%');
}

if (require.main === module) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { loadConfig };
