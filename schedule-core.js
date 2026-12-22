// 预约/授权的纯逻辑（零依赖、不触网、不碰磁盘）
// 这些函数被 server.js 与 tools/verify_*.js 共用：把「时间/窗口/校规/令牌摘要」
// 从 HTTP 和调度器里拆出来，才能真正做不依赖真实网络/真实 state 的边界测试。
'use strict';

const crypto = require('crypto');

const BJ_OFFSET_MS = 8 * 3600 * 1000;
const WINDOW_RETRY_MS = 30 * 60 * 1000;   // 「窗口外每 30 分钟重试」
const WINDOW_RETRY_MAX = 12;              // 单任务最多重试次数（防止整天/整夜空转）
const SCHEDULE_MAX_DAYS = 30;             // 最远可预约 30 天
const MAX_SCHEDULE_ENTRIES = 30;          // 一次批量最多 30 项
const CONFLICT_GAP_MS = 30 * 60 * 1000;   // 同账号两个预约相距 < 30 分钟视为冲突
const FALLBACK_WINDOW = { startMin: 7 * 60, endMin: 21 * 60 };  // 平台未给窗口时的通用日间兜底
const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function sha256hex(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex'); }

// ---------- 平台错误分类 ----------
// 必须避免把「规则文案里恰好出现登录二字」的普通业务错误误判成授权失效：
// 只有明确的「token/登录/授权 + 失效/过期/无效/未登录/请先登录」才算 auth。
const AUTH_HINT_ZH = /(?:token|令牌|凭证|授权码?|登录(?:状态|凭证|信息|态)?|身份(?:信息|凭证|认证)?|会话)\s*(?:已|已经)?\s*(?:失效|过期|超时|无效|不正确|错误|不存在|缺失|为空|异常|被?踢)/i;
const AUTH_HINT_EN = /\b(?:invalid|expired|missing|bad|wrong)\s+(?:access[_-]?token|token|credential|session|auth(?:orization)?)\b|\bunauthori[sz]ed\b|\bunauthenticated\b|\bnot\s+logged\s+in\b|\blogin\s+(?:expired|required)\b|\bsession\s+(?:expired|invalid)\b/i;
const AUTH_HINT_LOGIN = /(?:未登录|请(?:先)?登录|请重新登录|重新登录|登录失败|登录已?过期|登录已?失效|登录状态异常|login\s+(?:required|failed|expired)|not\s+logged)/i;
const AUTH_HINT_GENERIC = /(?:授权|认证|鉴权)(?:失败|已?失效|已?过期)|invalid\s+(?:auth|token|session|credentials?)/i;
const RULE_HINT = /(?:规则|开跑窗口|不在[^，。；]{0,12}窗口|窗口[^，。；]{0,8}(?:未|不|结束|关闭)|开跑时间|每日上限|每日次数|maxDailyRuns|runAvailableNow|runUnavailableReason|配速|时长|里程|打卡点|尚未选择路线|未选择路线|次数已达|次数不足|仅允许在)/i;

function isAuthMessage(msg) {
  const s = String(msg == null ? '' : msg);
  if (!s) return false;
  return AUTH_HINT_ZH.test(s) || AUTH_HINT_EN.test(s) || AUTH_HINT_LOGIN.test(s) || AUTH_HINT_GENERIC.test(s);
}

function isRuleMessage(msg) {
  return RULE_HINT.test(String(msg == null ? '' : msg));
}

// r 可以是 platformReq 的返回值，也可以是普通 Error/字符串。
// 返回值固定是 'auth' | 'network' | 'rule' | 'business' 四者之一。
function classifyPlatformError(r) {
  if (r === null || r === undefined) return 'business';
  if (typeof r === 'string') {
    if (isAuthMessage(r)) return 'auth';
    if (isRuleMessage(r)) return 'rule';
    return 'business';
  }
  if (typeof r !== 'object') return 'business';
  const status = Number(r.status);
  if (status === 0) return 'network';
  if (status === 401 || status === 403) return 'auth';
  if (status === 408 || status === 429 || status >= 500) return 'network';
  const json = r.json && typeof r.json === 'object' ? r.json : null;
  const code = json ? json.code : undefined;
  if (code === 401 || code === 403 || code === '401' || code === '403') return 'auth';
  // 成功响应不当作错误（data 为空由调用方判成 rule/business）
  if (status === 200 && json && (code === 200 || code === 0)) return 'business';
  const msg = [
    json && json.message, json && json.msg, r.message, r.err, r.raw, r.text,
  ].filter((x) => x !== undefined && x !== null && x !== '').map(String).join(' ');
  if (!msg) return status >= 400 ? 'business' : 'business';
  if (isAuthMessage(msg)) return 'auth';
  if (isRuleMessage(msg)) return 'rule';
  return 'business';
}

// ---------- 北京时间（UTC+8，与宿主时区/夏令时无关） ----------
function isValidDateStr(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return false;
  const y = +m[1], mo = +m[2], d = +m[3];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

function beijingParts(ms) {
  const t = Number(ms);
  const d = new Date((Number.isFinite(t) ? t : 0) + BJ_OFFSET_MS);
  return {
    date: d.toISOString().slice(0, 10),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
    weekday: d.getUTCDay(),
    year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
  };
}
function beijingDateString(ms) { return beijingParts(ms).date; }
function beijingMinutes(ms) { return beijingParts(ms).minutes; }

// 某毫秒时刻所在北京时间日的 00:00（对应 UTC 前一日 16:00）的毫秒值
function beijingMidnightMs(ms) {
  const p = beijingParts(ms);
  return Date.UTC(p.year, p.month - 1, p.day) - BJ_OFFSET_MS;
}

function beijingDateTimeMs(dateStr, minutes) {
  if (!isValidDateStr(dateStr)) return NaN;
  const [y, mo, d] = dateStr.split('-').map(Number);
  const m = Number(minutes);
  if (!Number.isFinite(m)) return NaN;
  return Date.UTC(y, mo - 1, d) - BJ_OFFSET_MS + m * 60000;
}

function addBeijingDays(dateStr, n) {
  if (!isValidDateStr(dateStr)) return null;
  const [y, mo, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d + Number(n || 0)));
  return t.toISOString().slice(0, 10);
}

function weekdayOfDate(dateStr) {
  if (!isValidDateStr(dateStr)) return null;
  const [y, mo, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
}

function parseHHMM(v) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v == null ? '' : v).trim());
  if (!m) return null;
  const h = +m[1], mi = +m[2];
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}
function formatHHMM(minutes) {
  const m = ((Math.round(Number(minutes) || 0) % 1440) + 1440) % 1440;
  return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
}

// ---------- 开跑窗口 ----------
function parseWindowText(text) {
  const m = /([0-9]{1,2}):([0-9]{2})[^0-9]{0,6}([0-9]{1,2}):([0-9]{2})/.exec(String(text || ''));
  if (!m) return null;
  const sh = +m[1], sm = +m[2], eh = +m[3], em = +m[4];
  if (sh > 23 || sm > 59 || eh > 23 || em > 59) return null;
  const startMin = sh * 60 + sm, endMin = eh * 60 + em;
  if (endMin <= startMin) return null;   // 跨午夜窗口不在支持范围（解析不出来就不猜）
  return { startMin, endMin };
}

// 接受 '07:30~08:10' 文本或 {start:'07:30',end:'08:10'} / {startMin,endMin}
function normalizeWindow(v) {
  if (!v) return null;
  if (typeof v === 'string') return parseWindowText(v);
  if (typeof v === 'object') {
    let s = v.startMin, e = v.endMin;
    if ((s === undefined || s === null || s === '') && v.start !== undefined) s = parseHHMM(v.start);
    if ((e === undefined || e === null || e === '') && v.end !== undefined) e = parseHHMM(v.end);
    s = Number(s); e = Number(e);
    if (Number.isFinite(s) && Number.isFinite(e) && s >= 0 && e < 1440 && s < e) return { startMin: s, endMin: e };
  }
  return null;
}

function windowLabel(w) {
  return w ? formatHHMM(w.startMin) + '~' + formatHHMM(w.endMin) : null;
}

// 优先级：请求显式 window > 校规 window > 平台原文 > 账号缓存 > 通用日间兜底
function resolveScheduleWindow(opts) {
  const o = opts || {};
  let w = normalizeWindow(o.requestWindow);
  if (w) return { startMin: w.startMin, endMin: w.endMin, source: 'request' };
  if (o.policy && o.policy.window) {
    w = normalizeWindow(o.policy.window);
    if (w) return { startMin: w.startMin, endMin: w.endMin, source: 'school' };
  }
  w = parseWindowText(o.rulesText);
  if (w) return { startMin: w.startMin, endMin: w.endMin, source: 'platform' };
  w = normalizeWindow(o.cached);
  if (w) return { startMin: w.startMin, endMin: w.endMin, source: 'cache' };
  return { startMin: FALLBACK_WINDOW.startMin, endMin: FALLBACK_WINDOW.endMin, source: 'fallback' };
}

// 窗口外重试：返回 {retry, nextAttemptAt, windowEndsAt, windowRetries, reason}
function decideWindowRetry(opts) {
  const o = opts || {};
  const nowMs = Number(o.nowMs);
  const retryMs = Number.isFinite(Number(o.retryMs)) && Number(o.retryMs) > 0 ? Number(o.retryMs) : WINDOW_RETRY_MS;
  const maxRetries = Number.isFinite(Number(o.maxRetries)) && Number(o.maxRetries) >= 0 ? Number(o.maxRetries) : WINDOW_RETRY_MAX;
  const used = Math.max(0, Number(o.windowRetries) || 0);
  const w = normalizeWindow(o.window);
  if (!Number.isFinite(nowMs)) return { retry: false, nextAttemptAt: null, windowEndsAt: null, windowRetries: used, reason: '当前时间无效' };
  if (!w) return { retry: false, nextAttemptAt: null, windowEndsAt: null, windowRetries: used, reason: '平台未给出可解析的开跑窗口' };
  const windowEndsAt = beijingDateTimeMs(beijingDateString(nowMs), w.endMin);
  if (used >= maxRetries) return { retry: false, nextAttemptAt: null, windowEndsAt, windowRetries: used, reason: '窗口重试已达上限 ' + maxRetries + ' 次' };
  if (nowMs > windowEndsAt) return { retry: false, nextAttemptAt: null, windowEndsAt, windowRetries: used, reason: '今日开跑窗口已结束' };
  const next = nowMs + retryMs;
  if (next > windowEndsAt) return { retry: false, nextAttemptAt: null, windowEndsAt, windowRetries: used, reason: '下次重试将超出今日开跑窗口' };
  return { retry: true, nextAttemptAt: next, windowEndsAt, windowRetries: used + 1, reason: '不在开跑窗口，稍后重试' };
}

// ---------- 学校策略（schools.json 可选字段 / 请求可选覆盖） ----------
const POLICY_ALIASES = {
  maxDaysAhead: ['maxDaysAhead', 'maxScheduleDays', 'maxReserveDays'],
  allowedWeekdays: ['allowedWeekdays', 'allowedDays', 'scheduleWeekdays', 'runWeekdays', 'resvWeekdays'],
  startDate: ['startDate', 'runStartDate', 'termStartDate'],
  endDate: ['endDate', 'runEndDate', 'termEndDate'],
  dailyKmCap: ['dailyKmCap', 'maxDailyKm', 'dailyDistanceCapKm', 'dailyDistanceKm', 'dailyMileageCap'],
  maxPerDay: ['maxPerDay', 'dailyRunLimit', 'dailyMaxRuns', 'maxRunsPerDay'],
  window: ['window', 'runWindow', 'resvWindow', 'reservationWindow'],
};

function hasPolicyField(raw, field) {
  if (!raw || typeof raw !== 'object') return false;
  return (POLICY_ALIASES[field] || [field]).some((k) => raw[k] !== undefined && raw[k] !== null && raw[k] !== '');
}
function policyValue(raw, field) {
  if (!raw || typeof raw !== 'object') return undefined;
  for (const k of (POLICY_ALIASES[field] || [field])) {
    if (raw[k] !== undefined && raw[k] !== null && raw[k] !== '') return raw[k];
  }
  return undefined;
}

function normalizeWeekdays(v) {
  if (v === undefined || v === null || v === '') return null;
  let arr = v;
  if (typeof v === 'string' || typeof v === 'number') arr = String(v).split(/[\s,，;；/|]+/).filter(Boolean);
  if (!Array.isArray(arr)) return null;
  const nameMap = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, '周日': 0, '周天': 0, '星期一': 1, '星期二': 2, '星期三': 3, '星期四': 4, '星期五': 5, '星期六': 6 };
  const out = new Set();
  for (const x of arr) {
    let n = null;
    if (typeof x === 'number' && Number.isInteger(x)) n = x;
    else {
      const s = String(x).trim().toLowerCase();
      if (/^[0-6]$/.test(s)) n = Number(s);
      else if (/^[1-7]$/.test(s)) n = Number(s) % 7;
      else if (nameMap[s] !== undefined) n = nameMap[s];
      else if (/^周[日一二三四五六]$/.test(s)) n = WEEKDAY_NAMES.indexOf(s);
      else if (/^星期[日一二三四五六天]$/.test(s)) { const i = '日一二三四五六'.indexOf(s.slice(2)); n = i === 0 ? 6 : i; }
    }
    if (n !== null && Number.isInteger(n) && n >= 0 && n <= 6) out.add(n);
  }
  if (!out.size) return null;
  return Array.from(out).sort((a, b) => a - b);
}

function normalizePolicy(raw, meta) {
  const r = raw && typeof raw === 'object' ? raw : {};
  let maxDaysAhead = Number(policyValue(r, 'maxDaysAhead'));
  if (!Number.isFinite(maxDaysAhead) || maxDaysAhead < 1) maxDaysAhead = SCHEDULE_MAX_DAYS;
  maxDaysAhead = Math.min(SCHEDULE_MAX_DAYS, Math.floor(maxDaysAhead));
  const sdRaw = policyValue(r, 'startDate'), edRaw = policyValue(r, 'endDate');
  const startDate = isValidDateStr(sdRaw) ? String(sdRaw) : null;
  const endDate = isValidDateStr(edRaw) ? String(edRaw) : null;
  let dailyKmCap = Number(policyValue(r, 'dailyKmCap'));
  if (!Number.isFinite(dailyKmCap) || dailyKmCap <= 0) dailyKmCap = null;
  let maxPerDay = Number(policyValue(r, 'maxPerDay'));
  if (!Number.isFinite(maxPerDay) || maxPerDay < 1) maxPerDay = null; else maxPerDay = Math.floor(maxPerDay);
  const window = normalizeWindow(policyValue(r, 'window'));
  const allowedWeekdays = normalizeWeekdays(policyValue(r, 'allowedWeekdays'));
  const source = (typeof meta === 'string' ? meta : (meta && meta.source) || r.source || 'none');
  return { source, maxDaysAhead, allowedWeekdays, startDate, endDate, dailyKmCap, maxPerDay, window };
}

function mergePolicy(base, overrideRaw) {
  const baseNorm = base && base.source !== undefined ? base : normalizePolicy(base, 'school');
  const out = Object.assign({}, baseNorm, { allowedWeekdays: baseNorm.allowedWeekdays ? baseNorm.allowedWeekdays.slice() : null, window: baseNorm.window ? Object.assign({}, baseNorm.window) : null });
  const ov = normalizePolicy(overrideRaw || {}, 'request');
  let changed = false;
  for (const field of ['maxDaysAhead', 'allowedWeekdays', 'startDate', 'endDate', 'dailyKmCap', 'maxPerDay', 'window']) {
    if (hasPolicyField(overrideRaw, field)) { out[field] = ov[field]; changed = true; }
  }
  if (changed) out.source = 'request';
  return out;
}

function findSchoolPolicy(registry, user) {
  if (!registry || !user) return null;
  const list = Array.isArray(registry) ? registry : (Array.isArray(registry.schools) ? registry.schools : []);
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    const sidMatch = (s.schoolId !== undefined && s.schoolId !== null && String(s.schoolId) === String(user.schoolId))
      || (s.id !== undefined && s.id !== null && user.schoolId !== undefined && String(s.id) === String(user.schoolId));
    const nameMatch = !!(s.name && user.schoolName && String(s.name) === String(user.schoolName));
    if (sidMatch || nameMatch) return s;
  }
  return null;
}

// 从平台规则推导「安全窗口」（不改变 platform 原始阈值；纯提示/滑块用）
// defaults 来自 server.defaultRunParams(rules, prev)。规则缺字段时退回 defaults 本身。
function deriveSafetyRanges(rules, defaults, policy) {
  const r = rules && typeof rules === 'object' ? rules : {};
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const minD = num(r.minDistance), minDur = num(r.minDuration), maxDur = num(r.maxDuration);
  const minPace = num(r.minPace), maxPace = num(r.maxPace);
  let dd = defaults && Number(defaults.distanceKm);
  if (!Number.isFinite(dd) || dd <= 0) dd = 2.0;
  let dt = defaults && Number(defaults.durationSec);
  if (!Number.isFinite(dt) || dt <= 0) dt = Math.round(dd * 390);
  let lo = 0, hi = Infinity;
  if (minDur !== null) lo = Math.max(lo, minDur);
  if (minPace !== null) lo = Math.max(lo, Math.ceil(dd * minPace));
  if (maxDur !== null) hi = Math.min(hi, maxDur);
  if (maxPace !== null) hi = Math.min(hi, Math.floor(dd * maxPace));
  if (!Number.isFinite(hi)) hi = Math.max(dt, Math.round(lo) + 1800);
  if (hi < lo) hi = Math.max(dt, Math.round(lo));
  lo = Math.round(lo); hi = Math.round(hi);
  if (dt < lo) dt = lo;
  if (dt > hi) dt = hi;
  let dLo = minD !== null ? minD : 0;
  if (minDur !== null && maxPace !== null && maxPace > 0) dLo = Math.max(dLo, minDur / maxPace);
  let dHi = Infinity;
  if (maxDur !== null && minPace !== null && minPace > 0) dHi = Math.min(dHi, maxDur / minPace);
  if (!Number.isFinite(dHi)) dHi = Math.max(dd * 1.2, dd + 0.5);
  if (dHi < dLo) dHi = dLo;
  const band = Math.max(0.05, dd * 0.05);
  let distMin = Math.max(dLo, dd - band);
  let distMax = Math.min(dHi, dd + band);
  if (distMax < distMin) distMax = distMin;
  distMin = +distMin.toFixed(2); distMax = +distMax.toFixed(2);
  const defaultDist = +Math.min(Math.max(dd, distMin), distMax).toFixed(2);
  const defaultTime = Math.round(Math.min(Math.max(dt, lo), hi));
  return {
    timeRange: { min: lo, max: hi, step: 30, default: defaultTime, unit: 'sec' },
    distRange: { min: distMin, max: distMax, step: 0.05, default: defaultDist, unit: 'km' },
    paceRange: (minPace !== null && maxPace !== null)
      ? { min: minPace, max: maxPace, default: defaultDist > 0 ? Math.round(defaultTime / defaultDist) : null, unit: 'sec/km' }
      : null,
    policy: policy || null,
  };
}

// ---------- 预约计划生成 ----------
function usageForDate(existingSchedules, runs, date) {
  let count = 0, km = 0;
  for (const j of existingSchedules || []) {
    if (!j || (j.status !== 'pending' && j.status !== 'running')) continue;
    if (Number.isFinite(Number(j.plannedAt)) && beijingDateString(Number(j.plannedAt)) === date) {
      count++; km += Number(j.distanceKm) || 0;
    }
  }
  for (const r of runs || []) {
    if (!r) continue;
    const at = r.at || r.endTime || r.startTime || r.createdAt;
    if (!at) continue;
    const ms = typeof at === 'number' ? at : Date.parse(at);
    if (Number.isFinite(ms) && beijingDateString(ms) === date) {
      count++; km += Number(r.distanceKm != null ? r.distanceKm : r.distance) || 0;
    }
  }
  return { count, km };
}

function findScheduleConflict(existingSchedules, plannedAt, gapMs) {
  const gap = gapMs === undefined ? CONFLICT_GAP_MS : gapMs;
  for (const j of existingSchedules || []) {
    if (!j || (j.status !== 'pending' && j.status !== 'running')) continue;
    if (!Number.isFinite(Number(j.plannedAt))) continue;
    if (Math.abs(Number(j.plannedAt) - plannedAt) < gap) {
      return { conflict: true, conflictWith: j.id || null, conflictReason: '与已有预约时间冲突' };
    }
  }
  return { conflict: false, conflictWith: null, conflictReason: null };
}

function deterministicMinute(studentId, date, params, seed, window) {
  const span = Math.max(0, window.endMin - window.startMin);
  const p = params || {};
  const h = sha256hex(['kd-schedule-rand-v1', studentId || '', date, String(p.distanceKm), String(p.durationSec), p.routeId === undefined || p.routeId === null ? '' : String(p.routeId), seed === undefined || seed === null ? '' : String(seed)].join('|'));
  const n = parseInt(h.slice(0, 8), 16) || 0;
  return window.startMin + (n % (span + 1));
}

// opts: {nowMs, mode, days, dates, entries, timeMode, presetTime, time, distanceKm, durationSec,
//        routeId, runType, seed, window, policy, existing, runs, studentId}
// 返回 {entries, skippedDays, skipped, mode, timeMode, window, policy} 或 {error}
function buildSchedulePlan(opts) {
  const o = opts || {};
  const now = Number.isFinite(Number(o.nowMs)) ? Number(o.nowMs) : Date.now();
  const distanceKm = Number(o.distanceKm), durationSec = Number(o.durationSec);
  if (!(distanceKm > 0) || !(durationSec > 0)) return { error: 'distanceKm/durationSec 必须为正数' };
  if (o.runType !== undefined && o.runType !== null && o.runType !== '' && o.runType !== 'CAMPUS') return { error: '目前只支持 CAMPUS 预约' };
  const policy = o.policy && o.policy.source !== undefined ? o.policy : normalizePolicy(o.policy || {}, 'none');
  const normalizedWin = normalizeWindow(o.window);
  const win = normalizedWin
    ? Object.assign({}, normalizedWin, { source: (o.window && o.window.source) || null })
    : { startMin: FALLBACK_WINDOW.startMin, endMin: FALLBACK_WINDOW.endMin, source: 'fallback' };
  const maxDays = policy.maxDaysAhead || SCHEDULE_MAX_DAYS;
  const today = beijingDateString(now);
  const maxDate = addBeijingDays(today, maxDays);
  let mode = o.mode;
  if (!mode) mode = Array.isArray(o.entries) ? 'entries' : (Array.isArray(o.dates) ? 'dates' : 'days');
  const candidates = [];
  if (mode === 'days') {
    const days = (o.days === undefined || o.days === null) ? 7 : Number(o.days);
    if (!Number.isInteger(days) || days < 1 || days > SCHEDULE_MAX_DAYS) return { error: 'days 必须是 1..30 的整数' };
    for (let i = 0; i < days; i++) candidates.push({ date: addBeijingDays(today, i + 1) });
  } else if (mode === 'dates') {
    if (!Array.isArray(o.dates) || !o.dates.length) return { error: 'dates 必须是非空数组（YYYY-MM-DD）' };
    if (o.dates.length > MAX_SCHEDULE_ENTRIES) return { error: 'dates 最多 ' + MAX_SCHEDULE_ENTRIES + ' 项' };
    for (const d of o.dates) {
      if (!isValidDateStr(d)) return { error: '日期格式应为 YYYY-MM-DD：' + JSON.stringify(d) };
      candidates.push({ date: String(d) });
    }
  } else if (mode === 'entries') {
    if (!Array.isArray(o.entries) || !o.entries.length) return { error: 'entries 必须是非空数组' };
    if (o.entries.length > MAX_SCHEDULE_ENTRIES) return { error: 'entries 最多 ' + MAX_SCHEDULE_ENTRIES + ' 项' };
    for (const e of o.entries) {
      if (!e || typeof e !== 'object') return { error: 'entries 每项必须是 {date,time?} 对象' };
      if (e.plannedAt !== undefined && e.plannedAt !== null && e.plannedAt !== '' && Number.isFinite(Number(e.plannedAt))) {
        candidates.push({ plannedAt: Number(e.plannedAt) });
      } else {
        if (!isValidDateStr(e.date)) return { error: 'entries[].date 格式应为 YYYY-MM-DD' };
        candidates.push({ date: String(e.date), time: e.time });
      }
    }
  } else return { error: 'mode 只能是 days/dates/entries' };

  let tm = o.timeMode;
  if (!tm) tm = o.presetTime ? 'preset' : (o.time ? 'custom' : 'random');
  if (!['random', 'preset', 'custom'].includes(tm)) return { error: 'timeMode 只能是 random/preset/custom' };
  const presetMin = parseHHMM(o.presetTime !== undefined && o.presetTime !== null && o.presetTime !== '' ? o.presetTime : o.time);
  const customMin = parseHHMM(o.time !== undefined && o.time !== null && o.time !== '' ? o.time : o.presetTime);
  if (tm === 'preset' && presetMin === null) return { error: 'preset 模式需要 presetTime（HH:MM）' };
  if (tm === 'custom' && customMin === null) return { error: 'custom 模式需要 time（HH:MM）' };

  const entries = [];
  const skipped = [];
  const skippedSet = new Set();
  const skip = (date, reason) => { skipped.push({ date: date || null, reason }); if (date) skippedSet.add(date); };
  const presetTimeMin = tm === 'preset' ? presetMin : customMin;

  for (const c of candidates) {
    let date = c.date;
    let plannedAt = null;
    if (c.plannedAt !== undefined) {
      plannedAt = c.plannedAt;
      if (!Number.isFinite(plannedAt) || plannedAt <= 0) { skip(null, 'plannedAt 无效'); continue; }
      date = beijingDateString(plannedAt);
    }
    if (!isValidDateStr(date)) { skip(date || null, '日期不合法'); continue; }
    if (date < today) { skip(date, '日期已过'); continue; }
    if (date > maxDate) { skip(date, '超出可预约天数（最多 ' + maxDays + ' 天）'); continue; }
    if (policy.startDate && date < policy.startDate) { skip(date, '早于学校开跑日 ' + policy.startDate); continue; }
    if (policy.endDate && date > policy.endDate) { skip(date, '晚于学校开跑日 ' + policy.endDate); continue; }
    const wd = weekdayOfDate(date);
    if (policy.allowedWeekdays && !policy.allowedWeekdays.includes(wd)) { skip(date, WEEKDAY_NAMES[wd] + '不在学校可预约日'); continue; }

    const u = usageForDate(o.existing, o.runs, date);
    for (const e of entries) if (e.date === date) { u.count++; u.km += distanceKm; }
    if (policy.maxPerDay && u.count >= policy.maxPerDay) { skip(date, '超过学校每日次数上限 ' + policy.maxPerDay + ' 次'); continue; }
    if (policy.dailyKmCap && u.km + distanceKm > policy.dailyKmCap + 1e-9) { skip(date, '超过学校每日里程上限 ' + policy.dailyKmCap + 'km'); continue; }

    let minutes;
    if (c.plannedAt !== undefined) {
      minutes = beijingMinutes(plannedAt);
    } else if (c.time !== undefined && c.time !== null && c.time !== '') {
      const mm = parseHHMM(c.time);
      if (mm === null) { skip(date, '时间格式应为 HH:MM'); continue; }
      minutes = mm;
      plannedAt = beijingDateTimeMs(date, mm);
    } else if (tm === 'random') {
      minutes = deterministicMinute(o.studentId, date, { distanceKm, durationSec, routeId: o.routeId }, o.seed, win);
      plannedAt = beijingDateTimeMs(date, minutes);
    } else {
      minutes = presetTimeMin;
      plannedAt = beijingDateTimeMs(date, minutes);
    }
    if (!Number.isFinite(plannedAt)) { skip(date, '时间无法解析'); continue; }
    if (plannedAt <= now) { skip(date, '时间已过'); continue; }
    const pMin = beijingMinutes(plannedAt);
    if (pMin < win.startMin || pMin > win.endMin) { skip(date, '不在开跑窗口（' + windowLabel(win) + '）'); continue; }
    let conflictInfo = findScheduleConflict(o.existing, plannedAt);
    if (!conflictInfo.conflict) {
      for (const e of entries) {
        if (Math.abs(e.plannedAt - plannedAt) < CONFLICT_GAP_MS) {
          conflictInfo = { conflict: true, conflictWith: e.id || null, conflictReason: '与本批次其他预约时间冲突' };
          break;
        }
      }
    }
    const dayMid = beijingDateTimeMs(date, 0);
    entries.push({
      date, plannedAt, time: formatHHMM(pMin),
      winStart: formatHHMM(win.startMin), winEnd: formatHHMM(win.endMin),
      winStartMs: dayMid + win.startMin * 60000, winEndMs: dayMid + win.endMin * 60000,
      conflict: !!conflictInfo.conflict, conflictWith: conflictInfo.conflictWith || null,
      conflictReason: conflictInfo.conflictReason || null,
      windowSource: win.source || null,
    });
  }
  entries.sort((a, b) => a.plannedAt - b.plannedAt);
  const skippedDays = Array.from(skippedSet).sort();
  return { entries, skippedDays, skipped, mode, timeMode: tm, window: Object.assign({}, win), policy };
}

// ---------- 批次令牌摘要 / 批量落库校验（纯函数） ----------
function normalizePlannedAts(entries) {
  if (!Array.isArray(entries) || !entries.length) return { error: 'entries 必须是非空数组' };
  if (entries.length > MAX_SCHEDULE_ENTRIES) return { error: 'entries 最多 ' + MAX_SCHEDULE_ENTRIES + ' 项' };
  const ats = [];
  for (const e of entries) {
    const raw = (e && typeof e === 'object') ? (e.plannedAt !== undefined ? e.plannedAt : (Number.isFinite(Number(e)) ? e : null)) : e;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) return { error: 'entries[].plannedAt 必须是毫秒时间戳' };
    ats.push(n);
  }
  const uniq = Array.from(new Set(ats)).sort((a, b) => a - b);
  if (uniq.length !== ats.length) return { error: 'entries 含重复的 plannedAt' };
  return { plannedAts: uniq };
}

// 精确批次摘要：账号、距离、时长、路线、类型、每个 plannedAt（毫秒，排序后）都进摘要。
function batchDigest(params) {
  const p = params || {};
  const ats = (p.plannedAts || []).map(Number).sort((a, b) => a - b);
  return sha256hex([
    'kd-schedule-batch-v1',
    String(Number(p.distanceKm)), String(Number(p.durationSec)),
    p.routeId === undefined || p.routeId === null || p.routeId === '' ? '' : String(p.routeId),
    p.runType === 'FREE' ? 'FREE' : 'CAMPUS',
    ats.join(','),
  ].join('|'));
}

// 批量落库前校验：过期、与现有 pending/running 冲突、批次内冲突、校规每日次数/里程上限。
// 返回 {expired:[...], conflicts:[...]}
function findBatchProblems(opts) {
  const o = opts || {};
  const plannedAts = (o.plannedAts || []).slice().sort((a, b) => a - b);
  const existing = o.existing || [];
  const policy = o.policy || normalizePolicy({}, 'none');
  const distanceKm = Number(o.distanceKm) || 0;
  const now = Number.isFinite(Number(o.nowMs)) ? Number(o.nowMs) : Date.now();
  const gap = o.gapMs === undefined ? CONFLICT_GAP_MS : Number(o.gapMs);
  const expired = [], conflicts = [];
  const usage = new Map();
  const accepted = [];
  const usageOf = (date) => {
    if (!usage.has(date)) usage.set(date, usageForDate(existing, o.runs, date));
    return usage.get(date);
  };
  for (const at of plannedAts) {
    const date = beijingDateString(at), time = formatHHMM(beijingMinutes(at));
    if (at <= now) expired.push({ plannedAt: at, date, time, reason: '时间已过' });
    const before = findScheduleConflict(existing, at, gap);
    if (before.conflict) conflicts.push({ plannedAt: at, date, time, reason: before.conflictReason, conflictWith: before.conflictWith });
    for (const prev of accepted) {
      if (Math.abs(prev - at) < gap) {
        conflicts.push({ plannedAt: at, date, time, reason: '本批次内时间冲突', conflictWith: null });
        break;
      }
    }
    const u = usageOf(date);
    if (policy.maxPerDay && u.count + 1 > policy.maxPerDay) conflicts.push({ plannedAt: at, date, time, reason: '超过学校每日次数上限 ' + policy.maxPerDay + ' 次', conflictWith: null });
    if (policy.dailyKmCap && u.km + distanceKm > policy.dailyKmCap + 1e-9) conflicts.push({ plannedAt: at, date, time, reason: '超过学校每日里程上限 ' + policy.dailyKmCap + 'km', conflictWith: null });
    u.count++; u.km += distanceKm;
    accepted.push(at);
  }
  return { expired, conflicts };
}

// ---------- 授权状态的对外安全摘要 ----------
function publicAuthState(acc) {
  const as = acc && acc.authState;
  if (!as || as.needsAuth !== true) return { needsAuth: false, at: null, lastCode: null, scope: null, message: null };
  return {
    needsAuth: true,
    at: Number.isFinite(Number(as.at)) ? Number(as.at) : null,
    lastCode: as.lastCode === undefined ? null : as.lastCode,
    scope: as.scope || null,
    message: as.message || '授权已失效，请重新取绑定码授权',
  };
}

module.exports = {
  BJ_OFFSET_MS, WINDOW_RETRY_MS, WINDOW_RETRY_MAX, SCHEDULE_MAX_DAYS, MAX_SCHEDULE_ENTRIES, CONFLICT_GAP_MS,
  FALLBACK_WINDOW, WEEKDAY_NAMES, sha256hex,
  classifyPlatformError, isAuthMessage, isRuleMessage,
  isValidDateStr, beijingParts, beijingDateString, beijingMinutes, beijingMidnightMs, beijingDateTimeMs,
  addBeijingDays, weekdayOfDate, parseHHMM, formatHHMM,
  parseWindowText, normalizeWindow, windowLabel, resolveScheduleWindow, decideWindowRetry,
  normalizeWeekdays, normalizePolicy, mergePolicy, hasPolicyField, findSchoolPolicy, deriveSafetyRanges,
  usageForDate, findScheduleConflict, deterministicMinute, buildSchedulePlan,
  normalizePlannedAts, batchDigest, findBatchProblems, publicAuthState,
};
