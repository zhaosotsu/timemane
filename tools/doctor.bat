@echo off
chcp 65001 >nul
title TimeMane - 电脑打铃体检
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0doctor.ps1"
echo.
pause