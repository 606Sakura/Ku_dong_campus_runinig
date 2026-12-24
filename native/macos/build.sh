#!/bin/bash
# 在 macOS 上编译、lipo、签名、校验并回填固定哈希清单（U05）。
#   bash native/macos/build.sh                                   # ad-hoc 签名 + 更新 checksums.json
#   CODESIGN_IDENTITY="Developer ID Application: ..." bash native/macos/build.sh
#   bash native/macos/build.sh --skip-sign                       # 只编译/lipo（不更新清单）
# 只能在 macOS 上运行（需要 clang + lipo + codesign；从源码构建需要 Xcode CLT，运行预编译
# 发布资产不需要 lldb/CLT）。Windows 无法执行本脚本；可在 Windows 上做的是 bash -n 语法检查。
set -eu

HERE="$(CDPATH= cd -- "$(dirname -- "$0")" >/dev/null && pwd -P)"
SRC="$HERE/kudong_mac_helper.c"
OUT="$HERE/dist/kudong-mac-helper"
BUILD_DIR="$HERE/build"
DIST_DIR="$HERE/dist"
MIN_MACOS="${KD_MACOS_MIN:-10.13}"
SKIP_SIGN="${KD_SKIP_SIGN:-0}"

for arg in "$@"; do
  case "$arg" in
    --skip-sign) SKIP_SIGN=1 ;;
    *) echo "未知参数：${arg}（只支持 --skip-sign）" >&2; exit 64 ;;
  esac
done

if [ "$(uname -s)" != "Darwin" ]; then
  echo "build.sh 只能在 macOS 上运行（当前：$(uname -s)）；Windows 上无法编译 Mach-O 可执行文件。" >&2
  exit 1
fi
if [ ! -f "$SRC" ]; then echo "找不到源码：$SRC" >&2; exit 1; fi

CC="${KD_CC:-}"
SDKROOT=""
if [ -z "$CC" ] && [ -x /usr/bin/xcrun ]; then
  CC="$(/usr/bin/xcrun --find clang 2>/dev/null || true)"
fi
if [ -z "$CC" ] && [ -x /usr/bin/clang ]; then CC=/usr/bin/clang; fi
if [ -z "$CC" ] || [ ! -x "$CC" ]; then
  echo "找不到 clang：请先安装 Xcode 命令行工具（xcode-select --install），或用 KD_CC 指定编译器。" >&2
  exit 1
fi
if [ -x /usr/bin/xcrun ]; then
  SDKROOT="$(/usr/bin/xcrun --sdk macosx --show-sdk-path 2>/dev/null || true)"
fi

LIPO="$(command -v lipo || true)"
SHASUM="$(command -v shasum || true)"
AWK="$(command -v awk || true)"
if [ -z "$LIPO" ] || [ -z "$SHASUM" ] || [ -z "$AWK" ]; then
  echo "缺少系统工具 lipo / shasum / awk。" >&2
  exit 1
fi
if [ "$SKIP_SIGN" != "1" ] && ! command -v codesign >/dev/null 2>&1; then
  echo "缺少 codesign（应在 /usr/bin/codesign）。" >&2
  exit 1
fi

rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR" "$DIST_DIR"

CFLAGS="-std=c11 -O2 -Wall -Wextra -Wno-deprecated-declarations -mmacosx-version-min=$MIN_MACOS"
if [ -n "$SDKROOT" ]; then
  # shellcheck disable=SC2086
  "$CC" $CFLAGS -isysroot "$SDKROOT" -arch arm64 "$SRC" -o "$BUILD_DIR/kudong-mac-helper-arm64"
  # shellcheck disable=SC2086
  "$CC" $CFLAGS -isysroot "$SDKROOT" -arch x86_64 "$SRC" -o "$BUILD_DIR/kudong-mac-helper-x86_64"
else
  # shellcheck disable=SC2086
  "$CC" $CFLAGS -arch arm64 "$SRC" -o "$BUILD_DIR/kudong-mac-helper-arm64"
  # shellcheck disable=SC2086
  "$CC" $CFLAGS -arch x86_64 "$SRC" -o "$BUILD_DIR/kudong-mac-helper-x86_64"
fi

"$LIPO" -create "$BUILD_DIR/kudong-mac-helper-arm64" "$BUILD_DIR/kudong-mac-helper-x86_64" -output "$OUT"
chmod 755 "$OUT"

ARCHS="$("$LIPO" -archs "$OUT")"
case " $ARCHS " in
  *" arm64 "*) ;;
  *) echo "lipo 结果缺少 arm64：$ARCHS" >&2; exit 1 ;;
esac
case " $ARCHS " in
  *" x86_64 "*) ;;
  *) echo "lipo 结果缺少 x86_64：$ARCHS" >&2; exit 1 ;;
esac
echo "编译 OK：${OUT}（archs: ${ARCHS}）"

if [ "$SKIP_SIGN" = "1" ]; then
  echo "已跳过签名（--skip-sign）：只生成未签名 universal 用于编译检查，不前移固定哈希清单。"
  "$LIPO" -info "$OUT"
  exit 0
fi

# 先签名再做哈希：codesign 会改写 Mach-O（嵌入签名/entitlement），必须固定最终字节。
/bin/bash "$HERE/sign.sh" "$OUT"

HASH="$("$SHASUM" -a 256 "$OUT" | "$AWK" '{print $1}')"
printf '%s  kudong-mac-helper\n' "$HASH" > "$DIST_DIR/SHA256SUMS"
cp "$DIST_DIR/SHA256SUMS" "$DIST_DIR/kudong-mac-helper.sha256"
(cd "$DIST_DIR" && "$SHASUM" -a 256 -c SHA256SUMS)

if command -v node >/dev/null 2>&1; then
  node "$HERE/update_manifest.js" "$OUT"
else
  echo "提示：node 不在 PATH；请手动把下面哈希回填 checksums.json 的 assets.universal.sha256：" >&2
  echo "$HASH" >&2
fi

echo "发布资产：$OUT"
echo "校验清单：$DIST_DIR/SHA256SUMS"
echo "SHA-256 ：$HASH"
echo "提醒：ad-hoc 签名未公证时，其他 Mac 首次运行仍可能要在 Finder 右键打开；对外分发建议用 Developer ID + notarytool。"
