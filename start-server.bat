@echo off
setlocal
cd /d "%~dp0"

REM 查找 node：PATH 优先，其次常见安装位置；都找不到则提示安装
set "NODE_EXE=node"
where node >nul 2>nul
if errorlevel 1 (
  if exist "C:\Program Files\nodejs\node.exe" (
    set "NODE_EXE=C:\Program Files\nodejs\node.exe"
  ) else (
    echo [错误] 未找到 Node.js。请安装 Node.js (https://nodejs.org) 或将其加入系统 PATH 后重试。
    pause
    exit /b 1
  )
)

echo ==========================================================
echo   德州扑克赛事管理系统 - 一键启动（源码模式）
echo   浏览器将自动打开管理后台，也可手动访问下面的地址
echo ==========================================================
"%NODE_EXE%" "%~dp0start-server.js"
echo.
echo 服务器已停止。
pause
