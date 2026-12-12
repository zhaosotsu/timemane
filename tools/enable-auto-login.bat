@echo off
chcp 65001 >nul
title TimeMane - 开启 Windows 自动登录
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0enable-auto-login.ps1"
echo.
pause >nul
