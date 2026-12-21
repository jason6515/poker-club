'use strict';
// 把 pkg 生成的控制台子系统 exe 改为 GUI 子系统（双击不再弹黑色控制台窗口）。
// PE 头：DOS@0x3C -> PE 签名；可选头 Magic@+24；Subsystem 字段：
//   PE32+ (0x20b) -> PE 偏移 +92；PE32 (0x10b) -> PE 偏移 +96。值 2=GUI。
const fs = require('fs');
const p = process.argv[2];
if (!p) { console.error('usage: patch-gui.js <exe>'); process.exit(1); }
const buf = fs.readFileSync(p);
if (buf.readUInt16LE(0) !== 0x5A4D) { console.error('不是有效 PE（无 MZ 头）'); process.exit(1); }
const peOff = buf.readUInt32LE(0x3C);
if (buf.toString('ascii', peOff, peOff + 4) !== 'PE\x00\x00') { console.error('找不到 PE 签名'); process.exit(1); }
const optMagic = buf.readUInt16LE(peOff + 24);
let subOff;
if (optMagic === 0x20b) subOff = peOff + 92;
else if (optMagic === 0x10b) subOff = peOff + 96;
else { console.error('未知可选头 Magic: ' + optMagic.toString(16)); process.exit(1); }
const cur = buf.readUInt16LE(subOff);
if (cur === 2) { console.log('已是 GUI 子系统，跳过'); process.exit(0); }
buf.writeUInt16LE(2, subOff);
fs.writeFileSync(p, buf);
console.log('已把子系统 ' + cur + ' -> 2（GUI 子系统，无控制台窗口）');
