@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "DOCKER=C:\Program Files\Docker\Docker\resources\bin\docker.exe"

if not exist "%DOCKER%" (
  echo 没有找到 Docker Desktop，请先安装 Docker Desktop。
  pause
  exit /b 1
)

if not exist ".env" (
  if not exist ".env.example" (
    echo 缺少 .env.example 配置模板。
    pause
    exit /b 1
  )
  copy ".env.example" ".env" >nul
  echo 已生成 .env 配置文件。请先按「部署说明.md」设置密码和本机目录，再运行启动文件。
  notepad .env
  pause
  exit /b 1
)

set "DATA_ROOT="
for /f "tokens=1,* delims==" %%A in ('findstr /b "AI_INFRA_DATA_DIR=" ".env"') do set "DATA_ROOT=%%B"
if not defined DATA_ROOT (
  echo .env 缺少 AI_INFRA_DATA_DIR，请先设置资料保存目录。
  pause
  exit /b 1
)
if not exist "%DATA_ROOT%" mkdir "%DATA_ROOT%"
if not exist "%DATA_ROOT%\_管理\agent_secrets" mkdir "%DATA_ROOT%\_管理\agent_secrets"
if not exist "%DATA_ROOT%\_管理\agent_secrets\analysis_api_key" type nul > "%DATA_ROOT%\_管理\agent_secrets\analysis_api_key"
if not exist "%DATA_ROOT%\_管理\agent_secrets\cognition_api_key" type nul > "%DATA_ROOT%\_管理\agent_secrets\cognition_api_key"

"%DOCKER%" info >nul 2>nul
if errorlevel 1 (
  echo 正在启动 Docker Desktop...
  start "" "C:\Program Files\Docker\Docker\Docker Desktop.exe"
)

echo 等待 Docker Desktop 就绪...
for /l %%i in (1,1,36) do (
  "%DOCKER%" info >nul 2>nul
  if not errorlevel 1 goto docker_ready
  timeout /t 5 /nobreak >nul
)
echo Docker Desktop 尚未就绪，请打开后重试。
pause
exit /b 1

:docker_ready
"%DOCKER%" compose config --quiet
if errorlevel 1 (
  echo .env 中的配置或资料目录无效，请按「部署说明.md」检查。
  pause
  exit /b 1
)

echo 正在启动 AI Brain、Ollama、数据库和文件处理服务。
echo 首次运行会下载服务镜像和 BGE-M3 模型，可能需要较长时间。
"%DOCKER%" compose up -d
if errorlevel 1 (
  echo 启动失败。请在 Docker Desktop 中查看未就绪容器日志，然后重试。
  pause
  exit /b 1
)

echo 等待 AI Brain 页面就绪...
for /l %%i in (1,1,90) do (
  curl.exe --silent --fail http://127.0.0.1:4173/api/health >nul 2>nul
  if not errorlevel 1 goto app_ready
  timeout /t 2 /nobreak >nul
)
echo AI Brain 仍在启动。可以在 Docker Desktop 查看容器状态，稍后刷新 http://127.0.0.1:4173。
pause
exit /b 1

:app_ready
echo AI Brain 已就绪，正在浏览器中打开页面。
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
