@echo off
chcp 65001 >nul
title TimeMane - 停止电脑接收端
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0receiver.ps1" -Stop
echo.
pause
