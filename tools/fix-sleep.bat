@echo off
chcp 65001 >nul
title TimeMane - 关闭自动睡眠（需管理员）
cd /d "%~dp0"

rem 需要管理员：不是管理员就以管理员身份重新运行自己
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo 需要管理员权限，正在弹出 UAC 确认，请点「是」……
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

echo ========================================
echo   关闭自动睡眠 / 休眠（打铃电脑必做）
echo ========================================
echo.
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
echo.
echo [OK] 已设置为：接通电源时永不睡眠、永不休眠。
echo      屏幕关闭、锁屏不影响打铃；只有睡眠/休眠/关机才会停。
echo      可到「设置 - 系统 - 电源 - 屏幕和睡眠」确认睡眠显示为「从不」。
echo.
pause