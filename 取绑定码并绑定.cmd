@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
if not defined PORT set PORT=8787
echo.
echo  从微信进程内存取绑定码，并自动绑定到本机服务。
echo  前提：Windows 电脑微信已登录，且校园跑小程序停在首页。
echo  其他系统：请在任意 Windows 机器上运行 node tools/取绑定码.js，
echo            把输出的 Base64 串粘贴到网页的绑定框。
echo.
node tools\取绑定码.js --bind
if errorlevel 1 (echo.& echo 取码失败。请在小程序里退到首页再进一次后重试。) else (echo.& echo 绑定完成，可以回到网页了。)
pause
