// 头像同步链路验证：注册带头像的用户 → 报名 → 检查服务器镜像里 player.avatar
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const net = require('net');

const PORT = 19111;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-avatar-'));
const USER_TOKEN = 'testtoken123';
const USER_ID = 'u_test001';

function writeJSON(file, obj) {
  fs.writeFileSync(path.join(DATA_DIR, file), JSON.stringify(obj, null, 2));
}

// 准备数据：一个带 emoji 头像 + 一张图片头像的用户；一场可报名的比赛
writeJSON('users.json', [
  {
    id: USER_ID, nickname: '测试选手', phone: '13800000000',
    avatar: '🐟', token: USER_TOKEN, tickets: 5, balance: 0,
    passwordHash: 'x', salt: 'y', transactions: [], disabled: false,
  },
  {
    id: 'u_test002', nickname: '图片选手', phone: '13900000000',
    avatar: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    token: 'tok002', tickets: 5, balance: 0, passwordHash: 'x', salt: 'y', transactions: [], disabled: false,
  },
]);
writeJSON('tournaments.json', [
  {
    id: 't_test001', name: '测试赛 2026/8/27', clubName: '智竞俱乐部',
    status: 'pending', startingStack: 10000, entryTickets: 1,
    currentLevel: 0, levels: [{ sb: 50, bb: 100, ante: 0, duration: 15 }],
    players: [], startTime: null, _ts: Date.now(),
  },
]);
writeJSON('admin.json', { admins: [{ id: 'a1', username: 'admin', role: 'owner', token: 'adm', passwordHash: 'x', salt: 'y' }] });

function startServer() {
  return new Promise((resolve, reject) => {
    const p = spawn('node', ['server/sync-server.js'], {
      cwd: path.resolve('.'),
      env: { ...process.env, PORT: String(PORT), DATA_DIR },
    });
    p.stdout.on('data', d => { if (/服务器已启动/.test(d.toString())) resolve(p); });
    p.stderr.on('data', d => process.stderr.write('[server] ' + d));
    setTimeout(() => reject(new Error('server start timeout')), 8000);
  });
}

function req(method, p, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const h = { 'Content-Type': 'application/json', ...(headers || {}) };
    if (data) h['Content-Length'] = Buffer.byteLength(data);
    const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers: h }, res => {
      let buf = ''; res.on('data', c => buf += c);
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { resolve(buf); } });
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}

(async () => {
  const server = await startServer();
  const out = [];
  try {
    // emoji 头像用户报名
    const r1 = await req('POST', '/api/signup', { token: USER_TOKEN, tournamentId: 't_test001' });
    out.push('emoji 报名结果: ' + JSON.stringify(r1.player && { name: r1.player.name, avatar: r1.player.avatar }));

    // 图片头像用户报名（走管理员代报名 API）
    const r2 = await req('POST', '/api/admin/signup', { userId: 'u_test002', tournamentId: 't_test001' });
    out.push('图片 代报名结果: ' + JSON.stringify(r2.player && { name: r2.player.name, avatar: r2.player.avatar }));

    // 读取服务器镜像里的比赛，确认 player.avatar
    const tj = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'tournaments.json'), 'utf8'));
    const players = tj[0].players.map(p => ({ name: p.name, avatar: p.avatar, memberId: p.memberId }));
    out.push('服务器镜像 players: ' + JSON.stringify(players, null, 2));

    // 修改头像后同步（update-profile）
    const r3 = await req('POST', '/api/update-profile', { token: USER_TOKEN, nickname: '测试选手', avatar: '🦈' });
    const tj2 = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'tournaments.json'), 'utf8'));
    const p1 = tj2[0].players.find(p => p.memberId === USER_ID);
    out.push('改头像后同步到比赛: ' + JSON.stringify(p1 && { name: p1.name, avatar: p1.avatar }));

    // 关键：模拟管理端重新镜像（本地副本头像为空），验证服务器保留线上头像
    const tj3 = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'tournaments.json'), 'utf8'));
    const staleTournament = { ...tj3[0], _ts: Date.now() + 1000, players: tj3[0].players.map(p => ({ ...p, avatar: '' })) };
    await req('POST', '/api/admin/mirror', { tournaments: [staleTournament] }, { 'x-admin-token': 'adm' });
    const tj4 = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'tournaments.json'), 'utf8'));
    const p2 = tj4[0].players.find(p => p.memberId === USER_ID);
    out.push('管理端重镜像后头像是否保留: ' + JSON.stringify(p2 && { avatar: p2.avatar }));
    out.push('管理端重镜像后头像(emoji🦈)应仍在: ' + (p2 && p2.avatar === '🦈' ? 'PASS ✅' : 'FAIL ❌'));
  } catch (e) {
    out.push('ERROR: ' + e.message);
  } finally {
    server.kill();
    console.log(out.join('\n'));
  }
})();
