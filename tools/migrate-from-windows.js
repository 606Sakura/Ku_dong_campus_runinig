// 从 Windows 工作目录迁移动态凭据到本机（macOS 用户的主路径）。
//
// 为什么需要它：macOS 上没有可靠的自动取码后端（见 bind-wizard.js 的说明），
// 而 state.json 里装着绑定好的 token/device-id —— 那是登录后才存在的运行时值，
// 只能从一台已经跑通取码的机器搬过来。config.local.json 同理（平台地址 + 签名密钥）。
//
// 用法：
//   node tools/migrate-from-windows.js <Windows仓库目录> [--target <目标目录>] [--dry]
//
// 安全：密钥只打印长度与前 4 位；目标已有文件先备份，绝不静默覆盖。
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

const FILES = ['state.json', 'config.local.json'];

function parseArgs(argv) {
  let src = null;
  let target = ROOT;
  let dry = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry') {
      dry = true;
    } else if (a === '--target') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        return { src, target, dry, error: '--target 缺少目标目录参数' };
      }
      target = path.resolve(next);
      i++;
    } else if (a.startsWith('--target=')) {
      const val = a.slice('--target='.length);
      if (!val) {
        return { src, target, dry, error: '--target 缺少目标目录参数' };
      }
      target = path.resolve(val);
    } else if (a.startsWith('--')) {
      return { src, target, dry, error: `未知参数：${a}` };
    } else if (!src) {
      src = a;
    } else {
      return { src, target, dry, error: `多余的位置参数：${a}` };
    }
  }
  return { src, target, dry, error: null };
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, '')); }
  catch { return null; }
}

// 备份名带时间戳，不覆盖任何已有备份。
function backupName(base, dir) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const stem = path.basename(base).replace(/\.json$/, '');
  return path.join(dir, `${stem}.pre-migrate-${stamp}.json`);
}

function summarizeState(st) {
  const accounts = (st && st.accounts) || {};
  const ids = Object.keys(accounts);
  const active = st && st.active;
  const acc = (active && accounts[active]) || (ids.length === 1 ? accounts[ids[0]] : null);
  return {
    schemaVersion: st && st.schemaVersion,
    accounts: ids.length,
    active: active || null,
    hasCreds: Boolean(acc && acc.creds && acc.creds.t),
    hasDeviceId: Boolean(acc && acc.creds && acc.creds.d),
    routes: ((acc && acc.routes) || []).length,
    runs: ((acc && acc.runs) || []).length,
    schedules: ((acc && acc.schedules) || []).length,
  };
}

function summarizeConfig(cfg) {
  const b = cfg && cfg.baseUrl ? String(cfg.baseUrl) : '';
  const k = cfg && cfg.signSecret ? String(cfg.signSecret) : '';
  return {
    baseUrlLen: b.length,
    baseUrlHead: b ? b.slice(0, 24) : '(空)',
    signSecretLen: k.length,
    signSecretHead: k ? k.slice(0, 4) + '…' : '(空)',
    complete: Boolean(b && k),
  };
}

function printUsage() {
  console.error('用法：node tools/migrate-from-windows.js <Windows仓库目录> [--target <目标目录>] [--dry]');
  console.error('例：  node tools/migrate-from-windows.js /Volumes/WinRepo/auto-run-checkin');
  console.error('例：  node tools/migrate-from-windows.js /Volumes/WinRepo/auto-run-checkin --target /path/to/repo --dry');
}

function runMigrate(argv) {
  const parsed = parseArgs(argv || process.argv.slice(2));
  if (parsed.error) {
    console.error(`[迁移] ${parsed.error}`);
    printUsage();
    return 2;
  }
  if (!parsed.src) {
    printUsage();
    return 2;
  }
  const src = path.resolve(parsed.src);
  const target = parsed.target;
  const dry = parsed.dry;
  if (!fs.existsSync(src)) {
    console.error(`[迁移] 源目录不存在：${src}`);
    return 2;
  }

  const present = FILES.filter((f) => fs.existsSync(path.join(src, f)));
  if (!present.length) {
    console.error(`[迁移] 源目录里没有 state.json，也没有 config.local.json：${src}`);
    console.error('  请在 Windows 上确认这是 auto-run-checkin 的工作目录（不是只含源码的 clone）。');
    return 2;
  }

  // ---------- 预检 ----------
  console.log(`[迁移] 源目录：${src}`);
  console.log(`[迁移] 目标目录：${target}`);

  const stateSrc = path.join(src, 'state.json');
  if (fs.existsSync(stateSrc)) {
    const st = readJson(stateSrc);
    if (!st) {
      console.error('[迁移] state.json 不是合法 JSON，可能已损坏。中止。');
      return 1;
    }
    const sum = summarizeState(st);
    console.log('[迁移] state.json 摘要：');
    console.log(`         schemaVersion=${sum.schemaVersion}  账号=${sum.accounts}  active=${sum.active}`);
    console.log(`         含 token=${sum.hasCreds ? '是' : '否'}  含 device-id=${sum.hasDeviceId ? '是' : '否'}`);
    console.log(`         路线=${sum.routes}  本机记录=${sum.runs}  预约=${sum.schedules}`);
    if (!sum.hasCreds) {
      console.log('[迁移] ⚠ 该 state.json 里没有 token：迁过去仍需重新绑定。');
    }
  } else {
    console.log('[迁移] state.json：源目录没有（只迁配置，不迁账号）');
  }

  const cfgSrc = path.join(src, 'config.local.json');
  if (fs.existsSync(cfgSrc)) {
    const cfg = readJson(cfgSrc);
    if (!cfg) {
      console.error('[迁移] config.local.json 不是合法 JSON。中止。');
      return 1;
    }
    const c = summarizeConfig(cfg);
    console.log('[迁移] config.local.json 摘要：');
    console.log(`         baseUrl=${c.baseUrlHead}（${c.baseUrlLen} 字符）`);
    console.log(`         signSecret=${c.signSecretHead}（${c.signSecretLen} 字符）`);
    if (!c.complete) {
      console.log('[迁移] ⚠ 配置不完整：迁过去后服务可能起不来（macOS 不提供演示模式）。');
    }
  } else {
    console.log('[迁移] config.local.json：源目录没有（只迁账号，需另外配平台）');
  }

  if (dry) {
    console.log('[迁移] --dry：只报告，未写入任何文件。');
    return 0;
  }

  // ---------- 落盘 ----------
  fs.mkdirSync(target, { recursive: true });
  let copied = 0;
  for (const f of present) {
    const from = path.join(src, f);
    const to = path.join(target, f);
    let note = '';
    if (fs.existsSync(to)) {
      // 目标已存在：先备份。绝不静默覆盖用户现有凭据。
      const bak = backupName(to, target);
      fs.copyFileSync(to, bak);
      note = `（原文件已备份为 ${path.basename(bak)}）`;
    }
    fs.copyFileSync(from, to);
    copied++;
    console.log(`[迁移] ${f} → ${to}${note}`);
  }

  console.log(`[迁移] 完成：${copied} 个文件。`);
  console.log('[迁移] 下一步：node server.js  或双击 启动.command');
  if (!fs.existsSync(path.join(target, 'config.local.json'))) {
    console.log('[迁移] 注意：本机仍没有 config.local.json，请先运行 node tools/auto-config.js。');
  }
  return 0;
}

if (require.main === module) process.exit(runMigrate(process.argv.slice(2)));
module.exports = { parseArgs, runMigrate, main: runMigrate, summarizeState, summarizeConfig, backupName };