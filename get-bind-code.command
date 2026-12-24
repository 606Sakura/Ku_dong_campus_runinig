#!/bin/bash
# macOS 版「取绑定码并绑定」—— 与 get-bind-code.cmd 等价，兼容 macOS bash 3.2，必须保持 LF。
#
# 取码走 tools/get-bind-code.js 的 macOS 分支：先扫小程序落盘数据（零权限），
# 没命中再按 tools/mac-scan.js 选择的后端读取微信内存（可能是原生 helper 或 lldb，按当前实现为准；
# 需要时会弹一次管理员密码）。附加被拒等错误会打 KD_TOKEN_ERROR=… 并给出粘贴/迁移步骤。
# 本脚本在跑任何 node 命令前用共享探测函数找 Node >= 18（Finder 双击的 PATH 常常不含 Homebrew/nvm）。

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")" >/dev/null && pwd -P)" || exit 1
cd "$ROOT" || exit 1

if [ ! -r "$ROOT/packaging/macos/lib/node.sh" ]; then
  echo
  echo " [取码失败] 找不到 packaging/macos/lib/node.sh，安装包可能不完整。"
  echo
  exit 1
fi
# shellcheck disable=SC1091
. "$ROOT/packaging/macos/lib/node.sh"

if ! kd_require_node "取码失败"; then
  kd_pause_if_tty
  exit 1
fi
NODE="$KD_NODE_BIN"
NODE_DIR="$(dirname "$NODE")"
export PATH="$NODE_DIR:$PATH"

if [ -z "${PORT:-}" ]; then PORT=8787; fi
export PORT

echo
echo "  使用 Node ${KD_NODE_VERSION}（${NODE}）"
echo " === 自动配置（从微信小程序包解出平台地址与签名密钥）==="
echo " 前提：Mac 微信已登录，并且打开过「校园跑」小程序首页。"
echo
"$NODE" "$ROOT/tools/auto-config.js"
AUTO=$?
if [ "$AUTO" -eq 2 ]; then
  echo
  echo " [提示] 没找到小程序包。可以先打开一次小程序再重试，"
  echo "        或手工填 config.local.json（见 docs/macOS.md）。"
elif [ "$AUTO" -ne 0 ]; then
  echo
  echo " [提示] 没能自动检测到完整配置，见上面的说明。下面仍会尝试取码。"
fi

echo
echo " === 取码并绑定 ==="
echo " 1) 电脑微信已登录"
echo " 2) 「校园跑」小程序已打开并停在首页"
echo " 3) 先探落盘（通常无需密码）；没命中才会读微信内存，需要时会弹一次管理员密码"
echo
"$NODE" "$ROOT/tools/get-bind-code.js" --bind
BIND=$?
if [ "$BIND" -ne 0 ]; then
  echo
  echo " [失败] 没能自动取码（退出码 ${BIND}）。按上面的提示处理，或用粘贴/迁移路径（见 docs/macOS.md）。"
else
  echo
  echo " [OK] 已绑定。回到网页继续。"
fi
kd_pause_if_tty
echo
exit "$BIND"
