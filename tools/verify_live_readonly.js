// 可选的真实上游只读验收（不进 npm test，避免自检触网）。
// 用临时复制的 state + 本机真实 config 启动服务，只发 GET；绝不调用 /bind /run /schedule 写接口。
// 输出只含状态码、阈值和安全摘要，不打印姓名/学号/token/平台地址。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.KD_LIVE_PORT) || 18987;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
async function get(p, timeout) {
  const r = await fetch(BASE + p, { signal: AbortSignal.timeout(timeout || 20000) });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return { status: r.status, body, text };
}
(async () => {
  const cfg = path.join(ROOT, 'config.local.json');
  const st = path.join(ROOT, 'state.json');
  if (!fs.existsSync(cfg) || !fs.existsSync(st)) {
    console.log(JSON.stringify({ skipped: true, reason: '缺 config.local.json 或 state.json' }));
    process.exit(2);
  }
  const before = { cfg: sha(cfg), state: sha(st) };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-live-readonly-'));
  const copy = path.join(tmpDir, 'state.json');
  fs.copyFileSync(st, copy);
  const env = Object.assign({}, process.env, { PORT: String(PORT), HOST: '127.0.0.1', KD_STATE_FILE: copy });
  for (const k of ['KD_BASE', 'KD_SIGN_SECRET', 'KD_SCHOOL_LAT', 'KD_SCHOOL_LNG']) delete env[k];
  let app, out = [];
  let report = { ok: false };
  try {
    app = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    app.stdout.on('data', (c) => out.push(String(c)));
    app.stderr.on('data', (c) => out.push(String(c)));
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if (app.exitCode !== null) throw new Error('service exited ' + app.exitCode);
      try { const r = await get('/state', 1000); if (r.status === 200) { ready = true; break; } } catch {}
      await sleep(150);
    }
    if (!ready) throw new Error('service not ready');
    const diag = await get('/diagnose?probe=1', 60000);
    const d = diag.body || {};
    const p = d.probes || {};
    const probe = (x) => x && { httpStatus: x.httpStatus, platformCode: x.platformCode, ok: x.ok, kind: x.kind };
    report.diagnose = {
      status: diag.status, demo: d.demo, hasAccount: !!d.account, hasCreds: d.account && d.account.hasCreds,
      pendingSchedules: d.account && d.account.pendingSchedules, authState: d.authState,
      probes: { profile: probe(p.profile), rules: probe(p.rules), routes: probe(p.routes) },
    };
    const rules = await get('/rules', 30000);
    const b = rules.body || {};
    const r = b.rules || {};
    report.rules = {
      status: rules.status,
      error: rules.status === 200 ? null : b.error,
      kind: b.kind, needsAuth: b.needsAuth,
      rules: { runAvailableNow: r.runAvailableNow, minDistance: r.minDistance, minDuration: r.minDuration,
        maxDuration: r.maxDuration, minPace: r.minPace, maxPace: r.maxPace, maxDailyRuns: r.maxDailyRuns },
      timeRange: b.timeRange, distRange: b.distRange, paceRange: b.paceRange,
      windowSource: b.windowSource, window: b.window,
    };
    const authProbe = report.diagnose.probes && report.diagnose.probes.profile && report.diagnose.probes.profile.kind;
    report.ok = true;
    report.conclusion = authProbe === 'auth'
      ? '真实凭据当前已失效（只读探活 auth）；未触发重绑，待用户自行更新。'
      : (authProbe === 'network' ? '真实上游不可达/超时（只读探活 network）。' : (authProbe ? '真实只读探活通过。' : '上游未返回分类。'));
  } catch (e) {
    report.error = String(e && e.message || e);
  } finally {
    if (app && app.exitCode === null) { try { app.kill(); } catch {} await sleep(300); }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
  const after = { cfg: sha(cfg), state: sha(st) };
  report.realConfigUnchanged = before.cfg === after.cfg;
  report.realStateUnchanged = before.state === after.state;
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok && report.realConfigUnchanged && report.realStateUnchanged ? 0 : 1);
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
