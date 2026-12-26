#!/bin/bash
# 卸载 macOS LaunchAgent。默认只 bootout + 删除 ~/Library/LaunchAgents/com.autocheckin.agent.plist，
# 保留日志、state.json、config.local.json；只有显式 --purge-* 才删除对应数据。兼容 bash 3.2、LF。
#
# 选项：
#   --purge-logs    同时删除 ~/Library/Logs/auto-run-checkin（可用 KD_LOG_DIR 覆盖）
#   --purge-state   同时删除本仓库根目录的 state.json 与 state.bak.json（不可恢复，先备份）
#   --purge-config  同时删除本仓库的 config.local.json（含真实密钥，先备份）
#   --purge         等于三者全选
# 注意：不会删除 config.seed.json、config.example.json、state.example.json 或用户自定义的其他文件。

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" >/dev/null && pwd -P)" || exit 1
ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../.." >/dev/null && pwd -P)" || exit 1
LABEL="com.autocheckin.agent"
if [ -z "${HOME:-}" ]; then
  echo "[卸载失败] 找不到 HOME，无法定位 ~/Library/LaunchAgents。" >&2
  exit 1
fi
AGENTS_DIR="$HOME/Library/LaunchAgents"
PLIST="$AGENTS_DIR/$LABEL.plist"
LOG_DIR="${KD_LOG_DIR:-$HOME/Library/Logs/auto-run-checkin}"

PURGE_LOGS=0
PURGE_STATE=0
PURGE_CONFIG=0

usage() {
  echo "用法：bash \"$SCRIPT_DIR/uninstall-agent.sh\" [--purge-logs] [--purge-state] [--purge-config] [--purge]"
  echo "  --purge-logs     同时删除日志目录（${LOG_DIR}）"
  echo "  --purge-state    同时删除 $ROOT/state.json 与 state.bak.json"
  echo "  --purge-config   同时删除 $ROOT/config.local.json（真实密钥）"
  echo "  --purge          三者全删；默认都不删"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --purge-logs) PURGE_LOGS=1 ;;
    --purge-state) PURGE_STATE=1 ;;
    --purge-config) PURGE_CONFIG=1 ;;
    --purge) PURGE_LOGS=1; PURGE_STATE=1; PURGE_CONFIG=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[卸载失败] 不认识的参数：$1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if command -v launchctl >/dev/null 2>&1; then
  DOMAIN="gui/$(id -u)"
  launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
fi

if [ -f "$PLIST" ]; then
  if rm -f "$PLIST"; then
    echo " [OK] 已移除 $PLIST"
  else
    echo "[卸载失败] 无法删除 ${PLIST}（请检查权限）。" >&2
    exit 1
  fi
else
  echo " [OK] 未发现已安装的 ${PLIST}（无需删除）。"
fi

if [ "$PURGE_LOGS" = "1" ]; then
  if [ -n "$LOG_DIR" ] && [ "$LOG_DIR" != "/" ] && [ "$LOG_DIR" != "$HOME" ]; then
    rm -rf "$LOG_DIR"
    echo " [已删除日志] $LOG_DIR"
  else
    echo " [跳过日志删除] KD_LOG_DIR 不安全：$LOG_DIR" >&2
  fi
else
  echo " [保留日志] $LOG_DIR"
fi

if [ "$PURGE_STATE" = "1" ]; then
  rm -f "$ROOT/state.json" "$ROOT/state.bak.json"
  echo " [已删除状态] $ROOT/state.json（及 state.bak.json；其他备份保留）"
else
  echo " [保留状态] $ROOT/state.json"
fi

if [ "$PURGE_CONFIG" = "1" ]; then
  rm -f "$ROOT/config.local.json"
  echo " [已删除配置] $ROOT/config.local.json（config.seed.json/config.example.json 保留）"
else
  echo " [保留配置] $ROOT/config.local.json"
fi

echo " LaunchAgent 已卸载（state/config 默认留存；需要重新安装：bash \"$SCRIPT_DIR/install-agent.sh\"）"
