@echo off
chcp 65001 >nul
cd /d "%~dp0"
docker info >nul 2>nul
if errorlevel 1 (
  start "" "C:\Program Files\Docker\Docker\Docker Desktop.exe"
  echo 正在启动 Docker Desktop。请稍等几十秒后重新运行此文件。
  pause
  exit /b 1
)
docker compose up -d database
if errorlevel 1 (
  echo.
  echo 数据库尚未启动。请确认 Docker Desktop 已运行，且 Windows 重启已完成。
)
pause
