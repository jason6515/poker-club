#!/usr/bin/env bash
# 德州扑克赛事管理系统 - 一键启动（源码模式）
# 用法： bash start-server.sh   或   ./start-server.sh
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 未找到 Node.js，请先安装 Node.js (https://nodejs.org)。"
  exit 1
fi

echo "=========================================================="
echo "  德州扑克赛事管理系统 - 一键启动（源码模式）"
echo "  浏览器将自动打开管理后台，也可手动访问下面的地址"
echo "=========================================================="
exec node "$(dirname "$0")/start-server.js"
