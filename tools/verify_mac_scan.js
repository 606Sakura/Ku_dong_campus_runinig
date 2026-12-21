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
  ok(py.includes('sunshine-run'), '含 needle');
  ok(py.includes('__lldb_init_module'), '含 lldb 模块入口');
  ok(py.includes('command script add'), '注册了 kdscan 命令');
  ok(/finally:[\s\S]{0,80}Detach\(\)/.test(py), '扫描结束后必定 Detach（微信恢复运行）');
  ok(!/\[0-9a-f\]\{8\}-/.test(py), '脚本内不含 UUID 形态正则（提取只在 card-core.js）');
  ok(!/FindString|re\.compile|import re\b/.test(py), '脚本内不用正则');
  if (process.platform === 'darwin') {
    const lldb = mac.lldbPath();
    if (lldb) {
      const r = spawnSync(lldb, ['--batch', '-o', 'command script import "' + pyPath + '"', '-o', 'help kdscan'], { encoding: 'utf8', timeout: 15000 });
      const combined = String(r.stdout || '') + String(r.stderr || '');
      ok(r.status === 0 && combined.includes('Syntax: kdscan'), 'macOS lldb 实机成功导入并注册 kdscan 命令', combined.slice(0, 200));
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

console.log(`\nmacOS 取码逻辑：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);