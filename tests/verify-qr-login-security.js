/**
 * 扫码登录安全回归测试
 *
 * 背景：
 *  1. /api/qr-login/confirm 曾用 broadcast 把 loginId 推给所有 WebSocket 连接（含大屏等无鉴权连接），
 *     旁人据此可抢先调用 check 兑换扫码者的 token，完全劫持账号。
 *  2. loginId 本身印在二维码上属公开信息，旁人拍照即可获得，因此不能单凭 loginId 兑换 token。
 *
 * 修复：移除广播；start 额外下发只给发起方的 checkSecret，check 必须校验。
 * 本测试固化上述行为，防止回归。
 *
 * 用法: PORT=<port> node tests/verify-qr-login-security.js
 */
const http = require('http');
const WebSocket = require('ws');

const PORT = process.env.PORT || 19096;
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  \u2713 ' + name); }
  else { fail++; console.log('  \u2717 ' + name + (detail ? '\n      ' + detail : '')); }
}

function req(method, path, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request(
      { host: '127.0.0.1', port: PORT, path, method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}) },
      res => {
        let buf = '';
        res.on('data', c => (buf += c));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(buf); } catch (e) { /* 非 JSON */ }
          resolve({ status: res.statusCode, body: json, raw: buf });
        });
      }
    );
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  console.log('=== 扫码登录安全（防账号劫持） ===');

  // 准备：注册一个选手账号作为"扫码者"（受害者视角）
  const phone = '139' + String(Date.now()).slice(-8);
  const reg = await req('POST', '/api/register', { phone, nickname: 'QR安全测试', password: 'test123456' , email: 'rverifyqrlogi1@test.local'});
  ok(reg.status === 200 && reg.body && reg.body.token, '准备：选手账号注册成功');
  const victimToken = reg.body && reg.body.token;
  if (!victimToken) { console.log('无法继续'); process.exit(1); }

  // 1) start 必须下发 checkSecret，且二维码内容里不得包含它
  const start = await req('POST', '/api/qr-login/start', {});
  ok(start.status === 200 && !!start.body.loginId, 'start 返回 loginId');
  ok(!!start.body.checkSecret && start.body.checkSecret.length >= 32, 'start 下发 checkSecret（仅发起方可见）');
  ok(typeof start.body.qrText === 'string' && !start.body.qrText.includes(start.body.checkSecret),
    '二维码内容不含 checkSecret（二维码可公开展示）');
  const { loginId, checkSecret } = start.body;

  // 2) 监听 WebSocket：confirm 后不得广播任何含 loginId 的消息
  const ws = new WebSocket(WS_URL); // 无 token：模拟大屏/旁观者这类只读连接
  const leaked = [];
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
    setTimeout(() => reject(new Error('WS 连接超时')), 5000);
  });
  ws.on('message', raw => {
    const text = String(raw);
    if (text.includes(loginId)) leaked.push(text.slice(0, 200));
  });

  // 手机端确认登录
  const confirm = await req('POST', '/api/qr-login/confirm', { token: victimToken, loginId });
  ok(confirm.status === 200 && confirm.body.ok, 'confirm 成功（手机端确认登录）');

  await sleep(800); // 给广播留出到达时间
  ok(leaked.length === 0, '未向无鉴权 WebSocket 连接泄露 loginId（不再广播 qr_login_success）',
    leaked.length ? '泄露内容: ' + leaked.join(' | ') : '');

  // 3) 攻击者仅凭 loginId（等同于拍到二维码）不得兑换 token
  const attacker = await req('POST', '/api/qr-login/check', { loginId });
  ok(attacker.status === 403, '仅凭 loginId 兑换 token 被拒绝（403）', '实际状态: ' + attacker.status);
  ok(!(attacker.body && attacker.body.token), '被拒绝的请求不返回任何 token');

  // 4) 错误的 checkSecret 同样被拒绝
  const wrong = await req('POST', '/api/qr-login/check', { loginId, checkSecret: 'f'.repeat(48) });
  ok(wrong.status === 403, '错误 checkSecret 兑换被拒绝（403）', '实际状态: ' + wrong.status);

  // 5) 合法发起方（持 checkSecret）仍能正常兑换 —— 被攻击者试探过也不能失效
  const legit = await req('POST', '/api/qr-login/check', { loginId, checkSecret });
  ok(legit.status === 200 && legit.body.status === 'success', '合法发起方兑换成功（试探未破坏会话）',
    '实际: ' + legit.status + ' ' + JSON.stringify(legit.body && legit.body.status));
  ok(!!(legit.body && legit.body.token), '合法兑换返回 token');

  // 6) 一次性使用：同一 loginId 不可重复兑换
  const replay = await req('POST', '/api/qr-login/check', { loginId, checkSecret });
  ok(!(replay.body && replay.body.token), '同一 loginId 不可重复兑换（一次性使用）');

  ws.close();
  console.log('');
  console.log(`结果: ${pass} 通过, ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => {
  console.error('测试异常:', e.message);
  process.exit(1);
});
