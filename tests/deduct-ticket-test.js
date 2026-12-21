// 临时集成测试：验证「管理员手动扣减门票」双重日志（用户流水 + 操作日志）
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 19123;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-deduct-'));
const BASE = `http://127.0.0.1:${PORT}`;

function req(method, p, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(BASE + p, {
      method, headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'x-admin-token': token } : {}),
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    }, res => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(buf || '{}') }); }
        catch (e) { reject(new Error('bad json: ' + buf)); }
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  const srv = spawn(process.execPath, ['server/sync-server.js'], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR },
    cwd: path.join(__dirname, '..'),
    stdio: 'ignore',
  });
  await new Promise(r => setTimeout(r, 2500));

  try {
    // 1) 初始化超级管理员
    const setup = await req('POST', '/api/admin/setup', { username: 'testadmin', password: 'secret123' });
    if (!setup.json.token) throw new Error('setup failed: ' + JSON.stringify(setup.json));
    const token = setup.json.token;
    console.log('1) 管理员初始化: OK');

    // 2) 注册一个线上用户（用选手注册接口）
    const reg = await req('POST', '/api/register', { phone: '13800000001', nickname: '测试选手', password: 'pw123456' , email: 'rdeductticket1@test.local'});
    if (!reg.json.user) throw new Error('register failed: ' + JSON.stringify(reg.json));
    const uid = reg.json.user.id;
    console.log('2) 注册用户: OK', uid);

    // 3) 发放 5 张门票给用户
    const issue = await req('POST', '/api/admin/issue-ticket', { userId: uid, count: 5, note: '测试发放' }, token);
    if (!issue.json.ok) throw new Error('issue failed: ' + JSON.stringify(issue.json));
    console.log('3) 发放门票 +5: OK, 余票', issue.json.user.tickets);

    // 4) 扣减 3 张
    const deduct = await req('POST', '/api/admin/deduct-ticket', { userId: uid, count: 3, note: '违规扣除' }, token);
    if (!deduct.json.ok) throw new Error('deduct failed: ' + JSON.stringify(deduct.json));
    console.log('4) 扣减门票 -3: OK, deducted=', deduct.json.deducted, '余票', deduct.json.user.tickets);

    // 5) 超额扣减（票面 2 张，请求 10 张 -> 扣至 0）
    const over = await req('POST', '/api/admin/deduct-ticket', { userId: uid, count: 10, note: '超额测试' }, token);
    if (!over.json.ok) throw new Error('over deduct failed: ' + JSON.stringify(over.json));
    console.log('5) 超额扣减: deducted=', over.json.deducted, '余票', over.json.user.tickets);

    // 6) 校验用户流水含 ticket_deduct
    const tx = await req('GET', `/api/admin/user-transactions?userId=${uid}`, null, token);
    const hasDeduct = (tx.json.transactions || []).some(t => t.type === 'ticket_deduct' && t.ticketCount < 0);
    console.log('6) 用户流水含 ticket_deduct:', hasDeduct);

    // 7) 校验操作日志含 deduct_ticket
    const logs = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'operation_logs.json'), 'utf8'));
    const hasLog = logs.some(l => l.action === 'deduct_ticket' && l.targetUser && l.targetUser.id === uid);
    console.log('7) 后台操作日志含 deduct_ticket:', hasLog, '(共', logs.length, '条)');

    const pass = issue.json.user.tickets === 5 && deduct.json.user.tickets === 2 && over.json.user.tickets === 0 && hasDeduct && hasLog;
    console.log(pass ? '\n=== PASS ===' : '\n=== FAIL ===');
    process.exit(pass ? 0 : 1);
  } catch (e) {
    console.error('TEST ERROR:', e.message);
    process.exit(2);
  } finally {
    srv.kill();
  }
})();
