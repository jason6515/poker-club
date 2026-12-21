/**
 * 功能测试 - 验证核心业务逻辑
 * 运行: node tests/functional-test.js
 * 使用 vm 共享全局作用域加载前端脚本（浏览器环境模拟）
 */

const vm = require('vm');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

// 浏览器环境模拟 =====
const storage = new Map();
const mockLocalStorage = {
  getItem: (k) => storage.has(k) ? storage.get(k) : null,
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
};

const listeners = [];
const mockWindow = {
  addEventListener: (type, cb) => listeners.push({ type, cb }),
};
const mockDocument = {
  body: { getAttribute: () => 'test' },
  addEventListener: () => {},
  createElement: () => ({ textContent: '', innerHTML: '' }),
};
class MockBroadcastChannel {
  constructor() { this.handlers = []; }
  onmessage = null;
  postMessage(msg) { /* 不同实例间才互通，这里模拟同实例不接收 */ }
  close() {}
}
class MockWebSocket {
  constructor(url) { this.url = url; this.readyState = 0; }
  static OPEN = 1;
  send() {}
  close() {}
}

const sandbox = {
  localStorage: mockLocalStorage,
  window: mockWindow,
  document: mockDocument,
  BroadcastChannel: MockBroadcastChannel,
  WebSocket: MockWebSocket,
  console,
  setTimeout,
  clearTimeout,
  Math,
  Date,
  JSON,
  Object,
  Array,
  String,
  Number,
  parseInt,
  parseFloat,
  isNaN,
  Promise,
  Error,
  RegExp,
  Symbol,
  Map,
  Set,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

function loadFile(file) {
  const code = fs.readFileSync(path.join(ROOT, file), 'utf8');
  vm.runInContext(code, sandbox, { filename: file });
}

// 加载脚本 =====
loadFile('js/blinds.js');
loadFile('js/store.js');
loadFile('js/sync.js');

// 将 const 声明的全局绑定暴露到 sandbox 属性上（vm 中 const 不挂载为属性）
vm.runInContext(`
  this.Store = Store;
  this.SyncManager = SyncManager;
  this.BLIND_STRUCTURES = BLIND_STRUCTURES;
  this.PAYOUT_STRUCTURES = PAYOUT_STRUCTURES;
  this.calculatePayouts = calculatePayouts;
  this.getPayoutStructure = getPayoutStructure;
`, sandbox);

// 测试工具 =====
let passed = 0;
let failed = 0;
function assert(cond, name) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.error(`  ✗ ${name}`); }
}

console.log('=== 1. 奖池计算 ===');
// 小型赛（10人，买100）
{
  const payouts = sandbox.calculatePayouts(1000, 10);
  const total = payouts.reduce((s, p) => s + p.amount, 0);
  const pctSum = payouts.reduce((s, p) => s + p.percentage, 0);
  assert(payouts.length === 4, '10人场应分配4档奖金');
  assert(total === 1000, `10人场总额精确等于奖池 (${total})`);
  assert(Math.abs(pctSum - 1) < 0.0001, `比例合计恒为100% (${(pctSum * 100).toFixed(2)}%)`);
  assert(payouts[0].amount >= payouts[1].amount, '第一名奖金 >= 第二名');
}

// 大型赛（50人）— 修复前会因比例超100%产生负数
{
  const payouts = sandbox.calculatePayouts(50000, 50);
  const total = payouts.reduce((s, p) => s + p.amount, 0);
  const negative = payouts.filter(p => p.amount < 0);
  assert(payouts.length === 18, '50人场应分配18档奖金');
  assert(total === 50000, `50人场总额精确等于奖池 (${total})`);
  assert(negative.length === 0, '没有任何负数奖金（关键修复）');
  assert(payouts[17].amount > 0, '最后一档奖金为正');
}

// 超大型赛（120人）
{
  const payouts = sandbox.calculatePayouts(120000, 120);
  const total = payouts.reduce((s, p) => s + p.amount, 0);
  assert(payouts.length === 20, '120人场应分配20档奖金');
  assert(total === 120000, `120人场总额精确等于奖池 (${total})`);
}

console.log('=== 2. 比赛创建与选手管理（自动分桌） ===');
const t = sandbox.Store.createTournament({
  name: '测试赛',
  blindStructureKey: 't10k',
  buyIn: 100,
  entryFee: 10,
  breakInterval: 4,
  breakDuration: 600,
  rebuyEnabled: true,
  rebuyMaxLevels: 6,
  addonEnabled: true,
  addonStack: 10000,
});
assert(!!t.id, '创建比赛成功');
assert(t.breakInterval === 4 && t.breakDuration === 600, '休息配置正确');
assert(t.status === 'pending', '初始状态为待开始');
assert(t.tableSize === 9, '默认每桌9人');
assert(t.entryTickets === 1 && t.rebuyTickets === 1 && t.addonTickets === 1, '票制字段默认 1 张');
assert(t.buyIn === 100, '入场费按门票数×门票价自动折算（1×100）');

const p1 = sandbox.Store.addPlayer(t.id, { name: '张三' });
const p2 = sandbox.Store.addPlayer(t.id, { name: '李四' });
assert(p1.tableNo === 1 && p1.seatNo >= 1, '第1人自动分配到 1 桌');
assert(p2.tableNo === 1 && p2.seatNo >= 1, '第2人自动分配到 1 桌');
sandbox.Store.addPlayers(t.id, ['王五', '赵六']);
assert(sandbox.Store.getTournament(t.id).players.length === 4, '批量添加4人');

console.log('=== 3. 多桌管理 ===');
const tMulti = sandbox.Store.createTournament({ name: '多桌赛', buyIn: 100, tableSize: 9 });
for (let i = 1; i <= 10; i++) {
  sandbox.Store.addPlayer(tMulti.id, { name: '选手' + i });
}
{
  const layout = sandbox.Store.getTableLayout(tMulti.id);
  assert(layout.length === 2, '10人分2桌');
  assert(layout[0].players.length === 9, '1号桌9人坐满');
  assert(layout[1].players.length === 1, '2号桌1人');
  assert(layout[1].players[0].seatNo === 1, '第10人坐2桌1号');
  assert(layout[1].players[0].name === '选手10', '第10人坐2桌');

  // 座位冲突检测
  const mv = sandbox.Store.movePlayer(tMulti.id, layout[1].players[0].id, 1, 1);
  assert(!!mv.error && mv.error.includes('占用'), '换桌座位冲突被拒绝');

  // 合法换桌（换到 2 桌的空座 2号，1桌9座已满）
  const mv2 = sandbox.Store.movePlayer(tMulti.id, layout[1].players[0].id, 2, 2);
  assert(!mv2.error && mv2.tableNo === 2 && mv2.seatNo === 2, '合法换桌成功');

  // 重新并桌
  sandbox.Store.rebalanceTables(tMulti.id);
  const layout2 = sandbox.Store.getTableLayout(tMulti.id);
  assert(layout2.length === 2 && layout2[0].players.length === 9, '并桌后1桌仍9人');
  assert(layout2[1].players.length === 1, '并桌后2桌1人');
}

console.log('=== 4. 开始比赛与自动升级 ===');
sandbox.Store.startTournament(t.id);
let t1 = sandbox.Store.getTournament(t.id);
assert(t1.status === 'running', '比赛进行中');
assert(t1.players.every(p => p.status === 'playing'), '选手状态全部转为 playing');

// 强制倒计时归零 → 手动调用 autoAdvance（第4级结束后应进入休息）
t1 = sandbox.Store.updateTournament(t.id, { currentLevel: 3, levelEndTime: new Date(Date.now() - 1000).toISOString() });
const afterAdvance = sandbox.Store.autoAdvance(t.id);
assert(afterAdvance.isOnBreak === true, '第4级结束后自动进入休息');
assert(afterAdvance.currentLevel === 3, '休息时级别不变');

// 休息结束 → 进入第5级
const t2 = sandbox.Store.updateTournament(t.id, { levelEndTime: new Date(Date.now() - 1000).toISOString() });
const afterBreak = sandbox.Store.autoAdvance(t.id);
assert(afterBreak.isOnBreak === false && afterBreak.currentLevel === 4, '休息结束进入第5级');

// 末级之后不应再安排休息（防止末级被重复计时）——用 8 级结构 + breakInterval=4（休息在 4、8 级后）
{
  const levels8 = Array.from({ length: 8 }, (_, i) => ({ sb: 50 * (i + 1), bb: 100 * (i + 1), ante: 100 * (i + 1), name: 'Level ' + (i + 1) }));
  const tBreak = sandbox.Store.createTournament({ name: '末级休息测试', customBlindStructure: levels8, breakInterval: 4, breakDuration: 300 });
  // 中间级（第4级，非末级）结束后仍应进入休息
  sandbox.Store.startTournament(tBreak.id);
  sandbox.Store.updateTournament(tBreak.id, { currentLevel: 3, levelEndTime: new Date(Date.now() - 1000).toISOString() });
  const mid = sandbox.Store.autoAdvance(tBreak.id);
  assert(mid.isOnBreak === true && mid.currentLevel === 3, '末级休息用例：第4级后正常进入休息');
  // 末级（第8级）结束后不应再安排休息，且级别不重复计时
  sandbox.Store.updateTournament(tBreak.id, { currentLevel: 7, isOnBreak: false, levelEndTime: new Date(Date.now() - 1000).toISOString() });
  const last = sandbox.Store.autoAdvance(tBreak.id);
  assert(last.isOnBreak === false, '末级结束后不进入休息（关键修复）');
  assert(last.currentLevel === 7, '末级结束后级别保持不变（不被重复计时）');
}

console.log('=== 5. 淘汰 / 复活 / Rebuy（手动选手不扣费） ===');
sandbox.Store.eliminatePlayer(t.id, p1.id);
let t3 = sandbox.Store.getTournament(t.id);
assert(t3.players.find(p => p.id === p1.id).status === 'eliminated', '选手被淘汰');
assert(t3.players.find(p => p.id === p1.id).finishPosition === 4, '淘汰名次 = 剩余人数(4)');

sandbox.Store.playerRebuy(t.id, p1.id);
t3 = sandbox.Store.getTournament(t.id);
assert(t3.players.find(p => p.id === p1.id).status === 'playing', 'Rebuy 后复活');
assert(t3.players.find(p => p.id === p1.id).rebuyCount === 1, 'Rebuy 次数 +1');
assert(!t3.eliminationOrder.includes(p1.id), '淘汰记录已清除');

const stats = sandbox.Store.getTournamentStats(t.id);
assert(stats.totalPrizePool === 500, `奖池=买入100*4 + rebuy100 = 500 (实际 ${stats.totalPrizePool})`);
assert(stats.inRebuyPeriod === true, 'Rebuy 阶段指示正确');
assert(stats.tableCount === 1, '桌数统计正确');

console.log('=== 6. 会员体系（余额/门票/自助兑换） ===');
const m1 = sandbox.Store.addMember({ name: '会员A', phone: '13800000001', balance: 500, tickets: 1 });
assert(!!m1.id, '创建会员成功');
assert(m1.balance === 500 && m1.tickets === 1, '初始余额/门票正确');

sandbox.Store.rechargeMember(m1.id, 200, '微信转账');
assert(sandbox.Store.getMember(m1.id).balance === 700, '充值后余额 700');
assert(sandbox.Store.getMember(m1.id).totalRecharge === 200, '累计充值 200（初始0 + 本次200）');

sandbox.Store.issueTicket(m1.id, 2, '月卡赠送');
assert(sandbox.Store.getMember(m1.id).tickets === 3, '发门票后共3张');

// 票制：余额按 ticketPrice 兑换门票（默认 ¥100/张）
const mEx = sandbox.Store.addMember({ name: '兑换会员', balance: 300 });
const ex1 = sandbox.Store.exchangeTickets(mEx.id, 2);
assert(!ex1.error && ex1.tickets === 2 && ex1.balance === 100, '余额兑换门票成功（300-2×100=100，门票+2）');
assert(sandbox.Store.getSettings().ticketPrice === 100, '默认门票价格 100');
const ex2 = sandbox.Store.exchangeTickets(mEx.id, 5);
assert(!!ex2.error && ex2.error.includes('余额不足'), '余额不足兑换被拒绝');

const m2 = sandbox.Store.addMember({ name: '会员B', balance: 30 });
const m3 = sandbox.Store.addMember({ name: '会员C', tickets: 2 });
const mMulti = sandbox.Store.addMember({ name: '多票会员', tickets: 3 });

console.log('=== 7. 报名系统（票制：扣门票自动入座） ===');
const tSignup = sandbox.Store.createTournament({
  name: '报名测试赛', entryTickets: 1, entryFee: 0, tableSize: 9,
  rebuyEnabled: true, rebuyMaxLevels: 6, rebuyTickets: 1, addonEnabled: true, addonTickets: 1,
});
// 门票报名（m1: 3张 → 报名扣1）
const r1 = sandbox.Store.signupPlayer(tSignup.id, { memberId: m1.id });
assert(!r1.error, '门票报名成功');
assert(r1.player.tableNo === 1 && r1.player.seatNo >= 1, '报名后自动分配到 1 桌');
assert(sandbox.Store.getMember(m1.id).tickets === 2, '报名扣 1 张门票（3-1=2）');
assert(r1.player.paymentMethod === 'ticket', '报名支付方式为 ticket');

// 重复报名被拒绝
const r2 = sandbox.Store.signupPlayer(tSignup.id, { memberId: m1.id });
assert(!!r2.error && r2.error.includes('已报名'), '重复报名被拒绝');

// 门票不足被拒绝
const r3 = sandbox.Store.signupPlayer(tSignup.id, { memberId: m2.id });
assert(!!r3.error && r3.error.includes('门票不足'), '无门票报名被拒绝');

// 多门票比赛：报名需 2 张
const tMultiT = sandbox.Store.createTournament({ name: '双门票赛', entryTickets: 2 });
const r3b = sandbox.Store.signupPlayer(tMultiT.id, { memberId: mMulti.id });
assert(!r3b.error, '多门票赛报名成功');
assert(sandbox.Store.getMember(mMulti.id).tickets === 1, '报名扣 2 张门票（3-2=1）');
assert(tMultiT.buyIn === 200, '双门票赛入场费自动折算为 200');

// 门票报名（m3: 2张 → 扣1）
const r4 = sandbox.Store.signupPlayer(tSignup.id, { memberId: m3.id });
assert(!r4.error, '门票报名成功（第二位选手）');
assert(sandbox.Store.getMember(m3.id).tickets === 1, '门票扣1张');

// 比赛结束后拒绝报名
sandbox.Store.finishTournament(tMultiT.id);
const r6 = sandbox.Store.signupPlayer(tMultiT.id, { memberId: m3.id });
assert(!!r6.error && r6.error.includes('已结束'), '比赛结束后拒绝报名');

console.log('=== 8. 退赛退款 / Rebuy 扣费（票制） ===');
// 退赛返门票（m1: 2张 → 退1 = 3）
const wr = sandbox.Store.withdrawPlayer(tSignup.id, r1.player.id);
assert(!wr.error && wr.refunded === true, '退赛成功并退款');
assert(sandbox.Store.getMember(m1.id).tickets === 3, '退赛返还 1 张门票（2+1=3）');
assert(sandbox.Store.getTournament(tSignup.id).players.length === 1, '退赛后选手移除');

// 退赛返门票（m3: 1张 → 退1 = 2）
const wr2 = sandbox.Store.withdrawPlayer(tSignup.id, r4.player.id);
assert(!wr2.error, '门票选手退赛成功');
assert(sandbox.Store.getMember(m3.id).tickets === 2, '退赛返还门票（1+1=2）');

// 进行中未淘汰选手不能直接退赛
const r7 = sandbox.Store.signupPlayer(tSignup.id, { memberId: m1.id }); // 3-1=2
sandbox.Store.startTournament(tSignup.id);
const wr3 = sandbox.Store.withdrawPlayer(tSignup.id, r7.player.id);
assert(!!wr3.error && wr3.error.includes('已开始'), '进行中未淘汰选手不能直接退赛');

// Rebuy 扣门票（会员 m1: 2张 → 扣1 = 1）
sandbox.Store.eliminatePlayer(tSignup.id, r7.player.id);
const rebuyRes = sandbox.Store.playerRebuy(tSignup.id, r7.player.id);
assert(!!rebuyRes && !rebuyRes.error, '会员 Rebuy 成功');
assert(sandbox.Store.getMember(m1.id).tickets === 1, 'Rebuy 扣 1 张门票（2-1=1）');

// Rebuy 门票不足
sandbox.Store.eliminatePlayer(tSignup.id, r7.player.id);
sandbox.Store.updateMember(m1.id, { tickets: 0 });
const rebuyFail = sandbox.Store.playerRebuy(tSignup.id, r7.player.id);
assert(!!rebuyFail.error && rebuyFail.error.includes('门票不足'), 'Rebuy 门票不足被拒绝');

// 被淘汰选手不能退赛退款（核心漏洞修复）
const wrElim = sandbox.Store.withdrawPlayer(tSignup.id, r7.player.id);
assert(!!wrElim.error && wrElim.error.includes('淘汰'), '被淘汰选手不能退赛退款');

// 距开赛不足30分钟禁止退赛（新规则）
const tNear = sandbox.Store.createTournament({
  name: '临近开赛',
  startTime: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
});
const mNear = sandbox.Store.addMember({ name: '窗口会员', tickets: 3 });
const rNear = sandbox.Store.signupPlayer(tNear.id, { memberId: mNear.id });
assert(!rNear.error, '临近开赛仍可报名');
const wrNear = sandbox.Store.withdrawPlayer(tNear.id, rNear.player.id);
assert(!!wrNear.error && wrNear.error.includes('30 分钟'), '距开赛不足30分钟禁止退赛');
assert(sandbox.Store.getMember(mNear.id).tickets === 2, '被拒绝退赛不返门票（3-1=2）');

// 距开赛超过30分钟可以退赛
const tFar = sandbox.Store.createTournament({
  name: '远期开赛',
  startTime: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
});
const mFar = sandbox.Store.addMember({ name: '远期会员', tickets: 3 });
const rFar = sandbox.Store.signupPlayer(tFar.id, { memberId: mFar.id });
const wrFar = sandbox.Store.withdrawPlayer(tFar.id, rFar.player.id);
assert(!wrFar.error && wrFar.refunded === true, '距开赛超过30分钟可以退赛退款');
assert(sandbox.Store.getMember(mFar.id).tickets === 3, '退赛返还门票（2+1=3）');

console.log('=== 9. 编辑未开始比赛 / Addon 专业规则 ===');
{
  // 创建可编辑比赛
  const tE = sandbox.Store.createTournament({
    name: '编辑测试赛', buyIn: 100,
    startTime: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
  });
  sandbox.Store.addPlayer(tE.id, { name: '选手X' });

  // 修改名称/门票数/人数上限（票制：改门票数 → 金额自动折算）
  let r = sandbox.Store.editTournament(tE.id, { name: '编辑后名称', entryTickets: 2, maxPlayers: 9 });
  assert(!r.error, '未开始的比赛可编辑');
  assert(r.name === '编辑后名称' && r.entryTickets === 2, '名称与门票数已更新');
  assert(r.buyIn === 200, '入场费按门票数自动折算（2×100=200）');
  assert(r.maxPlayers === 9, '人数上限已更新');
  assert(r.clubName === tE.clubName, 'clubName 保留原值');
  assert(r.players.length === 1 && r.players[0].stack === r.startingStack, '未改结构时选手筹码不变');

  // 人数上限不能小于已报名人数
  sandbox.Store.addPlayer(tE.id, { name: '选手Y' });
  const r3 = sandbox.Store.editTournament(tE.id, { maxPlayers: 1 });
  assert(!!r3.error && r3.error.includes('不能小于已报名人数'), '人数上限小于已报名人数被拒绝');

  // 已开始禁止编辑
  sandbox.Store.startTournament(tE.id);
  const r4 = sandbox.Store.editTournament(tE.id, { name: '不允许' });
  assert(!!r4.error && r4.error.includes('未开始'), '已开始的比赛禁止编辑');

  // 切换盲注结构 → 起始筹码同步更新已报名选手
  const tE2 = sandbox.Store.createTournament({ name: '筹码同步赛', buyIn: 100, blindStructureKey: 't10k' });
  const q1 = sandbox.Store.addPlayer(tE2.id, { name: '筹码选手' });
  assert(q1.stack === 10000, '初始起始筹码 10000');
  const r5 = sandbox.Store.editTournament(tE2.id, { blindStructureKey: 't20k' });
  assert(!r5.error && r5.startingStack === 20000, '切换盲注结构成功且起始筹码更新');
  const q1b = sandbox.Store.getTournament(tE2.id).players.find(p => p.id === q1.id);
  assert(q1b.stack === 20000, '已报名选手筹码同步更新');

  // Addon 专业规则
  assert(typeof sandbox.Store.canAddon === 'function', 'canAddon 已导出');
  const tA = sandbox.Store.createTournament({ name: 'Addon赛', buyIn: 100, blindStructureKey: 't10k', addonEnabled: true, addonAmount: 100, addonStack: 10000 });
  const a1 = sandbox.Store.addPlayer(tA.id, { name: 'Addon选手' });
  const a1r = sandbox.Store.playerAddon(tA.id, a1.id);
  assert(!!a1r.error && a1r.error.includes('进行中'), '未开始时不能 Addon');
  sandbox.Store.startTournament(tA.id);
  const a2 = sandbox.Store.playerAddon(tA.id, a1.id);
  assert(!a2.error && a2.stack === 20000 && a2.addonCount === 1, '比赛中 Addon 成功（筹码+1起始）');
  const a3 = sandbox.Store.playerAddon(tA.id, a1.id);
  assert(!!a3.error && a3.error.includes('次数上限'), 'Addon 次数上限（默认每人 1 次）');

  // Addon 截止级别
  const tA2 = sandbox.Store.createTournament({ name: 'Addon截止', buyIn: 100, addonEnabled: true, addonMaxLevels: 2 });
  const a4 = sandbox.Store.addPlayer(tA2.id, { name: '截止选手' });
  sandbox.Store.startTournament(tA2.id);
  sandbox.Store.updateTournament(tA2.id, { currentLevel: 2 });
  const a5 = sandbox.Store.playerAddon(tA2.id, a4.id);
  assert(!!a5.error && a5.error.includes('截止级别'), '超过 Addon 截止级别被拒绝');

  // 淘汰选手不能 Addon（应走 Rebuy）
  const tA3 = sandbox.Store.createTournament({ name: 'Addon淘汰', buyIn: 100, addonEnabled: true });
  const a6 = sandbox.Store.addPlayer(tA3.id, { name: '淘汰选手' });
  sandbox.Store.startTournament(tA3.id);
  sandbox.Store.eliminatePlayer(tA3.id, a6.id);
  const a7 = sandbox.Store.playerAddon(tA3.id, a6.id);
  assert(!!a7.error && a7.error.includes('Rebuy'), '淘汰选手不能 Addon（应使用 Rebuy）');

  // Rebuy 座位重排：原座位被他人占用时自动换到空位
  const tRS = sandbox.Store.createTournament({ name: 'Rebuy座位', buyIn: 100, tableSize: 9, rebuyEnabled: true, rebuyAmount: 100, rebuyMaxLevels: 6 });
  const rs1 = sandbox.Store.addPlayer(tRS.id, { name: 'RS-1' });
  const rs2 = sandbox.Store.addPlayer(tRS.id, { name: 'RS-2' });
  const rs3 = sandbox.Store.addPlayer(tRS.id, { name: 'RS-3' });
  sandbox.Store.startTournament(tRS.id);
  sandbox.Store.eliminatePlayer(tRS.id, rs1.id);
  // RS-3 换到 1桌1号（占用 RS-1 原座）
  sandbox.Store.movePlayer(tRS.id, rs3.id, 1, 1);
  const rsRebuy = sandbox.Store.playerRebuy(tRS.id, rs1.id);
  assert(!rsRebuy.error, 'Rebuy 成功');
  const rs1b = sandbox.Store.getTournament(tRS.id).players.find(p => p.id === rs1.id);
  // findFreeSeat 随机选空位：1桌1号(RS-3)/2号(RS-2)被占 → 换到 1 桌空位
  assert(rs1b.tableNo === 1 && rs1b.seatNo >= 1, 'Rebuy 后自动换到 1 桌空位');

  // 淘汰选手座位视为空位：Rebuy 找空位时跳过已淘汰者占用的座位记录
  const tRS2 = sandbox.Store.createTournament({ name: 'Rebuy空座', buyIn: 100, tableSize: 9, rebuyEnabled: true, rebuyAmount: 100, rebuyMaxLevels: 6 });
  const r2a = sandbox.Store.addPlayer(tRS2.id, { name: 'RA-1' });
  const r2b = sandbox.Store.addPlayer(tRS2.id, { name: 'RA-2' });
  const r2c = sandbox.Store.addPlayer(tRS2.id, { name: 'RA-3' });
  sandbox.Store.startTournament(tRS2.id);
  sandbox.Store.eliminatePlayer(tRS2.id, r2b.id); // RA-2 淘汰（座位 1桌2号 保留在数据里）
  sandbox.Store.eliminatePlayer(tRS2.id, r2a.id); // RA-1 淘汰（座位 1桌1号 保留）
  sandbox.Store.movePlayer(tRS2.id, r2c.id, 1, 1); // RA-3 占 1桌1号
  const r2Rebuy = sandbox.Store.playerRebuy(tRS2.id, r2a.id);
  assert(!r2Rebuy.error, 'Rebuy 成功');
  const r2a2 = sandbox.Store.getTournament(tRS2.id).players.find(p => p.id === r2a.id);
  // 淘汰选手座位视为空位：Rebuy 在空位中随机入座
  assert(r2a2.tableNo === 1 && r2a2.seatNo >= 1, '淘汰选手座位视为空位（Rebuy 坐到 1 桌空位）');
}

console.log('=== 10. 结果导出 ===');
{
  // 准备完整结果：结束比赛并导出
  sandbox.Store.updateMember(m1.id, { tickets: 5 });
  sandbox.Store.playerRebuy(tSignup.id, r7.player.id);
  sandbox.Store.finishTournament(tSignup.id);
  const exp = sandbox.Store.buildExportData(tSignup.id);
  assert(!!exp, '生成导出数据');
  assert(exp.tournament.tableSize === 9, '导出含桌数配置');
  assert(exp.standings.length === 1, '导出排名含选手');
  assert(exp.standings[0].position === 1, '唯一选手为第1名');
  assert(exp.stats.totalPlayers === 1, '导出统计正确');
  assert(exp.standings[0].prize === exp.stats.totalPrizePool, '第1名奖金=总奖池');

  // 多桌赛导出
  const exp2 = sandbox.Store.buildExportData(tMulti.id);
  assert(exp2.standings.length === 10, '多桌赛导出10人');
  assert(exp2.standings[0].tableNo >= 1 && exp2.standings[0].seatNo >= 1, '导出含桌号/座位');
}

console.log('=== 11. 旧数据迁移 ===');
{
  // 模拟旧版本数据（只有 seat，无 tableNo/seatNo/paymentMode）
  storage.clear();
  mockLocalStorage.setItem('poker_tournament_data', JSON.stringify([{
    id: 'old1', name: '旧比赛', status: 'pending', tableSize: 9,
    players: [
      { id: 'pp1', name: '老王', seat: 10, stack: 10000, status: 'registered', registeredAt: new Date().toISOString() },
      { id: 'pp2', name: '老李', seat: 1, stack: 10000, status: 'registered', registeredAt: new Date().toISOString() },
    ],
  }]));
  const migrated = sandbox.Store.getTournament('old1');
  assert(migrated.players[0].tableNo === 2 && migrated.players[0].seatNo === 1, 'seat=10 迁移为 2桌1号');
  assert(migrated.players[1].tableNo === 1 && migrated.players[1].seatNo === 1, 'seat=1 迁移为 1桌1号');
  assert(migrated.paymentMode === 'both', '旧比赛补齐 paymentMode');
  assert(migrated.entryTickets === 1 && migrated.rebuyTickets === 1 && migrated.addonTickets === 1, '旧比赛补齐票制字段');
  assert(migrated.players[0].paymentMethod === 'manual', '旧选手补齐 paymentMethod');
  storage.clear();
}

console.log('=== 12. 跨设备数据同步 ===');
// 重建比赛（storage 已清空，重新创建）
const tSync = sandbox.Store.createTournament({ name: '同步测试赛' });
const sm = sandbox.Store.addMember({ name: '同步会员', tickets: 2 });
sandbox.Store.signupPlayer(tSync.id, { memberId: sm.id });

// 模拟另一台设备：同时取出比赛与会员数据，清空本地存储后应用远程数据
const remote = sandbox.Store.getTournament(tSync.id);
const remoteMembers = sandbox.Store.getMembers();
assert(!!remote, '获取到远程数据源');
storage.clear();
sandbox.Store.applyRemoteData(remote);
sandbox.Store.applyRemoteMembers(remoteMembers);
let restored = sandbox.Store.getTournament(tSync.id);
assert(!!restored && restored.name === '同步测试赛', '远程数据写入本地存储');
assert(restored.players.length === 1, '远程选手数据完整');
assert(restored.players[0].tableNo === 1, '远程桌号数据完整');

// 状态快照（含会员）
const snapshot = sandbox.Store.getStateSnapshot();
assert(Array.isArray(snapshot.members) && snapshot.members.length === 1, '快照包含会员数据');
storage.clear();
sandbox.Store.applyStateSnapshot(snapshot.tournaments, snapshot.activeId, snapshot.members);
restored = sandbox.Store.getTournament(tSync.id);
assert(!!restored, '状态快照整体恢复');
assert(sandbox.Store.getActiveTournamentId() === snapshot.activeId, '活跃比赛恢复');
assert(sandbox.Store.getMembers().length === 1, '快照会员恢复');
assert(sandbox.Store.getMembers()[0].tickets === 1, '会员门票同步正确（2-1=1）');

console.log('=== 13. 删除比赛与活跃切换 ===');
sandbox.Store.deleteTournament(tSync.id);
assert(!sandbox.Store.getTournament(tSync.id), '比赛已删除');
assert(sandbox.Store.getActiveTournament() === null, '活跃比赛置空');

console.log('=== 14. 历史赛事记录保留（总赛事视图数据支撑） ===');
// 结束的比赛不清理，仍保留在列表中（供管理端/大屏按日期分组展示）
const tH1 = sandbox.Store.createTournament({
  name: '历史赛A',
  startTime: new Date('2026-08-10T14:00:00').toISOString(),
});
sandbox.Store.finishTournament(tH1.id);
const tH2 = sandbox.Store.createTournament({
  name: '历史赛B',
  startTime: new Date('2026-08-10T20:00:00').toISOString(),
});
sandbox.Store.finishTournament(tH2.id);
const tH3 = sandbox.Store.createTournament({
  name: '今日赛',
  startTime: new Date('2026-08-14T10:00:00').toISOString(),
});
sandbox.Store.finishTournament(tH3.id);
const allAfter = sandbox.Store.getAllTournaments();
assert(allAfter.some(t => t.id === tH1.id) && allAfter.some(t => t.id === tH2.id) && allAfter.some(t => t.id === tH3.id),
  '已结束的比赛记录全部保留（不自动清理）');

// 比赛结束不会破坏原有比赛对象（保留 startTime 供日期分组）
const fH1 = sandbox.Store.getTournament(tH1.id);
assert(fH1.status === 'finished' && fH1.startTime, '结束后保留 startTime 用于按日期分组');

// 同一日期多场比赛可归入同一组（日期键一致）
const d1 = fH1.startTime.slice(0, 10);
const d2 = sandbox.Store.getTournament(tH2.id).startTime.slice(0, 10);
assert(d1 === d2 && d1 === '2026-08-10', '同日比赛日期键一致（2026-08-10）');
const d3 = sandbox.Store.getTournament(tH3.id).startTime.slice(0, 10);
assert(d3 === '2026-08-14', '不同日比赛日期键不同');

// 清理测试数据，避免影响后续
sandbox.Store.deleteTournament(tH1.id);
sandbox.Store.deleteTournament(tH2.id);
sandbox.Store.deleteTournament(tH3.id);

console.log('');
console.log(`测试结果: ${passed} 通过, ${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
