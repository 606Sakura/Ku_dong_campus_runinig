'use strict';
// ---------- GPS track generation (Phase 4) ----------
// 打卡环坐标必须由调用方提供（来自 /routes/nearby 或 state 里的 routes），仓库内不内置任何学校的坐标。

// 自由跑没有路线，但仍要交一条合规轨迹。用与任何学校无关的合成圆环：
// 半径按经度缩放，保证高纬度也不会退化。仅用于占位形状，真实校园跑必须用平台返回的 checkpoints。
function syntheticRing(segments) {
  const n = Math.max(4, segments || 15);
  const lat = 31, lon = 121, rLat = 0.0006, rLon = 0.0008;
  const ring = [];
  for (let i = 0; i < n; i++) {
    const a = i / n * 2 * Math.PI;
    ring.push([+(lat + rLat * Math.sin(a)).toFixed(7), +(lon + rLon * Math.cos(a)).toFixed(7)]);
  }
  return ring;
}

function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// 采样步长（秒）。保证点距过平台下限、且 <15s 不触发分段。
// 弧长下限取 7.6m 而非平台下限 6m：采样点连成折线后跨顶点会切角，实测折损约 8%，
// 最慢合规配速（1km/600s）下用 6m 只有 1.8% 余量（折线 6.11m），薄得像纸。
// generateTrack 与上游的点数闸门共用此函数，避免两处公式漂移。
function trackStepSec(distanceM, durationSec) {
  const speed = distanceM / durationSec; // m/s
  return Math.max(4, Math.min(12, 7.6 / speed));
}

// 生成沿操场环分布的轨迹点：{latitude, longitude, timestamp, accuracy}
// distanceM = 本次申报距离（米），总轨迹长度收敛到与之相等 —— 不按"圈数×周长"近似，
// 否则申报 1.2km 而轨迹实走 1.068km，服务端按轨迹重算就对不上。
// startMs = 轨迹起始时刻（应等于申报的 startTime），缺省取当前时刻。
// 约束（来自小程序 track 类）：点距≥6m、速度≤8m/s、时间间隔≤15s、总点数≤500
// checkpoints = [[lat,lng],...] 闭合环（末点连首点）；必填，无隐式默认。
// 算法只依赖 segLen/ringLen，与具体路线无关；点数 <4 的环如实拒绝，不猜测。
function generateTrack(distanceM, durationSec, startMs, checkpoints) {
  if (!Array.isArray(checkpoints) || checkpoints.length < 4) throw new Error(`未提供打卡环（checkpoints 至少 4 个点，收到 ${Array.isArray(checkpoints) ? checkpoints.length : "非数组"}）`);
  const pts = checkpoints; // 闭合环：最后一点回到第一点
  if (!Array.isArray(pts) || pts.length < 4) throw new Error(`打卡点不足（${Array.isArray(pts) ? pts.length : '非数组'} 个，需 ≥4）`);
  const segLen = [];
  let ringLen = 0;
  for (let i = 0; i < pts.length; i++) {
    const [la1, lo1] = pts[i], [la2, lo2] = pts[(i + 1) % pts.length];
    const d = haversineM(la1, lo1, la2, lo2);
    segLen.push(d); ringLen += d;
  }
  const t0 = startMs === undefined ? Date.now() : startMs;
  const nominal = distanceM / durationSec;
  // 步长与点数在二分之外固定一次：若 stepSec 随 speed 变，点数会跳变，
  // walked(speed) 就不连续了，二分无从谈起（定点迭代正是因此振荡不收敛）。
  const stepSec = trackStepSec(distanceM, durationSec);
  const steps = Math.floor(durationSec / stepSec);
  const sample = (speed) => {
    const pts2 = [];
    for (let i = 0; i <= steps; i++) {
      const s = i * stepSec;
      const dist = speed * s;
      // rem 是"本圈内已走过的弧长"，对应段索引必须从 0 起算。
      // 用圈数当初值会让每个圆周接缝处点位置跳变一整圈 —— 这在修复前让峰值速度达面值的 5.6 倍（破平台 8m/s）。
      let rem = dist % ringLen, idx = 0;
      while (rem > segLen[idx]) { rem -= segLen[idx]; idx = (idx + 1) % pts.length; }
      const [la1, lo1] = pts[idx], [la2, lo2] = pts[(idx + 1) % pts.length];
      const f = segLen[idx] === 0 ? 0 : rem / segLen[idx];
      pts2.push({
        latitude: +(la1 + (la2 - la1) * f).toFixed(7),
        longitude: +(lo1 + (lo2 - lo1) * f).toFixed(7),
        timestamp: t0 + Math.round(s * 1000),
        accuracy: +(5 + Math.random() * 8).toFixed(1), // 5~13m，模拟真实手机精度
      });
    }
    return pts2;
  };
  const walkedM = (arr) => arr.reduce((acc, p, i) =>
    i === 0 ? 0 : acc + haversineM(arr[i - 1].latitude, arr[i - 1].longitude, p.latitude, p.longitude), 0);

  // 采样点落在折线上，相邻两点的直线距离短于其间的折线弧长（跨顶点"切角"）。
  // 服务端只看得见直线累加，所以要让 walked(speed) == 申报距离。
  // walked 对 speed 单调递增（步长越大切角占比越小），故二分求解 —— 定点迭代在此会振荡。
  // 上界取 nominal*1.6：每步弧长远小于半圈（实测最大 22m vs ringLen/2=133m），不会绕圈失单调。
  let lo = nominal * 0.7, hi = nominal * 1.6;
  let best = sample(nominal), bestErr = Math.abs(walkedM(best) - distanceM);
  if (walkedM(sample(hi)) < distanceM) { best = sample(hi); bestErr = Math.abs(walkedM(best) - distanceM); }
  else {
    // 20 次即可把 [0.7, 1.6] 压到 1e-6 相对精度，再多是浪费
    for (let i = 0; i < 20; i++) {
      const mid = (lo + hi) / 2;
      const cand = sample(mid);
      const err = walkedM(cand) - distanceM;
      if (Math.abs(err) < bestErr) { best = cand; bestErr = Math.abs(err); }
      if (err < 0) lo = mid; else hi = mid; // 走短了 → 加大步长
    }
  }
  return { points: best.slice(0, 500), declaredM: distanceM, walkedM: walkedM(best), speed: nominal, ringLen, stepSec, t0 };
}
module.exports = { haversineM, trackStepSec, generateTrack, syntheticRing };
