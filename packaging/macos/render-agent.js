#!/usr/bin/env node
// 渲染 macOS LaunchAgent plist 模板。纯 Node、无依赖，可在 Windows 上单测。
// 路径可能含空格/中文/&/< 等字符：作为 plist <string> 文本统一做 XML 转义，
// 不经过 sed，避免 BSD/GNU sed 差异与替换串里的 & 被当成匹配文本。
'use strict';
const fs = require('fs');
const path = require('path');

const LABEL = 'com.autocheckin.agent';
const PLACEHOLDER_RE = /__([A-Z][A-Z0-9_]*)__/g;

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function render(template, vars) {
  return String(template).replace(PLACEHOLDER_RE, (whole, key) => {
    if (!Object.prototype.hasOwnProperty.call(vars, key)) throw new Error('模板含未知占位符：' + whole);
    return escapeXml(vars[key]);
  });
}

function buildVars(o) {
  const required = ['nodeBin', 'runAgent', 'rootDir', 'logDir', 'caffeinate'];
  for (const k of required) {
    if (o[k] === undefined || o[k] === null || String(o[k]) === '') throw new Error('render 缺少字段：' + k);
  }
  return {
    LABEL: LABEL,
    NODE_DIR: path.dirname(path.resolve(o.nodeBin)),
    RUN_AGENT: path.resolve(o.runAgent),
    ROOT_DIR: path.resolve(o.rootDir),
    LOG_DIR: path.resolve(o.logDir),
    CAFFEINATE: String(o.caffeinate) === '1' ? '1' : '0',
  };
}

function renderFile(templatePath, vars) {
  const template = fs.readFileSync(templatePath, 'utf8');
  return render(template, vars);
}

function main(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '-h' || key === '--help') {
      console.log('用法：node render-agent.js --template <模板> --output <输出plist> --node-bin <node> --run-agent <run-agent.sh> --root-dir <仓库> --log-dir <日志目录> --caffeinate 0|1');
      return 0;
    }
    if (!key.startsWith('--') || i + 1 >= argv.length) throw new Error('参数无法识别：' + key);
    opts[key.slice(2)] = argv[++i];
  }
  const fields = ['template', 'output', 'node-bin', 'run-agent', 'root-dir', 'log-dir', 'caffeinate'];
  for (const f of fields) if (!opts[f]) throw new Error('缺少参数 --' + f);
  const vars = buildVars({
    nodeBin: opts['node-bin'], runAgent: opts['run-agent'], rootDir: opts['root-dir'],
    logDir: opts['log-dir'], caffeinate: opts.caffeinate,
  });
  const out = renderFile(opts.template, vars);
  fs.writeFileSync(opts.output, out, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(opts.output, 0o600);
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (e) { console.error('[render-agent] ' + (e && e.message || e)); process.exitCode = 1; }
}

module.exports = { LABEL, escapeXml, render, buildVars, renderFile };
