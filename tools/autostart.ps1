# TimeMane 开机自启（当前用户登录时，后台静默启动，不弹黑窗口）
#
# 用法（一般双击对应的 .bat 即可）：
#   安装：tools\autostart.bat
#   卸载：tools\autostart-remove.bat
#   停止：tools\stop-server.bat
#   或手动：
#     powershell -NoProfile -ExecutionPolicy Bypass -File tools\autostart.ps1
#     powershell -NoProfile -ExecutionPolicy Bypass -File tools\autostart.ps1 -Status
#     powershell -NoProfile -ExecutionPolicy Bypass -File tools\autostart.ps1 -Remove
#     powershell -NoProfile -ExecutionPolicy Bypass -File tools\autostart.ps1 -Stop
#
# 为什么是「登录时」而不是「开机时」：
#   打铃要用服务器电脑的声卡出声，Windows 只有在「用户登录后的交互会话」里才有声音。
#   如果做成「不管用户是否登录都运行」的计划任务/服务，它跑在没有声卡的后台会话里，
#   日志会显示打铃成功，但电脑实际不响 —— 这正是很多「失效」的原因。
#   所以推荐：开机 → 自动登录 Windows → 启动文件夹里的快捷方式静默拉起服务器。

param(
  [switch]$Remove,
  [switch]$Status,
  [switch]$Stop
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$startupDir = [Environment]::GetFolderPath('Startup')
$shortcutPath = Join-Path $startupDir 'TimeMane 校园铃声中控台.lnk'
$launcher = Join-Path $root 'tools\start-hidden.vbs'
$port = '8787'
if ($env:PORT) { $port = [string]$env:PORT }
$logPath = Join-Path $root 'data\server.log'

function Write-Head([string]$text) {
  Write-Host ''
  Write-Host ('== ' + $text) -ForegroundColor Cyan
}

function Write-Ok([string]$text) {
  Write-Host ('  [OK]   ' + $text) -ForegroundColor Green
}

function Write-Warn([string]$text) {
  Write-Host ('  [注意] ' + $text) -ForegroundColor Yellow
}

function Write-Bad([string]$text) {
  Write-Host ('  [问题] ' + $text) -ForegroundColor Red
}

function Get-ServerHealth {
  try {
    return (Invoke-RestMethod -Uri ('http://127.0.0.1:' + $port + '/api/health') -TimeoutSec 2)
  } catch {
    return $null
  }
}

function Get-ShortcutInfo {
  if (-not (Test-Path $shortcutPath)) { return $null }
  $wsh = New-Object -ComObject WScript.Shell
  $sc = $wsh.CreateShortcut($shortcutPath)
  return [pscustomobject]@{
    TargetPath = $sc.TargetPath
    Arguments  = $sc.Arguments
    WorkingDir = $sc.WorkingDirectory
  }
}

function Stop-Server {
  Write-Head '停止 TimeMane 服务器'
  $conns = @()
  try {
    $conns = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
  } catch {
    $conns = @()
  }
  if (-not $conns.Count) {
    Write-Warn ('端口 ' + $port + ' 没有监听进程：服务器可能没在运行（或改过端口）')
    return
  }
  foreach ($conn in $conns) {
    $pidValue = $conn.OwningProcess
    try {
      Stop-Process -Id $pidValue -Force -ErrorAction Stop
      Write-Ok ('已停止进程 PID ' + $pidValue)
    } catch {
      Write-Bad ('无法停止进程 PID ' + $pidValue + '：' + $_.Exception.Message)
    }
  }
}

function Show-Status {
  Write-Head 'TimeMane 后台运行状态'
  $health = Get-ServerHealth
  if ($health) {
    Write-Ok ('服务器正在运行：v' + $health.version + '，端口 ' + $port)
  } else {
    Write-Warn ('服务器未运行（端口 ' + $port + ' 无响应）：双击 start-windows.bat 或运行 tools\autostart.bat 安装自启')
  }
  $lnk = Get-ShortcutInfo
  if ($lnk) {
    Write-Ok ('开机自启已安装：' + $shortcutPath)
    Write-Host ('         目标：' + $lnk.TargetPath + ' ' + $lnk.Arguments) -ForegroundColor DarkGray
  } else {
    Write-Warn '开机自启未安装：运行 tools\autostart.bat 安装'
  }
  if (Test-Path $logPath) {
    Write-Host ('         运行日志：' + $logPath) -ForegroundColor DarkGray
  }
}

function Install-Autostart {
  Write-Head '安装 TimeMane 开机自启'

  if (-not (Test-Path $launcher)) {
    Write-Bad ('缺少启动器：' + $launcher)
    Write-Host '         请确认程序文件完整（tools\start-hidden.vbs）' -ForegroundColor DarkGray
    return
  }

  # 优先使用 TimeMane.exe 自带的 Node.js 运行时（app\node\node.exe），其次才用系统安装的 node
  $bundledNode = Join-Path $root 'node\node.exe'
  if (Test-Path $bundledNode) {
    Write-Ok ('使用内置 Node.js：' + (& $bundledNode -v))
  } else {
    $node = Get-Command node -ErrorAction SilentlyContinue
    if (-not $node) {
      Write-Bad '没有找到 Node.js：请先安装 Node.js 20 以上版本，装完重开本窗口'
      Write-Host '         下载：https://nodejs.org/zh-cn' -ForegroundColor DarkGray
      return
    }
    Write-Ok ('Node.js 已安装：' + (node -v))
  }

  if (-not (Test-Path $startupDir)) {
    New-Item -ItemType Directory -Force -Path $startupDir | Out-Null
  }

  $wscriptPath = Join-Path $env:WINDIR 'System32\wscript.exe'
  $wsh = New-Object -ComObject WScript.Shell
  $sc = $wsh.CreateShortcut($shortcutPath)
  $sc.TargetPath = $wscriptPath
  $sc.Arguments = '"' + $launcher + '"'
  $sc.WorkingDirectory = $root
  $sc.WindowStyle = 7
  $sc.Description = 'TimeMane 校园铃声中控台（后台静默运行）'
  $sc.Save()
  Write-Ok ('已写入启动快捷方式：' + $shortcutPath)

  $health = Get-ServerHealth
  if ($health) {
    Write-Ok ('服务器当前已在运行（v' + $health.version + '），自启会在下次登录 Windows 时生效')
  } else {
    Write-Warn '服务器当前没有运行；自启要等下次登录 Windows 才启动，现在想用请双击 start-windows.bat'
  }

  Write-Head '还需要做两件事，否则仍可能「到点不响」'
  Write-Host '  1. Windows 自动登录（重启后不用手动输密码）' -ForegroundColor White
  Write-Host '     Win + R → 输入 netplwiz → 取消勾选「要使用本计算机，用户必须输入用户名和密码」→ 确定' -ForegroundColor DarkGray
  Write-Host '     （若看不到该勾选项，说明已启用自动登录/免密登录，可跳过）' -ForegroundColor DarkGray
  Write-Host '  2. 关闭自动睡眠（打铃时段电脑不能睡）' -ForegroundColor White
  Write-Host '     设置 → 系统 → 电源 → 屏幕和睡眠 → 「使设备进入睡眠状态」设为「从不」' -ForegroundColor DarkGray
  Write-Host '     或管理员命令行：powercfg /change standby-timeout-ac 0' -ForegroundColor DarkGray

  Write-Head '维护命令'
  Write-Host '  体检：tools\doctor.bat      查看状态：powershell -NoProfile -ExecutionPolicy Bypass -File tools\autostart.ps1 -Status' -ForegroundColor DarkGray
  Write-Host '  停止：tools\stop-server.bat  卸载自启：tools\autostart-remove.bat' -ForegroundColor DarkGray
  Write-Host ('  日志：' + $logPath) -ForegroundColor DarkGray
}

function Remove-Autostart {
  Write-Head '卸载 TimeMane 开机自启'
  if (Test-Path $shortcutPath) {
    Remove-Item -Force $shortcutPath
    Write-Ok '已删除启动快捷方式（下次登录不再自动启动）'
  } else {
    Write-Warn '没有找到启动快捷方式，本来就没装自启'
  }
  Write-Host '  注意：卸载自启不会停止当前正在运行的服务器；要停止请运行 tools\stop-server.bat' -ForegroundColor DarkGray
}

if ($Stop) {
  Stop-Server
  return
}

if ($Status) {
  Show-Status
  return
}

if ($Remove) {
  Remove-Autostart
  return
}

Install-Autostart
