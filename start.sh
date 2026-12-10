#!/usr/bin/env sh
# ============================================================
#  TimeMane 校园铃声中控台 — macOS / Linux / Termux 启动脚本
#
#  用法：在项目目录执行 sh start.sh（或 chmod +x start.sh && ./start.sh）
#  改端口：PORT=8899 sh start.sh
#  改数据目录：DATA_DIR=/path/to/data sh start.sh
# ============================================================
set -eu

cd "$(dirname "$0")"

echo "========================================"
echo "  TimeMane 校园铃声中控台"
echo "========================================"
echo

if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 没有检测到 Node.js。"
  echo "       请先安装 Node.js 20 或更高版本：https://nodejs.org/zh-cn"
  echo "       （Termux 用户执行：pkg install nodejs）"
  exit 1
fi

NODE_VER="$(node -v)"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "${NODE_MAJOR}" -lt 20 ]; then
  echo "[错误] 当前 Node.js 版本过低：${NODE_VER}"
  echo "       需要 20 或更高版本，请升级后重试。"
  exit 1
fi
echo "[1/3] Node.js 检查通过：${NODE_VER}"

PORT="${PORT:-8787}"
DATA_DIR="${DATA_DIR:-./data}"
export PORT
export DATA_DIR

echo "[2/3] 访问地址："
echo "  本机访问:  http://127.0.0.1:${PORT}"
echo "  局域网访问: http://<本机局域网IP>:${PORT}（手机需和本机在同一个 WiFi）"
echo "  数据目录:  ${DATA_DIR}"
echo "  提示: 手机用小爱音箱 App 打开「我的 - DLNA 音乐播放」；Ctrl+C 停止服务器。"

echo
echo "[3/3] 正在启动服务器……"
echo

exec node src/server.js
