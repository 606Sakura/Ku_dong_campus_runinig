#!/bin/bash
# 给已构建好的 helper 签名并校验 debugger entitlement。
# 用法：
#   native/macos/sign.sh [binary]                默认 dist/kudong-mac-helper
#   CODESIGN_IDENTITY="Developer ID Application: ..." native/macos/sign.sh
# 默认 ad-hoc（"-"）：无需 Apple 开发者账号，但其他 Mac 首次运行仍可能要在 Finder 右键打开。
# 给了 CODESIGN_IDENTITY 时自动加 --options runtime --timestamp（发布版可再 notarytool 公证）。
set -eu

HERE="$(CDPATH= cd -- "$(dirname -- "$0")" >/dev/null && pwd -P)"
BIN="${1:-$HERE/dist/kudong-mac-helper}"
ENT="$HERE/KudongMacHelper.entitlements"
IDENTITY="${CODESIGN_IDENTITY:--}"

if [ ! -f "$BIN" ]; then
  echo "找不到待签名文件：${BIN}（先在 macOS 上运行 native/macos/build.sh）" >&2
  exit 1
fi
if [ ! -f "$ENT" ]; then
  echo "找不到 entitlements：$ENT" >&2
  exit 1
fi
if ! command -v codesign >/dev/null 2>&1; then
  echo "找不到 codesign（应在 /usr/bin/codesign；本脚本只能在 macOS 上运行）" >&2
  exit 1
fi

if [ "$IDENTITY" = "-" ]; then
  # ad-hoc：与站点工具同思路，但这里是发布时预签，不在用户机器上运行时改签。
  codesign --force --sign - --identifier "com.kudong.mac-helper" --entitlements "$ENT" "$BIN"
else
  codesign --force --options runtime --timestamp --sign "$IDENTITY" \
    --identifier "com.kudong.mac-helper" --entitlements "$ENT" "$BIN"
fi

codesign --verify --strict --verbose=2 "$BIN"

# codesign -d --entitlements :- 把已嵌入的 entitlement plist 输出到 stdout（stderr 是签名信息）。
# 不用管道 + grep -q，避免 pipefail/提前退出把成功误判。
ENT_OUT="$(codesign -d --entitlements :- "$BIN" 2>/dev/null || true)"
case "$ENT_OUT" in
  *com.apple.security.cs.debugger*) ;;
  *)
    echo "签名校验失败：$BIN 没有嵌入 com.apple.security.cs.debugger" >&2
    codesign -d --entitlements :- "$BIN" >&2 || true
    exit 1
    ;;
esac

codesign -dv --verbose=4 "$BIN" 2>&1 | grep -E 'Identifier|TeamIdentifier|Signature|Runtime|flags' || true
echo "签名 OK：${BIN}（${IDENTITY}，含 com.apple.security.cs.debugger）"
