# auto-run-checkin · 酷动

本机运行的校园跑自助工具。零安装、零构建：后端只用 Node 内置模块，前端是单文件内联 HTML。

> **免责声明**：本项目仅供学习与研究。使用者需自行准备账号、自行承担全部后果，包括但不限于违反平台服务条款、成绩被判定无效、账号受限或受到学校纪律处理。作者不提供账号、不保证可用性、不承担任何责任。请先确认你所在学校允许这类工具。

---

## 目录

- [环境要求](#环境要求)
- [快速开始](#快速开始)
- [接入真实平台](#接入真实平台)
- [日常使用](#日常使用)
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
| 系统 | Windows（取绑定码依赖读取微信进程内存）；macOS / Linux 能跑服务与网页，但取码需借一台 Windows |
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

**直接双击 `启动.cmd`**（或 `node server.js`），浏览器打开 http://127.0.0.1:8787/。

没有配置任何平台地址时，服务自动进入**演示模式**：本机内嵌一个假平台，页面顶部有黄色横幅。你可以完整体验绑定、取规则、生成轨迹、提交、排期，数据只写在本机 `state.json`，**不会发给任何真实服务**。

演示模式下的绑定码这样造（PowerShell）：

```powershell
node -e "console.log(Buffer.from(JSON.stringify({t:'11111111-2222-3333-4444-555555555555',d:'dev_aaaaaaaaaaaaaaaa',f:''})).toString('base64'))"
```

把输出粘到网页的绑定框即可。

---

## 接入真实平台

1. 复制配置模板：

   ```bash
   cp config.example.json config.local.json
   ```

2. 在 `config.local.json` 里填两项：

   | 字段 | 填什么 |
   |---|---|
   | `baseUrl` | 你所在学校校园跑平台的接口根地址（见 `docs/接入新学校.md`） |
   | `signSecret` | 请求签名用的 HMAC 密钥（同上，客户端里硬编码的那份） |

   `config.local.json` 已在 `.gitignore` 里，不会被提交。

3. 重新启动。终端会打印「真实模式，平台 BASE = …」，页面横幅消失。

4. 取绑定码（仅 Windows）：

   - 先登录 Windows 版微信，打开校园跑小程序并停在首页；
   - 双击 `取绑定码并绑定.cmd`，会读微信进程内存拿出 token、自动绑定；
   - 或者在任意 Windows 机器上运行 `node tools/取绑定码.js`，把打印出的 Base64 串粘贴到网页的绑定框。

5. 仪表盘点「获取附近路线」，允许浏览器定位（或手输操场经纬度），选中自己学校的路线。之后提交跑步的轨迹就按该路线的打卡点环生成。

详细字段来源与占位符解释见 [`docs/接入新学校.md`](docs/接入新学校.md)。

---

## 日常使用

```
1. 双击 启动.cmd                       → 已有账号直接进仪表盘
2. 选「校园跑 / 自由跑」、调距离与时长    → 默认值按平台规则推导，始终可见可改
3. 点「提交跑步」→ 确认框「确认提交」
```

- 在开跑窗口内：立即提交。
- 在窗口外：自动落到下一个窗口起点 + 1~3 分钟抖动，本机调度器到点自动执行，页面显示排期。
- 参数本身不合规（距离/时长/配速越界、超过每日上限）：直接拒绝，不会排队——那是参数错，排到明天也一样错。

窗口时间**不硬编码**：从平台返回的 `runUnavailableReason` 原文里解析，规则随平台变。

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
| `tools/verify_window.js` | 17 项：窗口解析、落窗排期、卡死恢复 |
| `tools/verify_e2e.js` | 65 项端到端（自动起假平台 + 被测服务，跑完自关） |
| `tools/check-secrets.js` | 敏感信息扫描（学号/手机号/真实域名/长密钥） |

全部跑在临时 `state` 副本上，不碰真实账号。

浏览器侧验收（可选，需先装 Playwright）：

```powershell
npx @playwright/cli --version
npx playwright install chromium
cd tools/qa
.\run-qa.ps1
```

---

## 故障排查

| 症状 | 处理 |
|---|---|
| 启动即退出，提示需要 Node 18 | 升级 Node.js（https://nodejs.org/ 选 LTS） |
| 端口 8787 被占用 | 关掉占用程序，或改 `config.local.json` 的 `port`。查占用：`netstat -ano \| findstr :8787` |
| 取码报「没找到微信进程」 | 先开电脑微信并进入校园跑小程序首页，再重试 |
| 取码超时（120 秒） | 小程序页面停留位置不对；确认在首页而非其他 tab |
| 绑定失败，提示绑定码失效 | 回小程序首页重新取码 |
| 「不符合平台规则」 | 距离/时长/配速超出平台区间，页面会显示平台上下限 |
| 任务一直没跑 | 看 `state.json` 里任务的 `status` / `reason`，调度器每分钟检查一次 |
| 服务器被杀后任务卡在 running | 重启即可，启动时会把遗留的 running 重置为 pending |
| 页面显示「演示模式」 | 没配 `baseUrl`。按[接入真实平台](#接入真实平台)填 `config.local.json` |
| `state.json` 损坏 | 服务会把它备份为 `state.json.corrupt-<时间戳>` 并提示，重新绑定即可 |

---

## 已知限制

- **自由跑（FREE）不计入学期有效成绩**（平台实测），只能用来绕开开跑窗口。
- **取码仅 Windows**：需要读取 Windows 版微信进程内存。macOS / Linux 只能粘贴别处取到的绑定码。
- **设备指纹 `creds.f` 常为空**：这是取码工具的天花板，已确认它不参与签名，但平台是否校验该请求头未知。
- **每日上限只数本机日志**：换机器或换 `state.json` 后判据会失真。
- **他校未实测**：协议路径与本校相同，但只有本校跑通过；其他学校缺真实绑定码验证。

---

## 目录结构

```
.
├── server.js              服务器：绑定、规则、干跑、提交、自动排期、调度器
├── index.html             前端（单文件内联，零外部资源）
├── card-core.js           绑定码正则与编码链（取码器与自检共用）
├── track-core.js          轨迹生成与校验的纯模块
├── config.example.json    配置模板（复制为 config.local.json 后填写）
├── state.example.json     状态文件模板（首次运行自动生成真实文件）
├── schools.example.json   多校登记表模板（复制为 schools.json 后填写）
├── 启动.cmd               双击启动（检查 Node 版本 → 开浏览器 → 起服务）
├── 取绑定码并绑定.cmd     双击取码并绑定到本机服务
├── docs/
│   ├── api-map.md         平台接口契约（地址与学校信息已占位符化）
│   ├── kudong_token_re.md 绑定码格式分析
│   └── 接入新学校.md       如何填写 baseUrl / signSecret / 绑定码
├── tools/
│   ├── mock-platform.js   本地假平台（演示模式内嵌使用，也可独立启动）
│   ├── 取绑定码.js        取码入口
│   ├── extract-token.ps1  读微信内存的内联 P/Invoke
│   ├── verify_*.js        自检脚本
│   ├── 校验多校.js        多校绑定码校验
│   ├── check-secrets.js   敏感信息扫描
│   └── qa/                浏览器侧验收（可选，需 Playwright）
└── .github/workflows/ci.yml
```

`state.json`、`config.local.json`、`schools.json` 都只在本地存在，不进版本库。

---

## 环境变量

配置优先级：**环境变量 > `config.local.json` > 内置默认**。

| 变量 | 默认 | 作用 |
|---|---|---|
| `PORT` | `8787` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址。默认只绑本机——这个服务持有真实 token |
| `KD_BASE` | 空 | 平台地址；留空即演示模式 |
| `KD_SIGN_SECRET` | 空 | 请求签名密钥；配了 `baseUrl` 就必须同时配它 |
| `KD_STATE_FILE` | `state.json` | 状态文件路径，自检脚本靠它隔离 |
| `KD_DEMO_PORT` | `8788` | 演示模式假平台端口 |
