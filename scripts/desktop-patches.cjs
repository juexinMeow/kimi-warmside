'use strict';

const { spawnSync } = require('node:child_process');
const { manage, defaults } = require('../src/desktop-patches');
const { remember, assertClosed, targetOf, canElevate } = require('../src/desktop-recovery');

function parse(args) {
  const options = { ...defaults(), component: 'all' };
  const aliases = new Map([
    ['install', 'install'], ['--install', 'install'], ['--restore', 'restore'], ['restore', 'restore'],
    ['--uninstall', 'restore'], ['uninstall', 'restore'], ['--status', 'status'], ['status', 'status'], ['--check', 'status'],
  ]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i].toLowerCase();
    if (aliases.has(arg)) {
      if (options.action && options.action !== aliases.get(arg)) throw new Error('Conflicting commands');
      options.action = aliases.get(arg);
    } else if (['--dir', '--resources', '--whale-dir', '--component'].includes(arg)) {
      const value = args[++i];
      if (!value?.trim() || value.startsWith('--')) throw new Error('Missing value for ' + arg);
      if (arg === '--component') options.component = value.toLowerCase();
      else if (arg === '--whale-dir') options.whaleDir = value;
      else options.resources = value;
    } else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--interactive') options.interactive = true;
    else if (arg === '--elevated-child') options.elevatedChild = args[++i] || '';
    else if (arg !== '--no-pause') throw new Error('Unknown option: ' + arg);
  }
  options.action ||= 'install';
  return options;
}

function elevate(opts) {
  // Only elevate the verified default renderer, never a path supplied by the environment.
  const target = targetOf(opts);
  if (!canElevate(target)) throw new Error('请核对安装目录后，以管理员身份运行桌面补丁安装器。');
  const args = [__filename, opts.action, '--component', opts.component, '--no-pause', '--elevated-child', target];
  if (args.some(s => /["\r\n]/.test(s))) throw new Error('Invalid argument');
  const command = [
    '$ErrorActionPreference="Stop"',
    '$p=Start-Process -FilePath $env:KIMI_PATCH_NODE -ArgumentList $env:KIMI_PATCH_ARGS -Verb RunAs -Wait -PassThru',
    'exit $p.ExitCode',
  ].join('; ');
  const child = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], {
    stdio: 'inherit',
    env: { ...process.env, KIMI_PATCH_NODE: process.execPath, KIMI_PATCH_ARGS: args.map(a => '"' + a + '"').join(' ') },
  });
  return child.status ?? 1;
}

function run(args) {
  const opts = parse(args);
  if (opts.elevatedChild !== undefined) {
    if (!canElevate(opts.elevatedChild)) throw new Error('Desktop target changed. Check again.');
    Object.assign(opts, defaults({}));
  }
  const interactiveWrite = process.platform === 'win32' && opts.interactive && opts.action !== 'status' && !opts.dryRun;
  if (interactiveWrite || opts.elevatedChild) assertClosed();
  let result;
  try {
    result = manage({
      ...opts,
      afterCommit() {
        if (!opts.elevatedChild) remember(opts.component, opts.action === 'install');
      },
    });
  } catch (e) {
    if (!interactiveWrite || opts.elevatedChild || !['EPERM', 'EACCES'].includes(e.code)) throw e;
    const code = elevate(opts);
    if (code !== 0) return code;
  }
  if (!result) remember(opts.component, opts.action === 'install');
  if (result) console.log(JSON.stringify(result, null, 2));
  return result?.code ?? 0;
}

if (require.main === module) {
  try { process.exitCode = run(process.argv.slice(2)); }
  catch (e) { console.error('[Kimi Desktop] ' + e.message); process.exitCode = 1; }
}

module.exports = { parse, run };
