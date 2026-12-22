// check-secrets 回归自检（零依赖、跨平台、全程只用系统临时目录）。
//
// 覆盖：
//   A. 无 .git：根 .gitignore 列出的 QA 产物含假学号 → 通过；相同内容进未忽略源文件 → 失败
//   B. .gitignore 语法：注释/空行、目录、前导斜线、glob、**、!否定（state.example.json）
//   C. 有 .git：保留 git ls-files 清单；正常项目通过，未忽略注入与已跟踪但被忽略的文件仍被拦
// 用法：node tools/verify_check_secrets.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const checker = require('./check-secrets.js');

const SCRIPT = path.join(__dirname, 'check-secrets.js');
// 不在 ALLOW 里的假 13 位学号。运行时拼出字面量，免得本脚本自己也被 check-secrets 命中。
const FAKE_ID = '2026' + '123456789';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-check-secrets-'));
const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-check-secrets-log-'));
let pass = 0;
let fail = 0;
let skipped = 0;
let runSeq = 0;

function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '\n      ' + String(extra).replace(/\n/g, '\n      ') : '')); }
}

function write(root, rel, text) {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

function writeMany(root, files) {
  fs.mkdirSync(root, { recursive: true });
  for (const [rel, text] of Object.entries(files)) write(root, rel, text);
}

function describe(r) {
  if (!r) return '';
  if (r.error) return 'spawn error: ' + r.error.message;
  return 'exit=' + r.status + '\nstdout=' + r.stdout.trim() + '\nstderr=' + r.stderr.trim();
}

// 子进程 stdout/stderr 走临时文件，而不是 Node 默认的 pipe：部分受限 Windows 沙箱里
// 创建命名管道会 EPERM。这里只验证 CLI 的退出码与输出，方式不影响结论。
function runCli(root, opts = {}) {
  const n = ++runSeq;
  const outFile = path.join(logsDir, 'out-' + n + '.txt');
  const errFile = path.join(logsDir, 'err-' + n + '.txt');
  let outFd = null;
  let errFd = null;
  try {
    outFd = fs.openSync(outFile, 'w');
    errFd = fs.openSync(errFile, 'w');
    const args = [SCRIPT];
    if (root !== null && !opts.envOnly) args.push('--root', root);
    const env = { ...process.env };
    delete env.CHECK_SECRETS_ROOT;
    delete env.KD_CHECK_SECRETS_ROOT;
    if (opts.envOnly) env.CHECK_SECRETS_ROOT = root;
    const r = spawnSync(process.execPath, args, {
      cwd: opts.cwd || (root || undefined),
      env,
      stdio: ['ignore', outFd, errFd],
      windowsHide: true,
    });
    return {
      status: r.status,
      signal: r.signal,
      error: r.error,
      stdout: fs.readFileSync(outFile, 'utf8'),
      stderr: fs.readFileSync(errFile, 'utf8'),
    };
  } finally {
    if (outFd !== null) { try { fs.closeSync(outFd); } catch {} }
    if (errFd !== null) { try { fs.closeSync(errFd); } catch {} }
  }
}

function runGit(root, args) {
  const r = spawnSync('git', args, {
    cwd: root,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return !r.error && r.status === 0;
}

let cleanupError = null;
try {
  ok(typeof checker.runCheck === 'function' && typeof checker.isIgnored === 'function',
    'require 只导出 API，不在加载时执行主流程');

  // ---------------------------------------------------------------------------
  console.log('[A] 无 .git：.gitignore 里的 QA 产物不误报，未忽略源文件照常拦截');
  {
    const root = path.join(base, 'a-nogit');
    writeMany(root, {
      '.gitignore': [
        '# QA 产物',
        '',
        'tools/qa/output/',
        'tools/qa/*-results.json',
        'tools/qa/*.txt',
        '*.png',
      ].join('\n') + '\n',
      'tools/qa/output/qa-results.json': '{"account":"' + FAKE_ID + '"}\n',
      'tools/qa/qa-results.json': '{"account":"' + FAKE_ID + '"}\n',
      'tools/qa/qa-visual-transcript.txt': '13-digit ' + FAKE_ID + '\n',
      'tools/qa/dashboard-1440.png': FAKE_ID,
      'index.html': '<!doctype html><p>ok</p>\n',
    });

    ok(!fs.existsSync(path.join(root, '.git')), '夹具确实没有 .git');
    let r = runCli(root, { envOnly: true });
    ok(r.status === 0 && r.stdout.includes('通过'),
      '无 .git + 被忽略 QA 文件含假学号 → 通过（CHECK_SECRETS_ROOT 指定目录）', describe(r));

    write(root, 'src/copied-qa.txt', '{"account":"' + FAKE_ID + '"}\n');
    r = runCli(root);
    ok(r.status === 1, '相同内容放进未忽略源文件 → 仍失败', describe(r));
    ok(r.stderr.includes('src/copied-qa.txt') && r.stderr.includes('13 位学号'),
      '失败输出定位 src/copied-qa.txt 与「13 位学号」规则', describe(r));
  }

  // ---------------------------------------------------------------------------
  console.log('[B] .gitignore 规则：注释/空行、目录、前导斜线、glob、**、否定');
  {
    const root = path.join(base, 'b-rules');
    writeMany(root, {
      '.gitignore': [
        '# 注释行',
        '',
        'ignored-dir/',
        '/only-root.txt',
        '*.tmp',
        'docs/**/draft-*.md',
        'state*.json',
        '!state.example.json',
        'tools/qa/output/',
        'tools/qa/*-results.json',
        'tools/qa/*.txt',
        '*.png',
      ].join('\n') + '\n',
      // 以下都应被忽略（内容里放假学号）
      'ignored-dir/deep/nested.js': 'const id = "' + FAKE_ID + '";\n',
      'nested/ignored-dir/deeper/file.txt': FAKE_ID + '\n',
      'only-root.txt': FAKE_ID + '\n',
      'src/cache.tmp': FAKE_ID + '\n',
      'docs/draft-a.md': FAKE_ID + '\n',
      'docs/sub/deeper/draft-b.md': FAKE_ID + '\n',
      'state.json': '{"id":"' + FAKE_ID + '"}\n',
      'nested/state.local.json': '{"id":"' + FAKE_ID + '"}\n',
      'tools/qa/qa-results.json': '{"id":"' + FAKE_ID + '"}\n',
      'tools/qa/qa-cli-transcript.txt': FAKE_ID + '\n',
      'tools/qa/output/page.yml': 'id: ' + FAKE_ID + '\n',
      // 以下当前都不该被忽略，先放无敏感内容；后面逐类写入假学号确认能被扫到
      'src/only-root.txt': 'safe\n',
      'docs/keep.md': 'safe\n',
      'state.example.json': '{"id":"2000000000000"}\n',
      'src/file.tmpx.txt': 'safe\n',
      'src/cache.tmp.keep.js': 'safe\n',
      'docs/draft-a.txt': 'safe\n',
      'tools/qa/qa-scenarios.js': 'safe\n',
      'tools/qa/notes.md': 'safe\n',
      'output/keep.txt': 'safe\n',
    });

    let r = runCli(root);
    ok(r.status === 0, '被忽略的各类假学号都未进入扫描 → 通过', describe(r));

    // 前导斜线只锚定仓库根：同名文件放到子目录后不应再被忽略。
    write(root, 'src/only-root.txt', FAKE_ID + '\n');
    r = runCli(root);
    ok(r.status === 1 && r.stderr.includes('src/only-root.txt'),
      '前导斜线 /only-root.txt 不误伤同名子目录文件 src/only-root.txt', describe(r));
    write(root, 'src/only-root.txt', 'safe\n');

    // 否定规则：state*.json 命中 state.json，但 !state.example.json 必须恢复扫描。
    write(root, 'state.example.json', '{"id":"' + FAKE_ID + '"}\n');
    r = runCli(root);
    ok(r.status === 1 && r.stderr.includes('state.example.json'),
      '否定规则 !state.example.json 恢复扫描，内容含假学号 → 失败', describe(r));
    ok(!r.stderr.includes('  state.json:'), '被忽略的 state.json 不误报', describe(r));

    // 逐类确认通配符没有扩大化：两种 glob、**、目录规则均不应吞掉这些未忽略文件。
    const shouldBeScanned = [
      ['docs/keep.md', FAKE_ID + '\n'],
      ['src/file.tmpx.txt', FAKE_ID + '\n'],
      ['src/cache.tmp.keep.js', 'const id = "' + FAKE_ID + '";\n'],
      ['docs/draft-a.txt', FAKE_ID + '\n'],
      ['tools/qa/qa-scenarios.js', 'const id = "' + FAKE_ID + '";\n'],
      ['tools/qa/notes.md', FAKE_ID + '\n'],
      ['output/keep.txt', FAKE_ID + '\n'],
    ];
    for (const [rel, content] of shouldBeScanned) write(root, rel, content);
    r = runCli(root);
    for (const [rel] of shouldBeScanned) {
      ok(r.status === 1 && r.stderr.includes(rel),
        '通配规则未误忽略：' + rel + ' 能被扫描到', describe(r));
    }
  }

  // ---------------------------------------------------------------------------
  console.log('[C] 有 .git：保留 git ls-files 清单，正常项目通过、注入仍失败');
  {
    const root = path.join(base, 'c-git');
    writeMany(root, {
      '.gitignore': [
        'state*.json',
        '!state.example.json',
        '*.tmp',
        '*.generated.js',
        'tools/qa/output/',
        'tools/qa/*-results.json',
      ].join('\n') + '\n',
      'package.json': '{"name":"fixture","private":true}\n',
      'index.js': "console.log('safe');\n",
      'state.example.json': '{"id":"2000000000000"}\n',
      // 以下三个都被 .gitignore 忽略，且含假学号；正常项目应通过
      'state.json': '{"id":"' + FAKE_ID + '"}\n',
      'local.tmp': FAKE_ID + '\n',
      'tracked.generated.js': 'const id = "' + FAKE_ID + '";\n',
      'tools/qa/output/qa-results.json': '{"id":"' + FAKE_ID + '"}\n',
    });

    if (spawnSync('git', ['--version'], { stdio: 'ignore', windowsHide: true }).status !== 0) {
      skipped++;
      console.log('  [skip] 本机没有可用的 git，跳过有 git 模式用例');
    } else {
      ok(runGit(root, ['init', '-q']), '临时夹具 git init');
      ok(runGit(root, ['add', '-A']), 'git add -A（.gitignore 生效，被忽略文件未暂存）');

      let r = runCli(root);
      ok(r.status === 0 && r.stdout.includes('通过'),
        '有 git 的正常项目：已暂存安全文件 + 被忽略文件含假学号 → 通过', describe(r));

      write(root, 'src/injected.js', "const id = '" + FAKE_ID + "';\n");
      r = runCli(root);
      ok(r.status === 1 && r.stderr.includes('src/injected.js'),
        '有 git：故意向未忽略的新文件注入假学号 → 失败', describe(r));
      fs.rmSync(path.join(root, 'src', 'injected.js'), { force: true });

      ok(runGit(root, ['add', '-f', 'tracked.generated.js']), 'git add -f tracked.generated.js（模拟已被跟踪的忽略文件）');
      r = runCli(root);
      ok(r.status === 1 && r.stderr.includes('tracked.generated.js'),
        '有 git：已跟踪但被 .gitignore 命中的文件仍在清单里 → 注入仍失败', describe(r));
    }
  }
} catch (e) {
  ok(false, '测试中出现未捕获异常', e && e.stack ? e.stack : String(e));
} finally {
  for (const dir of [base, logsDir]) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
    catch (e) { cleanupError = (cleanupError ? cleanupError + '\n' : '') + dir + ': ' + e.message; }
  }
}
if (cleanupError) ok(false, '清理系统临时目录', cleanupError);

console.log('\n' + (fail ? '✗' : '✓') + ' verify_check_secrets：' + pass + ' 项通过' +
  (skipped ? '，' + skipped + ' 组跳过' : '') + (fail ? '，' + fail + ' 项失败' : ''));
process.exitCode = fail ? 1 : 0;
