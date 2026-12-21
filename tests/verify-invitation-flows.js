// 覆盖：邀请函发放/重复拦截/报名作废/退赛返还/不扣票卡；冠军赛双扣费/退赛双返还/缺卡或缺票拒绝
// 无需服务器：加载 blinds.js + store.js（与 verify-entertainment-structures.js 同款沙箱）
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.resolve(__dirname, '..');

let pass = 0, fail = 0;
const fails = [];
function ok(cond, msg, extra) {
  if (cond) { pass++; }
  else { fail++; fails.push(msg + (extra ? ' → ' + JSON.stringify(extra) : '')); console.log('✗ ' + msg + (extra ? ' → ' + JSON.stringify(extra) : '')); }
}

const sandbox = {
  console,
  setTimeout, clearTimeout, Date, JSON, Math,
  parseInt, parseFloat, isNaN, Number, String, Boolean, Array, Object, RegExp, Error, Promise,
  localStorage: {
    _d: {},
    getItem(k) { return this._d[k] !== undefined ? this._d[k] : null; },
    setItem(k, v) { this._d[k] = String(v); },
    removeItem(k) { delete this._d[k]; },
  },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
for (const f of ['js/blinds.js', 'js/store.js']) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), sandbox, { filename: f });
}
vm.runInContext('this.Store = Store;', sandbox);
const Store = sandbox.Store;

// 冠军赛：门票 + 冠军卡 -------
const champ = Store.createTournament({ name: '冠军赛回归', type: 'champion', entryTickets: 2, payoutPlaces: 3 });
const cMember = Store.addMember({ name: '冠军选手', tickets: 5, championCards: 2 });
let r = Store.signupPlayer(champ.id, { memberId: cMember.id });
ok(!r.error && r.player && r.player.paymentMethod === 'champion_card', '冠军赛报名成功', r.error);
let cm = Store.getMember(cMember.id);
ok(cm.tickets === 3 && cm.championCards === 1, '冠军赛扣除 2 门票 + 1 冠军卡', { tickets: cm.tickets, cards: cm.championCards });
const cTx = Store.getMemberTransactions(cMember.id);
ok(cTx.filter(x => x.type === 'champion_card_use').length === 1 && cTx.filter(x => x.type === 'ticket_use').length === 1, '冠军赛生成 champion_card_use + ticket_use 两条流水');

// 缺票 / 缺卡拒绝
const noCard = Store.addMember({ name: '无卡', tickets: 5, championCards: 0 });
r = Store.signupPlayer(champ.id, { memberId: noCard.id });
ok(!!r.error && /冠军卡不足/.test(r.error), '冠军赛缺冠军卡拒绝', r.error);
const noTk = Store.addMember({ name: '无票', tickets: 0, championCards: 3 });
r = Store.signupPlayer(champ.id, { memberId: noTk.id });
ok(!!r.error && /门票不足/.test(r.error), '冠军赛缺门票拒绝', r.error);

// 冠军赛退赛 → 双返还
const cpid = Store.getTournament(champ.id).players.find(p => p.memberId === cMember.id).id;
r = Store.withdrawPlayer(champ.id, cpid);
cm = Store.getMember(cMember.id);
ok(!r.error && cm.tickets === 5 && cm.championCards === 2, '冠军赛退赛返还 2 门票 + 1 冠军卡', { tickets: cm.tickets, cards: cm.championCards });

// 邀请赛：邀请函 -------
const inv = Store.createTournament({ name: '邀请赛回归', type: 'invitational', entryTickets: 1, payoutPlaces: 3 });
const iMember = Store.addMember({ name: '受邀选手', tickets: 0, championCards: 0 });

// 未发邀请函拒绝
r = Store.signupPlayer(inv.id, { memberId: iMember.id });
ok(!!r.error && /邀请赛/.test(r.error), '无邀请函拒绝报名', r.error);

// 发放邀请函
r = Store.issueInvitation(iMember.id, inv.id, { note: '特邀嘉宾' });
ok(!r.error && r.invitation && /^ZK/.test(r.invitation.code), '管理员发放邀请函', r.invitation && r.invitation.code);
const invCode = r.invitation.code;

// 同场重复发放拦截
r = Store.issueInvitation(iMember.id, inv.id, {});
ok(!!r.error && /重复发放/.test(r.error), '同场重复发放被拦截', r.error);

// 邀请赛按赛事设置扣门票：entryTickets=1 时，有邀请函但门票不足 → 拒绝
let r0 = Store.signupPlayer(inv.id, { memberId: iMember.id });
ok(!!r0.error && /门票不足/.test(r0.error) && /邀请函已就绪/.test(r0.error), '邀请赛有邀请函但门票不足拒绝', r0.error);

// 持有 1 张门票的受邀选手报名：邀请函作废 + 扣门票（paymentMethod=invitation_ticket）
const iMember2 = Store.addMember({ name: '受邀有票', tickets: 1, championCards: 0 });
r = Store.issueInvitation(iMember2.id, inv.id, { note: '特邀嘉宾' });
ok(!r.error && r.invitation, '向有票选手发放邀请函', r.error);
const invCode2 = r.invitation.code;
r = Store.signupPlayer(inv.id, { memberId: iMember2.id });
ok(!r.error && r.player && r.player.inviteCode === invCode2 && r.player.paymentMethod === 'invitation_ticket', '邀请赛报名成功（邀请函+门票）', r.error);
ok(r.player.entryTicketsPaid === 1, '报名记录实扣门票数 entryTicketsPaid=1', r.player && r.player.entryTicketsPaid);
let im = Store.getMember(iMember2.id);
ok(im.tickets === 0 && im.championCards === 0, '邀请赛报名扣 1 张门票（不扣冠军卡）', { tickets: im.tickets, cards: im.championCards });
ok(Store.getInvitations(iMember2.id).find(x => x.code === invCode2).used === true, '报名后邀请函作废(used=true)');
ok(Store.getMemberTransactions(iMember2.id).some(x => x.type === 'ticket_use' && /邀请赛/.test(x.desc || '')), '邀请赛扣门票有流水(ticket_use)');

// 已报名后再次报名 → 重复报名拒绝（邀请函已被占用，且成员已在赛中）
r = Store.signupPlayer(inv.id, { memberId: iMember2.id });
ok(!!r.error && /已报名/.test(r.error), '重复报名被拒绝（含邀请函已消耗场景）', r.error);

// 退赛 → 邀请函返还 + 门票按 entryTicketsPaid 返还
const ipid = Store.getTournament(inv.id).players.find(p => p.memberId === iMember2.id).id;
r = Store.withdrawPlayer(inv.id, ipid);
ok(!r.error, '邀请赛退赛成功', r.error);
ok(Store.getInvitations(iMember2.id).find(x => x.code === invCode2).used === false, '退赛后邀请函返还为未使用');
im = Store.getMember(iMember2.id);
ok(im.tickets === 1, '退赛按 entryTicketsPaid 返还 1 张门票', { tickets: im.tickets });

// 邀请赛 entryTickets=0（不扣门票）：只作废邀请函，门票分文不动
const inv0 = Store.createTournament({ name: '邀请赛免票', type: 'invitational', entryTickets: 0, payoutPlaces: 3 });
r = Store.issueInvitation(iMember2.id, inv0.id, { note: '免票场' });
ok(!r.error && r.invitation, '免票场发放邀请函', r.error);
const code0 = r.invitation.code;
r = Store.signupPlayer(inv0.id, { memberId: iMember2.id });
ok(!r.error && r.player && r.player.paymentMethod === 'invitation' && r.player.entryTicketsPaid === 0, '免票邀请赛报名成功（仅邀请函）', r.error);
im = Store.getMember(iMember2.id);
ok(im.tickets === 1, '免票邀请赛报名未扣门票', { tickets: im.tickets });
const ipid0 = Store.getTournament(inv0.id).players.find(p => p.memberId === iMember2.id).id;
r = Store.withdrawPlayer(inv0.id, ipid0);
ok(!r.error && Store.getInvitations(iMember2.id).find(x => x.code === code0).used === false && Store.getMember(iMember2.id).tickets === 1, '免票邀请赛退赛只返还邀请函、门票不变', r.error);

// 撤回未使用邀请函
const i2 = Store.addMember({ name: '受邀乙' });
r = Store.issueInvitation(i2.id, inv.id, {});
ok(!r.error && r.invitation, '向乙发放邀请函', r.error);
r = Store.revokeInvitation(i2.id, r.invitation.id);
ok(!r.error && Store.getInvitations(i2.id).length === 0, '撤回邀请函成功', r.error);

// 邀请函发放写入流水类型 invitation_issue
ok(Store.getMemberTransactions(iMember2.id).some(x => x.type === 'invitation_issue'), '发放邀请函有流水(invitation_issue)');
ok(Store.getMemberTransactions(iMember2.id).some(x => x.type === 'invitation_use'), '邀请函报名有流水(invitation_use)');
ok(Store.getMemberTransactions(iMember2.id).some(x => x.type === 'invitation_refund'), '退赛返还邀请函有流水(invitation_refund)');

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
if (fail) {
  console.log('失败项:');
  fails.forEach(f => console.log('  - ' + f));
  process.exit(1);
} else {
  console.log('邀请赛/冠军赛核心链路 ✅');
}
