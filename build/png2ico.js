'use strict';
// 将 PNG 转换为 Windows .ico（PNG-in-ICO 方式，单图多分辨率由系统缩放）
const fs = require('fs');
const path = require('path');

const pngPath = process.argv[2];
const icoPath = process.argv[3] || path.join(path.dirname(pngPath), 'app.ico');
const png = fs.readFileSync(pngPath);

// ICO 头
const dirHeader = Buffer.alloc(6);
dirHeader.writeUInt16LE(0, 0);      // reserved
dirHeader.writeUInt16LE(1, 2);      // type = icon
dirHeader.writeUInt16LE(1, 4);      // count

// 目录项 (16 字节)
const entry = Buffer.alloc(16);
entry.writeUInt8(0, 0);             // width  (0 = 256+)
entry.writeUInt8(0, 1);             // height (0 = 256+)
entry.writeUInt8(0, 2);             // colors
entry.writeUInt8(0, 3);             // reserved
entry.writeUInt16LE(1, 4);          // planes
entry.writeUInt16LE(32, 6);         // bit count
entry.writeUInt32LE(png.length, 8); // bytes in res
entry.writeUInt32LE(6 + 16, 12);    // image offset

const ico = Buffer.concat([dirHeader, entry, png]);
fs.writeFileSync(icoPath, ico);
console.log('已生成 ICO:', icoPath, '(' + ico.length + ' bytes)');
