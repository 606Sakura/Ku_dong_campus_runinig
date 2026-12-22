// 敏感信息自检：扫 git 跟踪文件，防止真实学号/平台地址/密钥误入公开仓库。
// 用法：node tools/check-secrets.js [--root <dir>]  —— 命中即非零退出
// 环境：CHECK_SECRETS_ROOT=<dir>（测试用；优先级低于 --root，高于默认仓库根目录）
// 清单：仓库内有 .git 时用 git ls-files（已跟踪 + 未跟踪但未忽略）；无 .git（或 git
// 不可用）时按仓库根的 .gitignore 规则遍历目录，忽略其中列出的本地产物/真实配置。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_ROOT = path.join(__dirname, '..');

// 每条规则：{ name, re, allow }。allow 是允许出现的示例值/占位符。
const RULES = [
  { name: '13 位学号', re: /\b(19|20)\d{11}\b/g },
  { name: '中国大陆手机号', re: /\b1[3-9]\d{9}\b/g },
  { name: '疑似第三方收款号', re: new RegExp('LG' + '-GZ[0-9]{3,}', 'g') },
  { name: '硬编码长十六进制密钥', re: /\b[0-9a-f]{64}\b/gi },
  // 小程序 AppID：wx + 16 位 hex，能唯一定位到具体小程序
  { name: '小程序 AppID', re: new RegExp('(?<![0-9a-z])wx[0-9a-f]{16}(?![0-9a-z])', 'gi') },
  // 同一行出现一对高精度经纬度 = 泄露具体校园位置
  { name: 'GPS 经纬度对', re: /[1-5][0-9][.][0-9]{5,}[^0-9]{0,12}1[0-3][0-9][.][0-9]{5,}/g },
  // 注意：正则字面量里反斜杠写两个。早先写成四个，导致该规则永不命中。
  { name: '本地绝对路径（盘符开头）', re: new RegExp('[A-Za-z]:' + '\\\\', 'g') },
  // macOS/Linux 的个人目录：盘符规则查不出来，而泄露形式更常见（日志、报错、截图路径）。
  // 结尾必须跟分隔符，否则 /Users/ 这个词本身也会误报。
  { name: '本地绝对路径（POSIX 个人目录）', re: new RegExp('(?<![A-Za-z0-9_.-])/(?:Users|home)/[A-Za-z0-9._-]+/', 'g') },
];

// 这些值在测试与文档里是刻意保留的假样本。
const ALLOW = [
  '2000000000000',            // mock 平台的占位学号
  '11111111-2222-3333-4444-555555555555',
  'mock-secret-for-local-test-only',
  'wx0123456789abcdee',       // 解包测试用的假 AppID
  'wx0123456789abcdef', 'wx0011223344556677',   // verify_mac_paths.js 的三个假 AppID（与上一条同类，全段假值）
  '/Users/<',                 // 文档占位符 /Users/<你的用户名>/xxx，刻意不写真实用户名
  'C:\\Users\\fake',      // verify_mac_paths.js 的假 win32 路径（平台分支回归断言用）
];

const TEXT_EXT = new Set(['.js', '.json', '.md', '.html', '.cmd', '.ps1', '.sh', '.command', '.yml', '.yaml', '.txt', '']);

// 命令行：默认仍扫本脚本所在仓库；--root 或 CHECK_SECRETS_ROOT 仅供测试隔离使用。
function resolveRoot(argv = [], env = process.env) {
  let rootArg = env.CHECK_SECRETS_ROOT || env.KD_CHECK_SECRETS_ROOT || '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root') {
      if (i + 1 >= argv.length) throw new Error('--root 需要一个目录参数');
      rootArg = argv[++i];
    } else if (arg.startsWith('--root=')) {
      rootArg = arg.slice('--root='.length);
    } else {
      throw new Error('未知参数：' + arg + '（用法：node tools/check-secrets.js [--root <dir>]）');
    }
  }
  return path.resolve(rootArg || DEFAULT_ROOT);
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isEscaped(s, index) {
  let n = 0;
  for (let i = index - 1; i >= 0 && s[i] === '\\'; i--) n++;
  return n % 2 === 1;
}

// 把一条 gitignore glob 转成针对 POSIX 相对路径的正则：* / ? 不跨 /，** 可跨目录，
// 支持字符类、反斜杠转义以及 **/、/**、/**/ 三种目录语义。
function globToRegExp(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      if (i + 1 < pattern.length) out += escapeRegExp(pattern[++i]);
      else out += '\\\\';
      continue;
    }
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        let last = i;
        while (pattern[last + 1] === '*') last++;
        const atStart = i === 0;
        const prevSlash = i > 0 && pattern[i - 1] === '/';
        const nextSlash = pattern[last + 1] === '/';
        const atEnd = last === pattern.length - 1;
        if ((atStart || prevSlash) && nextSlash) {
          // "**/" 与 "/**/"：匹配零层或多层目录。
          out += '(?:.*/)?';
          i = last + 1; // 连后面的 / 一起消费
        } else if (prevSlash && atEnd) {
          // 尾随 "/**"：匹配目录里的所有内容，但不匹配目录本身。
          out += '.*';
          i = last;
        } else {
          out += '.*';
          i = last;
        }
      } else {
        out += '[^/]*';
      }
      continue;
    }
    if (ch === '?') { out += '[^/]'; continue; }
    if (ch === '[') {
      let j = i + 1;
      let neg = false;
      if (pattern[j] === '!' || pattern[j] === '^') { neg = true; j++; }
      let content = '';
      if (pattern[j] === ']') { content += '\\]'; j++; }
      let closed = false;
      for (; j < pattern.length; j++) {
        const c = pattern[j];
        if (c === '\\' && j + 1 < pattern.length) { content += '\\' + pattern[++j]; continue; }
        if (c === ']') { closed = true; break; }
        if (c === '[') { content += '\\['; continue; }
        if (c === '^' && content === '') { content += '\\^'; continue; }
        content += c;
      }
      if (closed) {
        // 否定字符类也不能吃掉路径分隔符。
        out += neg ? '[^/' + content + ']' : '[' + content + ']';
        i = j;
      } else {
        out += '\\[';
      }
      continue;
    }
    out += escapeRegExp(ch);
  }
  return new RegExp('^' + out + '$');
}

// 解析仓库根 .gitignore。顺序敏感：后面的规则（尤其 !否定）覆盖前面的。
function parseGitignore(text) {
  const rules = [];
  for (const rawLine of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    let line = rawLine;
    // git 忽略行尾未转义的空格/Tab；转义的空格保留给 glob 编译。
    let end = line.length;
    while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t') && !isEscaped(line, end - 1)) end--;
    line = line.slice(0, end);
    if (!line || line[0] === '#') continue; // 空行与注释

    let negated = false;
    if (line[0] === '!') { negated = true; line = line.slice(1); }
    if (!line) continue;

    let dirOnly = false;
    if (line.endsWith('/') && !isEscaped(line, line.length - 1)) {
      dirOnly = true;
      line = line.replace(/\/+$/, '');
    }

    let anchored = false;
    if (line.startsWith('/')) { anchored = true; line = line.slice(1); }
    if (!line) continue;
    // 除末尾目录斜线外，任何斜线都让模式相对 .gitignore 所在目录（这里是仓库根）锚定。
    if (line.includes('/')) anchored = true;

    let regex;
    try { regex = globToRegExp(line); } catch { continue; }
    rules.push({ source: rawLine, pattern: line, negated, dirOnly, anchored, regex });
  }
  return rules;
}

function loadIgnoreRules(root) {
  const ignoreFile = path.join(root, '.gitignore');
  try {
    return parseGitignore(fs.readFileSync(ignoreFile, 'utf8'));
  } catch {
    return [];
  }
}

// 判断单个相对路径是否被规则忽略。目录被忽略时 walk 会直接剪枝，不会再进入，
// 这与 git 的“父目录已被排除时无法再用 ! 找回内部文件”一致。
function isIgnored(rules, relPath, isDir) {
  let ignored = false;
  const base = relPath.slice(relPath.lastIndexOf('/') + 1);
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    const target = rule.anchored ? relPath : base;
    if (!rule.regex.test(target)) continue;
    ignored = !rule.negated;
  }
  return ignored;
}

// git 的 stdout 写到临时文件而不是 pipe：某些受限 Windows 沙箱里 Node 子进程的
// 命名管道会 EPERM，而文件重定向在所有平台都可用。清单本身仍是原样的 git ls-files。
function listGitFiles(root) {
  let tmpDir = null;
  let fd = null;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-secrets-git-'));
    const outFile = path.join(tmpDir, 'ls-files.out');
    fd = fs.openSync(outFile, 'w+');
    const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: root,
      stdio: ['ignore', fd, 'ignore'],
      windowsHide: true,
    });
    if (r.error || r.status !== 0) return null;
    return fs.readFileSync(outFile, 'utf8').split('\0').filter(Boolean);
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
  }
}

function walkFiles(root, rules) {
  const out = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue; // 仓库元数据永远不是待扫描内容
      const abs = path.join(dir, entry.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      const isDir = entry.isDirectory();
      if (isIgnored(rules, rel, isDir)) continue;
      if (isDir) walk(abs);
      else out.push(rel);
    }
  })(root);
  return out;
}

function listFiles(root, rules = loadIgnoreRules(root)) {
  // 手工指定的目录若无自己的 .git，不要向上借用父仓库的索引。
  if (fs.existsSync(path.join(root, '.git'))) {
    const gitFiles = listGitFiles(root);
    if (gitFiles !== null) return gitFiles;
  }
  return walkFiles(root, rules);
}

function scanFiles(root, files) {
  const findings = [];
  const mask = (s) => s.replace(/[0-9a-f]/gi, (c, i) => (i < 3 || i > s.length - 4 ? c : '*'));
  for (const rel of files) {
    if (!TEXT_EXT.has(path.extname(rel))) continue;
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) continue;
    const text = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '');
    const lines = text.split('\n');
    for (const rule of RULES) {
      lines.forEach((line, idx) => {
        rule.re.lastIndex = 0;
        let m;
        while ((m = rule.re.exec(line)) !== null) {
          const hit = m[0];
          if (ALLOW.some((a) => hit.includes(a) || a.includes(hit))) continue;
          findings.push({ rel, line: idx + 1, rule: rule.name, hit: mask(hit) });
        }
      });
    }
  }
  return findings;
}

function runCheck(root = DEFAULT_ROOT) {
  const absRoot = path.resolve(root);
  const rules = loadIgnoreRules(absRoot);
  const files = listFiles(absRoot, rules);
  const findings = scanFiles(absRoot, files);
  return { root: absRoot, files, findings };
}

function main(argv = process.argv.slice(2), env = process.env) {
  let root;
  try {
    root = resolveRoot(argv, env);
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      throw new Error('根目录不存在或不是目录：' + root);
    }
  } catch (e) {
    console.error('[check-secrets] ' + e.message);
    return 1;
  }

  const { files, findings } = runCheck(root);
  if (!findings.length) {
    console.log(`[check-secrets] 通过：${files.length} 个文件未命中敏感模式`);
    return 0;
  }

  console.error(`[check-secrets] 命中 ${findings.length} 处，禁止提交：\n`);
  for (const f of findings) console.error(`  ${f.rel}:${f.line}  ${f.rule}  ${f.hit}`);
  console.error('\n真实值请移到 config.local.json（已被 .gitignore 排除），或替换为占位符。');
  return 1;
}

if (require.main === module) process.exit(main());

module.exports = {
  DEFAULT_ROOT,
  RULES,
  ALLOW,
  TEXT_EXT,
  resolveRoot,
  globToRegExp,
  parseGitignore,
  loadIgnoreRules,
  isIgnored,
  listGitFiles,
  walkFiles,
  listFiles,
  scanFiles,
  runCheck,
  main,
};
