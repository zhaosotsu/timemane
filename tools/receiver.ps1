# TimeMane 电脑接收端启动器 / 开机自启安装器（Windows）
#
# 作用：用 Chrome / Edge 的 kiosk（全屏无边框）窗口打开「接收端」页面，启动后最小化常驻。
#       - 手机喊话：直接从这台电脑的扬声器出声（浏览器带 --autoplay-policy=no-user-gesture-required，无需点击）
#       - 手机摄像头直播：服务器会把接收端窗口恢复成全屏（tools\receiver-window.ps1）
#
# 用法（一般双击下面的 .bat 即可）：
#   tools\receiver-autostart.bat   安装开机自启并立即启动（推荐，装一次即可）
#   tools\receiver-start.bat       立即启动（隐藏、最小化）
#   tools\receiver-stop.bat        停止接收端
#   tools\receiver-autostart-remove.bat  取消开机自启并停止
#   或手动：
#     powershell -NoProfile -ExecutionPolicy Bypass -File tools\receiver.ps1 -Status
#     powershell -NoProfile -ExecutionPolicy Bypass -File tools\receiver.ps1 -Install
#     powershell -NoProfile -ExecutionPolicy Bypass -File tools\receiver.ps1 -Remove
#     powershell -NoProfile -ExecutionPolicy Bypass -File tools\receiver.ps1 -Stop

param(
  [switch]$Install,
  [switch]$Remove,
  [switch]$Stop,
  [switch]$Status,
  [int]$Port = 0
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $root 'data'
$logFile = Join-Path $dataDir 'receiver.log'
$stateFile = Join-Path $dataDir 'receiver-window.state'
$stopFile = Join-Path $dataDir 'receiver.stop'
$profileDir = Join-Path $env:LOCALAPPDATA 'TimeManeReceiver'
$profilePath = Join-Path $profileDir 'profile'
$startupDir = [Environment]::GetFolderPath('Startup')
$shortcutPath = Join-Path $startupDir 'TimeMane 接收端.lnk'
$titleMatch = '*TimeMane 接收端*'
$portValue = if ($Port -gt 0) { $Port } elseif ($env:PORT) { [int]$env:PORT } else { 8787 }
$receiverUrl = 'http://127.0.0.1:' + $portValue + '/player.html?auto=1'

function Write-Log([string]$text) {
  try {
    if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Force -Path $dataDir | Out-Null }
    $line = '[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $text
    Add-Content -Path $logFile -Value $line -Encoding utf8
    try {
      $info = Get-Item $logFile -ErrorAction SilentlyContinue
      if ($info -and $info.Length -gt 400KB) {
        $tail = Get-Content -Path $logFile -Tail 300 -ErrorAction SilentlyContinue
        Set-Content -Path $logFile -Value $tail -Encoding utf8
      }
    } catch { }
  } catch { }
}

function Find-Browser {
  $candidates = @()
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe') }
  if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe') }
  if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe') }
  if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe') }
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe') }
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path $candidate)) { return $candidate }
  }
  return $null
}

function Get-ReceiverProcesses {
  try {
    $list = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe' or Name='msedge.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and $_.CommandLine.Contains($profileDir) })
    return $list
  } catch {
    return @()
  }
}

function Test-ReceiverRunning {
  return ((Get-ReceiverProcesses).Count -gt 0)
}

function Find-ReceiverWindow {
  $pids = @()
  try { $pids = @((Get-ReceiverProcesses).ProcessId) } catch { $pids = @() }
  foreach ($processId in $pids) {
    $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
    if ($process -and $process.MainWindowHandle -ne 0) { return $process }
  }
  # 兜底：按窗口标题找（只在接收端进程存在时使用，避免误伤用户自己的浏览器窗口）
  if ($pids.Count -gt 0) {
    $byTitle = Get-Process -Name chrome, msedge -ErrorAction SilentlyContinue |
      Where-Object { $_.MainWindowTitle -like $titleMatch } |
      Select-Object -First 1
    if ($byTitle -and $byTitle.MainWindowHandle -ne 0) { return $byTitle }
  }
  return $null
}

function Stop-Receiver {
  foreach ($process in (Get-ReceiverProcesses)) {
    if ($process.ProcessId -ne $PID) {
      & taskkill /PID $process.ProcessId /T /F 2>$null | Out-Null
    }
  }
  try {
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and $_.CommandLine -like '*receiver.ps1*' -and $_.ProcessId -ne $PID } |
      ForEach-Object { & taskkill /PID $_.ProcessId /T /F 2>$null | Out-Null }
  } catch { }
  if (Test-Path $stateFile) { Remove-Item -Path $stateFile -Force -ErrorAction SilentlyContinue }
  if (Test-Path $stopFile) { Remove-Item -Path $stopFile -Force -ErrorAction SilentlyContinue }
  Write-Log '接收端已停止'
}

function Minimize-ReceiverWindow {
  param($window)
  if (-not $window -or $window.MainWindowHandle -eq 0) { return }
  try {
    Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class TimeManeReceiverLauncher {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@
  } catch { }
  try { [TimeManeReceiverLauncher]::ShowWindow($window.MainWindowHandle, 6) | Out-Null } catch { }
}

function Start-Receiver {
  if (Test-ReceiverRunning) {
    Write-Log '接收端已在运行，跳过重复启动'
    return $true
  }
  $browser = Find-Browser
  if (-not $browser) {
    Write-Log '未找到 Chrome 或 Edge，无法启动接收端'
    return $false
  }
  if (-not (Test-Path $profilePath)) { New-Item -ItemType Directory -Force -Path $profilePath | Out-Null }
  $arguments = @(
    '--kiosk',
    ('--user-data-dir="' + $profilePath + '"'),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-session-crashed-bubble',
    '--disable-infobars',
    $receiverUrl
  )
  try {
    Start-Process -FilePath $browser -ArgumentList $arguments | Out-Null
  } catch {
    Write-Log ('启动浏览器失败：' + $_.Exception.Message)
    return $false
  }
  # 等窗口出现后最小化：kiosk 窗口被恢复时仍是全屏，直播开始时由服务器恢复
  $deadline = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $deadline) {
    $window = Find-ReceiverWindow
    if ($window) {
      Start-Sleep -Milliseconds 800
      Minimize-ReceiverWindow -window $window
      Write-Log ('接收端已启动：' + $browser)
      return $true
    }
    Start-Sleep -Milliseconds 400
  }
  Write-Log '接收端浏览器已启动，但没有找到窗口（可能被浏览器策略拦截）'
  return $false
}

function Install-Autostart {
  $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($shortcutPath)
  $shortcut.TargetPath = $powershell
  $shortcut.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + (Join-Path $PSScriptRoot 'receiver.ps1') + '"'
  $shortcut.WorkingDirectory = $root
  $shortcut.WindowStyle = 7
  $shortcut.Description = 'TimeMane 电脑接收端：登录后自动接收手机喊话与摄像头直播'
  $shortcut.Save()
  Write-Host ('  已安装开机自启：' + $shortcutPath) -ForegroundColor Green
  Write-Log '已安装开机自启'
}

function Remove-Autostart {
  if (Test-Path $shortcutPath) {
    Remove-Item -Path $shortcutPath -Force
    Write-Host '  已移除开机自启' -ForegroundColor Green
    Write-Log '已移除开机自启'
  } else {
    Write-Host '  未安装开机自启（无需移除）' -ForegroundColor Yellow
  }
}

function Show-Status {
  Write-Host ''
  Write-Host '== TimeMane 电脑接收端 ==' -ForegroundColor Cyan
  if (Test-ReceiverRunning) {
    Write-Host ('  运行中：浏览器进程 ' + (Get-ReceiverProcesses).Count + ' 个') -ForegroundColor Green
  } else {
    Write-Host '  未运行' -ForegroundColor Yellow
  }
  $window = Find-ReceiverWindow
  if ($window) { Write-Host ('  窗口：' + $window.MainWindowTitle) }
  if (Test-Path $shortcutPath) {
    Write-Host '  开机自启：已安装' -ForegroundColor Green
  } else {
    Write-Host '  开机自启：未安装（可双击 tools\receiver-autostart.bat）' -ForegroundColor Yellow
  }
  Write-Host ('  接收端地址：' + $receiverUrl)
  Write-Host ('  日志：' + $logFile)
  Write-Host ''
}

function Invoke-Supervisor {
  Write-Log '接收端守护进程启动'
  while ($true) {
    if (Test-Path $stopFile) {
      Write-Log '检测到停止标记，守护进程退出'
      Remove-Item -Path $stopFile -Force -ErrorAction SilentlyContinue
      return
    }
    if (-not (Test-ReceiverRunning)) {
      Start-Receiver | Out-Null
    }
    Start-Sleep -Seconds 8
  }
}

# ---------------- 主流程 ----------------

if ($Install) {
  Install-Autostart
  Start-Receiver | Out-Null
  Write-Host ''
  Write-Host '完成：以后登录 Windows 会自动启动接收端（窗口最小化，不打扰日常使用）。' -ForegroundColor Green
  Write-Host '手机喊话的声音会直接从这台电脑的扬声器出来；手机摄像头直播开始时自动全屏播放。'
  Write-Host '停止：双击 tools\receiver-stop.bat；取消开机自启：tools\receiver-autostart-remove.bat'
  exit 0
}

if ($Remove) {
  Remove-Autostart
  Stop-Receiver
  Write-Host '已取消开机自启并停止接收端。' -ForegroundColor Green
  exit 0
}

if ($Stop) {
  Stop-Receiver
  Write-Host '接收端已停止。' -ForegroundColor Green
  exit 0
}

if ($Status) {
  Show-Status
  exit 0
}

# 默认：启动并常驻守护（浏览器退出后自动重启）
$existing = @()
try {
  $existing = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -like '*receiver.ps1*' -and $_.ProcessId -ne $PID })
} catch { $existing = @() }
if ($existing.Count -gt 0) {
  Write-Log '已有守护进程在运行，本次启动忽略'
  exit 0
}

Start-Receiver | Out-Null
Invoke-Supervisor
