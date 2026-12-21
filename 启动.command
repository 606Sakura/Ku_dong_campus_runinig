#!/bin/bash
# macOS 双击启动器 —— 与 启动.cmd 等价。
# 双击会在 Terminal 里跑；窗口关掉进程就结束，所以末尾用 read 保活窗口。
cd "$(dirname "$0")" || exit 1

if [ -z "$PORT" ]; then PORT=8787; fi
export HOST=127.0.0.1

if ! command -v node >/dev/null 2>&1; then
  echo
  echo " [启动失败] 没找到 Node.js。"
  echo " 安装 18 或更新版本：https://nodejs.org/ （选 LTS）"
  echo " 或用 Homebrew：brew install node"
  echo
  read -n 1 -s -r -p "按任意键关闭…"
  exit 1
fi

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo
  echo " [启动失败] 需要 Node.js 18 或更新，当前：$(node --version)"
  echo " 下载：https://nodejs.org/"
  echo
  read -n 1 -s -r -p "按任意键关闭…"
  exit 1
fi

echo
echo "  校园跑 · 自助工具"
echo "  地址     : http://127.0.0.1:$PORT/"
echo "  首次使用 : 打开页面，点「一键读取微信信息」填入绑定码"
echo "             会弹一次管理员密码（lldb 读取微信内存）；被拒就用粘贴/迁移"
echo "             见 docs/macOS.md"
echo "  注意     : 一次校园跑会等满时长后才自动提交，"
echo "             在记录出现之前别关这个窗口。"
echo "  停止     : 在这个窗口按 Ctrl+C"
echo

open "http://127.0.0.1:$PORT/"
node server.js
STATUS=$?

echo
echo " 服务已退出（退出码 $STATUS）"
read -n 1 -s -r -p "按任意键关闭…"
echo
exit $STATUS