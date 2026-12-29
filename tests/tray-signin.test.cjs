'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

test('Windows sign-in menu verifies and removes only its own per-user shortcut', {
  skip: process.platform !== 'win32', timeout: 30000,
}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const tray = fs.readFileSync(path.join(__dirname, '../scripts/tray.ps1'), 'utf8');
  const controls = tray.slice(tray.indexOf('# Windows sign-in controls'), tray.indexOf('# End Windows sign-in controls'));
  assert.match(controls, /GetFolderPath\('Startup', 'DoNotVerify'\)/);
  const driver = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$Root = Join-Path $PSScriptRoot '便携 & [新目录] 空格'
$folderForTest = Join-Path $PSScriptRoot '模拟启动目录'
[void][IO.Directory]::CreateDirectory($Root)
$menu = New-Object Windows.Forms.ContextMenuStrip
` + controls + String.raw`
function Get-SignInFolder { $folderForTest }
function Show-SignInNotice($Message) { $script:notice = $Message }
function Confirm-SignInRepair { $script:agree }
function Expect-State($expected) {
  $onOpening = $menu.GetType().GetMethod('OnOpening', [Reflection.BindingFlags]'Instance,NonPublic')
  [void]$onOpening.Invoke($menu,@([ComponentModel.CancelEventArgs]::new()))
  if ($signInItem.Tag -ne $expected -or $signInItem.Checked -ne ($expected -eq 'on')) {
    throw "expected $expected, got $($signInItem.Tag) $notice"
  }
}
$target = Join-Path $Root $signInLauncher
[IO.File]::WriteAllText($target,'')
$path = Join-Path $folderForTest $signInName
if ($signInItem.Text -ne '登录 Windows 时启动') { throw 'label' }
Expect-State off
if (Test-Path -LiteralPath $folderForTest) { throw 'opening must be read-only' }
$signInItem.PerformClick()
Expect-State on
$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut($path)
if ($link.TargetPath -ne $target -or $link.WorkingDirectory -ne $Root -or $link.Arguments) { throw 'incorrect shortcut' }
$stamp = [IO.File]::GetLastWriteTimeUtc($path)
Set-SignInEnabled $true
if ([IO.File]::GetLastWriteTimeUtc($path) -ne $stamp) { throw 'duplicate write' }
$signInItem.PerformClick()
Expect-State off
$signInItem.PerformClick()
$firstRoot = $Root
$Root = Join-Path $PSScriptRoot '新位置'
[void][IO.Directory]::CreateDirectory($Root)
[IO.File]::WriteAllText((Join-Path $Root $signInLauncher),'')
Expect-State other
$signInItem.PerformClick()
if (!$notice -or $shell.CreateShortcut($path).TargetPath -ne $target) { throw 'other copy' }
[IO.File]::Delete($target)
Expect-State stale
$agree = $false
$signInItem.PerformClick()
Expect-State stale
$agree = $true
$signInItem.PerformClick()
Expect-State on
$link = $shell.CreateShortcut($path)
$link.Arguments = 'external'
$link.Save()
$signInItem.PerformClick()
Expect-State conflict
if ($shell.CreateShortcut($path).Arguments -ne 'external') { throw 'changed entry' }
$link.Arguments = ''
$link.Description = 'foreign'
$link.Save()
Expect-State conflict
$signInItem.PerformClick()
if ($shell.CreateShortcut($path).Description -ne 'foreign') { throw 'foreign shortcut' }
[IO.File]::WriteAllText($path, 'invalid')
Update-SignInMenu
$signInItem.PerformClick()
if ([IO.File]::ReadAllText($path) -ne 'invalid') { throw 'corrupt file touched' }
[IO.File]::Delete($path)
[IO.File]::Delete((Join-Path $Root $signInLauncher))
Expect-State off
$signInItem.PerformClick()
Expect-State off
if ((Get-ChildItem -LiteralPath $PSScriptRoot -Filter *.lnk).Count) { throw 'staged link left behind' }
$menu.Dispose()
`;
  fs.writeFileSync(path.join(dir, 'test.ps1'), '\uFEFF' + driver);
  execFileSync('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', 'test.ps1'], {
    cwd: dir, windowsHide: true, timeout: 25000,
  });
});

