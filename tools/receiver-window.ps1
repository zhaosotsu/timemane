# TimeMane 接收端窗口控制（由服务器在「摄像头直播开始/结束」时调用）
#
# 用法：
#   powershell -NoProfile -File tools\receiver-window.ps1 -Action show
#   powershell -NoProfile -File tools\receiver-window.ps1 -Action hide
#
# 接收端由 tools\receiver.ps1 以 kiosk（全屏）窗口启动并最小化；
# 直播开始时恢复窗口 → 全屏显示画面；直播结束后重新最小化 → 恢复桌面。
# 只处理标题含「TimeMane 接收端」的浏览器窗口；找不到窗口就静默退出。

param(
  [ValidateSet('show', 'hide')]
  [string]$Action = 'show',
  [string]$StateFile = ''
)

$ErrorActionPreference = 'SilentlyContinue'

try {
  Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class TimeManeWindow {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@
} catch {
  exit 0
}

$window = Get-Process -Name chrome, msedge -ErrorAction SilentlyContinue |
  Where-Object { $_.MainWindowTitle -like '*TimeMane 接收端*' } |
  Select-Object -First 1

if (-not $window -or $window.MainWindowHandle -eq 0) { exit 0 }
$handle = $window.MainWindowHandle

$state = ''
if ($StateFile -and (Test-Path $StateFile)) {
  $state = (Get-Content -Path $StateFile -Raw).Trim()
}

if ($Action -eq 'show') {
  if ([TimeManeWindow]::IsIconic($handle)) {
    [TimeManeWindow]::ShowWindow($handle, 9) | Out-Null   # SW_RESTORE：恢复为启动时的 kiosk 全屏
    [TimeManeWindow]::SetForegroundWindow($handle) | Out-Null
    if ($StateFile) { Set-Content -Path $StateFile -Value 'shown' -Encoding ascii }
  } else {
    [TimeManeWindow]::SetForegroundWindow($handle) | Out-Null
  }
} else {
  if ($state -eq 'shown' -and -not [TimeManeWindow]::IsIconic($handle)) {
    [TimeManeWindow]::ShowWindow($handle, 6) | Out-Null    # SW_MINIMIZE
  }
  if ($StateFile -and (Test-Path $StateFile)) {
    Remove-Item -Path $StateFile -Force
  }
}

exit 0
