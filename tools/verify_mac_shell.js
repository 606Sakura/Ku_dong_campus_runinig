// macOS 外壳 / U01 父侧 / U02 / U06 的跨平台自检：
//   node tools/verify_mac_shell.js
// 不读真实微信、不碰真实 state/config/logs（全部用系统临时目录）。Windows 上也能跑 Node 部分；
// 若找到可用的 bash，会额外对每个脚本跑 `bash -n`（在 macOS CI/真机上自然可用）。
// 真 POSIX 进程组信号与 launchd 的完整行为仍应在 macOS 上验证；这里用假 child 单测终止器，
// 并在非 win32 主机上用真实 detached 子进程 + 忽略 SIGTERM 的孙进程验证 SIGTERM→SIGKILL。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PACK = path.join(ROOT, 'packaging', 'macos');
const bind = require('../bind-wizard.js');
const contract = require('./scan-contract.js');
const renderer = require('../packaging/macos/render-agent.js');

let pass = 0, fail = 0;
const skips = [];
// 当前 harness 的 Windows sandbox 里，Node 的管道式 spawn 会报 EPERM（继承/文件 stdio 正常）。
// 生产代码照常用 pipes；这里只在真实主机允许时跑真实子进程集成，否则用假 child 测状态机。
const PIPED_SPAWN_PROBE = (() => {
  try {
    const r = spawnSync(process.execPath, ['-e', 'process.stdout.write("pipe-ok")'], { encoding: 'utf8', timeout: 5000 });
    return { ok: r.status === 0 && String(r.stdout) === 'pipe-ok', reason: String((r.error && (r.error.code || r.error.message)) || (r.stderr || ('status=' + r.status))).trim() };
  } catch (e) { return { ok: false, reason: e && e.message || String(e) }; }
})();
const PIPED_SPAWN_OK = PIPED_SPAWN_PROBE.ok;
const PIPED_SPAWN_REASON = PIPED_SPAWN_PROBE.reason;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? ' — ' + String(extra) : '')); }
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms, label) {
  const end = Date.now() + (ms || 3000);
  while (Date.now() < end) {
    if (fn()) return true;
    await delay(20);
  }
  return false;
}
function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return e && e.code === 'EPERM'; }
}
function readPids(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'kd-mac-shell-'));
}
function rmDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows 偶发占用，系统会清临时目录 */ }
}

// ---------- A. 共享契约 ----------
console.log('[A] scan-contract / 超时常量');
{
  ok(contract.SCAN_TIMEOUT_MS === 300000, 'SCAN_TIMEOUT_MS = 300000（≥ 300s，旧 90s 已废）', contract.SCAN_TIMEOUT_MS);
  ok(contract.ELEVATE_TIMEOUT_MS === 240000, 'ELEVATE_TIMEOUT_MS = 240000', contract.ELEVATE_TIMEOUT_MS);
  ok(Number.isFinite(contract.KILL_GRACE_MS) && contract.KILL_GRACE_MS > 0, 'KILL_GRACE_MS 是正数', contract.KILL_GRACE_MS);
  ok(contract.SCAN_TIMEOUT_MS > contract.ELEVATE_TIMEOUT_MS, '父侧总超时 > 单次提权等待');
  ok(bind.SCAN_TIMEOUT_MS === contract.SCAN_TIMEOUT_MS && bind.KILL_GRACE_MS === contract.KILL_GRACE_MS && bind.ELEVATE_TIMEOUT_MS === contract.ELEVATE_TIMEOUT_MS,
    'bind-wizard re-export 的常量与 tools/scan-contract.js 完全一致');
  const src = fs.readFileSync(path.join(ROOT, 'bind-wizard.js'), 'utf8');
  ok(/require\(['"]\.\/tools\/scan-contract\.js['"]\)/.test(src), 'bind-wizard 直接 require 共享契约（不复制数字）');
  ok(!/\b90000\b/.test(src.replace(/\/\/[^\n]*/g, '')), 'bind-wizard 可执行代码中不再有旧 90s 超时');
}

// ---------- B. 进程终止器（假 child 注入，跨平台） ----------
async function testTerminator() {
  console.log('[B] createProcessTerminator');
  const fakeChild = (pid) => ({ pid, killed: 0, kill() { this.killed++; return true; } });

  {
    const calls = [];
    const child = fakeChild(43210);
    const t = bind.createProcessTerminator(child, {
      platform: 'darwin', killGraceMs: 35, killGroup: (pid, sig) => { calls.push([pid, sig]); return true; },
    });
    t.terminate(); t.terminate();
    ok(calls.length === 1 && calls[0][0] === 43210 && calls[0][1] === 'SIGTERM', 'POSIX 先发 SIGTERM，terminate() 幂等', JSON.stringify(calls));
    ok(child.killed === 0, 'POSIX 不调用只杀 leader 的 child.kill()');
    await delay(100);
    ok(calls.length === 2 && calls[1][1] === 'SIGKILL' && calls[1][0] === 43210, '等待宽限期后对同一组发 SIGKILL', JSON.stringify(calls));
    t.terminate();
    ok(calls.length === 2, '发出 SIGKILL 后不再重复发送');
  }
  {
    const calls = [];
    const t = bind.createProcessTerminator(fakeChild(5001), {
      platform: 'darwin', killGraceMs: 80, killGroup: (pid, sig) => { calls.push(sig); return true; },
    });
    t.terminate();
    t.markExited(); // 模拟子进程 exit/close：取消待发的 SIGKILL
    t.terminate();
    await delay(130);
    ok(calls.length === 1 && calls[0] === 'SIGTERM', '子进程确认退出后取消 SIGKILL，且 close 后不重杀', JSON.stringify(calls));
  }
  {
    const calls = [];
    const t = bind.createProcessTerminator(fakeChild(5002), { platform: 'linux', killGraceMs: 20, killGroup: (pid, sig) => { calls.push(sig); return true; } });
    t.markExited();
    t.terminate();
    await delay(45);
    ok(calls.length === 0, '已退出后再 terminate 不发任何信号', JSON.stringify(calls));
  }
  for (const bad of [undefined, null, 0, 1, -12, 1.5, '123']) {
    const calls = [];
    const t = bind.createProcessTerminator({ pid: bad }, { platform: 'darwin', killGraceMs: 10, killGroup: (pid, sig) => { calls.push(sig); return true; } });
    t.terminate();
    if (calls.length !== 0) ok(false, '不安全 pid 不应发信号：' + String(bad), JSON.stringify(calls));
  }
  ok(true, 'pid 非 >1 的整数时不调用 kill(-pid)（绝不 kill(-1)/kill(0)）');
  {
    const calls = [];
    const t = bind.createProcessTerminator(fakeChild(9999), { platform: 'darwin', killGraceMs: 0, killGroup: (pid, sig) => { calls.push(sig); return true; } });
    t.terminate();
    ok(calls.join(',') === 'SIGTERM,SIGKILL', 'grace=0 时同步先 TERM 后 KILL', calls.join(','));
  }
  {
    // 不注入时确实调用 process.kill(-pid, signal)
    const orig = process.kill;
    const calls = [];
    process.kill = (pid, sig) => { calls.push([pid, sig]); return true; };
    try {
      const t = bind.createProcessTerminator(fakeChild(43211), { platform: 'darwin', killGraceMs: 5000 });
      t.terminate();
      t.markExited();
    } finally { process.kill = orig; }
    ok(calls.length === 1 && calls[0][0] === -43211 && calls[0][1] === 'SIGTERM', '默认向进程组 -child.pid 发 SIGTERM', JSON.stringify(calls));
  }
  {
    const calls = [];
    const child = fakeChild(777);
    const t = bind.createProcessTerminator(child, { platform: 'win32', killGraceMs: 15, killGroup: (pid, sig) => { calls.push(sig); return true; } });
    t.terminate(); t.terminate();
    await delay(50);
    ok(child.killed === 1 && calls.length === 0, 'Windows 行为不变：仅一次 child.kill()，不经进程组、不追加 SIGKILL', 'killed=' + child.killed + ' calls=' + calls.join(','));
  }
}

// ---------- C. streamScan 父侧集成（Windows 上实跑 win32 分支） ----------
class FakeResponse extends EventEmitter {
  constructor() {
    super();
    this.statusCode = null;
    this.headers = null;
    this.chunks = [];
    this.events = [];
    this.wrote = 0;
    this.ended = false;
    this.writableEnded = false;
  }
  writeHead(status, headers) { this.statusCode = status; this.headers = headers; }
  write(chunk) {
    const s = String(chunk);
    this.wrote++;
    this.chunks.push(s);
    for (const line of s.split('\n')) if (line.trim()) this.events.push(JSON.parse(line));
    return true;
  }
  end() { this.ended = true; this.writableEnded = true; this.emit('close'); }
}
class FakeRequest extends EventEmitter {}
class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid || 42424;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killCalls = [];
  }
  kill(sig) { this.killCalls.push(sig); return true; }
}

// 只为了注入假 child 的状态机测试：不依赖真实管道，也不需要等 300s。
function fakeLaunch(opts) {
  const child = new FakeChild();
  const req = new FakeRequest();
  const res = new FakeResponse();
  let spawnArgs = null;
  bind.streamScan(req, res, Object.assign({
    platform: 'darwin', timeoutMs: 5000, killGraceMs: 60,
    spawn: (cmd, args, sopts) => { spawnArgs = { cmd, args, sopts }; return child; },
  }, opts || {}));
  return { req, res, child, spawnArgs };
}

async function testStreamScanStateMachine() {
  console.log('[C1] streamScan 父侧状态机（注入假 child，跨平台）');
  // 1) POSIX launch 形状 + 正常成功 + req 'close' 不误杀 + 清 timer
  {
    const kills = [];
    const s = fakeLaunch({ timeoutMs: 80, killGraceMs: 30, killGroup: (pid, sig) => { kills.push([pid, sig]); return true; } });
    ok(s.spawnArgs && s.spawnArgs.sopts.detached === true && s.spawnArgs.sopts.windowsHide === true, 'POSIX spawn 使用 detached:true（独立进程组）且 windowsHide', JSON.stringify(s.spawnArgs && s.spawnArgs.sopts));
    ok(s.spawnArgs.args[0] === bind.SCAN_SCRIPT && s.spawnArgs.args[1] === '--json', '仍启动 tools/get-bind-code.js --json');
    ok(s.res.events.length === 1 && s.res.events[0].type === 'start' && /原生 helper 或 lldb/.test(s.res.events[0].message) && /密码/.test(s.res.events[0].message), 'macOS start 进度提到原生 helper/lldb 与管理员密码', s.res.events[0] && s.res.events[0].message);
    s.req.emit('close'); // 正常的 POST 请求完成事件
    s.child.stdout.emit('data', Buffer.from(JSON.stringify({ t: 'fake-token-value', d: 'd', f: '', source: 'native', code: 'FAKE_CODE' }, null, 2) + '\n'));
    s.child.emit('close', 0, null);
    const done = s.res.events.find((e) => e.type === 'done');
    ok(done && done.bindCode === 'FAKE_CODE' && done.user.tokenLen === 16, 'stdout pretty JSON 正常解析为 done（source 不泄露）', JSON.stringify(done));
    ok(kills.length === 0 && s.child.killCalls.length === 0, "req.emit('close') 不误杀仍在运行的子进程");
    const count = s.res.events.length;
    await delay(130);
    ok(s.res.events.length === count && !s.res.events.some((e) => e.code === 'timeout'), '正常 close 清掉 timer，超过 80ms 后不再发 timeout');
  }
  // 2) Windows launch 形状与旧文案
  {
    const s = fakeLaunch({ platform: 'win32', timeoutMs: 5000 });
    ok(s.spawnArgs.sopts.detached === undefined, 'Windows 不设置 detached（保持旧行为，不另开控制台）', String(s.spawnArgs.sopts.detached));
    ok(s.res.events[0].message === '正在读取微信进程信息…', 'Windows start 文案保持原样', s.res.events[0].message);
    s.child.stdout.emit('data', JSON.stringify({ t: 't', d: 'd', f: '', code: 'WIN_CODE' }));
    s.child.emit('close', 0);
    ok(s.res.events.some((e) => e.type === 'done' && e.bindCode === 'WIN_CODE'), 'Windows 正常完成返回原 done 形状');
  }
  // 3) POSIX 超时：SIGTERM → KILL_GRACE → SIGKILL，父侧错误码 timeout
  {
    const kills = [];
    const s = fakeLaunch({ timeoutMs: 60, killGraceMs: 40, killGroup: (pid, sig) => { kills.push([pid, sig]); return true; } });
    ok(await waitFor(() => kills.length >= 1, 1000), '假 POSIX 超时后发出第一条信号');
    ok(kills[0][0] === s.child.pid && kills[0][1] === 'SIGTERM', '超时先对进程组 -pid 发 SIGTERM', JSON.stringify(kills));
    const err = s.res.events.find((e) => e.code === 'timeout');
    ok(err && err.type === 'error' && err.message.includes('60ms') && /管理员授权/.test(err.message) && !err.message.includes('90s'), 'macOS 父超时用动态限时并提示管理员授权，不复用旧 90s', err && err.message);
    ok(await waitFor(() => kills.length >= 2, 1000), '宽限期内子进程未退出 → 发出 SIGKILL');
    ok(kills.length === 2 && kills[1][1] === 'SIGKILL' && kills[1][0] === s.child.pid, 'SIGKILL 仍发给同一进程组 -pid', JSON.stringify(kills));
    s.child.emit('exit', null, 'SIGKILL'); s.child.emit('close', null, 'SIGKILL');
    ok(kills.length === 2 && s.res.events.filter((e) => e.type === 'error').length === 1, 'SIGKILL 后收到 close 不再重发/重报');
  }
  // 4) POSIX 子进程收到 TERM 后自己退出：取消待发的 SIGKILL，close 后不重杀
  {
    const kills = [];
    const s = fakeLaunch({ timeoutMs: 45, killGraceMs: 140, killGroup: (pid, sig) => {
      kills.push(sig);
      if (sig === 'SIGTERM') setTimeout(() => { s.child.emit('exit', null, 'SIGTERM'); s.child.emit('close', null, 'SIGTERM'); }, 8);
      return true;
    } });
    ok(await waitFor(() => s.res.ended, 1000), 'TERM 后子进程退出的超时用例已结束响应');
    await delay(200);
    ok(kills.join(',') === 'SIGTERM', '子进程确认退出后取消 SIGKILL，宽限期过去也没有重杀', kills.join(','));
  }
  // 5) POSIX 客户端中途断开（res close）：同一套终止逻辑，不写响应；req close 永远不参与
  {
    const kills = [];
    const s = fakeLaunch({ timeoutMs: 5000, killGraceMs: 25, killGroup: (pid, sig) => { kills.push(sig); return true; } });
    const before = s.res.events.length;
    s.res.emit('close'); // writableEnded=false：连接断开
    ok(kills.length === 1 && kills[0] === 'SIGTERM', '响应流 close 且尚未结束时 → 立即 SIGTERM', kills.join(','));
    s.req.emit('close');
    ok(await waitFor(() => kills.length >= 2, 500), '断开后子进程未退出 → SIGKILL');
    ok(kills.filter((x) => x === 'SIGKILL').length === 1 && kills.filter((x) => x === 'SIGTERM').length === 1, '断开只触发一轮 TERM→KILL（幂等）', kills.join(','));
    ok(s.res.events.length === before && !s.res.ended, '客户端已断开后不再向其写事件/end');
    s.child.emit('exit', null, 'SIGKILL'); s.child.emit('close', null, 'SIGKILL');
    ok(s.res.events.length === before && !s.res.ended, '断开回收后在 close 回调里不误送 done/error');
  }
  // 6) Windows 超时：只 child.kill() 一次，不等宽限期、不发 SIGKILL
  {
    const s = fakeLaunch({ platform: 'win32', timeoutMs: 40, killGraceMs: 15 });
    ok(await waitFor(() => s.res.ended, 1000), 'Windows 缩放假超时结束响应');
    const err = s.res.events.find((e) => e.code === 'timeout');
    ok(err && err.message.includes('40ms') && /确认微信已登录/.test(err.message), 'Windows timeout 文案仍走原风格，只替换动态限时', err && err.message);
    await delay(60);
    ok(s.child.killCalls.length === 1 && s.child.killCalls[0] === undefined, 'Windows 仅调用一次无参 child.kill()，不追加 SIGKILL', JSON.stringify(s.child.killCalls));
  }
  // 7) 异步 spawn error / 同步 spawn throw 都转 NDJSON error，并清理 timer
  {
    const s = fakeLaunch({ platform: 'win32', timeoutMs: 50 });
    s.child.emit('error', new Error('fake boom'));
    ok(s.res.ended && s.res.events.some((e) => e.type === 'error' && e.code === 'spawn' && /fake boom/.test(e.message)), 'child error 事件 → code=spawn', JSON.stringify(s.res.events));
    const count = s.res.events.length;
    await delay(90);
    ok(s.res.events.length === count, 'spawn error 后不再补发 timeout/progress');
    const req = new FakeRequest(); const res = new FakeResponse();
    let thrown = null;
    try { bind.streamScan(req, res, { platform: 'win32', timeoutMs: 100, spawn: () => { throw new Error('sync nope'); } }); } catch (e) { thrown = e; }
    ok(!thrown && res.ended && res.events.some((e) => e.code === 'spawn' && /sync nope/.test(e.message)), 'spawn 同步抛错也安全转成 code=spawn（不崩服务）', thrown && thrown.message);
  }
}

function fakeFiles(tmp, body) {
  const f = path.join(tmp, 'fake-scan-' + Math.random().toString(36).slice(2) + '.js');
  fs.writeFileSync(f, body, 'utf8');
  return f;
}
function launch(tmp, body, opts) {
  const script = fakeFiles(tmp, body);
  const pidFile = path.join(tmp, 'pids-' + Math.random().toString(36).slice(2) + '.json');
  const req = new FakeRequest();
  const res = new FakeResponse();
  bind.streamScan(req, res, Object.assign({ scanScript: script, scanArgs: ['--fixture', pidFile], cwd: tmp, platform: 'win32', timeoutMs: 5000, killGraceMs: 60 }, opts || {}));
  return { req, res, pidFile };
}

async function testStreamScan() {
  console.log('[C2] streamScan 真实子进程集成（需要可用的管道 spawn）');
  if (!PIPED_SPAWN_OK) {
    skips.push('真实子进程 streamScan 集成（当前 sandbox 的 Node 管道 spawn 报 EPERM；C1 假 child 状态机已覆盖定时/信号逻辑）');
    console.log('  - 跳过：当前环境 Node 管道 spawn 不可用（' + PIPED_SPAWN_REASON + '）');
    return;
  }
  const tmp = tmpDir('kd-mac-scan-test-');
  try {
    // 1) 正常成功 + req 'close' 不误杀 + 正常结束清 timer
    {
      const body = [
        "'use strict';",
        "const fs=require('fs'); let p=null; for(let i=0;i<process.argv.length;i++) if(process.argv[i]==='--fixture') p=process.argv[i+1];",
        "fs.writeFileSync(p, JSON.stringify({leader:process.pid}));",
        "setTimeout(()=>{ process.stdout.write(JSON.stringify({t:'fake-token-value',d:'fake-device',f:'',code:'FAKE_BIND_CODE'},null,2)+'\\n'); }, 80);",
      ].join('\n');
      const s = launch(tmp, body, { timeoutMs: 600 });
      ok(await waitFor(() => readPids(s.pidFile), 2500), '假取码器已启动');
      s.req.emit('close'); // Node 16+：POST 请求体读完的正常事件，不应杀子进程
      await waitFor(() => s.res.ended, 2500);
      const done = s.res.events.find((e) => e.type === 'done');
      ok(s.res.statusCode === 200 && s.res.headers['content-type'].includes('application/x-ndjson'), '响应头为 NDJSON');
      ok(done && done.bindCode === 'FAKE_BIND_CODE' && done.user && done.user.tokenLen === 16, '成功返回绑定码与 tokenLen', JSON.stringify(done));
      ok(!s.res.events.some((e) => e.type === 'error'), "req.emit('close') 没有误杀仍在运行的取码器");
      const count = s.res.events.length;
      await delay(650); // 超过注入的 600ms timeout：若 timer 没清，会多出 timeout 事件
      ok(s.res.events.length === count && !s.res.events.some((e) => e.code === 'timeout'), '正常 close 清掉 scan timer，之后不会多发 timeout', JSON.stringify(s.res.events));
      const pids = readPids(s.pidFile);
      ok(pids && !isAlive(pids.leader), '正常结束后子进程已退出');
    }

    // 2) 超时：立即给 timeout 且子进程被回收（Windows 走原 child.kill）
    {
      const body = [
        "const fs=require('fs'); let p=null; for(let i=0;i<process.argv.length;i++) if(process.argv[i]==='--fixture') p=process.argv[i+1];",
        "fs.writeFileSync(p, JSON.stringify({leader:process.pid}));",
        "setInterval(()=>{},1000);",
      ].join('\n');
      const s = launch(tmp, body, { timeoutMs: 200 });
      ok(await waitFor(() => s.res.ended, 2500), '超时后响应结束');
      const err = s.res.events.find((e) => e.type === 'error');
      ok(err && err.code === 'timeout', '超时事件 code=timeout', JSON.stringify(err));
      ok(err && err.message.includes('200ms') && !err.message.includes('90s'), '超时文案使用注入的缩放值而不是旧 90s', err && err.message);
      const count = s.res.events.length;
      ok(await waitFor(() => { const p = readPids(s.pidFile); return p && !isAlive(p.leader); }, 3000), '超时后子进程实际退出');
      await delay(100);
      ok(s.res.events.length === count && s.res.ended, '超时只结束一次，不重复写/结束响应');
    }

    // 3) 客户端中途断开：与超时同一终止逻辑，不写响应，子进程被回收
    {
      const body = [
        "const fs=require('fs'); let p=null; for(let i=0;i<process.argv.length;i++) if(process.argv[i]==='--fixture') p=process.argv[i+1];",
        "fs.writeFileSync(p, JSON.stringify({leader:process.pid}));",
        "setTimeout(()=>{ process.stdout.write(JSON.stringify({t:'late',d:'d',code:'LATE'})+'\\n'); }, 5000);",
      ].join('\n');
      const s = launch(tmp, body, { timeoutMs: 2500 });
      ok(await waitFor(() => readPids(s.pidFile), 2500), '长取码器已启动');
      s.res.emit('close'); // writableEnded=false：模拟浏览器断开
      const count = s.res.events.length;
      ok(await waitFor(() => { const p = readPids(s.pidFile); return p && !isAlive(p.leader); }, 3000), '响应流 close（非正常结束）回收子进程');
      await delay(80);
      ok(!s.res.ended && s.res.events.length === count, '客户端已走：不向其写 done/error，也不调用 end');
    }

    // 4) 启动失败：spawn error 转成 NDJSON error，不让进程崩
    {
      const req = new FakeRequest(); const res = new FakeResponse();
      bind.streamScan(req, res, { scanScript: path.join(ROOT, 'tools', 'get-bind-code.js'), nodeBin: path.join(tmp, '不存在-node'), cwd: tmp, platform: 'win32', timeoutMs: 1500, killGraceMs: 40 });
      ok(await waitFor(() => res.ended, 2500), 'spawn error 也会结束响应');
      const err = res.events.find((e) => e.type === 'error');
      ok(err && err.code === 'spawn', 'spawn 失败返回 code=spawn', JSON.stringify(err));
    }

    // 5) 真实 POSIX 进程组：仅 POSIX 主机（macOS/Linux）执行
    if (process.platform !== 'win32') {
      const body = [
        "const fs=require('fs'), {spawn}=require('child_process');",
        "let p=null; for(let i=0;i<process.argv.length;i++) if(process.argv[i]==='--fixture') p=process.argv[i+1];",
        "process.on('SIGTERM',()=>{});", // leader 忽略 TERM
        "const grand=spawn(process.execPath,['-e','process.on(\"SIGTERM\",()=>{}); setInterval(()=>{},1000);'],{stdio:'ignore'});",
        "fs.writeFileSync(p, JSON.stringify({leader:process.pid,grand:grand.pid}));",
        "setInterval(()=>{},1000);",
      ].join('\n');
      const script = fakeFiles(tmp, body);
      const pidFile = path.join(tmp, 'pids-group.json');
      const req = new FakeRequest(); const res = new FakeResponse();
      // streamScan 仅对 win32/darwin 走真实子进程扫描（linux 上会直接走 nonWindowsScan），
      // 这里显式传 platform:'darwin' 以在 Linux/macOS CI 上共同验证 POSIX detached 进程组 TERM→KILL。
      bind.streamScan(req, res, { scanScript: script, scanArgs: ['--fixture', pidFile], cwd: tmp, platform: 'darwin', timeoutMs: 800, killGraceMs: 150 });
      const pids = await (async () => { await waitFor(() => readPids(pidFile), 2000); return readPids(pidFile); })();
      ok(!!pids && pids.leader > 1 && pids.grand > 1, 'POSIX 假取码器与其孙进程已启动');
      ok(await waitFor(() => res.ended, 3000), 'POSIX 进程组用例：超时先返回');
      const gone = await waitFor(() => pids && !isAlive(pids.leader) && !isAlive(pids.grand), 4000);
      ok(!!gone, 'POSIX 超时：detached 进程组 TERM→KILL 后 leader 与忽略 TERM 的孙进程都退出', pids && ('leaderAlive=' + isAlive(pids.leader) + ' grandAlive=' + isAlive(pids.grand)));
      if (pids) { try { process.kill(pids.grand, 'SIGKILL'); } catch {} }
    } else {
      skips.push('真实 POSIX 进程组信号/孙进程回收（Windows 主机；在 macOS/Linux 跑同一自检即执行）');
    }
  } finally { rmDir(tmp); }
}

// ---------- D. native/lldb 错误映射 + 未知新码安全处理 ----------
async function testHints() {
  console.log('[D] KD_TOKEN_ERROR 映射');
  const expect = {
    NO_CLT: 'no_clt', PERMISSION: 'permission', USER_CANCEL: 'user_cancel', NOT_FOUND: 'not_found', NO_WECHAT: 'no_wechat',
    NATIVE_MISSING: 'native_failed', NATIVE_FAILED: 'native_failed', TIMEOUT: 'scan_timeout', BAD_BACKEND: 'scan_failed',
  };
  for (const code of Object.keys(expect)) {
    const h = bind.kdHint(code);
    ok(!!h && h.code === expect[code] && typeof h.message === 'string' && h.message.length > 8, code + ' → ' + expect[code], h && JSON.stringify(h));
  }
  const perm = bind.kdHint('PERMISSION').message;
  ok(/hardened runtime/i.test(perm) && !/沙盒保护/.test(perm), 'PERMISSION 正确归因 hardened runtime（不再说沙盒保护）', perm);
  ok(/helper|原生/.test(bind.kdHint('NATIVE_MISSING').message) && /helper|原生/.test(bind.kdHint('NATIVE_FAILED').message), 'native 新码有单独、可操作的中文提示');
  ok(bind.kdHint('TIMEOUT').code !== 'timeout', '子侧 TIMEOUT 与父侧 code=timeout 区分为 scan_timeout');
  ok(/授权|密码/.test(bind.kdHint('TIMEOUT').message), '子侧超时提示会提醒授权窗口');
  ok(bind.kdHint('SOME_FUTURE_CODE') === null && bind.kdHint('toString') === null && bind.kdHint('__PROTO__') === null && bind.kdHint(null) === null,
    '未知/原型属性名的新码安全返回 null，不抛异常');

  // 用假 child 喂真实的 stderr/退出码，经过 streamScan 的 NDJSON 映射；不依赖 sandbox 的管道 spawn。
  const s = fakeLaunch({ platform: 'win32', timeoutMs: 3000 });
  s.child.stderr.emit('data', Buffer.from('说明：未来版本的新错误\nKD_TOKEN_ERROR=SOME_FUTURE_CODE\n'));
  s.child.emit('close', 3);
  ok(s.res.ended, '未知新码：取码器退出后父侧正常结束响应');
  const err = s.res.events.find((e) => e.type === 'error');
  ok(err && err.code === 'scan_failed' && err.kdCode === 'SOME_FUTURE_CODE' && err.detail.includes('SOME_FUTURE_CODE'), '未知新码 → 安全通用 scan_failed，仅回白名单字母码，不崩', JSON.stringify(err));
  ok(err && !s.res.chunks.join('').includes('未来版本的新错误'), '不把 stderr 原文透传给浏览器');

  const s2 = fakeLaunch({ platform: 'win32', timeoutMs: 3000 });
  s2.child.stderr.emit('data', Buffer.from('KD_TOKEN_ERROR=NATIVE_MISSING\n'));
  s2.child.emit('close', 7);
  ok(s2.res.ended, 'NATIVE_MISSING 用例结束');
  const e2 = s2.res.events.find((e) => e.type === 'error');
  ok(e2 && e2.code === 'native_failed' && e2.kdCode === 'NATIVE_MISSING', '实际 NDJSON 映射 NATIVE_MISSING → native_failed', JSON.stringify(e2));
}

// ---------- E. /diagnose 服务模式 ----------
function diagnoseWith(env) {
  const account = { id: '20240001', acc: { user: { name: '张三', schoolName: '某大学' }, creds: { t: 'TOKEN_VALUE_SHOULD_NOT_LEAK', d: 'dev_fake' }, routes: [], runs: [], schedules: [] } };
  const state = { active: '20240001', accounts: { '20240001': account } };
  return bind.buildDiagnose({
    loadState: () => state, activeAccount: (s) => s.accounts[s.active], DEMO_MODE: false, BASE: 'https://secret-platform.example', STATE_FILE: path.join(os.tmpdir(), 'kd-not-exist-state.json'),
    SIGN_SECRET: 'SIGN_SECRET_SHOULD_NOT_LEAK', env,
  });
}
function testDiagnose() {
  console.log('[E] buildDiagnose 服务模式字段');
  const manual = diagnoseWith({});
  ok(manual.serviceMode === 'manual' && manual.service.launchAgent === false && manual.service.caffeinate === false, '无标记 → manual / launchAgent=false / caffeinate=false', JSON.stringify(manual.service));
  const launchd = diagnoseWith({ KD_SERVICE_MODE: 'launchd', KD_CAFFEINATE: '1' });
  ok(launchd.serviceMode === 'launchd' && launchd.service.mode === 'launchd' && launchd.service.launchAgent === true && launchd.service.caffeinate === true && Number.isInteger(launchd.service.pid), 'run-agent 标记 → launchd / launchAgent=true / caffeinate=true / pid', JSON.stringify(launchd.service));
  const cmd = diagnoseWith({ KD_SERVICE_MODE: 'command', KD_CAFFEINATE: '0' });
  ok(cmd.serviceMode === 'command' && cmd.service.launchAgent === false && cmd.service.caffeinate === false, '启动.command 标记 → command', JSON.stringify(cmd.service));
  ok(diagnoseWith({ XPC_SERVICE_NAME: 'com.autocheckin.agent' }).serviceMode === 'launchd', '仅 XPC_SERVICE_NAME=本项目 label 也能识别为 launchd');
  ok(diagnoseWith({ XPC_SERVICE_NAME: 'com.apple.Terminal' }).serviceMode === 'manual', '其他 XPC 服务名不误判');
  ok(diagnoseWith({ KD_SERVICE_MODE: 'toString' }).serviceMode === 'manual' && diagnoseWith({ KD_SERVICE_MODE: 'evil value' }).serviceMode === 'manual', '未知服务模式值安全归一为 manual');
  const text = JSON.stringify(launchd);
  ok(!text.includes('TOKEN_VALUE_SHOULD_NOT_LEAK') && !text.includes('SIGN_SECRET_SHOULD_NOT_LEAK') && !text.includes('secret-platform.example'), '诊断仍不含完整 token/签名密钥/真实平台地址');
  ok(launchd.account && launchd.account.name === '张***' && launchd.account.hasCreds === true, '原有脱敏账号诊断字段保持');
  const oldCtx = bind.buildDiagnose({ loadState: () => ({ accounts: {}, active: null }), activeAccount: () => null, DEMO_MODE: true, BASE: '', STATE_FILE: path.join(os.tmpdir(), 'kd-not-exist-state.json'), SIGN_SECRET: '' });
  ok(oldCtx.ok === true && oldCtx.serviceMode === 'manual', '旧调用方式（不传 ctx.env）兼容，使用 process.env');
}

// ---------- F. plist 模板 / 渲染器 ----------
async function testPlist() {
  console.log('[F] LaunchAgent plist 模板与 render-agent.js');
  const tx = await import('../packaging/macos/render-agent.js'); // 动态 import 也验证 CJS 默认导出
  ok(!!tx.default && tx.default.LABEL === 'com.autocheckin.agent', 'render-agent CJS 导出可用');
  const template = fs.readFileSync(path.join(PACK, 'com.autocheckin.agent.plist'), 'utf8');
  ok(!template.includes('\r') && !template.startsWith('\uFEFF') && template.startsWith('<?xml'), 'plist 模板为 LF、无 BOM、从 XML 声明开始');
  const placeholders = [...new Set(template.match(/__[A-Z][A-Z0-9_]*__/g) || [])].sort();
  ok(placeholders.join(',') === ['__CAFFEINATE__', '__LABEL__', '__LOG_DIR__', '__NODE_DIR__', '__ROOT_DIR__', '__RUN_AGENT__'].join(','), '模板占位符集合明确', placeholders.join(','));
  for (const [re, name] of [
    [/<key>Label<\/key>\s*<string>__LABEL__<\/string>/, 'Label'],
    [/<key>ProgramArguments<\/key>\s*<array>\s*<string>\/bin\/bash<\/string>\s*<string>__RUN_AGENT__<\/string>\s*<\/array>/, 'ProgramArguments 用 /bin/bash 调 run-agent.sh'],
    [/<key>WorkingDirectory<\/key>\s*<string>__ROOT_DIR__<\/string>/, 'WorkingDirectory'],
    [/<key>RunAtLoad<\/key>\s*<true\/>/, 'RunAtLoad=true'],
    [/<key>KeepAlive<\/key>\s*<true\/>/, 'KeepAlive=true'],
    [/<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/, 'ThrottleInterval=10'],
    [/<key>EnvironmentVariables<\/key>/, 'EnvironmentVariables'],
    [/<key>KD_SERVICE_MODE<\/key>\s*<string>launchd<\/string>/, 'KD_SERVICE_MODE=launchd'],
    [/<key>KD_CAFFEINATE<\/key>\s*<string>__CAFFEINATE__<\/string>/, 'KD_CAFFEINATE 占位'],
    [/<key>StandardOutPath<\/key>\s*<string>__LOG_DIR__\/launchd\.out\.log<\/string>/, 'StandardOutPath'],
    [/<key>StandardErrorPath<\/key>\s*<string>__LOG_DIR__\/launchd\.err\.log<\/string>/, 'StandardErrorPath'],
  ]) ok(re.test(template), '模板含 ' + name);

  const trickyRoot = '/Volumes/My Mac & <测试> "引号" \'单引号\'/auto-run-checkin';
  const vars = renderer.buildVars({
    nodeBin: '/opt/homebrew/bin/node', runAgent: trickyRoot + '/packaging/macos/run-agent.sh', rootDir: trickyRoot,
    logDir: '/Users/a b/Library/Logs/auto-run-checkin', caffeinate: '1',
  });
  ok(vars.LABEL === 'com.autocheckin.agent' && vars.CAFFEINATE === '1' && vars.NODE_DIR === path.dirname(path.resolve('/opt/homebrew/bin/node')), 'buildVars 基本映射', JSON.stringify(vars));
  const out = renderer.render(template, vars);
  ok(!/__[A-Z][A-Z0-9_]*__/.test(out), '渲染后无残留占位符');
  const escRoot = renderer.escapeXml(vars.ROOT_DIR);
  ok(out.includes('<string>' + escRoot + '</string>') && escRoot.includes('&amp;') && escRoot.includes('&lt;') && escRoot.includes('&gt;') && escRoot.includes('&quot;') && escRoot.includes('&apos;'),
    'XML 特殊字符全部转义（路径含空格/中文/&/<>/引号）', escRoot);
  ok(/&amp;/.test(out) && !out.includes('My Mac & <'), '不会产生裸 & 或裸 < 破坏 plist');
  ok(renderer.escapeXml('a&b<c>d"e\'f') === 'a&amp;b&lt;c&gt;d&quot;e&apos;f', 'escapeXml 单测');
  let threw = false; try { renderer.render('x __MISSING__ y', vars); } catch { threw = true; }
  ok(threw, '未知占位符直接报错，避免静默生成坏 plist');
  const badCaf = renderer.buildVars({ nodeBin: '/n', runAgent: '/r', rootDir: '/x', logDir: '/l', caffeinate: 'true' });
  ok(badCaf.CAFFEINATE === '0', 'caffeinate 只接受 1，其余归一为 0');

  if (PIPED_SPAWN_OK) {
    const tmp = tmpDir('kd-mac-render-');
    try {
      const output = path.join(tmp, 'com.autocheckin.agent.plist');
      const r = spawnSync(process.execPath, [path.join(PACK, 'render-agent.js'),
        '--template', path.join(PACK, 'com.autocheckin.agent.plist'), '--output', output,
        '--node-bin', process.execPath, '--run-agent', path.join(PACK, 'run-agent.sh'), '--root-dir', ROOT,
        '--log-dir', path.join(tmp, 'logs & 目录'), '--caffeinate', '0'], { encoding: 'utf8' });
      ok(r.status === 0 && fs.existsSync(output), 'render-agent.js CLI 成功写出 plist', r.stderr);
      const written = fs.readFileSync(output, 'utf8');
      ok(written.includes('</plist>') && !/__[A-Z_]+__/.test(written) && written.includes('<key>Label</key>'), 'CLI 产物含完整根结构');
      if (process.platform !== 'win32') ok((fs.statSync(output).mode & 0o777) === 0o600, '渲染器在 POSIX 上以 600 写文件');
      if (process.platform === 'darwin') {
        const check = spawnSync('plutil', ['-lint', output], { encoding: 'utf8' });
        ok(check.status === 0, 'macOS plutil -lint 渲染后的 plist 通过', check.stdout + check.stderr);
      } else skips.push('plutil -lint（非 macOS 主机）');
    } finally { rmDir(tmp); }
  } else {
    skips.push('render-agent.js CLI 子进程写出/权限（当前 sandbox 的管道 spawn EPERM；纯函数渲染已覆盖）');
  }
}

// ---------- G. 脚本静态约束 ----------
function stripShellComments(text) {
  return text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
}
function collectMacScripts() {
  const rels = [
    '启动.command',
    'get-bind-code.command',
    '取绑定码并绑定.command',
    'native/macos/build.sh',
    'native/macos/sign.sh',
  ];
  for (const dirRel of ['packaging/macos', 'packaging/macos/lib']) {
    const absDir = path.join(ROOT, dirRel);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir).sort()) {
      if (entry.endsWith('.sh')) rels.push(dirRel + '/' + entry);
    }
  }
  return [...new Set(rels)];
}
function testScripts() {
  console.log('[G] *.command / packaging/macos / native/macos 脚本静态检查');
  const scriptRels = collectMacScripts();
  const texts = {};
  const unbracedUtf8Re = /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7f]/g;
  for (const rel of scriptRels) {
    const f = path.join(ROOT, rel);
    const buf = fs.readFileSync(f);
    const name = rel;
    texts[name] = buf.toString('utf8');
    ok(buf.length > 0 && buf[0] === 0x23 && buf[1] === 0x21, name + ' 以 #! 开头');
    ok(!buf.includes(0x0d), name + ' 只用 LF（无 CR）');
    ok(!(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf), name + ' 无 UTF-8 BOM');
    ok(buf.toString('utf8', 0, 12).startsWith('#!/bin/bash\n'), name + ' shebang 为 #!/bin/bash');
    const code = stripShellComments(texts[name]);
    const banned = [['declare -A', 'declare -A 关联数组'], ['mapfile', 'mapfile'], ['readarray', 'readarray'], ['local -n', 'local -n'], ['coproc', 'coproc'], ['wait -n', 'wait -n'], [';;&', ';;&'], ['|&', '|&'], ['&>>', '&>>'], ['^^', '${var^^}'], [',,', '${var,,}']];
    const hit = banned.filter(([pat]) => code.includes(pat)).map(([, label]) => label);
    ok(hit.length === 0, name + ' 不用 bash4+ 语法（macOS bash 3.2）', hit.join(','));
    const unbracedHits = [];
    texts[name].split('\n').forEach((line, idx) => {
      if (/^\s*#/.test(line)) return;
      const matches = line.match(unbracedUtf8Re);
      if (matches) unbracedHits.push('L' + (idx + 1) + ':' + matches.join(','));
    });
    ok(unbracedHits.length === 0, name + ' 无紧邻非 ASCII 字符的未加花括号变量（macOS bash 3.2 UTF-8 安全）', unbracedHits.join(' '));
  }
  const boot = texts['启动.command'], bindCmd = texts['get-bind-code.command'], alias = texts['取绑定码并绑定.command'];
  const run = texts['packaging/macos/run-agent.sh'], install = texts['packaging/macos/install-agent.sh'], uninstall = texts['packaging/macos/uninstall-agent.sh'], nodeLib = texts['packaging/macos/lib/node.sh'], probe = texts['packaging/macos/lib/probe.sh'];

  ok(boot.includes('. "$ROOT/packaging/macos/lib/node.sh"') && boot.includes('. "$ROOT/packaging/macos/lib/probe.sh"') && bindCmd.includes('. "$ROOT/packaging/macos/lib/node.sh"'), '两个 .command 共享 node.sh（启动器还载入 probe.sh）');
  ok(boot.includes('kd_require_node "启动失败"') && bindCmd.includes('kd_require_node "取码失败"'), '两个入口都在调用 Node 前做共享预检');
  ok(!/^\s*node\s/m.test(stripShellComments(boot)) && !/^\s*node\s/m.test(stripShellComments(bindCmd)), '入口不再用裸 node（均引用探测出的 "$NODE" 路径）');
  ok(boot.includes('"$NODE" "$ROOT/server.js" &') && boot.includes('trap \'stop_server_and_caffeinate\' EXIT') && boot.includes('trap \'stop_server_and_caffeinate; exit 130\' INT'), '启动.command 后台起服务并装 EXIT/INT trap');
  ok(boot.indexOf('"$NODE" "$ROOT/server.js" &') < boot.indexOf('kd_http_ready "$URL"') && boot.indexOf('kd_http_ready "$URL"') < boot.indexOf('open "$URL"'), '启动.command 顺序：起服务 → 轮询 kd_http_ready → 才 open "$URL"');
  ok(boot.includes('if kd_port_in_use "$PORT"; then') && boot.includes('READY=1') && boot.includes('if [ "$READY" -ne 1 ]; then'), '启动.command 端口占用提前退出、未就绪分支不 open');
  ok(boot.includes('if [ "${KD_CAFFEINATE:-0}" = "1" ]; then') && boot.includes('caffeinate -i -w "$SERVER_PID" &') && boot.includes('kill -0 "$CAFFEINATE_PID"'), '启动.command 仅 KD_CAFFEINATE=1 时 caffeinate -i -w，并随服务回收');
  ok(boot.includes('export KD_SERVICE_MODE=command') && boot.includes('"$NODE" "$ROOT/tools/auto-config.js"') === false, '启动器只标记 command 模式，不跑取码');
  ok(boot.includes('if ! open "$URL"; then') && boot.includes('if command -v open >/dev/null 2>&1'), 'open 失败只提示，不改变服务状态');
  ok(bindCmd.includes('"$NODE" "$ROOT/tools/auto-config.js"') && bindCmd.includes('"$NODE" "$ROOT/tools/get-bind-code.js" --bind') && /exit "\$BIND"/.test(bindCmd), 'get-bind-code.command 用探测到的 NODE 运行两阶段并传播绑定退出码');
  ok(alias.includes('exec "$ROOT/get-bind-code.command" "$@"'), '中文别名安全 exec get-bind-code.command（路径加引号）');

  for (const [label, p] of [['PATH 优先', 'type -P node'], ['Homebrew arm64', '/opt/homebrew/bin/node'], ['Homebrew intel', '/usr/local/bin/node'], ['系统路径', '/usr/bin/node'], ['nvm 目录', '.nvm/versions/node/v*/bin/node'], ['版本>=18', '-lt 18'], ['按版本取最高', 'best_version'], ['引用路径调用', '"$p" -p']]) {
    ok(nodeLib.includes(p), 'node.sh 含 ' + label + '（' + p + '）');
  }
  ok(probe.includes('config.local.json') && probe.includes('config.example.json') && probe.includes('8787') && probe.includes('kd_port_in_use') && probe.includes('kd_http_ready'), 'probe.sh 按 server 端口优先级解析并探测占用/就绪');

  ok(run.includes('LOG_DIR="${KD_LOG_DIR:-$HOME/Library/Logs/auto-run-checkin}"') && run.includes('LOG_MAX_BYTES="${KD_LOG_MAX_BYTES:-5242880}"'), 'run-agent.sh 默认日志 ~/Library/Logs/auto-run-checkin，阈值 5242880 字节=5MiB');
  ok(run.includes('old="${file}.1"') && run.includes('mv -f "$file" "$old"') && run.includes('kd_rotating_writer "$LOG_FILE" "$LOG_MAX_BYTES"'), 'run-agent.sh 轮转：只保留一个 .1 旧文件并持续写新 agent.log');
  ok(run.includes('if kd_port_in_use "$PORT"; then') && run.includes('export KD_SERVICE_MODE=launchd'), 'run-agent.sh 检测端口占用并标记 launchd 模式');
  ok(run.includes('if [ "${KD_CAFFEINATE:-0}" = "1" ]; then') && run.includes('caffeinate -i -w "$SERVER_PID" &') && run.includes("trap 'on_signal TERM 143' TERM"), 'run-agent.sh 可选 caffeinate、TERM 转发并回收');
  ok(install.includes('chmod 600 "$TMP_PLIST"') && install.includes('chmod 600 "$PLIST"') && install.includes('plutil -lint') && install.includes('launchctl bootstrap "$DOMAIN" "$PLIST"') && install.includes('launchctl bootout "$DOMAIN/$LABEL"'), 'install-agent.sh: 600 权限、plutil -lint、bootout 旧 job 后 bootstrap');
  ok(install.includes('--node-bin "$NODE"') && install.includes('--caffeinate "$CAFFEINATE"') && install.indexOf('kd_require_node') < install.indexOf('--node-bin "$NODE"'), 'install-agent.sh 先探测 Node 再把其绝对路径写入 plist');
  ok(uninstall.includes('launchctl bootout "$DOMAIN/$LABEL"') && uninstall.includes('rm -f "$PLIST"') && uninstall.includes('--purge-logs') && uninstall.includes('--purge-state') && uninstall.includes('--purge-config'), 'uninstall-agent.sh 默认只卸载/删 plist，数据删除仅显式选项');
  ok(uninstall.indexOf('if [ "$PURGE_STATE" = "1" ]') < uninstall.indexOf('rm -f "$ROOT/state.json"') && uninstall.indexOf('if [ "$PURGE_CONFIG" = "1" ]') < uninstall.indexOf('rm -f "$ROOT/config.local.json"'), 'state/config 删除受显式选项保护');
}

// ---------- H. bash -n（只有找得到可用 bash 时） ----------
function findBash() {
  const candidates = [];
  if (process.env.KD_BASH) candidates.push(process.env.KD_BASH);
  if (process.platform === 'darwin') candidates.push('/bin/bash');
  candidates.push('bash');
  if (process.platform === 'win32') {
    candidates.push('C:/Program Files/Git/bin/bash.exe', 'C:/Program Files/Git/usr/bin/bash.exe', 'C:/Program Files (x86)/Git/bin/bash.exe',
      'E:/Git/Git/bin/bash.exe', 'E:/Git/Git/usr/bin/bash.exe', 'C:/Windows/System32/bash.exe');
  }
  let last = '';
  for (const c of candidates) {
    try {
      const r = spawnSync(c, ['--version'], { encoding: 'utf8', timeout: 5000 });
      if (r.status === 0 && /GNU bash/i.test(String(r.stdout || ''))) return { bin: c };
      last = String(r.stderr || r.error && r.error.message || '').trim().split('\n')[0] || ('exit ' + r.status);
    } catch (e) { last = e.message; }
  }
  return { bin: null, reason: last || '未安装' };
}
function testBash() {
  console.log('[H] bash -n' + (process.platform === 'win32' ? '（Windows 主机有可用 bash 时）' : ''));
  const found = findBash();
  if (!found.bin) {
    const msg = 'bash -n（Windows 主机未找到可用的 bash：' + found.reason + '；Git Bash 若存在但启动报 Win32 error 5，属于当前 sandbox 限制）';
    skips.push(msg); console.log('  - 跳过：' + msg); return null;
  }
  console.log('  使用 bash: ' + found.bin);
  const scripts = collectMacScripts();
  for (const rel of scripts) {
    const r = spawnSync(found.bin, ['-n', path.join(ROOT, rel)], { encoding: 'utf8', timeout: 15000 });
    ok(r.status === 0 && !r.stderr, 'bash -n ' + rel, (r.stderr || '') + (r.stdout || ''));
  }
  // 仅在真实 POSIX 主机跑依赖 /bin/sh、chmod、PATH 的共享 Node 探测与 bash 3.2 运行时回归测试。
  if (process.platform !== 'win32') {
    const runtimeBash = fs.existsSync('/bin/bash') ? '/bin/bash' : found.bin;
    const tmp = tmpDir('kd-mac-node-probe-');
    try {
      const binDir = path.join(tmp, '目录 with space', 'bin');
      const fakeHome = path.join(tmp, 'home with space');
      fs.mkdirSync(binDir, { recursive: true }); fs.mkdirSync(fakeHome, { recursive: true });
      const fakeNode = path.join(binDir, 'node'); const fakeOld = path.join(binDir, 'old');
      fs.writeFileSync(fakeNode, "#!/bin/sh\nif [ \"$1\" = \"-p\" ]; then printf '20 11 1\\n'; exit 0; fi\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(fakeOld, "#!/bin/sh\nif [ \"$1\" = \"-p\" ]; then printf '16 4 0\\n'; exit 0; fi\nexit 0\n", { mode: 0o755 });
      fs.chmodSync(fakeNode, 0o755); fs.chmodSync(fakeOld, 0o755);
      const script = '. "$1/lib/node.sh"\nPATH="$2:$PATH"; HOME="$3"; export PATH HOME\nkd_find_node || exit 7\nprintf "%s\\n%s\\n" "$KD_NODE_BIN" "$KD_NODE_VERSION"\n';
      const r = spawnSync(found.bin, ['--noprofile', '--norc', '-c', script, 'kd-test', PACK, binDir, fakeHome], { encoding: 'utf8', timeout: 15000 });
      const lines = String(r.stdout || '').trim().split('\n');
      ok(r.status === 0 && lines[0] === fakeNode && lines[1] === '20.11.1', '共享 node.sh：PATH 优先，含空格/中文/伪造 >=18 路径被正确引用选中', r.status + ' ' + r.stdout + ' ' + r.stderr);
      const scriptOld = '. "$1/lib/node.sh"\nif kd_node_accept "$2"; then exit 3; fi\nprintf "%s\\n" "$KD_NODE_OLD_VERSION"\n';
      const r2 = spawnSync(found.bin, ['--noprofile', '--norc', '-c', scriptOld, 'kd-test', PACK, fakeOld], { encoding: 'utf8', timeout: 15000 });
      ok(r2.status === 0 && String(r2.stdout || '').trim() === '16.4.0', '共享 node.sh：Node 16 被判定 <18 并记录旧版本', r2.status + ' ' + r2.stdout + ' ' + r2.stderr);
      const probeRoot = path.join(tmp, 'config root 空格 & 中文'); fs.mkdirSync(probeRoot, { recursive: true });
      fs.writeFileSync(path.join(probeRoot, 'config.local.json'), '{"port": 19321}', 'utf8');
      const scriptProbe = '. "$1/lib/node.sh"\n. "$1/lib/probe.sh"\nKD_NODE_BIN="$2"\nunset PORT\nkd_resolve_port "$3"\n';
      const r3 = spawnSync(found.bin, ['--noprofile', '--norc', '-c', scriptProbe, 'kd-test', PACK, process.execPath, probeRoot], { encoding: 'utf8', timeout: 15000 });
      ok(r3.status === 0 && String(r3.stdout || '').trim() === '19321', '共享 probe.sh：按 config.local.json 解析端口（不碰真实配置）', r3.status + ' ' + r3.stdout + ' ' + r3.stderr);

      // (a) macOS /bin/bash 3.2 UTF-8 变量边界：${STATUS}）必须输出准确退出码与合法 UTF-8 ）（ef bc 89）
      const rUtf8 = spawnSync(runtimeBash, ['--noprofile', '--norc', '-c', 'STATUS=42; printf "退出码 %s\\n" "${STATUS}）"'], {
        timeout: 15000,
        env: Object.assign({}, process.env, { LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8' }),
      });
      const rawOut = Buffer.isBuffer(rUtf8.stdout) ? rUtf8.stdout : Buffer.from(rUtf8.stdout || '');
      const expectedSeq = Buffer.from([0x34, 0x32, 0xef, 0xbc, 0x89]); // "42）"
      const utf8Text = rawOut.toString('utf8');
      ok(rUtf8.status === 0 && rawOut.includes(expectedSeq) && utf8Text.trim() === '退出码 42）' && !utf8Text.includes('\ufffd'),
        'bash 运行时 UTF-8 回归：${STATUS}）输出准确退出码 42 与合法 UTF-8 字节 ef bc 89',
        'status=' + rUtf8.status + ' hex=' + rawOut.toString('hex'));

      // (b) 含空格与中文的临时目录内通过相对路径调用 取绑定码并绑定.command：ROOT 解析无路径翻倍并原样转发参数
      const aliasParent = path.join(tmp, 'alias parent 空格');
      const aliasSubName = '校园跑 空格 目录';
      const aliasDir = path.join(aliasParent, aliasSubName);
      fs.mkdirSync(aliasDir, { recursive: true });
      const aliasCopy = path.join(aliasDir, '取绑定码并绑定.command');
      const fakeBindCmd = path.join(aliasDir, 'get-bind-code.command');
      fs.copyFileSync(path.join(ROOT, '取绑定码并绑定.command'), aliasCopy);
      fs.chmodSync(aliasCopy, 0o755);
      fs.writeFileSync(fakeBindCmd, '#!/bin/bash\nprintf "%s\\n" "$0"\nprintf "ARGC=%s\\n" "$#"\nfor a in "$@"; do printf "ARG=%s\\n" "$a"; done\n', { mode: 0o755 });
      fs.chmodSync(fakeBindCmd, 0o755);
      const expectedBindPath = path.join(fs.realpathSync(aliasDir), 'get-bind-code.command');

      for (const [label, cwd, relScript, extraEnv] of [
        ['相对子目录路径调用', aliasParent, aliasSubName + '/取绑定码并绑定.command', {}],
        ['设置 CDPATH=. 时相对路径调用不翻倍', aliasParent, aliasSubName + '/取绑定码并绑定.command', { CDPATH: '.' }],
        ['当前目录 ./ 相对路径调用', aliasDir, './取绑定码并绑定.command', { CDPATH: '.' }],
      ]) {
        const rAlias = spawnSync(runtimeBash, ['--noprofile', '--norc', relScript, '--flag', '参数 with space'], {
          cwd,
          encoding: 'utf8',
          timeout: 15000,
          env: Object.assign({}, process.env, extraEnv),
        });
        const outLines = String(rAlias.stdout || '').replace(/\n$/, '').split('\n');
        ok(
          rAlias.status === 0
            && outLines[0] === expectedBindPath
            && outLines[1] === 'ARGC=2'
            && outLines[2] === 'ARG=--flag'
            && outLines[3] === 'ARG=参数 with space',
          '取绑定码并绑定.command（含空格/中文目录，' + label + '）正确解析 ROOT 并转发参数',
          'status=' + rAlias.status + ' out=' + JSON.stringify(outLines) + ' err=' + String(rAlias.stderr || ''),
        );
      }
    } finally { rmDir(tmp); }
  }
  return found.bin;
}

(async () => {
  await testTerminator();
  await testStreamScanStateMachine();
  await testStreamScan();
  await testHints();
  testDiagnose();
  await testPlist();
  testScripts();
  testBash();
  console.log('\nmacOS 外壳/U01/U02/U06 自检：' + pass + ' 通过 / ' + fail + ' 失败 / ' + skips.length + ' 项跳过');
  if (skips.length) for (const s of skips) console.log('  [待真机/环境验证] ' + s);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('自检异常：', e && e.stack || e); process.exit(1); });
