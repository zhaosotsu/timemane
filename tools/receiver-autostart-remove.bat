@echo off
chcp 65001 >nul
title TimeMane - 取消接收端开机自启
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0receiver.ps1" -Remove
echo.
pause
