// 等子进程服务就绪：既要端口能连，也要进程还活着。
// 抽出来是因为三个自检脚本原本各写了一套固定 setTimeout，慢机器上会假失败。
'use strict';

const net = require('net');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assertPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', (err) => {
      if (err && err.code === 'EADDRINUSE') {
        reject(new Error(`端口 ${host}:${port} 已被占用（EADDRINUSE），请释放该端口或通过环境变量改用其它端口`));
      } else {
        reject(err);
      }
    });
    srv.listen(port, host, () => {
      srv.close((closeErr) => (closeErr ? reject(closeErr) : resolve(true)));
    });
  });
}

async function probe(url, needBody) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 1000);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    const text = needBody ? await r.text() : '';
    clearTimeout(t);
    return { status: r.status, text };
  } catch {
    clearTimeout(t);
    return { status: 0, text: '' };
  }
}

// proc 可以是 ChildProcess；out 是收集 stderr/stdout 的数组（可为空）
// opts 可选：{ checkBody: (text, status) => boolean }
async function waitReady(url, proc, out, label, ms, opts) {
  const t0 = Date.now();
  const checkBody = opts && typeof opts.checkBody === 'function' ? opts.checkBody : null;
  let lastMismatch = false;
  while (Date.now() - t0 < (ms || 12000)) {
    if (proc && proc.exitCode !== null) {
      throw new Error(`${label} 启动即退出（exit ${proc.exitCode}）：` + (out || []).join('').slice(-500));
    }
    const res = await probe(url, Boolean(checkBody));
    if (res.status > 0) {
      if (!checkBody || checkBody(res.text, res.status)) return true;
      lastMismatch = true;
    }
    await sleep(150);
  }
  const reason = lastMismatch ? `${label} 端口已有响应但实例校验未通过` : `${label} 超时未就绪`;
  throw new Error(`${reason}：` + (out || []).join('').slice(-500));
}

module.exports = { waitReady, assertPortFree, sleep };
