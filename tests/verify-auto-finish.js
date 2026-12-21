/**
 * 自动完赛守卫：场上剩 1 名选手 → 6 秒后自动结束比赛；复活可取消。
 * 用 vm 加载 store.js（纯前端数据层），通过缩短 delay 验证定时逻辑。
 *
 * 运行: node tests/verify-auto-finish.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + ' → ' + JSON.stringify(detail)); }
}

function makeSandbox() {
  const storage = new Map();
  const ls = {
    getItem: k => storage.has(k) ? storage.get(k) : null,
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: k => storage.delete(k),
  };
  const sb = {
    localStorage: ls,
    window: { addEventListener: () => {} },
    document: { body: { getAttribute: () => 't' }, addEventListener: () => {}, createElement: () => ({}) },
    BroadcastChannel: class { constructor() { this.onmessage = null; } postMessage() {} close() {} },
    WebSocket: class { constructor(u) { this.url = u; this.readyState = 0; } send() {} close() {} },
    console, setTimeout, clearTimeout, Math, Date, JSON, Object, Array, String, Number,
    parseInt, parseFloat, isNaN, Promise, Error, RegExp, Symbol, Map, Set,
  };
  sb.globalThis = sb;
  vm.createContext(sb);
  const load = f => vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), sb, { filename: f });
  load('js/blinds.js');
  load('js/store.js');
  try { load('js/sync.js'); } catch (e) { /* sync 初始化需要 DOM，忽略 */ }
  vm.runInContext('this.Store = Store;', sb);
  return sb;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const sb = makeSandbox();
  const S = sb.Store;

  // ① 正常自动完赛：3 人比赛，连续淘汰两人 → 剩 1 人 → 定时结束后 finished
  const t1 = S.createTournament({ name: '自动完赛A', type: 'daily' });
  const pA = S.addPlayer(t1.id, { name: 'A' });
  const pB = S.addPlayer(t1.id, { name: 'B' });
  const pC = S.addPlayer(t1.id, { name: 'C' });
  const all1 = JSON.parse(sb.localStorage.getItem('poker_tournament_data'));
  const tt1 = all1.find(x => x.id === t1.id);
  tt1.status = 'running';
  tt1.currentLevel = 0;
  sb.localStorage.setItem('poker_tournament_data', JSON.stringify(all1));
  // 先淘汰两人，随后改用短延时复测并避免等待 6s
  S.eliminatePlayer(t1.id, pC.id);
  S.eliminatePlayer(t1.id, pB.id);
  S.cancelAutoFinish(t1.id); // 清掉 6s 定时器，用短延时复测
  S.scheduleAutoFinish(t1.id, 120);
  let cur = S.getTournament(t1.id);
  ok('剩 1 人后写入 autoFinishAt（倒计时提示字段）', !!cur && !!cur.autoFinishAt, cur && { autoFinishAt: cur.autoFinishAt });
  await sleep(350);
  cur = S.getTournament(t1.id);
  ok('倒计时结束后比赛自动 finished', cur && cur.status === 'finished', cur && { status: cur.status });
  ok('冠军（幸存者 A）仍在场且未标记淘汰', cur && (cur.players || []).find(p => p.id === pA.id).status !== 'eliminated', '');

  // ② 复活取消自动结束：B 场景淘汰剩 1 人后立即复活，不应结束
  const t2 = S.createTournament({ name: '自动完赛B', type: 'daily' });
  const qA = S.addPlayer(t2.id, { name: 'Q1' });
  const qB = S.addPlayer(t2.id, { name: 'Q2' });
  const qC = S.addPlayer(t2.id, { name: 'Q3' });
  const all2 = JSON.parse(sb.localStorage.getItem('poker_tournament_data'));
  const tt2 = all2.find(x => x.id === t2.id);
  tt2.status = 'running';
  tt2.currentLevel = 0;
  sb.localStorage.setItem('poker_tournament_data', JSON.stringify(all2));
  S.eliminatePlayer(t2.id, qC.id);
  S.eliminatePlayer(t2.id, qB.id);
  S.cancelAutoFinish(t2.id);
  S.scheduleAutoFinish(t2.id, 150);
  await sleep(60);
  S.revivePlayer(t2.id, qB.id);
  cur = S.getTournament(t2.id);
  ok('复活后 autoFinishAt 被清除', !cur.autoFinishAt, cur && { autoFinishAt: cur.autoFinishAt });
  await sleep(300);
  cur = S.getTournament(t2.id);
  ok('复活后比赛不自动结束（保持 running）', cur && cur.status === 'running', cur && { status: cur.status });

  // ③ 非 running（待开始）时淘汰到 1 人不应自动结束（无倒计时）
  const t3 = S.createTournament({ name: '自动完赛C', type: 'daily' });
  const rA = S.addPlayer(t3.id, { name: 'R1' });
  const rB = S.addPlayer(t3.id, { name: 'R2' });
  const rC = S.addPlayer(t3.id, { name: 'R3' });
  S.eliminatePlayer(t3.id, rC.id);
  S.eliminatePlayer(t3.id, rB.id);
  cur = S.getTournament(t3.id);
  ok('非 running 状态不写 autoFinishAt', !cur.autoFinishAt, cur && { status: cur.status });

  // ④ 导出/行为静态守卫：eliminate 内含调度调用、revive 内含取消调用
  const storeSrc = fs.readFileSync(path.join(ROOT, 'js', 'store.js'), 'utf8');
  ok('eliminatePlayer 内含剩 1 人自动调度', /aliveAfter === 1/.test(storeSrc) && /scheduleAutoFinish\(tournamentId\)/.test(storeSrc));
  ok('revivePlayer 内含取消自动结束', /cancelAutoFinish\(tournamentId\)/.test(storeSrc));
  ok('自动结束默认 6 秒', /const delay = \(delayMs !== undefined/.test(storeSrc) && /: 6000;/.test(storeSrc));

  console.log(`\n结果: ${passed} 通过, ${failed} 失败\n`);
  process.exit(failed > 0 ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
