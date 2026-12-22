# 在 macOS 上使用

本项目是零依赖的 Node 本地 Web 应用，macOS 上 `node server.js` 就能跑。
现在提供两条启动路径：

- **双击 `启动.command`**：前台在 Terminal 里运行，适合临时使用、能直接看到日志；
- **LaunchAgent（可选安装）**：登录后后台常驻、异常退出后自动拉起，不需要开着 Terminal 窗口。

取码仍是 macOS 与 Windows 不同的部分：先探落盘，再按可用后端读取微信内存；失败可粘贴或迁移。

---

## 1. 先理解：Mac 上「取码」是两件事

| 值 | 是什么 | Mac 能自动拿吗 |
|---|---|---|
| `baseUrl` + `signSecret` | 平台地址与签名密钥，**写死在小程序的 `app-service.js` 里**（静态值） | ✅ 能。解 `__APP__.wxapkg` 即可，纯 `crypto` 运算 |
| 绑定码里的 `t` / `d` / `f` | token / device-id / 设备指纹，**登录后才存在于小程序内存里**（运行时值） | ⚠️ 分层：先探落盘（零权限），没命中再提权读内存 |

分工：

- **平台配置 → 自动解包**（`node tools/auto-config.js`）
- **绑定码 → `tools/get-bind-code.js` → `tools/mac-scan.js`**：磁盘 → 原生 helper（可选）→ lldb → 粘贴/迁移

### 1.1 第 2 层的权限约束（hardened runtime，不是沙盒保护）

macOS 没有 Windows 的 `ReadProcessMemory`。读别的进程要先 `task_for_pid`，**通常需要 root**；同时调用方还须有调试权限：

- **hardened runtime**：微信是启用了 hardened runtime 的第三方 App，它可能拒绝 `task_for_pid`
  （常见表现是 `attach failed: Operation not permitted`）。即使以 root 运行 lldb 也可能被拒；
  Apple 的机制是给**调用方** `com.apple.security.cs.debugger`/调试授权，而不是改微信本体。
  本项目不改原版微信、不关闭 SIP。若最终得到 `KD_TOKEN_ERROR=PERMISSION`，就改用粘贴/迁移，别反复点。
- **lldb 需要 Xcode 命令行工具**：`/usr/bin/lldb` 由 CLT 提供；没装就 `xcode-select --install`。
- **原生 helper（可选后端）**：随发布包提供、预签 `com.apple.security.cs.debugger` 且 SHA-256 固定后才启用；
  仍需通过 `osascript` 弹一次管理员授权。未随包构建/哈希未固定时，`auto` 会自动跳过它、退回 lldb。
  实际是否命中取决于微信版本，首次使用请以本机结果为准。

已知代价：

- **lldb 附加期间微信会被暂停**，通常几秒到几十秒（扫完 `Detach`，微信随即恢复）；
  lldb 有单进程与整体超时预算，避免一直挂着。
- **弹密码框期间程序在等你**：整个网页取码最多约 **5 分钟（300 秒）**，其中单次提权等待上限 240 秒。
  看到系统弹窗请及时输入开机密码；取消会得到 `USER_CANCEL`，超时会得到 `TIMEOUT`（退出码 124）。
- **小程序多半不把 token 落盘**：Windows 微信 4.x 实测 `applet/local`、`mmkv` 里都没有 `sunshine-run`；
  第 1 层零权限磁盘探测成本低，但命中率低，多数情况仍要走提权。
- 自动取码器超时/页面断开时，父进程会 **SIGTERM → 等约 1.5 秒 → SIGKILL 整个进程组**，避免留下 osascript/lldb。

> **macOS 不提供演示模式**：没配好 `baseUrl` 时服务会直接启动失败并打印两种配置方式，
> 而不是进 Windows 那种演示模式。演示模式会让人误以为能用、实际提交不了。

### 1.2 选择取码后端

`tools/mac-scan.js` 支持 `--backend auto|native|lldb`，也可用环境变量 `KD_MAC_SCAN_BACKEND`
（命令行 `--backend` 优先于环境变量；默认 `auto`）：

| 后端 | 行为 |
|---|---|
| `auto`（默认） | 磁盘 → 原生 helper（存在且固定哈希通过时）→ lldb；用户取消授权/超时不再二次弹框 |
| `native` | 只用原生 helper（校验 SHA-256，需可执行、预签）；失败可用 lldb/粘贴 |
| `lldb` | 只用原 lldb 路线（需要 Xcode 命令行工具） |

```bash
# 需要排查时显式指定后端（网页「一键读取微信信息」会继承服务进程的环境变量）
KD_MAC_SCAN_BACKEND=lldb node tools/get-bind-code.js --json
node tools/mac-scan.js --backend native --dry   # 仅磁盘探测，不弹密码、不等于验证 helper 可用
```

如果 helper 报缺失/哈希不符，可先改用 `KD_MAC_SCAN_BACKEND=lldb` 或粘贴；不要手工改签来源不明的二进制。

---

## 2. 环境准备

### Node.js ≥ 18（必需）

两个 `.command` 入口都会**自动查找并校验 Node ≥18**，Finder 双击时 PATH 很精简也不怕：

1. **先用 PATH 里的 `node`**（尊重终端/nvm 已选版本）；
2. 若不是可执行文件或主版本 <18，继续找 Homebrew：`/opt/homebrew/bin/node`（Apple Silicon）、`/usr/local/bin/node`（Intel）；
3. 再找 `/usr/bin/node`；
4. 最后看 nvm：`~/.nvm/versions/node/v*/bin/node`，在 ≥18 的版本中选版本号最高的。
5. 找到后始终用带引号的绝对路径调用（路径可含空格/中文），并把该目录放到子进程 PATH 前面。

如果所有候选都太旧，会明确显示只找到的旧版本；不会运行到一半才报 `fetch is not defined` 或找不到 `node`。

```bash
node --version      # 需要 >= 18；macOS 上也可直接看启动器打印的 “Node ...”
brew install node   # Homebrew；或去 https://nodejs.org/ 下 LTS
# 用 nvm 的：nvm install 20 && nvm use 20（新开 Terminal 后 PATH 生效）
```

> 只有手动执行 `node server.js` / `node tools/...` 时才要求 `node` 已在当前 PATH。
> 启动器不 source `~/.nvm/nvm.sh`，只是直接检查 nvm 的安装目录。
> 升级 Node 或切换 nvm 版本后，若已装 LaunchAgent，请重跑安装脚本写入新的 Node 绝对路径。

### Xcode 命令行工具（只用 lldb 后端时）

```bash
xcode-select --install      # 没装过才需要
xcode-select -p             # 有输出即已就绪
/usr/bin/lldb --version     # 可选：确认 lldb 真能运行
```

原生 helper 后端不需要 lldb；它可由发布包自带并经哈希校验启用。当前默认 `auto` 会在 helper 不可用时退回 lldb。

### 获取代码与执行位

```bash
git clone <本仓库地址> auto-run-checkin
cd auto-run-checkin
chmod +x 启动.command get-bind-code.command 取绑定码并绑定.command \
         packaging/macos/run-agent.sh packaging/macos/install-agent.sh packaging/macos/uninstall-agent.sh \
         packaging/macos/lib/*.sh
```

仓库给已有 `.command` 记录了执行位；上面的 `chmod +x` 只在从 zip/网盘拷贝、执行位丢失时需要。
所有脚本均为 **LF + `#!/bin/bash`**，只使用 macOS 自带 **bash 3.2** 支持的语法。

---

## 3. 拿到绑定码

### 3.1 一键取码（主路径）

双击 **`get-bind-code.command`**（或中文别名 **`取绑定码并绑定.command`**，两者等价，别名只是转发）。
脚本先做同样的 Node ≥18 预检，再依次执行 `tools/auto-config.js` 与 `tools/get-bind-code.js --bind`。

流程：

```
第 1 层  扫 ~/Library/Containers/com.tencent.xinWeChat/.../radium/users/<hash>/
         的 applet/local、mmkv 等  → 零权限，命中可免密码
         ↓ 没命中
第 2 层  auto：原生 helper（若已随包提供且哈希通过）→ 回退 lldb
         osascript 弹一次管理员密码 → 读微信内存
         ↓ 被拒/无工具/超时/取消
第 3 层  给出中间文件提示与退出码；可改用粘贴（3.3）或迁移（3.2）
```

终端里也可以直跑（此处 `node` 需在你的 PATH）：

```bash
node tools/取绑定码.js          # 打印 Base64（可能弹一次管理员密码）
node tools/取绑定码.js --mask   # 只看字段长度，适合排查（仍可能读内存）
node tools/取绑定码.js --json   # 打印 {t,d,f,code}，明文仅排错
node tools/取绑定码.js --bind   # 取码后直接 POST 到本机服务完成绑定
```

网页上也提供同一入口：绑定页点「一键读取微信信息」，进度会依次提示落盘/管理员授权/原生 helper 或 lldb 扫描，
结果直接填进输入框；等待上限约 5 分钟。若失败，网页只显示白名单里的中文原因，不透传 stderr 原文或内存片段。

只想看第 1 层、不弹密码：

```bash
node tools/mac-scan.js --dry
```

### 3.2 迁移整套状态（已有一台 Windows 在跑）

把 `state.json`（含已绑定账号）和 `config.local.json` 一起搬过来：

```bash
node tools/migrate-from-windows.js /Volumes/你的U盘/auto-run-checkin      # 实跑
node tools/migrate-from-windows.js /Volumes/你的U盘/auto-run-checkin --dry # 只看不写
```

它会打印摘要（账号数、是否含 token、baseUrl 长度、signSecret 前 4 位 —— **不打印完整密钥**）；
目标已有同名文件时先备份为 `state.pre-migrate-<时间戳>.json`。迁完直接 `启动.command` 或启动 LaunchAgent 就能用。

### 3.3 在 Windows 上单独取码再粘贴

```bash
# 在 Windows 那台机器上
node tools\取绑定码.js          # 打印一串 Base64，复制整串
```

回到 Mac，粘贴到网页「连接你的身份」框，点「连接身份」。不需要 Xcode CLT、helper 或管理员密码。

### 3.4 取码退出码与错误码

`get-bind-code.command` **返回取码/绑定命令的退出码**（0 成功；Node 预检失败为 1）；
失败时终端最后通常印有 `KD_TOKEN_ERROR=<CODE>`。mac-scan 的码表：

| `KD_TOKEN_ERROR` | 退出码 | 含义 | 下一步 |
|---|---:|---|---|
| —（成功） | 0 | 拿到凭据；`--bind` 时本机绑定也成功 | 回网页继续 |
| `NO_WECHAT` | 2 | 没找到微信进程 | 先登录 Mac 微信并打开校园跑首页 |
| `PERMISSION` | 3 | hardened runtime 拒绝 `task_for_pid`；最终无可用内存后端 | 用 3.2 迁移或 3.3 粘贴；重试 lldb 通常无用 |
| `NO_CLT` | 4 | 找不到 lldb（缺 Xcode 命令行工具），且未由原生 helper 成功取到 | `xcode-select --install`，或改用粘贴/迁移 |
| `NOT_FOUND` | 5 | 内存读到了但没有凭据 | 把校园跑小程序退到首页再进一次，重试；仍失败用粘贴/迁移 |
| `USER_CANCEL` | 6 | 管理员授权弹窗被取消 | 再跑一次会重新弹框；也可直接用粘贴/迁移 |
| `NATIVE_MISSING` | 7 | 原生 helper 不存在/不可执行/没有固定哈希 | `auto` 通常会回退 lldb；最终仍是此码时改用 lldb/粘贴 |
| `NATIVE_FAILED` | 8 | helper 哈希不符、运行异常或输出不是有效绑定码 | 核对发布资产；重跑安装或直接粘贴/迁移 |
| `TIMEOUT` | 124 | **子侧**等待管理员授权或扫描超过自身预算 | 重试；弹窗出现时及时输入密码，或用粘贴/迁移 |
| `BAD_BACKEND` | 64 | `--backend`/`KD_MAC_SCAN_BACKEND` 不是 `auto`/`native`/`lldb` | 修改变量或去掉；一般 GUI 不会传它 |
| 其他（如 `1`） | 1 | 空结果、绑定 POST 失败或未知异常 | 看终端中文说明；需要时用粘贴/迁移 |

网页 `/bind/scan` 的稳定 `code` 映射：`permission`、`no_clt`、`user_cancel`、`not_found`、`no_wechat`、
`native_failed`（`NATIVE_MISSING` 或 `NATIVE_FAILED`）、`scan_timeout`（子侧 `TIMEOUT`）、
`scan_failed`（`BAD_BACKEND`/未知新码）、`timeout`（**父侧** 300 秒总超时，或 Windows 超时）、`spawn`、`missing`、`paste_required`。
未知的新 `KD_TOKEN_ERROR` 不会让父进程崩，会安全落入通用 `scan_failed` 并保留白名单字母码 `kdCode`。

---

## 4. 启动服务

### 4.1 双击 `启动.command`（前台）

双击 **`启动.command`**（与 Windows `启动.cmd` 等价）。脚本行为：

1. 自动探测 Node ≥18（见第 2 节）；
2. 解析实际端口（与 server.js 的优先级一致）：环境变量 `PORT` > 实际配置文件 > `8787`。
   实际配置文件是 `config.local.json`；若它不存在而 `config.seed.json` 存在，server 会先从 seed 生成本地配置，
   启动器也按 seed 的 port 解析；本地配置可用但没有 port 时 server 用默认 8787；本地配置损坏/缺失且无 seed 时回退 `config.example.json`；
3. 若端口已被占用：**报错并退出，不启动第二个、不打开页面**（可能已有 LaunchAgent/另一个窗口在跑）；
4. 后台启动 `server.js`，最多约 **30 秒**内轮询 `http://127.0.0.1:$PORT/` 是否返回 2xx；
5. **只有服务真正就绪才 `open` 浏览器**。若 Node 启动即退出、配置缺失、端口冲突或轮询超时，只打印日志/退出码，不会打开空白页或别人的服务；
6. 服务在前台持续等待（Terminal 窗口保持）；**关闭窗口（HUP）、Ctrl+C（INT）或 SIGTERM** 会由 trap 回收本次起的服务与 caffeinate；
7. 服务自己退出时，脚本打印并返回它的退出码。

首次可能被 Gatekeeper 拦一次（「无法验证开发者」）：在 Finder 里 **右键 → 打开** → 再点「打开」。
若连「打开」都没有：系统设置 → 隐私与安全性 → 底部「仍要打开」。从网盘拷贝后先确认执行位。

```bash
# 终端直接跑（等价，便于看日志）
./启动.command
# 换端口
PORT=9000 ./启动.command
```

> `启动.command` 打开的地址会与 server 实际监听端口一致（包括从配置读取的端口）。
> 手动 `node server.js` 仍按原优先级使用 `PORT`/配置文件；想后台常驻请用第 6 节的 LaunchAgent。

### 4.2 可选防休眠：`KD_CAFFEINATE=1`

默认**不**运行 caffeinate，不改变系统电源设置。需要防止空闲休眠时：

```bash
KD_CAFFEINATE=1 ./启动.command
# 或带端口： PORT=9000 KD_CAFFEINATE=1 ./启动.command
```

- 启动器会执行 `caffeinate -i -w <server pid>`（`-i` 阻止空闲休眠；`-w` 让 server 退出即自动结束），
  并在收尾时杀掉自己起的 caffeinate；找不到 `caffeinate` 只提示、不阻止启动。
- 定时跑步/预约跨过空闲睡眠时可用；**合盖、手动睡眠仍可能让系统睡着**，且会略增耗电，所以默认关闭。
- LaunchAgent 下用 `install-agent.sh --caffeinate` 选择开启（见第 6 节）。

### 4.3 `启动.command` 退出码

| 退出码 | 说明 |
|---:|---|
| `0` | 服务已就绪并已打开页面，之后服务正常退出（退出码 0） |
| `1` | 启动前检查失败：Node 缺失/过旧、端口值无效、端口被占用、等待就绪超时、服务在就绪前异常退出（若服务实际退出码非 0 则沿用该码） |
| 其他非 0 | 服务就绪后自己退出时原样返回（如缺 `baseUrl`/`signSecret` 等配置时 server 返回 1；看终端日志） |
| `129` / `130` / `143` | 被 HUP（关窗口）/ INT（Ctrl+C）/ TERM 终止：trap 已回收服务与 caffeinate |

`get-bind-code.command` 的退出码见 3.4；`run-agent.sh` 自身缺 Node/端口无效/端口被占用时返回 1，
server 启动后的退出码原样返回（launchd 的 KeepAlive 会重启）。

---

## 5. 自动检测平台配置

```bash
node tools/auto-config.js --dry    # 只报告找到了什么，不写文件
node tools/auto-config.js          # 写进 config.local.json
```

扫描布局（核对过三个开源实现）：

| 微信版本 | 路径 |
|---|---|
| 4.1.7+ / 4.2.x | `~/Library/Containers/com.tencent.xinWeChat/Data/Documents/app_data/radium/users/{hash}/applet/packages/{appid}/{n}/__APP__.wxapkg` |
| 4.0.x ~ 4.1.6 | `~/Library/Containers/com.tencent.xinWeChat/Data/Documents/app_data/radium/Applet/packages/{appid}/{n}/__APP__.wxapkg` |
| 3.x | `~/Library/Containers/com.tencent.xinWeChat/Data/.wxapplet/packages/{appid}/{n}/__APP__.wxapkg` |
| 老的非沙盒安装 | `~/Library/Application Support/WeChat/Applet/packages` |
| 2.0b4.0.9 时代 | `.../2.0b4.0.9/WeApp/LocalCache/release/{appid}/{ver}/*.wxapkg` |

已处理：`Applet`/`applet` 大小写差异（大小写敏感卷两套都列并按 `realpath` 去重）；
3.x `.wxapplet/Applet/{hash}` 里是运行时存储、无 wxapkg，那个 hash 是 wxid 的 MD5 不是 appid。

前提：Mac 微信已登录，并且**打开过「校园跑」小程序首页**。解包只在内存里做，不落盘；密钥只打印前 4 位。

找不到包时：

```bash
find ~/Library -name "*.wxapkg" 2>/dev/null | head -20
```

路径不在表中就手工填 `config.local.json`（见 `docs/接入新学校.md`）。

---

## 6. 后台常驻：LaunchAgent（可选，不默认安装）

适合希望登录后自动在后台运行、关掉 Terminal 也不停、异常退出能自动恢复的情况。
它和 `启动.command` **共用同一个仓库目录、同一份 `state.json`/`config.local.json`**；不要同时起两个抢同一端口。

### 6.1 文件

| 文件 | 作用 |
|---|---|
| `packaging/macos/com.autocheckin.agent.plist` | 带 `__…__` 占位符的 plist 模板（不要直接 launchctl load） |
| `packaging/macos/render-agent.js` | 用 Node 渲染模板、转义含空格/中文/`&<>` 的路径，写权限 600 |
| `packaging/macos/install-agent.sh` | 探测 Node、渲染到 `~/Library/LaunchAgents/com.autocheckin.agent.plist`、`plutil -lint`、加载/更新 |
| `packaging/macos/run-agent.sh` | launchd 实际运行的后台监督脚本：起 server、管日志/caffeinate、转发停止信号 |
| `packaging/macos/uninstall-agent.sh` | 卸载；默认保留 state/config/logs，只有显式选项才清数据 |
| `packaging/macos/lib/node.sh` / `probe.sh` | 与 `.command` 共用的 Node 探测、端口解析/占用/HTTP 就绪探针 |

模板核心：`Label=com.autocheckin.agent`、`ProgramArguments=/bin/bash <仓库>/packaging/macos/run-agent.sh`、
`WorkingDirectory=<仓库>`、`RunAtLoad=true`、`KeepAlive=true`、`ThrottleInterval=10`、
环境变量 `KD_SERVICE_MODE=launchd`、`KD_CAFFEINATE=0|1`、`HOST=127.0.0.1`。

### 6.2 安装 / 启用防休眠

先停掉正在前台跑的 `启动.command`（Ctrl+C），然后在终端：

```bash
cd "/你的路径/auto-run-checkin"
bash packaging/macos/install-agent.sh                 # 可选防休眠默认关
bash packaging/macos/install-agent.sh --caffeinate    # 后台也用 caffeinate -i
# 等价： KD_CAFFEINATE=1 bash packaging/macos/install-agent.sh
```

安装脚本会再次自动查找 Node ≥18，把**当前 Node 绝对路径、仓库绝对路径、日志目录**写入 plist；
创建 `~/Library/LaunchAgents` 与 `~/Library/Logs/auto-run-checkin`，以 600 权限原子写入 plist，
`plutil -lint` 校验后 `launchctl bootout` 旧 job（若有）再 `launchctl bootstrap gui/$UID <plist>`。
它**不改也不删** `state.json`、`config.local.json`；日志只创建目录、不清理旧日志。

安装成功后查看（GUI 已登录的当前用户）：

```bash
plutil -lint ~/Library/LaunchAgents/com.autocheckin.agent.plist
stat -f '%Lp' ~/Library/LaunchAgents/com.autocheckin.agent.plist   # 应为 600
launchctl print gui/$UID/com.autocheckin.agent                     # 状态、PID、最近退出码
open http://127.0.0.1:8787/                                       # 后台不会自动打开浏览器
```

若配置缺失，server 会每秒/每 tick 被 launchd 节流后重启并反复记录错误；先看日志修好配置。

### 6.3 日志与轮转

- 主日志：`~/Library/Logs/auto-run-checkin/agent.log`。
  `run-agent.sh` 把脚本自身和 Node 服务的 stdout/stderr 汇入同一可轮转日志；
  **当前文件达到 5 MiB（5,242,880 字节）时改名为 `agent.log.1`，只保留这一个旧文件**（旧 `.1` 被覆盖），后续写入新的 `agent.log`。
- `launchd.out.log` / `launchd.err.log`：plist 的 `StandardOutPath`/`StandardErrorPath` 兜底，只接收重定向建立之前的极早期错误，正常为空或很小。
- 日志只含启动/端口/退出/服务自身日志；外壳不额外打印 token、姓名、学号。仍建议把日志当本机信息，不要随意公开。
- 权限问题（TCC/管理员弹窗）在 launchd 上下文可能归因给 `/bin/bash`/`osascript` 而非 Terminal；若提示异常，用前台 `启动.command` 排查并在 Mac 上首次授权。

```bash
tail -n 100 -f ~/Library/Logs/auto-run-checkin/agent.log
ls -lh ~/Library/Logs/auto-run-checkin/
```

`run-agent.sh` 启动时做共享 Node 探测、按配置解析端口、先检查端口占用；已占用就在日志写明
（不会误判旧服务就绪），退出等待 launchd 重试。启动 Node 后设置 `KD_SERVICE_MODE=launchd`；
收到 TERM/INT/HUP 会转给 server 并回收自己起的 caffeinate。

### 6.4 日常管理、升级、排查

```bash
# 查看状态
launchctl print gui/$UID/com.autocheckin.agent
# 重启（改了代码或配置后）
launchctl kickstart -k gui/$UID/com.autocheckin.agent
# 本次停止并卸载 job（plist 文件还在；下次登录 RunAtLoad 或手动 bootstrap 可再起）
launchctl bootout gui/$UID/com.autocheckin.agent
# 手动再加载
launchctl bootstrap gui/$UID ~/Library/LaunchAgents/com.autocheckin.agent.plist
```

- **升级**：拉取新代码后重新运行 `bash packaging/macos/install-agent.sh [--caffeinate]`（会安全 bootout 旧 job 再加载新 plist）。
  升级不会碰 state/config；日志保留。仅替换了脚本但 plist 未变时，至少 `launchctl kickstart -k ...` 重启让 Node 加载新代码。
- **移动仓库/切换 Node（含 nvm 版本）**：plist 里是安装时的绝对路径，必须重跑安装脚本；nvm 只影响安装时选中的版本。
- **端口冲突**：`lsof -nP -iTCP:8787 -sTCP:LISTEN`；让 launchd 用别的端口可在 plist 的 `EnvironmentVariables` 中显式加 `PORT`（安装脚本默认跟随配置的 port），或先停掉手动的 `启动.command`。
- **诊断运行模式**：`curl -s http://127.0.0.1:8787/diagnose`（若改了端口/鉴权按实际访问）。
  返回含 `serviceMode`: `launchd` | `command` | `manual`，以及
  `service: {mode, launchAgent: true|false, caffeinate: true|false, pid}`。
  LaunchAgent 启动应为 `serviceMode:"launchd"`、`service.launchAgent:true`；`启动.command` 为 `"command"`；手动 `node server.js` 为 `"manual"`。
  这些字段只读环境标记，不泄露环境变量内容或完整凭据。

### 6.5 卸载与显式清除数据

```bash
bash packaging/macos/uninstall-agent.sh                 # 默认只卸载并删 LaunchAgent plist
bash packaging/macos/uninstall-agent.sh --purge-logs    # 另删 ~/Library/Logs/auto-run-checkin
bash packaging/macos/uninstall-agent.sh --purge-state   # 另删仓库根 state.json 与 state.bak.json
bash packaging/macos/uninstall-agent.sh --purge-config  # 另删仓库根 config.local.json（含真实密钥）
bash packaging/macos/uninstall-agent.sh --purge         # 三者全删（不可恢复；先自行备份）
```

默认**不删**日志、状态、配置、备份文件。`--purge-*` 才删除对应项；`config.seed.json`、示例文件、`state.pre-migrate-*.json` 等不会被自动清理。
如果只想临时停用但保留文件，可不卸载，直接 `launchctl bootout gui/$UID/com.autocheckin.agent`。

---

## 7. 故障排查

| 现象 | 原因与处理 |
|---|---|
| 启动器说没找到 Node / 只有旧版本 | 启动器按 PATH → `/opt/homebrew/bin` → `/usr/local/bin` → `/usr/bin` → nvm 目录找 ≥18。按提示安装 LTS 或 `brew install node`；nvm 用户确认 `~/.nvm/versions/node/vXX/bin/node` 存在且可执行 |
| 手动终端 `command not found: node` | 只有手跑 `node ...` 才依赖当前 PATH；重开 Terminal 或 `export PATH="$(dirname "$(command -v node)"):$PATH"`（nvm 需 `nvm use`） |
| `[启动失败] macOS 上需要真实平台配置` | 没配 `baseUrl`。跑 `node tools/auto-config.js` 或用迁移工具 |
| 双击 `启动.command` 没打开页面 | 先看 Terminal 里的红色/中文错误。端口被占用、Node 太旧、服务在 30 秒内未就绪或提前退出时**按设计不打开页面**；没有反应也可能是执行位/Gatekeeper，见第 2、4 节 |
| `[启动失败] 端口 ... 已被占用` | `lsof -nP -iTCP:8787 -sTCP:LISTEN` 找占用者；可能是 LaunchAgent 或另一个启动窗口。换端口 `PORT=9000 ./启动.command`（LaunchAgent 见 6.4） |
| 双击 `.command` 没反应 | 执行位丢了：`chmod +x ...`；或 Gatekeeper 拦截，右键 → 打开，见第 4 节 |
| 自动检测找不到包 | 先打开一次小程序首页；再跑 `find ~/Library -name "*.wxapkg"` 确认路径，或手填 `config.local.json` |
| 取码报 `NO_CLT`（4） | 没装 Xcode 命令行工具且原生 helper 未成功。`xcode-select --install`，或粘贴/迁移 |
| 取码报 `PERMISSION`（3） | 微信的 hardened runtime 拒绝附加。最终此码时重试 lldb 无用，改用 3.2 迁移 / 3.3 粘贴 |
| 取码报 `NO_WECHAT`（2） | 微信没登录，或进程名不在 `WeChatAppEx/Wechat/Weixin` 中。先登录并停在校园跑首页 |
| 取码报 `NOT_FOUND`（5） | 内存后端读到但没凭据。把小程序退到首页再进一次后重试；或粘贴/迁移 |
| 取码报 `USER_CANCEL`（6） | 取消了管理员授权。重试会再弹一次；也可直接用粘贴/迁移 |
| 取码报 `NATIVE_MISSING`（7）/`NATIVE_FAILED`（8） | native helper 未发布/不可用或哈希校验失败。`auto` 通常已回退 lldb；最终仍报就改用 `KD_MAC_SCAN_BACKEND=lldb` 或粘贴/迁移 |
| 取码报 `TIMEOUT`（124）或网页 `scan_timeout` | 子侧等授权/扫描超时。重试并在弹窗出现时输入密码；或粘贴/迁移。网页父侧 300 秒总超时则是 `code:"timeout"` |
| 取码报 `BAD_BACKEND`（64） | 环境变量/参数拼错；只允许 `auto`、`native`、`lldb` |
| 网页取码卡在「等待授权」 | 看屏幕上的管理员密码框（可能被其他窗口挡住）；及时输入。等待太长可关页面，父进程会用 TERM→KILL 回收子进程组，再试粘贴/迁移 |
| 取码时微信卡住几秒 | lldb 附加的正常现象，完成会 Detach；原生 helper 不依赖 lldb。若长期不恢复先结束取码后再用粘贴 |
| 密码框弹了两次 | `auto` 下 native 普通失败会回退 lldb 可能再弹一次；用户取消/超时不二次弹。嫌打扰可固定 `KD_MAC_SCAN_BACKEND=native` 或 `lldb` |
| LaunchAgent 装了但没网页 | 后台不会自动 `open`，手动开 `http://127.0.0.1:8787/`；看 `launchctl print gui/$UID/com.autocheckin.agent` 与 `agent.log`（常见：没配置、端口被手动窗口占用） |
| `launchctl bootstrap` 报输入/输出错误 | 先确认已登录图形桌面，旧 job 已 bootout；脚本已重试 5 次。可手动 `launchctl bootout gui/$UID/com.autocheckin.agent; launchctl bootstrap gui/$UID <plist>` 并贴出输出 |
| 日志不轮转/在哪 | 主日志是 `~/Library/Logs/auto-run-checkin/agent.log`，满 5 MiB 变 `agent.log.1`（只留一个旧文件）；`launchd.*.log` 只兜底极早期错误 |
| shell 报 `bad interpreter` | `.command`/`.sh` 被改成 CRLF 了；保持 LF，可在 Mac 上 `bash -n 启动.command` 排查 |

---

## 8. 跑自检与 QA

```bash
# 纯 Node 自检（不依赖平台；会包含 verify_mac_scan.js、verify_mac_shell.js 等）
node tools/verify_mac_shell.js     # 本次新增：U01 父侧/错误映射/diagnose/plist/脚本静态检查
node tools/verify_mac_scan.js     # mac-scan 后端/分层逻辑的既有离线自检
npm test                          # 全套 Node 自检（package.json 的脚本链由集成者维护）
tools/qa/run-qa.sh                # Playwright 浏览器验收（需要 npx playwright install chromium）
```

`verify_mac_shell.js` 覆盖：共享 `scan-contract.js` 常量与 `bind-wizard` 引用；终止器的 POSIX TERM→KILL、幂等、
不重杀/Windows 仅 `child.kill()`；`streamScan` 的 `req.close` 防误杀、超时/断开/正常 close 清 timer、
`detached:true` 与 Windows 形状；native/lldb 新旧 `KD_TOKEN_ERROR` 与未知码安全兜底；
`buildDiagnose` 的 `serviceMode`；plist 占位符/XML 转义/600/`plutil -lint`（在 macOS 上跑）；所有脚本 LF/bash3.2 静态约束。
在真实 POSIX 主机还会用忽略 SIGTERM 的孙进程验证真实进程组；在 Windows 上部分依赖管道 spawn 的集成会因 sandbox
限制跳过（自检会打印跳过原因，不算失败）。**真实 macOS 的 `bash -n`、launchctl 加载、Gatekeeper、原生 helper/lldb 与睡眠行为仍须在 Mac 上验收。**

语法检查（在 Mac 上应全部通过）：

```bash
bash -n 启动.command
bash -n get-bind-code.command
bash -n 取绑定码并绑定.command
bash -n packaging/macos/run-agent.sh
bash -n packaging/macos/install-agent.sh
bash -n packaging/macos/uninstall-agent.sh
bash -n packaging/macos/lib/node.sh
bash -n packaging/macos/lib/probe.sh
```

隔离 QA 脚本 `tools/qa/run-qa.sh` 是 `run-qa.ps1` 的等价移植，用临时 state 副本和 1% 压缩计时，不碰真实 state.json。

---

## 9. Mac 与 Windows 的能力对照

| 能力 | Windows | macOS |
|---|---|---|
| 服务 / 网页 / 轨迹 / 提交 / 排期 | ✅ | ✅ |
| 自动解包取 `baseUrl` + `signSecret` | ✅ | ✅ |
| 一键取绑定码（读进程内存） | ✅ 直接 `ReadProcessMemory` | ⚠️ 分层：磁盘 → 原生 helper（可选）→ lldb；失败粘贴/迁移 |
| 取码需要管理员密码 | 否（管理员权限只在需跨权限时） | 是，提权读内存每次弹一次（磁盘命中可免） |
| 取码需要额外工具 | 无（PowerShell 内置） | 原生 helper（可选）；lldb 需 Xcode CLT |
| 微信 hardened runtime 拒绝附加 | — | lldb 可能 `PERMISSION`；原生 helper 是可选改进，仍以实机为准 |
| 双击启动器 | `启动.cmd` | `启动.command`（共享探测 Node、后台起服务、就绪才开页、可选 caffeinate） |
| 双击取码 | `get-bind-code.cmd` | `get-bind-code.command`（中文别名 `取绑定码并绑定.command`） |
| 登录后后台常驻 | 计划任务（另配） | LaunchAgent：`packaging/macos/install-agent.sh`（可选、默认不装） |
| 演示模式（零配置跑通全流程） | ✅ | ❌ 强制真实配置 |
| QA 驱动 | `tools/qa/run-qa.ps1` | `tools/qa/run-qa.sh` |
| `npm test` | ✅ | ✅（同一套纯 Node；部分平台分支按系统执行） |
