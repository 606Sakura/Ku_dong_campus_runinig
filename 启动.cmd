@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
if not defined PORT set PORT=8787
set HOST=127.0.0.1

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  [启动失败] 找不到 Node.js。
  echo  请先安装 Node.js 18 或更高版本：https://nodejs.org/  ^(选 LTS^)
  echo.
  pause
  exit /b 1
)

for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set NODE_MAJOR=%%v
if %NODE_MAJOR% LSS 18 (
  echo.
  echo  [启动失败] 需要 Node.js 18 或更高版本，当前为：
  node --version
  echo  下载地址：https://nodejs.org/
  echo.
  pause
  exit /b 1
)

echo.
echo  酷动 · 新版本
echo  本机地址 : http://127.0.0.1:%PORT%/
echo  首次使用 : 双击「取绑定码并绑定.cmd」
echo  停止服务 : 在本窗口按 Ctrl+C
echo.
start "" http://127.0.0.1:%PORT%/
node server.js
if errorlevel 1 pause
