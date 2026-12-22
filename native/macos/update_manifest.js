// 由 native/macos/build.sh 在 macOS 构建签名后调用：把最终二进制的 SHA-256 回填到固定清单。
// 用法：node native/macos/update_manifest.js [binary] [assetKey]
// 默认 binary = native/macos/dist/kudong-mac-helper，assetKey = checksums.json 的 default。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const here = __dirname;
const manifestPath = path.join(here, 'checksums.json');
const bin = path.resolve(process.argv[2] || path.join(here, 'dist', 'kudong-mac-helper'));
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const key = process.argv[3] || manifest.default || 'universal';
if (!manifest.assets || typeof manifest.assets !== 'object' || !manifest.assets[key]) {
  console.error('checksums.json 缺少资产 key：' + key);
  process.exit(1);
}
let st;
try { st = fs.statSync(bin); } catch (e) { console.error('找不到二进制：' + bin); process.exit(1); }
if (!st.isFile()) { console.error('不是普通文件：' + bin); process.exit(1); }
const bytes = fs.readFileSync(bin);
if (bytes.length < 4) { console.error('文件太小，不像 Mach-O：' + bin); process.exit(1); }
const magic = bytes.readUInt32BE(0);
// FAT_MAGIC / FAT_MAGIC_64（universal）。thin 二进制则检查 MH_MAGIC_64 的两种字节序。
const isFat = magic === 0xcafebabe || magic === 0xcafebabf;
const isThin64 = magic === 0xcffaedfe || magic === 0xfeedfacf;
if (!isFat && !isThin64) {
  console.error('不是 Mach-O（FAT 或 64 位）：' + bin + '，magic=0x' + magic.toString(16));
  process.exit(1);
}
const hash = crypto.createHash('sha256').update(bytes).digest('hex');
manifest.assets[key].sha256 = hash;
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
console.log('已回填 checksums.json：assets.' + key + '.sha256 = ' + hash);
