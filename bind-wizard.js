// 取码向导与诊断端点：把现有命令行工具与本地状态暴露给网页，不再让用户开终端。
// 不引入代理/证书：取码仍然走 tools/取绑定码.js（读微信进程内存），这里只负责拉起与转发。
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname);
const SCAN_SCRIPT = path.join(ROOT, 'tools', 'get-bind-code.js');
const AUTO_CONFIG = path.join(ROOT, 'tools', 'auto-config.js');
// 取码后端：Windows 走进程内存扫描（tools/extract-token.ps1），macOS 走 tools/mac-scan.js
// 的分层实现（先探落盘，没命中再提权 lldb）。Linux 仍不读内存，改走「解包配置 + 粘贴绑定码」。
const MEMORY_SCAN_SUPPORTED = process.platform === 'win32' || process.platform === 'darwin';
const SCAN_TIMEOUT_MS = 90000;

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

// 把取码器的进度转成 NDJSON 推给前端。
// stdout 是一次性的 pretty JSON（--json 的输出形状），所以只能等结束后整体解析；
// 进度来自脚本自己在 stderr 写的「第 N 次没取到…」——把它转成用户能看懂的话推上去。
// 为什么必须给进度：扫进程内存要几秒到几十秒，没有反馈用户会以为按钮没反应、反复点。
function streamScan(req, res) {
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
  });
  const send = (obj) => { try { res.write(res.write ? JSON.stringify(obj) + '\n' : ''); } catch { /* 客户端已断 */ } };
  const done = (obj) => { send(obj); try { res.end(); } catch { /* 已结束 */ } };

  if (!MEMORY_SCAN_SUPPORTED) {
    return nonWindowsScan(res, send, done);
  }
  if (!fs.existsSync(SCAN_SCRIPT)) {
    return done({ type: 'error', code: 'missing', message: '找不到取码脚本 tools/get-bind-code.js，安装包可能不完整。' });
  }

  send({ type: 'start', message: process.platform === 'darwin'
    ? '正在读取微信信息…需要时会弹一次管理员密码（lldb 扫描内存）'
    : '正在读取微信进程信息…' });
  const child = spawn(process.execPath, [SCAN_SCRIPT, '--json'], {
    cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', errText = '', finished = false;
  const finish = (payload) => {
    if (finished) return;
    finished = true;
    done(payload);
  };
  const timer = setTimeout(() => {
    try { child.kill(); } catch { /* 已退出 */ }
    finish({ type: 'error', code: 'timeout', message: '读取超时（90s）。确认微信已登录并保持运行后重试。' });
  }, SCAN_TIMEOUT_MS);

  child.stdout.on('data', (c) => { out += String(c); });
  child.stderr.on('data', (c) => {
    const piece = String(c);
    errText += piece;
    if (/第 \d+ 次没取到/.test(piece)) send({ type: 'progress', message: '没扫到，正在重试（让小程序停在首页更容易取到）…' });
  });
  child.on('error', (e) => {
    clearTimeout(timer);
    finish({ type: 'error', code: 'spawn', message: '取码器启动失败：' + e.message });
  });
  child.on('close', (code) => {
    clearTimeout(timer);
    if (finished) return;
    const m = /\{[\s\S]*\}/.exec(out);
    let parsed = null;
    try { parsed = m ? JSON.parse(m[0]) : null; } catch { /* 解析失败按未取到处理 */ }
    if (parsed && parsed.code && !parsed.error) {
      return finish({ type: 'done', bindCode: parsed.code, user: parsed.t ? { tokenLen: String(parsed.t).length } : null });
    }
    // 取码器自己报的错误码（macOS 分层后端用）。只认白名单，不透传任意串。
    const kdCode = (/KD_TOKEN_ERROR=([A-Z_]+)/.exec(errText) || [])[1] || null;
    const KD_HINTS = {
      NO_CLT: { code: 'no_clt', message: '没装 Xcode 命令行工具，macOS 上读内存要靠它自带的 lldb。先在终端运行 xcode-select --install。' },
      PERMISSION: { code: 'permission', message: '这台微信不允许被附加（macOS 沙盒保护）。请用下面的「从剪贴板粘贴」，或从 Windows 迁移整套状态。' },
      USER_CANCEL: { code: 'user_cancel', message: '管理员授权被取消了。再点一次会重新弹密码框，也可以直接用「从剪贴板粘贴」。' },
      NOT_FOUND: { code: 'not_found', message: '读到了微信内存，但里面没有凭据。把校园跑小程序退到首页再进一次，然后重试。' },
      NO_WECHAT: { code: 'no_wechat', message: '没找到微信进程。先登录电脑微信并进入校园跑小程序首页，再重试。' },
    };
    if (kdCode && KD_HINTS[kdCode]) {
      return finish({ type: 'error', code: KD_HINTS[kdCode].code, kdCode, message: KD_HINTS[kdCode].message });
    }
    // 退出码/报错 → 用户能看懂的原因。这三类覆盖了绝大多数求助场景。
    const hint = /管理员|Access is denied|拒绝访问|OpenProcess/i.test(errText) || code === 5
      ? '需要管理员权限：右键「启动.cmd」→ 以管理员身份运行，再点一次。'
      : process.platform === 'darwin'
        ? '没读到绑定码。macOS 上可以改用下面的「从剪贴板粘贴」，或从 Windows 迁移整套状态。'
        : '没读到绑定码。请确认：① 微信已登录；②「校园跑」小程序打开过首页；③ 小程序版本受支持。也可以用下面的「从剪贴板粘贴」。';
    // 不把子进程 stderr 原文回给浏览器：取码脚本的 stdout 是进程内存片段，
    // stderr 也可能带出来。只回白名单里的已知原因。
    const detail = /NO_WECHAT_PROCESS/.test(errText) ? '未找到微信进程'
      : /Access is denied|拒绝访问/.test(errText) ? '权限不足'
      : code === 2 ? '取码脚本未找到微信进程' : '取码脚本失败';
    finish({ type: 'error', code: 'scan_failed', exitCode: code, message: hint, detail });
  });
  req.on('close', () => { try { child.kill(); } catch { /* 已退出 */ } });
}

// 本地诊断：只读配置与 state，不触网。
// 探活（probe）另走三个 GET，同样是只读 —— 用来区分「token 过期」与「网络不通」。
// 保留首字 + 星号；空值原样返回 null。
function mask(v) { return v ? String(v).slice(0, 1) + '***' : null; }

function buildDiagnose(ctx) {
  const { loadState, activeAccount, DEMO_MODE, BASE, STATE_FILE, SIGN_SECRET } = ctx;
  const st = loadState();
  const a = activeAccount(st);
  const out = {
    ok: true,
    node: process.version,
    platform: process.platform,
    demo: DEMO_MODE,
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

module.exports = { streamScan, buildDiagnose, SCAN_SCRIPT, MEMORY_SCAN_SUPPORTED };
