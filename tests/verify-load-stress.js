/**
 * 压力测试：模拟百人 / 千人 / 万人同时使用选手端常用只读接口。
 *
 * 口径：
 *  - 临时 DATA_DIR + 独立端口，不污染生产数据；
 *  - 混合请求 /api/config（赛事页配置）与 /api/tournaments（赛事列表），保持长连接；
 *  - 统计成功数 / 失败数 / p50 / p95 / 最大耗时 / QPS，并检查服务端 stderr 无异常栈；
 *  - 额外做 100 路并发注册，验证短时写入突发不失败。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const PORT = parseInt(process.env.PORT || '19180', 10);
const BASE = `http://127.0.0.1:${PORT}`;
const LEVELS = [100, 1000, 10000];
const MAX_SOCKETS = 200;

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}
function percentile(arr, p) {
  if (!arr.length) return 0;
  const a = arr.slice().sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.ceil(a.length * p) - 1)];
}
function request(agent, method, urlPath, body, token) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const started = process.hrtime.bigint();
    const req = http.request(`${BASE}${urlPath}`, {
      method,
      agent,
      headers: {
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        ...(token ? { 'x-admin-token': token } : {}),
      },
    }, (res) => {
      let buf = '';
      res.on('data', c => { buf += c; });
      res.on('end', () => {
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        let json = null;
        try { json = JSON.parse(buf); } catch (e) { json = null; }
        resolve({ status: res.statusCode, json, ms });
      });
    });
    req.on('error', () => resolve({ status: 0, json: null, ms: Number(process.hrtime.bigint() - started) / 1e6 }));
    if (data) req.write(data);
    req.end();
  });
}
async function waitServer(agent) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await request(agent, 'GET', '/api/config');
      if (r.status === 200) return true;
    } catch (e) { /* retry */ }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return false;
}
async function burst(agent, total, paths) {
  const latencies = [];
  let success = 0, failed = 0;
  let cursor = 0;
  const started = Date.now();
  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= total) return;
      const r = await request(agent, 'GET', paths[i % paths.length]);
      if (r.status === 200) success++; else failed++;
      latencies.push(r.ms);
    }
  }
  const workers = Math.min(MAX_SOCKETS, total);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  const seconds = (Date.now() - started) / 1000;
  return {
    total, success, failed,
    p50: Math.round(percentile(latencies, 0.5)),
    p95: Math.round(percentile(latencies, 0.95)),
    max: Math.round(Math.max.apply(null, latencies.concat([0]))),
    qps: Math.round(total / seconds),
  };
}

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-load-'));
  const child = spawn('node', ['server/sync-server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      PORT: String(PORT),
      POKER_API_KEY_DISABLED: '1',
      POKER_CONFIG_AUTH_DISABLED: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', c => { stderr += String(c); });
  console.log(`端口 ${PORT} · 临时数据目录 ${path.basename(dataDir)}`);

  try {
    const agent = new http.Agent({ keepAlive: true, maxSockets: MAX_SOCKETS });
    const ready = await waitServer(agent);
    ok('服务器在独立测试数据目录启动', ready);
    if (!ready) throw new Error('服务器未就绪');

    for (const n of LEVELS) {
      console.log(`\n=== ${n} 并发用户（混合 /api/config + /api/tournaments） ===`);
      const r = await burst(agent, n, ['/api/config', '/api/tournaments']);
      console.log(`  成功 ${r.success} / 失败 ${r.failed} · p50 ${r.p50}ms · p95 ${r.p95}ms · max ${r.max}ms · ${r.qps} req/s`);
      ok(`${n} 并发无失败`, r.failed === 0, r);
      ok(`${n} 并发 p95 < 2s`, r.p95 < 2000, r);
    }

    console.log('\n=== 100 路并发注册（写入突发） ===');
    const regs = await Promise.all(Array.from({ length: 100 }, (_, i) =>
      request(agent, 'POST', '/api/register', {
        nickname: `压测用户${i}`, phone: '139' + String(10000000 + i), password: 'abc123',
        email: `load${i}@test.local`,
      })
    ));
    const regOk = regs.filter(r => r.status === 200).length;
    ok('100 路并发注册全部成功', regOk === 100, { ok: regOk, fail: 100 - regOk });

    const abnormal = stderr.split(/\r?\n/).filter(l => /Error|Unhandled|TypeError|ReferenceError|EADDR|ECONN/i.test(l));
    ok('服务端 stderr 无异常栈', abnormal.length === 0, abnormal.slice(0, 5));
  } catch (e) {
    fail++;
    console.error('压测异常:', e && e.message);
  } finally {
    try { child.kill(); } catch (e) {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  }

  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  process.exitCode = fail === 0 ? 0 : 1;
})();
