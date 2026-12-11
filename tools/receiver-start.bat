@echo off
chcp 65001 >nul
title TimeMane - 启动电脑接收端
cd /d "%~dp0.."
start "" powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0receiver.ps1"
echo 电脑接收端已在后台启动（窗口最小化，不打扰日常使用）。
echo 手机喊话的声音会直接从这台电脑的扬声器出来；手机摄像头直播开始时自动全屏播放。
timeout /t 4 >nul
