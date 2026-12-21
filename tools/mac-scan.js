// macOS 取码后端：第 1 层零权限磁盘探测，第 2 层提权 lldb 内存扫描。
// 分层理由：小程序多半不把 token 落盘（Windows 微信 4.x 实测无命中），但探测零权限零成本，
// 命中就免掉一次密码框；没命中再弹一次密码走 lldb。
//
// 与 Windows 的唯一差别是「怎么读内存」：那边 ReadProcessMemory 直接可用，
// 这边要先 task_for_pid，必须 root —— 所以用 osascript 提权，服务本身仍是普通用户。
// 附加成功与否由微信的 hardened runtime 决定，被拒就如实交错误码，不重试、不绕过。
//
// 用法：
//   node tools/mac-scan.js --dry        只探落盘，不弹密码
//   node tools/mac-scan.js              磁盘 → lldb → 打印 {t,d,f}
//   node tools/mac-scan.js --elevated   内部用：已被提权，只做内存扫描
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { RE_TOKEN_PREFIXED, RE_DEV_PREFIXED, RE_FP_PREFIXED } = require('../card-core.js');

const NEEDLE = 'sunshine-run';
const WINDOW = 400;                       // needle 前后各留多少字节给正则
const LLDB_PY = path.join(__dirname, 'lldb_scan.py');
const PROCS = ['WeChatAppEx', 'Wechat', 'Weixin'];
const PID_SCAN_TIMEOUT_MS = 60000;        // 单个进程的上限；总预算在 lldb_scan.py 里
const ELEVATE_TIMEOUT_MS = 240000;        // 含用户输入密码的时间

// 错误码表。要求是「准确错误码 + 明确退路」，不是让用户反复点。
const CODES = {
  NO_WECHAT: { exit: 2, error: '没找到微信进程。先登录 Mac 微信，再打开校园跑小程序首页。' },
  NO_CLT: { exit: 4, error: '找不到 lldb。先装命令行工具：xcode-select --install' },
  PERMISSION: { exit: 3, error: '这台微信不允许被附加（hardened runtime 拒绝 task_for_pid）。macOS 上这条路不可用，请用「从剪贴板粘贴」，或从 Windows 迁移整套状态。' },
  NOT_FOUND: { exit: 5, error: '附加成功，但内存里没扫到凭据。把校园跑小程序退到首页再进一次，然后重试。' },
  USER_CANCEL: { exit: 6, error: '管理员授权被取消。重试会再弹一次密码框，或直接用粘贴/迁移。' },
};
const fail = (code) => Object.assign(new Error(CODES[code].error), { kdCode: code, kdExit: CODES[code].exit });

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

// ---------- 第 2 层：lldb ----------
// 附加被拒的判据。真机上这些串都出现过（见 Issue #1 的记录），按 stderr 归类。
const DENY_RE = /not permitted|attach failed|failed to attach|task_for_pid|permission denied|denied attaching|could not attach/i;
const attachDenied = (text) => DENY_RE.test(String(text == null ? '' : text));

function lldbPath() {
  const fixed = '/usr/bin/lldb';
  if (fs.existsSync(fixed)) return fixed;
  const r = spawnSync('xcrun', ['-f', 'lldb'], { encoding: 'utf8' });
  const out = String(r.stdout || '').trim();
  return out && fs.existsSync(out) ? out : null;
}

// 找候选进程，按 RSS 升序 —— 小程序宿主通常是新起的、更紧凑，先扫它命中更快。
function findProcs() {
  const out = [];
  for (const name of PROCS) {
    const r = spawnSync('pgrep', ['-x', name], { encoding: 'utf8' });
    for (const s of String(r.stdout || '').split(/\s+/)) {
      const pid = Number(s);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const ps = spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' });
      const rss = Number(String(ps.stdout || '').trim()) || 0;
      out.push({ pid, name, rss });
    }
  }
  const seen = new Set();
  return out.filter((p) => (seen.has(p.pid) ? false : (seen.add(p.pid), true)))
    .sort((a, b) => a.rss - b.rss);
}

// 扫一个进程。lldb 附加后进程是暂停的，脚本里最后一定 Detach，微信随即恢复。
function scanPid(lldb, pid) {
  const r = spawnSync(lldb, ['--batch', '-p', String(pid),
    '-o', 'command script import "' + LLDB_PY + '"', '-o', 'kdscan'],
  { encoding: 'utf8', timeout: PID_SCAN_TIMEOUT_MS });
  const out = String(r.stdout || '');
  const lines = out.split('\n').filter((l) => l.startsWith('[kd]')).map((l) => l.slice(4));
  return { text: lines.join('\n'), stderr: String(r.stderr || '') };
}

// 提权命令。写成纯函数是为了能在 Windows 上自检（AppleScript 双引号转义是这里唯一易错处）。
const shQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const asQuote = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
function elevatedArgv(execPath, scriptPath) {
  const cmd = shQuote(execPath) + ' ' + shQuote(scriptPath) + ' --elevated';
  return ['osascript', '-e', 'do shell script "' + asQuote(cmd) + '" with administrator privileges'];
}

// --elevated 分支：已经在 root 下，只做内存扫描。
function elevatedScan() {
  const lldb = lldbPath();
  if (!lldb) throw fail('NO_CLT');
  const procs = findProcs();
  if (!procs.length) throw fail('NO_WECHAT');
  let denied = false;
  let text = '';
  for (const p of procs) {
    const r = scanPid(lldb, p.pid);
    if (attachDenied(r.stderr)) { denied = true; continue; }
    text += r.text + '\n';
    const hit = grabPrefixed(text);
    if (hit.t && hit.d) return hit;
  }
  if (denied && !grabPrefixed(text).t) throw fail('PERMISSION');
  throw fail('NOT_FOUND');
}

// 完整链路：磁盘 → 提权 lldb。
function readCredsMac(opts) {
  const o = opts || {};
  const bases = o.bases || storageBases(o.home || os.homedir());
  const disk = probeDisk(bases, o);
  if (disk.t && disk.d) return { t: disk.t, d: disk.d, f: disk.f, source: 'disk' };
  if (o.diskOnly) {
    throw Object.assign(
      new Error('磁盘落盘数据中未找到凭据（--dry 模式仅探落盘，未附加微信进程）。'),
      { kdCode: 'NOT_FOUND', kdExit: CODES.NOT_FOUND.exit },
    );
  }

  const lldb = lldbPath();
  if (!lldb) throw fail('NO_CLT');
  if (!findProcs().length) throw fail('NO_WECHAT');

  const argv = elevatedArgv(process.execPath, __filename);
  const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: ELEVATE_TIMEOUT_MS });

  const stderr = String(r.stderr || '');
  if (r.status !== 0) {
    // osascript 把授权取消报成 -128 / "User canceled"
    if (r.status === -128 || /User canceled|用户已取消|已取消/i.test(stderr)) throw fail('USER_CANCEL');
    const m = /KD_TOKEN_ERROR=([A-Z_]+)/.exec(stderr);
    if (m && CODES[m[1]]) throw fail(m[1]);
    if (attachDenied(stderr)) throw fail('PERMISSION');
    throw fail('NOT_FOUND');
  }
  const hit = grabPrefixed(String(r.stdout || ''));
  if (!(hit.t && hit.d) && attachDenied(stderr)) throw fail('PERMISSION');
  if (!(hit.t && hit.d)) throw fail('NOT_FOUND');
  return { t: hit.t, d: hit.d, f: hit.f, source: 'lldb' };
}

const scanSupported = (platform) => platform === 'darwin' || platform === 'win32';

module.exports = {
  storageBases, probeDisk, grabPrefixed, attachDenied, elevatedArgv,
  readCredsMac, elevatedScan, scanSupported, lldbPath, findProcs, CODES, NEEDLE, LLDB_PY,
};

if (require.main === module) {
  const argv = process.argv.slice(2);
  const exitWith = (e) => {
    process.stderr.write(e.message + '\n');
    if (e.kdCode) process.stderr.write('KD_TOKEN_ERROR=' + e.kdCode + '\n');
    process.exit(e.kdExit || 1);
  };
  try {
    if (argv.includes('--elevated')) {
      process.stdout.write(JSON.stringify(elevatedScan()) + '\n');
      process.exit(0);
    }
    const r = readCredsMac({ diskOnly: argv.includes('--dry') });
    process.stdout.write(JSON.stringify({ t: r.t, d: r.d, f: r.f, source: r.source }) + '\n');
  } catch (e) { exitWith(e); }
}