@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "DOCKER=C:\Program Files\Docker\Docker\resources\bin\docker.exe"
if not exist "%DOCKER%" (
  echo 没有找到 Docker Desktop，请先安装 Docker Desktop。
  pause
  exit /b 1
)
"%DOCKER%" info >nul 2>nul
if errorlevel 1 (
  echo 请先启动 Docker Desktop。
  pause
  exit /b 1
)
"%DOCKER%" compose -f docker-compose.yml -f docker-compose.gpu.yml up -d
if errorlevel 1 (
  echo GPU 容器启动失败。请确认 Docker Desktop 支持 NVIDIA GPU，再重试普通版「启动 AI Brain.bat」。
  pause
  exit /b 1
)
start "" "http://127.0.0.1:4173"
echo AI 智库就绪。保留此窗口可使用本机操作，关闭窗口后网页和 Docker 服务仍可用。
cd /d "%~dp0windows-agent"
if not exist "node_modules\node-win-x64\bin\node.exe" (
  echo 正在准备 Windows 工具，首次需要安装 Node.js 和 npm。
  call npm.cmd ci --ignore-scripts --no-audit --no-fund
  if errorlevel 1 (
    echo 本机工具安装失败，检查 Node.js 和网络后重新启动。
    pause
    exit /b 1
  )
)
"node_modules\node-win-x64\bin\node.exe" host.mjs
if errorlevel 1 pause
