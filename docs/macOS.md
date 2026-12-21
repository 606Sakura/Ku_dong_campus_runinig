# 在 macOS 上使用

本项目是零依赖的 Node 本地 Web 应用，macOS 上 `node server.js` 就能跑。
取码现在**也能一键**，但走的是与 Windows 不同的两条路 —— 下面先说清为什么，再给操作步骤。

---

## 1. 先理解：Mac 上「取码」是两件事

| 值 | 是什么 | Mac 能自动拿吗 |
|---|---|---|
| `baseUrl` + `signSecret` | 平台地址与签名密钥，**写死在小程序的 `app-service.js` 里**（静态值） | ✅ 能。解 `__APP__.wxapkg` 即可，纯 `crypto` 运算 |
| 绑定码里的 `t` / `d` / `f` | token / device-id / 设备指纹，**登录后才存在于小程序内存里**（运行时值） | ⚠️ 分层：先探落盘（零权限），没命中再提权 `lldb` 扫内存 |

所以 Mac 上的分工是：

- **平台配置 → 自动解包**（`node tools/auto-config.js`）
- **绑定码 → `tools/mac-scan.js`**（第 1 层磁盘、第 2 层 lldb）

### 1.1 第 2 层的硬约束，先说在前面

macOS 没有 Windows 的 `ReadProcessMemory`。读别的进程要先 `task_for_pid`，**必须 root**；
Apple 签名的 `/usr/bin/lldb` 自带这个能力，所以我们借它，而不给自己签名。

两条官方机制会挡在前面，**这是平台限制，不是本项目没实现**：

- **hardened runtime**：原版微信可能拒绝**任何**附加。此时 `task_for_pid` 返回 `KERN_FAILURE(5)`，
  lldb 报 `attach failed: Operation not permitted`。本工具会打出 `KD_TOKEN_ERROR=PERMISSION`
  并直接给粘贴/迁移步骤，**不会再让你反复点**。
- **没有 Xcode 命令行工具就没有 lldb**：`xcode-select --install`。

另外两条已知代价：

- **附加期间微信会被暂停**，通常 2~20 秒（扫完立刻 `Detach`，微信随即恢复）；
- **小程序不把 token 落盘**：Windows 微信 4.x 实测 `applet/local`、`mmkv` 里都没有 `sunshine-run`，
  所以第 1 层命中率低，多数情况会走到提权扫描。

> **macOS 不提供演示模式**：没配好 `baseUrl` 时服务会直接启动失败并打印两种配置方式，
> 而不是像 Windows 那样进演示模式。演示模式会让人误以为工具能用、实际提交不了。

---

## 2. 环境准备

```bash
node --version      # 需要 >= 18
```

没装 Node 的话：

```bash
brew install node   # 或去 https://nodejs.org/ 下 LTS 版
```

取码第 2 层要 lldb（Xcode 命令行工具带）：

```bash
xcode-select --install      # 没装过才需要；已装会提示 already installed
xcode-select -p             # 有输出即已就绪
```

```bash
git clone <本仓库地址> auto-run-checkin
cd auto-run-checkin
chmod +x 启动.command get-bind-code.command 取绑定码并绑定.command tools/qa/run-qa.sh
```

> 仓库已用 `git update-index --chmod=+x` 记录了执行位（100755），所以 `git clone`
> 下来直接双击就能跑。上面的 `chmod +x` 只在文件从 zip / 网盘拷贝、丢了执行位时才需要。

---

## 3. 拿到绑定码

### 3.1 一键取码（主路径）

双击 **`取绑定码并绑定.command`**，或在终端：

```bash
node tools/取绑定码.js          # 打印 Base64（会弹一次管理员密码）
node tools/取绑定码.js --mask   # 只看字段长度，适合排查
node tools/取绑定码.js --bind   # 取码后直接 POST 到本机服务完成绑定
```

网页上也有同一个入口：绑定页点「一键读取微信信息」，结果会直接填进输入框并自动连接。

流程与代价：

```
第 1 层  扫 ~/Library/Containers/com.tencent.xinWeChat/.../radium/users/<hash>/
         的 applet/local、mmkv 等  → 约 1 秒、零权限
         ↓ 没命中
第 2 层  osascript 弹一次管理员密码 → lldb 附加 WeChatAppEx/Wechat/Weixin → 扫内存
         ↓ 附加被拒
第 3 层  KD_TOKEN_ERROR=PERMISSION + 直接给下面的迁移/粘贴步骤，不再重试
```

只看第 1 层、不弹密码：

```bash
node tools/mac-scan.js --dry
```

### 3.2 迁移整套状态（附加热门，零风险）

已经有一台 Windows 在跑？把 `state.json`（含已绑定账号）和 `config.local.json` 一起搬过来：

```bash
node tools/migrate-from-windows.js /Volumes/你的U盘/auto-run-checkin      # 实跑
node tools/migrate-from-windows.js /Volumes/你的U盘/auto-run-checkin --dry # 只看不写
```

它会打印摘要（账号数、是否含 token、baseUrl 长度、signSecret 前 4 位 —— **不打印完整密钥**），
目标已有同名文件时**先备份**成 `state.pre-migrate-<时间戳>.json`，迁完直接 `启动.command` 就能用。

### 3.3 在 Windows 上单独取码再粘贴

```bash
# 在 Windows 那台机器上
node tools/取绑定码.js          # 打印一串 Base64，复制整串
```

回到 Mac，粘贴到网页「连接你的身份」框里，点「连接身份」。

### 错误码对照

| 码 | 退出 | 含义 | 下一步 |
|---|---|---|---|
| `KD_TOKEN_ERROR=NO_WECHAT` | 2 | 没有微信进程 | 先登录 Mac 微信 |
| `KD_TOKEN_ERROR=NO_CLT` | 4 | 没装 Xcode 命令行工具 | `xcode-select --install` |
| `KD_TOKEN_ERROR=PERMISSION` | 3 | 微信拒绝被附加 | **改用 3.2 / 3.3**，重试无用 |
| `KD_TOKEN_ERROR=NOT_FOUND` | 5 | 附加成功但内存里没有 | 打开校园跑小程序首页后重试一次 |
| `KD_TOKEN_ERROR=USER_CANCEL` | 6 | 密码框被取消 | 再跑一次，或改用 3.2 / 3.3 |

---

## 4. 启动

### 双击启动

双击 **`启动.command`**（等价于 Windows 的 `启动.cmd`）。

首次会被 Gatekeeper 拦一次，提示「无法打开，因为无法验证开发者」。做法：

> 在 Finder 里 **右键 → 打开** → 在弹窗里再点「打开」。只需一次，之后双击就正常了。

如果连「打开」按钮都没有，去 **系统设置 → 隐私与安全性**，滚动到底部点「仍要打开」。

### 终端启动

```bash
node server.js
# 或换个端口
PORT=9000 node server.js
```

然后浏览器打开 http://127.0.0.1:8787/ 。

---

## 5. 自动检测平台配置

```bash
node tools/auto-config.js --dry    # 只报告找到了什么，不写文件
node tools/auto-config.js          # 写进 config.local.json
```

它会扫描下面这些布局（路径核对过三个独立开源实现的源码，完全一致）：

| 微信版本 | 路径 |
|---|---|
| 4.1.7+ / 4.2.x | `~/Library/Containers/com.tencent.xinWeChat/Data/Documents/app_data/radium/users/{hash}/applet/packages/{appid}/{n}/__APP__.wxapkg` |
| 4.0.x ~ 4.1.6 | `~/Library/Containers/com.tencent.xinWeChat/Data/Documents/app_data/radium/Applet/packages/{appid}/{n}/__APP__.wxapkg` |
| 3.x | `~/Library/Containers/com.tencent.xinWeChat/Data/.wxapplet/packages/{appid}/{n}/__APP__.wxapkg` |
| 老的非沙盒安装 | `~/Library/Application Support/WeChat/Applet/packages` |
| 2.0b4.0.9 时代 | `.../2.0b4.0.9/WeApp/LocalCache/release/{appid}/{ver}/*.wxapkg` |

两个坑已经处理掉了：

- **`Applet` 与 `applet` 大小写不同**（4.0 大写，4.1.7+ 小写）。大小写不敏感的 APFS 上等价，
  大小写敏感的卷上不通 —— 两套都列，并按 `realpath` 去重，不会把同一个包扫两遍。
- **3.x 的 `.wxapplet/Applet/{32 位 hash}/` 里是运行时存储与日志，没有 wxapkg**。
  那个 hash 是账号 wxid 的 MD5，不是 appid。

前提：Mac 微信已登录，并且**打开过「校园跑」小程序首页**（包才会落盘）。

解包只在内存里做，不落盘；密钥只打印前 4 位。

### 找不到包时自查

```bash
find ~/Library -name "*.wxapkg" 2>/dev/null | head -20
```

如果扫到的路径不在上表里，说明你的微信版本用了别的布局 ——
把路径发出来，或直接手工填 `config.local.json`（见 `docs/接入新学校.md`）。

---

## 6. 故障排查

| 现象 | 原因与处理 |
|---|---|
| `[启动失败] macOS 上需要真实平台配置` | 没配 `baseUrl`。跑 `node tools/auto-config.js`，或用迁移工具 |
| 双击 `启动.command` 没反应 | 执行位丢了：`chmod +x 启动.command`。也可能是 Gatekeeper 拦截，见第 4 节 |
| `command not found: node` | 没装 Node，或 nvm 只在交互式 shell 生效。双击启动时 PATH 可能不含 nvm 的路径，用绝对路径或在终端里 `node server.js` |
| 端口被占用 | `lsof -nP -iTCP:8787 -sTCP:LISTEN`，或 `PORT=9000 node server.js` |
| 自动检测找不到包 | 先打开一次小程序首页；再跑 `find ~/Library -name "*.wxapkg"` 确认路径 |
| 取码报 `KD_TOKEN_ERROR=NO_CLT` | 没装 Xcode 命令行工具：`xcode-select --install` |
| 取码报 `KD_TOKEN_ERROR=PERMISSION` | 微信 hardened runtime 拒绝附加。**重试无用**，改用第 3.2 迁移或 3.3 粘贴 |
| 取码报 `KD_TOKEN_ERROR=NO_WECHAT` | 微信没登录，或进程名不在 `WeChatAppEx/Wechat/Weixin` 里。先登录并停在校园跑首页 |
| 取码报 `KD_TOKEN_ERROR=NOT_FOUND` | 附加成功但内存里没有。把小程序退到首页再进一次（触发新请求）后重试 |
| 取码时微信卡住几秒 | 预期行为：lldb 附加会暂停进程，扫完立刻 `Detach`。通常 2~20 秒 |
| 网页「一键读取微信信息」提示粘贴 | 取码失败时会这样收尾。先看终端里的 `KD_TOKEN_ERROR`，再决定重试还是粘贴 |
| 密码框弹了两次 | 每轮只弹一次；两次说明第一次被取消后重跑了。取消后直接用 3.2 / 3.3 更快 |

---

## 7. 跑自检与 QA

```bash
npm test                     # 纯 Node 自检，不依赖平台（含 verify_mac_scan.js 的 36 项）
tools/qa/run-qa.sh           # Playwright 浏览器验收（需要 npx playwright install chromium）
```

`run-qa.sh` 是 `run-qa.ps1` 的等价移植：起假平台 → 起被测服务 → 交互验收 → 视觉验收 → 端点覆盖汇总。
它会用临时 state 副本，**绝不碰你的真实 `state.json`**，并把真实计时压缩到 1%（`KD_TIME_SCALE=0.01`）
—— 被测服务与假平台共用同一系数，否则一次提交要等满 600s，浏览器断言必然超时。

已验证版本：`@playwright/cli 0.1.17` + `chromium-1217`，16 项交互 + 7 项视觉全通过（在 Windows 上实跑）。

> `run-qa.sh` 在 macOS 上尚未实机验证（开发机是 Windows），只做了语法与路径审查。
> 跑挂了请把输出贴出来。

macOS 取码的离线自检（不碰真实微信、不弹密码）：

```bash
node tools/verify_mac_scan.js     # 36 项：磁盘探测、提权命令转义、附加被拒判定、lldb 脚本形状
node tools/mac-scan.js --dry      # 只探落盘，看命中了哪些文件
```

---

## 8. Mac 与 Windows 的能力对照

| 能力 | Windows | macOS |
|---|---|---|
| 服务 / 网页 / 轨迹 / 提交 / 排期 | ✅ | ✅ |
| 自动解包取 `baseUrl` + `signSecret` | ✅ | ✅ |
| 一键取绑定码（读进程内存） | ✅ 直接 `ReadProcessMemory` | ⚠️ 分层：先探落盘 → 提权 lldb 扫内存 |
| 取码需要管理员密码 | 否（管理员权限只在小程序同权限时才要） | 是，每次取码弹一次 |
| 取码需要额外工具 | 无（PowerShell 内置） | Xcode 命令行工具（提供 lldb） |
| 微信拒绝附加时 | — | `KD_TOKEN_ERROR=PERMISSION`，退回粘贴/迁移 |
| 双击启动器 | `启动.cmd` | `启动.command` |
| 双击取码 | `get-bind-code.cmd` | `get-bind-code.command` |
| 演示模式（零配置跑通全流程） | ✅ | ❌ 强制真实配置 |
| QA 驱动 | `tools/qa/run-qa.ps1` | `tools/qa/run-qa.sh` |
| `npm test` | ✅ | ✅（同一套，纯 Node） |