#!/bin/bash
# 酷动自托管 · QA 驱动（macOS / Linux 版）
#
# 与 run-qa.ps1 逐段等价，行为契约必须一致：
#   1. 起假平台 tools/mock-platform.js      → 127.0.0.1:$MOCK_PORT
#   2. 起被测服务 server.js（KD_BASE 指向假平台）→ 127.0.0.1:$APP_PORT
#   3. 跑交互验收 qa-scenarios.js、视觉验收 qa-visual.js
#   4. 汇总必需端点覆盖，缺一个就失败
#
# 用法：
#   tools/qa/run-qa.sh                    自动探测 playwright-cli 与 chromium
#   tools/qa/run-qa.sh --cli <path>       指定 playwright-cli.js
#   tools/qa/run-qa.sh --chrome <path>    指定 chromium 可执行文件
#
# 代价说明：本脚本在 macOS 上未实机验证（开发机是 Windows），只做了语法与路径审查。
set -u
set -o pipefail

CLI=""
CHROME=""
MOCK_PORT="${MOCK_PORT:-8788}"
APP_PORT="${APP_PORT:-8791}"
while [ $# -gt 0 ]; do
  case "$1" in
    --cli)
      [ $# -ge 2 ] && [ -n "${2:-}" ] || { echo "✗ $1 缺少参数值" >&2; exit 2; }
      CLI="$2"
      shift 2
      ;;
    --cli=*)
      CLI="${1#--cli=}"
      [ -n "$CLI" ] || { echo "✗ --cli 缺少参数值" >&2; exit 2; }
      shift
      ;;
    --chrome)
      [ $# -ge 2 ] && [ -n "${2:-}" ] || { echo "✗ $1 缺少参数值" >&2; exit 2; }
      CHROME="$2"
      shift 2
      ;;
    --chrome=*)
      CHROME="${1#--chrome=}"
      [ -n "$CHROME" ] || { echo "✗ --chrome 缺少参数值" >&2; exit 2; }
      shift
      ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

die() { echo "✗ $*" >&2; exit 1; }

QA_ROOT="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$QA_ROOT/../.." && pwd)"
cd "$QA_ROOT" || die "无法进入 $QA_ROOT"

# ---- 探测 playwright-cli.js ----
# 别再写死绝对路径：换机器 / 清 npm cache / Playwright 升版都会让旧值失效。
if [ -z "$CLI" ]; then
  for d in "$HOME/.npm/_npx" "$HOME/Library/Caches/ms-playwright/_npx" "$HOME/.cache/_npx"; do
    [ -d "$d" ] || continue
    CLI="$(find "$d" -name 'playwright-cli.js' -type f 2>/dev/null | sort -V | tail -n 1)"
    [ -n "$CLI" ] && break
  done
fi
if [ -z "$CLI" ]; then
  CLI="$(command -v playwright-cli 2>/dev/null || true)"
fi
[ -n "$CLI" ] && [ -f "$CLI" ] || die "找不到 playwright-cli.js。请先执行一次：npx @playwright/cli --version（或传 --cli <path>）"
echo "[qa] playwright-cli = $CLI"

run_cli() {
  case "$CLI" in
    *.js|*.mjs|*.cjs) node "$CLI" "$@" ;;
    *)
      if [ -x "$CLI" ]; then "$CLI" "$@"; else node "$CLI" "$@"; fi
      ;;
  esac
}

# ---- 探测 chromium ----
# macOS 新版 Playwright 为 Google Chrome for Testing.app，老版为 Chromium.app；Linux 为 chrome-linux/chrome。
# 用 find -L 跟随符号链接（例如 ~/Library/Caches/ms-playwright 软链到系统共享缓存目录）。
if [ -z "$CHROME" ]; then
  for d in "$HOME/Library/Caches/ms-playwright" "$HOME/.cache/ms-playwright"; do
    [ -d "$d" ] || continue
    CHROME="$(find -L "$d" -type f \( -name 'Google Chrome for Testing' -o -name 'Chromium' -o -name 'chrome' \) \( -path '*MacOS*' -o -path '*chrome-linux*' \) 2>/dev/null | sort -V | tail -n 1)"
    [ -n "$CHROME" ] && break
    CHROME="$(find -L "$d" -type f \( -name 'chrome-headless-shell' -o -name 'headless_shell' \) 2>/dev/null | sort -V | tail -n 1)"
    [ -n "$CHROME" ] && break
  done
fi
[ -n "$CHROME" ] && [ -f "$CHROME" ] || die "找不到 chromium。请先执行：npx playwright install chromium（或传 --chrome <path>）"
echo "[qa] chromium = $CHROME"

# ---- 清理与信号处理：必须在建临时目录和起子进程前注册 ----
MOCK_PID=""
APP_PID=""
QA_TMP_DIR=""
QA_STATE=""
BROWSER_OPENED=0
CLEANED=0
cleanup() {
  [ "$CLEANED" -eq 1 ] && return
  CLEANED=1
  if [ "$BROWSER_OPENED" -eq 1 ] && [ -n "${CLI:-}" ]; then
    run_cli -s=qa close >/dev/null 2>&1 || true
  fi
  [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null || true
  [ -n "$MOCK_PID" ] && kill "$MOCK_PID" 2>/dev/null || true
  [ -n "$QA_TMP_DIR" ] && rm -rf "$QA_TMP_DIR"
  echo "services stopped"
}
trap 'cleanup' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# ---- 运行时 config：模板 + 运行时探测到的 chromium 与 outputDir ----
# BSD mktemp（macOS）要求 XXXXXX 必须在模板末尾，不能加 .json 后缀；改用临时目录避免碰撞。
OUT_DIR="$QA_ROOT/output"
mkdir -p "$OUT_DIR" || die "无法创建 $OUT_DIR"
QA_TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kd-qa-XXXXXX")" || die "无法创建临时目录"
QA_CONFIG="$QA_TMP_DIR/qa-cfg.json"
node -e '
const fs = require("fs");
const [tpl, chrome, outDir, dest] = process.argv.slice(1);
const cfg = JSON.parse(fs.readFileSync(tpl, "utf8"));
// 原样使用传入路径：path.join/resolve 会在 Windows 上改写 POSIX 路径（MSYS 转换），跟这里无关
cfg.browser.launchOptions = { ...(cfg.browser.launchOptions || {}), executablePath: chrome };
cfg.outputDir = outDir;
fs.writeFileSync(dest, JSON.stringify(cfg, null, 2));
' "$QA_ROOT/qa-cli.config.json" "$CHROME" "$OUT_DIR" "$QA_CONFIG" || die "生成运行时 config 失败"
echo "runtime config: $QA_CONFIG"

# ---- 起假平台 ----
# ★ 计时压缩必须在起假平台之前 export：mock-platform.js 在模块加载时就读 KD_TIME_SCALE。
#   与被测服务共用同一系数，否则 mock 按真实 600s 对账、永远判无效；1% 与 verify_e2e.js 一致。
export KD_TIME_SCALE="0.01"
export KD_TICK_MS="300"
export KD_MOCK_TIME_TOLERANCE_SEC="10"
export KD_MOCK_WINDOW="open"
PORT="$MOCK_PORT" node "$REPO/tools/mock-platform.js" &
MOCK_PID=$!
node -e 'require(process.argv[1]+"/tools/lib/wait-ready.js").waitReady(process.argv[2], null, [], "假平台", 15000).catch(e=>{console.error(e.message);process.exit(1)})' \
  "$REPO" "http://127.0.0.1:$MOCK_PORT/" || die "假平台未在 $MOCK_PORT 就绪"

# ---- 起被测服务 ----
# ★ 同 run-qa.ps1 的铁律：KD_STATE_FILE 必须是临时副本。
#    否则验收建的预约、提交的跑步会写进真实 state.json，而平台侧没有删除接口，一脏就是永久的。
QA_STATE="$QA_TMP_DIR/qa-state.json"
NEED_SEED=0
if [ -f "$REPO/state.json" ]; then
  node -e '
const fs = require("fs");
const [seedPath, outPath] = process.argv.slice(1);
const st = JSON.parse(fs.readFileSync(seedPath, "utf8"));
for (const k of Object.keys(st.accounts || {})) {
  st.accounts[k].runs = [];
  st.accounts[k].schedules = [];
  // CAMPUS 提交需要已选路线（server.js 会如实拒绝无路线提交）。
  // 注入一条 8 点虚构环，坐标与 mock-platform.js 的路线无关 —— QA 只断言轨迹不变量。
  const cps = [];
  for (let i = 0; i < 8; i++) {
    const a = i / 8 * 2 * Math.PI;
    cps.push([31 + 0.0006 * Math.sin(a), 121 + 0.0008 * Math.cos(a)]);
  }
  st.accounts[k].routes = [{ routeId: 61, name: "QA环", checkpoints: cps, ringLenM: 590, passMode: "ANY", fetchedAt: new Date().toISOString() }];
  st.accounts[k].selectedRouteId = 61;
}
st.tokens = {};
fs.writeFileSync(outPath, JSON.stringify(st, null, 2));
const a = st.accounts[st.active];
console.log(a ? ("active=" + st.active + " name=" + (a.user && a.user.name)) : "no active account");
' "$REPO/state.json" "$QA_STATE" || die "生成隔离 state 失败"
else
  # 干净克隆没有 state.json：起服务后用假平台测试凭据完成一次真实 /bind 与选路线。
  printf '%s\n' '{"schemaVersion":2,"active":null,"accounts":{},"tokens":{}}' > "$QA_STATE"
  NEED_SEED=1
  console_msg="no seed state.json; will bind mock account on isolated state"
  echo "$console_msg"
fi
echo "isolated state: $QA_STATE"

export KD_BASE="http://127.0.0.1:$MOCK_PORT"
export KD_SIGN_SECRET="mock-secret-for-local-test-only"
export PORT="$APP_PORT"
export KD_STATE_FILE="$QA_STATE"
node "$REPO/server.js" &
APP_PID=$!
node -e 'require(process.argv[1]+"/tools/lib/wait-ready.js").waitReady(process.argv[2], null, [], "被测服务", 15000).catch(e=>{console.error(e.message);process.exit(1)})' \
  "$REPO" "http://127.0.0.1:$APP_PORT/" || die "被测服务未在 $APP_PORT 就绪"
if [ "$NEED_SEED" -eq 1 ]; then
  node -e '
(async () => {
  const base = process.argv[1];
  const code = Buffer.from(JSON.stringify({
    t: "11111111-2222-3333-4444-555555555555",
    d: "dev_aaaaaaaaaaaaaaaa",
    f: "",
  }), "utf8").toString("base64");
  const b = await fetch(base + "/bind", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  }).then((r) => r.json());
  if (!b || !b.ok) throw new Error("seed /bind 失败: " + JSON.stringify(b));
  const rt = await fetch(base + "/routes?lat=31&lng=121").then((r) => r.json());
  if (!rt || !rt.ok || !(rt.routes && rt.routes.length)) throw new Error("seed /routes 失败");
  const sel = await fetch(base + "/routes/select", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ routeId: rt.routes[0].routeId }),
  }).then((r) => r.json());
  if (!sel || !sel.ok) throw new Error("seed /routes/select 失败");
  console.log("seeded mock account: name=" + (b.user && b.user.name) + " routeId=" + rt.routes[0].routeId);
})().catch((e) => { console.error(e.message); process.exit(1); });
' "http://127.0.0.1:$APP_PORT" || die "预置隔离 QA 账号失败"
fi
echo "services up: mock=$MOCK_PORT app=$APP_PORT"

# ---- 交互验收 ----
run_cli -s=qa close >/dev/null 2>&1 || true
BROWSER_OPENED=1
run_cli -s=qa open "http://127.0.0.1:$APP_PORT/#qa-mock=http://127.0.0.1:$MOCK_PORT" --config "$QA_CONFIG" || die "启动 Playwright 浏览器失败"
run_cli -s=qa snapshot || die "Playwright snapshot 失败"
run_cli -s=qa run-code --filename "$QA_ROOT/qa-scenarios.js" | tee "$QA_ROOT/qa-cli-transcript.txt" || die "交互验收脚本执行失败"

QA_LINE="$(grep -a '^{"results":' "$QA_ROOT/qa-cli-transcript.txt" | tail -n 1)"
[ -n "$QA_LINE" ] || die "QA result object missing; inspect qa-cli-transcript.txt."
printf '%s' "$QA_LINE" > "$QA_ROOT/qa-results.json"
node -e '
const fs = require("fs");
const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const bad = (r.results || []).filter((x) => !x.pass);
if (bad.length) { console.error("交互验收失败: " + bad.map((x) => x.name + " → " + x.error).join("; ")); process.exit(1); }
' "$QA_ROOT/qa-results.json" || die "交互验收未通过"

# ---- 视觉与无障碍验收 ----
run_cli -s=qa run-code --filename "$QA_ROOT/qa-visual.js" | tee "$QA_ROOT/qa-visual-transcript.txt" || die "视觉验收脚本执行失败"

VIS_LINE="$(grep -a '^{"results":' "$QA_ROOT/qa-visual-transcript.txt" | tail -n 1)"
[ -n "$VIS_LINE" ] || die "Visual QA result object missing."
printf '%s' "$VIS_LINE" > "$QA_ROOT/qa-visual-results.json"
node -e '
const fs = require("fs");
const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const bad = (r.results || []).filter((x) => !x.pass);
if (bad.length) { console.error("视觉验收失败: " + bad.map((x) => x.name + " → " + x.error).join("; ")); process.exit(1); }
' "$QA_ROOT/qa-visual-results.json" || die "视觉验收未通过"

# ---- 网络断言汇总 ----
node -e '
const fs = require("fs");
const qa = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const vis = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const calledPaths = [...new Set((qa.requests || []).map((r) => { try { return new URL(r.url).pathname; } catch { return r.url; } }))].sort();
const required = ["/state", "/rules", "/records", "/bind", "/confirm", "/run", "/preview", "/schedule"];
const missing = required.filter((p) => !calledPaths.some((c) => c.startsWith(p)));
const summary = {
  interactivePass: (qa.results || []).length,
  visualPass: (vis.results || []).length,
  calledPaths,
  requiredMissing: missing,
  requestCount: (qa.requests || []).length,
  pageErrors: (qa.errors || []).length,
};
fs.writeFileSync(process.argv[3], JSON.stringify(summary, null, 2));
console.log("交互验收 " + summary.interactivePass + " 项通过；视觉验收 " + summary.visualPass + " 项通过");
console.log("已调用的后端端点: " + calledPaths.join(", "));
if (missing.length) { console.error("以下必需端点未被调用到，覆盖不足: " + missing.join(", ")); process.exit(1); }
' "$QA_ROOT/qa-results.json" "$QA_ROOT/qa-visual-results.json" "$QA_ROOT/static-checks.json" || die "端点覆盖不足"

echo "提示：自动化验收仅覆盖假平台与本地回归，详见 tools/qa/static-checks.json 与 tools/qa/output/ 截图。"