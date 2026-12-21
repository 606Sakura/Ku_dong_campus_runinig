#!/bin/bash
# macOS 版「取绑定码并绑定」—— 与 get-bind-code.cmd 等价。
#
# 取码走 tools/mac-scan.js 的分层实现：先扫小程序落盘数据（零权限、约 1 秒），
# 没命中再提权跑 lldb 扫微信进程内存（会弹一次管理员密码）。
# 附加被拒时脚本会打 KD_TOKEN_ERROR=PERMISSION 并直接给粘贴/迁移步骤，不再让人反复点。
cd "$(dirname "$0")" || exit 1

if [ -z "$PORT" ]; then PORT=8787; fi

echo
echo " === 自动配置（从微信小程序包解出平台地址与签名密钥）==="
echo " 前提：Mac 微信已登录，并且打开过「校园跑」小程序首页。"
echo
node tools/auto-config.js
AUTO=$?
if [ "$AUTO" -eq 2 ]; then
  echo
  echo " [提示] 没找到小程序包。可以先打开一次小程序再重试，"
  echo "        或手工填 config.local.json（见 docs/macOS.md）。"
elif [ "$AUTO" -ne 0 ]; then
  echo
  echo " [提示] 没能自动检测到完整配置，见上面的说明。"
fi

echo
echo " === 取码并绑定 ==="
echo " 1) 电脑微信已登录"
echo " 2) 「校园跑」小程序已打开并停在首页"
echo " 3) 需要时会弹一次管理员密码（lldb 读取微信内存）"
echo
node tools/get-bind-code.js --bind
if [ $? -ne 0 ]; then
  echo
  echo " [失败] 没能自动取码。按上面的提示处理，或用粘贴/迁移路径（见 docs/macOS.md）。"
else
  echo
  echo " [OK] 已绑定。回到网页继续。"
fi
read -n 1 -s -r -p "按任意键关闭…"
echo