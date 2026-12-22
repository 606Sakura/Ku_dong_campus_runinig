// 取码向导与诊断端点：把现有命令行工具与本地状态暴露给网页，不再让用户开终端。
// 不引入代理/证书：取码仍然走 tools/取绑定码.js（读微信进程内存），这里只负责拉起与转发。
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
// U01 共享时间契约：父侧总超时必须大于子侧一次提权等待，三轮各自有常量，不再写 90s。
const { SCAN_TIMEOUT_MS, ELEVATE_TIMEOUT_MS, KILL_GRACE_MS } = require('./tools/scan-contract.js');

const ROOT = path.join(__dirname);
const SCAN_SCRIPT = path.join(ROOT, 'tools', 'get-bind-code.js');
const AUTO_CONFIG = path.join(ROOT, 'tools', 'auto-config.js');
// 取码后端：Windows 走进程内存扫描（tools/extract-token.ps1），macOS 走 tools/mac-scan.js
// 的分层实现（落盘 → 原生 helper/lldb，按可用后端）。Linux 仍不读内存，改走「解包配置 + 粘贴绑定码」。
const MEMORY_SCAN_SUPPORTED = process.platform === 'win32' || process.platform === 'darwin';

// 非 win32/darwin：不读进程内存，改走「解包配置 + 粘贴绑定码」。
//
// 为什么这么做：绑定码里真正静态的只有 baseUrl/signSecret（写死在小程序 app-service.js 里），
// 那部分可以全自动从 __APP__.wxapkg 解出来；而 token/device-id 是登录后才存在于内存的运行时值。
// 复用 tools/auto-config.js --dry，不新增任何依赖。
function nonWindowsScan(res, send, done) {
  if (!fs.existsSync(AUTO_CONFIG)) {
    return done({ type: 'error', code: 'missing', message: '找不到 tools/auto-config.js，安装包可能不完整。' });
  }
  send({ type: 'start', message: '正在从微信小程序包检测平台配置…' });
  let out = '';
  try {
    // stderr 刻意不读：auto-config 的错误输出可能带本机路径线索，不该回给浏览器。
    const r = spawnSync(process.execPath, [AUTO_CONFIG, '--dry'], {
      cwd: ROOT, encoding: 'utf8', timeout: 60000,
    });
    out = String(r.stdout || '');
  } catch { /* spawn 失败按未检测到处理，下面的提示已覆盖 */ }

  const foundBase = /baseUrl\s*=/.test(out);
  const foundSecret = /signSecret\s*=/.test(out);
  if (foundBase && foundSecret) {
    send({ type: 'progress', message: '已自动检测到 baseUrl 与 signSecret（写入 config.local.json 后重启生效）。' });
  } else {
    send({ type: 'progress', message: '没能自动检测到平台配置，需要手工填 config.local.json（见 docs/macOS.md）。' });
  }
  return done({
    type: 'error',
    code: 'paste_required',
    message: '当前系统不支持自动取码。绑定码请从 Windows 取好后，用「从剪贴板粘贴」填入。',
  });
}

// 取码器自己报的错误码（macOS 分层后端用）。只认白名单里的码，不透传任意 stderr 原文。
// 新码在这里集中映射；未知新码不会让父进程崩，会走下方安全的通用 scan_failed 文案。
// code 是给前端/调用方的稳定类别，kdCode 是子进程的原始白名单码。
const KD_HINTS = Object.freeze({
  NO_CLT: {
    code: 'no_clt',
    message: '没装 Xcode 命令行工具，lldb 取码不可用。先在终端运行 xcode-select --install；也可用下面的「从剪贴板粘贴」，或从 Windows 迁移整套状态。',
  },
  PERMISSION: {
    code: 'permission',
    message: '微信的 hardened runtime 拒绝了调试器附加（task_for_pid 失败）。请用下面的「从剪贴板粘贴」，或从 Windows 迁移整套状态。',
  },
  USER_CANCEL: {
    code: 'user_cancel',
    message: '管理员授权被取消了。再点一次会重新弹密码框，也可以直接用「从剪贴板粘贴」。',
  },
  NOT_FOUND: {
    code: 'not_found',
    message: '读到了微信内存（原生 helper 或 lldb），但里面没有凭据。把校园跑小程序退到首页再进一次，然后重试。',
  },
  NO_WECHAT: {
    code: 'no_wechat',
    message: '没找到微信进程。先登录电脑微信并进入校园跑小程序首页，再重试。',
  },
  NATIVE_MISSING: {
    code: 'native_failed',
    message: '原生 helper 尚未构建、不可执行或发布哈希未固定，暂时不能用它取码。可以用下面的「从剪贴板粘贴」/迁移，或安装 Xcode 命令行工具后用 lldb 重试。',
  },
  NATIVE_FAILED: {
    code: 'native_failed',
    message: '原生 helper 运行失败（哈希不符、退出异常或输出无效）。可以用下面的「从剪贴板粘贴」/迁移，或在终端运行 get-bind-code.command 查看具体报错。',
  },
  // 子侧等待授权/扫描的限时，与父侧总超时分开，避免用户误以为要等满 300s。
  TIMEOUT: {
    code: 'scan_timeout',
    message: '等待管理员授权或扫描超时了。请重试；如果屏幕上有密码框请及时输入，也可以直接用「从剪贴板粘贴」。',
  },
  BAD_BACKEND: {
    code: 'scan_failed',
    message: '取码后端配置无效（KD_MAC_SCAN_BACKEND 只支持 auto、native 或 lldb）。请检查环境变量后重试，或直接用「从剪贴板粘贴」。',
  },
});

function kdHint(code) {
  return code && Object.prototype.hasOwnProperty.call(KD_HINTS, code) ? KD_HINTS[code] : null;
}

function positiveMs(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nonNegativeMs(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// 把毫秒显示成给用户看的秒/分钟，避免再出现写死的 90s。
function formatScanDuration(ms) {
  if (ms >= 60000 && ms % 60000 === 0) return (ms / 60000) + ' 分钟';
  const sec = ms / 1000;
  return (Number.isInteger(sec) ? String(sec) : String(Math.round(sec * 10) / 10)) + ' 秒';
}

function timeoutLabel(ms) {
  if (ms < 1000) return Math.round(ms) + 'ms';
  const sec = ms / 1000;
  return (Number.isInteger(sec) ? String(sec) : String(Math.round(sec * 10) / 10)) + 's';
}

function darwinStartMessage(ms) {
  return '正在读取微信信息…先尝试落盘与可用后端（原生 helper 或 lldb）；需要时会弹一次管理员密码，整个读取最长约 ' + formatScanDuration(ms) + '。';
}

function darwinTimeoutMessage(ms) {
  return '读取超时（' + timeoutLabel(ms) + '，含等待管理员授权）。请重试；授权窗口出现时请及时输入密码，也可改用「从剪贴板粘贴」。';
}

const DARWIN_PROGRESS = Object.freeze([
  {
    afterMs: 2500,
    message: '正在读取微信信息…如果弹出管理员密码框，请输入开机密码授权（最多等约 5 分钟）；也可以随时改用页面下方的「从剪贴板粘贴」。',
  },
  {
    afterMs: 30000,
    message: '仍在读取：原生 helper 或 lldb 可能正在扫描微信内存（lldb 附加期间微信会短暂暂停，完成后恢复）；请保持页面打开。',
  },
  {
    afterMs: 150000,
    message: '仍在等待管理员授权或扫描结果…请留意屏幕上的密码框；若长时间没有响应，可重试或改用「从剪贴板粘贴」/从 Windows 迁移。',
  },
]);

// U01 进程终止器（独立导出便于用假 child 单测）：
// - POSIX：子进程以 detached:true 启动后是组长（pgid === pid），只向自己的 -pid 组发信号。
//   先 SIGTERM，等 graceMs；期间收到子进程 exit/close 就取消 SIGKILL，绝不在确认退出后重杀。
// - Windows：保持原行为，超时/断开时只 child.kill()（不 detached、不枚举进程树、不追加 SIGKILL）。
// - pid 必须是 >1 的整数；绝不 call kill(-1)/kill(0)。terminate() 幂等。
// options.killGroup(pid, signal) 仅供测试注入，默认 process.kill(-pid, signal)。
function createProcessTerminator(child, options) {
  const o = options || {};
  const platform = o.platform || process.platform;
  const graceMs = nonNegativeMs(o.killGraceMs, KILL_GRACE_MS);
  const setT = o.setTimeout || setTimeout;
  const clearT = o.clearTimeout || clearTimeout;
  const signalGroup = typeof o.killGroup === 'function' ? o.killGroup : null;
  let started = false;
  let exited = false;
  let hardTimer = null;

  function sendGroup(sig) {
    if (exited) return false;
    if (platform === 'win32') {
      if (sig !== 'SIGTERM') return false;
      try { return child.kill() !== false; } catch { return false; }
    }
    const pid = child && child.pid;
    if (!Number.isInteger(pid) || pid <= 1) return false;
    try {
      if (signalGroup) return signalGroup(pid, sig) !== false;
      return process.kill(-pid, sig) !== false;
    } catch { return false; }
  }

  return {
    terminate() {
      if (started || exited) return;
      started = true;
      if (platform === 'win32') {
        // 与旧实现相同：只发一次 child.kill()，Windows 行为不变。
        try { child.kill(); } catch { /* 已退出 */ }
        return;
      }
      if (!sendGroup('SIGTERM')) return;
      if (graceMs <= 0) {
        if (!exited) sendGroup('SIGKILL');
        return;
      }
      hardTimer = setT(() => {
        hardTimer = null;
        if (!exited) sendGroup('SIGKILL');
      }, graceMs);
      if (hardTimer && typeof hardTimer.unref === 'function') hardTimer.unref();
    },
    // 子进程 exit/close 或 spawn error 确认已退出时调用：取消待发的 SIGKILL，之后 terminate() 不再发信号。
    markExited() {
      exited = true;
      if (hardTimer) { clearT(hardTimer); hardTimer = null; }
    },
    hasStarted() { return started; },
    isExited() { return exited; },
  };
}

// 把取码器的进度转成 NDJSON 推给前端。
// stdout 是一次性的 pretty JSON（--json 的输出形状），所以只能等结束后整体解析；
// Windows 的进度来自取码脚本 stderr 的「第 N 次没取到…」；macOS 子进程成功时只安静写 stdout，
// 所以用定时进度告知授权窗口/原生 helper/lldb 可能在做什么，不解析/透传 stderr。
//
// options 仅用于测试注入（正常 server 调用不传）：
//   timeoutMs / killGraceMs / platform / scanScript / scanArgs / env / cwd
// 生产值来自 tools/scan-contract.js：SCAN_TIMEOUT_MS=300000、KILL_GRACE_MS=1500。
function streamScan(req, res, options) {
  const opts = options || {};
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
  });
  const send = (obj) => { try { res.write(res.write ? JSON.stringify(obj) + '\n' : ''); } catch { /* 客户端已断 */ } };
  const done = (obj) => { send(obj); try { res.end(); } catch { /* 已结束 */ } };

  if (!(platform === 'win32' || platform === 'darwin')) {
    return nonWindowsScan(res, send, done);
  }
  const scriptPath = opts.scanScript || SCAN_SCRIPT;
  if (!fs.existsSync(scriptPath)) {
    return done({ type: 'error', code: 'missing', message: '找不到取码脚本 tools/get-bind-code.js，安装包可能不完整。' });
  }

  const scanTimeoutMs = positiveMs(opts.timeoutMs, SCAN_TIMEOUT_MS);
  const killGraceMs = nonNegativeMs(opts.killGraceMs, KILL_GRACE_MS);

  send({ type: 'start', message: isWin
    ? '正在读取微信进程信息…'
    : darwinStartMessage(scanTimeoutMs) });

  const spawnOpts = {
    cwd: opts.cwd || ROOT,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  // Windows 保持原 launch 形状（不能 detached，否则会新开控制台）；POSIX 独立进程组以便整组回收。
  if (!isWin) spawnOpts.detached = true;
  if (opts.env) spawnOpts.env = Object.assign({}, process.env, opts.env);
  const scanArgs = opts.scanArgs || ['--json'];
  // opts.spawn 只用于单测注入假 child；生产使用真实 child_process.spawn。
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  let child;
  try {
    child = spawnFn(opts.nodeBin || process.execPath, [scriptPath].concat(scanArgs), spawnOpts);
  } catch (e) {
    return done({ type: 'error', code: 'spawn', message: '取码器启动失败：' + (e && e.message || e) });
  }

  let out = '', errText = '', finished = false;
  let scanTimer = null;
  const progressTimers = [];
  const terminator = createProcessTerminator(child, { platform, killGraceMs, killGroup: opts.killGroup });

  const clearProgressTimers = () => {
    while (progressTimers.length) clearTimeout(progressTimers.pop());
  };
  const clearScanTimer = () => {
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
  };
  const detachLifecycle = () => {
    if (res && typeof res.removeListener === 'function') res.removeListener('close', onClientGone);
    if (req && typeof req.removeListener === 'function') req.removeListener('aborted', onClientGone);
  };
  // 正常收尾：只结束响应，不再向已经结束的子进程发信号。
  const finish = (payload) => {
    if (finished) return;
    finished = true;
    clearScanTimer();
    clearProgressTimers();
    detachLifecycle();
    done(payload);
  };
  // 客户端中途断开（或响应流提前关闭）：走与超时相同的 SIGTERM→等待→SIGKILL 回收，但不再写响应。
  // 注意：监听的是 res 的 close（以及 req 的 aborted），不是 req 的 close ——
  // Node 16+ 中 POST 请求体读完就会触发 req 'close'，拿它杀子进程会误杀仍在运行的取码器。
  function onClientGone() {
    if (finished) return;
    finished = true;
    clearScanTimer();
    clearProgressTimers();
    detachLifecycle();
    terminator.terminate();
  }
  if (res && typeof res.on === 'function') res.on('close', onClientGone);
  if (req && typeof req.on === 'function') req.on('aborted', onClientGone);

  scanTimer = setTimeout(() => {
    scanTimer = null;
    if (finished) return;
    terminator.terminate();
    finish({
      type: 'error',
      code: 'timeout',
      message: isWin
        ? '读取超时（' + timeoutLabel(scanTimeoutMs) + '）。确认微信已登录并保持运行后重试。'
        : darwinTimeoutMessage(scanTimeoutMs),
    });
  }, scanTimeoutMs);

  // macOS 的安静取码器不发进度：在真实等待期间给用户可操作提示（缩放测试的小超时则不必刷屏）。
  if (!isWin) {
    for (const p of DARWIN_PROGRESS) {
      if (p.afterMs < scanTimeoutMs) {
        progressTimers.push(setTimeout(() => { if (!finished) send({ type: 'progress', message: p.message }); }, p.afterMs));
      }
    }
  }

  child.stdout.on('data', (c) => { out += String(c); });
  child.stderr.on('data', (c) => {
    const piece = String(c);
    errText += piece;
    // Windows 专用：三次尝试之间的重试提示。macOS 的 stderr 只在失败末尾出现，不做原始透传。
    if (isWin && /第 \d+ 次没取到/.test(piece)) send({ type: 'progress', message: '没扫到，正在重试（让小程序停在首页更容易取到）…' });
  });
  // 进程确认结束（exit 先于 close，或 spawn error 只有 close）：取消待发的 SIGKILL，避免 PID 复用误杀。
  child.on('exit', () => { terminator.markExited(); });
  child.on('error', (e) => {
    terminator.markExited();
    clearScanTimer();
    clearProgressTimers();
    finish({ type: 'error', code: 'spawn', message: '取码器启动失败：' + e.message });
  });
  child.on('close', (code) => {
    terminator.markExited();
    clearScanTimer();
    clearProgressTimers();
    if (finished) return;
    const m = /\{[\s\S]*\}/.exec(out);
    let parsed = null;
    try { parsed = m ? JSON.parse(m[0]) : null; } catch { /* 解析失败按未取到处理 */ }
    if (parsed && parsed.code && !parsed.error) {
      return finish({ type: 'done', bindCode: parsed.code, user: parsed.t ? { tokenLen: String(parsed.t).length } : null });
    }
    // 取码器自己报的错误码（macOS 分层后端用）。只认白名单，不透传任意串。
    const kdCode = (/KD_TOKEN_ERROR=([A-Z_]+)/.exec(errText) || [])[1] || null;
    const known = kdHint(kdCode);
    if (known) {
      return finish({ type: 'error', code: known.code, kdCode, message: known.message });
    }
    // 退出码/报错 → 用户能看懂的原因。这三类覆盖了绝大多数求助场景。
    // 管理员提示只属于 Windows：macOS 的 stderr 中文里也有「管理员授权」，不能套用右键启动.cmd 的说法。
    const hint = (isWin && (/管理员|Access is denied|拒绝访问|OpenProcess/i.test(errText) || code === 5))
      ? '需要管理员权限：右键「启动.cmd」→ 以管理员身份运行，再点一次。'
      : isWin
        ? '没读到绑定码。请确认：① 微信已登录；②「校园跑」小程序打开过首页；③ 小程序版本受支持。也可以用下面的「从剪贴板粘贴」。'
        : '没读到绑定码。macOS 上可以改用下面的「从剪贴板粘贴」，或从 Windows 迁移整套状态。';
    // 不把子进程 stderr 原文回给浏览器：取码脚本的 stdout 是进程内存片段，
    // stderr 也可能带出来。只回白名单里的已知原因（未知新 kdCode 也只回它的字母数字码，不回原文）。
    const detail = /NO_WECHAT_PROCESS/.test(errText) ? '未找到微信进程'
      : (isWin && /Access is denied|拒绝访问/.test(errText)) ? '权限不足'
        : code === 2 ? '取码脚本未找到微信进程'
          : kdCode ? '取码器返回未识别错误码 ' + kdCode : '取码脚本失败';
    const payload = { type: 'error', code: 'scan_failed', exitCode: code, message: hint, detail };
    if (kdCode) payload.kdCode = kdCode;
    finish(payload);
  });
}

// 本地诊断：只读配置与 state，不触网。
// 探活（probe）另走三个 GET，同样是只读 —— 用来区分「token 过期」与「网络不通」。
// 保留首字 + 星号；空值原样返回 null。
function mask(v) { return v ? String(v).slice(0, 1) + '***' : null; }

// 运行模式只认启动器显式打上的标记，不采信任意环境值/命令行片段；未知值一律按手动启动。
// launchd：packaging/macos/run-agent.sh 导出 KD_SERVICE_MODE=launchd（或恰为本项目 Label 的 XPC 服务名）。
// command：双击 启动.command 导出 KD_SERVICE_MODE=command。manual：用户自己 node server.js。
function detectServiceMode(env) {
  const e = env || {};
  const raw = String(e.KD_SERVICE_MODE || '').trim().toLowerCase();
  if (raw === 'launchd' || raw === 'launch-agent' || raw === 'launchagent') return 'launchd';
  if (raw === 'command' || raw === 'terminal') return 'command';
  if (raw === 'manual' || raw === 'direct') return 'manual';
  if (!raw && e.XPC_SERVICE_NAME === 'com.autocheckin.agent') return 'launchd';
  return 'manual';
}

function buildDiagnose(ctx) {
  const { loadState, activeAccount, DEMO_MODE, BASE, STATE_FILE, SIGN_SECRET } = ctx;
  const env = ctx.env || process.env;
  const serviceMode = detectServiceMode(env);
  const st = loadState();
  const a = activeAccount(st);
  const out = {
    ok: true,
    node: process.version,
    platform: process.platform,
    demo: DEMO_MODE,
    // 服务模式：仅暴露类别/布尔值/PID，不泄露环境变量或命令行。
    serviceMode, // 'launchd' | 'command' | 'manual'
    service: {
      mode: serviceMode,
      launchAgent: serviceMode === 'launchd',
      caffeinate: env.KD_CAFFEINATE === '1',
      pid: process.pid,
    },
    // 真实平台地址不写进诊断响应：终端启动日志里已经有，接口没必要再给一份。
    base: DEMO_MODE ? '(演示模式，本地假平台)' : (BASE ? '(已配置真实平台)' : '(未配置)'),
    stateFile: path.basename(STATE_FILE),
    stateFileExists: fs.existsSync(STATE_FILE),
    signSecretSet: !!SIGN_SECRET,
    account: a ? {
      // 只留首字：诊断信息够用，但不把完整姓名/学校名交给任何能访问本机端口的进程。
      studentId: String(a.id).slice(0, 4) + '***',
      name: mask(a.acc.user && a.acc.user.name),
      schoolName: mask(a.acc.user && a.acc.user.schoolName),
      hasCreds: !!(a.acc.creds && a.acc.creds.t),
      deviceId: a.acc.creds ? (a.acc.creds.d ? '已设置' : '缺失') : '缺失',
      routes: (a.acc.routes || []).length,
      selectedRouteId: a.acc.selectedRouteId || null,
      runs: (a.acc.runs || []).length,
      pendingSchedules: (a.acc.schedules || []).filter((x) => x.status === 'pending').length,
      session: a.acc.session ? {
        sessionId: a.acc.session.sessionId,
        remainSec: Math.max(0, Math.round((a.acc.session.submitAt - Date.now()) / 1000)),
      } : null,
      lastFailure: a.acc.lastFailure || null,
    } : null,
  };
  if (!SIGN_SECRET) out.signHint = '演示模式使用固定测试密钥；真实模式缺 signSecret 会在启动时直接退出。';
  return out;
}

module.exports = {
  streamScan, buildDiagnose, SCAN_SCRIPT, MEMORY_SCAN_SUPPORTED,
  SCAN_TIMEOUT_MS, ELEVATE_TIMEOUT_MS, KILL_GRACE_MS,
  createProcessTerminator, kdHint, KD_HINTS, detectServiceMode,
};
