@echo off
chcp 65001 >nul
title AegisDB 本地数据管家
cd /d "%~dp0"
echo 正在启动 AegisDB（防断电拼车合写模式）...
node aegis-start.mjs --port 8080 --open %*
if errorlevel 1 (
  echo.
  echo 启动出错了，请查看上面的提示信息。
  pause
)
