@echo off
chcp 65001 >nul
title TimeMane - 卸载开机自启
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0autostart.ps1" -Remove
echo.
pause