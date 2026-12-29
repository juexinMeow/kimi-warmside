'use strict';

const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const windows = { skip: process.platform !== 'win32', timeout: 45000 };

function runTray(t, setup, scenario) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), '补丁 & tray '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'scripts'));
  const tray = fs.readFileSync(path.join(__dirname, '../scripts/tray.ps1'), 'utf8');
  const controls = tray.slice(tray.indexOf('# Desktop patch controls'), tray.indexOf('# End desktop patch controls'));
  const worker = tray.slice(tray.indexOf('  public class PatchWorker'), tray.indexOf('  public class HoverCardForm'));
  const env = { ...process.env, TEST_NODE: process.execPath, HOME: root, USERPROFILE: root, TEMP: root, TMP: root };
  setup(root, env);
  // Exercise the entire permission retry path without requesting Windows elevation.
  const simulatedWorker = worker.replace('if (elevate) info.Verb = "runas";', [
    'if (elevate) {',
    '  System.IO.File.AppendAllText(System.IO.Path.Combine(root, "elevation"), args + "\\n");',
    '  if (!System.IO.File.Exists(System.IO.Path.Combine(root, "simulate"))) {',
    '    result.Code = 1223;',
    '    return result;',
    '  }',
    '  info.UseShellExecute = false;',
    '  info.RedirectStandardOutput = true;',
    '}',
  ].join('\n'));
  if (simulatedWorker === worker) throw new Error('Missing UAC simulation');
  const driver = String.raw`
$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
namespace KimiKeepWarm {
${simulatedWorker}
}
'@
function Find-Node { $env:TEST_NODE }
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$notify = [pscustomobject]@{ Count=0 }
$notify | Add-Member ScriptMethod ShowBalloonTip { $this.Count++ }
${controls}
function Show-PatchMessage($text) { $script:lastMessage = $text }
function Finish-Task {
  $deadline = [datetime]::UtcNow.AddSeconds(8)
  while ($script:PatchJob) {
    if ([datetime]::UtcNow -gt $deadline) { throw 'timeout' }
    Update-PatchTask
    Start-Sleep -Milliseconds 20
  }
}
${scenario}
$menu.Dispose()
`;
  fs.writeFileSync(path.join(root, 'test.ps1'), '\uFEFF' + driver);
  execFileSync('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', 'test.ps1'], {
    cwd: root, windowsHide: true, timeout: 40000,
    env,
  });
}

test('tray checks silently, restores only requested components and verifies after repair', windows, t => {
  runTray(t, root => {
    fs.writeFileSync(path.join(root, 'scripts/desktop-recovery.cjs'), `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      fs.appendFileSync('calls', args.join(' ') + '\\n');
      if (args[0] === 'check') process.stdout.write(fs.readFileSync('status'));
      else process.exitCode = Number(fs.readFileSync('code'));
    `);
  }, String.raw`
function Save-Status {
  [IO.File]::WriteAllText((Join-Path $Root 'status'), ($status | ConvertTo-Json))
}
$status = @{
  target=('a' * 64); canElevate=$false
  whale=@{state='absent';wanted=$true;repairable=$true}
  metrics=@{state='absent';wanted=$false;repairable=$true}
}
Save-Status
Update-PatchTask
Finish-Task
if (!$patchQuick.Enabled -or $patchQuick.Tag -ne 'whale' -or !$patchItems.both.Enabled -or $notify.Count -ne 1) { throw 'first check' }
Update-PatchTask
if ($script:PatchJob) { throw 'polling interval' }
$script:PatchAlertAfter = [datetime]::MinValue
Start-PatchTask check
Finish-Task
if ($notify.Count -ne 1) { throw 'repeated alert' }
$script:PatchAlertAfter = [datetime]::UtcNow.AddMinutes(30)
$status.metrics.wanted = $true
Save-Status
Start-PatchTask check
Finish-Task
if ($notify.Count -ne 1 -or $patchQuick.Tag -ne 'both') { throw 'throttle' }
$status.metrics.wanted = $false
Save-Status
$patchCheck.PerformClick()
Finish-Task
if ($lastMessage -notmatch '底部指标栏') { throw 'manual check' }
'2' | Set-Content code -Encoding ASCII
$patchQuick.PerformClick()
Finish-Task
if ($lastMessage -notmatch '退出 Kimi Code' -or (Get-Content calls -Tail 1) -ne ('repair whale --target ' + $status.target + ' --wanted')) { throw 'client running' }
'3' | Set-Content code -Encoding ASCII
$patchItems.metrics.PerformClick()
Finish-Task
if ($lastMessage -notmatch '写入权限' -or (Get-Content calls -Tail 1) -ne ('repair metrics --target ' + $status.target)) { throw 'permissions' }
$status.canElevate = $true
Save-Status
Start-PatchTask check
Finish-Task
$patchQuick.PerformClick()
Finish-Task
Update-PatchTask
$requests = @(Get-Content elevation)
if ($lastMessage -notmatch '取消' -or $requests.Count -ne 1 -or $requests[0] -notmatch 'repair whale --target [a-f0-9]{64} --elevated --wanted$' -or $script:PatchJob) { throw 'cancelled' }
$patchItems.metrics.PerformClick()
Finish-Task
if ((Get-Content elevation -Tail 1) -notmatch 'repair metrics --target [a-f0-9]{64} --elevated$') { throw 'manual intent' }
$status.canElevate = $false
$status.customData = $true
Save-Status
Start-PatchTask check
Finish-Task
$patchQuick.PerformClick()
Finish-Task
if ($lastMessage -notmatch '自定义数据目录' -or @(Get-Content elevation).Count -ne 2) { throw 'custom data' }
'0' | Set-Content code -Encoding ASCII
$patchQuick.PerformClick()
Finish-Task
if ($lastMessage -notmatch '复查未通过') { throw 'false success' }
$status.whale = @{state='current';wanted=$true;repairable=$false}
$status.metrics = @{state='conflict';wanted=$true;repairable=$false}
Save-Status
$patchQuick.PerformClick()
Finish-Task
if ((Get-Content calls -Tail 1) -ne ('check --confirmed whale --target ' + $status.target + ' --wanted')) { throw 'confirmation' }
if ($lastMessage -notmatch '已恢复' -or $patchQuick.Enabled -or $patchItems.metrics.Enabled -or $patchItems.both.Enabled) { throw 'post-check' }
$script:PatchAlertAfter = [datetime]::MinValue
$status.whale = @{state='conflict';wanted=$true;repairable=$false}
Save-Status
Start-PatchTask check
Finish-Task
if ($notify.Count -ne 2 -or $patchQuick.Enabled) { throw 'conflict alert' }
$lastMessage = ''
'{}' | Set-Content status -Encoding ASCII
Start-PatchTask check
Finish-Task
if ($patchQuick.Enabled -or !$patchCheck.Enabled -or $lastMessage) { throw 'invalid response' }
`);
});

test('tray uses the real recovery command across upgrades, uninstall and failed repairs', windows, t => {
  runTray(t, (root, env) => {
    const project = path.resolve(__dirname, '..');
    for (const file of ['scripts/desktop-recovery.cjs', 'scripts/desktop-patches.cjs', 'src/desktop-recovery.js',
      'src/desktop-patches.js', 'src/desktop-metrics.js', 'desktop-metrics/metrics-core.js',
      'desktop-metrics/metrics-ui.js', 'package.json']) {
      const dst = path.join(root, file);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(project, file), dst);
    }
    delete env.KEEPWARM_DATA_DIR;
    env.KIMI_CODE_RESOURCES = path.join(root, 'Kimi Code', 'resources');
    env.WHALE_QUOTA_DIR = path.join(root, 'whale-quota');
    const renderer = path.join(env.KIMI_CODE_RESOURCES, 'desktop-dist');
    const dist = path.join(env.WHALE_QUOTA_DIR, 'dist');
    fs.mkdirSync(renderer, { recursive: true });
    fs.writeFileSync(path.join(renderer, '../../Kimi Code.exe'), '');
    fs.mkdirSync(path.join(root, 'runtime'));
    fs.mkdirSync(dist, { recursive: true });
    const file = 'whale-kimi-desktop.js';
    const data = Buffer.from('// whale-kimi-desktop v1.2.27\nvoid 0;\n');
    fs.writeFileSync(path.join(dist, file), data);
    fs.writeFileSync(path.join(dist, 'whale-kimi-desktop.json'), JSON.stringify({
      file, target: 'kimi-desktop', version: '1.2.27', bytes: data.length,
      sha256: createHash('sha256').update(data).digest('hex'), assets: [],
    }));
    fs.writeFileSync(path.join(root, 'page'), '<html><head><title>Kimi Code</title><script type="module" src="/boot.js"></script></head></html>');
    // Keep production argument handling, file operations and exit codes. Only simulate the process list.
    fs.writeFileSync(path.join(root, 'process-list.cjs'), `
      const cp = require('node:child_process');
      const path = require('node:path');
      const fs = require('node:fs');
      // Redirect the default Program Files fixture before loading the real target checks.
      const join = path.join;
      path.join = (...parts) => parts[0] === 'C:\\\\Program Files' ? join(__dirname, ...parts.slice(1)) : join(...parts);
      const mkdir = fs.mkdirSync;
      fs.mkdirSync = (dir, ...args) => {
        if (path.basename(dir) === '.kimi-desktop-patch.lock' && process.env.TEST_DENIED && !process.argv.includes('--elevated')) {
          throw Object.assign(new Error('Denied'), { code: 'EACCES' });
        }
        return mkdir(dir, ...args);
      };
      cp.spawnSync = (file) => {
        if (require('node:path').basename(file) !== 'tasklist.exe') throw new Error('Unexpected process');
        if (process.argv.includes('--elevated') && process.env.TEST_UNINSTALL) {
          const manager = require('./src/desktop-patches');
          manager.manage({ action: 'restore', component: 'whale',
            afterCommit: () => require('./src/desktop-recovery').remember('whale', false) });
        }
        return { status: 0, stdout: process.env.TEST_KIMI_RUNNING ? 'Kimi Code.exe 123' : '' };
      };
    `);
    env.NODE_OPTIONS = '--require="' + path.join(root, 'process-list.cjs').replaceAll('\\', '/') + '"';
  }, String.raw`
$renderer = Join-Path $env:KIMI_CODE_RESOURCES 'desktop-dist'
function Replace-Renderer {
  [IO.Directory]::Delete($renderer, $true)
  [void][IO.Directory]::CreateDirectory($renderer)
  [IO.File]::Copy((Join-Path $Root 'page'), (Join-Path $renderer 'index.html'))
}
function Check-Patches {
  Start-PatchTask check
  Finish-Task
}
Replace-Renderer
Update-PatchTask
Finish-Task
if ($notify.Count -or $patchQuick.Enabled -or !$patchItems.both.Enabled) { throw 'fresh install' }
$patchItems.both.PerformClick()
Finish-Task
if ($lastMessage -notmatch '已恢复' -or $patchQuick.Enabled) { throw 'initial install' }
Replace-Renderer
Check-Patches
if ($notify.Count -ne 1 -or $patchQuick.Tag -ne 'both' -or !$patchQuick.Enabled) { throw 'upgrade' }
$env:TEST_KIMI_RUNNING = '1'
$patchQuick.PerformClick()
Finish-Task
if ($lastMessage -notmatch '退出 Kimi Code' -or (Test-Path (Join-Path $renderer 'whale-quota.js'))) { throw 'running' }
Remove-Item Env:TEST_KIMI_RUNNING
$patchQuick.PerformClick()
Finish-Task
if ($lastMessage -notmatch '已恢复' -or $patchQuick.Enabled) { throw 'upgrade repair' }
& $env:TEST_NODE scripts/desktop-patches.cjs --restore --component whale | Out-Null
if ($LASTEXITCODE) { throw 'uninstall' }
Replace-Renderer
Check-Patches
if ($patchQuick.Tag -ne 'metrics' -or !$patchQuick.Enabled -or !$patchItems.whale.Enabled) { throw 'selection' }
[IO.File]::AppendAllText((Join-Path $renderer 'index.html'), '<!-- kimi-keepwarm-metrics:start -->')
$patchQuick.PerformClick()
Finish-Task
if ($lastMessage -notmatch '恢复失败' -or $patchQuick.Enabled -or $script:PatchStatus.metrics.state -ne 'conflict') { throw 'failed repair' }
Replace-Renderer
Check-Patches
$patchQuick.PerformClick()
Finish-Task
if ($lastMessage -notmatch '已恢复' -or $patchQuick.Enabled -or $script:PatchStatus.whale.wanted) { throw 'metrics repair' }
if ((Test-Path (Join-Path $renderer 'whale-quota.js')) -or !(Test-Path (Join-Path $renderer 'kimi-keepwarm-metrics-ui.js'))) { throw 'unexpected files' }
if (Test-Path (Join-Path $Root 'elevation')) { throw 'unexpected elevation' }
'1' | Set-Content simulate -Encoding ASCII
$env:TEST_DENIED = '1'
$patchItems.whale.PerformClick()
Finish-Task
if ($lastMessage -notmatch '已恢复' -or !$script:PatchStatus.whale.wanted) { throw 'manual elevation' }
Replace-Renderer
Check-Patches
if (!$script:PatchStatus.canElevate -or $patchQuick.Tag -ne 'both') { throw 'default target' }
$env:TEST_UNINSTALL = '1'
$patchQuick.PerformClick()
Finish-Task
if ($lastMessage -notmatch '恢复失败' -or $script:PatchStatus.whale.wanted -or $patchQuick.Tag -ne 'metrics') { throw 'stale elevated repair' }
if ((Test-Path (Join-Path $renderer 'whale-quota.js')) -or (Test-Path (Join-Path $renderer 'kimi-keepwarm-metrics-ui.js'))) { throw 'partial elevated repair' }
Remove-Item Env:TEST_UNINSTALL
$patchQuick.PerformClick()
Finish-Task
if ($lastMessage -notmatch '已恢复' -or $script:PatchStatus.whale.wanted -or $patchQuick.Enabled) { throw 'elevated repair' }
if ((Test-Path (Join-Path $renderer 'whale-quota.js')) -or !(Test-Path (Join-Path $renderer 'kimi-keepwarm-metrics-ui.js'))) { throw 'elevated files' }
if (@(Get-Content elevation).Count -ne 3) { throw 'unexpected retries' }
`);
});
