@echo off
chcp 65001 >nul
title TimeMane - 停止服务器
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0autostart.ps1" -Stop
echo.
pause