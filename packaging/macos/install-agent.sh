#!/bin/bash
# 安装/更新 macOS LaunchAgent（登录后常驻后台；不自动安装，不影响手动双击 启动.command 的用法）。
# 只写 ~/Library/LaunchAgents/com.autocheckin.agent.plist 与 ~/Library/Logs/auto-run-checkin/（mkdir），
# 绝不读写/删除 state.json、config.local.json。兼容 macOS bash 3.2，保持 LF。
#
# 用法： bash packaging/macos/install-agent.sh [--caffeinate|--no-caffeinate]
# 也可用环境变量 KD_CAFFEINATE=1 达到同样效果（模板只记 1/0）。

set -u
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" >/dev/null && pwd -P)" || exit 1
ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../.." >/dev/null && pwd -P)" || exit 1
LABEL="com.autocheckin.agent"
TEMPLATE="$SCRIPT_DIR/$LABEL.plist"
RENDERER="$SCRIPT_DIR/render-agent.js"
RUN_AGENT="$SCRIPT_DIR/run-agent.sh"

usage() {
  echo "用法：bash \"$SCRIPT_DIR/install-agent.sh\" [--caffeinate|--no-caffeinate]"
  echo "  --caffeinate     后台运行时用 caffeinate -i 阻止空闲休眠（默认关；也可设 KD_CAFFEINATE=1）"
  echo "  --no-caffeinate  显式关闭防休眠"
  echo "  -h, --help       显示本说明"
}

CAFFEINATE="${KD_CAFFEINATE:-0}"
[ "$CAFFEINATE" = "1" ] || CAFFEINATE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --caffeinate) CAFFEINATE=1 ;;
    --no-caffeinate) CAFFEINATE=0 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[安装失败] 不认识的参数：$1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done
export KD_CAFFEINATE="$CAFFEINATE"

if [ ! -r "$SCRIPT_DIR/lib/node.sh" ]; then
  echo "[安装失败] 找不到 $SCRIPT_DIR/lib/node.sh，安装包可能不完整。" >&2
  exit 1
fi
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/node.sh"
if ! kd_require_node "安装失败"; then
  exit 1
fi
NODE="$KD_NODE_BIN"

for f in "$TEMPLATE" "$RENDERER" "$RUN_AGENT" "$SCRIPT_DIR/lib/probe.sh"; do
  if [ ! -r "$f" ]; then
    echo "[安装失败] 缺少文件：$f" >&2
    exit 1
  fi
done
if [ -z "${HOME:-}" ]; then
  echo "[安装失败] 找不到 HOME，无法定位 ~/Library/LaunchAgents。" >&2
  exit 1
fi
if ! command -v launchctl >/dev/null 2>&1; then
  echo "[安装失败] 找不到 launchctl；install-agent.sh 需要在 macOS 上运行。" >&2
  exit 1
fi

AGENTS_DIR="$HOME/Library/LaunchAgents"
LOG_DIR="$HOME/Library/Logs/auto-run-checkin"
PLIST="$AGENTS_DIR/$LABEL.plist"
DOMAIN="gui/$(id -u)"
TMP_PLIST="$AGENTS_DIR/.$LABEL.plist.tmp.$$"

cleanup_tmp() {
  if [ -n "${TMP_PLIST:-}" ] && [ -f "$TMP_PLIST" ]; then rm -f "$TMP_PLIST"; fi
}
trap 'cleanup_tmp' EXIT
trap 'cleanup_tmp; exit 130' INT
trap 'cleanup_tmp; exit 143' TERM
trap 'cleanup_tmp; exit 129' HUP

if ! mkdir -p "$AGENTS_DIR" "$LOG_DIR"; then
  echo "[安装失败] 无法创建 $AGENTS_DIR 或 ${LOG_DIR}。" >&2
  exit 1
fi

# 只影响本次生成的临时文件/plist；渲染器额外 chmod 600，最终再确认一次。
umask 077
if ! "$NODE" "$RENDERER" \
  --template "$TEMPLATE" --output "$TMP_PLIST" \
  --node-bin "$NODE" --run-agent "$RUN_AGENT" --root-dir "$ROOT" \
  --log-dir "$LOG_DIR" --caffeinate "$CAFFEINATE"; then
  echo "[安装失败] 生成 plist 失败。" >&2
  exit 1
fi
if command -v plutil >/dev/null 2>&1; then
  if ! plutil -lint "$TMP_PLIST"; then
    echo "[安装失败] plutil -lint 未通过，未改动已安装的 LaunchAgent。" >&2
    exit 1
  fi
else
  echo "[安装失败] 找不到 plutil（应在 macOS 自带），无法校验 plist。" >&2
  exit 1
fi
chmod 600 "$TMP_PLIST" || exit 1
if ! mv -f "$TMP_PLIST" "$PLIST"; then
  echo "[安装失败] 无法写入 ${PLIST}。" >&2
  exit 1
fi
chmod 600 "$PLIST" || exit 1

# 升级：先卸载旧 job 再加载新 plist（只动本 Label，不动 state/config/logs）。
launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
launchctl enable "$DOMAIN/$LABEL" >/dev/null 2>&1 || true

LOADED=0
TRY=0
while [ "$TRY" -lt 5 ]; do
  if launchctl bootstrap "$DOMAIN" "$PLIST"; then
    LOADED=1
    break
  fi
  TRY=$((TRY + 1))
  if [ "$TRY" -lt 5 ]; then sleep 0.5; fi
done
if [ "$LOADED" -ne 1 ]; then
  echo "[安装失败] plist 已写入 ${PLIST}，但 launchctl bootstrap $DOMAIN 失败。" >&2
  echo "  请确认已登录图形桌面；可手动重试：launchctl bootstrap \"$DOMAIN\" \"$PLIST\"" >&2
  echo "  查看日志：$LOG_DIR/agent.log；卸载：bash \"$SCRIPT_DIR/uninstall-agent.sh\"" >&2
  exit 1
fi

# 给刚启动的 job 一点时间加载，再尝试打印状态（不因服务自身配置错误而让安装脚本失败）。
if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
  print_status="已加载（launchctl print $DOMAIN/$LABEL 可见）"
else
  print_status="已提交加载；请稍后用 launchctl print $DOMAIN/$LABEL 查看（若配置缺失，服务可能已退出并等待重试）"
fi

# 仅为成功提示解析当前端口；不影响安装结果。
# shellcheck disable=SC1091
. "$SCRIPT_DIR/lib/probe.sh"
PORT_TEXT="$(kd_resolve_port "$ROOT")"
if ! kd_valid_port "$PORT_TEXT"; then PORT_TEXT=8787; fi
PORT_SHOWN=$((10#$PORT_TEXT))

echo
echo " [OK] LaunchAgent 已安装并启动：$LABEL"
echo " 状态   : $print_status"
echo " plist  : ${PLIST}（权限 600）"
echo " 防休眠 : $([ "$CAFFEINATE" = "1" ] && echo '开（caffeinate -i）' || echo '关（加 --caffeinate 可开启）')"
echo " 日志   : $LOG_DIR/agent.log（达到 5 MiB 时轮转为 agent.log.1，只保留一个旧文件）"
echo " 地址   : http://127.0.0.1:$PORT_SHOWN/  （后台运行不会自动打开浏览器）"
echo
echo " 常用管理命令："
echo "   launchctl print \"$DOMAIN/$LABEL\"                 # 查看状态/进程号"
echo "   launchctl kickstart -k \"$DOMAIN/$LABEL\"          # 重启服务"
echo "   launchctl bootout \"$DOMAIN/$LABEL\"               # 本次停止并卸载（下次登录仍会 RunAtLoad）"
echo "   bash \"$SCRIPT_DIR/uninstall-agent.sh\"            # 彻底移除（默认保留日志/状态/配置）"
echo " 升级代码或 Node 后请重新运行 install-agent.sh；state.json 与 config.local.json 不会被改动。"
