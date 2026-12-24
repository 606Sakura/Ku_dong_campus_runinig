// macOS 取码后端：第 1 层零权限磁盘探测，第 2 层原生 helper（可选），第 3 层提权 lldb 内存扫描。
// 分层理由：小程序多半不把 token 落盘（Windows 微信 4.x 实测无命中），但探测零权限零成本，
// 命中就免掉一次密码框；没命中再走内存读。
//
// 与 Windows 的唯一差别是「怎么读内存」：那边 ReadProcessMemory 直接可用，
// 这边要先 task_for_pid，必须 root（或调用方带 debugger entitlement）—— 所以用 osascript 提权，
// 服务本身仍是普通用户。附加成功与否由微信的 hardened runtime 决定，被拒就如实交错误码。
//
// 后端（--backend auto|native|lldb，或 KD_MAC_SCAN_BACKEND；命令行优先）：
//   auto（默认）：磁盘 → native → lldb。native 不可用/失败则回退 lldb；
//                 用户取消授权或超时不回退（避免刚取消又弹第二次密码框）。
//   native：只用原生 helper（默认 native/macos/dist/kudong-mac-helper，先核 SHA-256）；
//           开发 PoC 可用 KD_MAC_NATIVE_BIN 指向现成二进制（可选 KD_MAC_NATIVE_SHA256 固定哈希）。
//   lldb：只用现有的 lldb 路线（与重构前行为一致）。
// 不自动改签二进制；helper 必须由 native/macos/build.sh 在 macOS 上签好 debugger entitlement。
//
// 用法：
//   node tools/mac-scan.js --dry                         只探落盘，不弹密码
//   node tools/mac-scan.js [--backend auto|native|lldb]  扫描 → 打印 {t,d,f,source}
//   node tools/mac-scan.js --elevated [--budget-ms N]    内部用：已被提权，只做 lldb 内存扫描
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { TextDecoder } = require('util');
const { RE_TOKEN_PREFIXED, RE_DEV_PREFIXED, RE_FP_PREFIXED } = require('../card-core.js');
const {
  SCAN_TIMEOUT_MS, ELEVATE_TIMEOUT_MS, KILL_GRACE_MS, SCAN_SAFETY_MARGIN_MS,
} = require('./scan-contract.js');

const NEEDLE = 'sunshine-run';
const WINDOW = 400;                       // needle 前后各留多少字节给正则
const LLDB_PY = path.join(__dirname, 'lldb_scan.py');
const PROCS = ['WeChatAppEx', 'Wechat', 'Weixin'];
const PID_SCAN_TIMEOUT_MS = 60000;        // 单个进程的上限；总预算在 elevatedScan 的 deadline 里
const ROOT = path.join(__dirname, '..');
const NATIVE_DIR = path.join(ROOT, 'native', 'macos');
const NATIVE_MANIFEST = path.join(NATIVE_DIR, 'checksums.json');
const NATIVE_DEFAULT_PATH = path.join(NATIVE_DIR, 'dist', 'kudong-mac-helper');
const BACKENDS = ['auto', 'native', 'lldb'];
const DEFAULT_BACKEND = 'auto';

// 错误码表。要求是「准确错误码 + 明确退路」，不是让用户反复点。
// 既有码（NO_WECHAT/PERMISSION/NO_CLT/NOT_FOUND/USER_CANCEL）的 exit 与语义保持不变。
const CODES = {
  NO_WECHAT: { exit: 2, error: '没找到微信进程。先登录 Mac 微信，再打开校园跑小程序首页。' },
  NO_CLT: { exit: 4, error: '找不到 lldb。先装命令行工具：xcode-select --install' },
  PERMISSION: { exit: 3, error: '这台微信不允许被附加（hardened runtime 拒绝 task_for_pid）。macOS 上这条路不可用，请用「从剪贴板粘贴」，或从 Windows 迁移整套状态。' },
  NOT_FOUND: { exit: 5, error: '附加成功，但内存里没扫到凭据。把校园跑小程序退到首页再进一次，然后重试。' },
  USER_CANCEL: { exit: 6, error: '管理员授权被取消。重试会再弹一次密码框，或直接用粘贴/迁移。' },
  NATIVE_MISSING: { exit: 7, error: '找不到可用的原生取码 helper（尚未构建/没有固定哈希/不可执行）。可改用 --backend lldb，或直接用粘贴/迁移。' },
  NATIVE_FAILED: { exit: 8, error: '原生取码 helper 校验失败、运行异常或输出不是有效的绑定码。可改用 --backend lldb，或直接用粘贴/迁移。' },
  TIMEOUT: { exit: 124, error: '取码超时（等待管理员授权或内存扫描用时过长）。请重试，或直接用粘贴/迁移。' },
  BAD_BACKEND: { exit: 64, error: '未知取码后端。只支持 auto、native、lldb。' },
};
function fail(code, message) {
  const c = CODES[code];
  return Object.assign(new Error(message || (c ? c.error : code)), {
    kdCode: code,
    kdExit: c ? c.exit : 1,
  });
}
const plainError = (message) => Object.assign(new Error(message), { kdExit: 1 });
const hrtimeMs = () => Number(process.hrtime.bigint()) / 1e6;

// ---------- 第 1 层：磁盘 ----------
// 与 tools/auto-config.js 的 darwin 布局同源（那里找 __APP__.wxapkg，这里找运行时存储）。
// Applet / applet 两套都列：大小写敏感的卷上只写一套会漏。
function storageBases(home) {
  const c = path.posix.join(home || '/Users', 'Library/Containers/com.tencent.xinWeChat/Data');
  return [
    path.posix.join(c, 'Documents/app_data/radium/users'),
    path.posix.join(c, 'Documents/app_data/radium/Applet'),
    path.posix.join(c, 'Documents/app_data/radium/applet'),
    path.posix.join(c, '.wxapplet'),
  ];
}

// 只用带前缀的三条正则：裸 UUID 兜底在磁盘文件里会误抓无关 UUID，内存里才有理由用。
function grabPrefixed(s) {
  const m = (re) => (String(s).match(re) || [])[1] || null;
  return { t: m(RE_TOKEN_PREFIXED), d: m(RE_DEV_PREFIXED), f: m(RE_FP_PREFIXED) };
}

// 逐文件扫 needle；命中才留窗口。绝不打印原文，也不落盘。
function probeDisk(bases, opts) {
  const o = opts || {};
  const budget = (o.budgetMB || 512) * 1024 * 1024;
  const maxFile = (o.maxFileMB || 8) * 1024 * 1024;
  let spent = 0;
  let acc = '';

  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const e of entries) {
      if (spent >= budget) return true;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (walk(full)) return true; continue; }
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile() || st.size > maxFile) continue;
      let buf;
      try { buf = fs.readFileSync(full); } catch { continue; }
      spent += buf.length;
      const text = buf.toString('latin1');   // 逐字节 1:1，needle 与字段都是 ASCII
      let i = text.indexOf(NEEDLE);
      while (i >= 0) {
        acc += text.slice(Math.max(0, i - WINDOW), i + WINDOW) + '\n';
        const r = grabPrefixed(acc);
        if (r.t && r.d) return true;
        i = text.indexOf(NEEDLE, i + 1);
      }
    }
    return false;
  };
  for (const b of bases) { if (walk(b)) break; }
  return grabPrefixed(acc);
}

// ---------- 后端选择 ----------
function normalizeBackend(raw) {
  if (raw === undefined || raw === null) return DEFAULT_BACKEND;
  const s = String(raw).trim().toLowerCase();
  if (!s) return DEFAULT_BACKEND;
  if (!BACKENDS.includes(s)) {
    const shown = s.length > 24 ? s.slice(0, 24) + '…' : s;
    throw fail('BAD_BACKEND', '未知取码后端：' + shown + '（只支持 auto、native、lldb）。');
  }
  return s;
}

function backendFromArgv(argv) {
  const a = Array.isArray(argv) ? argv : [];
  let found;
  for (let i = 0; i < a.length; i++) {
    const arg = String(a[i]);
    if (arg === '--backend') {
      if (i + 1 >= a.length) throw fail('BAD_BACKEND', '--backend 需要一个值：auto、native 或 lldb。');
      found = a[++i];
    } else if (arg.startsWith('--backend=')) {
      found = arg.slice('--backend='.length);
    }
  }
  if (found !== undefined && !String(found).trim()) {
    throw fail('BAD_BACKEND', '--backend 需要一个值：auto、native 或 lldb。');
  }
  return found;
}

// 优先级：显式 opts.backend > argv（--backend）> env.KD_MAC_SCAN_BACKEND > auto。
function resolveBackend(opts) {
  const o = opts || {};
  if (o.backend !== undefined && o.backend !== null) return normalizeBackend(o.backend);
  const fromArgv = backendFromArgv(o.argv);
  if (fromArgv !== undefined) return normalizeBackend(fromArgv);
  const env = o.env || {};
  return normalizeBackend(env.KD_MAC_SCAN_BACKEND);
}

// ---------- 进程管理（POSIX 进程组，TERM → KILL_GRACE → KILL） ----------
// 当前正在跑的子进程（供 SIGTERM/SIGINT/SIGHUP 与 exit 时清理）。只记录自己 spawn 的。
const activeChildren = new Map();

// 安全 kill：owner 必须是 >1 的整数且不是自己；POSIX 下优先杀 -pid 进程组（我们 spawn 时
// detached:true，子进程即组长）；失败（例如组已消失）再退到直接杀 pid。任何错误都吞掉，
// 绝不把信号发给 -1/0/别的 pid。signal 只接受 SIGTERM/SIGKILL。
function safeKill(pid, signal, opts) {
  const o = opts || {};
  const n = Number(pid);
  const sig = signal || 'SIGTERM';
  if (!Number.isInteger(n) || n <= 1 || n === process.pid) return false;
  if (sig !== 'SIGTERM' && sig !== 'SIGKILL') return false;
  const platform = o.platform || process.platform;
  const kill = o.kill || ((p, s) => process.kill(p, s));
  const group = o.group !== undefined ? !!o.group : platform !== 'win32';
  let ok = false;
  if (group && platform !== 'win32') {
    try { kill(-n, sig); ok = true; } catch (e) { ok = false; }
  }
  if (!ok) {
    try { kill(n, sig); ok = true; } catch (e) { ok = false; }
  }
  return ok;
}

// 跑一个外部命令：异步 spawn、收集 stdout/stderr；超时先 SIGTERM 进程组，等待 killGraceMs 后
// 仍未退出则 SIGKILL；正常退出或已退出后绝不再 kill。返回 {stdout, stderr, status, signal,
// timedOut, error}。spawn 失败不 reject，而是用 error 字段返回（与 spawnSync 的形状对齐）。
function runManaged(command, args, opts) {
  const o = opts || {};
  const platform = o.platform || process.platform;
  const spawnImpl = o.spawnImpl || spawn;
  const timeoutMs = Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : 0;
  const graceMs = Number.isFinite(o.killGraceMs) && o.killGraceMs >= 0 ? o.killGraceMs : KILL_GRACE_MS;
  const drainMs = Number.isFinite(o.drainMs) && o.drainMs >= 0 ? o.drainMs : 250;
  const killWaitMs = Number.isFinite(o.killWaitMs) && o.killWaitMs >= 0 ? o.killWaitMs : 300;
  const detached = o.detached !== undefined ? !!o.detached : platform !== 'win32';
  const groupKill = detached && platform !== 'win32';
  const rawKill = o.killImpl || ((pid, signal) => process.kill(pid, signal));

  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached,
        env: o.env !== undefined ? o.env : process.env,
        cwd: o.cwd,
      });
    } catch (e) {
      resolve({ stdout: '', stderr: '', status: null, signal: null, timedOut: false, error: e });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let exited = false;
    let timedOut = false;
    let exitCode = null;
    let exitSignal = null;
    let spawnError = null;
    let timeoutTimer = null;
    let graceTimer = null;
    let drainTimer = null;
    let killWaitTimer = null;
    const entry = child && Number.isInteger(child.pid) && child.pid > 0
      ? { pid: child.pid, group: groupKill, platform, child } : null;

    const clearTimers = () => {
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
      if (killWaitTimer) { clearTimeout(killWaitTimer); killWaitTimer = null; }
    };
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (entry && activeChildren.get(entry.pid) === entry) activeChildren.delete(entry.pid);
      resolve({
        stdout, stderr,
        status: exitCode,
        signal: exitSignal,
        timedOut,
        error: spawnError || undefined,
      });
    };
    const scheduleDrain = () => {
      if (drainTimer || settled) return;
      drainTimer = setTimeout(settle, drainMs);
    };
    const sendSignal = (sig) => {
      if (!entry || exited) return false;
      return safeKill(entry.pid, sig, { group: groupKill, platform, kill: rawKill });
    };
    if (entry) activeChildren.set(entry.pid, entry);

    if (child.stdout && child.stdout.on) {
      child.stdout.on('data', (c) => { stdout += String(c); });
      child.stdout.on('error', () => {});
    }
    if (child.stderr && child.stderr.on) {
      child.stderr.on('data', (c) => { stderr += String(c); });
      child.stderr.on('error', () => {});
    }
    child.on('error', (e) => {
      if (settled) return;
      spawnError = e;
      exited = true;
      settle();
    });
    child.on('exit', (code, signal) => {
      exited = true;
      exitCode = code === undefined ? null : code;
      exitSignal = signal || null;
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
      // 已经自然退出：不再发信号；等 close 收完管道，最多等 drainMs。
      if (!settled) scheduleDrain();
    });
    child.on('close', (code, signal) => {
      exited = true;
      if (exitCode === null && code !== undefined && code !== null) exitCode = code;
      if (exitSignal === null && signal) exitSignal = signal;
      settle();
    });

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timeoutTimer = null;
        if (settled) return;
        if (exited) { scheduleDrain(); return; }
        timedOut = true;
        sendSignal('SIGTERM');
        graceTimer = setTimeout(() => {
          graceTimer = null;
          if (settled) return;
          if (!exited) {
            sendSignal('SIGKILL');
            killWaitTimer = setTimeout(() => {
              killWaitTimer = null;
              if (settled) return;
              exited = true;
              settle();
            }, killWaitMs);
          }
        }, graceMs);
      }, timeoutMs);
    }
  });
}

// 给当前所有在跑的子进程发同一个信号（先 TERM，再 KILL），返回处理了几个。
function cleanupActiveChildren(signal) {
  const sig = signal || 'SIGTERM';
  const entries = Array.from(activeChildren.values());
  for (const e of entries) safeKill(e.pid, sig, { group: e.group, platform: e.platform });
  return entries.length;
}

let signalHandlersInstalled = false;
// 父侧用 kill(-get-bind-code.pid) 杀整组时，本进程（get-bind-code/mac-scan 同进程）收到 SIGTERM。
// 我们自己的 osascript/lldb 是独立进程组，所以这里必须转发：TERM 全部子组，等待 KILL_GRACE_MS
// 后再 KILL，然后才退出。exit 钩子兜底 SIGKILL 还活着的子组。只注册一次。
function installSignalCleanup() {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  const nums = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
  const onSignal = (sig) => {
    const num = nums[sig] || 15;
    if (activeChildren.size === 0) { process.exit(128 + num); return; }
    cleanupActiveChildren('SIGTERM');
    const started = Date.now();
    let done = false;
    const tick = () => {
      if (done) return;
      if (activeChildren.size === 0) { done = true; process.exit(128 + num); return; }
      if (Date.now() - started >= KILL_GRACE_MS) {
        done = true;
        cleanupActiveChildren('SIGKILL');
        process.exit(128 + num);
        return;
      }
      const t = setTimeout(tick, 25);
      if (t.unref) t.unref();
    };
    const t = setTimeout(tick, 25);
    if (t.unref) t.unref();
  };
  for (const sig of Object.keys(nums)) {
    try { process.on(sig, () => onSignal(sig)); } catch { /* 平台可能不支持某个信号 */ }
  }
  process.on('exit', () => {
    if (activeChildren.size) cleanupActiveChildren('SIGKILL');
  });
}

// ---------- 第 2 层：原生 helper ----------
// 路径与哈希策略：
//  1. 正式路径：native/macos/checksums.json 的 default 资产（universal），path 相对 manifest 所在
//     目录；sha256 必须已固定，运行时对文件字节算 SHA-256 比对，不符绝不执行。
//  2. 开发 PoC：KD_MAC_NATIVE_BIN 指向二进制（绕开 manifest，不需要已固定哈希）；若同时设置
//     KD_MAC_NATIVE_SHA256（64 位 hex）也强制比对。
//  3. helper 必须带 -q：stdout 只输出标准 Base64 的 {"t":"…","d":"…","f":"…"}，Node 严格解码。
const RE_NATIVE_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RE_NATIVE_DEV = /^dev_[0-9A-Za-z]{6,40}$/;
const RE_NATIVE_FP = /^[0-9a-f]{4,64}$/i;
const NATIVE_MAX_STDOUT = 4096;

function sha256File(filePath, fsImpl) {
  const f = fsImpl || fs;
  return crypto.createHash('sha256').update(f.readFileSync(filePath)).digest('hex');
}

function assertNativeFile(filePath, fsImpl, platform, label) {
  let st;
  try { st = fsImpl.statSync(filePath); }
  catch (e) { throw fail('NATIVE_MISSING', label + ' 不存在：' + filePath); }
  if (!st.isFile()) throw fail('NATIVE_MISSING', label + ' 不是普通文件：' + filePath);
  if (platform !== 'win32') {
    const constants = fsImpl.constants || fs.constants;
    try { fsImpl.accessSync(filePath, constants.X_OK); }
    catch (e) { throw fail('NATIVE_MISSING', label + ' 没有可执行权限：' + filePath); }
  }
}

// 固定哈希校验（纯函数，便于 Windows 上用临时文件 fixture 自检）。
function verifyNativeFile(filePath, expectedSha256, opts) {
  const o = opts || {};
  const fsImpl = o.fs || fs;
  const platform = o.platform || process.platform;
  const label = o.label || '原生取码 helper';
  const expected = String(expectedSha256 == null ? '' : expectedSha256).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    throw fail('NATIVE_MISSING', label + ' 尚未固定 SHA-256（在 macOS 上构建签名后，把哈希回填 native/macos/checksums.json）。');
  }
  assertNativeFile(filePath, fsImpl, platform, label);
  let actual;
  try { actual = sha256File(filePath, fsImpl); }
  catch (e) { throw fail('NATIVE_MISSING', '读不了 ' + label + '：' + filePath); }
  if (actual.toLowerCase() !== expected) {
    throw fail('NATIVE_FAILED', label + ' 的 SHA-256 与固定值不符，已拒绝执行（实际 ' + actual + '）。请核对发布资产或重新构建。');
  }
  return { path: filePath, sha256: actual };
}

// 找到并校验要执行的原生 helper。返回 {path, sha256, dev, asset?}；失败抛 kdCode。
function resolveNativeBinary(opts) {
  const o = opts || {};
  const env = o.env || process.env;
  const platform = o.platform || process.platform;
  const fsImpl = o.fs || fs;
  const root = o.root || ROOT;
  const devBin = env.KD_MAC_NATIVE_BIN;
  if (devBin && String(devBin).trim()) {
    const bin = path.resolve(String(devBin).trim());
    assertNativeFile(bin, fsImpl, platform, 'KD_MAC_NATIVE_BIN 指向的 helper');
    let actual = null;
    const pinnedRaw = env.KD_MAC_NATIVE_SHA256;
    if (pinnedRaw !== undefined && String(pinnedRaw).trim() !== '') {
      const pinned = String(pinnedRaw).trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(pinned)) {
        throw fail('NATIVE_FAILED', 'KD_MAC_NATIVE_SHA256 必须是 64 位十六进制 SHA-256。');
      }
      actual = sha256File(bin, fsImpl).toLowerCase();
      if (actual !== pinned) {
        throw fail('NATIVE_FAILED', 'KD_MAC_NATIVE_BIN 的 SHA-256 与 KD_MAC_NATIVE_SHA256 不符，已拒绝执行。');
      }
    }
    return { path: bin, sha256: actual, dev: true };
  }
  const manifestPath = o.manifestPath || path.join(root, 'native', 'macos', 'checksums.json');
  const manifestDir = path.dirname(manifestPath);
  let manifest;
  try { manifest = JSON.parse(fsImpl.readFileSync(manifestPath, 'utf8')); }
  catch (e) { throw fail('NATIVE_MISSING', '读不了发布校验清单 ' + manifestPath + '（原生 helper 尚未构建发布）。'); }
  if (!manifest || typeof manifest !== 'object' || !manifest.assets || typeof manifest.assets !== 'object') {
    throw fail('NATIVE_MISSING', '发布校验清单格式不对：缺少 assets。');
  }
  const key = typeof manifest.default === 'string' && manifest.default ? manifest.default : 'universal';
  const asset = manifest.assets[key];
  if (!asset || typeof asset.path !== 'string' || !asset.path) {
    throw fail('NATIVE_MISSING', '发布校验清单缺少默认资产：' + key + '。');
  }
  const bin = path.resolve(manifestDir, asset.path);
  const verified = verifyNativeFile(bin, asset.sha256, { fs: fsImpl, platform, label: '发布原生 helper（' + key + '）' });
  return { path: verified.path, sha256: verified.sha256, dev: false, asset: key };
}

// 严格解码 helper -q 的 stdout。只允许首尾空白（换行）→ 单个标准 Base64 → UTF-8 严格解码 →
// JSON 对象 → t/d/f 字段形状白名单。任何进度文字、日志、非规范填充、非 Base64 字符都拒绝。
function decodeNativeCode(stdout) {
  const bad = (why) => fail('NATIVE_FAILED', '原生取码 helper 的 stdout 不是有效的绑定码（' + why + '）。');
  const raw = String(stdout == null ? '' : stdout);
  const s = raw.trim();
  if (!s) throw bad('为空');
  if (s.length > NATIVE_MAX_STDOUT) throw bad('过长');
  if (/\s/.test(s)) throw bad('含多余空白、换行或进度输出');
  if (s.length % 4 !== 0) throw bad('Base64 长度不是 4 的倍数');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) throw bad('含非 Base64 字符');
  const buf = Buffer.from(s, 'base64');
  if (!buf.length || buf.toString('base64') !== s) throw bad('Base64 非规范编码');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch (e) { throw bad('不是合法 UTF-8'); }
  let obj;
  try { obj = JSON.parse(text); }
  catch (e) { throw bad('解码后不是 JSON'); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw bad('JSON 不是对象');
  if (typeof obj.t !== 'string' || !RE_NATIVE_TOKEN.test(obj.t)) throw bad('t 字段缺失或格式不符');
  if (typeof obj.d !== 'string' || !RE_NATIVE_DEV.test(obj.d)) throw bad('d 字段缺失或格式不符');
  if (typeof obj.f !== 'string' || (obj.f !== '' && !RE_NATIVE_FP.test(obj.f))) throw bad('f 字段格式不符');
  return { t: obj.t, d: obj.d, f: obj.f };
}

const shQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const asQuote = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

// 提权 lldb：node mac-scan.js --elevated [额外参数…]。写成纯函数是为了能在 Windows 上自检。
function elevatedArgv(execPath, scriptPath, extraArgs) {
  let cmd = shQuote(execPath) + ' ' + shQuote(scriptPath) + ' --elevated';
  if (Array.isArray(extraArgs)) for (const a of extraArgs) cmd += ' ' + shQuote(a);
  return ['osascript', '-e', 'do shell script "' + asQuote(cmd) + '" with administrator privileges'];
}

// 提权原生 helper：sh 包装一层，失败时把 helper 自己的退出码以 KD_HELPER_RC=N 打到 stderr
// （osascript 非零退出时会把命令 stderr 带进自己的报错）。我们的 helper 另外会直接打
// KD_TOKEN_ERROR=…；现成 PoC 二进制（只认 -q）靠这里的 RC 兜底映射。
function nativeShellCommand(binPath, opts) {
  const o = opts || {};
  let cmd = shQuote(binPath) + ' -q';
  const t = Number(o.timeoutMs);
  if (Number.isFinite(t) && t > 0) cmd += ' --timeout-ms ' + String(Math.max(1000, Math.floor(t)));
  cmd += "; __kd_rc=$?; if [ $__kd_rc -ne 0 ]; then printf 'KD_HELPER_RC=%s\\n' \"$__kd_rc\" >&2; fi; exit $__kd_rc";
  return cmd;
}

function nativeElevatedArgv(binPath, opts) {
  return ['osascript', '-e', 'do shell script "' + asQuote(nativeShellCommand(binPath, opts)) + '" with administrator privileges'];
}

// 把 helper 调用的结果翻译成本项目的错误码/命中。保留取消/权限/找不到微信/未找到的语义。
function interpretNativeResult(r) {
  const res = r || {};
  const stderr = String(res.stderr || '');
  if (res.timedOut) throw fail('TIMEOUT', '等待管理员授权或原生 helper 扫描超时。请重试，或直接用粘贴/迁移。');
  if (res.error) throw fail('NATIVE_FAILED', '无法启动 osascript / 原生 helper：' + (res.error.message || res.error));
  if (res.status === 0) {
    const hit = decodeNativeCode(res.stdout);
    return { t: hit.t, d: hit.d, f: hit.f, source: 'native' };
  }
  if (res.status === -128 || /User canceled|用户已取消|已取消|\(-128\)/i.test(stderr)) throw fail('USER_CANCEL');
  const marker = /KD_TOKEN_ERROR=([A-Z_]+)/.exec(stderr);
  if (marker && CODES[marker[1]]) throw fail(marker[1]);
  if (attachDenied(stderr)) throw fail('PERMISSION');
  const rc = /KD_HELPER_RC=(\d+)/.exec(stderr);
  if (rc) {
    const n = Number(rc[1]);
    // 无显式 marker 时按现成 PoC 的退出码约定映射：2 没找到微信；3/4 没扫到凭据。
    if (n === 2) throw fail('NO_WECHAT');
    if (n === 3 || n === 4 || n === 5) throw fail('NOT_FOUND');
  }
  throw fail('NATIVE_FAILED');
}

async function attemptNative(o, ctx) {
  const env = o.env || process.env;
  const native = resolveNativeBinary({
    env,
    platform: o.platform || process.platform,
    root: o.root,
    manifestPath: o.manifestPath,
    fs: o.fs,
  });
  const now = o.now || hrtimeMs;
  const remaining = ctx.deadline - now();
  if (remaining <= 0) throw fail('TIMEOUT', '等待管理员授权超时（原生 helper 尚未启动）。');
  const timeoutMs = Math.max(1, Math.min(ELEVATE_TIMEOUT_MS, remaining));
  // helper 自限时比父侧等待少 1s，让它有机会打印 KD_TOKEN_ERROR=TIMEOUT 正常退出。
  const argv = nativeElevatedArgv(native.path, { timeoutMs: timeoutMs - 1000 });
  const runner = o.runCommand || runManaged;
  const r = await runner(argv[0], argv.slice(1), { timeoutMs, killGraceMs: o.killGraceMs });
  return interpretNativeResult(r);
}

// ---------- 第 3 层：lldb ----------
// 附加被拒的判据。真机上这些串都出现过（见 Issue #1 的记录），按 stderr 归类。
const DENY_RE = /not permitted|attach failed|failed to attach|task_for_pid|permission denied|denied attaching|could not attach/i;
const attachDenied = (text) => DENY_RE.test(String(text == null ? '' : text));

function lldbPath() {
  const fixed = '/usr/bin/lldb';
  if (fs.existsSync(fixed)) return fixed;
  const r = spawnSync('xcrun', ['-f', 'lldb'], { encoding: 'utf8', timeout: 5000 });
  const out = String(r.stdout || '').trim();
  return out && fs.existsSync(out) ? out : null;
}

// 找候选进程，按 RSS 升序 —— 小程序宿主通常是新起的、更紧凑，先扫它命中更快。
function findProcs() {
  const out = [];
  for (const name of PROCS) {
    const r = spawnSync('pgrep', ['-x', name], { encoding: 'utf8', timeout: 5000 });
    for (const s of String(r.stdout || '').split(/\s+/)) {
      const pid = Number(s);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const ps = spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
      const rss = Number(String(ps.stdout || '').trim()) || 0;
      out.push({ pid, name, rss });
    }
  }
  const seen = new Set();
  return out.filter((p) => (seen.has(p.pid) ? false : (seen.add(p.pid), true)))
    .sort((a, b) => a.rss - b.rss);
}

// 扫一个进程。lldb 附加后进程是暂停的，脚本里最后一定 Detach，微信随即恢复。
// 异步 spawn 并托管进程组：超时时 TERM→KILL 掉 lldb 及其后代，返回 timedOut。
async function scanPid(lldb, pid, opts) {
  const o = opts || {};
  const timeoutMs = Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : PID_SCAN_TIMEOUT_MS;
  const runner = o.runCommand || runManaged;
  const r = await runner(lldb, ['--batch', '-p', String(pid),
    '-o', 'command script import "' + LLDB_PY + '"', '-o', 'kdscan'],
  {
    timeoutMs,
    killGraceMs: o.killGraceMs,
    env: Object.assign({}, process.env, o.env || {}, { PYTHONDONTWRITEBYTECODE: '1' }),
  });
  const out = String(r.stdout || '');
  const lines = out.split('\n').filter((l) => l.startsWith('[kd]')).map((l) => l.slice(4));
  return {
    text: lines.join('\n'),
    stderr: String(r.stderr || ''),
    status: r.status,
    timedOut: !!r.timedOut,
    error: r.error,
  };
}

// --elevated 分支：已经在 root 下，只做内存扫描。自限时（默认 ELEVATE_TIMEOUT_MS 减余量），
// 防止父侧 osascript 被强杀后 root node/lldb 还在扫。
async function elevatedScan(opts) {
  const o = opts || {};
  installSignalCleanup();
  const now = o.now || hrtimeMs;
  const budget = Number.isFinite(o.budgetMs) && o.budgetMs > 0
    ? Math.min(o.budgetMs, ELEVATE_TIMEOUT_MS)
    : ELEVATE_TIMEOUT_MS - SCAN_SAFETY_MARGIN_MS;
  const deadline = now() + budget;
  const lldb = (o.lldbPathFn || lldbPath)();
  if (!lldb) throw fail('NO_CLT');
  const procs = (o.findProcsFn || findProcs)();
  if (!procs.length) throw fail('NO_WECHAT');
  let denied = false;
  let text = '';
  let anyTimeout = false;
  for (const p of procs) {
    const remaining = deadline - now();
    if (remaining <= 1) { anyTimeout = true; break; }
    const r = await scanPid(lldb, p.pid, Object.assign({}, o, {
      timeoutMs: Math.max(1, Math.min(PID_SCAN_TIMEOUT_MS, remaining)),
    }));
    if (r.timedOut) { anyTimeout = true; break; }
    if (attachDenied(r.stderr)) { denied = true; continue; }
    text += r.text + '\n';
    const hit = grabPrefixed(text);
    if (hit.t && hit.d) return hit;
  }
  const hit = grabPrefixed(text);
  if (hit.t && hit.d) return hit;
  if (denied && !hit.t) throw fail('PERMISSION');
  if (anyTimeout) throw fail('TIMEOUT', 'lldb 扫描超时（等待管理员授权或扫描用时过长）。请重试，或直接用粘贴/迁移。');
  throw fail('NOT_FOUND');
}

// 提权 node 的 stdout 是 JSON {t,d,f}（字段值不含 needle 前缀），也兼容直接吐带前缀窗口的
// 旧格式/测试输入。旧实现只 grabPrefixed，会把成功的 lldb 结果误判为 NOT_FOUND；这里两种都认。
function parseElevatedHit(stdout) {
  const raw = String(stdout == null ? '' : stdout).trim();
  const tryJson = (s) => {
    if (!s || s[0] !== '{') return null;
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)
        && typeof obj.t === 'string' && RE_NATIVE_TOKEN.test(obj.t)
        && typeof obj.d === 'string' && RE_NATIVE_DEV.test(obj.d)
        && (obj.f === undefined || obj.f === null || obj.f === ''
          || (typeof obj.f === 'string' && RE_NATIVE_FP.test(obj.f)))) {
        return { t: obj.t, d: obj.d, f: typeof obj.f === 'string' ? obj.f : '' };
      }
    } catch { /* 不是 JSON：继续尝试或退回前缀窗口格式 */ }
    return null;
  };
  const direct = tryJson(raw);
  if (direct) return direct;
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith('{') && line.endsWith('}')) {
      const parsed = tryJson(line);
      if (parsed) return parsed;
    }
  }
  const hit = grabPrefixed(raw);
  return hit.t && hit.d ? { t: hit.t, d: hit.d, f: hit.f || '' } : null;
}

// 把提权 lldb node 的结果翻译成命中/错误码（保留原有分类）。
function interpretLldbResult(r) {
  const res = r || {};
  const stderr = String(res.stderr || '');
  if (res.timedOut) throw fail('TIMEOUT', '等待管理员授权或 lldb 扫描超时。请重试，或直接用粘贴/迁移。');
  if (res.error) throw plainError('无法启动 osascript：' + (res.error.message || res.error));
  if (res.status !== 0) {
    // osascript 把授权取消报成 -128 / "User canceled"
    if (res.status === -128 || /User canceled|用户已取消|已取消|\(-128\)/i.test(stderr)) throw fail('USER_CANCEL');
    const m = /KD_TOKEN_ERROR=([A-Z_]+)/.exec(stderr);
    if (m && CODES[m[1]]) throw fail(m[1]);
    if (attachDenied(stderr)) throw fail('PERMISSION');
    throw fail('NOT_FOUND');
  }
  const hit = parseElevatedHit(res.stdout);
  if (!hit && attachDenied(stderr)) throw fail('PERMISSION');
  if (!hit) throw fail('NOT_FOUND');
  return { t: hit.t, d: hit.d, f: hit.f || '', source: 'lldb' };
}

async function attemptLldb(o, ctx) {
  const lldb = (o.lldbPathFn || lldbPath)();
  if (!lldb) throw fail('NO_CLT');
  const procs = (o.findProcsFn || findProcs)();
  if (!procs.length) throw fail('NO_WECHAT');
  const now = o.now || hrtimeMs;
  const remaining = ctx.deadline - now();
  if (remaining <= 0) throw fail('TIMEOUT', '等待管理员授权超时（lldb 尚未启动）。');
  const timeoutMs = Math.max(1, Math.min(ELEVATE_TIMEOUT_MS, remaining));
  // 给提权后的 node 留 1s 自限时余量，让它在拿不到输出前自己收尾并打错误码。
  const budgetMs = Math.max(500, timeoutMs - 1000);
  const argv = elevatedArgv(process.execPath, __filename, ['--budget-ms', String(budgetMs)]);
  const runner = o.runCommand || runManaged;
  const r = await runner(argv[0], argv.slice(1), { timeoutMs, killGraceMs: o.killGraceMs });
  return interpretLldbResult(r);
}

// 完整链路。返回 Promise<{t,d,f,source}>（source: disk|native|lldb）。
// opts.backend / opts.argv / opts.env 控制后端；opts.runCommand、opts.lldbPathFn、opts.findProcsFn、
// opts.now 等只供测试注入。
async function readCredsMac(opts) {
  const o = opts || {};
  const env = o.env || process.env;
  const bases = o.bases || storageBases(o.home || os.homedir());
  const disk = probeDisk(bases, o);
  if (disk.t && disk.d) return { t: disk.t, d: disk.d, f: disk.f, source: 'disk' };
  if (o.diskOnly) {
    throw Object.assign(
      new Error('磁盘落盘数据中未找到凭据（--dry 模式仅探落盘，未附加微信进程）。'),
      { kdCode: 'NOT_FOUND', kdExit: CODES.NOT_FOUND.exit },
    );
  }
  const backend = resolveBackend({ backend: o.backend, argv: o.argv, env });
  installSignalCleanup();
  const now = o.now || hrtimeMs;
  // 子侧在父侧 SCAN_TIMEOUT_MS 之前留 5s 收尾，保证不会等父侧来杀才报错。
  const ctx = { deadline: now() + SCAN_TIMEOUT_MS - SCAN_SAFETY_MARGIN_MS };
  if (backend === 'lldb') return attemptLldb(o, ctx);
  if (backend === 'native') return attemptNative(o, ctx);

  // auto：磁盘 → native → lldb。native 不可用/失败才回退；用户取消或超时不回退（避免二次弹窗）。
  let nativeErr = null;
  try {
    return await attemptNative(o, ctx);
  } catch (e) {
    nativeErr = e || new Error('native backend failed');
    const code = nativeErr.kdCode;
    if (code === 'USER_CANCEL' || code === 'TIMEOUT') throw nativeErr;
  }
  if (ctx.deadline - now() < 2000) throw nativeErr;
  try {
    return await attemptLldb(o, ctx);
  } catch (e) {
    // lldb 没装（NO_CLT）时，若 native 给过真实诊断（不是单纯没构建），保留 native 的码更有用。
    const onlyMissing = nativeErr && nativeErr.kdCode === 'NATIVE_MISSING';
    if (nativeErr && e && e.kdCode === 'NO_CLT' && !onlyMissing) throw nativeErr;
    throw e;
  }
}

const scanSupported = (platform) => platform === 'darwin' || platform === 'win32';

module.exports = {
  // 契约（与 tools/scan-contract.js 同源）
  SCAN_TIMEOUT_MS, ELEVATE_TIMEOUT_MS, KILL_GRACE_MS, SCAN_SAFETY_MARGIN_MS,
  // 磁盘 / 提取
  storageBases, probeDisk, grabPrefixed, attachDenied,
  // 后端与原生 helper
  BACKENDS, DEFAULT_BACKEND, CODES, NATIVE_MANIFEST, NATIVE_DEFAULT_PATH,
  resolveBackend, normalizeBackend, backendFromArgv,
  sha256File, verifyNativeFile, resolveNativeBinary, decodeNativeCode,
  shQuote, asQuote, elevatedArgv, nativeShellCommand, nativeElevatedArgv,
  parseElevatedHit, interpretNativeResult, interpretLldbResult, attemptNative, attemptLldb,
  // 进程管理
  runManaged, safeKill, cleanupActiveChildren, installSignalCleanup, activeChildren,
  // 扫描
  readCredsMac, elevatedScan, scanPid, scanSupported, lldbPath, findProcs, NEEDLE, LLDB_PY, PID_SCAN_TIMEOUT_MS,
};

// ---------- CLI ----------
function argValue(argv, name) {
  for (let i = argv.length - 1; i >= 0; i--) {
    const a = String(argv[i]);
    if (a === name) return i + 1 < argv.length ? argv[i + 1] : null;
    if (a.startsWith(name + '=')) return a.slice(name.length + 1);
  }
  return undefined;
}

function exitWith(e) {
  const err = e || new Error('未知错误');
  process.stderr.write(String(err.message || err) + '\n');
  if (err.kdCode) process.stderr.write('KD_TOKEN_ERROR=' + err.kdCode + '\n');
  process.exit(err.kdExit || 1);
}

async function main(argv, env) {
  const a = argv || process.argv.slice(2);
  const e = env || process.env;
  if (a.includes('--elevated')) {
    const rawBudget = argValue(a, '--budget-ms');
    let budgetMs;
    if (rawBudget !== undefined) {
      budgetMs = Number(rawBudget);
      if (!Number.isFinite(budgetMs) || budgetMs <= 0) throw plainError('--budget-ms 必须是正数。');
    }
    const hit = await elevatedScan({ budgetMs });
    process.stdout.write(JSON.stringify(hit) + '\n');
    return;
  }
  const r = await readCredsMac({ diskOnly: a.includes('--dry'), argv: a, env: e });
  process.stdout.write(JSON.stringify({ t: r.t, d: r.d, f: r.f, source: r.source }) + '\n');
}

if (require.main === module) {
  main().catch(exitWith);
}
