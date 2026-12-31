'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const source = process.env.KEEPWARM_TEST_TRAY_ROOT || path.resolve(__dirname, '..');
const entry = '托盘启动保温代理.vbs';
const tray = 'scripts/tray.ps1';

test('tray uses a hidden host and controls only its own child', () => {
  const launch = fs.readFileSync(path.join(source, entry), 'utf8');
  if (!process.env.KEEPWARM_TEST_TRAY_ROOT) {
    assert.equal(launch, fs.readFileSync(path.join(source, 'scripts/tray-launch.vbs'), 'utf8'));
  }
  assert.match(launch, /-WindowStyle Hidden -File .+", 0, False/i);
  assert.doesNotMatch(launch, /\bcmd(?:\.exe)?\b/i);
  const script = fs.readFileSync(path.join(source, tray), 'utf8');
  assert.match(script, /月之暖面 Keep Mi Warm/);
  assert.ok(script.startsWith('\uFEFF'), 'Windows PowerShell requires BOM for UTF-8 Chinese text');
  assert.match(script, /\$psi\.CreateNoWindow = \$true/);
  assert.match(script, /\$psi\.UseShellExecute = \$false/);
  assert.match(script, /\$child\.StandardInput\.Close\(\)/);
  assert.doesNotMatch(script, /Stop-Process|taskkill|\.Kill\(|\/api\/shutdown/i);
});

// Only the throwaway copy has an automatic driver. No visible icon, browser,
// real service, credentials, status socket or external requests are needed.
test('Windows tray starts hidden, renders offline test data and restarts via its menu', {
  skip: process.platform !== 'win32', timeout: 45000,
}, async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'tray-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const root = path.join(parent, '中文 & %TEMP% 空格');
  for (const d of ['scripts', 'src', 'assets', 'runtime', 'data', 'tmp']) {
    fs.mkdirSync(path.join(root, d), { recursive: true });
  }
  const copy = (file) => fs.copyFileSync(path.join(source, file), path.join(root, file));
  copy(entry);
  copy('assets/tray.ico');
  const bundled = path.join(source, 'runtime/node.exe');
  fs.copyFileSync(process.env.KEEPWARM_TEST_TRAY_ROOT ? bundled : process.execPath, path.join(root, 'runtime/node.exe'));
  fs.writeFileSync(path.join(root, 'src/index.js'), [
    "const fs = require('node:fs');",
    "if (process.argv[2] !== '--tray') process.exit(2);",
    "const mark = event => fs.appendFileSync('events', event + ':' + process.pid + '\\n');",
    "mark('start');",
    "process.stdin.once('end', () => { mark('stop'); process.exit(); });",
    "process.stdin.resume();",
    "process.stdout.write('ready 42371\\n');",
    'setTimeout(() => process.exit(3), 25000);',
  ].join('\n'));

  const driver = String.raw`
  function Get-SignInFolder { Join-Path $Root 'mockStartup' }
  Add-Type -Namespace Test -Name Window -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
'@
  if ([Test.Window]::IsWindowVisible([Test.Window]::GetConsoleWindow())) { throw 'visible console' }
  if ($script:Port -ne 42371 -or $script:Proc.MainWindowHandle -ne [IntPtr]::Zero) { throw 'child start' }
  if ($script:Proc.StartInfo.FileName -ne (Join-Path $Root 'runtime\node.exe')) { throw 'runtime' }
  if ($card.ShowInTaskbar -or $card.Visible -or -not $notify.Icon) { throw 'tray state' }
  function Get-StatusCached {
    return [pscustomobject]@{
      quota = @{usedPercent=0; resetLabel='06:38'}
      monthTotalPercent=69.84; monthCodePercent=52.4; mainCacheHitRate=99.23
      sessions=@(); forecast=@{ok=$true}; totals=@{savedEstimate=15916400}
    }
  }
  Update-HoverModel
  if ($script:Model.Badge -ne '运行中' -or $script:Model.MonthTotalPercent -ne 69.84) { throw 'model' }
  $bitmap = New-Object Drawing.Bitmap(435, 495)
  $bitmap.SetResolution(144, 144)
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  $logo = New-HeaderImage 33
  if (-not $logo) { throw 'header icon' }
  [KimiKeepWarm.HoverPainter]::Paint($graphics, $bitmap.Size, $script:Model, $logo)
  $bitmap.Save((Join-Path $Root 'card.png'), [Drawing.Imaging.ImageFormat]::Png)
  $graphics.Dispose()
  $bitmap.Dispose()
  $logo.Dispose()
  # Raise real WinForms events on hidden controls. No system input or visible windows.
  function Invoke-Event($control, $name, $eventArgs) {
    $method = $control.GetType().GetMethod($name, [Reflection.BindingFlags]'Instance,NonPublic')
    [void]$method.Invoke($control, @($eventArgs))
  }
  $move = [Windows.Forms.MouseEventArgs]::new('None', 0, 0, 0, 0)
  $right = [Windows.Forms.MouseEventArgs]::new('Right', 1, 0, 0, 0)
  $script:PatchNext = [datetime]::MaxValue
  Invoke-Event $notify OnMouseMove $move
  if (!$hoverTimer.Enabled -or $card.Visible) { throw 'hover must wait for dwell' }
  $script:CardVisible = $true
  Invoke-Event $notify OnMouseDown $right
  if ($script:CardVisible -or $hoverTimer.Enabled) { throw 'mouse down must hide and disarm' }
  Invoke-Event $menu OnOpening ([ComponentModel.CancelEventArgs]::new())
  Invoke-Event $notify OnMouseClick $right
  $script:HoverBlockedUntil = [datetime]::MinValue
  $script:WaitForLeave = $false
  foreach ($i in 1..12) {
    Invoke-Event $notify OnMouseMove $move
    Invoke-Event $hoverTimer OnTick ([EventArgs]::Empty)
    Invoke-Event $hideTimer OnTick ([EventArgs]::Empty)
    Invoke-Event $refreshTimer OnTick ([EventArgs]::Empty)
    if (!$script:MenuActive -or $hoverTimer.Enabled -or $script:CardVisible -or $card.Visible) { throw 'hover over menu' }
  }
  if (!$exitItem.Enabled -or $menu.Items[$menu.Items.Count - 1] -ne $exitItem) { throw 'keyboard exit' }
  Invoke-Event $menu OnClosed ([Windows.Forms.ToolStripDropDownClosedEventArgs]::new('AppFocusChange'))
  Invoke-Event $notify OnMouseMove $move
  if ($script:MenuActive -or $hoverTimer.Enabled -or !$script:WaitForLeave) { throw 'menu close' }
  $script:HoverBlockedUntil = [datetime]::MinValue
  Invoke-Event $notify OnMouseMove $move
  if ($hoverTimer.Enabled) { throw 'cursor still over icon' }
  $script:HoverAnchor = [Drawing.Point]::new(-100000, -100000)
  Invoke-Event $hideTimer OnTick ([EventArgs]::Empty)
  Invoke-Event $notify OnMouseMove $move
  if (!$hoverTimer.Enabled) { throw 'hover rearmed' }
  $hoverTimer.Stop()
  # Count launches without opening a browser, including a burst longer than the quiet interval.
  $script:opens = 0
  function Start-Process($url) {
    if ($url -ne 'http://127.0.0.1:42371/') { throw 'console URL' }
    $script:opens++
  }
  $left = [Windows.Forms.MouseEventArgs]::new('Left', 1, 0, 0, 0)
  $double = [Windows.Forms.MouseEventArgs]::new('Left', 2, 0, 0, 0)
  Invoke-Event $notify OnMouseClick $right
  Invoke-Event $notify OnDoubleClick ([EventArgs]::Empty)
  Invoke-Event $notify OnMouseDoubleClick ([Windows.Forms.MouseEventArgs]::new('Right', 2, 0, 0, 0))
  if ($script:opens -ne 0) { throw 'right click opened console' }
  Invoke-Event $notify OnMouseClick $left
  if ($script:opens -ne 1) { throw 'first click must open immediately' }
  Invoke-Event $notify OnMouseDoubleClick $double
  $openItem.PerformClick()
  Start-Sleep -Milliseconds 600
  Invoke-Event $notify OnMouseClick $left
  Start-Sleep -Milliseconds 600
  Invoke-Event $notify OnMouseDoubleClick $double
  if ($script:opens -ne 1) { throw 'burst opened multiple pages' }
  Start-Sleep -Milliseconds ($script:ConsoleQuietMs + 50)
  $openItem.PerformClick()
  Invoke-Event $notify OnMouseClick $left
  if ($script:opens -ne 2) { throw 'menu must reopen once after quiet interval' }
  $first = $script:Proc.Id
  $restartItem.PerformClick()
  if ($script:Proc.Id -eq $first -or $script:Proc.HasExited) { throw 'restart' }
  $exitItem.PerformClick()
  if ($script:Proc -or $notify.Visible) { throw 'exit' }
`;
  let script = fs.readFileSync(path.join(source, tray), 'utf8');
  for (const [original, replacement] of [
    [/\[System.Windows.Forms.MessageBox\]::Show\([^\r\n]+/g, "[IO.File]::WriteAllText((Join-Path $Root 'failure'), $_.Exception.Message + ' @' + $_.InvocationInfo.ScriptLineNumber); exit 1"],
    [/\$notify\.Visible = \$true/, '$notify.Visible = $false'],
    [/\[System\.Windows\.Forms\.Application\]::Run\(\)/, driver],
  ]) {
    assert.match(script, original);
    script = script.replace(original, () => replacement);
  }
  script += "\r\n[IO.File]::WriteAllText((Join-Path $Root 'done'), 'ok')\r\n";
  fs.writeFileSync(path.join(root, tray), script);
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: path.join(process.env.SystemRoot, 'System32'),
    USERPROFILE: root, HOME: root, TEMP: path.join(root, 'tmp'), TMP: path.join(root, 'tmp') };
  execFileSync(path.join(env.SystemRoot, 'System32/wscript.exe'), ['//B', '//T:10', path.join(root, entry)], {
    env, cwd: parent, windowsHide: true, timeout: 15000,
  });
  const deadline = Date.now() + 25000;
  while (!fs.existsSync(path.join(root, 'done'))) {
    if (fs.existsSync(path.join(root, 'failure'))) assert.fail(fs.readFileSync(path.join(root, 'failure'), 'utf8'));
    assert.ok(Date.now() < deadline, 'WScript did not finish the isolated tray run');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const events = fs.readFileSync(path.join(root, 'events'), 'utf8');
  assert.match(events, /^start:(\d+)\nstop:\1\nstart:(\d+)\nstop:\2\n$/);
  if (process.env.KEEPWARM_TEST_TRAY_PREVIEW) {
    fs.copyFileSync(path.join(root, 'card.png'), process.env.KEEPWARM_TEST_TRAY_PREVIEW);
  }
});
