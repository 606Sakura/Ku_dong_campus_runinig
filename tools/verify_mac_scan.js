// macOS 取码逻辑自检：不读真实微信、不弹密码、不依赖 macOS。
//
// 为什么需要：开发机是 Windows，无法实机验证 darwin 分支。所以把平台相关的纯函数
// 抽出来（storageBases / probeDisk / elevatedArgv / attachDenied），用显式传参在任意 OS 上跑断言。
//
// 覆盖面：
//   A. storageBases 的形状与容器前缀（含大小写两套，不含 Windows 布局）
//   B. probeDisk 三态：命中、超限文件跳过、无关 UUID 不误抓
//   C. elevatedArgv 的 AppleScript 转义（路径带空格与引号时仍可回读）
//   D. attachDenied 对真实 stderr 样本的判定
//   E. scanSupported 三平台
//   F. tools/lldb_scan.py 的形状约束与 macOS 实机 lldb 导入验证
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const mac = require('./mac-scan.js');
const { makeCard, unmake } = require('../card-core.js');

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}

const FAKE_HOME = '/Users/fake';          // 不带结尾斜杠：带斜杠会命中 check-secrets 的 POSIX 个人目录规则
const FAKE_TOKEN = '11111111-2222-3333-4444-555555555555';   // 在 check-secrets 的 ALLOW 里
const FAKE_DEV = 'dev_aaaaaaaaaaaaaaaa';
const FAKE_FP = 'a1b2c3d4';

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

// ---------- A. 基目录 ----------
console.log('[A] storageBases');
{
  const bases = mac.storageBases(FAKE_HOME);
  const root = FAKE_HOME + '/Library/Containers/com.tencent.xinWeChat/Data';
  ok(Array.isArray(bases) && bases.length === 4, '返回 4 条基目录', bases && bases.length);
  ok(bases.every((b) => b.startsWith(root + '/')), '每条都在微信容器目录下');
  ok(bases.every((b) => !b.includes('\\')), '不含反斜杠');
  ok(bases.every((b) => !/AppData|WeChat Files/.test(b)), '不含任何 Windows 布局');
  ok(bases.some((b) => b.endsWith('/radium/users')), '含 4.1.7+ 的 radium/users');
  ok(bases.some((b) => b.endsWith('/radium/Applet')), '含 4.0.x 大写 Applet');
  ok(bases.some((b) => b.endsWith('/radium/applet')), '含小写 applet 变体（大小写敏感卷）');
  ok(bases.some((b) => b.endsWith('/.wxapplet')), '含 3.x 的 .wxapplet 兜底');
}

// ---------- B. 磁盘探测 ----------
console.log('[B] probeDisk');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-macscan-'));
  try {
    // 命中：带前缀的 token / device-id
    const dir = path.join(tmp, 'hit');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'usrmmkvstorage0'),
      'noise'.repeat(20) + '\nsunshine-run: ' + FAKE_TOKEN + '\nsunshine-run-device-id: ' + FAKE_DEV + '\ntail');

    const r = mac.probeDisk([dir], {});
    ok(r.t === FAKE_TOKEN, '命中带前缀 token', r.t);
    ok(r.d === FAKE_DEV, '命中带前缀 device-id', r.d);

    // 无关 UUID：只有裸 UUID 没有前缀 → 不该被抓（磁盘侧不用裸兜底）
    const dirBare = path.join(tmp, 'bare');
    fs.mkdirSync(dirBare, { recursive: true });
    fs.writeFileSync(path.join(dirBare, 'data'), 'whatever ' + FAKE_TOKEN + ' unrelated');
    const rb = mac.probeDisk([dirBare], {});
    ok(rb.t === null, '裸 UUID 不被磁盘探测误抓', rb.t);

    // 超限文件：默认 8MB 上限，10MB 文件应整块跳过
    const dirBig = path.join(tmp, 'big');
    fs.mkdirSync(dirBig, { recursive: true });
    const pad = Buffer.alloc(10 * 1024 * 1024, 0x2e);
    Buffer.from('sunshine-run: ' + FAKE_TOKEN + '\nsunshine-run-device-id: ' + FAKE_DEV).copy(pad, 0);
    fs.writeFileSync(path.join(dirBig, 'huge'), pad);
    const rg = mac.probeDisk([dirBig], {});
    ok(rg.t === null, '超过 8MB 的文件被跳过', rg.t);

    // 预算耗尽：budgetMB 极小 + 大文件在预算内也读不到第二块
    const dirBudget = path.join(tmp, 'budget');
    fs.mkdirSync(dirBudget, { recursive: true });
    fs.writeFileSync(path.join(dirBudget, 'a'), 'sunshine-run: ' + FAKE_TOKEN + '\nsunshine-run-device-id: ' + FAKE_DEV);
    const rk = mac.probeDisk([dirBudget], { budgetMB: 100 });
    ok(rk.t === FAKE_TOKEN, '预算充足时正常命中');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- C. 提权命令 ----------
console.log('[C] elevatedArgv');
{
  const argv = mac.elevatedArgv('/usr/local/bin/node', '/opt/My Repo/tools/mac-scan.js');
  ok(Array.isArray(argv) && argv[0] === 'osascript', '用 osascript 提权', argv[0]);
  ok(argv[1] === '-e', '第二个参数是 -e');
  const script = argv[2];
  ok(script.includes('with administrator privileges'), '脚本带 administrator privileges');
  ok(script.includes('--elevated'), '带 --elevated 标记');
  ok(script.includes("'/opt/My Repo/tools/mac-scan.js'"), '含空格的路径被单引号包住', script);
  // 反解析：AppleScript 里 "..." 内的 \" 应该还原成 "
  const inner = script.slice(script.indexOf('"') + 1, script.lastIndexOf('"')).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  ok(inner.includes('--elevated'), '去掉 AppleScript 引号后仍含 --elevated', inner);

  // 路径里带双引号：不能把 AppleScript 字符串提前截断
  const tricky = mac.elevatedArgv('/n', '/a "b" c.js');
  const t = tricky[2];
  const body = t.slice(t.indexOf('do shell script "') + 'do shell script "'.length);
  ok(!/[^\\]"/.test(body.slice(0, body.length - ' with administrator privileges'.length - 1)),
    '路径里的双引号已被转义，不会截断脚本', t);
}

// ---------- D. 附加被拒判定 ----------
console.log('[D] attachDenied');
{
  const samples = [
    ['error: attach failed: Operation not permitted', true],
    ['Failed to attach to process 1234: task_for_pid failed: (os/kern) failure (5)', true],
    ['error: attach failed: could not attach to pid 1234', true],
    ['Process 1234 exited', false],
    ['(lldb) command script import "/tmp/x.py"', false],
    ['', false],
  ];
  for (const [text, want] of samples) {
    ok(mac.attachDenied(text) === want, 'attachDenied: ' + (text || '(空)').slice(0, 46), mac.attachDenied(text));
  }
}

// ---------- E. 平台能力 ----------
console.log('[E] scanSupported');
ok(mac.scanSupported('darwin') === true, 'darwin 支持');
ok(mac.scanSupported('win32') === true, 'win32 支持');
ok(mac.scanSupported('linux') === false, 'linux 不支持');

// ---------- F. lldb 脚本形状与加载 ----------
console.log('[F] tools/lldb_scan.py');
{
  const pyPath = path.join(__dirname, 'lldb_scan.py');
  ok(mac.LLDB_PY === pyPath, 'mac.LLDB_PY 指向 lldb_scan.py', mac.LLDB_PY);
  ok(!path.basename(pyPath).includes('-'), '模块文件名不含连字符（避免 lldb 拒绝导入）');
  const py = fs.readFileSync(pyPath, 'utf8');
  ok(/^import lldb\b/m.test(py), '显式 import lldb');
  ok(py.includes('SBMemoryRegionInfo()') && py.includes('GetMemoryRegionInfo(addr, region)'), '按 SBProcess.GetMemoryRegionInfo(addr, region) 签名调用');
  ok(/region\.IsReadable\(\)\s+and\s+region\.IsWritable\(\)/.test(py), '只扫描可读且可写内存段（跳过只读 dyld_shared_cache）');
  ok(py.includes('.splitlines()') && py.includes('result.PutCString("[kd]" + line)'), 'kdscan 为单个块内的每一行都加 [kd] 前缀');
  ok(py.includes('sunshine-run'), '含 needle');
  ok(py.includes('__lldb_init_module'), '含 lldb 模块入口');
  ok(py.includes('command script add'), '注册了 kdscan 命令');
  ok(/finally:[\s\S]{0,80}Detach\(\)/.test(py), '扫描结束后必定 Detach（微信恢复运行）');
  ok(!/\[0-9a-f\]\{8\}-/.test(py), '脚本内不含 UUID 形态正则（提取只在 card-core.js）');
  ok(!/FindString|re\.compile|import re\b/.test(py), '脚本内不用正则');
  if (process.platform === 'darwin') {
    const lldb = mac.lldbPath();
    if (lldb) {
      const lldbEnv = Object.assign({}, process.env, { PYTHONDONTWRITEBYTECODE: '1' });
      const pycacheDir = path.join(__dirname, '__pycache__');
      const hadPycacheBefore = fs.existsSync(pycacheDir);
      const r = spawnSync(lldb, ['--batch', '-o', 'command script import "' + pyPath + '"', '-o', 'help kdscan'], {
        encoding: 'utf8',
        timeout: 15000,
        env: lldbEnv,
      });
      const combined = String(r.stdout || '') + String(r.stderr || '');
      ok(r.status === 0 && combined.includes('Syntax: kdscan'), 'macOS lldb 实机成功导入并注册 kdscan 命令', combined.slice(0, 200));

      // 通过 lldb 内嵌 Python 直接驱动 lldb_scan._windows / _scan / kdscan：
      // 验证只读段被跳过、单块多命中每行都带 [kd] 前缀，且无论成败都会 Detach。
      const tmpPy = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-lldb-py-'));
      try {
        const harness = path.join(tmpPy, 'test_lldb_scan.py');
        const outJson = path.join(tmpPy, 'out.json');
        const pyTest = [
          'import json',
          'import lldb_scan',
          '',
          'TOKEN = ' + JSON.stringify(FAKE_TOKEN),
          'DEV = ' + JSON.stringify(FAKE_DEV),
          'FP = ' + JSON.stringify(FAKE_FP),
          'PAD = b" " + (b"." * 1200) + b" "',
          'MULTI = (',
          '    b"prefix sunshine-run: " + TOKEN.encode() + PAD',
          '    + b"mid sunshine-run-device-id: " + DEV.encode() + PAD',
          '    + b"tail sunshine-run-device-fp: " + FP.encode()',
          ')',
          'RO_DECOY = b"decoy sunshine-run: 00000000-0000-0000-0000-000000000000"',
          '',
          'win_lines = [l for l in lldb_scan._windows(MULTI).decode("ascii").splitlines() if l]',
          '',
          'class FakeErr:',
          '    def __init__(self, ok=True):',
          '        self._ok = ok',
          '    def Fail(self):',
          '        return not self._ok',
          '    def Success(self):',
          '        return self._ok',
          '',
          'class FakeRegion:',
          '    def __init__(self):',
          '        self.base = 0',
          '        self.end = 0',
          '        self.r = False',
          '        self.w = False',
          '    def GetRegionBase(self):',
          '        return self.base',
          '    def GetRegionEnd(self):',
          '        return self.end',
          '    def IsReadable(self):',
          '        return self.r',
          '    def IsWritable(self):',
          '        return self.w',
          '',
          'class FakeLldb:',
          '    SBError = FakeErr',
          '    SBMemoryRegionInfo = FakeRegion',
          '',
          'class FakeProcess:',
          '    def __init__(self):',
          '        self.regions = [',
          '            (0x1000, 0x2000, True, False, RO_DECOY),',
          '            (0x2000, 0x4000, True, True, MULTI),',
          '        ]',
          '        self.read_addrs = []',
          '        self.detached = False',
          '    def GetMemoryRegionInfo(self, addr, region):',
          '        for base, end, r, w, _ in self.regions:',
          '            if addr < end:',
          '                region.base = base',
          '                region.end = end',
          '                region.r = r',
          '                region.w = w',
          '                return FakeErr(True)',
          '        return FakeErr(False)',
          '    def ReadMemory(self, pos, n, err):',
          '        self.read_addrs.append(pos)',
          '        for base, end, _, _, payload in self.regions:',
          '            if base <= pos < end:',
          '                off = pos - base',
          '                err._ok = True',
          '                return payload[off:off + n]',
          '        err._ok = False',
          '        return b""',
          '    def Detach(self):',
          '        self.detached = True',
          '',
          'class FakeTarget:',
          '    def __init__(self, proc):',
          '        self._proc = proc',
          '    def GetProcess(self):',
          '        return self._proc',
          '',
          'class FakeDebugger:',
          '    def __init__(self, proc):',
          '        self._target = FakeTarget(proc)',
          '    def GetSelectedTarget(self):',
          '        return self._target',
          '',
          'class FakeResult:',
          '    def __init__(self):',
          '        self.lines = []',
          '    def PutCString(self, s):',
          '        self.lines.append(s)',
          '',
          'orig_lldb = lldb_scan.lldb',
          'proc = FakeProcess()',
          'res = FakeResult()',
          'try:',
          '    lldb_scan.lldb = FakeLldb',
          '    lldb_scan.kdscan(FakeDebugger(proc), "", res, {})',
          'finally:',
          '    lldb_scan.lldb = orig_lldb',
          '',
          'with open(' + JSON.stringify(outJson) + ', "w", encoding="utf-8") as f:',
          '    json.dump({',
          '        "win_lines": win_lines,',
          '        "kd_lines": res.lines,',
          '        "read_addrs": proc.read_addrs,',
          '        "detached": proc.detached,',
          '    }, f)',
          '',
        ].join('\n');
        fs.writeFileSync(harness, pyTest, 'utf8');
        const rp = spawnSync(lldb, [
          '--batch',
          '-o', 'command script import "' + pyPath + '"',
          '-o', 'script exec(compile(open(' + JSON.stringify(harness) + ').read(), ' + JSON.stringify(harness) + ', "exec"))',
        ], { encoding: 'utf8', timeout: 15000, env: lldbEnv });
        const hasOut = fs.existsSync(outJson);
        ok(rp.status === 0 && hasOut, 'macOS lldb 内嵌 Python 执行 lldb_scan 单元测试', (rp.stderr || rp.stdout || '').slice(0, 200));
        if (hasOut) {
          const data = JSON.parse(fs.readFileSync(outJson, 'utf8'));
          ok(Array.isArray(data.win_lines) && data.win_lines.length === 3, '_windows 对单块 3 处命中输出 3 行', data.win_lines && data.win_lines.length);
          ok(Array.isArray(data.kd_lines) && data.kd_lines.length === 3, 'kdscan 对单块 3 处命中输出 3 条 PutCString', data.kd_lines && data.kd_lines.length);
          ok(data.kd_lines.every((l) => l.startsWith('[kd]') && !l.includes('\n')), 'kdscan 每一行都独立带 [kd] 前缀且不含内嵌换行', JSON.stringify(data.kd_lines));
          ok(data.read_addrs.includes(0x2000) && !data.read_addrs.includes(0x1000), '_scan 跳过只读内存段、仅读取可读可写段', JSON.stringify(data.read_addrs));
          ok(data.detached === true, 'kdscan 结束后调用 process.Detach()');
          const simulatedStdout = data.kd_lines.join('\n') + '\n';
          const kept = simulatedStdout.split('\n').filter((l) => l.startsWith('[kd]')).map((l) => l.slice(4)).join('\n');
          const extracted = mac.grabPrefixed(kept);
          ok(extracted.t === FAKE_TOKEN && extracted.d === FAKE_DEV && extracted.f === FAKE_FP,
            'mac-scan 按 [kd] 过滤后完整保留单块内的 token/dev/fp 三处命中', JSON.stringify(extracted));
        }
      } finally {
        fs.rmSync(tmpPy, { recursive: true, force: true });
      }
      if (!hadPycacheBefore) {
        ok(!fs.existsSync(pycacheDir), 'PYTHONDONTWRITEBYTECODE=1 下导入 lldb_scan.py 不生成 tools/__pycache__/');
      }
    }
  }
}

// ---------- G. 编码链往返（复用 card-core，确保与新后端字段一致） ----------
console.log('[G] 绑定码往返');
{
  const code = makeCard(FAKE_TOKEN, FAKE_DEV, '');
  const back = unmake(code);
  ok(back.t === FAKE_TOKEN && back.d === FAKE_DEV && back.f === '', 'makeCard/unmake 往返一致');
}

// ---------- H. parseElevatedHit（JSON 命中 / 杂行+JSON / 前缀窗口回退） ----------
console.log('[H] parseElevatedHit');
{
  const withFp = mac.parseElevatedHit(JSON.stringify({ t: FAKE_TOKEN, d: FAKE_DEV, f: FAKE_FP }) + '\n');
  ok(withFp && withFp.t === FAKE_TOKEN && withFp.d === FAKE_DEV && withFp.f === FAKE_FP, 'JSON {t,d,f} 完整解析');

  const withoutFp = mac.parseElevatedHit('  ' + JSON.stringify({ t: FAKE_TOKEN, d: FAKE_DEV }) + '  \r\n');
  ok(withoutFp && withoutFp.t === FAKE_TOKEN && withoutFp.d === FAKE_DEV && withoutFp.f === '', 'JSON {t,d}（无 f）解析并归一 f=""');

  const nullFp = mac.parseElevatedHit(JSON.stringify({ t: FAKE_TOKEN, d: FAKE_DEV, f: null }));
  ok(nullFp && nullFp.t === FAKE_TOKEN && nullFp.d === FAKE_DEV && nullFp.f === '', 'JSON {t,d,f:null} 归一 f=""');

  const strayLeading = mac.parseElevatedHit('warning: stray banner\nanother notice\n' + JSON.stringify({ t: FAKE_TOKEN, d: FAKE_DEV, f: FAKE_FP }) + '\n');
  ok(strayLeading && strayLeading.t === FAKE_TOKEN && strayLeading.d === FAKE_DEV && strayLeading.f === FAKE_FP, '前置杂行 + JSON 行也能解析');

  const strayBoth = mac.parseElevatedHit('banner\n  ' + JSON.stringify({ t: FAKE_TOKEN, d: FAKE_DEV }) + '\ntrailing info\n');
  ok(strayBoth && strayBoth.t === FAKE_TOKEN && strayBoth.d === FAKE_DEV && strayBoth.f === '', '前后都有杂行时仍能提取 JSON 行');

  const prefixed = mac.parseElevatedHit('noise sunshine-run: ' + FAKE_TOKEN + ' sunshine-run-device-id: ' + FAKE_DEV + ' sunshine-run-device-fp: ' + FAKE_FP);
  ok(prefixed && prefixed.t === FAKE_TOKEN && prefixed.d === FAKE_DEV && prefixed.f === FAKE_FP, '非 JSON 时回退到 grabPrefixed 前缀窗口');

  ok(mac.parseElevatedHit('garbage ' + FAKE_TOKEN) === null, '裸 UUID 垃圾返回 null');
  ok(mac.parseElevatedHit(JSON.stringify({ t: 'not-a-uuid', d: FAKE_DEV, f: '' })) === null, '非法 token JSON 返回 null');
}

// ---------- I. interpretLldbResult / interpretNativeResult 取消码 (-128) ----------
console.log('[I] USER_CANCEL (-128) & scanPid');
{
  const cancelSamples = [
    ['英文 (-128)', { status: 1, stderr: '34:102: execution error: User canceled. (-128)\n' }],
    ['任意语言 (-128)', { status: 1, stderr: 'execution error: Benutzereingabe abgebrochen. (-128)' }],
    ['日文 (-128)', { status: 1, stderr: 'execution error: ユーザによってキャンセルされました。 (-128)\n' }],
  ];
  for (const [label, sample] of cancelSamples) {
    expectThrow(() => mac.interpretLldbResult(sample), 'USER_CANCEL', 6, 'interpretLldbResult ' + label + ' → USER_CANCEL/6');
    expectThrow(() => mac.interpretNativeResult(sample), 'USER_CANCEL', 6, 'interpretNativeResult ' + label + ' → USER_CANCEL/6');
  }

  const lldbWithStray = mac.interpretLldbResult({
    status: 0,
    stdout: 'stray notice\n' + JSON.stringify({ t: FAKE_TOKEN, d: FAKE_DEV, f: FAKE_FP }) + '\n',
    stderr: '',
  });
  ok(lldbWithStray.source === 'lldb' && lldbWithStray.t === FAKE_TOKEN && lldbWithStray.d === FAKE_DEV && lldbWithStray.f === FAKE_FP,
    'interpretLldbResult 正确解析带前置杂行的 JSON 输出');
}

(async () => {
  let seenOpts = null;
  const multiHitStdout = [
    '(lldb) kdscan',
    '[kd]chunk1 sunshine-run: ' + FAKE_TOKEN + ' tail',
    '[kd]chunk2 sunshine-run-device-id: ' + FAKE_DEV + ' tail',
    '[kd]chunk3 sunshine-run-device-fp: ' + FAKE_FP + ' tail',
    '(lldb) quit',
  ].join('\n');
  const r = await mac.scanPid('/fake/lldb', 12345, {
    runCommand: async (cmd, args, opts) => {
      seenOpts = opts;
      return { stdout: multiHitStdout, stderr: '', status: 0, timedOut: false };
    },
  });
  ok(seenOpts && seenOpts.env && seenOpts.env.PYTHONDONTWRITEBYTECODE === '1',
    'scanPid 向 lldb 传递 PYTHONDONTWRITEBYTECODE=1');
  const hit = mac.grabPrefixed(r.text);
  ok(hit.t === FAKE_TOKEN && hit.d === FAKE_DEV && hit.f === FAKE_FP,
    'scanPid 完整保留多条 [kd] 命中行供 grabPrefixed 提取', JSON.stringify(hit));

  console.log(`\nmacOS 取码逻辑：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('\n自检脚本自身出错：', e && e.stack ? e.stack : e);
  process.exit(1);
});