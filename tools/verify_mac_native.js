// macOS 取码后端（U01 子进程清理 + U05 原生 helper 开关）跨平台自检。
// 不读真实微信、不弹密码、不依赖 macOS：全部用纯函数 / mock spawn / 临时 fixture。
// 真实 POSIX 进程树测试只在非 win32 上跑；Windows 上明确标记 SKIP（Git Bash 的 Node 仍是 win32）。
//
// 覆盖面：
//   1. tools/scan-contract.js 常量与 mac-scan 导出一致、预算关系正确
//   2. --backend / KD_MAC_SCAN_BACKEND 优先级、默认值、非法值
//   3. helper -q stdout 的严格 Base64 → UTF-8 → JSON → t/d/f 校验
//   4. 固定 SHA-256 校验（相符/不符/未固定/缺文件/不可执行）与发布清单解析
//   5. AppleScript + POSIX sh 引号往返（空格、单双引号、$、反引号、反斜杠、中文）
//   6. runManaged 正常退出清定时器、超时 TERM→宽限→KILL、子进程已退不再杀、spawn 失败
//   7. 后端选择/回退矩阵（磁盘、native、lldb、缺失/坏输出/取消/超时/权限/未找到）
//   8. elevatedScan 的 lldb 结果解析（JSON 命中、被拒后换进程、全拒、超时）
//   9. POSIX 真实 Node 进程树：超时杀整组含孙进程、忽略 SIGTERM 后 SIGKILL、真实 sh 引号
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { spawn, spawnSync } = require('child_process');
const mac = require('./mac-scan.js');
const contract = require('./scan-contract.js');
const { makeCard } = require('../card-core.js');

const FAKE_TOKEN = '11111111-2222-3333-4444-555555555555';   // check-secrets 的 ALLOW 占位
const FAKE_DEV = 'dev_aaaaaaaaaaaaaaaa';
const FAKE_FP = 'a1b2c3d4';
const FAKE_CODE = makeCard(FAKE_TOKEN, FAKE_DEV, FAKE_FP);
const FAKE_CODE_NO_FP = makeCard(FAKE_TOKEN, FAKE_DEV, '');

let pass = 0;
let fail = 0;
let skipped = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}
function skip(name, why) {
  skipped++;
  console.log('  - SKIP ' + name + (why ? ' — ' + why : ''));
}
function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function expectThrow(fn, wantCode, wantExit, name) {
  try {
    fn();
    ok(false, name, '没有抛错');
  } catch (e) {
    const codeOk = e && e.kdCode === wantCode;
    const exitOk = wantExit === undefined || (e && e.kdExit === wantExit);
    ok(codeOk && exitOk, name, 'got ' + ((e && e.kdCode) || '(none)') + '/' + (e && e.kdExit) + ' ' + (e && e.message));
  }
}
async function expectRejects(fn, wantCode, wantExit, name) {
  try {
    await (typeof fn === 'function' ? fn() : fn);
    ok(false, name, '没有抛错');
  } catch (e) {
    const codeOk = e && e.kdCode === wantCode;
    const exitOk = wantExit === undefined || (e && e.kdExit === wantExit);
    ok(codeOk && exitOk, name, 'got ' + ((e && e.kdCode) || '(none)') + '/' + (e && e.kdExit) + ' ' + (e && e.message));
  }
}

// 把 do shell script "…" with administrator privileges 里的 AppleScript 字符串字面量还原。
function appleString(script) {
  const prefix = 'do shell script "';
  const suffix = '" with administrator privileges';
  if (!script.startsWith(prefix) || !script.endsWith(suffix)) throw new Error('不是预期的 do shell script 脚本：' + script);
  const body = script.slice(prefix.length, script.length - suffix.length);
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '\\') {
      i++;
      if (i >= body.length) throw new Error('AppleScript 字符串以单个反斜杠结尾');
      out += body[i];
    } else if (c === '"') {
      throw new Error('AppleScript 字符串里有未转义的双引号');
    } else {
      out += c;
    }
  }
  return out;
}

// 解析 POSIX shell 的第一个单引号词（含 'a'\''b' 形式），返回 { word, rest }。只用于自检。
function unquoteFirstWord(cmd) {
  let out = '';
  let i = 0;
  if (cmd[0] !== "'") throw new Error('命令不是以单引号词开头：' + cmd);
  for (;;) {
    if (cmd[i] !== "'") throw new Error('期望单引号段：' + cmd.slice(i, i + 30));
    i++;
    while (i < cmd.length && cmd[i] !== "'") out += cmd[i++];
    if (i >= cmd.length) throw new Error('单引号没有闭合');
    i++; // closing '
    if (cmd[i] === '\\' && cmd[i + 1] === "'") { out += "'"; i += 2; continue; }
    break;
  }
  return { word: out, rest: cmd.slice(i) };
}

// 构造运行 osascript 的假 runCommand：按顺序返回预设响应（或函数）。
function recorder(responses) {
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const next = responses.shift();
    if (typeof next === 'function') return next(cmd, args, opts);
    if (!next) throw new Error('unexpected runCommand call #' + calls.length + ': ' + cmd);
    return Object.assign({ status: 0, stdout: '', stderr: '', timedOut: false, error: undefined }, next);
  };
  run.calls = calls;
  return run;
}

async function main() {
  // ---------- 1. 共享契约 ----------
  console.log('[1] scan-contract');
  {
    ok(contract.SCAN_TIMEOUT_MS === 300000, 'SCAN_TIMEOUT_MS = 300000', contract.SCAN_TIMEOUT_MS);
    ok(contract.ELEVATE_TIMEOUT_MS === 240000, 'ELEVATE_TIMEOUT_MS = 240000', contract.ELEVATE_TIMEOUT_MS);
    ok(contract.KILL_GRACE_MS === 1500, 'KILL_GRACE_MS = 1500', contract.KILL_GRACE_MS);
    ok(contract.SCAN_TIMEOUT_MS > contract.ELEVATE_TIMEOUT_MS + contract.KILL_GRACE_MS,
      '父侧总预算 > 一次提权等待 + 宽限');
    ok(contract.SCAN_TIMEOUT_MS - contract.ELEVATE_TIMEOUT_MS - contract.KILL_GRACE_MS >= 30000,
      '留有余量给磁盘/native 回退/启动');
    ok(mac.SCAN_TIMEOUT_MS === contract.SCAN_TIMEOUT_MS
      && mac.ELEVATE_TIMEOUT_MS === contract.ELEVATE_TIMEOUT_MS
      && mac.KILL_GRACE_MS === contract.KILL_GRACE_MS,
      'mac-scan 与 scan-contract 使用同一组常量');
    ok(mac.DEFAULT_BACKEND === 'auto' && Array.isArray(mac.BACKENDS)
      && mac.BACKENDS.join(',') === 'auto,native,lldb', '默认后端 auto，支持 auto|native|lldb');
    ok(mac.PID_SCAN_TIMEOUT_MS === 60000, '单进程 lldb 超时仍为 60s');
  }

  // ---------- 2. 后端选择 ----------
  console.log('[2] backend selection');
  {
    ok(mac.resolveBackend({ env: {} }) === 'auto', '无配置 → auto');
    ok(mac.resolveBackend({ env: { KD_MAC_SCAN_BACKEND: '' } }) === 'auto', '空 env → auto');
    ok(mac.resolveBackend({ env: { KD_MAC_SCAN_BACKEND: 'native' } }) === 'native', 'env native');
    ok(mac.resolveBackend({ env: { KD_MAC_SCAN_BACKEND: ' LLDB ' } }) === 'lldb', 'env 大小写/空白容错');
    ok(mac.resolveBackend({ env: { KD_MAC_SCAN_BACKEND: 'native' }, argv: ['--backend', 'lldb'] }) === 'lldb',
      '--backend 覆盖 env');
    ok(mac.resolveBackend({ env: { KD_MAC_SCAN_BACKEND: 'lldb' }, argv: ['--backend=native'] }) === 'native',
      '--backend= 覆盖 env');
    ok(mac.resolveBackend({ env: { KD_MAC_SCAN_BACKEND: 'native' }, argv: ['--backend', 'lldb'], backend: 'auto' }) === 'auto',
      '显式 opts.backend 覆盖 argv/env');
    ok(mac.resolveBackend({ env: {}, argv: ['--dry'] }) === 'auto', '无关参数不影响');
    ok(mac.resolveBackend({ env: {}, argv: ['--backend', 'native', '--backend', 'lldb'] }) === 'lldb',
      '重复 --backend 以后者为准');
    expectThrow(() => mac.resolveBackend({ env: { KD_MAC_SCAN_BACKEND: 'gpu' } }), 'BAD_BACKEND', 64, '非法 env → BAD_BACKEND/64');
    expectThrow(() => mac.resolveBackend({ env: {}, argv: ['--backend', 'gpu'] }), 'BAD_BACKEND', 64, '非法 argv → BAD_BACKEND/64');
    expectThrow(() => mac.resolveBackend({ env: {}, argv: ['--backend'] }), 'BAD_BACKEND', 64, '--backend 缺值 → BAD_BACKEND/64');
    expectThrow(() => mac.resolveBackend({ env: {}, argv: ['--backend='] }), 'BAD_BACKEND', undefined, '--backend= 空值 → 报错');
    // 既有错误码的 exit 不变
    const exits = { NO_WECHAT: 2, PERMISSION: 3, NO_CLT: 4, NOT_FOUND: 5, USER_CANCEL: 6,
      NATIVE_MISSING: 7, NATIVE_FAILED: 8, TIMEOUT: 124, BAD_BACKEND: 64 };
    for (const [code, exit] of Object.entries(exits)) {
      ok(mac.CODES[code] && mac.CODES[code].exit === exit, 'CODES.' + code + '.exit = ' + exit);
    }
  }

  // ---------- 3. helper stdout 严格校验 ----------
  console.log('[3] decodeNativeCode');
  {
    const good = mac.decodeNativeCode(FAKE_CODE + '\n');
    ok(good.t === FAKE_TOKEN && good.d === FAKE_DEV && good.f === FAKE_FP, '合法 Base64 → t/d/f');
    const noFp = mac.decodeNativeCode(FAKE_CODE_NO_FP + '\r\n');
    ok(noFp.f === '' && noFp.t === FAKE_TOKEN, '空 f 合法；尾随 CRLF 允许');
    const upper = mac.decodeNativeCode(makeCard(FAKE_TOKEN.toUpperCase(), FAKE_DEV, ''));
    ok(upper.t === FAKE_TOKEN.toUpperCase(), '十六进制 token 大写也接受（与原正则 /i 一致）');
    const invalids = [
      ['空输出', ''],
      ['只有空白', ' \n\t'],
      ['进度文字前缀', 'scanning… ' + FAKE_CODE],
      ['进度文字后缀', FAKE_CODE + ' done'],
      ['中间换行', FAKE_CODE.slice(0, 8) + '\n' + FAKE_CODE.slice(8)],
      ['非法 Base64 字符', FAKE_CODE.slice(0, -4) + '!!!!'],
      ['长度不是 4 的倍数', 'abc'],
      ['非规范填充', 'ab=='],
      ['解码后不是 JSON', Buffer.from('hello world', 'utf8').toString('base64')],
      ['解码后不是合法 UTF-8', Buffer.from([0xff, 0xfe, 0xfd]).toString('base64')],
      ['JSON 是数组', Buffer.from('[1,2]', 'utf8').toString('base64')],
      ['JSON 缺 t', Buffer.from(JSON.stringify({ d: FAKE_DEV, f: '' }), 'utf8').toString('base64')],
      ['JSON 缺 d', Buffer.from(JSON.stringify({ t: FAKE_TOKEN, f: '' }), 'utf8').toString('base64')],
      ['t 不是 UUID', Buffer.from(JSON.stringify({ t: 'not-a-uuid', d: FAKE_DEV, f: '' }), 'utf8').toString('base64')],
      ['d 不是 dev_ 形态', Buffer.from(JSON.stringify({ t: FAKE_TOKEN, d: 'dev_bad-dash', f: '' }), 'utf8').toString('base64')],
      ['f 非十六进制', Buffer.from(JSON.stringify({ t: FAKE_TOKEN, d: FAKE_DEV, f: 'zzzz' }), 'utf8').toString('base64')],
      ['f 是数字而非字符串', Buffer.from(JSON.stringify({ t: FAKE_TOKEN, d: FAKE_DEV, f: 123 }), 'utf8').toString('base64')],
      ['超长输出', 'A'.repeat(4100)],
    ];
    for (const [name, input] of invalids) {
      expectThrow(() => mac.decodeNativeCode(input), 'NATIVE_FAILED', 8, '拒绝：' + name);
    }
  }

  // ---------- 4. 固定哈希与发布清单 ----------
  console.log('[4] native file hash / manifest');
  const tmpHash = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-mac-native-'));
  try {
    const helper = path.join(tmpHash, 'helper fixture');
    fs.writeFileSync(helper, 'clean-room helper fixture bytes\n');
    const digest = crypto.createHash('sha256').update(fs.readFileSync(helper)).digest('hex');
    const vr = mac.verifyNativeFile(helper, digest, { platform: 'win32' });
    ok(vr.sha256 === digest && vr.path === helper, 'SHA-256 相符 → 通过');
    expectThrow(() => mac.verifyNativeFile(helper, '0'.repeat(64), { platform: 'win32' }), 'NATIVE_FAILED', 8, '哈希不符 → NATIVE_FAILED/8');
    expectThrow(() => mac.verifyNativeFile(helper, null, { platform: 'win32' }), 'NATIVE_MISSING', undefined, '哈希未固定(null) → NATIVE_MISSING');
    expectThrow(() => mac.verifyNativeFile(helper, 'not-a-hash', { platform: 'win32' }), 'NATIVE_MISSING', undefined, '哈希格式非法 → NATIVE_MISSING');
    expectThrow(() => mac.verifyNativeFile(path.join(tmpHash, 'no-such'), digest, { platform: 'win32' }), 'NATIVE_MISSING', undefined, 'helper 不存在 → NATIVE_MISSING');
    expectThrow(() => mac.verifyNativeFile(tmpHash, digest, { platform: 'win32' }), 'NATIVE_MISSING', undefined, '路径是目录 → NATIVE_MISSING');
    if (process.platform !== 'win32') {
      const noExec = path.join(tmpHash, 'noexec');
      fs.writeFileSync(noExec, 'x');
      fs.chmodSync(noExec, 0o644);
      const d2 = crypto.createHash('sha256').update(fs.readFileSync(noExec)).digest('hex');
      expectThrow(() => mac.verifyNativeFile(noExec, d2, { platform: process.platform }), 'NATIVE_MISSING', undefined, 'POSIX 无执行位 → NATIVE_MISSING');
    }

    // manifest：path 相对清单目录，sha256 为固定值
    const binDir = path.join(tmpHash, 'bin dir');
    fs.mkdirSync(binDir, { recursive: true });
    const relPath = 'bin dir/kudong helper';
    const helper2 = path.join(tmpHash, relPath);
    fs.writeFileSync(helper2, 'manifest helper bytes');
    const digest2 = crypto.createHash('sha256').update(fs.readFileSync(helper2)).digest('hex');
    const manifestPath = path.join(tmpHash, 'checksums.json');
    const writeManifest = (obj) => fs.writeFileSync(manifestPath, JSON.stringify(obj));
    writeManifest({ schema: 1, default: 'universal', assets: { universal: { path: relPath, sha256: digest2, archs: ['arm64', 'x86_64'] } } });
    const resolved = mac.resolveNativeBinary({ env: {}, manifestPath, platform: 'win32' });
    ok(resolved.path === helper2 && resolved.sha256 === digest2 && resolved.dev === false && resolved.asset === 'universal',
      '发布清单 universal 资产路径/哈希解析成功');
    writeManifest({ schema: 1, default: 'universal', assets: { universal: { path: relPath, sha256: null } } });
    expectThrow(() => mac.resolveNativeBinary({ env: {}, manifestPath, platform: 'win32' }), 'NATIVE_MISSING', undefined, '清单 sha256 为 null → NATIVE_MISSING（不执行）');
    writeManifest({ schema: 1, default: 'universal', assets: { universal: { path: relPath, sha256: digest } } });
    expectThrow(() => mac.resolveNativeBinary({ env: {}, manifestPath, platform: 'win32' }), 'NATIVE_FAILED', 8, '清单哈希不符 → NATIVE_FAILED（不执行）');
    expectThrow(() => mac.resolveNativeBinary({ env: {}, manifestPath: path.join(tmpHash, 'missing.json'), platform: 'win32' }), 'NATIVE_MISSING', undefined, '清单不存在 → NATIVE_MISSING');
    writeManifest({ schema: 1, default: 'universal', assets: {} });
    expectThrow(() => mac.resolveNativeBinary({ env: {}, manifestPath, platform: 'win32' }), 'NATIVE_MISSING', undefined, '清单缺默认资产 → NATIVE_MISSING');

    // 开发 PoC：KD_MAC_NATIVE_BIN 绕过 manifest；可选用 KD_MAC_NATIVE_SHA256 固定
    const dev = mac.resolveNativeBinary({ env: { KD_MAC_NATIVE_BIN: helper2 }, platform: 'win32' });
    ok(dev.dev === true && dev.path === helper2 && dev.sha256 === null, 'KD_MAC_NATIVE_BIN 开发 PoC 可免 manifest');
    const devPinned = mac.resolveNativeBinary({ env: { KD_MAC_NATIVE_BIN: helper2, KD_MAC_NATIVE_SHA256: digest2 }, platform: 'win32' });
    ok(devPinned.dev === true && devPinned.sha256 === digest2, 'KD_MAC_NATIVE_BIN + KD_MAC_NATIVE_SHA256 相符');
    expectThrow(() => mac.resolveNativeBinary({ env: { KD_MAC_NATIVE_BIN: helper2, KD_MAC_NATIVE_SHA256: '0'.repeat(64) }, platform: 'win32' }),
      'NATIVE_FAILED', 8, 'KD_MAC_NATIVE_SHA256 不符 → NATIVE_FAILED');
    expectThrow(() => mac.resolveNativeBinary({ env: { KD_MAC_NATIVE_BIN: helper2, KD_MAC_NATIVE_SHA256: 'xyz' }, platform: 'win32' }),
      'NATIVE_FAILED', 8, 'KD_MAC_NATIVE_SHA256 格式非法 → NATIVE_FAILED');
    expectThrow(() => mac.resolveNativeBinary({ env: { KD_MAC_NATIVE_BIN: path.join(tmpHash, 'nope') }, platform: 'win32' }),
      'NATIVE_MISSING', undefined, 'KD_MAC_NATIVE_BIN 不存在 → NATIVE_MISSING');
  } finally {
    fs.rmSync(tmpHash, { recursive: true, force: true });
  }
  {
    // 仓库内发布清单的形状（尚未构建时 sha256 为 null；构建后应回填 64 位 hex）
    const mf = JSON.parse(fs.readFileSync(mac.NATIVE_MANIFEST, 'utf8'));
    const u = mf.assets && mf.assets.universal;
    ok(mf.default === 'universal' && u && typeof u.path === 'string', 'native/macos/checksums.json 有 universal 资产');
    ok(u && (u.sha256 === null || /^[0-9a-f]{64}$/.test(String(u.sha256))), 'universal.sha256 为 null（待构建）或 64 位 hex');
    ok(u && path.resolve(path.dirname(mac.NATIVE_MANIFEST), u.path) === mac.NATIVE_DEFAULT_PATH,
      '默认 helper 路径 = native/macos/checksums.json 的 universal 路径');
  }

  // ---------- 5. 路径引号 ----------
  console.log('[5] path quoting');
  {
    ok(mac.shQuote("a b'c") === "'a b'\\''c'", 'shQuote 处理空格和单引号');
    ok(mac.asQuote('a\\b"c') === 'a\\\\b\\"c', 'asQuote 转义反斜杠和双引号');
    const ex = mac.elevatedArgv('/usr/local/bin/node', '/opt/My Repo/tools/mac-scan.js', ['--budget-ms', '55000']);
    const exCmd = appleString(ex[2]);
    ok(exCmd.includes("'/opt/My Repo/tools/mac-scan.js' --elevated '--budget-ms' '55000'"), 'elevatedArgv 额外参数也加引号');
    const TRICKY = ["/opt/My App", "酷动's", '"helper"', '$HOME', '`x`', '\\bin'].join('/');
    const argv = mac.nativeElevatedArgv(TRICKY, { timeoutMs: 55000 });
    ok(argv[0] === 'osascript' && argv[1] === '-e' && argv[2].includes('with administrator privileges'),
      'nativeElevatedArgv 走 osascript + administrator privileges');
    const shell = appleString(argv[2]);
    const parsed = unquoteFirstWord(shell);
    ok(parsed.word === TRICKY, '空格/单双引号/$/反引号/反斜杠/中文路径经 AppleScript+sh 往返', parsed.word);
    ok(parsed.rest.startsWith(' -q --timeout-ms 55000;'), 'helper 以 -q 调用并带自限时 --timeout-ms', parsed.rest.slice(0, 40));
    ok(shell.includes('KD_HELPER_RC=%s') && shell.includes('>&2') && shell.includes('exit $__kd_rc'),
      '失败时回传 helper 退出码且保留退出状态');
    const noTimeout = mac.nativeShellCommand('/x/helper', {});
    ok(!noTimeout.includes('--timeout-ms'), '无 timeoutMs 时不传 --timeout-ms');
    ok(mac.nativeShellCommand('/x/helper', { timeoutMs: 500 }).includes('--timeout-ms 1000'), '自限时下限 1000ms');
    ok(mac.elevatedArgv('/n', '/s').length === 3 && !mac.elevatedArgv('/n', '/s')[2].includes('--budget-ms'),
      'elevatedArgv 无额外参数时与旧调用完全一致');
  }

  // ---------- 6. runManaged mock 清理 ----------
  console.log('[6] runManaged (mock spawn)');
  class FakeChild extends EventEmitter {
    constructor(pid) {
      super();
      this.pid = pid;
      this.stdout = new PassThrough();
      this.stderr = new PassThrough();
    }
  }
  {
    let seenOpts = null;
    const killCalls = [];
    let child;
    const spawnImpl = (cmd, args, opts) => {
      seenOpts = opts;
      child = new FakeChild(4101);
      setTimeout(() => {
        child.stdout.write('hel');
        child.stdout.end('lo');
        child.stderr.end('oops');
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      }, 5);
      return child;
    };
    const r = await mac.runManaged('fake', ['a'], { platform: 'darwin', timeoutMs: 50, killGraceMs: 20, drainMs: 10,
      killWaitMs: 10, spawnImpl, killImpl: (pid, sig) => killCalls.push([pid, sig]) });
    ok(r.status === 0 && r.stdout === 'hello' && r.stderr === 'oops' && !r.timedOut, '正常退出：收集 stdout/stderr/status');
    ok(seenOpts && seenOpts.detached === true && seenOpts.stdio[0] === 'ignore', 'POSIX 默认 detached:true');
    ok(killCalls.length === 0, '正常退出不 kill');
    await delay(70);
    ok(killCalls.length === 0, '正常退出后定时器已清（超过原 timeout 仍无 kill）');
    ok(!mac.activeChildren.has(4101), '活动子进程表已清空');
  }
  {
    const killCalls = [];
    let child;
    const spawnImpl = () => { child = new FakeChild(4102); return child; };
    const killImpl = (pid, sig) => {
      killCalls.push([pid, sig]);
      if (sig === 'SIGKILL') {
        setTimeout(() => { child.emit('exit', null, 'SIGKILL'); child.emit('close', null, 'SIGKILL'); }, 2);
      }
    };
    const t0 = Date.now();
    const r = await mac.runManaged('fake', [], { platform: 'darwin', timeoutMs: 20, killGraceMs: 25, drainMs: 10,
      killWaitMs: 30, spawnImpl, killImpl });
    const elapsed = Date.now() - t0;
    ok(r.timedOut === true && r.status === null && r.signal === 'SIGKILL', '超时：timedOut，SIGKILL 后退出');
    ok(killCalls.length === 2 && killCalls[0][0] === -4102 && killCalls[0][1] === 'SIGTERM'
      && killCalls[1][0] === -4102 && killCalls[1][1] === 'SIGKILL', '超时：向 -pid 进程组先 SIGTERM，宽限后 SIGKILL', JSON.stringify(killCalls));
    ok(elapsed >= 40, 'SIGKILL 在宽限期之后才发', elapsed + 'ms');
    ok(!mac.activeChildren.has(4102), '超时清理后活动表已删除');
  }
  {
    const killCalls = [];
    let child;
    const spawnImpl = () => { child = new FakeChild(4103); return child; };
    const killImpl = (pid, sig) => {
      killCalls.push([pid, sig]);
      if (sig === 'SIGTERM') setTimeout(() => { child.emit('exit', null, 'SIGTERM'); child.emit('close', null, 'SIGTERM'); }, 2);
    };
    const r = await mac.runManaged('fake', [], { platform: 'darwin', timeoutMs: 20, killGraceMs: 200, drainMs: 10,
      killWaitMs: 30, spawnImpl, killImpl });
    await delay(30);
    ok(r.timedOut === true && r.signal === 'SIGTERM', '响应 SIGTERM 的子树：按 TERM 退出');
    ok(killCalls.length === 1 && killCalls[0][0] === -4103 && killCalls[0][1] === 'SIGTERM',
      '子进程已退后不再补发 SIGKILL（定时器已清）', JSON.stringify(killCalls));
  }
  {
    const killCalls = [];
    let child;
    const spawnImpl = () => {
      child = new FakeChild(4104);
      setTimeout(() => child.emit('exit', 0, null), 5);   // 故意不发 close（模拟管道被孙进程占住）
      return child;
    };
    const t0 = Date.now();
    const r = await mac.runManaged('fake', [], { platform: 'darwin', timeoutMs: 100, killGraceMs: 20, drainMs: 15,
      spawnImpl, killImpl: (pid, sig) => killCalls.push([pid, sig]) });
    ok(r.status === 0 && !r.timedOut && Date.now() - t0 < 80, 'exit 后 close 未到时靠 drain 兜底完成');
    ok(killCalls.length === 0 && !mac.activeChildren.has(4104), 'drain 路径不 kill，也清活动表');
  }
  {
    const killCalls = [];
    const err = Object.assign(new Error('spawn fake ENOENT'), { code: 'ENOENT' });
    const spawnImpl = () => { const c = new FakeChild(4105); setImmediate(() => c.emit('error', err)); return c; };
    const r = await mac.runManaged('fake', [], { platform: 'darwin', timeoutMs: 80, killGraceMs: 20,
      spawnImpl, killImpl: (pid, sig) => killCalls.push([pid, sig]) });
    ok(r.error === err && r.status === null && !r.timedOut && killCalls.length === 0, 'spawn error 作为结果返回，不 kill');
    await delay(100);
    ok(killCalls.length === 0 && !mac.activeChildren.has(4105), 'spawn error 后定时器/活动表已清');
  }
  {
    const err = Object.assign(new Error('spawn sync throw'), { code: 'EACCES' });
    const r = await mac.runManaged('fake', [], { spawnImpl: () => { throw err; }, timeoutMs: 50 });
    ok(r.error === err && r.status === null && r.stdout === '' && !r.timedOut, 'spawn 同步抛错也转为结果');
  }
  {
    const calls = [];
    const kill = (pid, sig) => { calls.push([pid, sig]); };
    ok(mac.safeKill(4321, 'SIGTERM', { platform: 'darwin', kill }) === true, 'safeKill POSIX 成功');
    ok(calls.length === 1 && calls[0][0] === -4321 && calls[0][1] === 'SIGTERM', 'POSIX 发 -pid');
    calls.length = 0;
    ok(mac.safeKill(4321, 'SIGKILL', { platform: 'win32', kill }) === true && calls[0][0] === 4321 && calls[0][1] === 'SIGKILL', 'win32 发正 pid');
    calls.length = 0;
    ok(mac.safeKill(4321, 'SIGTERM', { platform: 'darwin', group: false, kill }) === true && calls[0][0] === 4321, 'group:false 发正 pid');
    ok(mac.safeKill(1, 'SIGTERM', { kill }) === false && mac.safeKill(0, 'SIGTERM', { kill }) === false
      && mac.safeKill(-5, 'SIGTERM', { kill }) === false && mac.safeKill(process.pid, 'SIGTERM', { kill }) === false
      && mac.safeKill('abc', 'SIGTERM', { kill }) === false, 'safeKill 拒绝 pid<=1、负数、自己、非数字');
    ok(mac.safeKill(4321, 'SIGHUP', { kill }) === false, 'safeKill 只接受 SIGTERM/SIGKILL');
    ok(mac.safeKill(4321, 'SIGTERM', { platform: 'darwin', kill: () => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); } }) === false,
      'safeKill 对 ESRCH 静默返回 false');
    const fb = [];
    mac.safeKill(4321, 'SIGTERM', { platform: 'darwin', kill: (pid, sig) => { if (pid < 0) throw new Error('ESRCH'); fb.push([pid, sig]); } });
    ok(fb.length === 1 && fb[0][0] === 4321, '组 kill 失败时退回直接 kill(pid)');
  }

  // ---------- 7. 后端编排 / 回退 ----------
  console.log('[7] backend orchestration / fallback');
  const tmpOrch = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-mac-orch-'));
  const emptyDir = path.join(tmpOrch, 'empty');
  const diskHitDir = path.join(tmpOrch, 'disk-hit');
  fs.mkdirSync(emptyDir, { recursive: true });
  fs.mkdirSync(diskHitDir, { recursive: true });
  fs.writeFileSync(path.join(diskHitDir, 'storage'), 'noise sunshine-run: ' + FAKE_TOKEN
    + '\nsunshine-run-device-id: ' + FAKE_DEV + '\nsunshine-run-device-fp: ' + FAKE_FP + '\n');
  const fixtureHelper = path.join(tmpOrch, 'helper bin');
  fs.writeFileSync(fixtureHelper, '#!/bin/sh\n');
  try { fs.chmodSync(fixtureHelper, 0o755); } catch { /* Windows 不需要 */ }
  const lldbHooks = { lldbPathFn: () => '/fake/lldb', findProcsFn: () => [{ pid: 4242, name: 'Weixin', rss: 1 }] };
  const lldbJson = JSON.stringify({ t: FAKE_TOKEN, d: FAKE_DEV, f: '' }) + '\n';
  const envNative = (extra) => Object.assign({ KD_MAC_NATIVE_BIN: fixtureHelper }, extra || {});
  const noLldb = { lldbPathFn: () => null, findProcsFn: () => [{ pid: 1 }] };

  try {
    // 磁盘优先
    {
      const run = recorder([]);
      const r = await mac.readCredsMac({ bases: [diskHitDir], env: { KD_MAC_SCAN_BACKEND: 'native' }, runCommand: run });
      ok(r.source === 'disk' && r.t === FAKE_TOKEN && r.d === FAKE_DEV && r.f === FAKE_FP, '磁盘命中直接返回 source=disk');
      ok(run.calls.length === 0, '磁盘命中不调用任何提权后端');
    }
    {
      const run = recorder([]);
      await expectRejects(() => mac.readCredsMac({ bases: [emptyDir], diskOnly: true, env: {}, runCommand: run }),
        'NOT_FOUND', 5, '--dry 未命中 → NOT_FOUND/5');
      ok(run.calls.length === 0, '--dry 不弹密码');
    }
    // 显式 native
    {
      const run = recorder([{ status: 0, stdout: FAKE_CODE + '\n' }]);
      const r = await mac.readCredsMac({ bases: [emptyDir], env: envNative({ KD_MAC_SCAN_BACKEND: 'native' }), runCommand: run });
      ok(r.t === FAKE_TOKEN && r.d === FAKE_DEV && r.f === FAKE_FP && r.source === 'native', 'native 成功 → {t,d,f,source:native}');
      ok(run.calls.length === 1 && run.calls[0].cmd === 'osascript', 'native 只调用一次 osascript');
      const shell = appleString(run.calls[0].args[1]);
      ok(unquoteFirstWord(shell).word === path.resolve(fixtureHelper), 'native 执行的是 KD_MAC_NATIVE_BIN 指定的 helper');
      ok(unquoteFirstWord(shell).rest.startsWith(' -q --timeout-ms '), 'native 用 -q 且传自限时');
      ok(run.calls[0].opts.timeoutMs > 0 && run.calls[0].opts.timeoutMs <= contract.ELEVATE_TIMEOUT_MS,
        'native 等待超时 ≤ ELEVATE_TIMEOUT_MS', run.calls[0].opts.timeoutMs);
    }
    // 显式 lldb（即使 env 指向可用 native helper 也不调用）
    {
      const run = recorder([{ status: 0, stdout: lldbJson }]);
      const r = await mac.readCredsMac({ bases: [emptyDir], env: envNative({ KD_MAC_SCAN_BACKEND: 'lldb' }), runCommand: run, ...lldbHooks });
      ok(r.source === 'lldb' && r.t === FAKE_TOKEN && r.d === FAKE_DEV && r.f === '', 'lldb 成功解析提权 JSON stdout → source=lldb（修复旧 grabPrefixed 误判）');
      ok(run.calls.length === 1 && run.calls[0].cmd === 'osascript', '显式 lldb 只调用一次 osascript');
      const shell = appleString(run.calls[0].args[1]);
      ok(shell.includes("--elevated") && shell.includes("--budget-ms") && !shell.includes(path.resolve(fixtureHelper)),
        'lldb 走 node mac-scan.js --elevated --budget-ms，不碰 native');
    }
    // CLI --backend 覆盖 env
    {
      const run = recorder([{ status: 0, stdout: lldbJson }]);
      const r = await mac.readCredsMac({ bases: [emptyDir], env: envNative({ KD_MAC_SCAN_BACKEND: 'native' }),
        argv: ['--backend', 'lldb'], runCommand: run, ...lldbHooks });
      ok(r.source === 'lldb' && run.calls.length === 1, '--backend lldb 覆盖 KD_MAC_SCAN_BACKEND=native');
    }
    // auto：native 成功优先
    {
      const run = recorder([{ status: 0, stdout: FAKE_CODE }]);
      const r = await mac.readCredsMac({ bases: [emptyDir], env: envNative(), runCommand: run, ...lldbHooks });
      ok(r.source === 'native' && run.calls.length === 1, 'auto：native 成功即返回，不再走 lldb');
    }
    // auto：native 未构建（manifest 缺失）→ lldb
    {
      const run = recorder([{ status: 0, stdout: lldbJson }]);
      const r = await mac.readCredsMac({ bases: [emptyDir], env: {}, manifestPath: path.join(tmpOrch, 'no-manifest.json'),
        runCommand: run, ...lldbHooks });
      ok(r.source === 'lldb' && run.calls.length === 1, 'auto：native 不可用 → 直接回退 lldb');
      ok(appleString(run.calls[0].args[1]).includes('--elevated'), '回退调用的是提权 lldb');
    }
    // auto：native 哈希不符（固定清单错误）→ 不执行坏 helper，回退 lldb
    {
      const run = recorder([{ status: 0, stdout: lldbJson }]);
      const r = await mac.readCredsMac({ bases: [emptyDir],
        env: envNative({ KD_MAC_NATIVE_SHA256: '0'.repeat(64) }), runCommand: run, ...lldbHooks });
      ok(r.source === 'lldb' && run.calls.length === 1, 'auto：native 哈希不符 → 回退 lldb（未执行被篡改 helper）');
      ok(appleString(run.calls[0].args[1]).includes('--elevated'), '哈希不符时第一次调用已经是 lldb');
    }
    // auto：native 输出非 Base64 → 回退 lldb
    {
      const run = recorder([{ status: 0, stdout: 'not-base64!' }, { status: 0, stdout: lldbJson }]);
      const r = await mac.readCredsMac({ bases: [emptyDir], env: envNative(), runCommand: run, ...lldbHooks });
      ok(r.source === 'lldb' && run.calls.length === 2, 'auto：native stdout 无效 → 回退 lldb 成功');
      ok(unquoteFirstWord(appleString(run.calls[0].args[1])).rest.startsWith(' -q'), '第一次是 native，第二次是 lldb');
      ok(appleString(run.calls[1].args[1]).includes('--elevated'), '第二次是 lldb');
    }
    // auto：native 权限拒绝（marker）→ 回退 lldb
    {
      const run = recorder([{ status: 1, stderr: 'execution error\nKD_TOKEN_ERROR=PERMISSION\nKD_HELPER_RC=3\n' }, { status: 0, stdout: lldbJson }]);
      const r = await mac.readCredsMac({ bases: [emptyDir], env: envNative(), runCommand: run, ...lldbHooks });
      ok(r.source === 'lldb' && run.calls.length === 2, 'auto：native PERMISSION → 回退 lldb');
    }
    // auto：native 没找到微信 → 回退 lldb
    {
      const run = recorder([{ status: 1, stderr: 'KD_TOKEN_ERROR=NO_WECHAT\nKD_HELPER_RC=2\n' }, { status: 0, stdout: lldbJson }]);
      const r = await mac.readCredsMac({ bases: [emptyDir], env: envNative(), runCommand: run, ...lldbHooks });
      ok(r.source === 'lldb' && run.calls.length === 2, 'auto：native NO_WECHAT → 回退 lldb');
    }
    // auto：native 未找到凭据 → 回退 lldb
    {
      const run = recorder([{ status: 1, stderr: 'KD_TOKEN_ERROR=NOT_FOUND\nKD_HELPER_RC=5\n' }, { status: 0, stdout: lldbJson }]);
      const r = await mac.readCredsMac({ bases: [emptyDir], env: envNative(), runCommand: run, ...lldbHooks });
      ok(r.source === 'lldb' && run.calls.length === 2, 'auto：native NOT_FOUND → 回退 lldb');
    }
    // auto：native 用户取消 → 不二次弹窗
    {
      const run = recorder([{ status: 1, stderr: 'execution error: User canceled. (-128)\n' }]);
      await expectRejects(() => mac.readCredsMac({ bases: [emptyDir], env: envNative(), runCommand: run, ...lldbHooks }),
        'USER_CANCEL', 6, 'auto：native USER_CANCEL → USER_CANCEL/6');
      ok(run.calls.length === 1, 'native 取消后不回退 lldb（避免二次弹窗）');
    }
    // auto：native 超时 → 不二次弹窗
    {
      const run = recorder([{ timedOut: true, status: null, stdout: '', stderr: '' }]);
      await expectRejects(() => mac.readCredsMac({ bases: [emptyDir], env: envNative(), runCommand: run, ...lldbHooks }),
        'TIMEOUT', 124, 'auto：native 超时 → TIMEOUT/124');
      ok(run.calls.length === 1, 'native 超时后不回退 lldb');
    }
    // auto：native 诊断 + lldb 未安装 → 保留 native 的真实错误码
    {
      const run = recorder([{ status: 1, stderr: 'KD_TOKEN_ERROR=NOT_FOUND\nKD_HELPER_RC=5\n' }]);
      await expectRejects(() => mac.readCredsMac({ bases: [emptyDir], env: envNative(), runCommand: run, ...noLldb }),
        'NOT_FOUND', 5, 'auto：native NOT_FOUND 且 lldb 未装 → 保留 NOT_FOUND/5');
      ok(run.calls.length === 1, '只调用 native');
    }
    // auto：native 只是未构建 + lldb 未安装 → 原来的 NO_CLT
    {
      const run = recorder([]);
      await expectRejects(() => mac.readCredsMac({ bases: [emptyDir], env: {}, manifestPath: path.join(tmpOrch, 'no-manifest.json'),
        runCommand: run, ...noLldb }), 'NO_CLT', 4, 'auto：native 不可用且 lldb 未装 → NO_CLT/4');
      ok(run.calls.length === 0, '两后端都不可用时没有提权调用');
    }
    // 显式 native 缺失 / 哈希不符
    {
      const run = recorder([]);
      await expectRejects(() => mac.readCredsMac({ bases: [emptyDir],
        env: { KD_MAC_NATIVE_BIN: path.join(tmpOrch, 'missing helper'), KD_MAC_SCAN_BACKEND: 'native' }, runCommand: run }),
        'NATIVE_MISSING', 7, '显式 native 缺 helper → NATIVE_MISSING/7');
      ok(run.calls.length === 0, '显式 native 缺 helper 不调用 osascript');
    }
    {
      const run = recorder([]);
      await expectRejects(() => mac.readCredsMac({ bases: [emptyDir],
        env: envNative({ KD_MAC_SCAN_BACKEND: 'native', KD_MAC_NATIVE_SHA256: '0'.repeat(64) }), runCommand: run }),
        'NATIVE_FAILED', 8, '显式 native 哈希不符 → NATIVE_FAILED/8');
      ok(run.calls.length === 0, '显式 native 哈希不符不执行');
    }
    // 显式 lldb：结果错误码保持
    {
      const run = recorder([{ status: 1, stderr: 'osascript: execution error: User canceled. (-128)\n' }]);
      await expectRejects(() => mac.readCredsMac({ bases: [emptyDir], env: {}, backend: 'lldb', runCommand: run, ...lldbHooks }),
        'USER_CANCEL', 6, '显式 lldb 用户取消 → USER_CANCEL/6');
    }
    {
      const run = recorder([{ timedOut: true, status: null, stderr: '' }]);
      await expectRejects(() => mac.readCredsMac({ bases: [emptyDir], env: {}, backend: 'lldb', runCommand: run, ...lldbHooks }),
        'TIMEOUT', 124, '显式 lldb 超时 → TIMEOUT/124');
      ok(run.calls.length === 1 && run.calls[0].opts.timeoutMs <= contract.ELEVATE_TIMEOUT_MS, 'lldb 等待超时 ≤ ELEVATE_TIMEOUT_MS');
    }
    // 总预算：native 耗时后，lldb 的超时不超过剩余预算
    {
      let clock = 1000;
      const seen = [];
      const run = async (cmd, args, opts) => {
        seen.push(opts.timeoutMs);
        clock += seen.length === 1 ? 120000 : 10;
        if (seen.length === 1) return { status: 1, stderr: 'KD_TOKEN_ERROR=NOT_FOUND\n', stdout: '', timedOut: false };
        return { status: 0, stdout: lldbJson, stderr: '', timedOut: false };
      };
      const r = await mac.readCredsMac({ bases: [emptyDir], env: envNative(), runCommand: run, now: () => clock, ...lldbHooks });
      ok(r.source === 'lldb' && seen.length === 2, '总预算：native 120s 失败后 lldb 仍成功');
      ok(seen[1] > 0 && seen[1] <= contract.SCAN_TIMEOUT_MS - contract.SCAN_SAFETY_MARGIN_MS - 120000 + 1,
        'lldb 使用剩余总预算（不重复拿满 240s）', JSON.stringify(seen));
    }
  } finally {
    fs.rmSync(tmpOrch, { recursive: true, force: true });
  }

  // ---------- 8. 结果翻译 / elevatedScan ----------
  console.log('[8] result interpretation / elevatedScan');
  {
    const cases = [
      ['marker PERMISSION 优先于 RC=3', { status: 1, stderr: 'KD_TOKEN_ERROR=PERMISSION\nKD_HELPER_RC=3\n' }, 'PERMISSION', 3],
      ['marker NO_WECHAT', { status: 1, stderr: 'KD_TOKEN_ERROR=NO_WECHAT\n' }, 'NO_WECHAT', 2],
      ['marker NOT_FOUND', { status: 1, stderr: 'KD_TOKEN_ERROR=NOT_FOUND\n' }, 'NOT_FOUND', 5],
      ['marker TIMEOUT', { status: 1, stderr: 'KD_TOKEN_ERROR=TIMEOUT\n' }, 'TIMEOUT', 124],
      ['旧 PoC RC=2 → NO_WECHAT', { status: 1, stderr: 'KD_HELPER_RC=2\n' }, 'NO_WECHAT', 2],
      ['旧 PoC RC=3 → NOT_FOUND', { status: 1, stderr: 'KD_HELPER_RC=3\n' }, 'NOT_FOUND', 5],
      ['旧 PoC RC=4 → NOT_FOUND', { status: 1, stderr: 'KD_HELPER_RC=4\n' }, 'NOT_FOUND', 5],
      ['stderr attach denied → PERMISSION', { status: 1, stderr: 'attach failed: Operation not permitted\nKD_HELPER_RC=1\n' }, 'PERMISSION', 3],
      ['osascript 取消 -128', { status: -128, stderr: '' }, 'USER_CANCEL', 6],
      ['osascript 用户已取消', { status: 1, stderr: '用户已取消' }, 'USER_CANCEL', 6],
      ['未知失败 → NATIVE_FAILED', { status: 1, stderr: 'industrial accident' }, 'NATIVE_FAILED', 8],
      ['status=0 但 stdout 为空 → NATIVE_FAILED', { status: 0, stdout: '' }, 'NATIVE_FAILED', 8],
      ['spawn error → NATIVE_FAILED', { status: null, error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }, 'NATIVE_FAILED', 8],
      ['timedOut → TIMEOUT', { status: null, timedOut: true, stderr: '' }, 'TIMEOUT', 124],
    ];
    for (const [name, res, code, exit] of cases) {
      expectThrow(() => mac.interpretNativeResult(res), code, exit, 'native 翻译：' + name);
    }
    const good = mac.interpretNativeResult({ status: 0, stdout: FAKE_CODE, stderr: '' });
    ok(good.source === 'native' && good.t === FAKE_TOKEN && good.f === FAKE_FP, 'native 翻译：成功带 source=native');

    const lldbCases = [
      ['marker NO_CLT', { status: 1, stderr: 'KD_TOKEN_ERROR=NO_CLT\n' }, 'NO_CLT', 4],
      ['marker PERMISSION', { status: 1, stderr: 'KD_TOKEN_ERROR=PERMISSION\n' }, 'PERMISSION', 3],
      ['取消 -128', { status: -128, stderr: '' }, 'USER_CANCEL', 6],
      ['attach denied', { status: 1, stderr: 'error: attach failed: could not attach to pid 1' }, 'PERMISSION', 3],
      ['未知失败 → NOT_FOUND（沿用旧映射）', { status: 1, stderr: 'boom' }, 'NOT_FOUND', 5],
      ['status=0 没输出 → NOT_FOUND', { status: 0, stdout: '', stderr: '' }, 'NOT_FOUND', 5],
      ['status=0 被拒且没输出 → PERMISSION', { status: 0, stdout: '', stderr: 'attach failed: Operation not permitted' }, 'PERMISSION', 3],
      ['timedOut → TIMEOUT', { status: null, timedOut: true, stderr: '' }, 'TIMEOUT', 124],
    ];
    for (const [name, res, code, exit] of lldbCases) {
      expectThrow(() => mac.interpretLldbResult(res), code, exit, 'lldb 翻译：' + name);
    }
    const jhit = mac.interpretLldbResult({ status: 0, stdout: JSON.stringify({ t: FAKE_TOKEN, d: FAKE_DEV, f: null }), stderr: '' });
    ok(jhit.source === 'lldb' && jhit.t === FAKE_TOKEN && jhit.d === FAKE_DEV && jhit.f === '', 'lldb 翻译：JSON {t,d,f:null} 归一为 f=""');
    const phit = mac.interpretLldbResult({ status: 0, stdout: 'noise sunshine-run: ' + FAKE_TOKEN + ' sunshine-run-device-id: ' + FAKE_DEV, stderr: '' });
    ok(phit.source === 'lldb' && phit.f === '', 'lldb 翻译：兼容带前缀窗口文本');
    ok(mac.parseElevatedHit('garbage ' + FAKE_TOKEN) === null, 'parseElevatedHit 对裸 UUID 垃圾不命中');
  }
  {
    const hitLine = '[kd]xx sunshine-run: ' + FAKE_TOKEN + ' sunshine-run-device-id: ' + FAKE_DEV + ' sunshine-run-device-fp: ' + FAKE_FP;
    const run = recorder([{ status: 0, stdout: hitLine + '\n' }]);
    const res = await mac.elevatedScan({ lldbPathFn: () => '/fake/lldb', findProcsFn: () => [{ pid: 11 }, { pid: 12 }], runCommand: run });
    ok(res.t === FAKE_TOKEN && res.d === FAKE_DEV && res.f === FAKE_FP, 'elevatedScan：第一个进程命中即返回');
    ok(run.calls.length === 1 && run.calls[0].cmd === '/fake/lldb', 'elevatedScan：调用指定 lldb');
    const args = run.calls[0].args;
    ok(args.includes('--batch') && args.includes('-p') && args.includes('11') && args.includes('kdscan')
      && args.some((a) => a.includes('lldb_scan.py')), 'elevatedScan：lldb 参数与旧版一致');
    ok(run.calls[0].opts.timeoutMs > 0 && run.calls[0].opts.timeoutMs <= mac.PID_SCAN_TIMEOUT_MS, '单进程超时 ≤ 60s');

    const run2 = recorder([{ status: 0, stdout: '', stderr: 'error: attach failed: Operation not permitted' }, { status: 0, stdout: hitLine }]);
    const res2 = await mac.elevatedScan({ lldbPathFn: () => '/fake/lldb', findProcsFn: () => [{ pid: 11 }, { pid: 12 }], runCommand: run2 });
    ok(res2.t === FAKE_TOKEN && run2.calls.length === 2, 'elevatedScan：首个进程被拒后继续下一个并命中');

    const run3 = recorder([{ status: 0, stdout: '', stderr: 'error: attach failed: Operation not permitted' }]);
    await expectRejects(() => mac.elevatedScan({ lldbPathFn: () => '/fake/lldb', findProcsFn: () => [{ pid: 11 }], runCommand: run3 }),
      'PERMISSION', 3, 'elevatedScan：全部被拒 → PERMISSION/3');

    const run4 = recorder([{ timedOut: true, status: null, stdout: '', stderr: '' }]);
    await expectRejects(() => mac.elevatedScan({ lldbPathFn: () => '/fake/lldb', findProcsFn: () => [{ pid: 11 }, { pid: 12 }], runCommand: run4 }),
      'TIMEOUT', 124, 'elevatedScan：lldb 超时 → TIMEOUT/124');
    ok(run4.calls.length === 1, 'elevatedScan：超时后不再扫后续进程');

    const run5 = recorder([]);
    await expectRejects(() => mac.elevatedScan({ lldbPathFn: () => '/fake/lldb', findProcsFn: () => [], runCommand: run5 }),
      'NO_WECHAT', 2, 'elevatedScan：无微信进程 → NO_WECHAT/2');
    await expectRejects(() => mac.elevatedScan({ lldbPathFn: () => null, findProcsFn: () => [{ pid: 11 }], runCommand: run5 }),
      'NO_CLT', 4, 'elevatedScan：无 lldb → NO_CLT/4');
    ok(run5.calls.length === 0, '无进程/无 lldb 时不启动子进程');

    const run6 = recorder([{ status: 0, stdout: '', stderr: '' }]);
    await expectRejects(() => mac.elevatedScan({ lldbPathFn: () => '/fake/lldb', findProcsFn: () => [{ pid: 11 }], runCommand: run6 }),
      'NOT_FOUND', 5, 'elevatedScan：附加成功但无命中 → NOT_FOUND/5');
    const run7 = recorder([{ status: 0, stdout: '', stderr: '' }, { status: 0, stdout: '', stderr: '' }]);
    await expectRejects(() => mac.elevatedScan({ lldbPathFn: () => '/fake/lldb', findProcsFn: () => [{ pid: 11 }, { pid: 12 }], runCommand: run7, budgetMs: 1 }),
      'TIMEOUT', 124, 'elevatedScan：自限时预算用尽 → TIMEOUT/124');
  }

  // ---------- 9. POSIX 真实进程树 ----------
  console.log('[9] POSIX real process trees / real sh quoting');
  if (process.platform === 'win32') {
    skip('真实进程树测试（超时杀整组/忽略 SIGTERM 后 SIGKILL/真实 sh 引号/SIGTERM 转发）',
      '当前 win32；请在 Linux/macOS（或 WSL）运行本文件');
  } else {
    function isGone(pid) {
      let alive = true;
      try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') alive = false; }
      if (alive && fs.existsSync('/proc/' + pid + '/stat')) {
        try {
          const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
          const m = /\)\s+(\S)/.exec(stat);
          if (m && m[1] === 'Z') alive = false;   // 僵尸已不运行，等 init 回收不算存活
        } catch { /* 进程刚好消失 */ }
      }
      return !alive;
    }
    async function waitGone(pid, maxMs) {
      const end = Date.now() + maxMs;
      while (Date.now() < end) {
        if (isGone(pid)) return true;
        await delay(25);
      }
      return isGone(pid);
    }
    async function waitFor(fn, maxMs, stepMs) {
      const end = Date.now() + maxMs;
      const step = stepMs || 20;
      while (Date.now() < end) {
        let v = null;
        try { v = fn(); } catch { v = null; }
        if (v) return v;
        await delay(step);
      }
      return null;
    }

    // 9a. 超时 SIGTERM 杀整组（含孙进程）
    {
      const code = "const {spawn}=require('child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});process.stdout.write(String(c.pid)+'\\n');setInterval(()=>{},1000);";
      const r = await mac.runManaged(process.execPath, ['-e', code], { timeoutMs: 1200, killGraceMs: 800, killWaitMs: 200, drainMs: 100 });
      const gpid = Number(String(r.stdout || '').trim().split(/\s+/)[0]);
      ok(r.timedOut === true && Number.isInteger(gpid) && gpid > 1, 'POSIX: 超时命中且读到孙进程 pid', JSON.stringify({ timedOut: r.timedOut, stdout: r.stdout, status: r.status, signal: r.signal }));
      if (gpid > 1) ok(await waitGone(gpid, 3000), 'POSIX: 超时 SIGTERM 后孙进程（同组）已退出', 'grandchild ' + gpid);
      ok(r.signal === 'SIGTERM' || r.signal === null, 'POSIX: 响应 TERM 的父进程按 SIGTERM 退出', r.signal);
    }
    // 9b. 忽略 SIGTERM → 宽限后 SIGKILL 整组
    {
      const sleeper = "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)";
      const code = "const {spawn}=require('child_process');const c=spawn(process.execPath,['-e'," + JSON.stringify(sleeper) + "],{stdio:'ignore'});process.stdout.write(String(c.pid)+'\\n');process.on('SIGTERM',()=>{});setInterval(()=>{},1000);";
      const t0 = Date.now();
      const r = await mac.runManaged(process.execPath, ['-e', code], { timeoutMs: 1000, killGraceMs: 300, killWaitMs: 500, drainMs: 150 });
      const elapsed = Date.now() - t0;
      const gpid = Number(String(r.stdout || '').trim().split(/\s+/)[0]);
      ok(r.timedOut === true && gpid > 1 && r.signal === 'SIGKILL', 'POSIX: 忽略 SIGTERM 的进程树最终被 SIGKILL', JSON.stringify({ timedOut: r.timedOut, signal: r.signal, gpid }));
      ok(elapsed >= 1250, 'POSIX: SIGKILL 等到宽限期结束才发', elapsed + 'ms');
      if (gpid > 1) ok(await waitGone(gpid, 3000), 'POSIX: SIGKILL 后孙进程已退出', 'grandchild ' + gpid);
    }
    // 9c. 正常命令完成，不被超时误杀
    {
      const t0 = Date.now();
      const r = await mac.runManaged(process.execPath, ['-e', 'process.stdout.write("ok")'], { timeoutMs: 5000, killGraceMs: 100 });
      ok(r.status === 0 && r.stdout === 'ok' && !r.timedOut && Date.now() - t0 < 5000, 'POSIX: 正常完成返回 stdout/status=0');
    }
    // 9d. 真实 /bin/sh 引号往返（路径含空格/单双引号/$/反引号/反斜杠/中文）
    {
      const tmpQ = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-mac-q-'));
      try {
        const dir = path.join(tmpQ, "a b's \"HOME\" `x` $y \\");
        fs.mkdirSync(dir, { recursive: true });
        const fake = path.join(dir, 'helper');
        fs.writeFileSync(fake, "#!/bin/sh\nprintf '%s' '" + FAKE_CODE + "'\n");
        fs.chmodSync(fake, 0o755);
        const r = spawnSync('/bin/sh', ['-c', mac.nativeShellCommand(fake, { timeoutMs: 5000 })], { encoding: 'utf8', timeout: 10000 });
        ok(r.status === 0 && r.stdout === FAKE_CODE, 'POSIX: 真实 sh 解析引号路径并成功运行 helper', JSON.stringify({ status: r.status, signal: r.signal, err: r.stderr, out: String(r.stdout).slice(0, 20) }));
        const bad = path.join(tmpQ, 'missing');
        const rb = spawnSync('/bin/sh', ['-c', mac.nativeShellCommand(bad, { timeoutMs: 5000 })], { encoding: 'utf8', timeout: 10000 });
        ok(rb.status !== 0 && /KD_HELPER_RC=127/.test(String(rb.stderr)), 'POSIX: helper 启动失败时 stderr 带 KD_HELPER_RC', JSON.stringify({ status: rb.status, stderr: rb.stderr }));
      } finally {
        fs.rmSync(tmpQ, { recursive: true, force: true });
      }
    }
    // 9e. mac-scan 的 SIGTERM 处理器把信号转发给独立进程组的子进程及孙进程
    {
      const tmpS = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-mac-sig-'));
      const pidfile = path.join(tmpS, 'gpid');
      const managedCode = "const {spawn}=require('child_process');const fs=require('fs');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(" + JSON.stringify(pidfile) + ",String(c.pid));setInterval(()=>{},1000);";
      const helperCode = [
        "const mac = require(" + JSON.stringify(path.join(__dirname, 'mac-scan.js')) + ");",
        "mac.installSignalCleanup();",
        "const p = mac.runManaged(process.execPath, ['-e', " + JSON.stringify(managedCode) + "], { timeoutMs: 60000, killGraceMs: 500 });",
        "p.then((r)=>{ process.stdout.write('DONE '+JSON.stringify(r)+'\\n'); });",
        "const t = setInterval(()=>{ if(mac.activeChildren.size){ const e=Array.from(mac.activeChildren.values())[0]; process.stdout.write('CHILD '+e.pid+'\\n'); clearInterval(t); } }, 10);",
        "setInterval(()=>{},1000);",
      ].join('\n');
      let h = null;
      let managedPid = 0;
      let grandPid = 0;
      try {
        h = spawn(process.execPath, ['-e', helperCode], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        h.stdout.on('data', (d) => { out += String(d); });
        h.stderr.on('data', (d) => { err += String(d); });
        const exitedPromise = new Promise((resolve) => h.once('exit', (code, signal) => resolve({ code, signal })));
        const m = await waitFor(() => /CHILD (\d+)/.exec(out), 8000);
        if (m) {
          managedPid = Number(m[1]);
          const gp = await waitFor(() => (fs.existsSync(pidfile) ? fs.readFileSync(pidfile, 'utf8').trim() : ''), 5000);
          grandPid = Number(gp);
        }
        ok(managedPid > 1 && grandPid > 1, 'POSIX: 信号测试 helper 已启动托管子进程与孙进程', 'managed=' + managedPid + ' grand=' + grandPid + ' out=' + out + ' err=' + err);
        if (managedPid > 1) {
          process.kill(h.pid, 'SIGTERM');
          const end = await Promise.race([exitedPromise, delay(6000).then(() => ({ timeout: true }))]);
          ok(!end.timeout && end.code === 143, 'POSIX: mac-scan 收到 SIGTERM 后清理子组并以 143 退出', JSON.stringify(end) + ' err=' + err);
          ok(await waitGone(managedPid, 3000), 'POSIX: SIGTERM 转发后托管子进程退出', 'managed=' + managedPid);
          if (grandPid > 1) ok(await waitGone(grandPid, 3000), 'POSIX: SIGTERM 转发后孙进程退出', 'grand=' + grandPid);
        }
      } finally {
        try { if (h && h.exitCode === null) process.kill(h.pid, 'SIGKILL'); } catch { /* 已退 */ }
        try { if (managedPid > 1) process.kill(-managedPid, 'SIGKILL'); } catch { /* 已退 */ }
        try { if (grandPid > 1) process.kill(grandPid, 'SIGKILL'); } catch { /* 已退 */ }
        fs.rmSync(tmpS, { recursive: true, force: true });
      }
    }
  }

  console.log('\nmacOS native/scan 自检：' + pass + ' 通过 / ' + fail + ' 失败' + (skipped ? ' / ' + skipped + ' 组跳过（win32 无 POSIX 进程组）' : ''));
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error('\n自检脚本自身出错：', e && e.stack ? e.stack : e);
  process.exit(1);
});
