#!/bin/bash
# macOS 版「取绑定码并绑定」—— 与 get-bind-code.cmd 等价，但**不读微信进程内存**。
#
# 为什么不同：macOS 上读微信进程内存需要 task_for_pid + root + 代码签名 entitlement，
# 不可靠。这里只做能可靠做到的事 —— 从微信小程序包里解出 baseUrl 与 signSecret。
# 绑定码（token/device-id）是登录后才存在于内存的运行时值，只能粘贴：
#   在 Windows 上跑一次 node tools/取绑定码.js，把输出的 Base64 复制过来。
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
echo " === 绑定码 ==="
echo " macOS 上不读取微信进程内存，绑定码需要粘贴。两种来源："
echo "   1) 从 Windows 迁整套状态（含已绑定账号）："
echo "        node tools/migrate-from-windows.js <Windows仓库目录>"
echo "   2) 在 Windows 上单独取码：node tools\\取绑定码.js，复制输出的 Base64"
echo
echo " 拿到码之后："
echo "   启动服务（双击 启动.command 或 node server.js）"
echo "   → 页面「连接你的身份」粘贴 → 点「连接身份」"
echo
read -n 1 -s -r -p "按任意键关闭…"
echo