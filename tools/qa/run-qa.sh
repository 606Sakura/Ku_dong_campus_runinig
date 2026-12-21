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

CLI=""
CHROME=""
MOCK_PORT="${MOCK_PORT:-8788}"
APP_PORT="${APP_PORT:-8791}"
while [ $# -gt 0 ]; do
  case "$1" in
    --cli)    CLI="${2:-}"; shift 2 ;;
    --chrome) CHROME="${2:-}"; shift 2 ;;
    *) echo "未知参数：$1"; exit 2 ;;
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
    CLI="$(find "$d" -name 'playwright-cli.js' -type f 2>/dev/null | head -n 1)"
    [ -n "$CLI" ] && break
  done
fi
[ -n "$CLI" ] && [ -f "$CLI" ] || die "找不到 playwright-cli.js。请先执行一次：npx @playwright/cli --version（或传 --cli <path>）"
echo "[qa] playwright-cli = $CLI"

# ---- 探测 chromium ----
# macOS 的产物在 Chromium.app/Contents/MacOS/Chromium，不是 chrome.exe。
if [ -z "$CHROME" ]; then
  for d in "$HOME/Library/Caches/ms-playwright" "$HOME/.cache/ms-playwright"; do
    [ -d "$d" ] || continue
    CHROME="$(find "$d" -type f \( -name 'Chromium' -o -name 'chrome' -o -name 'headless_shell' \) -path '*MacOS*' 2>/dev/null | sort | tail -n 1)"
    [ -n "$CHROME" ] && break
  done
fi
[ -n "$CHROME" ] && [ -f "$CHROME" ] || die "找不到 chromium。请先执行：npx playwright install chromium（或传 --chrome <path>）"
echo "[qa] chromium = $CHROME"

# ---- 运行时 config：模板 + 运行时探测到的 chromium 与 outputDir ----
OUT_DIR="$QA_ROOT/output"
mkdir -p "$OUT_DIR" || die "无法创建 $OUT_DIR"
QA_CONFIG="$(mktemp "${TMPDIR:-/tmp}/kd-qa-cfg-XXXXXX.json")"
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

MOCK_PID=""
APP_PID=""
QA_STATE=""
cleanup() {
  [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null
  [ -n "$MOCK_PID" ] && kill "$MOCK_PID" 2>/dev/null
  [ -n "$QA_CONFIG" ] && rm -f "$QA_CONFIG"
  # 连带清掉临时 state 与 server.js 自己写的 .bak.json
  if [ -n "$QA_STATE" ]; then
    rm -f "$QA_STATE" "${QA_STATE%.json}.bak.json"
  fi
  echo "services stopped"
}
trap cleanup EXIT INT TERM

# ---- 起假平台 ----
# ★ 计时压缩必须在起假平台之前 export：mock-platform.js 在模块加载时就读 KD_TIME_SCALE。
#   与被测服务共用同一系数，否则 mock 按真实 600s 对账、永远判无效；1% 与 verify_e2e.js 一致。
export KD_TIME_SCALE="0.01"
export KD_TICK_MS="300"
export KD_MOCK_TIME_TOLERANCE_SEC="10"
export KD_MOCK_WINDOW="open"
node "$REPO/tools/mock-platform.js" &
MOCK_PID=$!
node -e 'require(process.argv[1]+"/tools/lib/wait-ready.js").waitReady(process.argv[2], null, [], "假平台", 15000).catch(e=>{console.error(e.message);process.exit(1)})' \
  "$REPO" "http://127.0.0.1:$MOCK_PORT/" || die "假平台未在 $MOCK_PORT 就绪"

# ---- 起被测服务 ----
# ★ 同 run-qa.ps1 的铁律：KD_STATE_FILE 必须是临时副本。
#    否则验收建的预约、提交的跑步会写进真实 state.json，而平台侧没有删除接口，一脏就是永久的。
QA_STATE="$(mktemp "${TMPDIR:-/tmp}/kd-qa-state-XXXXXX.json")"
node -e '
const fs = require("fs");
const [seedPath, outPath] = process.argv.slice(1);
if (fs.existsSync(seedPath)) {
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
} else {
  // 无已绑定账号：空库。交互验收会因缺账号而失败，这是如实结果，不掩盖。
  fs.writeFileSync(outPath, JSON.stringify({ schemaVersion: 2, active: null, accounts: {}, tokens: {} }, null, 2));
  console.log("no seed state.json; using empty isolated state");
}
' "$REPO/state.json" "$QA_STATE" || die "生成隔离 state 失败"
echo "isolated state: $QA_STATE"

export KD_BASE="http://127.0.0.1:$MOCK_PORT"
export KD_SIGN_SECRET="mock-secret-for-local-test-only"
export PORT="$APP_PORT"
export KD_STATE_FILE="$QA_STATE"
node "$REPO/server.js" &
APP_PID=$!
node -e 'require(process.argv[1]+"/tools/lib/wait-ready.js").waitReady(process.argv[2], null, [], "被测服务", 15000).catch(e=>{console.error(e.message);process.exit(1)})' \
  "$REPO" "http://127.0.0.1:$APP_PORT/" || die "被测服务未在 $APP_PORT 就绪"
echo "services up: mock=$MOCK_PORT app=$APP_PORT"

# ---- 交互验收 ----
node "$CLI" -s=qa close
node "$CLI" -s=qa open "http://127.0.0.1:$APP_PORT/" --config "$QA_CONFIG"
node "$CLI" -s=qa snapshot
node "$CLI" -s=qa run-code --filename "$QA_ROOT/qa-scenarios.js" | tee "$QA_ROOT/qa-cli-transcript.txt"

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
node "$CLI" -s=qa run-code --filename "$QA_ROOT/qa-visual.js" | tee "$QA_ROOT/qa-visual-transcript.txt"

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

echo "注意：仍须人工过一遍 qa-report.md 里的「局限」一节，不要只看通过数。"