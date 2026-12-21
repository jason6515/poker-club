/**
 * 由 build/tray/tray.ps1 + build/tray/tray-launch.vbs 生成 build/tray/tray-assets.js
 * （base64 内嵌，避免 pkg 快照漏打包外部 .ps1/.vbs）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname);
const ps1 = fs.readFileSync(path.join(dir, 'tray.ps1'));
const vbs = fs.readFileSync(path.join(dir, 'tray-launch.vbs'));
const out =
  'module.exports = {\n' +
  '  // 由 build/tray/tray.ps1 生成（UTF-8 + base64，避免 pkg 快照漏打包外部 .ps1/.vbs）\n' +
  '  // 重新生成：node build/tray/gen-tray-assets.js\n' +
  '  ps1: ' + JSON.stringify(ps1.toString('base64')) + ',\n' +
  '  vbs: ' + JSON.stringify(vbs.toString('base64')) + ',\n' +
  '};\n';
fs.writeFileSync(path.join(dir, 'tray-assets.js'), out, 'utf8');
// 自检：解出来的内容必须与源文件逐字节一致
const back = require('./tray-assets.js');
const ok1 = Buffer.from(back.ps1, 'base64').equals(ps1);
const ok2 = Buffer.from(back.vbs, 'base64').equals(vbs);
console.log('tray.ps1 bytes=' + ps1.length + ' roundtrip=' + ok1);
console.log('tray-launch.vbs bytes=' + vbs.length + ' roundtrip=' + ok2);
process.exit(ok1 && ok2 ? 0 : 1);
