@echo off
chcp 65001 >nul
title TimeMane - 安装接收端开机自启
cd /d "%~dp0"
echo ========================================
echo   TimeMane 电脑接收端（登录时自动启动）
echo ========================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0receiver.ps1" -Install
echo.
pause
