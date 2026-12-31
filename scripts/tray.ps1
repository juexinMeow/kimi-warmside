# Keep Mi Warm tray runner. Started hidden by the tray launcher.
$ErrorActionPreference = 'Stop'

$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
[Environment]::CurrentDirectory = $Root
$DataDir = if ($env:KEEPWARM_DATA_DIR) { [IO.Path]::GetFullPath($env:KEEPWARM_DATA_DIR) } else { Join-Path $Root 'data' }
$LogFile = Join-Path $DataDir 'proxy.log'
$script:Port = $null
$IconPath = Join-Path $Root 'assets\tray.ico'

Add-Type -AssemblyName System.Windows.Forms
trap {
  [System.Windows.Forms.MessageBox]::Show('托盘启动失败。请确认已完整解压，检查配置和端口占用。其他正在运行的代理不会被关闭。', '月之暖面 Keep Mi Warm') | Out-Null
  exit 1
}
[void][IO.Directory]::CreateDirectory($DataDir)

$sha = [Security.Cryptography.SHA256]::Create()
$instance = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($DataDir.ToLowerInvariant())))
$sha.Dispose()
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, ("Local\KimiKeepWarmTray-" + $instance), [ref]$createdNew)
if (-not $createdNew) { exit 0 }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

try {
  Add-Type -Namespace KimiKeepWarm -Name Native -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
'@
  $dpiSet = $false
  try { $dpiSet = [KimiKeepWarm.Native]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch { $dpiSet = $false }
  if (-not $dpiSet) { [void][KimiKeepWarm.Native]::SetProcessDPIAware() }
} catch { }

Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace KimiKeepWarm {
  // Keep process I/O and the Windows consent prompt off the tray thread.
  public class PatchWorker {
    public int Code;
    public string Output;
    public static System.Threading.Tasks.Task<PatchWorker> Start(string node, string root, string args, bool elevate, bool checking) {
      return System.Threading.Tasks.Task.Run(() => {
        var result = new PatchWorker { Code = 1 };
        var info = new System.Diagnostics.ProcessStartInfo(node, args) {
          WorkingDirectory = root, UseShellExecute = elevate, CreateNoWindow = true,
          WindowStyle = System.Diagnostics.ProcessWindowStyle.Hidden,
          RedirectStandardOutput = !elevate
        };
        if (elevate) info.Verb = "runas";
        else info.StandardOutputEncoding = System.Text.Encoding.UTF8;
        try {
          using (var child = System.Diagnostics.Process.Start(info)) {
            var output = elevate ? null : child.StandardOutput.ReadToEndAsync();
            if (checking) {
              if (!child.WaitForExit(30000) || !output.Wait(1000)) return result;
              result.Output = output.Result;
            } else {
              child.WaitForExit();
            }
            result.Code = child.ExitCode;
          }
        } catch (System.ComponentModel.Win32Exception ex) {
          if (ex.NativeErrorCode == 1223) result.Code = 1223;
        }
        return result;
      });
    }
  }

  public class HoverCardForm : Form {
    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

    public HoverCardForm() {
      FormBorderStyle = FormBorderStyle.None;
      ShowInTaskbar = false;
      TopMost = true;
      StartPosition = FormStartPosition.Manual;
      DoubleBuffered = true;
      BackColor = Color.FromArgb(26, 26, 26);
      SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);
    }

    protected override bool ShowWithoutActivation { get { return true; } }

    protected override CreateParams CreateParams {
      get {
        CreateParams cp = base.CreateParams;
        cp.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE
        cp.ExStyle |= 0x00000080; // WS_EX_TOOLWINDOW
        cp.ClassStyle |= 0x00020000; // CS_DROPSHADOW
        return cp;
      }
    }

    protected override void OnHandleCreated(EventArgs e) {
      base.OnHandleCreated(e);
      try {
        int pref = 2; // DWMWCP_ROUND
        DwmSetWindowAttribute(Handle, 33, ref pref, sizeof(int));
      } catch { }
    }
  }

  public class HoverModel {
    public string Badge = "运行中";
    public Color BadgeColor = Color.FromArgb(0, 161, 255);
    public double? QuotaPercent = null;
    public double? MonthTotalPercent = null;
    public double? MonthCodePercent = null;
    public double? HitRate = null;
    public int ActiveCount = 0;
    public string Countdown = "待机中";
    public string ActiveText = "";
    public string ResetLabel = "--";
    public string SavedLabel = "";
    public string EtaText = "";
    public bool Online = false;
  }

  public static class HoverPainter {
    static Color Hex(int rgb) { return Color.FromArgb(255, (rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255); }

    static GraphicsPath RoundRect(RectangleF r, float radius) {
      GraphicsPath p = new GraphicsPath();
      float d = radius * 2;
      p.AddArc(r.X, r.Y, d, d, 180, 90);
      p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
      p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
      p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
      p.CloseFigure();
      return p;
    }

    static Font Ui(float size, FontStyle style) {
      try { return new Font("Microsoft YaHei UI", size, style, GraphicsUnit.Pixel); }
      catch { return new Font("Segoe UI", size, style, GraphicsUnit.Pixel); }
    }

    static void Bar(Graphics g, float x, float y, float w, float h, double? ratio, Color fill) {
      using (GraphicsPath track = RoundRect(new RectangleF(x, y, w, h), h / 2f))
      using (SolidBrush tb = new SolidBrush(Hex(0x383842))) {
        g.FillPath(tb, track);
      }
      if (ratio == null) return;
      double r = Math.Max(0, Math.Min(1, ratio.Value));
      float fw = (float)(w * r);
      if (fw < h && r > 0) fw = h;
      if (fw <= 0) return;
      using (GraphicsPath fp = RoundRect(new RectangleF(x, y, fw, h), h / 2f))
      using (SolidBrush fb = new SolidBrush(fill)) {
        g.FillPath(fb, fp);
      }
    }

    // Kimi Code style split bar: white = Kimi share, blue = Code share. Both
    // segments are drawn inside the rounded track so the ends stay pill-shaped.
    static void SplitBar(Graphics g, float x, float y, float w, float h, double kimiRatio, double codeRatio) {
      using (GraphicsPath track = RoundRect(new RectangleF(x, y, w, h), h / 2f))
      using (SolidBrush tb = new SolidBrush(Hex(0x383842))) {
        g.FillPath(tb, track);
      }
      double k = Math.Max(0, Math.Min(1, kimiRatio));
      double c = Math.Max(0, Math.Min(1 - k, codeRatio));
      if (k <= 0 && c <= 0) return;
      float kw = (float)(w * k);
      float cw = (float)(w * c);
      using (GraphicsPath track = RoundRect(new RectangleF(x, y, w, h), h / 2f)) {
        Region old = g.Clip;
        try {
          g.SetClip(track, CombineMode.Replace);
          if (kw > 0) {
            using (SolidBrush kb = new SolidBrush(Hex(0xf4f4f5))) {
              g.FillRectangle(kb, x, y, kw, h);
            }
          }
          if (cw > 0) {
            using (SolidBrush cb = new SolidBrush(Hex(0x00A1FF))) {
              g.FillRectangle(cb, x + kw, y, cw, h);
            }
          }
        } finally {
          g.Clip = old;
          old.Dispose();
        }
      }
    }

    public static float ScaleOf(Graphics g) {
      float dpi = g.DpiX;
      if (dpi < 48) dpi = 96;
      return dpi / 96f;
    }

    public static void Paint(Graphics g, Size size, HoverModel m, Image icon) {
      float k = ScaleOf(g);
      g.SmoothingMode = SmoothingMode.AntiAlias;
      g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
      g.Clear(Hex(0x1A1A1A));
      using (Pen border = new Pen(Hex(0x34343d), 1)) {
        g.DrawRectangle(border, 0, 0, size.Width - 1, size.Height - 1);
      }

      using (Font titleFont = Ui(13.5f * k, FontStyle.Bold))
      using (Font labelFont = Ui(14f * k, FontStyle.Regular))
      using (Font valueFont = Ui(14f * k, FontStyle.Regular))
      using (Font badgeFont = Ui(13.3f * k, FontStyle.Regular))
      using (Font footFont = Ui(13.3f * k, FontStyle.Regular))
      using (SolidBrush white = new SolidBrush(Color.White))
      using (SolidBrush muted = new SolidBrush(Hex(0x9ca3af)))
      using (SolidBrush labelBrush = new SolidBrush(Hex(0xa1a1aa))) {
        if (icon != null) {
          g.InterpolationMode = InterpolationMode.HighQualityBicubic;
          g.PixelOffsetMode = PixelOffsetMode.Half;
          g.CompositingQuality = CompositingQuality.HighQuality;
          g.DrawImage(icon, new Rectangle((int)(18 * k), (int)(16 * k), (int)(22 * k), (int)(22 * k)), new Rectangle(0, 0, icon.Width, icon.Height), GraphicsUnit.Pixel);
        }
        g.DrawString("月之暖面 Keep Mi Warm", titleFont, white, 46 * k, 15 * k);

        SizeF badgeSize = g.MeasureString(m.Badge, badgeFont);
        float bx = size.Width - 18 * k - badgeSize.Width;
        using (SolidBrush bb = new SolidBrush(m.BadgeColor)) {
          g.DrawString(m.Badge, badgeFont, bb, bx, 17 * k);
        }

        float labelX = 18 * k;
        float barX = 96 * k;
        float barW = 104 * k;
        float valueRight = size.Width - 18 * k;
        float rowH = 30 * k;
        float y0 = 54 * k;

        DrawLabel(g, "5h 额度", labelFont, labelBrush, labelX, y0);
        Color quotaColor = Hex(0x00A1FF);
        if (m.QuotaPercent != null) {
          if (m.QuotaPercent.Value >= 90) quotaColor = Hex(0xfb7185);
          else if (m.QuotaPercent.Value >= 80) quotaColor = Hex(0xf59e0b);
        }
        Bar(g, barX, y0 + 8 * k, barW, 7 * k, m.QuotaPercent == null ? (double?)null : m.QuotaPercent.Value / 100.0, quotaColor);
        DrawRight(g, m.QuotaPercent == null ? "--" : Math.Round(m.QuotaPercent.Value).ToString() + "%", valueFont, white, valueRight, y0);

        // Monthly quota sits directly under the 5h row and only appears when
        // /api/status carries a month_total reading.
        float yMonth = y0 + rowH;
        bool showMonth = m.MonthTotalPercent != null;
        if (showMonth) {
          DrawLabel(g, "月额度", labelFont, labelBrush, labelX, yMonth);
          double total = Math.Max(0, Math.Min(100, m.MonthTotalPercent.Value)) / 100.0;
          double codeUsed = m.MonthCodePercent != null ? Math.Max(0, Math.Min(100, m.MonthCodePercent.Value)) / 100.0 : 0;
          double kimiPart = Math.Max(0, total - codeUsed);
          SplitBar(g, barX, yMonth + 8 * k, barW, 7 * k, kimiPart, codeUsed);
          DrawRight(g, m.MonthTotalPercent.Value.ToString("0.00").TrimEnd('0').TrimEnd('.') + "%", valueFont, white, valueRight, yMonth);
        }

        float y1 = showMonth ? yMonth + rowH : yMonth;
        DrawLabel(g, "缓存命中", labelFont, labelBrush, labelX, y1);
        Bar(g, barX, y1 + 8 * k, barW, 7 * k, m.HitRate, Hex(0x007CFF));
        DrawRight(g, m.HitRate == null ? "--" : (m.HitRate.Value * 100).ToString("0.00") + "%", valueFont, white, valueRight, y1);

        float y2 = y1 + rowH;
        DrawLabel(g, "活跃保温", labelFont, labelBrush, labelX, y2);
        string activeText = string.IsNullOrEmpty(m.ActiveText) ? (m.ActiveCount + " 个会话 · " + m.Countdown) : m.ActiveText;
        DrawRight(g, activeText, valueFont, white, valueRight, y2);

        float y3 = y2 + rowH;
        DrawLabel(g, "窗口重置", labelFont, labelBrush, labelX, y3);
        string resetText = m.ResetLabel;
        if (!string.IsNullOrEmpty(m.SavedLabel)) resetText = resetText + "  " + m.SavedLabel;
        DrawRight(g, resetText, valueFont, white, valueRight, y3);

        float y4 = y3 + rowH;
        DrawLabel(g, "预计可用", labelFont, labelBrush, labelX, y4);
        Color etaColor = Color.White;
        string etaText = m.EtaText;
        if (string.IsNullOrEmpty(etaText)) etaText = "--";
        if (etaText.IndexOf("耗尽", StringComparison.Ordinal) >= 0 || etaText.IndexOf("熔断", StringComparison.Ordinal) >= 0) {
          etaColor = Hex(0xfb7185);
        } else if (etaText.IndexOf("不足", StringComparison.Ordinal) >= 0 || etaText.IndexOf("分钟", StringComparison.Ordinal) >= 0) {
          etaColor = Hex(0xf59e0b);
        }
        using (SolidBrush etaBrush = new SolidBrush(etaColor)) {
          DrawRight(g, etaText, valueFont, etaBrush, valueRight, y4);
        }

        float divY = y4 + rowH + 8 * k;
        using (Pen div = new Pen(Hex(0x2e2e36), 1)) {
          g.DrawLine(div, 18 * k, divY, size.Width - 18 * k, divY);
        }
        g.DrawString("左键单击：打开控制台", footFont, muted, 18 * k, divY + 12 * k);
        g.DrawString("右键单击：打开快捷菜单", footFont, muted, 18 * k, divY + 34 * k);
      }
    }

    static void DrawLabel(Graphics g, string text, Font font, Brush brush, float x, float y) {
      g.DrawString(text, font, brush, x, y);
    }

    static void DrawRight(Graphics g, string text, Font font, Brush brush, float right, float y) {
      SizeF s = g.MeasureString(text, font);
      g.DrawString(text, font, brush, right - s.Width, y);
    }
  }
}
'@

$script:Proc = $null

function Find-Node {
  if (Test-Path -LiteralPath (Join-Path $Root 'runtime')) {
    $bundled = Join-Path $Root 'runtime\node.exe'
    if (Test-Path -LiteralPath $bundled -PathType Leaf) { return $bundled }
    throw '请重新完整解压，缺少随附的 Node.js。'
  }
  return (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
}

function Stop-Proxy {
  $child = $script:Proc
  if (-not $child) { return }
  if (-not $child.HasExited) {
    try { $child.StandardInput.Close() } catch { }
    if (-not $child.WaitForExit(8000)) { throw '代理仍在退出，请稍后再试。' }
  }
  $child.Dispose()
  $script:Proc = $null
  $script:Port = $null
}

function Start-Proxy {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = Find-Node
  $psi.Arguments = 'src\index.js --tray'
  $psi.WorkingDirectory = $Root
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.EnvironmentVariables['KIMI_LOG_FILE'] = $LogFile
  $child = [System.Diagnostics.Process]::Start($psi)
  $script:Proc = $child
  $ready = $child.StandardOutput.ReadLineAsync()
  if (-not $ready.Wait(15000) -or $ready.Result -notmatch '^ready ([0-9]+)$' -or $child.HasExited) {
    Stop-Proxy
    throw '启动失败或端口冲突。'
  }
  $script:Port = [int]$Matches[1]
  $script:StatusCache = $null
}

$script:ConsoleQuietMs = [Math]::Max(1000, [Windows.Forms.SystemInformation]::DoubleClickTime)
$script:ConsoleClick = [Diagnostics.Stopwatch]::new()
function Open-Console {
  if (-not $script:Proc -or $script:Proc.HasExited) { return }
  # Open immediately, then require a quiet interval after the last click.
  $repeat = $script:ConsoleClick.IsRunning -and $script:ConsoleClick.ElapsedMilliseconds -le $script:ConsoleQuietMs
  $script:ConsoleClick.Restart()
  if ($repeat) { return }
  Start-Process "http://127.0.0.1:$Port/"
  $script:ConsoleClick.Restart()
}

function New-TrayIcon {
  if (Test-Path -LiteralPath $IconPath) {
    try { return New-Object System.Drawing.Icon($IconPath) } catch { }
  }
  try {
    $bmp = New-Object System.Drawing.Bitmap 32, 32
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([System.Drawing.Color]::Transparent)
    $bg = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 18, 18, 18))
    $g.FillEllipse($bg, 1, 1, 30, 30)
    $ring = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(255, 0, 161, 255), 2)
    $g.DrawEllipse($ring, 5, 5, 22, 22)
    $g.Dispose()
    $icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
    $bmp.Dispose()
    return $icon
  } catch {
    return [System.Drawing.SystemIcons]::Application
  }
}

function New-ResizedIconBitmap {
  param([System.Drawing.Image]$Source, [int]$Px)
  if ($Px -lt 1) { $Px = 1 }
  $bmp = New-Object System.Drawing.Bitmap $Px, $Px, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)
    $g.DrawImage($Source, (New-Object System.Drawing.Rectangle 0, 0, $Px, $Px), (New-Object System.Drawing.Rectangle 0, 0, $Source.Width, $Source.Height), [System.Drawing.GraphicsUnit]::Pixel)
  } finally {
    $g.Dispose()
  }
  return $bmp
}

function New-HeaderImage([int]$Px) {
  $pngPath = Join-Path $Root 'assets\kimi-icon.png'
  if (Test-Path -LiteralPath $pngPath) {
    try {
      $bytes = [System.IO.File]::ReadAllBytes($pngPath)
      $ms = New-Object System.IO.MemoryStream(,$bytes)
      try {
        $src = [System.Drawing.Image]::FromStream($ms)
        try { return (New-ResizedIconBitmap $src $Px) } finally { $src.Dispose() }
      } finally { $ms.Dispose() }
    } catch { }
  }

  if (Test-Path -LiteralPath $IconPath) {
    try {
      $ico = [System.IO.File]::ReadAllBytes($IconPath)
      $count = [BitConverter]::ToUInt16($ico, 4)
      $bestOff = -1
      $bestArea = -1
      for ($i = 0; $i -lt $count; $i++) {
        $off = 6 + $i * 16
        $w = $ico[$off]; if ($w -eq 0) { $w = 256 }
        $h = $ico[$off + 1]; if ($h -eq 0) { $h = 256 }
        $area = $w * $h
        if ($area -gt $bestArea) { $bestArea = $area; $bestOff = $off }
      }
      if ($bestOff -ge 0) {
        $size = [BitConverter]::ToInt32($ico, $bestOff + 8)
        $pos = [BitConverter]::ToInt32($ico, $bestOff + 12)
        if ($size -gt 8 -and $pos -ge 0 -and ($pos + $size) -le $ico.Length -and $ico[$pos] -eq 0x89 -and $ico[$pos + 1] -eq 0x50) {
          $frame = New-Object byte[] $size
          [Array]::Copy($ico, $pos, $frame, 0, $size)
          $ms = New-Object System.IO.MemoryStream(,$frame)
          try {
            $src = [System.Drawing.Image]::FromStream($ms)
            try { return (New-ResizedIconBitmap $src $Px) } finally { $src.Dispose() }
          } finally { $ms.Dispose() }
        }
      }
    } catch { }

    try {
      $icon = New-Object System.Drawing.Icon($IconPath, $Px, $Px)
      try { return $icon.ToBitmap() } finally { $icon.Dispose() }
    } catch { }
  }
  return $null
}

Start-Proxy

$script:TrayIcon = New-TrayIcon
$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = $script:TrayIcon
$notify.Text = ''
$notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$openItem = $menu.Items.Add('打开控制台')
$restartItem = $menu.Items.Add('重启代理')
# Windows sign-in controls
# Read the actual per-user shortcut whenever the menu opens. No preference file
# is needed, and launching the portable copy never installs anything by itself.
function Get-SignInFolder {
  return [Environment]::GetFolderPath('Startup', 'DoNotVerify')
}

$signInName = 'Kimi KeepWarm.lnk'
$signInMark = 'Kimi KeepWarm - Windows sign-in (tray v1)'
$signInLauncher = '托盘启动保温代理.vbs'

function Get-SignInState([string]$Path) {
  if (!(Test-Path -LiteralPath $Path)) { return 'off' }
  $file = Get-Item -LiteralPath $Path -Force
  if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return 'conflict' }
  $shell = New-Object -ComObject WScript.Shell
  $link = $shell.CreateShortcut($Path)
  if ($link.Description -cne $signInMark -or $link.Arguments -or
      [IO.Path]::GetFileName($link.TargetPath) -ne $signInLauncher -or
      !$link.WorkingDirectory -or $link.WorkingDirectory -ne [IO.Path]::GetDirectoryName($link.TargetPath)) {
    return 'conflict'
  }
  if ($link.TargetPath -eq (Join-Path $Root $signInLauncher)) { return 'on' }
  if (Test-Path -LiteralPath $link.TargetPath -PathType Leaf) { return 'other' }
  return 'stale'
}

function Set-SignInEnabled([bool]$Enabled, [bool]$Repair = $false) {
  $folder = Get-SignInFolder
  $path = Join-Path $folder $signInName
  $state = Get-SignInState $path
  if (!$Enabled) {
    if ($state -eq 'off') { return }
    if ($state -ne 'on') { throw 'Shortcut is not owned by this copy.' }
    [IO.File]::Delete($path)
    return
  }
  $target = Join-Path $Root $signInLauncher
  if (!(Test-Path -LiteralPath $target -PathType Leaf)) { throw 'Missing tray launcher.' }
  if ($state -eq 'on') { return }
  if ($state -ne 'off' -and !($Repair -and $state -eq 'stale')) { throw 'Shortcut is already in use.' }
  [void][IO.Directory]::CreateDirectory($folder)
  # Validate a sibling file outside Startup before publishing it. Move refuses
  # to overwrite an entry installed by another copy while the menu was open.
  $temp = Join-Path ([IO.Path]::GetDirectoryName($folder)) ([guid]::NewGuid().ToString('N') + '.lnk')
  try {
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut($temp)
    $link.TargetPath = $target
    $link.WorkingDirectory = $Root
    $link.Description = $signInMark
    $link.Save()
    if ((Get-SignInState $temp) -ne 'on') { throw 'Shortcut verification failed.' }
    if ($state -eq 'stale') {
      if ((Get-SignInState $path) -ne 'stale') { throw 'Shortcut changed.' }
      $backup = $temp + '.bak'
      [IO.File]::Replace($temp, $path, $backup)
      [IO.File]::Delete($backup)
    } else {
      [IO.File]::Move($temp, $path)
    }
    if ((Get-SignInState $path) -ne 'on') { throw 'Shortcut installation failed.' }
  } finally {
    if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
  }
}

function Show-SignInNotice([string]$Message) {
  [void][Windows.Forms.MessageBox]::Show($Message, '月之暖面 Keep Mi Warm')
}

function Confirm-SignInRepair {
  return [Windows.Forms.MessageBox]::Show('原来的启动快捷方式指向不可用的目录。改为登录时启动当前副本吗？', '月之暖面 Keep Mi Warm', 'YesNo', 'Question', 'Button2') -eq 'Yes'
}

function Update-SignInMenu {
  try { $state = Get-SignInState (Join-Path (Get-SignInFolder) $signInName) }
  catch { $state = 'error' }
  $signInItem.Checked = $state -eq 'on'
  $signInItem.Tag = $state
  $signInItem.ToolTipText = switch ($state) {
    'on' { '已添加当前用户的启动快捷方式。单击可移除。' }
    'off' { '下次登录 Windows 时在后台启动当前副本。' }
    'stale' { '原快捷方式已失效。单击可修复。' }
    'other' { '另一个目录的保温代理已设置登录启动。' }
    'conflict' { '同名启动项不属于当前副本，已保留。' }
    default { '无法读取当前用户的启动文件夹。' }
  }
}

$signInItem = $menu.Items.Add('登录 Windows 时启动')
$menu.add_Opening({ Update-SignInMenu })
$signInItem.add_Click({
  try {
    $previous = $signInItem.Tag
    Update-SignInMenu
    if ($previous -ne $signInItem.Tag) {
      Show-SignInNotice '启动项已变化，请重新打开菜单确认。'
      return
    }
    switch ($signInItem.Tag) {
      'on' { Set-SignInEnabled $false }
      'off' { Set-SignInEnabled $true }
      'stale' { if (Confirm-SignInRepair) { Set-SignInEnabled $true $true } }
      'other' { Show-SignInNotice '另一个目录的保温代理已设置登录启动。请先在原副本中取消勾选。' }
      default { Show-SignInNotice ($signInItem.ToolTipText + ' 请按 Win + R，输入 shell:startup 检查 Kimi KeepWarm.lnk。') }
    }
  } catch {
    Show-SignInNotice '无法更改登录启动项。请检查托盘启动脚本和当前用户启动文件夹的权限。'
  } finally {
    Update-SignInMenu
  }
})
# End Windows sign-in controls
# Desktop patch controls
$patchQuick = $menu.Items.Add('一键恢复桌面补丁')
$patchMenu = $menu.Items.Add('桌面补丁')
$patchItems = @{}
$patchNames = @{ whale='小鲸鱼'; metrics='底部指标栏'; both='小鲸鱼和底部指标栏' }
$patchLabels = @{
  current='已就绪'; absent='未安装'; outdated='需更新'; partial='不完整'
  mismatch='版本或文件不符'; unverified='无法验证'; conflict='冲突，已停止'
}
foreach ($id in 'whale','metrics','both') {
  $item = $patchMenu.DropDownItems.Add($patchNames[$id])
  $item.Tag = $id
  $item.add_Click({ param($sender, $eventArgs) Start-PatchTask $sender.Tag })
  $patchItems[$id] = $item
}
$patchCheck = $patchMenu.DropDownItems.Add('重新检查')
$patchCheck.add_Click({ Start-PatchTask 'check' -Manual })
$patchQuick.add_Click({ Start-PatchTask $patchQuick.Tag -Wanted })
$script:PatchStatus = $null
$script:PatchJob = $null
$script:PatchNext = [datetime]::MinValue
$script:PatchAlertAfter = [datetime]::MinValue
$script:PatchAlert = ''

function Update-PatchMenu {
  $status = $script:PatchStatus
  $busy = $null -ne $script:PatchJob
  $patchCheck.Enabled = !$busy
  $patchQuick.Enabled = $false
  $patchQuick.Available = $false
  foreach ($item in $patchItems.Values) { $item.Enabled = $false }
  if ($busy) {
    $patchMenu.Text = if ($script:PatchJob.Action -eq 'check') { '桌面补丁 · 检查中' } else { '桌面补丁 · 恢复中' }
    return
  }
  if (!$status) {
    $patchMenu.Text = '桌面补丁 · 无法检查'
    foreach ($id in $patchItems.Keys) { $patchItems[$id].Text = $patchNames[$id] }
    return
  }

  $patchMenu.Text = '桌面补丁'
  $wanted = @()
  foreach ($id in 'whale','metrics') {
    $part = $status.$id
    $label = $patchLabels[$part.state]
    if ($part.repairable) {
      $patchItems[$id].Enabled = $true
      $label += '，点击安装或恢复'
      if ($part.wanted) { $wanted += $id }
    } elseif ($part.error -and $part.state -ne 'conflict') {
      $label = '请检查组件包'
    }
    $patchItems[$id].Text = $patchNames[$id] + ' · ' + $label
  }
  $patchItems.both.Text = '安装或恢复两项'
  $patchItems.both.Enabled = $patchItems.whale.Enabled -and $patchItems.metrics.Enabled
  if ($wanted.Count) {
    $patchQuick.Tag = if ($wanted.Count -eq 2) { 'both' } else { $wanted[0] }
    $patchQuick.Text = '一键恢复' + $patchNames[$patchQuick.Tag]
    $patchQuick.Available = $true
    $patchQuick.Enabled = $true
  }
}

function Show-PatchMessage([string]$Text) {
  [System.Windows.Forms.MessageBox]::Show($Text, 'Kimi Code 桌面补丁') | Out-Null
}

function Start-PatchTask([ValidateSet('check','whale','metrics','both')]$Action, [switch]$Wanted,
                         [switch]$Elevated, [switch]$Manual, [string]$Verify) {
  if ($script:PatchJob) { return }
  $script:PatchNext = [datetime]::UtcNow.AddMinutes(5)
  try {
    $arguments = '"{0}" ' -f (Join-Path $Root 'scripts\desktop-recovery.cjs')
    if ($Action -eq 'check') {
      $arguments += 'check'
      if ($Verify) { $arguments += ' --confirmed ' + $Verify + ' --target ' + $script:PatchStatus.target }
    } else {
      $target = $script:PatchStatus.target
      if ($target -cnotmatch '^[0-9a-f]{64}$' -or !$patchItems[$Action].Enabled) { return }
      $arguments += 'repair ' + $Action + ' --target ' + $target
      if ($Elevated) { $arguments += ' --elevated' }
    }
    if ($Wanted) { $arguments += ' --wanted' }
    if ($Action -eq 'check') { $script:PatchNode = Find-Node }
    $script:PatchJob = @{
      Action=$Action; Manual=$Manual; Verify=$Verify; Elevated=$Elevated; Wanted=$Wanted
      Task=[KimiKeepWarm.PatchWorker]::Start($script:PatchNode, $Root, $arguments, $Elevated.IsPresent, ($Action -eq 'check'))
    }
    Update-PatchMenu
  } catch {
    $script:PatchJob = $null
    $script:PatchStatus = $null
    Update-PatchMenu
    if ($Manual -or $Verify -or $Action -ne 'check') { Show-PatchMessage '无法启动补丁工具，请检查便携包或 Node.js。' }
  }
}

function Receive-PatchCheck($result, $job) {
  if ($result.Code -ne 0) { throw 'check failed' }
  $status = $result.Output | ConvertFrom-Json
  if ($status.target -cnotmatch '^[0-9a-f]{64}$' -or $status.canElevate -isnot [bool]) { throw 'invalid target' }
  foreach ($id in 'whale','metrics') {
    $part = $status.$id
    if (!$patchLabels.ContainsKey($part.state) -or $part.wanted -isnot [bool] -or $part.repairable -isnot [bool]) {
      throw 'invalid status'
    }
  }
  $script:PatchStatus = $status
  Update-PatchMenu
  $now = [datetime]::UtcNow
  $issues = @()
  foreach ($id in 'whale','metrics') {
    $part = $status.$id
    if ($part.wanted -and !$part.repairable -and $part.state -ne 'current') { $issues += $patchNames[$id] }
  }
  $alert = if ($issues.Count) { '请右键保温托盘，打开「桌面补丁」检查' + ($issues -join '和') + '。' }
           elseif ($patchQuick.Enabled) { '请完全退出 Kimi Code，右键保温托盘选择「' + $patchQuick.Text + '」。' }
           else { '' }
  if ($job.Verify) {
    $ids = if ($job.Verify -eq 'both') { 'whale','metrics' } else { $job.Verify }
    foreach ($id in $ids) {
      if ($status.$id.state -ne 'current') { Show-PatchMessage '恢复后复查未通过，请查看桌面补丁菜单。'; return }
    }
    Show-PatchMessage ($patchNames[$job.Verify] + '已恢复并通过文件检查。请重新打开 Kimi Code。')
  } elseif ($job.Manual) {
    Show-PatchMessage ($patchItems.whale.Text + [Environment]::NewLine + $patchItems.metrics.Text)
  } elseif ($alert -and $alert -ne $script:PatchAlert -and $now -ge $script:PatchAlertAfter) {
    $script:PatchAlertAfter = $now.AddMinutes(30)
    $notify.ShowBalloonTip(8000, 'Kimi Code 桌面补丁需要检查', $alert, [System.Windows.Forms.ToolTipIcon]::Info)
  }
  $script:PatchAlert = $alert
}

function Update-PatchTask {
  $job = $script:PatchJob
  if (!$job) {
    if ([datetime]::UtcNow -ge $script:PatchNext) { Start-PatchTask 'check' }
    return
  }
  if (!$job.Task.IsCompleted) { return }
  $script:PatchJob = $null
  try {
    $result = $job.Task.GetAwaiter().GetResult()
    if ($job.Action -eq 'check') { Receive-PatchCheck $result $job; return }
    Update-PatchMenu
    switch ($result.Code) {
      0 { Start-PatchTask 'check' -Verify $job.Action -Wanted:$job.Wanted }
      2 { Show-PatchMessage '请先完全退出 Kimi Code（包括系统托盘中的客户端），再点击恢复。' }
      3 {
        if (!$job.Elevated -and $script:PatchStatus.canElevate) {
          Start-PatchTask $job.Action -Elevated -Wanted:$job.Wanted
        } elseif ($job.Wanted -and $script:PatchStatus.customData) {
          Show-PatchMessage '当前使用自定义数据目录。请在「桌面补丁」中明确选择要安装或恢复的组件，需管理员权限时请使用安装器。'
        } else {
          Show-PatchMessage '没有写入权限。请核对安装目录，并使用管理员权限运行桌面补丁安装器。'
        }
      }
      1223 { Show-PatchMessage '已取消管理员授权。' }
      default {
        Start-PatchTask 'check'
        Show-PatchMessage '恢复失败，请重新检查补丁状态、组件包和页面兼容性。'
      }
    }
  } catch {
    $script:PatchStatus = $null
    Update-PatchMenu
    if ($job.Verify) {
      Show-PatchMessage '恢复后复查未通过，请重新检查客户端安装目录和补丁状态。'
    } elseif ($job.Manual -or $job.Action -ne 'check') {
      Show-PatchMessage '检查未完成，请确认 Kimi Code 安装目录和补丁工具完整后重新检查。'
    }
  }
}
Update-PatchMenu
$patchMenu.Text = '桌面补丁 · 等待检查'
# End desktop patch controls
$exitItem = $menu.Items.Add('退出')
$notify.ContextMenuStrip = $menu

$card = New-Object KimiKeepWarm.HoverCardForm
$script:Scale = 1.0
try {
  $cg = $card.CreateGraphics()
  if ($cg.DpiX -ge 48) { $script:Scale = $cg.DpiX / 96.0 }
  $cg.Dispose()
} catch { }
if ($script:Scale -lt 1) { $script:Scale = 1 }

$script:HeaderImage = $null
try {
  $iconPx = [int][Math]::Round(22 * $script:Scale)
  $script:HeaderImage = New-HeaderImage $iconPx
} catch { $script:HeaderImage = $null }
$card.Size = New-Object System.Drawing.Size([int][Math]::Round(290 * $script:Scale), [int][Math]::Round(300 * $script:Scale))
$script:CardBaseHeight = 300
$script:Model = New-Object KimiKeepWarm.HoverModel
$script:StatusCache = $null
$script:StatusFetchedAt = [datetime]::MinValue
$script:HoverAnchor = [System.Drawing.Point]::Empty
$script:CardVisible = $false

$card.add_Paint({
  param($sender, $e)
  [KimiKeepWarm.HoverPainter]::Paint($e.Graphics, $sender.ClientSize, $script:Model, $script:HeaderImage)
})

function Get-StatusCached([switch]$Force) {
  if (-not $script:Proc -or $script:Proc.HasExited) { return $null }
  $age = ([datetime]::UtcNow - $script:StatusFetchedAt).TotalMilliseconds
  if (-not $Force -and $script:StatusCache -and $age -lt 1500) { return $script:StatusCache }
  try {
    $req = [System.Net.HttpWebRequest]::Create("http://127.0.0.1:$Port/api/status")
    $req.Timeout = 300
    $req.ReadWriteTimeout = 300
    $req.Proxy = $null
    $req.AllowAutoRedirect = $false
    $resp = $req.GetResponse()
    $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
    $text = $reader.ReadToEnd()
    $reader.Close()
    $resp.Close()
    $script:StatusCache = $text | ConvertFrom-Json
    $script:StatusFetchedAt = [datetime]::UtcNow
  } catch {
    if (-not $script:StatusCache -or $age -gt 5000) { $script:StatusCache = $null }
  }
  return $script:StatusCache
}

function Format-Countdown([int]$ms) {
  if ($ms -lt 0) { $ms = 0 }
  $total = [int][Math]::Ceiling($ms / 1000.0)
  $m = [int][Math]::Floor($total / 60)
  $s = $total % 60
  return ('下次 {0:00}:{1:00}' -f $m, $s)
}

function Format-Eta($fc) {
  if ($null -eq $fc -or -not $fc.ok) { return '' }
  $resetClock = '--'
  if ($fc.resetAt) {
    try {
      $utc = ([datetime]'1970-01-01T00:00:00Z').AddMilliseconds([double]$fc.resetAt)
      $resetClock = $utc.ToLocalTime().ToString('HH:mm')
    } catch { }
  }
  if ($fc.status -eq 'exhausted') { return '已耗尽，' + $resetClock + ' 重置' }
  if ($fc.status -eq 'cutoff') { return '主对话已熔断' }
  if ($fc.learning -or $fc.status -eq 'learning') { return '本账号学习中' }
  $minutes = $fc.etaToCutoffMinutes
  if ($null -eq $minutes) { return '暂无用量' }
  if ($minutes -le 0) { return '已到熔断线' }
  $text = Format-Span ([double]$minutes)
  if ($fc.survivesUntilReset -eq $true) { return $text + '，撑到重置' }
  if ($fc.survivesUntilReset -eq $false) { return $text + '后到 ' + [string]$fc.cutoffPercent + '%' }
  return $text
}

function Format-Span([double]$minutes) {
  $total = [int][Math]::Round($minutes)
  if ($total -ge 60) {
    $h = [int][Math]::Floor($total / 60)
    $mm = $total % 60
    if ($mm -gt 0) { return ('' + $h + ' 小时 ' + $mm + ' 分') }
    return ('' + $h + ' 小时')
  }
  return ('' + $total + ' 分钟')
}

function Update-HoverModel {
  $m = $script:Model
  $d = Get-StatusCached
  if (-not $d) {
    $m.Online = $false
    $m.Badge = '未连接'
    $m.BadgeColor = [System.Drawing.Color]::FromArgb(251, 113, 133)
    $m.QuotaPercent = $null
    $m.MonthTotalPercent = $null
    $m.MonthCodePercent = $null
    $m.HitRate = $null
    $m.ActiveCount = 0
    $m.ActiveText = ''
    $m.Countdown = '待机中'
    $m.ResetLabel = '--'
    $m.SavedLabel = ''
    $m.EtaText = ''
    $wantPx = [int][Math]::Round($script:CardBaseHeight * $script:Scale)
    if ($card.Height -ne $wantPx) { $card.Size = New-Object System.Drawing.Size($card.Width, $wantPx) }
    $card.Invalidate()
    return
  }
  $m.Online = $true
  if ($d.paused) {
    $m.Badge = '已停止'
    $m.BadgeColor = [System.Drawing.Color]::FromArgb(245, 158, 11)
  } elseif ($d.quota.hardStopped) {
    $m.Badge = '已耗尽'
    $m.BadgeColor = [System.Drawing.Color]::FromArgb(251, 113, 133)
  } elseif ($d.gated) {
    $m.Badge = '熔断中'
    $m.BadgeColor = [System.Drawing.Color]::FromArgb(251, 113, 133)
  } else {
    $m.Badge = '运行中'
    $m.BadgeColor = [System.Drawing.Color]::FromArgb(0, 161, 255)
  }
  if ($null -ne $d.quota.usedPercent) { $m.QuotaPercent = [double]$d.quota.usedPercent } else { $m.QuotaPercent = $null }
  if ($null -ne $d.monthTotalPercent) { $m.MonthTotalPercent = [double]$d.monthTotalPercent } else { $m.MonthTotalPercent = $null }
  if ($null -ne $d.monthCodePercent) { $m.MonthCodePercent = [double]$d.monthCodePercent } else { $m.MonthCodePercent = $null }
  $wantHeight = $script:CardBaseHeight + ($(if ($null -ne $m.MonthTotalPercent) { 30 } else { 0 }))
  $wantPx = [int][Math]::Round($wantHeight * $script:Scale)
  if ($card.Height -ne $wantPx) { $card.Size = New-Object System.Drawing.Size($card.Width, $wantPx) }

  $flat = New-Object System.Collections.Generic.List[object]
  foreach ($s in @($d.sessions)) {
    if ($null -eq $s) { continue }
    $flat.Add($s)
    foreach ($c in @($s.children)) { if ($null -ne $c) { $flat.Add($c) } }
  }
  $active = @($flat | Where-Object { $_.hasSnapshot -and $_.warmEnabled -and $_.state -in @('tracking','warming') })
  $m.ActiveCount = $active.Count
  if ($null -ne $d.mainCacheHitRate) {
    $m.HitRate = [double]$d.mainCacheHitRate / 100.0
  } else { $m.HitRate = $null }

  $next = $null
  foreach ($s in $active) {
    if ($null -ne $s.nextHeartbeatAt) {
      $remain = [int64]$s.nextHeartbeatAt - [int64]$d.now
      $elapsed = ([datetime]::UtcNow - $script:StatusFetchedAt).TotalMilliseconds
      $remain = $remain - $elapsed
      if ($null -eq $next -or $remain -lt $next) { $next = $remain }
    }
  }
  $m.ActiveText = ''
  if ($d.paused) {
    $m.ActiveCount = 0
    $m.ActiveText = '已手动停止'
    $m.Countdown = '等待手动恢复'
    if ($d.persistence.state.error) { $m.Countdown = '状态保存失败' }
  } elseif ($d.quota.hardStopped) {
    $m.ActiveCount = 0
    $m.ActiveText = '额度耗尽已暂停'
    $m.Countdown = '额度耗尽已暂停'
  } elseif ($null -ne $next -and $active.Count -gt 0 -and $next -gt 0) {
    $m.Countdown = Format-Countdown ([int]$next)
  } elseif ($null -ne $next -and $active.Count -gt 0) {
    $m.Countdown = '即将心跳'
  } else { $m.Countdown = '待机中' }

  if ($d.quota.resetLabel) { $m.ResetLabel = [string]$d.quota.resetLabel } else { $m.ResetLabel = '--' }
  $m.EtaText = Format-Eta $d.forecast
  $saved = 0
  if ($d.totals -and $null -ne $d.totals.savedEstimate) { $saved = [double]$d.totals.savedEstimate }
  if ($saved -ge 1000) { $m.SavedLabel = '已省约 ' + [Math]::Round($saved / 1000, 1) + 'K' }
  elseif ($saved -gt 0) { $m.SavedLabel = '已省约 ' + [Math]::Round($saved) }
  else { $m.SavedLabel = '' }
  $card.Invalidate()
}

function Place-HoverCard([System.Drawing.Point]$cursor) {
  $screen = [System.Windows.Forms.Screen]::FromPoint($cursor)
  $wa = $screen.WorkingArea
  $bounds = $screen.Bounds
  $x = $cursor.X - [int]($card.Width / 2)
  if ($cursor.Y -lt $wa.Top) {
    $y = $wa.Top + 10
  } elseif ($wa.Left -gt $bounds.Left -and $cursor.X -lt $wa.Left) {
    $x = $wa.Left + 10
    $y = $cursor.Y - [int]($card.Height / 2)
  } elseif ($wa.Right -lt $bounds.Right -and $cursor.X -ge $wa.Right) {
    $x = $wa.Right - $card.Width - 10
    $y = $cursor.Y - [int]($card.Height / 2)
  } else {
    $y = $wa.Bottom - $card.Height - 10
  }
  if ($x -lt $bounds.Left + 8) { $x = $bounds.Left + 8 }
  if ($x + $card.Width -gt $bounds.Right - 8) { $x = $bounds.Right - 8 - $card.Width }
  if ($y -lt $bounds.Top + 8) { $y = $bounds.Top + 8 }
  if ($y + $card.Height -gt $bounds.Bottom - 8) { $y = $bounds.Bottom - 8 - $card.Height }
  $card.Location = New-Object System.Drawing.Point($x, $y)
}

$script:MenuActive = $false
$script:HoverBlockedUntil = [datetime]::MinValue
$script:WaitForLeave = $false
$hoverTimer = New-Object System.Windows.Forms.Timer
$hoverTimer.Interval = 250

function Test-HoverBlocked {
  return ($script:MenuActive -or $menu.Visible -or $patchMenu.DropDown.Visible -or
    $script:WaitForLeave -or [datetime]::UtcNow -lt $script:HoverBlockedUntil -or
    [System.Windows.Forms.Control]::MouseButtons -ne [System.Windows.Forms.MouseButtons]::None)
}

function Test-NearTrayAnchor {
  $cursor = [System.Windows.Forms.Cursor]::Position
  $radius = [int][Math]::Round(18 * $script:Scale)
  return ([Math]::Abs($cursor.X - $script:HoverAnchor.X) -le $radius -and
          [Math]::Abs($cursor.Y - $script:HoverAnchor.Y) -le $radius)
}

function Suspend-TrayHover {
  $hoverTimer.Stop()
  $script:WaitForLeave = $true
  $script:HoverBlockedUntil = [datetime]::UtcNow.AddMilliseconds(400)
  Hide-HoverCard
}

function Show-HoverCard {
  $hoverTimer.Stop()
  if ((Test-HoverBlocked) -or !(Test-NearTrayAnchor)) { return }
  Update-HoverModel
  # Status reads may pump Windows messages. Recheck before showing the topmost card.
  if ((Test-HoverBlocked) -or !(Test-NearTrayAnchor)) { return }
  Place-HoverCard $script:HoverAnchor
  if (-not $card.Visible) { $card.Show() }
  $script:CardVisible = $true
}

function Hide-HoverCard {
  if ($card.Visible) { $card.Hide() }
  $script:CardVisible = $false
}

function Test-CursorNearHover {
  $p = [System.Windows.Forms.Cursor]::Position
  $anchor = $script:HoverAnchor
  $scale = $script:Scale
  $half = [int][Math]::Round(16 * $scale)
  $screen = [System.Windows.Forms.Screen]::FromPoint($p)
  $onTaskbar = $p.Y -ge $screen.WorkingArea.Bottom -or $p.Y -lt $screen.WorkingArea.Top
  if ($onTaskbar -and [Math]::Abs($p.X - $anchor.X) -gt $half) { return $false }
  $zone = New-Object System.Drawing.Rectangle(($anchor.X - $half), ($anchor.Y - $half), ($half * 2), ($half * 2))
  if ($zone.Contains($p)) { return $true }
  $cb = $card.Bounds
  if ($cb.Contains($p)) { return $true }
  $bridgeHalf = [int][Math]::Round(16 * $scale)
  $top = [Math]::Min($cb.Bottom, $anchor.Y)
  $bottom = [Math]::Max($cb.Bottom, $anchor.Y)
  $bridge = New-Object System.Drawing.Rectangle(($anchor.X - $bridgeHalf), $top, ($bridgeHalf * 2), [Math]::Max(1, $bottom - $top))
  if ($bridge.Contains($p)) { return $true }
  return $false
}

$hideTimer = New-Object System.Windows.Forms.Timer
$hideTimer.Interval = 150
$hideTimer.add_Tick({
  if ($script:WaitForLeave -and !$script:MenuActive -and !(Test-NearTrayAnchor)) { $script:WaitForLeave = $false }
  if (-not $script:CardVisible) { return }
  if (-not (Test-CursorNearHover)) { Hide-HoverCard }
})
$hideTimer.Start()

$refreshTimer = New-Object System.Windows.Forms.Timer
$refreshTimer.Interval = 1000
$refreshTimer.add_Tick({
  Update-PatchTask
  if ($script:CardVisible -and !(Test-HoverBlocked)) { Update-HoverModel }
})
$refreshTimer.Start()

$hoverTimer.add_Tick({ Show-HoverCard })
$notify.add_MouseMove({
  if ($script:CardVisible -or (Test-HoverBlocked)) { return }
  $script:HoverAnchor = [System.Windows.Forms.Cursor]::Position
  if (!$hoverTimer.Enabled) { $hoverTimer.Start() }
})
$notify.add_MouseDown({
  $script:HoverAnchor = [System.Windows.Forms.Cursor]::Position
  Suspend-TrayHover
})
$menu.add_Opening({
  $script:MenuActive = $true
  $script:HoverAnchor = [System.Windows.Forms.Cursor]::Position
  Suspend-TrayHover
})
$menu.add_Closed({
  $script:MenuActive = $false
  Suspend-TrayHover
})

$trayClick = {
  param($sender, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    Hide-HoverCard
    Open-Console
  } elseif ($e.Button -eq [System.Windows.Forms.MouseButtons]::Right) {
    Hide-HoverCard
  }
}
$notify.add_MouseClick($trayClick)
$notify.add_MouseDoubleClick($trayClick)
$openItem.add_Click({ Hide-HoverCard; Open-Console })

$restartItem.add_Click({
  try {
    Stop-Proxy
    Start-Proxy
  } catch {
    [System.Windows.Forms.MessageBox]::Show('无法重启。请检查端口和配置，或使用前台模式查看原因。', '月之暖面 Keep Mi Warm') | Out-Null
  }
})

$exitItem.add_Click({
  Stop-Proxy
  Hide-HoverCard
  $notify.Visible = $false
  $notify.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

try {
  [System.Windows.Forms.Application]::Run()
} finally {
  Stop-Proxy
  $hoverTimer.Dispose()
  $hideTimer.Stop()
  $refreshTimer.Stop()
  $notify.Visible = $false
  $notify.Dispose()
  $card.Dispose()
  if ($script:HeaderImage) { $script:HeaderImage.Dispose(); $script:HeaderImage = $null }
  if ($mutex) { $mutex.ReleaseMutex(); $mutex.Dispose() }
}
