#!/bin/bash
# macOS 启动器共享的 Node 探测库（由 启动.command / get-bind-code.command 等 source）。
# 目标：Finder 双击时的极简 PATH 也能找到可用的 Node >= 18；始终用带引号的绝对路径调用。
#
# 顺序：PATH 优先 → Homebrew → /usr/bin → nvm（多个已装版本时取版本号最高的可用版）。
# 只有主版本 >= 18 且真能执行 `node -p ...` 的候选才算数；PATH 里的旧版不会挡住后面较新的 Node。
# 兼容 macOS 自带 bash 3.2：不用数组、关联数组、mapfile 等 bash 4 特性。
# 只定义函数/设置 KD_NODE_*，不改变调用方的 shell 选项，也不直接 exit。

KD_NODE_BIN=""
KD_NODE_VERSION=""
KD_NODE_OLD_VERSION=""
_KD_NODE_MAJOR=""
_KD_NODE_MINOR=""
_KD_NODE_PATCH=""

# 读取候选 Node 的版本到 _KD_NODE_MAJOR/MINOR/PATCH；不是可执行文件/执行失败/输出异常都返回非 0。
kd_node_read_version() {
  local p="$1" v=""
  [ -n "$p" ] || return 1
  [ -x "$p" ] && [ ! -d "$p" ] || return 1
  v="$("$p" -p "process.versions.node.split('.').map(Number).join(' ')" 2>/dev/null)" || return 1
  case "$v" in
    ''|*[!0-9[:space:]]*) return 1 ;;
  esac
  # 故意不加引号：按空格拆成三段，要求恰好三段数字。
  # shellcheck disable=SC2086
  set -- $v
  [ "$#" -eq 3 ] || return 1
  _KD_NODE_MAJOR="$1"
  _KD_NODE_MINOR="$2"
  _KD_NODE_PATCH="$3"
  return 0
}

# 若候选是可用的 Node >= 18，则选中它并返回 0；否则记录旧版本并返回 1。
kd_node_accept() {
  local p="$1"
  kd_node_read_version "$p" || return 1
  if [ "$_KD_NODE_MAJOR" -lt 18 ]; then
    KD_NODE_OLD_VERSION="$_KD_NODE_MAJOR.$_KD_NODE_MINOR.$_KD_NODE_PATCH"
    return 1
  fi
  KD_NODE_BIN="$p"
  KD_NODE_VERSION="$_KD_NODE_MAJOR.$_KD_NODE_MINOR.$_KD_NODE_PATCH"
  return 0
}

# 成功时设置 KD_NODE_BIN（绝对/带引号的候选路径）与 KD_NODE_VERSION，返回 0；找不到返回 1。
kd_find_node() {
  KD_NODE_BIN=""
  KD_NODE_VERSION=""
  KD_NODE_OLD_VERSION=""
  local p="" best_path="" best_version="" bmajor=0 bminor=0 bpatch=0

  # 1) 正常 PATH 里叫 node 的那个优先（尊重用户已经在终端选好的版本）。
  p="$(type -P node 2>/dev/null || true)"
  if [ -n "$p" ] && kd_node_accept "$p"; then
    return 0
  fi

  # 2) Homebrew（Apple Silicon / Intel）与系统路径。Finder 双击不会加载 shell 的 PATH 配置。
  for p in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    if [ -x "$p" ] && [ ! -d "$p" ] && kd_node_accept "$p"; then
      return 0
    fi
  done

  # 3) nvm：不 source nvm.sh（那是交互式 shell 的事），直接看它按版本安装的目录。
  #    目录名是版本但不是权威：仍以二进制自己报告的版本为准，选 >=18 中最高的。
  if [ -n "${HOME:-}" ] && [ -d "$HOME/.nvm/versions/node" ]; then
    for p in "$HOME"/.nvm/versions/node/v*/bin/node; do
      [ -x "$p" ] && [ ! -d "$p" ] || continue
      if kd_node_accept "$p"; then
        if [ -z "$best_path" ] \
          || [ "$_KD_NODE_MAJOR" -gt "$bmajor" ] \
          || { [ "$_KD_NODE_MAJOR" -eq "$bmajor" ] && [ "$_KD_NODE_MINOR" -gt "$bminor" ]; } \
          || { [ "$_KD_NODE_MAJOR" -eq "$bmajor" ] && [ "$_KD_NODE_MINOR" -eq "$bminor" ] && [ "$_KD_NODE_PATCH" -gt "$bpatch" ]; }; then
          best_path="$p"
          best_version="$_KD_NODE_MAJOR.$_KD_NODE_MINOR.$_KD_NODE_PATCH"
          bmajor="$_KD_NODE_MAJOR"
          bminor="$_KD_NODE_MINOR"
          bpatch="$_KD_NODE_PATCH"
        fi
      fi
    done
  fi
  if [ -n "$best_path" ]; then
    KD_NODE_BIN="$best_path"
    KD_NODE_VERSION="$best_version"
    return 0
  fi
  KD_NODE_BIN=""
  KD_NODE_VERSION=""
  return 1
}

# 找不到可用 Node 时打印可操作的中文诊断并返回 1；静默成功时不输出任何内容。
# 用法：kd_require_node "启动失败" 或 kd_require_node "取码失败"
kd_require_node() {
  local title="${1:-运行失败}"
  if kd_find_node; then
    return 0
  fi
  printf '\n [%s] 没找到可用的 Node.js（需要 18 或更新版本）。\n' "$title"
  if [ -n "$KD_NODE_OLD_VERSION" ]; then
    printf ' 只找到旧版本：%s\n' "$KD_NODE_OLD_VERSION"
  fi
  printf ' 已查找：PATH → Homebrew（/opt/homebrew/bin、/usr/local/bin）→ /usr/bin → ~/.nvm/versions/node/*/bin/node\n'
  printf ' 安装/升级 LTS：https://nodejs.org/   或 Homebrew：brew install node\n\n'
  return 1
}

# 双击打开的 Terminal 才暂停等按键；非交互运行（测试/重定向）不阻塞。
kd_pause_if_tty() {
  if [ -t 0 ]; then
    read -n 1 -s -r -p "${1:-按任意键关闭…}" || true
    printf '\n'
  fi
}
