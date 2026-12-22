// U03/U04/U09 的隔离验收：纯逻辑 + 本地 mock 全链路。
// 不触真实平台/微信，不读写真实 state.json/config.local.json。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const core = require('../schedule-core.js');

const ROOT = path.join(__dirname, '..');
const MOCK_PORT = Number(process.env.KD_UPGRADE_MOCK_PORT) || 8817;
const APP_PORT = Number(process.env.KD_UPGRADE_APP_PORT) || 8818;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;
const SECRET = 'mock-secret-for-local-test-only';
let pass = 0, fail = 0;
const failed = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; failed.push(name); console.log('  ✗ ' + name + (detail === undefined ? '' : ' → ' + JSON.stringify(detail))); }
}
async function req(url, opt) {
  try {
    const r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(8000) }, opt || {}));
    const text = await r.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    return { status: r.status, body, text };
  } catch (e) { return { status: 0, body: null, text: String(e && e.message || e) }; }
}
const post = (url, obj) => req(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj || {}) });
const code = (t) => Buffer.from(JSON.stringify({ t, d: 'dev_' + t.slice(-8), f: '' })).toString('base64');
function bjDate(ms) { return new Date(ms + 8 * 3600e3).toISOString().slice(0, 10); }
function addDate(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(150);
  }
  throw new Error('等待超时：' + label);
}
async function waitReady(url, proc, out, label) {
  await waitFor(async () => {
    if (proc.exitCode !== null) throw new Error(`${label} 提前退出(${proc.exitCode})：` + out.join('').slice(-400));
    return (await req(url)).status > 0;
  }, 15000, label);
}

async function pure() {
  console.log('[A] 纯逻辑：授权分类、时间、安全范围、计划与重试');
  check('HTTP 401/403 → auth', core.classifyPlatformError({ status: 401, json: null }) === 'auth' && core.classifyPlatformError({ status: 403, json: null }) === 'auth');
  check('平台信封 code=401 → auth', core.classifyPlatformError({ status: 200, json: { code: 401, message: 'x' } }) === 'auth');
  check('HTTP 503/status 0 → network', core.classifyPlatformError({ status: 503 }) === 'network' && core.classifyPlatformError({ status: 0 }) === 'network');
  check('普通业务文案含登录二字不误判', core.classifyPlatformError({ status: 200, json: { code: 500, message: '完成登录任务可领积分' } }) === 'business');
  check('明确“token 已失效”才归 auth', core.classifyPlatformError({ status: 200, json: { code: 500, message: 'token 已失效' } }) === 'auth');
  const day = core.beijingDateTimeMs('2026-12-23', 7 * 60 + 30);
  check('北京时间解析无宿主时区依赖', core.beijingDateString(day) === '2026-12-23' && core.beijingMinutes(day) === 450 && day === Date.UTC(2026, 11, 22, 23, 30));
  check('跨月加日正确', core.addBeijingDays('2026-12-31', 1) === '2027-01-01');
  const safety = core.deriveSafetyRanges({ minDistance: 1, minDuration: 180, maxDuration: 600, minPace: 180, maxPace: 600 }, { distanceKm: 2, durationSec: 420 });
  check('安全时长/距离/配速区间由平台规则推导', safety.timeRange.min >= 360 && safety.timeRange.max <= 600 && safety.timeRange.default === 420 && safety.distRange.min > 0 && safety.paceRange.max === 600, safety);
  const now = Date.parse('2026-12-22T08:00:00+08:00');
  const policy = core.normalizePolicy({ window: { start: '07:30', end: '21:30' }, maxDaysAhead: 30, allowedWeekdays: [1, 2, 3, 4, 5], maxPerDay: 1, dailyKmCap: 3 }, 'school');
  const plan = core.buildSchedulePlan({ nowMs: now, mode: 'entries', entries: [{ date: '2026-12-23', time: '10:05' }], timeMode: 'custom', time: '10:05', distanceKm: 1.2, durationSec: 300, routeId: 61, studentId: 's', window: Object.assign({ source: 'school' }, policy.window), policy, existing: [], runs: [] });
  check('预约计划固定北京时间且落在校规窗口', plan.entries && plan.entries.length === 1 && plan.entries[0].plannedAt === Date.parse('2026-12-23T10:05:00+08:00') && plan.entries[0].windowSource === 'school', plan);
  const openPolicy = core.normalizePolicy({ window: policy.window, maxDaysAhead: 30 }, 'none');
  const conflict = core.buildSchedulePlan({ nowMs: now, mode: 'entries', entries: [{ date: '2026-12-23', time: '10:05' }], timeMode: 'custom', time: '10:05', distanceKm: 1.2, durationSec: 300, routeId: 61, studentId: 's', window: policy.window, policy: openPolicy, existing: plan.entries.map((e) => ({ id: 'old', plannedAt: e.plannedAt, status: 'pending' })), runs: [] });
  check('同账号时间冲突被标出', conflict.entries[0].conflict === true);
  const capPolicy = core.normalizePolicy({ window: policy.window, maxDaysAhead: 30, dailyKmCap: 3 }, 'school');
  const capped = core.buildSchedulePlan({ nowMs: now, mode: 'entries', entries: [{ date: '2026-12-23', time: '10:05' }], timeMode: 'custom', time: '10:05', distanceKm: 2.2, durationSec: 300, window: policy.window, policy: capPolicy, existing: [{ id: 'old', plannedAt: plan.entries[0].plannedAt, status: 'pending', distanceKm: 1.2 }], runs: [] });
  check('校规每日里程上限生效并给出跳过原因', capped.entries.length === 0 && capped.skipped.some((s) => /每日里程上限/.test(s.reason)), capped);
  const r1 = core.decideWindowRetry({ nowMs: now, window: { startMin: 450, endMin: 1260 }, windowRetries: 0 });
  check('窗口外给下一次 30 分钟重试', r1.retry === true && r1.nextAttemptAt === now + 30 * 60 * 1000 && r1.windowRetries === 1, r1);
  const late = Date.parse('2026-12-22T20:45:00+08:00');
  const r2 = core.decideWindowRetry({ nowMs: late, window: { startMin: 420, endMin: 1260 }, windowRetries: 2 });
  check('下一次将超过当日窗口结束则停止重试', r2.retry === false && /超出/.test(r2.reason), r2);
  check('批次摘要对排序稳定', core.batchDigest({ distanceKm: 1.2, durationSec: 300, routeId: 61, plannedAts: [1, 2] }) === core.batchDigest({ plannedAts: [2, 1], distanceKm: 1.2, durationSec: 300, routeId: 61 }));
  check('批次摘要改时间或路线会变化', core.batchDigest({ distanceKm: 1.2, durationSec: 300, routeId: 61, plannedAts: [1, 2] }) !== core.batchDigest({ distanceKm: 1.2, durationSec: 300, routeId: 61, plannedAts: [1, 3] }) && core.batchDigest({ distanceKm: 1.2, durationSec: 300, routeId: 61, plannedAts: [1, 2] }) !== core.batchDigest({ distanceKm: 1.2, durationSec: 300, routeId: 62, plannedAts: [1, 2] }));
}

async function e2e() {
  console.log('[B] 本地假平台全链路：规则/预览/批次/授权暂停/重绑恢复/成功状态机');
  const stateFile = path.join(os.tmpdir(), `kd-upgrade-state-${process.pid}-${Date.now()}.json`);
  const outMock = [], outApp = [];
  const envMock = Object.assign({}, process.env, { PORT: String(MOCK_PORT), KD_MOCK_WINDOW: 'open', KD_SIGN_SECRET: SECRET, KD_TIME_SCALE: '0.01', KD_MOCK_STUDENT: 'UPG00000001' });
  const envApp = Object.assign({}, process.env, { PORT: String(APP_PORT), KD_BASE: MOCK, KD_SIGN_SECRET: SECRET, KD_STATE_FILE: stateFile, KD_TIME_SCALE: '0.01', KD_TICK_MS: '200' });
  let mock, app;
  try {
    mock = spawn(process.execPath, [path.join(ROOT, 'tools', 'mock-platform.js')], { cwd: ROOT, env: envMock, stdio: ['ignore', 'pipe', 'pipe'] });
    mock.stdout.on('data', (c) => outMock.push(String(c))); mock.stderr.on('data', (c) => outMock.push(String(c)));
    await waitReady(MOCK + '/mock/log', mock, outMock, '假平台');
    app = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env: envApp, stdio: ['ignore', 'pipe', 'pipe'] });
    app.stdout.on('data', (c) => outApp.push(String(c))); app.stderr.on('data', (c) => outApp.push(String(c)));
    await waitReady(APP + '/state', app, outApp, '被测服务');

    const oldCode = code('auth-old-token-0000');
    const newCode = code('auth-new-token-0000');
    let r = await post(APP + '/bind', { code: oldCode });
    check('旧授权可绑定', r.status === 200 && r.body.ok === true, r);
    r = await req(APP + '/routes?lat=31&lng=121');
    check('取路线成功', r.status === 200 && r.body.routes.length === 2, r);
    r = await post(APP + '/routes/select', { routeId: 61 });
    check('选定路线 61', r.status === 200 && r.body.ok === true, r);
    r = await req(APP + '/rules');
    check('/rules 下发安全范围与窗口来源', r.status === 200 && r.body.timeRange && r.body.distRange && r.body.paceRange && r.body.windowSource, r);
    const dk = r.body.defaults.distanceKm || 1.2;
    const ds = r.body.defaults.durationSec || 300;
    const today = bjDate(Date.now());
    const tomorrow = addDate(today, 1);
    const body = { mode: 'entries', entries: [{ date: tomorrow, time: '10:05' }], timeMode: 'custom', time: '10:05', distanceKm: dk, durationSec: ds, routeId: 61 };
    const pv = await post(APP + '/schedule/preview', body);
    check('预览生成未来计划且不写预约', pv.status === 200 && pv.body.entries.length === 1 && pv.body.entries[0].time === '10:05', pv.body);
    let st = (await req(APP + '/state')).body;
    check('预览只读：state 仍无 schedules', Array.isArray(st.schedules) && st.schedules.length === 0, st);
    const cf = await post(APP + '/schedule/confirm', body);
    check('批次确认签发一次性令牌', cf.status === 200 && typeof cf.body.confirmToken === 'string' && cf.body.count === 1, cf.body);
    const batchBody = { entries: cf.body.entries, distanceKm: cf.body.params.distanceKm, durationSec: cf.body.params.durationSec, routeId: cf.body.params.routeId, confirmToken: cf.body.confirmToken };
    const ba = await post(APP + '/schedule/batch', batchBody);
    check('批次落库创建 pending 任务', ba.status === 200 && ba.body.jobs.length === 1 && ba.body.jobs[0].status === 'pending' && ba.body.jobs[0].routeId === 61, ba.body);
    check('令牌重放被拒绝', (await post(APP + '/schedule/batch', batchBody)).status === 403);
    const pv2 = await post(APP + '/schedule/preview', body);
    check('再次预览同时间标记冲突', pv2.status === 200 && pv2.body.entries[0].conflict === true, pv2.body);
    const cf2 = await post(APP + '/schedule/confirm', body);
    const ba2 = await post(APP + '/schedule/batch', { entries: cf2.body.entries, distanceKm: dk, durationSec: ds, routeId: 61, confirmToken: cf2.body.confirmToken });
    check('批次冲突原子拒绝（不产生半批）', ba2.status === 409, ba2.body);
    st = (await req(APP + '/state')).body;
    check('冲突后仍只有一条预约', st.schedules.length === 1, st.schedules);

    // 旧单条 API 仍兼容；创建一个很快到点的任务验证 auth 暂停→重绑恢复。
    const dueAt = Date.now() + 1800;
    let sg = await post(APP + '/confirm', { distanceKm: 1.2, durationSec: 300, plannedAt: dueAt });
    let sc = await post(APP + '/schedule', { distanceKm: 1.2, durationSec: 300, plannedAt: dueAt, confirmToken: sg.body.confirmToken });
    const dueId = sc.body.job && sc.body.job.id;
    check('旧单条 /confirm + /schedule 兼容', sg.status === 200 && sc.status === 200 && !!dueId, sc.body);
    await post(MOCK + '/mock/auth', { expired: true, acceptToken: 'auth-new-token-0000' });

    // 诊断探活不能死锁，且应辨认 auth。
    const diag = await req(APP + '/diagnose?probe=1');
    check('诊断探活返回且识别 auth（不会等待锁死）', diag.status === 200 && diag.body.probes && diag.body.probes.profile && diag.body.probes.profile.kind === 'auth', diag.body);
    const paused = await waitFor(async () => {
      const s = (await req(APP + '/state')).body;
      return s && s.authState && s.authState.needsAuth && (s.schedules || []).find((j) => j.id === dueId && j.needsAuth && j.status === 'pending') ? s : null;
    }, 8000, 'tasks paused for auth');
    check('到点遇 auth：账号标记并保留 pending，不 failed', paused.authState.needsAuth === true && paused.schedules.find((j) => j.id === dueId).status === 'pending', paused);
    check('授权暂停时没有创建平台会话', paused.session === null, paused.session);
    const diag2 = await req(APP + '/diagnose');
    check('诊断只暴露安全 auth 摘要', diag2.body && diag2.body.needsAuth === true && diag2.body.authState && !JSON.stringify(diag2.body.authState).includes('auth-old-token'), diag2.body && diag2.body.authState);

    const reb = await post(APP + '/bind', { code: newCode });
    check('重新取码绑定成功并标记 resumed', reb.status === 200 && reb.body.ok === true && reb.body.resumed === true, reb.body);
    const afterBind = (await req(APP + '/state')).body;
    check('重绑清 auth 标记且保留任务', afterBind.authState.needsAuth === false && afterBind.schedules.length === 2, afterBind);
    const started = await waitFor(async () => {
      const s = (await req(APP + '/state')).body;
      return s && s.session ? s : null;
    }, 8000, 'resume creates session');
    check('重绑后下一轮 tick 自动恢复（无需再点）', !!started.session && started.session.scheduleId === dueId, started.session);
    const done = await waitFor(async () => {
      const s = (await req(APP + '/state')).body;
      const j = s && (s.schedules || []).find((x) => x.id === dueId);
      return j && j.status === 'success' && !s.session ? s : null;
    }, 15000, 'scheduled session success');
    const dj = done.schedules.find((j) => j.id === dueId);
    check('预约成功后状态机落 success，not 卡 running', dj.status === 'success' && dj.finishedAt > 0, dj);
    check('真实计时成功写入本地 run', (done.runs || []).length === 1 && done.runs[0].sessionId === started.session.sessionId, done.runs);
    const ml = ((await req(MOCK + '/mock/log')).body || {}).data;
    check('假平台只收到一次新授权后的完成提交', ml && ml.runs.length === 1 && ml.signFail === 0, ml && { runs: ml.runs.length, signFail: ml.signFail });
  } finally {
    for (const p of [app, mock]) { if (p && p.exitCode === null) { try { p.kill(); } catch {} } }
    await sleep(300);
    try { fs.rmSync(stateFile, { force: true }); } catch {}
    try { fs.rmSync(stateFile + '.tmp', { force: true }); } catch {}
  }
}

(async () => {
  await pure();
  await e2e();
  console.log(`\n升级验收（授权/预约/规则）：${pass} 通过 / ${fail} 失败`);
  if (fail) { console.log('失败项：\n  - ' + failed.join('\n  - ')); process.exit(1); }
  process.exit(0);
})().catch((e) => { console.error('验收异常：', e && e.stack || e); process.exit(1); });
