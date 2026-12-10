@echo off
chcp 65001 >nul
title TimeMane - 夜间免打扰（晚上自动休眠 / 早上自动唤醒）
cd /d "%~dp0"

rem 用法：
rem   双击            → 安装（晚上休眠、早上唤醒）
rem   双击 或 带 off  → 取消（比如放假不想自动休眠了）
set "ARG=%~1"

rem 需要管理员：不是管理员就以管理员身份重新运行自己
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo 需要管理员权限，正在弹出 UAC 确认，请点「是」……
  if "%ARG%"=="" (
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  ) else (
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -ArgumentList '%ARG%' -Verb RunAs"
  )
  exit /b
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0night-mode.ps1" %ARG%
echo.
pause
