#!/bin/bash
# 启动器/LaunchAgent 共用的端口解析与 HTTP 就绪探针（由 .command 或 run-agent.sh source）。
# 依赖 node.sh 已成功执行 kd_find_node 并设置 KD_NODE_BIN；兼容 macOS bash 3.2。

# 校验端口文本是否为 1..65535 的十进制整数。
kd_valid_port() {
  case "${1:-}" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "${#1}" -le 5 ] || return 1
  local n=$((10#$1))
  [ "$n" -ge 1 ] && [ "$n" -le 65535 ]
}

# 按 server.js 的同一优先级解析实际要用的端口：环境变量 PORT > 配置文件 > 8787。
# 配置文件就是 server 会用的那一个：config.local.json；若它不存在，server 可能先从
# config.seed.json 复制本地配置，所以这里也先看 seed；都不可用才看 config.example.json。
# 成功时只把端口文本写到 stdout。这样轮询/打开页面/检查占用检查的都是 server 真正会监听的端口。
kd_resolve_port() {
  local root="$1" p=""
  if [ -n "${PORT:-}" ]; then
    printf '%s\n' "$PORT"
    return 0
  fi
  p="$("$KD_NODE_BIN" -e '
    const fs = require("fs"), path = require("path");
    const root = process.argv[1] || ".";
    const local = path.join(root, "config.local.json");
    const seed = path.join(root, "config.seed.json");
    const read = (name) => {
      try { return JSON.parse(fs.readFileSync(path.join(root, name), "utf8").replace(/^\uFEFF/, "")); }
      catch (e) { return null; }
    };
    let cfg = read("config.local.json");
    if (!cfg && !fs.existsSync(local) && fs.existsSync(seed)) cfg = read("config.seed.json");
    if (!cfg) cfg = read("config.example.json");
    const has = cfg && cfg.port !== undefined && cfg.port !== null && cfg.port !== "";
    process.stdout.write(has ? String(cfg.port) : "8787");
  ' "$root" 2>/dev/null)" || p=""
  if [ -n "$p" ]; then
    printf '%s\n' "$p"
  else
    printf '8787\n'
  fi
}

# 127.0.0.1:PORT 上已有监听者则返回 0。用 Node net 而不是 lsof/nc：不依赖额外命令。
kd_port_in_use() {
  local port="$1"
  "$KD_NODE_BIN" -e '
    const net = require("net");
    const port = Number(process.argv[1]);
    let settled = false;
    const s = net.connect({ host: "127.0.0.1", port });
    function done(busy) {
      if (settled) return;
      settled = true;
      s.destroy();
      process.exit(busy ? 0 : 1);
    }
    s.setTimeout(700, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  ' "$port" >/dev/null 2>&1
}

# 对 URL 发一次真实 HTTP GET；2xx 才算就绪。连接失败/超时/非 2xx 一律返回非 0。
kd_http_ready() {
  local url="$1"
  "$KD_NODE_BIN" -e '
    const http = require("http");
    const req = http.get(process.argv[1], { timeout: 800, headers: { Connection: "close" } }, (res) => {
      res.resume();
      process.exit(res.statusCode >= 200 && res.statusCode < 300 ? 0 : 1);
    });
    req.on("timeout", () => { req.destroy(); process.exit(1); });
    req.on("error", () => process.exit(1));
  ' "$url" >/dev/null 2>&1
}
