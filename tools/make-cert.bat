@echo off
chcp 65001 >nul
title TimeMane - 生成手机喊话 HTTPS 证书
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0make-cert.ps1"
echo.
pause
