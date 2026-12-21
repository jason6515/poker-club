// 全量备份回归（第三十八轮）：
// 验证「一键迁移级」备份真正包含全部数据，不只部分：
//   ① 充值订单 recharge_orders.json 被备份且在恢复时重建
//   ② 公告素材 notice-files/* 二进制被 base64 内联备份，恢复时落盘
//   ③ 根目录其它未知 .json 数据文件（extraFiles）被自动备份与恢复（向前兼容）
//   ④ 备份 included 清单准确反映条数 / 体积
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// node 可执行文件：托管运行时版本会随环境升级，这里做「存在即用、否则回退自身」解析，避免硬编码路径失效
const _managedNode = 'C:\\Users\\Jasonzhong\\.workbuddy\\binaries\\node\\versions\\22.22.2-6\\node.exe';
const nodeExe = process.env.POKER_NODE || (fs.existsSync(_managedNode) ? _managedNode : process.execPath);
const PORT1 = process.env.PORT || 19938;
const PORT2 = Number(PORT1) + 1;
const BASE1 = `http://127.0.0.1:${PORT1}`;
const BASE2 = `http://127.0.0.1:${PORT2}`;

function mkHash(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pwd), salt, 64).toString('hex');
}
const ADMIN = { id: 'a1', username: 'boss', passwordHash: mkHash('boss123'), token: 'bosstoken', role: 'owner', isSuperAdmin: true, email: '', emailVerified: false, disabled: false };

function mkDir(p) { fs.mkdirSync(p, { recursive: true }); }
function writeJson(p, v) { fs.writeFileSync(p, JSON.stringify(v, null, 2)); }

function req(base, method, p, body, headers) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    try {
      const r = http.request(base + p, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}) }, res => {
        let buf = '';
        res.on('data', c => buf += c);
        res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(buf || '{}') }); } catch (e) { resolve({ status: res.statusCode, body: buf }); } });
      });
      r.on('error', e => resolve({ status: 'ERR', error: e.code || e.message }));
      if (data) r.write(data);
      r.end();
    } catch (e) { resolve({ status: 'ERR', error: e.message }); }
  });
}
function startServer(dir, port) {
  const { spawn } = require('child_process');
  const srv = spawn(nodeExe, ['server/sync-server.js'], { env: Object.assign({}, process.env, { DATA_DIR: dir, PORT: String(port), POKER_API_KEY_DISABLED: '1' }), stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stderr.on('data', d => { const s = d.toString(); if (/EADDR|Uncaught|SyntaxError/i.test(s)) process.stderr.write('[srv] ' + s); });
  return srv;
}
async function waitReady(base) {
  for (let i = 0; i < 50; i++) {
    try { const r = await req(base, 'GET', '/api/admin/status'); if (r.status === 200) return true; } catch (e) {}
    await new Promise(r => setTimeout(r, 300));
  }
  return false;
}

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
}

(async () => {
  // —— 源数据目录（含全部数据形态）——
  const D1 = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-bk-src-'));
  writeJson(path.join(D1, 'config.json'), { ticketPrice: 100, clubName: '测试俱乐部' });
  writeJson(path.join(D1, 'admin.json'), [ADMIN]);
  writeJson(path.join(D1, 'users.json'), [{ id: 'u1', nickname: '选手A', transactions: [{ type: 'recharge', amount: 100, createdAt: '2026-09-01T10:00:00.000Z' }] }]);
  writeJson(path.join(D1, 'tournaments.json'), [{ id: 't1', name: '晚场赛' }]);
  writeJson(path.join(D1, 'member_flows.json'), { members: [], transactions: [] });
  const rechargeOrders = [
    { id: 'RO1', userId: 'u1', amount: 100, status: 'paid', channel: 'wechat', createdAt: '2026-09-01T10:00:00.000Z' },
    { id: 'RO2', userId: 'u1', amount: 50, status: 'paid', channel: 'alipay', createdAt: '2026-09-02T10:00:00.000Z' },
  ];
  writeJson(path.join(D1, 'recharge_orders.json'), rechargeOrders);
  // 额外未知数据文件（向前兼容：应被自动备份）
  writeJson(path.join(D1, 'myplugin.json'), { hello: 'world', version: 3 });
  // 子目录中的未知数据文件（递归扫描：应一并被自动备份）
  mkDir(path.join(D1, 'custom', 'rules'));
  writeJson(path.join(D1, 'custom', 'rules', 'blind.json'), { level: 5, ante: 100 });
  // 二进制未知数据文件（递归扫描：应按 base64 内联备份）
  mkDir(path.join(D1, 'attachments'));
  const attachBuf = crypto.randomBytes(1024);
  fs.writeFileSync(path.join(D1, 'attachments', 'doc.bin'), attachBuf);
  // 公告素材二进制（图片）
  const noticeDir = path.join(D1, 'notice-files');
  mkDir(noticeDir);
  const noticeBuf = crypto.randomBytes(2048);
  const noticeName = 'nf_test_abc__公告.png';
  fs.writeFileSync(path.join(noticeDir, noticeName), noticeBuf);
  // 大体积素材（3MB）：保证备份 JSON 远超普通接口 1MB 请求体上限，
  // 验证恢复接口的超大请求体限制（否则迁移导入会报 Failed to fetch）
  const bigBuf = crypto.randomBytes(3 * 1024 * 1024);
  fs.writeFileSync(path.join(noticeDir, 'nf_big.pdf'), bigBuf);

  const srv1 = startServer(D1, PORT1);
  if (!(await waitReady(BASE1))) { console.error('SERVER1 NOT READY'); srv1.kill(); process.exit(3); }

  console.log('\n== ① 一键全量备份：包含所有数据形态 ==');
  let r = await req(BASE1, 'POST', '/api/admin/backup-now', {}, { 'x-admin-token': 'bosstoken' });
  check('backup-now → 200', r.status === 200, r.body);
  check('backup-now 返回 included 清单', !!(r.body && r.body.included && Array.isArray(r.body.included.items)), r.body);

  // 读取生成的备份文件
  const bkDir = path.join(D1, 'backups');
  const bkFiles = fs.readdirSync(bkDir).filter(f => f.startsWith('完整备份_') && f.endsWith('.json')).sort();
  check('备份文件已生成', bkFiles.length >= 1, bkFiles);
  const payload = JSON.parse(fs.readFileSync(path.join(bkDir, bkFiles[bkFiles.length - 1]), 'utf8'));

  check('备份含充值订单 rechargeOrders', Array.isArray(payload.rechargeOrders) && payload.rechargeOrders.length === 2, payload.rechargeOrders && payload.rechargeOrders.length);
  check('备份含公告素材 binaryFiles', Array.isArray(payload.binaryFiles) && payload.binaryFiles.length === 2, payload.binaryFiles && payload.binaryFiles.length);
  const nfTest = payload.binaryFiles.find(b => b.rel === 'notice-files/' + noticeName);
  const nfBig = payload.binaryFiles.find(b => b.rel === 'notice-files/nf_big.pdf');
  check('binaryFiles 文件名与体积一致', nfTest && nfTest.size === noticeBuf.length, nfTest);
  check('binaryFiles base64 可还原为原字节', nfTest && Buffer.compare(Buffer.from(nfTest.data, 'base64'), noticeBuf) === 0);
  check('大素材（3MB）被完整内联且字节一致', nfBig && nfBig.size === bigBuf.length && Buffer.compare(Buffer.from(nfBig.data, 'base64'), bigBuf) === 0, nfBig && nfBig.size);
  check('备份载荷体积超过 1MB（覆盖恢复接口超大请求体）', Buffer.byteLength(JSON.stringify(payload)) > 1024 * 1024);
  check('备份含额外数据文件 extraFiles.myplugin.json（v3 类型化）', payload.extraFiles && payload.extraFiles['myplugin.json'] && payload.extraFiles['myplugin.json'].type === 'json' && payload.extraFiles['myplugin.json'].data && payload.extraFiles['myplugin.json'].data.hello === 'world', payload.extraFiles && payload.extraFiles['myplugin.json']);
  check('备份递归含子目录数据文件 extraFiles.custom/rules/blind.json', payload.extraFiles && payload.extraFiles['custom/rules/blind.json'] && payload.extraFiles['custom/rules/blind.json'].data && payload.extraFiles['custom/rules/blind.json'].data.ante === 100, payload.extraFiles && payload.extraFiles['custom/rules/blind.json']);
  check('备份含二进制未知文件 extraFiles.attachments/doc.bin', payload.extraFiles && payload.extraFiles['attachments/doc.bin'] && payload.extraFiles['attachments/doc.bin'].type === 'binary' && payload.extraFiles['attachments/doc.bin'].size === 1024, payload.extraFiles && payload.extraFiles['attachments/doc.bin']);
  check('二进制未知文件 base64 可还原', payload.extraFiles && payload.extraFiles['attachments/doc.bin'] && Buffer.compare(Buffer.from(payload.extraFiles['attachments/doc.bin'].data, 'base64'), attachBuf) === 0);
  check('备份版本为 3', payload.version === 3, payload.version);

  // included 清单校验
  const inc = payload.included.items;
  const ro = inc.find(x => x.label === '充值订单');
  const bin = inc.find(x => x.label === '素材 notice-files/' + noticeName);
  const ext = inc.find(x => x.label === '数据文件 myplugin.json');
  const nested = inc.find(x => x.label === '数据文件 custom/rules/blind.json');
  check('清单：充值订单 2 笔', ro && ro.count === 2, ro);
  check('清单：素材条目存在且体积=2048B', bin && bin.count === null && bin.size === 2048, bin);  check('清单：额外文件条目存在且体积>0', ext && ext.count === null && ext.size > 0, ext);
  check('清单：子目录数据文件条目存在', nested && nested.count === null, nested);
  check('清单：合计体积 > 素材体积', payload.included.totalBytes >= noticeBuf.length, payload.included.totalBytes);

  // 超限请求体：必须返回明确的 413 JSON（此前直接断连，浏览器报 Failed to fetch）
  // 用 /api/admin/login（无鉴权前置 + 默认 1MB 请求体上限）验证通用超限路径
  console.log('\n== ①b 超限请求体：413 明确拒绝而非断连 ==');
  r = await req(BASE1, 'POST', '/api/admin/login', { pad: 'x'.repeat(2 * 1024 * 1024) });
  check('超限请求体 → 413', r.status === 413, r.status);
  check('413 返回明确错误文案', r.body && typeof r.body.error === 'string' && r.body.error.indexOf('请求体过大') === 0, r.body);

  srv1.kill();

  // —— 目标数据目录（空，模拟新服务器迁移）——
  console.log('\n== ② 一键恢复：在新服务器重建全部数据 ==');
  const D2 = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-bk-dst-'));
  writeJson(path.join(D2, 'config.json'), { ticketPrice: 100 });
  writeJson(path.join(D2, 'admin.json'), [ADMIN]); // 用于登录；恢复后会被备份中的 admins 覆盖
  const srv2 = startServer(D2, PORT2);
  if (!(await waitReady(BASE2))) { console.error('SERVER2 NOT READY'); srv2.kill(); process.exit(3); }

  r = await req(BASE2, 'POST', '/api/admin/restore', { backup: payload }, { 'x-admin-token': 'bosstoken' });
  check('restore → 200', r.status === 200, r.body);
  check('restore 摘要含充值订单', r.body && r.body.restored && r.body.restored.rechargeOrders === 2, r.body && r.body.restored);
  check('restore 摘要含素材', r.body && r.body.restored && r.body.restored.binaryFiles === 2, r.body && r.body.restored);
  check('restore 摘要含额外文件（含子目录 / 二进制 / 内置 showcase.json，≥3 个）', r.body && r.body.restored && r.body.restored.extraFiles >= 3, r.body && r.body.restored);

  // 恢复是「内存切换 → 立即 200 → 后台分片落盘」：必须等落盘完成再校验磁盘文件，
  // 否则会读到还没写出去的文件（ENOENT）。轮询 /api/admin/restore-status 至 running=false。
  let restoreDone = false;
  for (let i = 0; i < 100; i++) {
    await new Promise(res => setTimeout(res, 300));
    try {
      const st = await req(BASE2, 'GET', '/api/admin/restore-status', null, { 'x-admin-token': 'bosstoken' });
      if (st.status === 200 && st.body && st.body.running === false) { restoreDone = true; break; }
    } catch (e) { /* 继续等 */ }
  }
  check('恢复落盘完成（restore-status running=false）', restoreDone);

  // 验证磁盘文件已重建
  const ro2 = JSON.parse(fs.readFileSync(path.join(D2, 'recharge_orders.json'), 'utf8'));
  check('磁盘：recharge_orders.json 已重建（2 笔）', Array.isArray(ro2) && ro2.length === 2, ro2 && ro2.length);
  const ext2 = JSON.parse(fs.readFileSync(path.join(D2, 'myplugin.json'), 'utf8'));
  check('磁盘：myplugin.json 已重建', ext2 && ext2.hello === 'world', ext2);
  const nested2 = JSON.parse(fs.readFileSync(path.join(D2, 'custom', 'rules', 'blind.json'), 'utf8'));
  check('磁盘：递归子目录 custom/rules/blind.json 已重建', nested2 && nested2.ante === 100, nested2);
  const bin2 = path.join(D2, 'attachments', 'doc.bin');
  check('磁盘：二进制未知文件 attachments/doc.bin 已重建', fs.existsSync(bin2));
  if (fs.existsSync(bin2)) check('磁盘：二进制未知文件字节一致', Buffer.compare(fs.readFileSync(bin2), attachBuf) === 0);
  const restoredNotice = path.join(D2, 'notice-files', noticeName);
  check('磁盘：notice-files 素材已重建', fs.existsSync(restoredNotice));
  if (fs.existsSync(restoredNotice)) {
    check('磁盘：素材字节一致', Buffer.compare(fs.readFileSync(restoredNotice), noticeBuf) === 0);
  }
  const restoredBig = path.join(D2, 'notice-files', 'nf_big.pdf');
  check('磁盘：3MB 大素材已重建', fs.existsSync(restoredBig));
  if (fs.existsSync(restoredBig)) {
    check('磁盘：3MB 大素材字节一致', Buffer.compare(fs.readFileSync(restoredBig), bigBuf) === 0);
  }
  const users2 = JSON.parse(fs.readFileSync(path.join(D2, 'users.json'), 'utf8'));
  const tours2 = JSON.parse(fs.readFileSync(path.join(D2, 'tournaments.json'), 'utf8'));
  check('磁盘：users.json 已恢复', Array.isArray(users2) && users2.length === 1, users2 && users2.length);
  check('磁盘：tournaments.json 已恢复', Array.isArray(tours2) && tours2.length === 1, tours2 && tours2.length);

  srv2.kill();

  console.log(`\n===== 全量备份回归：${pass} 通过 / ${fail} 失败 =====`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e && e.message); process.exit(2); });
