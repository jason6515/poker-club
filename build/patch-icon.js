'use strict';
/**
 * 为 pkg 生成的 Windows exe 写入自定义图标 —— 原地覆盖方案。
 *
 * 为什么不能用 resedit / rcedit 直接「设置图标」：
 *   pkg 把 JS 快照作为 overlay 追加在 PE 末尾，并在 prelude 中写死了 PAYLOAD_POSITION 等绝对偏移。
 *   这两类工具都会重生成 PE（overlay 丢失 / 偏移变化），启动即报
 *   “Pkg: Error reading from file.” 或 “pkg/prelude/bootstrap.js SyntaxError”。
 *
 * 本脚本只做「等长覆盖」：
 *   1) 用 resedit 只读解析 RT_ICON / RT_GROUP_ICON；
 *   2) 新图标 PNG 均小于原槽位 → 覆盖后补 0，文件大小完全不变；
 *   3) 组图标条目数可少（去掉 256 大图），数据变短后补 0。
 * 因此 overlay 的绝对偏移不变，pkg 可正常启动。
 *
 * 资源来源：build/app/icon-{16,32,48,64,128,256}.png（由 build/app/app.ico 预生成）
 * 用法：node build/patch-icon.js <exe>
 */
const fs = require('fs');
const path = require('path');

const exePath = process.argv[2];
if (!exePath) { console.error('usage: patch-icon.js <exe>'); process.exit(1); }
if (!fs.existsSync(exePath)) { console.error('[icon] exe 不存在: ' + exePath); process.exit(1); }

const SIZES = [16, 32, 48, 64, 128, 256]; // 256 仅在槽位容得下时才替换
const ICON_DIR = path.join(__dirname, 'app');

function readPng(size) {
  const p = path.join(ICON_DIR, 'icon-' + size + '.png');
  return fs.existsSync(p) ? fs.readFileSync(p) : null;
}

function rsrcRange(buf) {
  const pe = buf.readUInt32LE(0x3c);
  if (buf.toString('ascii', pe, pe + 4) !== 'PE\x00\x00') throw new Error('不是有效 PE 文件');
  const nsec = buf.readUInt16LE(pe + 6);
  const optSize = buf.readUInt16LE(pe + 20);
  const sect = pe + 24 + optSize;
  for (let i = 0; i < nsec; i++) {
    const o = sect + i * 40;
    const name = buf.toString('ascii', o, o + 8).replace(/\0+$/, '');
    if (name === '.rsrc') {
      const size = buf.readUInt32LE(o + 16);
      const ptr = buf.readUInt32LE(o + 20);
      return { start: ptr, end: ptr + size };
    }
  }
  throw new Error('找不到 .rsrc 资源段');
}

async function main() {
  const R = await require('resedit/cjs').load();
  const original = fs.readFileSync(exePath);
  const buf = Buffer.from(original);
  const beforeSize = buf.length;
  const range = rsrcRange(buf);

  const exe = R.NtExecutable.from(buf, { ignoreCert: true });
  const res = R.NtExecutableResource.from(exe);
  const group = R.Resource.IconGroupEntry.fromEntries(res.entries)[0];
  if (!group) throw new Error('未找到图标组资源');

  const iconEntries = res.entries.filter(e => e.type === 3);
  const groupEntry = res.entries.find(e => e.type === 14 && String(e.id) === String(group.id));
  if (!groupEntry) throw new Error('未找到 RT_GROUP_ICON');

  const findInRsrc = (bytes) => {
    const at = buf.indexOf(bytes, range.start);
    if (at < 0 || at + bytes.length > range.end) return -1;
    return at;
  };

  // 1) 逐个替换 RT_ICON（新数据必须 ≤ 原槽位）
  const written = [];
  for (let i = 0; i < group.icons.length; i++) {
    const gi = group.icons[i];
    const size = gi.width || 0; // 0 => 256
    const ent = iconEntries.find(e => String(e.id) === String(gi.iconID));
    if (!ent) continue;
    const oldBytes = Buffer.from(ent.bin);
    const at = findInRsrc(oldBytes);
    if (at < 0) continue;
    const target = size === 0 ? 256 : size;
    const png = readPng(target);
    // 256 槽位通常很小（原为压缩 PNG），放不下就跳过，保留原图（不影响 16~128 的清晰度）
    if (!png || png.length > oldBytes.length) {
      if (target === 256) continue;
      throw new Error('icon-' + target + '.png 体积超过原槽位（' + png.length + ' > ' + oldBytes.length + '）');
    }
    png.copy(buf, at);
    buf.fill(0, at + png.length, at + oldBytes.length);
    written.push({ id: gi.iconID, size: target, bytes: png.length });
  }

  // 2) 重建 GRPICONDIR：只为成功写入的尺寸生成条目（通常 16~128，256 视槽位而定）
  const newIcons = written.slice().sort((a, b) => a.size - b.size);
  if (!newIcons.length) throw new Error('没有可写入的图标尺寸');
  const grp = Buffer.alloc(6 + newIcons.length * 14);
  grp.writeUInt16LE(0, 0);                 // reserved
  grp.writeUInt16LE(1, 2);                 // type = icon
  grp.writeUInt16LE(newIcons.length, 4);   // count
  newIcons.forEach((it, i) => {
    const o = 6 + i * 14;
    grp.writeUInt8(it.size >= 256 ? 0 : it.size, o);     // width
    grp.writeUInt8(it.size >= 256 ? 0 : it.size, o + 1); // height
    grp.writeUInt8(0, o + 2);              // colors
    grp.writeUInt8(0, o + 3);              // reserved
    grp.writeUInt16LE(1, o + 4);           // planes
    grp.writeUInt16LE(32, o + 6);          // bit count
    grp.writeUInt32LE(it.bytes, o + 8);    // bytes in resource
    grp.writeUInt16LE(it.id, o + 12);      // RT_ICON id
  });

  const oldGroup = Buffer.from(groupEntry.bin);
  const gAt = findInRsrc(oldGroup);
  if (gAt < 0) throw new Error('未能在 .rsrc 中定位图标组数据');
  grp.copy(buf, gAt);
  buf.fill(0, gAt + grp.length, gAt + oldGroup.length);

  if (buf.length !== beforeSize) throw new Error('内部错误：文件大小发生变化');
  fs.writeFileSync(exePath, buf);
  console.log('[icon] 原地写入成功：' + path.basename(exePath)
    + '（' + newIcons.map(x => x.size).join('/') + '，文件大小不变 ' + beforeSize + '）');
}

main().catch(e => {
  console.warn('[icon] 写入失败（不阻断打包）：' + (e && e.message));
  process.exit(0);
});
