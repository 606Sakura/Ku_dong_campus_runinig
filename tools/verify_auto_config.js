// 自动配置自检：不依赖微信、不联网、不读真实包。
// 覆盖两件事：V1MMWX 解包（自造最小包往返）与 app-service.js 的提取规则。
'use strict';
const path = require('path');
const crypto = require('crypto');
const { unpackV1mmwx, unpackPlainWxapkg, unpackWxapkg, extractConfig } = require('./auto-config.js');

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}

// ---------- A. 解包往返 ----------
// 按 docs/api-map.md 的格式反向构造一个只含 app-service.js 的包。
console.log('[A] V1MMWX 解包往返');
function buildPackage(appid, files) {
  // inner：21 字节头 + 记录表 + 数据区
  const names = Object.keys(files);
  const header = Buffer.alloc(0x15);
  header[0] = 0xBE;
  let tableLen = 0;
  for (const n of names) tableLen += 1 + n.length + 1 + 10;
  let dataOff = 0x15 + tableLen;
  const records = [], datas = [];
  for (const n of names) {
    const data = Buffer.from(files[n], 'utf8');
    const rec = Buffer.alloc(1 + n.length + 1 + 10);
    rec[0] = n.length;
    rec.write(n, 1, 'utf8');
    const f = 1 + n.length + 1;
    rec[f] = dataOff >> 16; rec[f + 1] = (dataOff >> 8) & 0xff; rec[f + 2] = dataOff & 0xff;
    rec[f + 4] = data.length >> 16; rec[f + 5] = (data.length >> 8) & 0xff; rec[f + 6] = data.length & 0xff;
    records.push(rec); datas.push(data);
    dataOff += data.length;
  }
  const inner = Buffer.concat([header, ...records, ...datas]);
  // 反解：先拆出 0x15 之后的全部（dec+rest），再按加密逆过程拼回
  const decLen = 1024;
  const dec = inner.slice(0, decLen);
  const rest = inner.slice(decLen);
  const key = crypto.pbkdf2Sync(appid, 'saltiest', 1000, 32, 'sha1');
  const c = crypto.createCipheriv('aes-256-cbc', key, Buffer.from('the iv: 16 bytes'));
  const encHead = Buffer.concat([c.update(dec), c.final()]);
  const xk = appid.charCodeAt(appid.length - 2);
  const xored = Buffer.alloc(rest.length);
  for (let i = 0; i < rest.length; i++) xored[i] = rest[i] ^ xk;
  return Buffer.concat([Buffer.from('V1MMWX', 'ascii'), encHead, xored]);
}
{
  const appid = 'wx0123456789abcdee';   // 假 AppID：hex 全段但非真实值
  const src = 'console.log(1)';
  const pkg = buildPackage(appid, { 'app-service.js': src, 'page-frame.html': '<html></html>' });
  const out = unpackV1mmwx(pkg, appid);
  ok(out && out['app-service.js'] && out['app-service.js'].toString('utf8') === src, '解包取回 app-service.js 原文');
  ok(out && out['page-frame.html'] !== undefined, '解包取回其他文件');
  ok(unpackV1mmwx(Buffer.from('NOTV1M'), appid) === null, '非 V1MMWX 返回 null');
  const viaDispatch = unpackWxapkg(pkg, appid);
  ok(viaDispatch && viaDispatch['app-service.js'] && viaDispatch['app-service.js'].toString('utf8') === src, 'unpackWxapkg 分发 V1MMWX 成功');
}

// ---------- A2. 标准未加密 0xBE..0xED wxapkg 解包往返 ----------
console.log('[A2] 标准未加密 0xBE wxapkg 解包往返与异常输入');
function buildPlainWxapkg(files) {
  const entries = Object.entries(files).map(([name, content]) => ({
    nameBuf: Buffer.from(name, 'utf8'),
    dataBuf: Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'),
  }));
  let indexInfoLength = 4; // 4-byte fileCount
  let bodyInfoLength = 0;
  for (const e of entries) {
    indexInfoLength += 4 + e.nameBuf.length + 8;
    bodyInfoLength += e.dataBuf.length;
  }
  const header = Buffer.alloc(14);
  header[0] = 0xBE;
  header.writeUInt32BE(0, 1);
  header.writeUInt32BE(indexInfoLength, 5);
  header.writeUInt32BE(bodyInfoLength, 9);
  header[13] = 0xED;

  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32BE(entries.length, 0);

  let dataOff = 14 + indexInfoLength;
  const idxParts = [countBuf];
  const bodyParts = [];
  for (const e of entries) {
    const rec = Buffer.alloc(4 + e.nameBuf.length + 8);
    rec.writeUInt32BE(e.nameBuf.length, 0);
    e.nameBuf.copy(rec, 4);
    rec.writeUInt32BE(dataOff, 4 + e.nameBuf.length);
    rec.writeUInt32BE(e.dataBuf.length, 4 + e.nameBuf.length + 4);
    idxParts.push(rec);
    bodyParts.push(e.dataBuf);
    dataOff += e.dataBuf.length;
  }
  return Buffer.concat([header, ...idxParts, ...bodyParts]);
}
{
  const appid = 'wx0123456789abcdee';
  const secret = 'e'.repeat(64);
  const serviceSrc = [
    'var a="https://plain.example.edu";',
    'c="".concat(a,"/sunshine");',
    'fetch(c+"/users/profile");',
    `var k="${secret}";`,
  ].join('\n');
  const plainPkg = buildPlainWxapkg({
    '/app-service.js': serviceSrc,
    '/page-frame.html': '<html>ok</html>',
  });

  const outPlain = unpackPlainWxapkg(plainPkg);
  ok(outPlain && outPlain['app-service.js'] && outPlain['app-service.js'].toString('utf8') === serviceSrc,
    'unpackPlainWxapkg 解包取回 app-service.js（去掉前导 /）');
  ok(outPlain && outPlain['page-frame.html'] && outPlain['page-frame.html'].toString('utf8') === '<html>ok</html>',
    'unpackPlainWxapkg 解包取回 page-frame.html');

  const outDispatch = unpackWxapkg(plainPkg, appid);
  ok(outDispatch && outDispatch['app-service.js'] && outDispatch['app-service.js'].toString('utf8') === serviceSrc,
    'unpackWxapkg 分发 0xBE..0xED 标准包成功');
  const cfg = extractConfig(outDispatch['app-service.js'].toString('utf8'));
  ok(cfg.baseUrl === 'https://plain.example.edu/sunshine' && cfg.signSecret === secret,
    '从标准 wxapkg 的 app-service.js 完整提取 baseUrl 与 signSecret', JSON.stringify(cfg));

  // 异常与截断输入必须返回 null
  ok(unpackPlainWxapkg(null) === null, '非 Buffer 返回 null');
  ok(unpackPlainWxapkg(Buffer.alloc(17)) === null, '长度不足 18 字节返回 null');

  const badHead = Buffer.from(plainPkg);
  badHead[0] = 0x00;
  ok(unpackPlainWxapkg(badHead) === null, '首字节不是 0xBE 返回 null');

  const badTail = Buffer.from(plainPkg);
  badTail[13] = 0x00;
  ok(unpackPlainWxapkg(badTail) === null, '第 14 字节不是 0xED 返回 null');

  const zeroCount = Buffer.from(plainPkg);
  zeroCount.writeUInt32BE(0, 14);
  ok(unpackPlainWxapkg(zeroCount) === null, 'fileCount=0 返回 null');

  const hugeCount = Buffer.from(plainPkg);
  hugeCount.writeUInt32BE(50001, 14);
  ok(unpackPlainWxapkg(hugeCount) === null, 'fileCount>50000 返回 null');

  ok(unpackPlainWxapkg(plainPkg.slice(0, 22)) === null, '索引区截断返回 null');
  ok(unpackPlainWxapkg(plainPkg.slice(0, plainPkg.length - 5)) === null, '数据区截断返回 null');

  const badOff = Buffer.from(plainPkg);
  // 改写第一个文件的 offset 使其越界
  const firstNameLen = badOff.readUInt32BE(18);
  badOff.writeUInt32BE(plainPkg.length + 100, 18 + 4 + firstNameLen);
  ok(unpackPlainWxapkg(badOff) === null, '文件 offset+size 越界返回 null');

  const badNameLen = Buffer.from(plainPkg);
  badNameLen.writeUInt32BE(0, 18);
  ok(unpackPlainWxapkg(badNameLen) === null, 'nameLen=0 返回 null');

  ok(unpackWxapkg(Buffer.from('SHORT'), appid) === null, 'unpackWxapkg 短缓冲返回 null');
  ok(unpackWxapkg(Buffer.from('UNKNOWN_HEADER_BYTES_123456'), appid) === null, 'unpackWxapkg 未知格式返回 null');
}

// ---------- B. 提取规则 ----------
console.log('[B] extractConfig');
{
  const src = [
    'var a="https://api.example.edu";',
    'c="".concat(a,"/sunshine"),s="".concat(a,"/schoolServer");',
    'f["sunshine-run"]=t; fetch(u+"/users/profile");',
    'var secret="' + 'a'.repeat(64) + '";',
    'https://github.com/babel/babel',
  ].join('\n');
  const r = extractConfig(src);
  ok(r.baseUrl === 'https://api.example.edu/sunshine', '拼出 baseUrl（主机 + 前缀）', r.baseUrl);
  ok(r.signSecret === 'a'.repeat(64), '取到唯一的 64 位十六进制密钥');
}
{
  const src = 'var a="https://x.example"; c="".concat(a,"/p"); fetch(u+"/users/profile");' +
    ' var s1="' + 'b'.repeat(64) + '", s2="' + 'c'.repeat(64) + '";';
  const r = extractConfig(src);
  ok(r.signSecret === null, '两个候选密钥 → 不猜，返回 null');
  ok(r.baseUrl === 'https://x.example/p', '密钥有歧义时 baseUrl 仍可提取');
}
{
  ok(extractConfig('var a="https://nothing.example"; just text').baseUrl === null, '没有接口路径 → baseUrl 为 null');
  const r = extractConfig('fetch("/users/profile")');
  ok(r.baseUrl === null && r.signSecret === null, '空源码 → 两项都为 null');
}
{
  // 前缀可能缺失：主机后直接就是接口路径
  const src = 'var a="https://bare.example"; fetch(a+"/users/profile"); var s="' + 'd'.repeat(64) + '";';
  ok(extractConfig(src).baseUrl === 'https://bare.example', '无前缀时只取主机');
}

console.log(`\n自动配置：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
