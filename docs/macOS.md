# 在 macOS 上使用

本项目是零依赖的 Node 本地 Web 应用，macOS 上 `node server.js` 就能跑。
和 Windows 的差别只在**取码**这一环 —— 下面先说清为什么，再给操作步骤。

---

## 1. 先理解：Mac 上「取码」是两件事

原流程里它们被一条命令串起来了，Mac 上必须拆开，因为可行性完全不同：

| 值 | 是什么 | Mac 能自动拿吗 |
|---|---|---|
| `baseUrl` + `signSecret` | 平台地址与签名密钥，**写死在小程序的 `app-service.js` 里**（静态值） | ✅ 能。解 `__APP__.wxapkg` 即可，纯 `crypto` 运算 |
| 绑定码里的 `t` / `d` / `f` | token / device-id / 设备指纹，**登录后才存在于小程序内存里**（运行时值） | ❌ 不能。读进程内存需要 `task_for_pid` + root + 代码签名 entitlement，不可靠 |

所以 Mac 上的分工是：

- **平台配置 → 自动解包**（`node tools/auto-config.js`）
- **绑定码 → 从 Windows 迁移，或粘贴已有码**（见第 3 节）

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

```bash
git clone <本仓库地址> auto-run-checkin
cd auto-run-checkin
chmod +x 启动.command get-bind-code.command 取绑定码并绑定.command tools/qa/run-qa.sh
```

> 仓库已用 `git update-index --chmod=+x` 记录了执行位（100755），所以 `git clone`
> 下来直接双击就能跑。上面的 `chmod +x` 只在文件从 zip / 网盘拷贝、丢了执行位时才需要。

---

## 3. 拿到绑定码（三选一）

### 3.1 整套迁移（推荐 —— 你已经有 Windows 在跑）

把 Windows 上的 `state.json`（含已绑定账号）和 `config.local.json`（含平台配置）一起搬过来：

```bash
node tools/migrate-from-windows.js /Volumes/你的U盘/auto-run-checkin      # 实跑
node tools/migrate-from-windows.js /Volumes/你的U盘/auto-run-checkin --dry # 只看不写
```

它会：
- 打印摘要（账号数、是否含 token、baseUrl 长度与 signSecret 前 4 位 —— **不打印完整密钥**）；
- 目标已有同名文件时**先备份**成 `state.pre-migrate-<时间戳>.json`，不静默覆盖；
- 迁完直接 `node server.js` 或双击 `启动.command` 就能用，已绑定账号无需重绑。

这是最省事、也最不容易出错的路径。

### 3.2 在 Windows 上单独取码

```bash
# 在 Windows 那台机器上
node tools/取绑定码.js          # 打印一串 Base64，复制整串
```

回到 Mac，粘贴到网页「连接你的身份」框里，点「连接身份」。

### 3.3 只有 Mac，没有 Windows

这一步需要另一台能跑 Windows 取码工具的机器，或一个已经取好的绑定码。
没有的话首次绑定过不去 —— 这是平台机制决定的，不是本项目的限制。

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
| 网页「一键读取微信信息」提示粘贴 | 这是**预期行为**，macOS 上不读进程内存。用「从剪贴板粘贴」 |

---

## 7. 跑自检与 QA

```bash
npm test                     # 纯 Node 自检，不依赖平台
tools/qa/run-qa.sh           # Playwright 浏览器验收（需要 npx playwright install chromium）
```

`run-qa.sh` 是 `run-qa.ps1` 的等价移植：起假平台 → 起被测服务 → 交互验收 → 视觉验收 → 端点覆盖汇总。
它会用临时 state 副本，**绝不碰你的真实 `state.json`**。

> `run-qa.sh` 在 macOS 上尚未实机验证（开发机是 Windows），只做了语法与路径审查。
> 跑挂了请把输出贴出来。

---

## 8. Mac 与 Windows 的能力对照

| 能力 | Windows | macOS |
|---|---|---|
| 服务 / 网页 / 轨迹 / 提交 / 排期 | ✅ | ✅ |
| 自动解包取 `baseUrl` + `signSecret` | ✅ | ✅ |
| 一键读进程内存取绑定码 | ✅ | ❌ 改用粘贴 / 迁移 |
| 双击启动器 | `启动.cmd` | `启动.command` |
| 演示模式（零配置跑通全流程） | ✅ | ❌ 强制真实配置 |
| QA 驱动 | `tools/qa/run-qa.ps1` | `tools/qa/run-qa.sh` |
| `npm test` | ✅ | ✅（同一套，纯 Node） |