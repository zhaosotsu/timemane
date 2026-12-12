# TimeMane 开启 Windows 自动登录（无人值守开机也能响铃的第一步）
#
# Windows 的限制：电脑停在「登录界面」时还没有用户会话，任何程序（包括 TimeMane）
# 都不能通过声卡放声音。所以「未登录也响」的标准做法是：
#   开机 → Windows 自动登录进桌面（不需要人输密码）→ 自启的服务器/接收端起跑 → 到点响铃。
#
# 用法：双击 tools\enable-auto-login.bat（会弹 UAC，点「是」）。
# 本脚本需要你在本机输入一次自己的 Windows / Microsoft 账户密码，
# 密码只交给 Windows 保存，不会出现在命令行或本脚本里。
#
# 取消自动登录：再次运行 netplwiz，把「要使用本计算机，用户必须输入用户名和密码」勾回来。

param()

$ErrorActionPreference = 'Stop'

$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host '需要管理员权限，正在请求提升（请在弹窗点「是」）…'
  Start-Process -FilePath powershell.exe -Verb RunAs -ArgumentList @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath
  )
  exit 0
}

function Write-Ok([string]$text) { Write-Host ('  [OK]   ' + $text) -ForegroundColor Green }
function Write-Warn([string]$text) { Write-Host ('  [注意] ' + $text) -ForegroundColor Yellow }
function Write-Head([string]$text) { Write-Host ''; Write-Host ('== ' + $text) -ForegroundColor Cyan }

Write-Host '========================================'
Write-Host '  TimeMane：开启 Windows 自动登录'
Write-Host '========================================'

Write-Head '1. 让「自动登录」选项显示出来'
# Windows 10 22H2 / Windows 11 默认把 netplwiz 里的「必须输入用户名和密码」复选框藏起来，
# 把该值改成 0 才能看到（仅影响登录方式，不改密码）。
$passwordLessKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device'
try {
  if (Test-Path $passwordLessKey) {
    Set-ItemProperty -Path $passwordLessKey -Name 'DevicePasswordLessBuildVersion' -Value 0 -Type DWord
    Write-Ok '已允许在登录界面使用密码登录并显示自动登录选项'
  } else {
    Write-Ok '系统无需额外设置'
  }
} catch {
  Write-Warn ('设置失败：' + $_.Exception.Message)
}

Write-Head '2. 在打开的用户账户窗口里完成设置'
Write-Host '  接下来会弹出「用户账户（netplwiz）」窗口：'
Write-Host '    1) 取消勾选「要使用本计算机，用户必须输入用户名和密码」'
Write-Host '    2) 点「应用」'
Write-Host '    3) 输入你的 Windows / Microsoft 账户密码（注意：不是开机 PIN）'
Write-Host '    4) 点「确定」保存，然后关闭窗口'
Write-Host ''
Write-Warn '如果输密码后提示「用户名或密码不正确」：先到 设置 → 账户 → 登录选项，'
Write-Warn '关闭「需要通过 Windows Hello 登录 Microsoft 账户」，再运行一次本脚本。'
Write-Host ''
Read-Host '准备好后按回车打开用户账户窗口（输入后按回车，这里不会显示密码）'
Start-Process -FilePath 'netplwiz.exe' | Out-Null

Write-Head '3. 检查结果'
$winlogon = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon' -ErrorAction SilentlyContinue
$auto = [string]$winlogon.AutoAdminLogon
$user = [string]$winlogon.DefaultUserName
if ($auto -eq '1' -and $user) {
  Write-Ok ('自动登录已开启，账户：' + $user)
  Write-Host ''
  Write-Host '  之后开机会自动进入桌面（不用输密码），TimeMane 会随登录自启，到点正常响铃。'
  Write-Host '  休眠唤醒本来就保持登录状态，不受影响。'
} else {
  Write-Warn '还没有检测到自动登录。请在刚才的窗口里取消勾选 + 应用 + 输入密码，然后重新运行本脚本。'
  Write-Host '  如果你用的是 Microsoft 账户且不想保存密码，可以放弃自动登录，保持「晚上休眠、早上唤醒」方案。'
}

Write-Host ''
Write-Warn '安全提示：开启自动登录后，能直接接触这台电脑的人开机即可进入桌面。'
Write-Warn '如果电脑放在公共区域，建议开启「自动锁屏」；需要的话可以告诉维护老师加一个开机后自动锁定脚本。'
Write-Host ''
Read-Host '按回车关闭'
