@echo off
chcp 65001 >nul
setlocal EnableExtensions
title TimeMane 校园铃声中控台
cd /d "%~dp0"

echo ========================================
echo   TimeMane 校园铃声中控台
echo ========================================
echo.

rem ============================================================
rem  TimeMane 校园铃声中控台 — Windows 一键启动脚本
rem
rem  用法：双击本文件即可。
rem  临时改端口：先在本目录打开 cmd，执行 set PORT=8899 后再运行 node src/server.js
rem  永久改端口：取消下面 rem set "PORT=8899" 这一行的注释（删掉 rem ），
rem              把 8899 改成想要的端口，保存后再双击。
rem  本地域名：服务器自动广播 http://timemane.local（同一 WiFi 的电脑/手机可直接访问），
rem            并额外监听 80 端口；设 EXTRA_PORTS=0 关闭 80，设 MDNS=0 关闭本地域名。
rem ============================================================

rem set "PORT=8899"
if not defined PORT set "PORT=8787"

where node >nul 2>nul
if errorlevel 1 goto NO_NODE

for /f "tokens=1 delims=v." %%v in ('node -v') do set "NODE_MAJOR=%%v"
for /f "delims=" %%v in ('node -v') do set "NODE_VER=%%v"
if not defined NODE_MAJOR goto NO_NODE
if %NODE_MAJOR% LSS 20 goto OLD_NODE

echo [1/3] Node.js 检查通过：%NODE_VER%（需要 20 或更高版本）
echo.

echo [2/3] 访问地址（请把下面的地址告诉使用手机的老师）：
node -e "const os=require('os');const p=process.env.PORT||'8787';const ips=[];for(const l of Object.values(os.networkInterfaces()))for(const i of l||[]){if(i.family==='IPv4'&&!i.internal&&i.address.indexOf('169.254.')!==0)ips.push(i.address)}console.log('  本机访问:  http://127.0.0.1:'+p);if(!ips.length){console.log('  手机访问:  未获取到局域网 IP，请先运行 ipconfig 查看本机 IP')}else{for(const ip of ips){console.log('  手机访问:  http://'+ip+':'+p)}}console.log('  好记地址:  http://timemane.local        （同一 WiFi 的电脑/手机直接输入；打不开就用上面的 IP）');console.log('  端口:      '+p+'（如需修改，见本文件开头的 rem 说明）')"
echo.
echo   提示：
echo    - 手机必须和本机在同一个 WiFi，且用“手机访问”里的局域网 IP。
echo    - 好记地址 timemane.local 免记 IP，手机需 Android 12 及以上；浏览器当成搜索词时在末尾加 /
echo    - 小爱音箱需先在「小爱音箱 App - 我的 - DLNA 音乐播放」打开开关。
echo    - 手机实时喊话：先双击 tools\make-cert.bat 生成 HTTPS 证书，手机用 https://电脑IP:8443/#/talk
echo    - 只用电脑打铃：双击 tools\autostart.bat 设开机自启、tools\fix-sleep.bat 关睡眠，tools\doctor.bat 一键体检
echo    - 不想装 Node：用 dist\TimeMane.exe（内置运行时，双击即用，见 docs\exe.md）
echo    - 本窗口就是服务器，关闭窗口 = 停止打铃，请保持运行。
echo.

echo [3/3] 正在启动服务器……（按 Ctrl+C 可停止）
echo.
node src/server.js

if %ERRORLEVEL% NEQ 0 goto SERVER_ERROR
echo.
echo 服务器已停止（正常退出）。
goto END

:SERVER_ERROR
echo.
echo [错误] 服务器异常退出，错误码 %ERRORLEVEL%。
echo        请把本窗口中的报错信息截图发给维护老师。
goto END

:NO_NODE
echo [错误] 没有检测到 Node.js。
echo.
echo   请先安装 Node.js 20 或更高版本：
echo     https://nodejs.org/zh-cn
echo.
echo   安装时保持默认选项（会自动加入 PATH），装完后重新双击本文件。
goto END

:OLD_NODE
echo [错误] 当前 Node.js 版本过低：%NODE_VER%
echo        需要 Node.js 20 或更高版本，请到 https://nodejs.org/zh-cn 下载 LTS 版本重新安装。
goto END

:END
echo.
echo 按任意键关闭此窗口……
pause >nul
endlocal
exit /b
