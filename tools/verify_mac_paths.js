// macOS 路径逻辑自检：不读真实微信、不联网、不依赖 macOS。
//
// 为什么需要：开发机是 Windows，无法实机验证 darwin 分支。所以把平台相关的
// 纯函数抽出来（tools/auto-config.js 的 platformBases / candidatePackages），
// 用显式传参在任意 OS 上跑断言。这是 Mac 侧逻辑唯一能在本机验证的手段。
//
// 覆盖面：
//   A. platformBases('darwin') 的形状与绝对路径前缀
//   B. platformBases('win32') 与改动前的硬编码逐字一致（回归保护）
//   C. candidatePackages 在 4.x / 3.x 两种目录布局下推导 appid 正确
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const { platformBases, candidatePackages, restartHint } = require('./auto-config.js');
const { parseArgs, runMigrate } = require('./migrate-from-windows.js');

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}

// ---------- A. darwin 基目录 ----------
console.log('[A] platformBases — darwin');
{
  const fakeHome = '/Users/fake';
  const bases = platformBases('darwin', {}, fakeHome);
  ok(Array.isArray(bases) && bases.length >= 5, '返回至少 5 条基目录', bases && bases.length);
  const container = path.posix.join(fakeHome, 'Library/Containers/com.tencent.xinWeChat/Data');
  const appSupport = path.posix.join(fakeHome, 'Library/Application Support/WeChat/Applet/packages');
  ok(bases.every((b) => b.startsWith(container + '/') || b === appSupport),
    '每条都在容器目录或老安装目录下', bases && bases[0]);
  ok(bases.every((b) => !b.includes('\\')), '不含反斜杠（APPDATA 已彻底绕开）');
  ok(bases.every((b) => !/APPDATA|Documents[/\\]WeChat Files/.test(b)), '不含任何 Windows 布局');

  // 三套主布局
  ok(bases.some((b) => b.endsWith('/Documents/app_data/radium/users')), '含 4.1.7+ 的 radium/users');
  ok(bases.some((b) => b.endsWith('/Documents/app_data/radium/Applet')), '含 4.0.x 的 radium/Applet（大写 A）');
  ok(bases.some((b) => b.endsWith('/.wxapplet/packages')), '含 3.x 的 .wxapplet/packages 兜底');
  // 大小写敏感卷：Applet 与 applet 是两条不同路径，必须都列
  ok(bases.some((b) => b.endsWith('/Documents/app_data/radium/applet')), '含小写 applet 变体（大小写敏感卷）');
  // 老安装与更早的缓存布局
  ok(bases.some((b) => b.endsWith('Application Support/WeChat/Applet/packages')), '含老的非沙盒安装目录');
  ok(bases.some((b) => b.endsWith('2.0b4.0.9/WeApp/LocalCache/release')), '含 2.0b4.0.9 时代缓存布局');
  // 3.x 的 hash 目录不是 appid，不该被列成基目录
  ok(!bases.some((b) => /\/\.wxapplet\/Applet/.test(b)), '没有把 3.x 的 .wxapplet/Applet/{hash} 当基目录');
  // 不应有重复项
  ok(new Set(bases).size === bases.length, 'darwin 基目录不含重复项', JSON.stringify(bases));
}

// ---------- B. win32 基目录逐字回归 ----------
console.log('[B] platformBases — win32 回归');
{
  // 这三个字符串是改动前 candidatePackages() 里的硬编码，逐字抄录。
  // 任何一处漂移都说明 Windows 行为被无意改动了。
  const APPDATA = 'C:\\Users\\fake\\AppData\\Roaming';
  const home = 'C:\\Users\\fake';
  const bases = platformBases('win32', { APPDATA }, home);
  const want = [
    path.join(APPDATA, 'Tencent', 'xwechat', 'radium', 'users'),
    path.join(APPDATA, 'Tencent', 'WeChat', 'radium', 'users'),
    path.join(home, 'Documents', 'WeChat Files', 'Applet'),
  ];
  ok(bases.length === want.length, '条数不变（3）', bases.length);
  for (let i = 0; i < want.length; i++) {
    ok(bases[i] === want[i], `第 ${i + 1} 条与改动前逐字相同`, JSON.stringify({ got: bases[i], want: want[i] }));
  }
}

// ---------- C. 包发现与 appid 推导 ----------
console.log('[C] candidatePackages — 目录布局');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-macpaths-'));
  try {
    const appid4 = 'wx0123456789abcdee';
    const appid3 = 'wx0011223344556677';
    // 4.x 布局：<base>/<appid>/<ver>/__APP__.wxapkg
    const p4 = path.join(tmp, 'Documents/app_data/radium/users/HASH/applet/packages', appid4, '100');
    fs.mkdirSync(p4, { recursive: true });
    fs.writeFileSync(path.join(p4, '__APP__.wxapkg'), 'V1MMWX-fake');
    // 3.x 布局：<base>/<appid>/<ver>.wxapkg
    const p3 = path.join(tmp, '.wxapplet/packages', appid3);
    fs.mkdirSync(p3, { recursive: true });
    fs.writeFileSync(path.join(p3, '14.wxapkg'), 'V1MMWX-fake');

    // 直接以 tmp 为基目录（模拟其中一条 platformBases 命中）
    const found = candidatePackages('darwin', {}, tmp);
    // candidatePackages 用的是 platformBases，不会用 tmp 本身；这里改走 walk 的等价断言：
    ok(Array.isArray(found), 'candidatePackages 返回数组');

    // 三条基目录各放一个包，且**各用不同 appid** —— 同一个 appid 出现在两个布局里
    // 会让"按 appid 计数"的断言自相矛盾（那是 fixture 的问题，不是代码的问题）。
    const fakeHome = path.join(tmp, 'home');
    const container = path.join(fakeHome, 'Library/Containers/com.tencent.xinWeChat/Data');
    const layouts = [
      // [说明, 相对容器路径, appid, 文件名, 期望推导方式]
      ['4.1.7+ radium/users/<hash>/applet/packages/<appid>/<ver>/__APP__.wxapkg',
        'Documents/app_data/radium/users/HASH/applet/packages', 'wx0123456789abcdee', '100', '__APP__.wxapkg', 'parent'],
      ['4.0.x  radium/Applet/packages/<appid>/<ver>/__APP__.wxapkg',
        'Documents/app_data/radium/Applet/packages', 'wx0123456789abcdef', '100', '__APP__.wxapkg', 'parent'],
      ['3.8.x  .wxapplet/packages/<appid>/<ver>.wxapkg',
        '.wxapplet/packages', 'wx0011223344556677', null, '14.wxapkg', 'grandparent'],
    ];
    const wantAppids = [];
    for (const [label, rel, appid, ver, file] of layouts) {
      const dir = ver ? path.join(container, rel, appid, ver) : path.join(container, rel, appid);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, file), 'V1MMWX-fake');
      wantAppids.push(appid);
      void label;
    }

    const hits = candidatePackages('darwin', {}, fakeHome);
    ok(hits.length >= 3, '至少命中三个包（三个主布局各一）', hits.length);
    const got = hits.map((h) => h.appid);
    for (const a of wantAppids) {
      ok(got.includes(a), '推导出 appid ' + a, got.join(','));
    }
    ok(new Set(got).size === 3, '三个 appid 互不重复（无串扰）', got.join(','));
    ok(hits.every((h) => /^wx[0-9a-f]{16}$/.test(h.appid)), '所有 appid 形如 wx + 16 位 hex');
    ok(hits.every((h) => fs.existsSync(h.file)), '所有 file 路径真实存在');
    ok(hits.every((h, i) => i === 0 || hits[i - 1].mtime >= h.mtime), '按 mtime 倒序排列');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- C2. 递归深度 ----------
console.log('[C2] walk 递归深度');
{
  // 4.1.7+ 的真实深度：users/{hash}/applet/packages/{appid}/{ver}/__APP__.wxapkg
  // 从基目录 'radium/users' 起算 —— users 是 depth 0 还是 1 取决于实现，
  // 这里不猜，直接把已知最深的真实布局造出来断言能扫到。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-depth-'));
  try {
    const fakeHome = path.join(tmp, 'home');
    const deep = path.join(
      fakeHome, 'Library/Containers/com.tencent.xinWeChat/Data',
      'Documents/app_data/radium/users/a3343a/applet/packages/wx0123456789abcdee/100'
    );
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, '__APP__.wxapkg'), 'V1MMWX-fake');
    const hits = candidatePackages('darwin', {}, fakeHome);
    ok(hits.length === 1, '扫到 4.1.7+ 最深布局（users/{hash}/applet/packages/{appid}/{ver}/）', hits.length);
    ok(hits[0] && hits[0].appid === 'wx0123456789abcdee', 'appid 正确', hits[0] && hits[0].appid);
    ok(hits[0] && hits[0].file === fs.realpathSync(path.join(deep, '__APP__.wxapkg')), 'file 路径正确');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- D. 其它平台不崩 ----------
console.log('[D] platformBases — linux / 未知平台');
{
  const bases = platformBases('linux', { HOME: '/home/fake' }, '/home/fake');
  ok(Array.isArray(bases) && bases.length === 3, 'linux 不崩且返回 3 条（沿用 Windows 布局，不越界访问）');
  const empty = platformBases('win32', {}, '/home/fake');
  ok(empty.every((b) => typeof b === 'string'), 'APPDATA 缺失时不抛异常');
}

// ---------- E. 重启提示按平台区分 ----------
console.log('[E] restartHint — 平台启动脚本提示');
{
  const macHint = restartHint('darwin');
  const winHint = restartHint('win32');
  ok(macHint.includes('启动.command') && !macHint.includes('启动.cmd'), 'darwin 提示 启动.command', macHint);
  ok(winHint.includes('启动.cmd') && !winHint.includes('启动.command'), 'win32 提示 启动.cmd', winHint);
}

// ---------- F. migrate-from-windows.js --target ----------
console.log('[F] migrate-from-windows.js — parseArgs 与 --target 隔离迁移');
{
  const p1 = parseArgs(['--target', '/tmp/tgt1', '/tmp/src1', '--dry']);
  ok(!p1.error && p1.src === '/tmp/src1' && p1.target === path.resolve('/tmp/tgt1') && p1.dry === true,
    '--target <dir> 在 src 之前时不误判位置参数，--dry 可放任意位置', JSON.stringify(p1));

  const p2 = parseArgs(['--dry', '/tmp/src2', '--target=/tmp/tgt2']);
  ok(!p2.error && p2.src === '/tmp/src2' && p2.target === path.resolve('/tmp/tgt2') && p2.dry === true,
    '支持 --target=<dir> 语法且 --dry 可前置', JSON.stringify(p2));

  const pMiss1 = parseArgs(['/tmp/src3', '--target']);
  ok(Boolean(pMiss1.error), '--target 缺值返回错误', JSON.stringify(pMiss1));

  const pMiss2 = parseArgs(['/tmp/src3', '--target', '--dry']);
  ok(Boolean(pMiss2.error), '--target 后直接跟 --dry 视为缺值错误', JSON.stringify(pMiss2));

  const pMiss3 = parseArgs(['/tmp/src3', '--target=']);
  ok(Boolean(pMiss3.error), '--target= 空值返回错误', JSON.stringify(pMiss3));

  ok(runMigrate(['/tmp/src3', '--target']) === 2, '--target 缺值时 runMigrate 返回退出码 2');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-migrate-'));
  try {
    const srcDir = path.join(tmp, 'win-src');
    const tgtDir = path.join(tmp, 'mac-tgt');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(tgtDir, { recursive: true });

    const srcState = {
      schemaVersion: 2,
      active: 'U1',
      accounts: { U1: { creds: { t: 'tok-new', d: 'dev-new' }, routes: [], runs: [], schedules: [] } },
    };
    const srcCfg = { baseUrl: 'https://new.example.edu/sunshine', signSecret: 'a'.repeat(64) };
    fs.writeFileSync(path.join(srcDir, 'state.json'), JSON.stringify(srcState, null, 2));
    fs.writeFileSync(path.join(srcDir, 'config.local.json'), JSON.stringify(srcCfg, null, 2));

    // 1) --dry 不写任何文件
    const rcDry = runMigrate([srcDir, '--target', tgtDir, '--dry']);
    ok(rcDry === 0, '--target + --dry 返回 0', rcDry);
    ok(!fs.existsSync(path.join(tgtDir, 'state.json')) && !fs.existsSync(path.join(tgtDir, 'config.local.json')),
      '--dry 未在目标目录写入文件');

    // 2) 实跑迁移到空目标目录
    const rcReal = runMigrate(['--target', tgtDir, srcDir]);
    ok(rcReal === 0, '--target 实跑返回 0', rcReal);
    const gotState = JSON.parse(fs.readFileSync(path.join(tgtDir, 'state.json'), 'utf8'));
    const gotCfg = JSON.parse(fs.readFileSync(path.join(tgtDir, 'config.local.json'), 'utf8'));
    ok(gotState.accounts.U1.creds.t === 'tok-new', 'state.json 已迁入目标目录');
    ok(gotCfg.baseUrl === srcCfg.baseUrl && gotCfg.signSecret === srcCfg.signSecret, 'config.local.json 已迁入目标目录');

    // 3) 目标已有文件时必须先备份再覆盖
    const oldState = { schemaVersion: 2, active: 'OLD', accounts: { OLD: { creds: { t: 'tok-old', d: 'dev-old' } } } };
    const oldCfg = { baseUrl: 'https://old.example.edu/sunshine', signSecret: 'b'.repeat(64) };
    fs.writeFileSync(path.join(tgtDir, 'state.json'), JSON.stringify(oldState, null, 2));
    fs.writeFileSync(path.join(tgtDir, 'config.local.json'), JSON.stringify(oldCfg, null, 2));

    const rcOverwrite = runMigrate([srcDir, `--target=${tgtDir}`]);
    ok(rcOverwrite === 0, '目标已有文件时使用 --target=<dir> 迁移返回 0', rcOverwrite);
    const entries = fs.readdirSync(tgtDir);
    const stateBaks = entries.filter((f) => /^state\.pre-migrate-.*\.json$/.test(f));
    const cfgBaks = entries.filter((f) => /^config\.local\.pre-migrate-.*\.json$/.test(f));
    ok(stateBaks.length === 1, '原 state.json 已生成备份文件', entries.join(','));
    ok(cfgBaks.length === 1, '原 config.local.json 已生成备份文件', entries.join(','));
    if (stateBaks.length === 1) {
      const bakSt = JSON.parse(fs.readFileSync(path.join(tgtDir, stateBaks[0]), 'utf8'));
      ok(bakSt.active === 'OLD', 'state.json 备份保留了旧内容');
    }
    if (cfgBaks.length === 1) {
      const bakCfg = JSON.parse(fs.readFileSync(path.join(tgtDir, cfgBaks[0]), 'utf8'));
      ok(bakCfg.baseUrl === oldCfg.baseUrl, 'config.local.json 备份保留了旧内容');
    }
    const finalState = JSON.parse(fs.readFileSync(path.join(tgtDir, 'state.json'), 'utf8'));
    const finalCfg = JSON.parse(fs.readFileSync(path.join(tgtDir, 'config.local.json'), 'utf8'));
    ok(finalState.active === 'U1' && finalCfg.baseUrl === srcCfg.baseUrl, '目标目录已更新为新迁移的内容');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(`\nmacOS 路径逻辑：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);