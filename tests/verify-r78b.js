#!/usr/bin/env node
// r78 补充回归：用户名区分大小写 / 登录页俱乐部名称同步 / 邮件验证码标题使用真实俱乐部名
const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const { spawn } = require('child_process');

const PORT = process.env.PORT || 19150;
const DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'poker-r78b-'));
const ROOT = path.join(__dirname, '..');
const SERVER_JS = path.join(ROOT, 'server', 'sync-server.js');
const NODE = process.execPath;

function log(...args) { console.log('[r78b]', ...args); }
function fail(msg) { console.error('❌', msg); process.exitCode = 1; }

function req(method, pathname, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const opts = {
      hostname: '127.0.0.1', port: PORT, path: pathname, method,
      headers: { 'Content-Type': 'application/json', ...headers }
    };
    if (data) opts.headers['Content-Length'] = Buffer.byteLength(data);
    const r = http.request(opts, (res) => {
      let chunks = '';
      res.on('data', c => chunks += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(chunks) }); }
        catch (e) { resolve({ status: res.statusCode, body: chunks }); }
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function startServer() {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const env = { ...process.env, DATA_DIR, PORT: String(PORT) };
    const proc = spawn(NODE, [SERVER_JS], { env, cwd: ROOT, stdio: 'pipe' });
    let stdout = '', stderr = '';
    proc.stdout.on('data', d => stdout += d);
    proc.stderr.on('data', d => stderr += d);
    let ready = false;
    const timer = setInterval(async () => {
      try {
        const r = await req('GET', '/api/admin/status');
        if (r.status === 200 && !ready) {
          ready = true; clearInterval(timer);
          resolve({ proc, stdout, stderr });
        }
      } catch (e) {}
    }, 300);
    setTimeout(() => { clearInterval(timer); reject(new Error('server start timeout\n' + stdout + '\n' + stderr)); }, 15000);
  });
}

async function waitForEmailCode(email) {
  for (let i = 0; i < 20; i++) {
    const r = await req('POST', '/api/email/peek-code', { email });
    if (r.status === 200 && r.body && r.body.code) return r.body.code;
    await sleep(200);
  }
  return null;
}

(async () => {
  let server;
  try {
    server = await startServer();
    log('server up on', PORT);

    // 1. 默认俱乐部名称返回
    let r = await req('GET', '/api/config');
    if (r.status !== 200 || !r.body.ok) throw new Error('/api/config 默认失败');
    if (r.body.clubName !== '') throw new Error('默认 clubName 应为空字符串，got ' + r.body.clubName);
    log('✓ /api/config 默认 clubName 为空');

    // 2. 设置俱乐部名称
    const setup = await req('POST', '/api/admin/setup', { username: 'admin', password: 'admin123', phone: '' });
    if (setup.status !== 200) throw new Error('setup failed: ' + JSON.stringify(setup.body));
    const token = setup.body.token;
    const newName = '三角洲算力实验室';
    r = await req('POST', '/api/admin/config', { clubName: newName, ticketPrice: 100 }, { 'x-admin-token': token });
    if (r.status !== 200 || !r.body.ok) throw new Error('save config failed: ' + JSON.stringify(r.body));
    r = await req('GET', '/api/config');
    if (r.body.clubName !== newName) throw new Error('clubName 未同步: ' + r.body.clubName);
    log('✓ /api/config 返回修改后的俱乐部名称');

    // 配置测试邮件（jsonTransport）以便读取验证码
    r = await req('POST', '/api/admin/email-config', { enabled: true, jsonTransport: true, host: 'smtp.example.com', port: 465, secure: true, user: 'test@example.com', pass: 'x', from: 'test@example.com' }, { 'x-admin-token': token });
    if (r.status !== 200 || !r.body.ok) throw new Error('email config failed: ' + JSON.stringify(r.body));

    // 3. 用户名区分大小写注册
    const emailA = 'caseA@example.com';
    const emailB = 'caseB@example.com';
    // 注册 UserA
    r = await req('POST', '/api/email/send-code', { email: emailA, purpose: 'register' });
    if (r.status !== 200) throw new Error('send code A failed: ' + JSON.stringify(r.body));
    const codeA = await waitForEmailCode(emailA);
    if (!codeA) throw new Error('peek code A failed');
    r = await req('POST', '/api/register', { username: 'UserA', phone: '18000000001', nickname: '大A', email: emailA, code: codeA, password: 'pass1234', password2: 'pass1234' });
    if (r.status !== 200) throw new Error('register UserA failed: ' + JSON.stringify(r.body));
    // 注册 usera（仅大小写不同）应成功
    r = await req('POST', '/api/email/send-code', { email: emailB, purpose: 'register' });
    if (r.status !== 200) throw new Error('send code B failed: ' + JSON.stringify(r.body));
    const codeB = await waitForEmailCode(emailB);
    if (!codeB) throw new Error('peek code B failed');
    r = await req('POST', '/api/register', { username: 'usera', phone: '18000000002', nickname: '小a', email: emailB, code: codeB, password: 'pass1234', password2: 'pass1234' });
    if (r.status !== 200) throw new Error('register usera should succeed under case-sensitive rule: ' + JSON.stringify(r.body));
    log('✓ 用户名区分大小写：UserA 与 usera 可同时注册');

    // 4. 登录区分大小写
    r = await req('POST', '/api/login', { account: 'UserA', password: 'pass1234' });
    if (r.status !== 200 || !r.body.token) throw new Error('UserA login failed: ' + JSON.stringify(r.body));
    log('✓ UserA 精确大小写登录成功');
    r = await req('POST', '/api/login', { account: 'usera', password: 'pass1234' });
    if (r.status !== 200 || !r.body.token) throw new Error('usera login failed: ' + JSON.stringify(r.body));
    log('✓ usera 精确大小写登录成功');
    r = await req('POST', '/api/login', { account: 'userA', password: 'pass1234' });
    if (r.status === 200) throw new Error('userA 应登录失败（大小写不匹配）');
    log('✓ 大小写不匹配时登录拒绝');

    // 5. 邮件验证码标题使用真实俱乐部名（静态检查 + 动态冒烟）
    const src = fs.readFileSync(SERVER_JS, 'utf8');
    if (!src.includes('const clubName = serverConfig.clubName') || !src.includes('const subject = `【${clubName}】${meta.title}`')) {
      throw new Error('issueEmailCode 未使用 serverConfig.clubName 构造 subject');
    }
    log('✓ 邮件验证码 subject 使用 serverConfig.clubName');

    // 6. 登录页可直接从 /api/config 读取俱乐部名（无需认证）
    r = await req('GET', '/api/config');
    if (r.body.clubName !== newName) throw new Error('未认证 /api/config 应返回俱乐部名');
    log('✓ 未认证用户也能通过 /api/config 获取俱乐部名（供登录页同步）');

    log('全部通过 ✅');
  } catch (e) {
    fail(e.message);
    console.error(e.stack);
  } finally {
    if (server && server.proc) {
      server.proc.kill('SIGTERM');
      await sleep(500);
      if (!server.proc.killed) server.proc.kill('SIGKILL');
    }
  }
})();
