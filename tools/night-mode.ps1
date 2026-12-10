<#
.SYNOPSIS
  TimeMane 夜间免打扰：晚上自动休眠，早上自动唤醒。

.DESCRIPTION
  打铃日程都在白天（工作日 06:30 ~ 22:00），夜里没有铃，所以可以让电脑晚上休眠、
  早上自动醒来，既不吵也不亮。

  默认配置（可在下方「可修改」区域改）：
    · 周日 ~ 周四 22:10  自动休眠（打铃的前一天夜里）
    · 周一 ~ 周五 06:25  自动唤醒（比 06:30 起床铃早 5 分钟）
    · 唤醒后检查服务器，如果进程意外没了会自动拉起来

  用法：
    （管理员）powershell -NoProfile -ExecutionPolicy Bypass -File tools\night-mode.ps1
    （管理员）powershell -NoProfile -ExecutionPolicy Bypass -File tools\night-mode.ps1 -Off
    （普通用户，由唤醒任务自动调用）powershell -NoProfile -ExecutionPolicy Bypass -File tools\night-mode.ps1 -Wake
#>
param(
  [switch]$Off,
  [switch]$Wake
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
$OutputEncoding = [System.Text.Encoding]::UTF8

# ===== 可修改：休眠 / 唤醒 时间与星期 =====
$HibernateAt = '22:10'
$HibernateDays = @('Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday')  # 打铃前一天夜里休眠
$WakeAt = '06:25'
$WakeDays = @('Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday')      # 有铃的早上唤醒
# ===== 可修改结束 =====

$TaskHibernate = 'TimeMane-NightHibernate'
$TaskWake = 'TimeMane-MorningWake'
$ServerHealthUrl = 'http://127.0.0.1:8787/api/health'

function Test-Admin {
  try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    return $false
  }
}

function Wait-ServerAlive {
  param([int]$Attempts = 20, [int]$SleepMs = 800)
  for ($i = 0; $i -lt $Attempts; $i += 1) {
    try {
      $res = Invoke-RestMethod -Uri $ServerHealthUrl -TimeoutSec 2
      if ($res -and $res.ok) { return $true }
    } catch {
      # 还没起来，继续等
    }
    if ($i -lt ($Attempts - 1)) { Start-Sleep -Milliseconds $SleepMs }
  }
  return $false
}

function Start-ServerHidden {
  $vbs = Join-Path $PSScriptRoot 'start-hidden.vbs'
  if (-not (Test-Path -LiteralPath $vbs)) { return $false }
  Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + $vbs + '"') -WindowStyle Hidden | Out-Null
  return $true
}

function Invoke-Wake {
  # 休眠/睡眠会保留进程，唤醒后服务器一般原样继续；这里只做兜底：
  # 万一服务器进程不在了（崩溃、被结束），自动拉起后再退出。
  if (Wait-ServerAlive -Attempts 8) {
    Write-Host '[唤醒] 服务器已在运行'
    return 0
  }
  if (-not (Start-ServerHidden)) {
    Write-Host '[唤醒] 找不到 tools\start-hidden.vbs，无法自动启动服务器'
    return 1
  }
  if (Wait-ServerAlive -Attempts 20) {
    Write-Host '[唤醒] 服务器原本未运行，已自动启动'
    return 0
  }
  Write-Host '[唤醒] 服务器仍未就绪，请手动检查（tools\doctor.bat）'
  return 1
}

function Remove-NightTasks {
  $removed = 0
  foreach ($name in @($TaskHibernate, $TaskWake)) {
    $existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($existing) {
      Unregister-ScheduledTask -TaskName $name -Confirm:$false
      Write-Host ('  [已删除] ' + $name)
      $removed += 1
    } else {
      Write-Host ('  [不存在] ' + $name)
    }
  }
  Write-Host ''
  Write-Host ('[完成] 夜间模式已取消（删除了 ' + $removed + ' 个计划任务），电脑不会再自动休眠/唤醒。')
  Write-Host '       电源里「允许唤醒定时器」的开关保持原样，不影响日常使用。'
}

function Install-NightMode {
  Write-Host ''
  Write-Host '========================================'
  Write-Host '  TimeMane 夜间免打扰（自动休眠 / 唤醒）'
  Write-Host '========================================'
  Write-Host ''

  # 1) 确认系统支持并开启休眠
  powercfg /hibernate on 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Write-Host '[x] 打开「休眠」失败：这台电脑的系统不支持休眠（或已被策略禁用）。'
    Write-Host '    可以先手动试：powercfg /hibernate on（管理员）。拿不准就跳过夜间模式，改用手动开关机。'
    exit 1
  }
  Write-Host '[1/3] 休眠功能：已开启'

  # 2) 允许唤醒定时器（否则到点叫不醒电脑）
  powercfg /setacvalueindex SCHEME_CURRENT SUB_SLEEP RTCWAKE 1 2>$null | Out-Null
  powercfg /setdcvalueindex SCHEME_CURRENT SUB_SLEEP RTCWAKE 1 2>$null | Out-Null
  powercfg /setactive SCHEME_CURRENT 2>$null | Out-Null
  Write-Host '[2/3] 唤醒定时器：已允许'

  # 3) 注册两个计划任务
  $scriptPath = Join-Path $PSScriptRoot 'night-mode.ps1'
  $wakeArguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $scriptPath + '" -Wake'

  $hibernateAction = New-ScheduledTaskAction -Execute 'shutdown.exe' -Argument '/h'
  $hibernateTrigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek $HibernateDays -At $HibernateAt
  $hibernateSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskName $TaskHibernate -Action $hibernateAction -Trigger $hibernateTrigger `
    -Settings $hibernateSettings -Force `
    -Description 'TimeMane 夜间模式：到点自动休眠（打铃前一天夜里）' | Out-Null

  $wakeAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $wakeArguments
  $wakeTrigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek $WakeDays -At $WakeAt
  $wakeSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -WakeToRun
  Register-ScheduledTask -TaskName $TaskWake -Action $wakeAction -Trigger $wakeTrigger `
    -Settings $wakeSettings -Force `
    -Description 'TimeMane 夜间模式：早上自动唤醒，并确认服务器在运行' | Out-Null

  Write-Host '[3/3] 计划任务：已注册'
  Write-Host ''

  $nextHibernate = ''
  $nextWake = ''
  try { $nextHibernate = (Get-ScheduledTaskInfo -TaskName $TaskHibernate).NextRunTime } catch { }
  try { $nextWake = (Get-ScheduledTaskInfo -TaskName $TaskWake).NextRunTime } catch { }

  Write-Host '[完成] 夜间模式已启用：'
  Write-Host ('  · ' + (($HibernateDays | ForEach-Object { $_ }) -join '/') + ' ' + $HibernateAt + ' 自动休眠（风扇、灯光都停）')
  Write-Host ('  · ' + (($WakeDays | ForEach-Object { $_ }) -join '/') + ' ' + $WakeAt + ' 自动唤醒（比起床铃早，醒来后服务器自动续跑）')
  if ($nextHibernate) { Write-Host ('  · 下次休眠：' + $nextHibernate) }
  if ($nextWake) { Write-Host ('  · 下次唤醒：' + $nextWake) }
  Write-Host ''
  Write-Host '小提醒：'
  Write-Host '  · 晚上可以把显示器电源键关掉：声音走电脑板载声卡，不影响打铃。'
  Write-Host '  · 唤醒瞬间显示器可能亮一下，属于正常现象。'
  Write-Host '  · 只对「休眠」有效：如果电脑是关机/断电，到点叫不醒（那是 BIOS 定时开机的活）。'
  Write-Host '  · 改时间：用记事本编辑 tools\night-mode.ps1 顶部「可修改」区域，再以管理员身份运行一次。'
  Write-Host '  · 取消：双击 tools\night-mode.bat off，或管理员运行本脚本 -Off。'
}

if ($Wake) {
  exit (Invoke-Wake)
}

if (-not (Test-Admin)) {
  Write-Host '[x] 需要管理员权限：请右键 tools\night-mode.bat →「以管理员身份运行」。'
  exit 1
}

if ($Off) {
  Remove-NightTasks
  exit 0
}

Install-NightMode
exit 0
