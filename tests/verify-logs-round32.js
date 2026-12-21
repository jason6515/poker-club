/**
 * 运行: PORT=19145 node tests/verify-logs-round32.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const PORT = process.env.PORT || 19145;
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra).slice(0, 260) : ''); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function req(method, p, body, token, extraHeaders) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(BASE + p, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'x-admin-token': token } : {}),
        ...(extraHeaders || {}),
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch (e) { /* 二进制 */ }
        resolve({ status: res.statusCode, json, buf });
      });
    });
    r.on('error', () => resolve({ status: 0, json: null, buf: Buffer.alloc(0) }));
    if (data) r.write(data);
    r.end();
  });
}

async function run() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-log-'));
  const child = spawn(process.execPath, ['server/sync-server.js'], {
    cwd: ROOT, env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT) }, stdio: 'ignore', windowsHide: true,
  });
  let superToken = null, normalToken = null;
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) { const r = await req('GET', '/api/tournaments'); if (r.status) { ready = true; break; } await sleep(250); }
    ok('服务器启动就绪', ready);

    // 超级管理员 root
    let r = await req('POST', '/api/admin/setup', { username: 'root', password: 'root123' });
    if (!r.json || !r.json.token) r = await req('POST', '/api/admin/login', { username: 'root', password: 'root123' });
    superToken = (r.json || {}).token || null;
    ok('超级管理员 root 就绪', !!superToken, r.json);

    // 创建普通管理员 normal（仅超管可）；新增管理员属敏感操作，需先过超管身份验证取得一次性特权票据
    const { superTicketHeaders } = require('./lib-super-auth');
    const shAdd = await superTicketHeaders(BASE, superToken);
    const addR = await req('POST', '/api/admin/add', { username: 'normal', password: 'normal123', role: 'admin' }, superToken, shAdd);
    ok('超管创建普通管理员 normal', addR.status === 200, addR.json);

    // 注册一个线上用户供操作
    const reg = await req('POST', '/api/register', { nickname: '日志丙', phone: '13900000003', password: 'abc123' , email: 'rverifylogsro1@test.local'});
    const uId = reg.json && reg.json.user && reg.json.user.id;
    ok('注册线上用户', !!uId, reg.json);

    // 普通管理员登录
    const nl = await req('POST', '/api/admin/login', { username: 'normal', password: 'normal123' });
    normalToken = (nl.json || {}).token || null;
    ok('普通管理员 normal 登录', !!normalToken, nl.json);

    // 普通管理员做一笔充值（产生一条 normal 的操作日志 + 流水）
    const re = await req('POST', '/api/admin/recharge', { userId: uId, amount: 200, note: 'normal充值' }, normalToken);
    ok('普通管理员充值成功', re.status === 200, re.json);

    // 普通管理员登出
    const lo = await req('POST', '/api/admin/logout', null, normalToken);
    ok('普通管理员登出', lo.status === 200, lo.json);

    // 失败登录（root 错误密码）
    const fl = await req('POST', '/api/admin/login', { username: 'root', password: 'wrong' });
    ok('错误密码登录被拒(401)', fl.status === 401, fl.json);

    // 以超管身份查看全部操作日志
    const all = await req('GET', '/api/admin/operation-logs', null, superToken);
    const allLogs = (all.json && all.json.logs) || [];
    const names = new Set(allLogs.map(l => l.adminUsername));
    ok('超管可见全部管理员日志（含 root 与 normal）', all.status === 200 && names.has('root') && names.has('normal'), [...names]);
    ok('操作日志含「登录」记录', allLogs.some(l => l.action === 'login'));
    ok('操作日志含「登出」记录', allLogs.some(l => l.action === 'logout' && l.adminUsername === 'normal'));
    ok('操作日志含「登录失败」记录', allLogs.some(l => l.action === 'login_failed' && l.adminUsername === 'root'));

    // 以普通管理员身份（重新登录）查看日志——应仅含自己
    const nl2 = await req('POST', '/api/admin/login', { username: 'normal', password: 'normal123' });
    const normalToken2 = (nl2.json || {}).token;
    const mine = await req('GET', '/api/admin/operation-logs', null, normalToken2);
    const mineLogs = (mine.json && mine.json.logs) || [];
    const mineNames = new Set(mineLogs.map(l => l.adminUsername));
    ok('普通管理员仅能看到自己的操作日志（无 root）', mine.status === 200 && mineNames.has('normal') && !mineNames.has('root'), [...mineNames]);
    ok('普通管理员日志含自己的充值动作', mineLogs.some(l => l.action === 'recharge' && l.adminUsername === 'normal'));

    // 流水带操作人
    const tx = await req('GET', '/api/admin/user-transactions?userId=' + uId, null, superToken);
    const txs = (tx.json && tx.json.transactions) || [];
    ok('单用户流水返回操作人字段（normal 充值）', txs.some(t => t.type === 'recharge' && t.operator === 'normal'), txs.slice(0, 3));

    // 注册用户编辑（超管）
    const ed = await req('POST', '/api/admin/update-user', { userId: uId, name: '日志丙改', phone: '13900000999' }, superToken);
    ok('超管编辑注册用户资料', ed.status === 200, ed.json);
    const edLog = await req('GET', '/api/admin/operation-logs?action=edit_user', null, superToken);
    ok('编辑用户写入操作日志', (edLog.json && edLog.json.logs || []).some(l => l.action === 'edit_user'), edLog.json);
    // 非超管不可编辑用户
    const edN = await req('POST', '/api/admin/update-user', { userId: uId, name: 'x' }, normalToken2);
    ok('非超管编辑用户被拒(403)', edN.status === 403, edN.json);

    // 非超管访问全局流水被拒
    const gN = await req('GET', '/api/admin/global-transactions', null, normalToken2);
    ok('非超管访问全局流水被拒(403)', gN.status === 403, gN.json);

    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  } finally {
    child.kill();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  }
  process.exit(fail ? 1 : 0);
}
run();
