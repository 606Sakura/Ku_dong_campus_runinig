#!/bin/bash
# LaunchAgent 主进程（由 launchd 以 `/bin/bash <此文件>` 启动）：
#   共享探测 Node >=18 → 解析端口并检测占用 → 启动 server.js（打上 KD_SERVICE_MODE=launchd）→
#   等 server 退出/被 launchctl 停止时回收自己起的 caffeinate。
# 输出统一经 kd_rotating_writer 写入 ~/Library/Logs/auto-run-checkin/agent.log：
#   单个文件超过 5 MiB 时重命名为 agent.log.1（覆盖更早的旧文件，只保留一个），随后写新的 agent.log。
# 兼容 macOS 自带 bash 3.2，必须保持 LF。测试可用 KD_LOG_DIR / KD_LOG_MAX_BYTES 指向临时目录/小额阈值。

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" >/dev/null && pwd -P)" || exit 1
ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../.." >/dev/null && pwd -P)" || exit 1

if [ -z "${HOME:-}" ] && [ -z "${KD_LOG_DIR:-}" ]; then
  echo "[run-agent] 找不到 HOME，无法定位日志目录。" >&2
  exit 1
fi
LOG_DIR="${KD_LOG_DIR:-$HOME/Library/Logs/auto-run-checkin}"
LOG_FILE="$LOG_DIR/agent.log"
LOG_MAX_BYTES="${KD_LOG_MAX_BYTES:-5242880}"
case "$LOG_MAX_BYTES" in
  ''|*[!0-9]*) LOG_MAX_BYTES=5242880 ;;
esac
if [ "$LOG_MAX_BYTES" -le 0 ] 2>/dev/null; then LOG_MAX_BYTES=5242880; fi

if ! mkdir -p "$LOG_DIR" 2>/dev/null; then
  echo "[run-agent] 无法创建日志目录：$LOG_DIR" >&2
  exit 1
fi

# 按字节而不是字符数计大小（LC_ALL=C）。每行追加前检查阈值；轮转只 mv 当前文件，不删别的日志。
kd_rotating_writer() {
  local file="$1" limit="$2" old size=0 line
  old="${file}.1"
  LC_ALL=C
  if [ -f "$file" ]; then
    size="$(wc -c < "$file" 2>/dev/null | tr -d '[:space:]')"
    case "$size" in
      ''|*[!0-9]*) size=0 ;;
    esac
  fi
  if [ "$size" -ge "$limit" ]; then
    if mv -f "$file" "$old" 2>/dev/null; then size=0; fi
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    if [ "$size" -ge "$limit" ]; then
      if mv -f "$file" "$old" 2>/dev/null; then size=0; fi
    fi
    printf '%s\n' "$line" >> "$file" 2>/dev/null || true
    size=$(( size + ${#line} + 1 ))
  done
}

# 从这里开始，脚本自身和 Node 子进程的 stdout/stderr 都进同一条可轮转的日志。
# 行缓冲的逐行读只在日志量很低的后台服务里使用；不会把 token 等额外写进日志。
# shellcheck disable=SC2016
exec > >(kd_rotating_writer "$LOG_FILE" "$LOG_MAX_BYTES") 2>&1

kd_log() {
  printf '[%s] run-agent[%s]: %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$$" "$*"
}

if [ ! -r "$SCRIPT_DIR/lib/node.sh" ] || [ ! -r "$SCRIPT_DIR/lib/probe.sh" ]; then
  kd_log "找不到 lib/node.sh 或 lib/probe.sh，后台服务未启动。"
  exit 1
fi
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/node.sh"
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/probe.sh"

kd_log "启动：仓库 $ROOT"
if ! kd_find_node; then
  kd_log "找不到可用的 Node.js（需要 18+；查找 PATH、Homebrew、/usr/bin、~/.nvm/versions/node）。修好后重新运行 install-agent.sh。"
  exit 1
fi
NODE="$KD_NODE_BIN"
NODE_DIR="$(dirname "$NODE")"
export PATH="$NODE_DIR:$PATH"
kd_log "Node ${KD_NODE_VERSION}：${NODE}"

PORT_RAW="$(kd_resolve_port "$ROOT")"
if ! kd_valid_port "$PORT_RAW"; then
  kd_log "端口无效：${PORT_RAW}（检查 PORT 环境变量或 config.local.json 的 port），后台服务未启动。"
  exit 1
fi
PORT=$((10#$PORT_RAW))
export PORT
export HOST=127.0.0.1
export KD_SERVICE_MODE=launchd

if kd_port_in_use "$PORT"; then
  kd_log "端口 $PORT 已被占用（可能是手动打开的 启动.command 或另一个服务）。本次不启动；launchd 稍后会重试。可用 lsof -nP -iTCP:$PORT -sTCP:LISTEN 查看占用者。"
  exit 1
fi

SERVER_PID=""
CAFFEINATE_PID=""

cleanup() {
  trap - EXIT INT TERM HUP
  if [ -n "${SERVER_PID:-}" ]; then
    if kill -0 "$SERVER_PID" 2>/dev/null; then
      kill "$SERVER_PID" 2>/dev/null || true
    fi
    wait "$SERVER_PID" 2>/dev/null || true
    SERVER_PID=""
  fi
  if [ -n "${CAFFEINATE_PID:-}" ]; then
    if kill -0 "$CAFFEINATE_PID" 2>/dev/null; then
      kill "$CAFFEINATE_PID" 2>/dev/null || true
    fi
    wait "$CAFFEINATE_PID" 2>/dev/null || true
    CAFFEINATE_PID=""
  fi
}

on_signal() {
  kd_log "收到 ${1}，正在停止服务。"
  exit "$2"
}

trap 'cleanup' EXIT
trap 'on_signal TERM 143' TERM
trap 'on_signal INT 130' INT
trap 'on_signal HUP 129' HUP

kd_log "启动服务：http://127.0.0.1:$PORT/（KD_SERVICE_MODE=launchd）"
"$NODE" "$ROOT/server.js" &
SERVER_PID=$!

if [ "${KD_CAFFEINATE:-0}" = "1" ]; then
  if command -v caffeinate >/dev/null 2>&1; then
    # -i：阻止空闲休眠；-w：server 退出后 caffeinate 自行结束。默认不开，由 install-agent.sh --caffeinate 选择。
    caffeinate -i -w "$SERVER_PID" &
    CAFFEINATE_PID=$!
    kd_log "已启用 caffeinate -i 防空闲休眠。"
  else
    kd_log "KD_CAFFEINATE=1，但找不到 caffeinate，跳过防休眠。"
  fi
fi

wait "$SERVER_PID"
STATUS=$?
SERVER_PID=""
cleanup
kd_log "服务已退出（退出码 ${STATUS}）。"
exit "$STATUS"
