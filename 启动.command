#!/bin/bash
# macOS 双击启动器 —— 与 启动.cmd 等价，兼容 macOS 自带的 bash 3.2，本文件必须保持 LF。
# 流程：共享探测 Node（>=18）→ 校验端口且确认空闲 → 后台起 server.js → 轮询 HTTP 就绪 →
#       就绪后才 open 浏览器。服务提前退出/启动超时/端口被占都不打开页面。
# 注意：窗口关闭（SIGHUP）或 Ctrl+C 会回收本次启动的服务；要后台常驻请用 LaunchAgent（见 docs/macOS.md）。

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")" >/dev/null && pwd -P)" || exit 1
cd "$ROOT" || exit 1

if [ ! -r "$ROOT/packaging/macos/lib/node.sh" ] || [ ! -r "$ROOT/packaging/macos/lib/probe.sh" ]; then
  echo
  echo " [启动失败] 找不到 packaging/macos/lib/node.sh 或 probe.sh，安装包可能不完整。"
  echo
  exit 1
fi
# shellcheck disable=SC1091
. "$ROOT/packaging/macos/lib/node.sh"
# shellcheck disable=SC1091
. "$ROOT/packaging/macos/lib/probe.sh"

if ! kd_require_node "启动失败"; then
  kd_pause_if_tty
  exit 1
fi
NODE="$KD_NODE_BIN"
NODE_DIR="$(dirname "$NODE")"
export PATH="$NODE_DIR:$PATH"

PORT_RAW="$(kd_resolve_port "$ROOT")"
if ! kd_valid_port "$PORT_RAW"; then
  echo
  echo " [启动失败] 端口无效：${PORT_RAW}（应为 1..65535 的整数；检查环境变量 PORT 或 config.local.json 的 port）。"
  echo
  kd_pause_if_tty
  exit 1
fi
PORT=$((10#$PORT_RAW))
export PORT
export HOST=127.0.0.1
URL="http://127.0.0.1:$PORT/"

if kd_port_in_use "$PORT"; then
  echo
  echo " [启动失败] 端口 $PORT 已被占用，本次没有启动新服务，也没有打开页面。"
  echo " 查看占用：lsof -nP -iTCP:$PORT -sTCP:LISTEN"
  echo " 换一个端口：PORT=9000 \"$0\""
  echo " 如果占用者就是本工具（例如 LaunchAgent 或已开的窗口），直接打开 $URL 即可。"
  echo
  kd_pause_if_tty
  exit 1
fi

echo
echo "  校园跑 · 自助工具"
echo "  Node     : ${KD_NODE_VERSION}（${NODE}）"
echo "  地址     : $URL"
echo "  首次使用 : 打开页面，点「一键读取微信信息」填入绑定码"
echo "             需要时会弹一次管理员密码（扫描微信内存，具体取决于取码后端）；"
echo "             被拒或失败可改用粘贴/迁移，见 docs/macOS.md"
echo "  注意     : 一次校园跑会等满时长后才自动提交，"
echo "             在记录出现之前别关这个窗口（会停止服务）。"
if [ "${KD_CAFFEINATE:-0}" = "1" ]; then
  echo "  防休眠   : KD_CAFFEINATE=1（caffeinate -i；合盖仍可能休眠）"
fi
echo "  停止     : 在这个窗口按 Ctrl+C"
echo

SERVER_PID=""
CAFFEINATE_PID=""

stop_server_and_caffeinate() {
  trap - EXIT INT TERM HUP
  if [ -n "${CAFFEINATE_PID:-}" ]; then
    if kill -0 "$CAFFEINATE_PID" 2>/dev/null; then
      kill "$CAFFEINATE_PID" 2>/dev/null || true
    fi
    wait "$CAFFEINATE_PID" 2>/dev/null || true
    CAFFEINATE_PID=""
  fi
  if [ -n "${SERVER_PID:-}" ]; then
    if kill -0 "$SERVER_PID" 2>/dev/null; then
      kill "$SERVER_PID" 2>/dev/null || true
    fi
    wait "$SERVER_PID" 2>/dev/null || true
    SERVER_PID=""
  fi
}

trap 'stop_server_and_caffeinate' EXIT
trap 'stop_server_and_caffeinate; exit 130' INT
trap 'stop_server_and_caffeinate; exit 143' TERM
trap 'stop_server_and_caffeinate; exit 129' HUP

# /diagnose 用：区分双击启动器、LaunchAgent 与手动 node server.js。
export KD_SERVICE_MODE=command

# 后台启动；stdout/stderr 仍在本 Terminal 里，异常时有日志可看。
"$NODE" "$ROOT/server.js" &
SERVER_PID=$!

if [ "${KD_CAFFEINATE:-0}" = "1" ]; then
  if command -v caffeinate >/dev/null 2>&1; then
    # -i：阻止空闲休眠；-w：server 退出即自动结束，不留下常驻的 caffeinate。
    caffeinate -i -w "$SERVER_PID" &
    CAFFEINATE_PID=$!
  else
    echo " [提示] 已设 KD_CAFFEINATE=1，但找不到 caffeinate，跳过防休眠。"
  fi
fi

# 最多等约 30 秒（150 × 0.2s）。每一步都确认服务还在；提前退出立即停止等待。
READY=0
TRIES=0
while [ "$TRIES" -lt 150 ]; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    break
  fi
  if kd_http_ready "$URL"; then
    if kill -0 "$SERVER_PID" 2>/dev/null; then
      READY=1
    fi
    break
  fi
  sleep 0.2
  TRIES=$((TRIES + 1))
done

if [ "$READY" -ne 1 ]; then
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    wait "$SERVER_PID"
    STATUS=$?
    SERVER_PID=""
    [ "$STATUS" -ne 0 ] || STATUS=1
    echo
    echo " [启动失败] 服务在就绪前退出（退出码 ${STATUS}），未打开浏览器。请按上方日志排查。"
  else
    echo
    echo " [启动失败] 等待服务就绪超时（约 30 秒），未打开浏览器。"
    stop_server_and_caffeinate
    STATUS=1
  fi
  kd_pause_if_tty
  exit "$STATUS"
fi

echo " 服务已就绪，正在打开 $URL"
if command -v open >/dev/null 2>&1; then
  if ! open "$URL"; then
    echo " [提示] 自动打开浏览器失败，请手动访问 $URL"
  fi
else
  echo " [提示] 找不到 open 命令，请手动访问 $URL"
fi

# 正常保持前台直到服务退出；期间 Ctrl+C / 关闭窗口由 trap 回收。
wait "$SERVER_PID"
STATUS=$?
SERVER_PID=""
stop_server_and_caffeinate

echo
echo " 服务已退出（退出码 ${STATUS}）"
kd_pause_if_tty
echo
exit "$STATUS"
