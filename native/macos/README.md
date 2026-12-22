# macOS 原生取码 helper（U05，可选后端）

`kudong_mac_helper.c` 是本项目**净室自研**的小型 C 程序：只读本机微信进程内存，用
`proc_listpids` / `proc_name` / `proc_pidinfo` 找 `Weixin*`、`WeChat*` 候选（按 RSS 升序取前 10），
`task_for_pid` 拿 task port，再 `mach_vm_region` + `mach_vm_read_overwrite` 按 4 MiB 分块寻找
`sunshine-run`，对命中前后 400 字节窗口用 POSIX ERE 提取 `t/d/f`，拼 JSON 后标准 Base64 输出。
不依赖 lldb / Xcode CLT（**运行预编译资产时**）；只链接 libSystem，不联网、不写文件、不改微信、
不碰剪贴板（不调用 `pbcopy`，只向 stdout 输出绑定码）。

> 没有把站点的 `kudong_token_mac` 二进制或反编译代码复制进项目资产；这里只有本项目自己的 C 源码、
> entitlements、构建/签名脚本和清单。站点工具仅作为 PoC 对照（可用 `KD_MAC_NATIVE_BIN` 指向它）。

## 文件

| 文件 | 作用 |
|---|---|
| `kudong_mac_helper.c` | 净室 C 源码（C11，macOS 10.13+；libSystem/Mach/libproc/POSIX regex） |
| `KudongMacHelper.entitlements` | 代码签名注入的 `com.apple.security.cs.debugger = true` |
| `build.sh` | 仅 macOS：交叉编译 arm64 + x86_64 两片 → `lipo` 成 universal → 签名 → 校验架构/签名/entitlement → 生成 SHA-256 清单 → 回填固定哈希 |
| `sign.sh` | 仅 macOS：给指定 helper 做 codesign 并确认 entitlement；默认 ad-hoc（`-`），可用 `CODESIGN_IDENTITY` 走 Developer ID + hardened runtime + 时间戳 |
| `update_manifest.js` | 构建后由 `build.sh` 调用（Node）：对最终已签名字节算 SHA-256 并写回 `checksums.json` |
| `checksums.json` | **固定哈希清单 / 发布资产清单**：默认资产 `universal` → `dist/kudong-mac-helper`，`sha256` 待 macOS 构建后回填 |
| `.gitignore` | 忽略临时目录 `build/`；`dist/` 是发布资产输出位置 |

## 协议（`tools/mac-scan.js` 与 helper 的约定）

- Node 以 `osascript ... with administrator privileges` 提权，命令里调用 `'<helper>' -q --timeout-ms <N>`。
- `-q`：**stdout 只有一行**标准 Base64（末尾换行）。任何进度/诊断只走 stderr；不向 stdout 打内存原文。
- Base64 解出是 UTF-8 JSON `{"t":"<uuid>","d":"dev_<…>","f":"<hex 或空串>"}`（字段顺序固定 t,d,f）。
- Node 的 `decodeNativeCode` 严格校验：只允许首尾换行、规范 Base64 填充、严格 UTF-8、JSON 对象、
  `t` 为 UUID 形态、`d` 为 `dev_` + 6–40 位字母数字、`f` 为空或 4–64 位十六进制；有多余进度输出即拒绝。
- 失败：stderr 先中文说明，再一行 `KD_TOKEN_ERROR=<CODE>`；退出码 0 成功、2 没找到微信进程、
  3 所有候选 task port 都拿不到（权限/hardened runtime）、5 附加成功但没找到完整凭据、
  75 自限时到（同时打印 `KD_TOKEN_ERROR=TIMEOUT`）、70 内部错误、64 参数错误。
  现成 PoC 二进制只认 `-q`，没有 marker 时由 sh 包装输出的 `KD_HELPER_RC=<exit>` 兜底映射
  （2→NO_WECHAT；3/4/5→NOT_FOUND）。
- 内存扫描不暂停微信（无 lldb 附加流程）；没有凭据时也绝不写盘/打 token 到 stdout。
- 只读 `VM_PROT_READ` 区域；每候选进程预算 2 GiB；带前缀 `t+d` 拿齐即提前结束；
  带前缀寻不到时按 `card-core.grab` 语义回退裸 UUID / 裸 `dev_`（`f` 仍只认带前缀）。
- 自限时 `--timeout-ms` 默认 230000ms（Node 的提权等待上限 `ELEVATE_TIMEOUT_MS=240000` 减余量）：
  即使父侧 osascript 被强杀、root 子进程收不到普通用户信号，helper 也会自己收尾退出，尽量不残留
  root 进程。`--timeout-ms` 自己是最外层扫描循环的 wall-clock deadline，不是信号定时器。

## 后端开关与回退（`tools/mac-scan.js`）

```
node tools/mac-scan.js --dry                               # 只看落盘，不弹密码
node tools/mac-scan.js --backend auto|native|lldb          # 也支持 --backend=…
KD_MAC_SCAN_BACKEND=native node tools/mac-scan.js          # 命令行参数优先于环境变量
```

- 默认 `auto`：磁盘 → native → lldb。native 在 `auto` 下必须满足「helper 存在、可执行、SHA-256 与
  `checksums.json` 固定值一致」才会运行；未构建（哈希为 `null`）、缺文件、哈希不符、helper 退出异常/
  输出无效、NO_WECHAT/PERMISSION/NOT_FOUND 都会回退 lldb。**USER_CANCEL 与 TIMEOUT 不回退**（避免
  已取消/已等 4 分钟又弹第二次密码框）；若 lldb 没装（NO_CLT）而 native 给出过真实诊断，保留 native 的码。
- `--backend native`：只用 helper；缺 helper/哈希未固定 → `NATIVE_MISSING`（exit 7）；哈希不符、运行
  异常、输出无效 → `NATIVE_FAILED`（exit 8）；不会偷偷跑 lldb。
- `--backend lldb`：只用原有 lldb 路线（与旧行为一致，另修了提权输出 JSON 被 `grabPrefixed` 误判的 bug）。
- 输出不变：stdout 单行 `{t,d,f,source}`，`source` ∈ `disk|native|lldb`。
- 错误码：既有 `NO_WECHAT=2、PERMISSION=3、NO_CLT=4、NOT_FOUND=5、USER_CANCEL=6` 不变；
  新增 `NATIVE_MISSING=7、NATIVE_FAILED=8、TIMEOUT=124、BAD_BACKEND=64`。stderr 最终错误行格式
  `KD_TOKEN_ERROR=<CODE>` 不变。
- 开发 PoC：`KD_MAC_NATIVE_BIN=/path/to/helper node tools/mac-scan.js --backend native` 会用指定二
  进制（绕过 manifest；也可指向站点现成二进制，不随项目分发）。可加 `KD_MAC_NATIVE_SHA256=<64位hex>`
  强制校验哈希。PoC 的退出码按站点工具约定兜底映射；本项目 helper 则自带 marker 更精确。

## 固定哈希校验设计

1. `checksums.json` 的 `assets.universal.sha256` 是**最终构建产物**（已 `lipo` + 已 `codesign`，因为签名
   会改写 Mach-O）的 SHA-256。未构建前为 `null`。
2. 每次 `auto`/`native` 调用前，`mac-scan` 读清单，对文件全部字节算 SHA-256 与固定值比较；
   `null`/格式不合法 → `NATIVE_MISSING`，不符 → `NATIVE_FAILED`，**不执行**被改过的二进制。
3. `build.sh` 成功后调用 `update_manifest.js` 自动回填清单，并在 `dist/` 写
   `SHA256SUMS`（`<hash>  kudong-mac-helper`）与 `kudong-mac-helper.sha256`（同内容）。
   这两个是随 GitHub Release 附加的校验清单；**回填后的 `checksums.json` 要提交**，代码里只认提交的固定值。
4. 发布资产（由 macOS 构建机生成，不在本 Windows 环境伪造）：
   - `native/macos/dist/kudong-mac-helper`（universal Mach-O，已签）
   - `native/macos/dist/SHA256SUMS`
   - `native/macos/dist/kudong-mac-helper.sha256`
   可选择把已签名的 helper 放在 Release 附件，或把 `dist/kudong-mac-helper` 随安装包提交；
   只要最终路径与 `checksums.json` 的 `assets.universal.path` 一致、字节哈希一致即可。

## 在 macOS 上构建 / 签名

```bash
# ad-hoc 签名（无需开发者账号；其他 Mac 首次仍可能要 Finder 右键打开）
bash native/macos/build.sh

# Developer ID + hardened runtime + 时间戳（对外分发建议；之后可 notarytool 公证 + staple）
CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" bash native/macos/build.sh

# 只验证编译/lipo，不签名、不回填清单（CI 语法检查用）
bash native/macos/build.sh --skip-sign
```

从源码构建需要 macOS 自带的 clang/lipo/codesign（通常随 Xcode 命令行工具提供；macOS 没装 CLT 时
`xcrun --find clang` 会失败，可安装 Xcode CLT 或只使用已发布的预签 helper）。签名后用
`codesign -d --entitlements :- native/macos/dist/kudong-mac-helper` 应看到
`com.apple.security.cs.debugger`；`codesign --verify --strict --verbose=2 …` 应为 valid。
`sign.sh` 会检查这些。发布版若要像普通 App 双击无提示，还需要 Developer ID + 公证 + staple（本任务
不做 Apple 账号相关操作，也未公证）。

## 本机（Windows）验证范围与待 macOS 真机验收

- 开发机为 Windows，**没有 clang/cc/zig，也没有 macOS SDK，无法编译或签名 Mach-O**。因此当前仓库里
  `checksums.json` 的 `sha256` 为 `null`，`dist/` 尚无资产；`auto` 默认会直接走 lldb。
  这正是设计中的「未构建 → 不可用 → 回退」，不是失败。C 源码只是按 macOS 10.13+ SDK 写的待编译代码。
- 已在 Windows 跑：`tools/verify_mac_native.js`（契约/后端选择与回退/严格 stdout 解码/固定哈希/路径
  引号/mock 超时清理；POSIX 真实进程树测试在 win32 上明确 SKIP）、`tools/verify_mac_scan.js`（原有
  40 项断言）。`bash -n native/macos/build.sh native/macos/sign.sh` 在可用 bash 上跑过（见交付报告）。
- 待真实 macOS（已登录微信并打开校园跑首页）验收：`build.sh` 编译签名成功、`codesign` 校验、
  universal 两架构实际运行、`task_for_pid` 在目标微信版本/entitlement 下成功、`-q` 输出能过
  `decodeNativeCode` 并产出 `/bind` 可用的 code、`auto` 全链与 lldb fallback 实测、无残留 lldb/osascript/
  root helper。VM 无微信时只能验启动/权限/错误码（NO_WECHAT/PERMISSION/TIMEOUT），不能冒充真机成功。
- 已知限制：ad-hoc/未公证的其他 Mac 首次运行可能被 Gatekeeper 拦（右键打开）；未来的微信版本可能
  改内存格式/加固策略导致 `task_for_pid` 拒绝或找不到 needle（此时按错误码退回 lldb 或粘贴/迁移）；
  root 子进程若被普通用户父进程强杀，只能靠自限时退出（已尽量缩短残留窗口）。
