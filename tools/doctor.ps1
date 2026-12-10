# TimeMane 电脑打铃体检（只读检查，不改任何设置）
#
# 用途：只用电脑声卡打铃时，一键检查「会不会到点不响」的常见原因：
#   1. 服务器有没有在运行、版本、端口
#   2. 开机自启有没有装、有没有配自动登录
#   3. 电脑会不会自动睡眠 / 休眠
#   4. 声卡与音频服务是否正常
#   5. 本机声卡兜底是否开启、有没有可用音箱
#   6. 最近日志里有没有打铃失败 / 跳过
#   7. 磁盘空间、HTTPS 证书（可选）、运行日志
#
# 用法（一般双击 tools\doctor.bat）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\doctor.ps1

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

$root = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $root 'data'
if ($env:DATA_DIR) { $dataDir = $env:DATA_DIR }
$stateFile = Join-Path $dataDir 'state.json'
$logFile = Join-Path $dataDir 'server.log'
$port = '8787'
if ($env:PORT) { $port = [string]$env:PORT }

$script:problems = @()
$script:warnings = @()

function Write-Head([string]$text) {
  Write-Host ''
  Write-Host ('== ' + $text) -ForegroundColor Cyan
}

function Write-Ok([string]$text) {
  Write-Host ('  [OK]   ' + $text) -ForegroundColor Green
}

function Write-Warn([string]$text, [string]$hint) {
  Write-Host ('  [注意] ' + $text) -ForegroundColor Yellow
  if ($hint) { Write-Host ('         ' + $hint) -ForegroundColor DarkGray }
  $script:warnings += $text
}

function Write-Bad([string]$text, [string]$hint) {
  Write-Host ('  [问题] ' + $text) -ForegroundColor Red
  if ($hint) { Write-Host ('         ' + $hint) -ForegroundColor DarkGray }
  $script:problems += $text
}

function Write-Info([string]$text) {
  Write-Host ('         ' + $text) -ForegroundColor DarkGray
}

function Get-PowerAcSeconds([string]$subGroup, [string]$setting) {
  try {
    $lines = & powercfg /query SCHEME_CURRENT $subGroup $setting 2>$null
  } catch {
    return $null
  }
  if (-not $lines) { return $null }
  foreach ($line in $lines) {
    if ($line -match '交流|AC') {
      $m = [regex]::Match($line, '0x([0-9a-fA-F]+)')
      if ($m.Success) {
        return [Convert]::ToInt32($m.Groups[1].Value, 16)
      }
    }
  }
  return $null
}

function Format-Seconds([int]$seconds) {
  if ($seconds -le 0) { return '从不' }
  if ($seconds -lt 60) { return ($seconds.ToString() + ' 秒') }
  return (([math]::Round($seconds / 60)).ToString() + ' 分钟')
}

# ----------------------------------------------------------------- 1. 环境
Write-Head '1. 运行环境'
$bundledNode = Join-Path $root 'node\node.exe'
$nodeVersion = ''
try {
  if (Test-Path $bundledNode) {
    $nodeVersion = (& $bundledNode -v)
  } else {
    $nodeVersion = (node -v)
  }
} catch {
  $nodeVersion = ''
}
if ($nodeVersion) {
  $major = 0
  $m = [regex]::Match($nodeVersion, 'v(\d+)')
  if ($m.Success) { $major = [int]$m.Groups[1].Value }
  $nodeLabel = if (Test-Path $bundledNode) { '（TimeMane 内置运行时）' } else { '' }
  if ($major -ge 20) {
    Write-Ok ('Node.js ' + $nodeVersion + $nodeLabel)
  } else {
    Write-Bad ('Node.js 版本过低：' + $nodeVersion + '（需要 20 以上）') '请升级 Node.js：https://nodejs.org/zh-cn'
  }
} else {
  Write-Bad '没有找到 Node.js（命令 node 不可用，也没有内置运行时）' '请安装 Node.js 20 以上版本，或改用 TimeMane.exe（内置运行时）'
}

if (Test-Path (Join-Path $root 'src\server.js')) {
  Write-Ok ('程序目录：' + $root)
} else {
  Write-Bad '当前目录不像 TimeMane 程序目录（缺少 src\server.js）' '请把 doctor.bat 放在项目的 tools\ 目录里运行'
}

try {
  $boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime
  $up = (Get-Date) - $boot
  Write-Ok ('电脑已开机 ' + [int]$up.TotalHours + ' 小时 ' + $up.Minutes + ' 分钟（上次启动：' + $boot.ToString('yyyy-MM-dd HH:mm') + '）')
} catch {
  Write-Info '无法读取系统启动时间'
}

# ----------------------------------------------------------------- 2. 服务器
Write-Head '2. 中控服务器'
$health = $null
try {
  $health = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $port + '/api/health') -TimeoutSec 3
} catch {
  $health = $null
}
if ($health) {
  Write-Ok ('正在运行：v' + $health.version + '，端口 ' + $port)
  if ($health.uptimeMs) {
    Write-Info ('已连续运行 ' + [math]::Round($health.uptimeMs / 60000) + ' 分钟')
  }
} else {
  Write-Bad ('服务器没有在运行（端口 ' + $port + ' 无响应）') '双击 start-windows.bat 启动；要重启后自动启动请运行 tools\autostart.bat'
}

$lnkPath = Join-Path ([Environment]::GetFolderPath('Startup')) 'TimeMane 校园铃声中控台.lnk'
if (Test-Path $lnkPath) {
  Write-Ok '开机自启已安装（当前用户登录时启动）'
  try {
    $wsh = New-Object -ComObject WScript.Shell
    $sc = $wsh.CreateShortcut($lnkPath)
    $launcherOk = Test-Path (Join-Path $root 'tools\start-hidden.vbs')
    if ($launcherOk) {
      Write-Info ('启动目标：' + $sc.Arguments)
    } else {
      Write-Bad '自启快捷方式存在，但 tools\start-hidden.vbs 不见了' '请重新运行 tools\autostart.bat'
    }
  } catch {
    Write-Info '无法读取自启快捷方式详情'
  }
} else {
  Write-Warn '开机自启未安装' '重启电脑后服务器不会自己起来 → 运行 tools\autostart.bat 安装'
}

try {
  $winlogon = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon' -ErrorAction Stop
  $auto = [string]$winlogon.AutoAdminLogon
  if ($auto -eq '1') {
    Write-Ok '已配置 Windows 自动登录（重启后无需手动输密码）'
  } else {
    Write-Warn '没有配置自动登录：重启/断电后停在登录界面时，服务器不会启动' 'Win + R → netplwiz → 取消「要使用本计算机，用户必须输入用户名和密码」（家用电脑才建议这样设）'
  }
} catch {
  Write-Info '无法读取自动登录设置（不影响手动使用）'
}

# ----------------------------------------------------------------- 3. 电源
Write-Head '3. 电源与睡眠（最常见的「到点不响」原因）'
$standby = Get-PowerAcSeconds 'SUB_SLEEP' 'STANDBYIDLE'
if ($null -eq $standby) {
  Write-Info '无法读取睡眠设置，请手动确认：设置 → 系统 → 电源 → 屏幕和睡眠'
} elseif ($standby -le 0) {
  Write-Ok '接通电源时不会自动睡眠'
} else {
  Write-Bad ('接通电源 ' + (Format-Seconds $standby) + '后自动睡眠：睡眠期间到点的铃声不会响') '双击 tools\fix-sleep.bat（会弹 UAC）；或 设置 → 系统 → 电源 → 屏幕和睡眠 → 睡眠设为「从不」，或管理员命令：powercfg /change standby-timeout-ac 0'
}

$hibernate = Get-PowerAcSeconds 'SUB_SLEEP' 'HIBERNATEIDLE'
if ($null -ne $hibernate) {
  if ($hibernate -le 0) {
    Write-Ok '不会自动休眠'
  } else {
    Write-Bad ('接通电源 ' + (Format-Seconds $hibernate) + '后自动休眠') '双击 tools\fix-sleep.bat；或管理员命令：powercfg /change hibernate-timeout-ac 0'
  }
}

Write-Info '屏幕关闭、锁屏都不影响打铃；只有「睡眠/休眠/关机」会让铃声停掉'

# ----------------------------------------------------------------- 4. 声音
Write-Head '4. 声音输出'
$audiosrv = Get-Service -Name Audiosrv -ErrorAction SilentlyContinue
if ($audiosrv -and $audiosrv.Status -eq 'Running') {
  Write-Ok 'Windows 音频服务 Audiosrv 正在运行'
} else {
  Write-Bad 'Windows 音频服务没有运行' 'Win + R → services.msc → 找到 Windows Audio → 启动，并设为自动'
}
try {
  $devices = @(Get-CimInstance Win32_SoundDevice -ErrorAction Stop)
  if ($devices.Count -gt 0) {
    Write-Ok ('系统识别到 ' + $devices.Count + ' 个声音设备')
    foreach ($dev in $devices) { Write-Info ($dev.Name + '（' + $dev.Status + '）') }
  } else {
    Write-Bad '系统没有识别到任何声音设备' '检查音箱/耳机是否插好；设备管理器里看声卡驱动是否正常'
  }
} catch {
  Write-Info '无法枚举声音设备'
}
Write-Info '请到「设置 → 播放与模式 → 测试本机出声」确认真能响（这是服务器声卡，不是浏览器试听）'

# ----------------------------------------------------------------- 5. 打铃配置
Write-Head '5. 打铃配置（data\state.json）'
$settings = $null
$speakerCount = 0
$scheduleCount = 0
if (Test-Path $stateFile) {
  try {
    $state = Get-Content $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $settings = $state.settings
    if ($state.speakers) { $speakerCount = @($state.speakers).Count }
    if ($state.schedules) { $scheduleCount = @($state.schedules).Count }
    Write-Ok ('数据文件正常：' + $scheduleCount + ' 条日程、' + $speakerCount + ' 个音箱')
  } catch {
    Write-Bad ('数据文件读不出来：' + $_.Exception.Message) '先停止服务器，检查 data\state.json 是否被改坏；可从「设置 → 导入备份」恢复'
  }
} else {
  Write-Warn ('还没有数据文件（' + $stateFile + '）') '第一次使用先双击 start-windows.bat 启动一次'
}

if ($settings) {
  if ($settings.muteAll) {
    Write-Warn '「全局静音」开着：到点只记日志不发声' '设置 → 播放与模式 → 关闭全局静音'
  } else {
    Write-Ok '全局静音未开启'
  }
  if ($settings.dryRun) {
    Write-Warn '「模拟模式」开着：到点完全不发声' '设置 → 播放与模式 → 关闭模拟模式'
  } else {
    Write-Ok '模拟模式未开启'
  }
  if ($speakerCount -eq 0) {
    if ($settings.localFallback) {
      Write-Ok '没有音箱，且「本机声卡兜底」已开启 → 到点会从电脑声卡播放'
    } else {
      Write-Bad '没有音箱，又没有开启「本机声卡兜底」→ 到点不会响' '设置 → 播放与模式 → 打开「本机声卡兜底」'
    }
  } else {
    Write-Info ('已添加 ' + $speakerCount + ' 个音箱（本机兜底：' + [string]$settings.localFallback + '）')
  }
}

# ----------------------------------------------------------------- 6. 最近日志
Write-Head '6. 最近的打铃记录'
if ($health) {
  try {
    $logs = @((Invoke-RestMethod -Uri ('http://127.0.0.1:' + $port + '/api/logs?limit=60') -TimeoutSec 4).logs)
    if ($logs.Count -eq 0) {
      Write-Info '还没有打铃记录'
    } else {
      $bad = @($logs | Where-Object { $_.result -eq 'fail' -or $_.result -eq 'skip' })
      if ($bad.Count -eq 0) {
        Write-Ok ('最近 ' + $logs.Count + ' 条记录都正常（最早 ' + $logs[$logs.Count - 1].at + '）')
      } else {
        Write-Warn ('最近 ' + $logs.Count + ' 条里有 ' + $bad.Count + ' 条失败/跳过') '到「日志」页筛选「错误」查看原因；本机声卡播放失败常见于音频服务异常或没有声卡'
        $i = 0
        foreach ($item in $bad) {
          if ($i -ge 3) { break }
          $when = [string]$item.at
          try { $when = ([datetime]::Parse($item.at)).ToLocalTime().ToString('MM-dd HH:mm') } catch {}
          Write-Info ($when + ' · ' + $item.title + ' · ' + $item.result)
          $i = $i + 1
        }
      }
    }
  } catch {
    Write-Info '无法读取日志（如果设置了 PIN，请用浏览器打开中控台查看「日志」页）'
  }
} else {
  Write-Info '服务器未运行，跳过日志检查'
}

# ----------------------------------------------------------------- 7. 其他
Write-Head '7. 其他'
try {
  $driveLetter = [System.IO.Path]::GetPathRoot($dataDir).TrimEnd('\')
  $drive = Get-PSDrive -Name $driveLetter.TrimEnd(':') -ErrorAction Stop
  $freeMb = [math]::Round($drive.Free / 1MB)
  if ($freeMb -lt 200) {
    Write-Warn ('数据盘剩余空间偏小：' + $freeMb + ' MB') '建议清理磁盘，避免无法保存数据/上传铃声'
  } else {
    Write-Ok ('数据盘剩余空间：' + $freeMb + ' MB')
  }
} catch {
  Write-Info '无法读取磁盘剩余空间'
}

if (Test-Path (Join-Path $dataDir 'certs\server.pfx')) {
  Write-Ok 'HTTPS 证书已生成（手机喊话可用）'
} else {
  Write-Info '没有 HTTPS 证书：手机喊话需要，先运行 tools\make-cert.bat（只用电脑打铃不需要）'
}

if (Test-Path $logFile) {
  Write-Ok ('后台运行日志：' + $logFile)
  try {
    $tail = @(Get-Content $logFile -Tail 6 -Encoding UTF8)
    foreach ($line in $tail) { Write-Info $line }
  } catch {}
} else {
  Write-Info '还没有 data\server.log（用 tools\autostart.bat 后台启动后会生成）'
}

# ----------------------------------------------------------------- 总结
Write-Head '体检结果'
if ($script:problems.Count -eq 0 -and $script:warnings.Count -eq 0) {
  Write-Host '  一切正常：电脑会到点自己响铃。' -ForegroundColor Green
} else {
  if ($script:problems.Count -gt 0) {
    Write-Host ('  发现 ' + $script:problems.Count + ' 个会导致不响的问题：') -ForegroundColor Red
    foreach ($p in $script:problems) { Write-Host ('    - ' + $p) -ForegroundColor Red }
  }
  if ($script:warnings.Count -gt 0) {
    Write-Host ('  有 ' + $script:warnings.Count + ' 个风险项（不一定不响，但建议处理）：') -ForegroundColor Yellow
    foreach ($w in $script:warnings) { Write-Host ('    - ' + $w) -ForegroundColor Yellow }
  }
  Write-Host ''
  Write-Host '  常用修复命令：' -ForegroundColor White
  Write-Host '    安装开机自启：tools\autostart.bat' -ForegroundColor DarkGray
  Write-Host '    关闭自动睡眠：tools\fix-sleep.bat（弹 UAC，点「是」）' -ForegroundColor DarkGray
  Write-Host '    测试电脑出声：总览页「测试本机出声」或 设置 → 播放与模式' -ForegroundColor DarkGray
  Write-Host '    详细说明：docs\pc-only.md' -ForegroundColor DarkGray
}
Write-Host ''
