param(
  [ValidateSet('status', 'screenshot', 'focus', 'keys', 'clipboard', 'open')]
  [string]$Action = 'status',
  [string]$OutputPath = '',
  [string]$Keys = '',
  [string]$Url = '',
  [string]$ClipboardText = '',
  [switch]$KeepRestored,
  [switch]$Probe
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class TdxUiNative {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
}
'@

if ($Probe) {
  # Structural self-test: compiles the P/Invoke assembly and loads the .NET
  # window assemblies without requiring a running TdxW. Verifiable in CI.
  $sentinel = [TdxUiNative]::IsWindowVisible([IntPtr]::Zero)
  @{
    ok = $true
    native = $true
    probe = 'user32-pinvoke'
    assemblies = @('System.Drawing', 'System.Windows.Forms')
    powershell = $PSVersionTable.PSVersion.ToString()
    sentinel = [bool]$sentinel
  } | ConvertTo-Json -Compress
  exit 0
}

function Get-TdxProcess {
  $p = Get-Process -Name TdxW -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if (-not $p) {
    $p = Get-Process -Name TdxW -ErrorAction SilentlyContinue | Select-Object -First 1
  }
  return $p
}

function Get-WindowTitle([IntPtr]$hWnd) {
  $len = [TdxUiNative]::GetWindowTextLength($hWnd)
  if ($len -le 0) { return '' }
  $sb = [System.Text.StringBuilder]::new($len + 2)
  [void][TdxUiNative]::GetWindowText($hWnd, $sb, $sb.Capacity)
  return $sb.ToString()
}

function Ensure-Restored([IntPtr]$hWnd) {
  $wasMinimized = [TdxUiNative]::IsIconic($hWnd)
  if ($wasMinimized) {
    [void][TdxUiNative]::ShowWindow($hWnd, 9)
    Start-Sleep -Milliseconds 550
  }
  return $wasMinimized
}

function Focus-Tdx([IntPtr]$hWnd) {
  [void][TdxUiNative]::ShowWindow($hWnd, 9)
  Start-Sleep -Milliseconds 200
  [void][TdxUiNative]::SetForegroundWindow($hWnd)
  Start-Sleep -Milliseconds 250
}

function Capture-Window([IntPtr]$hWnd, [string]$Path, [switch]$RestoreForCapture) {
  $wasMinimized = $false
  if ($RestoreForCapture -or [TdxUiNative]::IsIconic($hWnd)) {
    $wasMinimized = Ensure-Restored $hWnd
  }
  $rect = New-Object TdxUiNative+RECT
  if (-not [TdxUiNative]::GetWindowRect($hWnd, [ref]$rect)) { throw 'GetWindowRect failed' }
  $w = $rect.Right - $rect.Left
  $h = $rect.Bottom - $rect.Top
  if ($w -le 0 -or $h -le 0) { throw "invalid window size ${w}x${h}" }
  $bmp = New-Object System.Drawing.Bitmap($w, $h)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $mode = 'printwindow'
  try {
    $hdc = $g.GetHdc()
    try {
      $ok = [TdxUiNative]::PrintWindow($hWnd, $hdc, 2)
    } finally {
      $g.ReleaseHdc($hdc)
    }
    if (-not $ok) { throw 'PrintWindow returned false' }
    # Detect the common all-black PrintWindow failure and fall back to screen pixels.
    $sample = $bmp.GetPixel([Math]::Min(10, $w - 1), [Math]::Min(10, $h - 1))
    $sample2 = $bmp.GetPixel([Math]::Min([int]($w / 2), $w - 1), [Math]::Min([int]($h / 2), $h - 1))
    if (($sample.R + $sample.G + $sample.B + $sample2.R + $sample2.G + $sample2.B) -eq 0) {
      throw 'PrintWindow returned a black frame'
    }
  } catch {
    $mode = 'screen'
    $g.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bmp.Size)
  }
  $dir = Split-Path -Parent $Path
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $bmp.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose()
  $bmp.Dispose()
  if ($wasMinimized -and -not $KeepRestored) {
    [void][TdxUiNative]::ShowWindow($hWnd, 6)
  }
  return @{ path = $Path; width = $w; height = $h; mode = $mode; wasMinimized = $wasMinimized; remiminized = ($wasMinimized -and -not $KeepRestored) }
}

$proc = Get-TdxProcess
if (-not $proc) {
  @{ ok = $false; running = $false; error = 'TdxW.exe is not running' } | ConvertTo-Json -Compress
  exit 2
}
$hWnd = [IntPtr]$proc.MainWindowHandle
if ($hWnd -eq [IntPtr]::Zero) {
  @{ ok = $false; running = $true; error = 'TdxW.exe has no main window'; pid = $proc.Id } | ConvertTo-Json -Compress
  exit 3
}
[void][TdxUiNative]::SetProcessDPIAware()
$fg = [TdxUiNative]::GetForegroundWindow()
$foreground = $fg -eq $hWnd

switch ($Action) {
  'status' {
    $rect = New-Object TdxUiNative+RECT
    [void][TdxUiNative]::GetWindowRect($hWnd, [ref]$rect)
    @{
      ok = $true; running = $true; pid = $proc.Id; hwnd = $hWnd.ToInt64();
      title = Get-WindowTitle $hWnd; minimized = [TdxUiNative]::IsIconic($hWnd);
      foreground = $foreground; path = $proc.Path;
      version = $proc.MainModule.FileVersionInfo.FileVersion;
      rect = @{ left = $rect.Left; top = $rect.Top; right = $rect.Right; bottom = $rect.Bottom }
    } | ConvertTo-Json -Compress -Depth 5
  }
  'screenshot' {
    if (-not $OutputPath) { throw 'OutputPath is required' }
    $restore = -not $KeepRestored
    $info = Capture-Window $hWnd $OutputPath -RestoreForCapture:$restore
    @{ ok = $true; running = $true; pid = $proc.Id; hwnd = $hWnd.ToInt64(); title = Get-WindowTitle $hWnd; minimized = [TdxUiNative]::IsIconic($hWnd); foreground = ([TdxUiNative]::GetForegroundWindow() -eq $hWnd); screenshot = $info } | ConvertTo-Json -Compress -Depth 5
  }
  'focus' {
    $wasMinimized = [TdxUiNative]::IsIconic($hWnd)
    Focus-Tdx $hWnd
    @{ ok = $true; focused = $true; wasMinimized = $wasMinimized; title = Get-WindowTitle $hWnd } | ConvertTo-Json -Compress
  }
  'keys' {
    if (-not $Keys) { throw 'Keys is required' }
    if ($Keys.Length -gt 200) { throw 'Keys is too long' }
    $wasMinimized = [TdxUiNative]::IsIconic($hWnd)
    Focus-Tdx $hWnd
    $shell = New-Object -ComObject WScript.Shell
    $shell.SendKeys($Keys)
    Start-Sleep -Milliseconds 450
    if ($wasMinimized -and -not $KeepRestored) {
      [void][TdxUiNative]::ShowWindow($hWnd, 6)
    }
    @{ ok = $true; sent = $Keys; wasMinimized = $wasMinimized; title = Get-WindowTitle $hWnd } | ConvertTo-Json -Compress
  }
  'clipboard' {
    if ($ClipboardText) {
      Set-Clipboard -Value $ClipboardText
      @{ ok = $true; action = 'set'; length = $ClipboardText.Length } | ConvertTo-Json -Compress
    } else {
      $text = Get-Clipboard -Raw -ErrorAction SilentlyContinue
      if ($null -eq $text) { $text = '' }
      @{ ok = $true; action = 'get'; text = $text; length = $text.Length } | ConvertTo-Json -Compress -Depth 3
    }
  }
  'open' {
    if (-not $Url) { throw 'Url is required' }
    if ($Url -match '^https?://') {
      Start-Process $Url | Out-Null
      @{ ok = $true; opened = $Url; target = 'default-browser' } | ConvertTo-Json -Compress
    } else {
      throw 'Only http(s) URLs are accepted by this helper'
    }
  }
}
