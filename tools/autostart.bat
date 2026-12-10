@echo off
chcp 65001 >nul
title TimeMane - 设置开机自启
cd /d "%~dp0"
echo ========================================
echo   TimeMane 开机自启（登录时后台启动）
echo ========================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0autostart.ps1"
echo.
pause