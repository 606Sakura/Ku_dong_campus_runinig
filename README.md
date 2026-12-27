# auto-run-checkin · 校园跑

本机运行的校园跑自助工具。零安装、零构建：后端只用 Node 内置模块，前端是单文件内联 HTML。

> **免责声明**：本项目仅供学习与研究。使用者需自行准备账号、自行承担全部后果，包括但不限于违反平台服务条款、成绩被判定无效、账号受限或受到学校纪律处理。作者不提供账号、不保证可用性、不承担任何责任。请先确认你所在学校允许这类工具。

---

## 目录

- [环境要求](#环境要求)
- [快速开始](#快速开始)
- [macOS 新手操作步骤](#macos-新手操作步骤)
- [接入真实平台](#接入真实平台)
- [日常使用](#日常使用)
- [真实计时与断点续跑](#真实计时与断点续跑)
- [换学校与多校](#换学校与多校)
- [原理](#原理)
- [自检命令](#自检命令)
- [故障排查](#故障排查)
- [已知限制](#已知限制)
- [目录结构](#目录结构)

---

## 环境要求

| 项 | 要求 |
|---|---|
| Node.js | **18 或更高**（用到全局 `fetch` 与 `AbortSignal.timeout`） |
| 系统 | **Windows**：全功能，含一键取码（读微信进程内存）<br>**macOS**：全功能；一键取码按「磁盘 → 自研预签 helper → lldb → 粘贴/迁移」分层，另有 LaunchAgent 常驻可选。见 [docs/macOS.md](docs/macOS.md) |
| 依赖 | **无**。没有 `npm install` 这一步，也没有 `package-lock.json` |

```bash
node --version   # 应 >= v18
```

---

## 快速开始

```bash
git clone <本仓库地址> auto-run-checkin
cd auto-run-checkin
```

**直接双击 `启动.cmd`**（Windows）或 **`启动.command`**（macOS），或 `node server.js`；
浏览器打开 http://127.0.0.1:8787/。

拿到分发包时，目录里已经带了一份 `config.seed.json`（不入库）。`启动.cmd` 首次运行会把它复制成 `config.local.json`，于是直接就是**真实模式**；之后你再改 `config.local.json`，seed 不会再覆盖它。

最省事的路径（不用开终端）：

```
1. 双击 启动.cmd                → 终端打印「真实模式，平台 BASE = …」，浏览器自动打开
2. 网页点「一键读取微信信息」    → 服务读取微信进程内存，取到绑定码后自动填入并连接
3. 网页点「提交跑步」→「确认提交」
```

「一键读取微信信息」失败时会直接说原因（微信没登录 / 小程序没开过首页 / 需要管理员权限）。
需要管理员权限时：右键 `启动.cmd` → 以管理员身份运行，再点一次。

macOS 上的同一套流程双击 `启动.command`，按钮同样可用：先探小程序落盘数据；原生 helper
需要先在 macOS 上构建并回填清单（当前仓库未带预编译二进制，会自动回退 lldb），helper 和 lldb
都需要时弹一次管理员密码。微信 hardened runtime 拒绝时会报 `KD_TOKEN_ERROR=PERMISSION`，
此时可重试其它后端或改用迁移/粘贴（见 [docs/macOS.md](docs/macOS.md)）。
**如果你是 macOS 新手，建议直接按下一节 [macOS 新手操作步骤](#macos-新手操作步骤) 从零开始一步步操作。**

不想用网页按钮，也可以双击 `get-bind-code.cmd` / `get-bind-code.command`（或中文名
`取绑定码并绑定.cmd` / `.command`，各自等价）：它先自动检测平台配置，再取码绑定。
两条路走的是同一个取码器。

绑定成功后页面会自动取一次附近路线：浏览器弹定位授权，允许就按真实位置取；拒绝则自动用 `config.seed.json` 里的学校坐标取；两者都没有才出现手输经纬度的输入框。只有一条路线时自动选中，多条时在下拉里挑一条。

**没有真实配置时**（既没有 `config.local.json` / `config.seed.json`，自动检测也没成功），服务进入**演示模式**：本机内嵌一个假平台，页面顶部有黄色横幅。你可以完整体验绑定、取规则、生成轨迹、提交、排期，数据只写在本机 `state.json`，**不会发给任何真实服务**。

演示模式下的绑定码这样造（PowerShell）：

```powershell
node -e "console.log(Buffer.from(JSON.stringify({t:'11111111-2222-3333-4444-555555555555',d:'dev_aaaaaaaaaaaaaaaa',f:''})).toString('base64'))"
```

把输出粘到网页的绑定框即可。

---

## macOS 新手操作步骤

> 这一节专为 **Mac 零基础新手**编写，每一步都可以照着点或复制粘贴。
> 如果想看进阶原理、错误码对照或排错细节，可再查阅 [`docs/macOS.md`](docs/macOS.md)。

### 第 1 步：准备运行环境（只需做一次）

1. **安装 Node.js（18 或更高版本，必需）**
   - 打开浏览器访问 [https://nodejs.org/](https://nodejs.org/)，下载推荐的 **LTS（长期支持版）** `.pkg` 安装包；
   - 双击下载好的安装包，一路点「继续」→「同意」→「安装」即可（也可以用 Homebrew 执行 `brew install node`）。
   - **验证是否装好**：按键盘 `Command + 空格` 呼出聚焦搜索，输入 **「终端」** 按回车打开；输入下面命令后按回车：

     ```bash
     node -v
     ```

     看到类似 `v20.x.x` 或 `v22.x.x`（只要开头数字 **≥ 18**）就说明装好了。

2. **安装 Xcode 命令行工具（想在 Mac 上自动读取微信绑定码时需要）**
   - 在刚才打开的「终端」里输入并回车：

     ```bash
     xcode-select --install
     ```

   - 屏幕弹窗时点 **「安装」**，等进度条走完即可。
   - 如果终端提示 `already installed`，说明你已经装过了，直接跳过。
   - *说明：如果你打算直接从 Windows 电脑复制绑定码过来粘贴，或从 Windows 迁移数据，可以跳过这一步。*

### 第 2 步：下载项目并放行 Mac 安全限制

1. **下载代码到本机**
   - **小白推荐**：在 GitHub 仓库页面右上角点绿色按钮 **Code** → **Download ZIP**，下载完成后双击解压（建议放到「下载」或「桌面」文件夹里，方便找）。
   - **熟悉 Git**：在终端里执行 `git clone <本仓库地址> auto-run-checkin`。

2. **在终端里进入项目文件夹（超简单小技巧）**
   - 在「终端」里先输入 `cd `（注意 `cd` 后面要带一个**空格**，先别按回车）；
   - 从访达（Finder）里把解压好的项目文件夹**直接拖进终端窗口**，终端会自动补全路径；
   - 按回车，你就进入项目目录了。

3. **补上脚本执行权限（下载 ZIP 解压后必做，避免双击打不开）**
   - 在终端里粘贴下面命令并回车：

     ```bash
     chmod +x 启动.command get-bind-code.command 取绑定码并绑定.command
     ```

   - *提示：首次双击 `.command` 文件时，如果 macOS 弹窗提示「无法打开，因为无法验证开发者」：先点「取消」，然后在访达里对它 **右键（或双指轻点触控板）→ 选「打开」→ 在弹窗里再点「打开」**；如果右键菜单里没有「打开」，打开「系统设置」→「隐私与安全性」→ 滑到底部点「仍要打开」。放行一次后，以后直接双击即可。*

### 第 3 步：生成平台配置（macOS 启动前必做）

> **注意**：macOS **没有演示模式**。如果直接双击启动而没有平台配置文件 `config.local.json`，服务会提示「macOS 上需要真实平台配置」并退出。

1. 先打开电脑上的 **Mac 版微信** 并登录，点开 **「校园跑」小程序**，**停留在小程序首页**（不要退出小程序）。
2. 然后按你的情况选下面 **其中一种**：
   - **情况 A（最常见：从 GitHub 下载，文件夹里没有 `config.seed.json`）**
     在终端（保持在项目文件夹内）运行：

     ```bash
     node tools/auto-config.js
     ```

     程序会自动从 Mac 微信的小程序缓存里提取平台地址和签名密钥，并生成 `config.local.json`（只在本机解析，不会上传）。
   - **情况 B（拿到的分发包里已经带了 `config.seed.json`）**
     什么都不用做，直接跳到第 4 步，首次启动时会自动生成 `config.local.json`。
   - **情况 C（你之前已经在 Windows 电脑上用过本工具）**
     把 Windows 上的项目文件夹拷到 Mac（例如 U 盘），在终端输入 `node tools/migrate-from-windows.js `（末尾带一个空格），把 Windows 项目文件夹拖进终端窗口后按回车。这会把平台配置和已绑定的账号一起迁移过来，做完可以**直接跳过第 5 步**。
   - *如果情况 A 提示「没找到小程序包」：确认已在 Mac 微信里完整打开过校园跑小程序首页后再重试；仍找不到可参考 [`docs/接入新学校.md`](docs/接入新学校.md) 手工复制 `config.example.json` 为 `config.local.json` 并填入字段。*

### 第 4 步：启动本机服务

1. 在访达里双击 **`启动.command`**（首次若被系统拦截，按第 2 步的「右键 → 打开」放行）。
2. 等待几秒，终端里出现 **`服务已就绪，正在打开 http://127.0.0.1:8787/`** 后，浏览器会自动弹出工具页面（如果没有自动弹出，手动在浏览器地址栏输入 `http://127.0.0.1:8787/` 回车即可）。
3. **非常重要**：在等待跑步倒计时与自动提交完成之前，**不要关闭弹出的终端窗口**（关掉窗口 = 停止后台服务）。平时想手动停掉服务，在终端窗口里按 `Control + C`。
   - *防休眠小技巧*：如果担心等跑步时 Mac 空闲自动睡着，可以在终端进入项目目录后用 `KD_CAFFEINATE=1 ./启动.command` 启动（注意合上笔记本盖子仍可能休眠）。

### 第 5 步：绑定校园跑账号（仅首次需要）

保持 **Mac 版微信已登录**，且 **「校园跑」小程序停在首页**，然后三选一：

- **方式 1（最省事，网页一键读取）**：
  1. 在刚才打开的网页里，点击 **「一键读取微信信息」**；
  2. 系统弹出权限框时，输入你的 **Mac 开机登录密码** 点确认；
  3. 等待约 **5~30 秒**（扫描期间微信可能会短暂卡住几秒，扫完会自动恢复，属正常现象）；
  4. 读取成功后，网页会自动填入绑定码并连接你的校园身份。
- **方式 2（双击脚本读取）**：
  保持 `启动.command` 在运行，在访达里双击 **`取绑定码并绑定.command`**（与 `get-bind-code.command` 作用完全相同），按提示输入 Mac 开机密码；看到 `[OK] 已绑定` 后回到浏览器刷新页面。
- **方式 3（兜底：如果提示 `PERMISSION` 权限被拒或读取失败）**：
  部分版本的 Mac 微信会禁止其他程序读取内存（报 `KD_TOKEN_ERROR=PERMISSION`），这时反复点击一键读取没有用。请改用下面任一办法：
  1. 在一台登录了同一微信的 Windows 电脑上运行 `node tools\取绑定码.js`，把打印出来的一整串 Base64 文本复制发给自己；
  2. 回到 Mac 的浏览器页面，粘贴到 **「绑定码」** 输入框里，点 **「连接身份」**（或直接用第 3 步的情况 C 整套迁移）。

### 第 6 步：选路线并提交跑步

1. 绑定成功后，页面会自动获取附近路线：浏览器弹出定位请求时点 **「允许」**；如果拒绝，工具会尝试使用配置里的学校坐标，或显示手动输入经纬度的输入框。如果有多条路线，在下拉框里挑一条操场路线。
2. 跑步类型默认是 **「操场路线」**（校园跑，计入学期有效成绩；「自由跑」不计入成绩）。距离与时长已按平台规则填好默认值，也可以微调。
3. 点击 **「提交跑步」** → 在确认框里点 **「确认提交」**。
4. 页面开始**真实倒计时**（通常 8~15 分钟）。期间你可以关闭浏览器页面，但**一定要保持 `启动.command` 的终端窗口开着**，倒计时结束后会自动向平台提交。

### 第 7 步：以后怎么用 & 可选后台常驻

- **以后日常使用**：不需要重复安装和配置，每次直接双击 **`启动.command`** 就会进入仪表盘；如果某天页面提示「平台授权已失效」，按第 5 步重新获取一次绑定码续期即可（已有预约和记录都会保留）。
- **不想每次都开着终端窗口？（可选后台常驻 LaunchAgent）**
  1. 先按 `Control + C` 关闭正在运行的 `启动.command`（避免端口冲突）；
  2. 在终端进入项目文件夹，运行安装脚本：

     ```bash
     bash packaging/macos/install-agent.sh
     # 如果希望后台也开启防空闲休眠，改运行下面这句：
     # bash packaging/macos/install-agent.sh --caffeinate
     ```

  3. 安装完成后，服务会在你登录 Mac 后自动在后台运行（不会自动弹窗），平时直接在浏览器打开 `http://127.0.0.1:8787/` 即可使用。
  4. 以后想卸载后台服务，在项目目录运行 `bash packaging/macos/uninstall-agent.sh`（默认会保留你的配置与历史记录）。

---

## 接入真实平台

> ⚠ **`config.local.json` / `config.seed.json` / `state.json` 含真实凭据，永远不要提交**：
> 分别是平台地址 + 签名密钥、同样的分发模板、以及姓名/学号/token/device-id/精确轨迹。
> 三者已在 `.gitignore` 里；不要 `git add -f`，也不要把它们打进分发包。
> 提交前跑一次 `node tools/check-secrets.js`（`npm test` 已包含）。


**不需要手填。** 双击 `get-bind-code.cmd`（Windows）或 `get-bind-code.command`（macOS）时会先跑 `tools/auto-config.js`：它从微信小程序包（Windows 在 `%APPDATA%\Tencent\xwechat\radium\users\<uid>\applet\packages\`，macOS 在 `~/Library/Containers/com.tencent.xinWeChat/...` 等路径，见 [`docs/macOS.md`](docs/macOS.md)）里解出 `baseUrl` 与 `signSecret`，写进 `config.local.json`，然后才取码绑定。整包只在内存里解，不落盘；密钥只打印前 4 位。

```bash
node tools/auto-config.js --dry     # 只报告找到了什么，不写文件
node tools/auto-config.js --force   # 重新检测并覆盖已有配置
```

检测失败时（没找到包 / 微信版本变了 / 密钥不唯一）会打印手动步骤，也可以照下面手工填。

分发时也可以在项目根放一份 `config.seed.json`（已在 `.gitignore` 里，不进版本库），字段与 `config.example.json` 相同：

| 字段 | 填什么 |
|---|---|
| `baseUrl` | 你所在学校校园跑平台的接口根地址（见 `docs/接入新学校.md`） |
| `signSecret` | 请求签名用的 HMAC 密钥（同上，客户端里硬编码的那份） |
| `schoolLat` / `schoolLng` | 学校操场中心的经纬度，浏览器定位失败时用它兜底取路线。可留空 |

```bash
cp config.example.json config.seed.json   # 然后填上四个字段
```

下次双击 `启动.cmd`，终端会打印 `[config] 已从 config.seed.json 生成 config.local.json` 与「真实模式，平台 BASE = …」，页面横幅消失。

不想用 seed 也可以手工 `cp config.example.json config.local.json` 后填同样四项，效果相同。

4. 取绑定码：

   - **Windows**：先登录电脑版微信并打开校园跑小程序首页；双击 `get-bind-code.cmd`（或中文名 `取绑定码并绑定.cmd`，两者等价）会自动读微信进程内存并绑定（失败自动重试 3 次）；三次都失败时，运行 `node tools/取绑定码.js`，把输出的 Base64 串粘贴到网页的绑定框。
   - **macOS**：见上方 [macOS 新手操作步骤 · 第 5 步](#第-5-步绑定校园跑账号仅首次需要) 或 [`docs/macOS.md`](docs/macOS.md)（支持网页「一键读取微信信息」、双击 `取绑定码并绑定.command`，以及从 Windows 粘贴/迁移）。

5. 绑定成功后页面自动取附近路线（见上一节）。之后提交跑步的轨迹就按该路线的打卡点环生成。

详细字段来源与占位符解释见 [`docs/接入新学校.md`](docs/接入新学校.md)。

---

## 日常使用

```
1. 双击 启动.cmd                       → 已有账号直接进仪表盘
2. 选「校园跑 / 自由跑」、调距离与时长    → 默认值按平台规则推导，始终可见可改
3. 点「提交跑步」→ 确认框「确认提交」
```

- 在开跑窗口内：立即建立平台会话，**真实等待满申报时长**后自动提交（见下一节）。
- 在窗口外：自动落到下一个窗口起点 + 1~3 分钟抖动，本机调度器到点自动建立会话并同样真实计时。
- 每次提交的申报值会在合规区间内小幅浮动（距离 ±0.05km、时长 ±3%），浮动后重新校验规则；
  不合规就退回你填的值。`config.local.json` 里设 `"track": { "jitter": false }` 可关闭。
- 参数本身不合规（距离/时长/配速越界、超过每日上限）：直接拒绝，不会排队——那是参数错，排到明天也一样错。

窗口时间**不硬编码**：从平台返回的 `runUnavailableReason` 原文里解析，规则随平台变。

---

## 真实计时与断点续跑

校园跑（CAMPUS）是**会话制**：`POST /runs/sessions/start` 建会话，`POST /runs/sessions/{id}/finish` 提交。
平台会用会话的**真实墙钟**对上报名义 `duration` 做核对，偏差大就把记录判为无效（status 2）。
所以本工具不再"start 后立刻 finish"，而是：

```
提交 → 建会话（立即返回 sessionId）→ 页面显示真实倒计时
     → 等满 durationSec - 4s → 调度器生成完整轨迹 → 本地校验 → finish
```

要点：

- **可以关掉页面**。会话与到点时刻都写在 `state.json` 里，页面只是观察者；
  关掉浏览器不影响提交，但**本机进程要留着**（关掉 `启动.cmd` 的窗口等于终止进程）。
- 进程重启后会从 `state.json` 恢复：没到点的继续等，已过点的立即补提交。
- 提交前会在本地跑一遍平台同款校验：点距 ≥ 6m、峰速 ≤ 8m/s、点数 ≤ 500、
  客户端 5 点平滑不丢点、打卡点按 ORDERED 顺序全部命中（半径取平台下发的值，缺省 30m）。
  任一项不过就**不发 finish**，并汇报具体原因 —— 会话已经建立，发出去被判无效就没有删除接口了。
- 网络错误（超时 / 连不上 / 5xx）自动重试 3 次（30s / 2min / 5min）；平台明确拒绝不重试。
- 超过「到点 + 60s」仍未提交成功，会主动撤销会话并记录原因，不会无限挂着。

### 诊断

调试卡里的「运行本地诊断」只读本机状态（Node 版本、配置是否完整、state 文件路径、当前会话剩余时间、
上次失败原因）。「加只读探活」会再发 3 个 GET（档案 / 规则 / 附近路线），用来区分
「token 过期」与「网络不通」——**不会发任何写请求**。

---

## 换学校与多校

平台按 `schoolId` 区分学校，协议共用，**换校不需要改代码**。

```
1. 各校学生各自取自己的绑定码（一人一条）
2. 需要集中登记时，复制 schools.example.json 为 schools.json，逐条填 name + code
3. 格式校验：node tools/校验多校.js
4. 平台实测：node tools/校验多校.js --probe     ← 绑定到临时 state 副本，不碰真实账号
```

`schools.json` 不入库（已忽略）。`schools.example.json` 只是模板。

---

## 原理

**绑定码** = `Base64(UTF8({"t":"<token>","d":"<deviceId>","f":"<fp>"}))`，无加密无加盐。`t` / `d` 以明文存在于微信小程序进程内存，取码本质是「读进程内存 + 正则捞」。

```
tools/取绑定码.js      Node 入口：流式读子进程输出，命中即停，绝不落盘
  └─ tools/extract-token.ps1   内联 P/Invoke 读微信内存
                               （OpenProcess / VirtualQueryEx / ReadProcessMemory），只做粗筛
       └─ card-core.js         5 条正则 + Base64 编码链（取码器与自检共用，只有一份）
```

**签名**：三个提交路径带 HMAC-SHA256，签名基串为 8 段 `\n` 连接：

```
v1 \n METHOD \n path \n ts \n nonce \n sha256(t) \n sha256(d) \n sha256(body) \n
```

字段语义与完整接口形状见 [`docs/api-map.md`](docs/api-map.md)。

**轨迹**：按所选路线的打卡点环生成，点距 ≥ 6m、速度 ≤ 8m/s、间隔 ≤ 15s、总点数 ≤ 500，总长收敛到申报距离（偏差 < 0.05%）。算法只依赖环的边长，与具体学校无关。

**默认跑量**：从平台规则推导，不是硬编码。距离按 `sex` 取 2.0km（男）/ 1.5km（女），时长 = 距离 × 配速区间中值，再夹进平台的 `[minDuration, maxDuration]`。

---

## 自检命令

```bash
npm test
```

等价于依次运行：

| 脚本 | 检查内容 |
|---|---|
| `tools/verify_card_format.js` | 13 项：绑定码正则与编码链 |
| `tools/verify_track.js` | 7618 组合规网格，轨迹不变量 |
| `tools/verify_guard.js` | 19 项：打卡点复算（ORDERED/ANY）、轨迹硬阈值拦截、申报值浮动后仍合规 |
| `tools/verify_window.js` | 17 项：窗口解析、落窗排期、卡死恢复 |
| `tools/verify_e2e.js` | 69 项端到端（自动起假平台 + 被测服务，跑完自关） |
| `tools/verify_timing.js` | 22 项：零等待被判无效、等满时长被判有效、断点续跑、过期会话撤销、失败分类 |
| `tools/verify_auto_config.js` | 10 项：V1MMWX 解包往返、baseUrl/signSecret 提取规则（含歧义不猜） |
| `tools/verify_mac_paths.js` | 29 项：darwin 小程序包目录布局、win32 逐字回归、appid 推导 |
| `tools/verify_mac_scan.js` | 40 项：macOS 取码的磁盘探测、提权命令转义、附加被拒判定、lldb 脚本形状 |
| `tools/verify_mac_native.js` | 184 项通过 / 1 组在 win32 跳过：原生 helper 契约、严格解码、哈希清单、backend 选择/回退、清理（真实 POSIX 进程树在 macOS/Linux 跑） |
| `tools/verify_mac_shell.js` | 188 项通过 / 2 项在非 macOS 跳过：取码父侧进程回收、启动文案、共享 Node 探测、plist/LaunchAgent 脚本与 bash -n |
| `tools/verify_coldstart.js` | 22 项零配置冷启动：临时目录不预置任何配置，断言演示模式可走完绑定→路线→提交，并验证 seed 只在缺失时生成 |
| `tools/verify_schedule_auth.js` | 38 项：授权分类、北京时间、安全范围/校规、预约预览/批次/冲突；mock 全链路验证暂停→重绑→续跑→success |
| `tools/verify_check_secrets.js` | 22 项：无 `.git` 的忽略规则回退不误报，正反例仍被秘密规则拦下 |
| `tools/check-secrets.js` | 敏感信息扫描（学号/手机号/真实域名/长密钥） |

全部跑在临时 `state` 副本上，不碰真实账号。

拟真度自检（统计指标，不进主 test 链 —— 它带随机性且跑得慢）：

```bash
npm run verify:realism
node tools/verify_realism.js --gen 1.2/600 --seed 42   # 固定 seed，可复现
node tools/verify_realism.js --check state.json         # 检查已有轨迹
```

判定规则：**硬失败**是平台规则违反（速度/点距/点数/长度残差）或跨运行幂等；
**软指标**是速度 CV、采样间隔唯一值比例、点-环偏离、accuracy 自相关 —— 超出参考区间只警告。

浏览器侧验收（可选，需先装 Playwright）。**已验证版本**：`@playwright/cli 0.1.17` + `chromium-1217`，
当前 17 项交互 + 7 项视觉（Windows、`chromium-1217` 的已验证版本）。macOS CI QA job 已加入，实际 Actions 结果尚未运行；macOS 实跑待回传：

```powershell
npx @playwright/cli --version
npx playwright install chromium
cd tools/qa
.\run-qa.ps1                       # Windows
tools/qa/run-qa.sh                 # macOS / Linux
```

驱动会设 `KD_TIME_SCALE=0.01`：真实计时压缩到 1%，否则一次提交要等满 600s，浏览器断言必然超时。
被测服务与假平台必须共用同一系数（两个驱动都已经 export）。

---

## 故障排查

| 症状 | 处理 |
|---|---|
| 启动即退出，提示需要 Node 18 | 升级 Node.js（https://nodejs.org/ 选 LTS） |
| 端口 8787 被占用 | 关掉占用程序，或改 `config.local.json` 的 `port`。查占用：Windows `netstat -ano \| findstr :8787`；macOS `lsof -nP -iTCP:8787 -sTCP:LISTEN` |
| macOS 提示「无法验证开发者」或双击 `.command` 没反应 | 先在项目目录执行 `chmod +x 启动.command get-bind-code.command 取绑定码并绑定.command`；在访达里对文件**右键 → 打开**，或到「系统设置 → 隐私与安全性」底部点「仍要打开」 |
| macOS 启动报错「需要真实平台配置」 | macOS 不提供演示模式；先在 Mac 微信打开校园跑小程序首页，再运行 `node tools/auto-config.js`（或从 Windows 迁移） |
| macOS 取码报 `NO_CLT` / `PERMISSION` | `NO_CLT`：在终端执行 `xcode-select --install` 安装命令行工具；`PERMISSION`：Mac 微信拒绝被附加，改用 Windows 取码粘贴或整套迁移（见 [`docs/macOS.md`](docs/macOS.md)） |
| 取码报「没找到微信进程」 | 先开电脑微信并进入校园跑小程序首页，再重试 |
| 取码超时（120 秒） | 小程序页面停留位置不对；确认在首页而非其他 tab |
| 绑定失败，提示绑定码失效 | 回小程序首页重新取码 |
| 「不符合平台规则」 | 距离/时长/配速超出平台区间，页面会显示平台上下限 |
| 任务一直没跑 | 看 `state.json` 里任务的 `status` / `reason`，调度器每 5 秒检查一次 |
| 提交后记录迟迟不出现 | 校园跑是**真实计时**：要等满申报时长（通常 8~15 分钟）才提交，属正常 |
| 提示「轨迹本地校验未通过」 | 生成的点距/峰速/点数不合平台阈值，或打卡点没全命中。看提示里的具体项；换一条路线或重试 |
| 提示「会话超时未提交，已撤销」 | 进程在到点后 60s 内没能提交成功（多半是网络）。重新提交一次即可 |
| 服务器被杀后任务卡在 running | 重启即可，启动时会把遗留的 running 重置为 pending |
| 页面显示「演示模式」 | 没配 `baseUrl`。按[接入真实平台](#接入真实平台)填 `config.local.json` |
| `state.json` 损坏 | 服务会把它备份为 `state.json.corrupt-<时间戳>` 并提示，重新绑定即可 |

---

## 已知限制

- **自由跑（FREE）不计入学期有效成绩**（平台实测），只能用来绕开开跑窗口。
- **取码分两种能力**：`baseUrl` / `signSecret` 是静态的，两平台都能从微信小程序包自动解出；
  绑定码里的 `t`/`d`/`f` 是登录后才存在的运行时值。Windows 直接读进程内存；
  macOS 按磁盘 → 自研预签 helper → lldb 回退。**当前仓库只有 helper 源码、签名/构建脚本与
  未回填的哈希清单（`sha256:null`），没有预编译二进制**；所以当前 `auto` 实际会回退 lldb，
  需在 macOS 运行 `bash native/macos/build.sh` 构建签名并提交回填后的清单（详见 `native/macos/README.md`）。
  **原版微信的 hardened runtime 可能拒绝附加**（`KD_TOKEN_ERROR=PERMISSION`），可改用
  [docs/macOS.md](docs/macOS.md) 的迁移或粘贴流程。
- **macOS lldb 取码需要 Xcode 命令行工具**（提供 `/usr/bin/lldb`）：`xcode-select --install`；
  helper 运行预编译资产时不依赖它，但首次构建 helper 需要 macOS clang/CLT。lldb 附加期间微信会被暂停，
  通常 2~20 秒；原生 helper 不沿用 lldb 附加流程。
- **小程序不把 token 落盘**：Windows 微信 4.x 实测 `applet/local`、`mmkv` 里都没有 `sunshine-run`，
  所以 macOS 的第一层（零权限探测）命中率低，多数情况下仍会走到提权扫描。
- **macOS 不提供演示模式**：没配 `baseUrl` 会直接启动失败并给出两种配置方式。
- **设备指纹 `creds.f` 常为空**：这是取码工具的天花板，已确认它不参与签名，但平台是否校验该请求头未知。
- **每日上限只数本机日志**：换机器或换 `state.json` 后判据会失真。
- **校园跑要真等**：改成真实计时后，提交不能再"秒完成"，这是平台规则决定的，可后台等待。
- **他校未实测**：协议路径与本校相同，但只有本校跑通过；其他学校缺真实绑定码验证。

---

## 目录结构

```
.
├── server.js              服务器：绑定、规则、干跑、提交、自动排期、授权状态机、调度器
├── schedule-core.js       北京时间/窗口/校规/计划/重试/批次摘要纯逻辑（零依赖）
├── index.html             前端（单文件内联，零外部资源）
├── card-core.js           绑定码正则与编码链（取码器与自检共用）
├── bind-wizard.js         一键取码（流式 NDJSON）与本地诊断的端点实现
├── track-core.js          轨迹生成（三层拟真 + 客户端过滤复刻）与校验的纯模块
├── run-guard.js           提交前本地校验：打卡点复算、轨迹硬阈值、申报值浮动
├── config.example.json    配置模板
├── config.seed.json       分发包自带的真实配置（不入库；首次启动自动复制为 config.local.json）
├── state.example.json     状态文件模板（首次运行自动生成真实文件）
├── schools.example.json   多校登记表模板（复制为 schools.json 后填写）
├── 启动.cmd               双击启动（检查 Node 版本 → 开浏览器 → 起服务）
├── get-bind-code.cmd      双击取码并绑定（纯 ASCII 入口）
├── 取绑定码并绑定.cmd     同上，转发到 get-bind-code.cmd
├── 启动.command           macOS 双击启动器
├── get-bind-code.command  macOS 双击取码并绑定
├── 取绑定码并绑定.command 同上，转发到 get-bind-code.command
├── docs/
│   ├── api-map.md         平台接口契约（地址与学校信息已占位符化）
│   ├── kudong_token_re.md 绑定码格式分析
│   ├── macOS.md           macOS 详细说明（取码分层、错误码、LaunchAgent 后台常驻与排查）
│   └── 接入新学校.md       如何填写 baseUrl / signSecret / 绑定码
├── packaging/macos/       LaunchAgent 模板、安装/卸载、日志轮转、可选 caffeinate、Node 探测
├── native/macos/          自研净室 C helper 源码/entitlements/构建签名脚本/待回填哈希清单
├── tools/
│   ├── mock-platform.js   本地假平台（演示模式内嵌使用，也可独立启动）
│   ├── auto-config.js     从小程序包解出 baseUrl / signSecret 写入 config.local.json
│   ├── 取绑定码.js        取码入口（Windows 读进程内存；macOS 转给 mac-scan.js）
│   ├── get-bind-code.js   取码入口的 ASCII 别名（供 .cmd / .command 调用）
│   ├── extract-token.ps1  读微信内存的内联 P/Invoke（Windows）
│   ├── mac-scan.js        macOS 分层取码：先探落盘，没命中提权 lldb 扫内存
│   ├── lldb_scan.py       lldb 内嵌扫描命令（不含正则，只过滤 needle）
│   ├── verify_*.js        自检脚本
│   ├── 校验多校.js        多校绑定码校验
│   ├── check-secrets.js   敏感信息扫描
│   └── qa/                浏览器侧验收（可选，需 Playwright）
└── .github/workflows/ci.yml
```

`state.json`、`config.local.json`、`config.seed.json`、`schools.json` 都只在本地存在，不进版本库。

---

## 环境变量

配置优先级：**环境变量 > `config.local.json` > `config.example.json` > 内置默认**。

| 变量 | 默认 | 作用 |
|---|---|---|
| `PORT` | `8787` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址。默认只绑本机——这个服务持有真实 token |
| `KD_BASE` | 空 | 平台地址；留空即演示模式 |
| `KD_SIGN_SECRET` | 空 | 请求签名密钥；配了 `baseUrl` 就必须同时配它 |
| `KD_SCHOOL_LAT` | 空 | 学校操场纬度，浏览器定位失败时的兜底 |
| `KD_SCHOOL_LNG` | 空 | 学校操场经度，同上 |
| `KD_STATE_FILE` | `state.json` | 状态文件路径，自检脚本靠它隔离 |
| `KD_DEMO_PORT` | `8788` | 演示模式假平台端口 |
| `KD_TICK_MS` | `5000` | 调度器扫描周期（会话到点与预约都靠它驱动） |
| `KD_SUBMIT_MARGIN_MS` | `4000` | 提前提交的余量，补偿平台计时起点偏晚与网络往返 |
| `KD_TIME_SCALE` | `1` | 仅验收/演示用：压缩等待时长，不改上报的 duration。生产保持 1 |
