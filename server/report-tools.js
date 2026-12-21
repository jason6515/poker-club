/**
 * 报表 / 备份工具
 * - 流水报表：超级管理员可按定时任务自动导出（每日/每周/每月/每季度/每年/自定义天数），
 *   生成「.csv（明细）+ .html（美化表格汇总）」双格式，写入管理员指定目录。
 * - 一键备份 / 恢复：服务器迁移用完整备份（含全部业务数据），支持定时自动备份。
 * 纯 Node 实现（fs/path），无第三方依赖。
 */

const fs = require('fs');
const path = require('path');

// 流水类型中文（与前端 txTypeMap 文案基准保持一致，覆盖全部类型——缺失会导致全局流水/报表回退显示英文 key）
const TX_TYPE_LABELS = {
  recharge: '充值',
  ticket_exchange: '余额兑换门票',
  ticket_use: '使用门票',
  ticket_refund: '返还门票',
  ticket_award: '奖励门票',
  ticket_issue: '发门票',
  ticket_deduct: '扣门票',
  monthly_ticket_award: '奖励月票',
  monthly_ticket_issue: '发月票',
  monthly_ticket_use: '使用月票',
  monthly_ticket_refund: '返还月票',
  monthly_ticket_deduct: '扣月票',
  signup: '报名',
  refund: '退赛退款',
  rebuy: 'Rebuy',
  addon: 'Addon',
  balance_refund: '余额退款',
  admin_grant: '管理员发放',
  admin_deduct: '管理员扣除',
  // 第三十三/三十六轮：冠军卡 / 积分 / 邀请函（口语化短标签，勿显示英文 key）
  points_award: '奖励积分',
  champion_card_award: '冠军卡',
  champion_card_use: '使用冠军卡',
  champion_card_deduct: '扣冠军卡',
  invitation_issue: '邀请函',
  invitation_use: '使用邀请函',
  invitation_refund: '返还邀请函',
  // 分层资产：统一台账 / 后台调账 / 消费核销 / 周票
  manual_adjust: '人工调账',
  consume: '消费核销',
  week_ticket_issue: '发周票',
  week_ticket_deduct: '扣周票',
  // 第三十七轮：超级管理员对选手扣减余额（可指定门店）
  balance_deduct: '扣余额',
};

function txTypeLabel(t) { return TX_TYPE_LABELS[t] || t || '-'; }

function pad2(n) { return String(n).padStart(2, '0'); }
function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso || '');
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function fmtDay(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? String(iso) : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// 汇总线上用户流水（扁平化 + 时间倒序）
function gatherUserTxRows(users, opts) {  const o = opts || {};
  const fromTs = o.from ? (String(o.from).indexOf('T') >= 0 ? new Date(o.from).getTime() : new Date(o.from + 'T00:00:00').getTime()) : null;
  const toTs = o.to ? (String(o.to).indexOf('T') >= 0 ? new Date(o.to).getTime() : new Date(o.to + 'T23:59:59').getTime()) : null;
  const rows = [];
  for (const u of users) {
    if (o.userId && u.id !== o.userId) continue;
    for (const tx of (u.transactions || [])) {
      const ts = new Date(tx.createdAt).getTime();
      if (fromTs && ts < fromTs) continue;
      if (toTs && ts > toTs) continue;
      rows.push({
        ts: tx.createdAt, time: fmtTime(tx.createdAt),
        memberNo: u.memberNo || 0, nickname: u.nickname, phone: u.phone || '',
        type: tx.type, typeLabel: txTypeLabel(tx.type),
        amount: tx.amount || 0, ticketCount: tx.ticketCount || 0,
        points: tx.points || 0,
        desc: tx.desc || '', tournamentId: tx.tournamentId || '',
        storeId: tx.storeId || '', // 该笔流水归属门店（多门店财务隔离）
        operator: tx.operator || '系统',
        // 该笔流水发生后的账户资产快照（历史老数据可能缺省，前端显示 —）
        balanceAfter: (tx.balanceAfter === undefined ? null : tx.balanceAfter),
        assetsAfter: tx.assetsAfter || null,
      });
    }
  }
  rows.sort((a, b) => new Date(b.ts) - new Date(a.ts));
  return rows;
}

// 本地会员流水（浏览器同步镜像 localFlow: {members:[], transactions:[]}）→ 与线上同构的原始行
function gatherLocalRows(localFlow, opts) {
  const o = opts || {};
  const list = (localFlow && Array.isArray(localFlow.transactions)) ? localFlow.transactions : [];
  const memberById = {};
  (localFlow && Array.isArray(localFlow.members) ? localFlow.members : []).forEach(m => { memberById[m.id] = m; });
  const fromTs = o.from ? (String(o.from).indexOf('T') >= 0 ? new Date(o.from).getTime() : new Date(o.from + 'T00:00:00').getTime()) : null;
  const toTs = o.to ? (String(o.to).indexOf('T') >= 0 ? new Date(o.to).getTime() : new Date(o.to + 'T23:59:59').getTime()) : null;
  const rows = [];
  for (const tx of list) {
    const ts = tx.createdAt || tx.ts;
    const t = new Date(ts).getTime();
    if (isNaN(t)) continue;
    if (fromTs && t < fromTs) continue;
    if (toTs && t > toTs) continue;
    const m = tx.memberId ? memberById[tx.memberId] : null;
    rows.push({
      ts, time: fmtTime(ts),
      memberNo: 0, nickname: (m && m.name) || String(tx.memberId || '本地会员'),
      phone: (m && m.phone) || '',
      type: tx.type || '', typeLabel: txTypeLabel(tx.type),
      amount: tx.amount || 0, ticketCount: tx.ticketCount || 0,
      points: tx.points || 0,
      desc: tx.desc || '', tournamentId: tx.tournamentId || '',
      storeId: tx.storeId || (m && m.storeId) || '', // 本地会员流水按会员门店归属（多门店隔离）
      operator: tx.operator || '系统',
      balanceAfter: (tx.balanceAfter === undefined ? null : tx.balanceAfter),
      assetsAfter: tx.assetsAfter || null,
    });
  }
  return rows;
}

// 全量流水（线上 + 本地镜像），时间倒序；raw=true 返回原始行（导出/报表），false 返回统一展示行（全局流水页）
function gatherTxRows(users, localFlow, opts) {
  const o = opts || {};
  const server = gatherUserTxRows(users, o).map(r => Object.assign({}, r, { source: 'server' }));
  let rows = server;
  if (!o.userId) rows = rows.concat(gatherLocalRows(localFlow, o).map(r => Object.assign({}, r, { source: 'local' })));
  // 多门店隔离：店长仅看本店流水；超管传 storeId 看指定门店，不传则看全部
  if (o.storeId) rows = rows.filter(r => r.storeId === o.storeId);
  rows.sort((a, b) => new Date(b.ts) - new Date(a.ts));
  if (o.unified) {
    return rows.map(r => ({
      ts: r.ts, time: r.time || fmtTime(r.ts), account: r.nickname || r.account || '',
      memberNo: r.memberNo || 0, phone: r.phone || '',
      type: r.type || '', typeLabel: r.typeLabel || txTypeLabel(r.type),
      amount: r.amount || 0, ticketCount: r.ticketCount || 0, points: r.points || 0,
      desc: r.desc || '', tournamentId: r.tournamentId || '', source: r.source || 'server',
      operator: r.operator || '系统',
      balanceAfter: (r.balanceAfter === undefined ? null : r.balanceAfter),
      assetsAfter: r.assetsAfter || null,
    }));
  }
  return rows;
}

// 说明：ticketCount 在流水里是"带符号变动量"（正=流入/获得，负=流出/消耗）；
// amount 正=会员账户入账（充值/退款），负=扣款（余额兑换门票等）。
const TICKET_TYPES = new Set([
  'ticket_use', 'ticket_refund', 'ticket_award', 'ticket_issue', 'ticket_deduct',
  'ticket_exchange', 'rebuy', 'addon', 'signup', // signup 仅免票(0) 或无数量；余者按票计
]);
function financialSummary(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const s = {
    count: list.length,
    // 余额（钱）：按金额变动
    balanceIn: 0, balanceOut: 0, balanceNet: 0, recharge: 0,
    // 门票：带符号计数
    ticketIn: 0, ticketOut: 0, ticketNet: 0,
    // 月票
    monthlyIn: 0, monthlyOut: 0, monthlyNet: 0,
    // 冠军卡
    championIn: 0, championOut: 0, championNet: 0,
    // 积分 / 邀请函
    points: 0, invitationIssue: 0, invitationUse: 0, invitationRefund: 0,
    groups: [],
  };
  const gmap = new Map();
  const grp = (label) => {
    if (!gmap.has(label)) {
      const g = { label, count: 0, tickets: 0, monthly: 0, champion: 0, points: 0, amount: 0 };
      gmap.set(label, g); s.groups.push(g);
    }
    return gmap.get(label);
  };
  for (const r of list) {
    const t = String(r.type || '');
    const ck = r.ticketCount || 0;
    const am = r.amount || 0;
    const pt = r.points || 0;
    const g = grp(r.typeLabel || txTypeLabel(t));
    g.count++;
    if (am !== 0) g.amount += am;
    if (ck !== 0 && !t.startsWith('monthly') && !t.startsWith('champion') && !t.startsWith('invitation') && t !== 'points_award') g.tickets += ck;
    if (t.startsWith('monthly')) g.monthly += ck;
    if (t.startsWith('champion')) g.champion += ck;
    if (t === 'points_award') { g.points += pt; s.points += pt; }

    // —— 汇总科目 ——
    if (am !== 0) { if (am > 0) s.balanceIn += am; else s.balanceOut += -am; }
    if (t === 'recharge') s.recharge += am;
    if (ck !== 0) {
      if (t.startsWith('monthly')) {
        if (ck > 0) s.monthlyIn += ck; else s.monthlyOut += -ck;
        s.monthlyNet += ck;
      } else if (t.startsWith('champion')) {
        if (ck > 0) s.championIn += ck; else s.championOut += -ck;
        s.championNet += ck;
      } else if (!t.startsWith('invitation') && t !== 'points_award') {
        if (ck > 0) s.ticketIn += ck; else s.ticketOut += -ck;
        s.ticketNet += ck;
      }
    }
    if (t === 'invitation_issue') s.invitationIssue++;
    else if (t === 'invitation_use') s.invitationUse++;
    else if (t === 'invitation_refund') s.invitationRefund++;
  }
  s.balanceNet = Math.round((s.balanceIn - s.balanceOut) * 100) / 100;
  s.groups.sort((a, b) => (b.amount !== 0 || a.amount !== 0) ? Math.abs(b.amount) - Math.abs(a.amount) : b.count - a.count);

  // —— 收支渠道细分（区分 充值/管理员发放/奖励/兑换/报名/Rebuy 等，与上面科目汇总同源） ——
  // 注意：admin.js clientTxFin 含同一份逻辑（离线镜像同口径），改这里必须同步改那里。
  const channelSrc = typeof list !== 'undefined' ? list : rows;
  const AMT_IN = { recharge: '充值', admin_grant: '管理员发放', refund: '退赛退款', balance_refund: '余额退款' };
  const AMT_OUT = { admin_deduct: '管理员扣除', ticket_exchange: '余额兑换门票' };
  const TK_IN = { ticket_award: '奖励门票', ticket_issue: '管理员发放', ticket_refund: '返还门票', ticket_exchange: '余额兑换门票' };
  const TK_OUT = { signup: '报名', ticket_use: '报名', rebuy: 'Rebuy', addon: 'Addon', ticket_deduct: '扣门票' };
  const MO_IN = { monthly_ticket_award: '奖励月票', monthly_ticket_issue: '管理员发放', monthly_ticket_refund: '返还月票' };
  const MO_OUT = { monthly_ticket_use: '使用月票', monthly_ticket_deduct: '扣月票' };
  const CH_IN = { champion_card_award: '日常赛冠军奖励' };
  const CH_OUT = { champion_card_use: '冠军赛报名消耗', champion_card_deduct: '管理员扣减' };
  const INV = { invitation_issue: '发放', invitation_use: '报名核销', invitation_refund: '返还' };
  s.channels = [];
  const chFind = (asset, dir, label) => {
    for (let i = 0; i < s.channels.length; i++) {
      const e = s.channels[i];
      if (e.asset === asset && e.dir === dir && e.label === label) return e;
    }
    const e = { asset, dir, label, count: 0, qty: 0, amount: 0 };
    s.channels.push(e);
    return e;
  };
  for (const r of channelSrc) {
    const t = String(r.type || '');
    const ck = r.ticketCount || 0;
    const am = r.amount || 0;
    const pt = r.points || 0;
    if (am !== 0) {
      const dir = am > 0 ? 'in' : 'out';
      const mp = dir === 'in' ? AMT_IN : AMT_OUT;
      const e = chFind('money', dir, mp[t] || '其他');
      e.count++; e.amount += am;
    }
    const a = t.startsWith('monthly') ? 'monthly' : t.startsWith('champion') ? 'champion' : 'ticket';
    if (ck !== 0 && !t.startsWith('invitation') && t !== 'points_award') {
      const dir = ck > 0 ? 'in' : 'out';
      const mp = a === 'monthly' ? (dir === 'in' ? MO_IN : MO_OUT)
        : a === 'champion' ? (dir === 'in' ? CH_IN : CH_OUT)
        : (dir === 'in' ? TK_IN : TK_OUT);
      const e = chFind(a, dir, mp[t] || '其他');
      e.count++; e.qty += ck;
    }
    if (t === 'points_award' && pt) { const e = chFind('points', 'in', '名次奖励积分'); e.count++; e.qty += pt; }
    if (t.startsWith('invitation')) { const e = chFind('invitation', 'in', INV[t] || '记录'); e.count++; }
  }
  const CH_ORDER = { money: 0, ticket: 1, monthly: 2, champion: 3, points: 4, invitation: 5 };
  s.channels.sort((x, y) => (CH_ORDER[x.asset] - CH_ORDER[y.asset]) || (x.dir === y.dir ? 0 : (x.dir === 'in' ? -1 : 1)));

  return s;
}

// 按类型汇总统计
function summarize(rows) {
  const byType = {};
  let ticketIn = 0, ticketOut = 0, monthlyIn = 0, monthlyOut = 0, amountIn = 0, amountOut = 0;
  for (const r of rows) {
    const k = r.typeLabel;
    if (!byType[k]) byType[k] = { type: k, count: 0, tickets: 0, monthly: 0, amount: 0 };
    const g = byType[k];
    g.count++;
    const tk = r.ticketCount || 0, am = r.amount || 0;
    // 正 = 收入（流入会员）；负 = 支出（扣除）
    if (tk > 0) { ticketIn += tk; } else if (tk < 0) { ticketOut += -tk; }
    if (r.type && r.type.startsWith('monthly')) { if (tk > 0) monthlyIn += tk; else if (tk < 0) monthlyOut += -tk; }
    if (am > 0) { amountIn += am; } else if (am < 0) { amountOut += -am; }
    g.tickets += tk; g.amount += am;
  }
  const groups = Object.values(byType).sort((a, b) => b.count - a.count);
  return { groups, ticketIn, ticketOut, monthlyIn, monthlyOut, amountIn, amountOut, total: rows.length };
}

// 生成 HTML 报表（内嵌样式，可直接打印/另存）
// 报表行 → 分科目资产数量（与前端展示/CSV 同口径；门票/月票/冠军卡/积分互不串列）
function reportAssets(r) {
  const t = String(r.type || '');
  const n = r.ticketCount || 0;
  const pts = r.points || 0;
  if (t.startsWith('monthly')) return [0, n, 0, 0];
  if (t.startsWith('champion')) return [0, 0, n, 0];
  if (t === 'points_award') return [0, 0, 0, pts];
  if (t.startsWith('invitation')) return [0, 0, 0, 0];
  return [n, 0, 0, 0];
}
function rSign(v) { return (v > 0 ? '+' : '') + v; }

// 财务口径脚注（报表 HTML / CSV 页脚共用，与全局流水页 TX_FINANCE_NOTES 语义一致）
const REPORT_NOTES = [
  '· 变动额为“会员视角带符号值”：正 = 流入/获得（充值、奖励、发放、退返），负 = 流出/消耗（报名、Rebuy、Addon、兑换扣费、扣减）。',
  '· 余额收入 = 充值 + 退赛/余额退款等金额为正之和；余额支出 = 兑换门票、管理员扣减等金额为负之和的绝对值；净额 = 收入 − 支出。',
  '· 门票净变动 = (奖励门票 + 发放 + 返还 + 余额兑换) − (报名 + Rebuy + Addon + 扣票)；月票净变动 = (奖励 + 发放) − (使用 + 扣减)。',
  '· 冠军卡净变动 = (日常赛冠军奖励 + 管理员发放) − (冠军赛报名 + 扣减)；奖励积分 = 名次奖励积分合计（按 points 字段精确汇总）。',
  '· 邀请函只统计笔数：发放 − 撤回 = 现存邀请函；使用为报名核销笔数。',
];

// 生成 HTML 报表（内嵌样式，可直接打印/另存）
function buildReportHtml(rows, meta) {
  const fin = financialSummary(rows);
  const num = (v) => (typeof v === 'number' && Math.abs(v) % 1 !== 0 ? String(Math.round(v * 100) / 100) : String(v));
  const sign = rSign;
  const card = (label, value, extra) => `
    <div class="card"><div class="n">${escapeHtml(String(value))}</div><div class="l">${escapeHtml(label)}${extra ? '<div class="s">' + escapeHtml(extra) + '</div>' : ''}</div></div>`;
  const cards = `
    <div class="cards">
      ${card('总笔数', num(fin.count))}
      ${card('余额净额（¥）', (fin.balanceNet >= 0 ? '+' : '') + num(fin.balanceNet), '收入 ' + num(fin.balanceIn) + ' − 支出 ' + num(fin.balanceOut))}
      ${card('门票净变动（张）', sign(fin.ticketNet), '流入 +' + fin.ticketIn + ' / 流出 -' + fin.ticketOut)}
      ${card('月票净变动（张）', sign(fin.monthlyNet), '流入 +' + fin.monthlyIn + ' / 流出 -' + fin.monthlyOut)}
      ${card('冠军卡净变动（张）', sign(fin.championNet), '奖励/发放 ' + fin.championIn + ' / 扣减 ' + fin.championOut)}
      ${card('奖励积分合计', num(fin.points), '名次奖励积分')}
      ${card('邀请函 发 / 用 / 退', fin.invitationIssue + ' / ' + fin.invitationUse + ' / ' + fin.invitationRefund, '笔数')}
    </div>
    ${fin.recharge > 0 ? `<div class="recharge-line">其中充值：¥${num(fin.recharge)}（已计入余额收入）</div>` : ''}`;
  const typeRows = fin.groups.map(g => `
    <tr>
      <td>${escapeHtml(g.label)}</td><td style="text-align:right">${g.count}</td>
      <td style="text-align:right">${g.tickets !== 0 ? sign(g.tickets) : '—'}</td>
      <td style="text-align:right">${g.monthly !== 0 ? sign(g.monthly) : '—'}</td>
      <td style="text-align:right">${g.champion !== 0 ? sign(g.champion) : '—'}</td>
      <td style="text-align:right">${g.points !== 0 ? num(g.points) : '—'}</td>
      <td style="text-align:right">${g.amount !== 0 ? (g.amount > 0 ? '+' : '') + num(g.amount) : '—'}</td>
    </tr>`).join('') || '<tr><td colspan="7" style="text-align:center;color:#a0a7b5;">区间内无流水</td></tr>';
  const detailRows = rows.slice(0, 3000).map(r => {
    const a = reportAssets(r);
    const cell = (v) => v !== 0 ? sign(v) : '—';
    return `
    <tr>
      <td class="nowrap">${escapeHtml(r.time)}</td>
      <td class="nowrap">${r.source === 'local' ? '本地 ' : ''}${r.memberNo ? '#' + String(r.memberNo).padStart(7, '0') + ' ' : ''}${escapeHtml(r.nickname)}</td>
      <td class="nowrap">${escapeHtml(r.phone)}</td>
      <td>${escapeHtml(r.typeLabel)}</td>
      <td>${escapeHtml(r.operator || '系统')}</td>
      <td style="text-align:right">${a[0] !== 0 ? cell(a[0]) : '—'}</td>
      <td style="text-align:right">${a[1] !== 0 ? cell(a[1]) : '—'}</td>
      <td style="text-align:right">${a[2] !== 0 ? cell(a[2]) : '—'}</td>
      <td style="text-align:right">${a[3] !== 0 ? num(a[3]) : '—'}</td>
      <td style="text-align:right">${(r.amount || 0) !== 0 ? cell(r.amount) : '—'}</td>
      <td>${escapeHtml(r.desc)}</td>
    </tr>`;
  }).join('');
  // —— 收支渠道明细（区分 充值/管理员发放/奖励/兑换/报名 等） ——
  const AMETA = {
    money: { l: '余额', u: '¥', di: '收入', dout: '支出' },
    ticket: { l: '门票', u: '张', di: '流入', dout: '流出' },
    monthly: { l: '月票', u: '张', di: '流入', dout: '流出' },
    champion: { l: '冠军卡', u: '张', di: '流入', dout: '流出' },
    points: { l: '积分', u: '分', di: '获得', dout: '消耗' },
    invitation: { l: '邀请函', u: '笔', di: '—', dout: '—' },
  };
  const chSum = (a) => {
    const moneyN = (v) => (v >= 0 ? '+' : '') + num(v);
    switch (a) {
      case 'money': return `收入 +${num(fin.balanceIn)} · 支出 -${num(fin.balanceOut)} · 净 ${moneyN(fin.balanceNet)}`;
      case 'ticket': return `流入 +${fin.ticketIn} · 流出 -${fin.ticketOut} · 净 ${moneyN(fin.ticketNet)}（张）`;
      case 'monthly': return `流入 +${fin.monthlyIn} · 流出 -${fin.monthlyOut} · 净 ${moneyN(fin.monthlyNet)}（张）`;
      case 'champion': return `奖励/发放 ${fin.championIn} · 使用/扣减 ${fin.championOut} · 净 ${moneyN(fin.championNet)}（张）`;
      case 'points': return `合计 ${num(fin.points)} 分（名次奖励积分）`;
      case 'invitation': return `发放 ${fin.invitationIssue} · 报名核销 ${fin.invitationUse} · 返还 ${fin.invitationRefund}（笔）`;
      default: return '';
    }
  };
  const channelBlocks = [];
  ['money', 'ticket', 'monthly', 'champion', 'points', 'invitation'].forEach(a => {
    const list = (fin.channels || []).filter(c => c.asset === a);
    if (!list.length) return;
    const rows = list.map(c => {
      const dir = c.dir === 'in' ? AMETA[a].di : AMETA[a].dout;
      const qty = c.asset === 'money' ? '—' : (c.qty !== 0 ? ((c.qty > 0 ? '+' : '') + num(c.qty) + ' ' + AMETA[a].u) : '—');
      const amt = c.asset === 'money' && c.amount !== 0 ? ((c.amount > 0 ? '+' : '') + num(c.amount)) : '—';
      return `<tr><td>${escapeHtml(AMETA[a].l)}</td><td>${escapeHtml(c.label)}</td><td>${escapeHtml(dir)}</td><td style="text-align:right">${c.count}</td><td style="text-align:right">${qty}</td><td style="text-align:right">${amt}</td></tr>`;
    }).join('');
    channelBlocks.push(`<tr class="ch-head"><td colspan="6">${escapeHtml(AMETA[a].l)}（${AMETA[a].u}）　${chSum(a)}</td></tr>` + rows);
  });
  const channelRows = channelBlocks.join('') || '<tr><td colspan="6" style="text-align:center;color:#a0a7b5;">区间内无流水</td></tr>';
  const metaTitle = `${meta.clubName || '俱乐部'} · 流水报表（${meta.timeRange || '全部'}）`;
  const notes = REPORT_NOTES.map(n => escapeHtml(n)).join('<br>');
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(metaTitle)}</title>
<style>
  body{font-family:-apple-system,"Microsoft YaHei",sans-serif;background:#f5f6f8;color:#1c2333;margin:0;padding:24px;}
  .wrap{max-width:1280px;margin:0 auto;background:#fff;border-radius:14px;padding:26px 30px;box-shadow:0 4px 18px rgba(0,0,0,.07);}
  h1{font-size:22px;margin:0 0 4px;color:#1a2b5e;} .sub{color:#7b8496;font-size:13px;margin-bottom:12px;}
  .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:16px 0 6px;}
  .card{background:linear-gradient(180deg,#f7f9ff,#eef1fb);border:1px solid #dfe5f5;border-radius:12px;padding:10px 12px;}
  .card .n{font-size:19px;font-weight:700;color:#1a2b5e;} .card .l{font-size:12px;color:#7b8496;margin-top:2px;line-height:1.5;}
  .card .s{font-size:11px;color:#9aa3b8;margin-top:3px;font-weight:400;}
  .recharge-line{font-size:12px;color:#7b8496;margin:2px 0 8px;}
  h2{font-size:15px;color:#33415e;margin:20px 0 10px;border-left:4px solid #c9a227;padding-left:10px;}
  table{width:100%;border-collapse:collapse;background:#fff;}
  th,td{border:1px solid #e4e8f0;padding:6px 8px;font-size:13px;text-align:left;vertical-align:top;}
  th{background:#f0f3fb;color:#4a5570;font-weight:600;white-space:nowrap;}
  tr:nth-child(even) td{background:#fafbfe;}
  .nowrap{white-space:nowrap;}
  .ch-head td{background:#eef1fb;color:#6a5a1f;font-weight:700;}
  .notes{background:#fbf6ea;border:1px dashed #e6d29a;border-radius:8px;padding:10px 14px;color:#7b7050;font-size:12px;line-height:1.9;margin-top:18px;}
  .foot{color:#a0a7b5;font-size:12px;margin-top:12px;text-align:center;}
</style></head><body><div class="wrap">
  <h1>🏆 ${escapeHtml(meta.clubName || '俱乐部')} · 流水报表</h1>
  <div class="sub">统计范围：${escapeHtml(meta.timeRange || '全部')} · 生成时间：${escapeHtml(fmtTime(meta.generatedAt))} · 数据源：线上注册用户 + 本地会员流水（服务端权威汇总）</div>
  ${cards}
  <h2>收支渠道明细（区分 充值/管理员发放/奖励/兑换/报名/Rebuy 等）</h2>
  <table><thead><tr><th>资产科目</th><th>渠道 / 来源</th><th>方向</th><th style="text-align:right">笔数</th><th style="text-align:right">变动数量</th><th style="text-align:right">金额(¥)</th></tr></thead>
  <tbody>${channelRows}</tbody></table>
  <h2>按类型（科目）汇总</h2>
  <table><thead><tr><th>类型 / 科目</th><th style="text-align:right">笔数</th><th style="text-align:right">门票（张）</th><th style="text-align:right">月票</th><th style="text-align:right">冠军卡</th><th style="text-align:right">积分</th><th style="text-align:right">金额变动（¥）</th></tr></thead>
  <tbody>${typeRows}</tbody></table>
  <h2>流水明细（最多 3000 条，时间倒序）</h2>
  <table><thead><tr><th>时间</th><th>选手</th><th>手机号</th><th>类型</th><th>操作人</th><th style="text-align:right">门票（张）</th><th style="text-align:right">月票</th><th style="text-align:right">冠军卡</th><th style="text-align:right">积分</th><th style="text-align:right">余额（¥）</th><th>说明</th></tr></thead>
  <tbody>${detailRows}</tbody></table>
  <div class="notes"><b>财务口径与计算公式：</b><br>${notes}</div>
  <div class="foot">本报表由后台定时任务自动生成 · 金额为会员账户变动额，正=流入（+），负=流出（-）</div>
</div></body></html>`;
}

// 生成 CSV 明细（财务报表汇总页眉 + 口径脚注 + 明细，列与页面科目一致）
function buildReportCsv(rows) {
  const esc = csvCell;
  const fin = financialSummary(rows);
  const R = (label, val, note) => {
    const a = new Array(15).fill('');
    a[0] = label; a[1] = String(val); if (note) a[14] = note;
    return a.map(esc).join(',');
  };
  const head = ['时间', '来源', '编号', '姓名', '手机号', '类型', '操作人', '门票变动(张)', '月票变动', '冠军卡变动', '积分', '余额变动(¥)', '说明', '关联比赛', '备注'];
  const lines = rows.map(r => {
    const a = reportAssets(r);
    const cell = (v) => (v !== 0 ? rSign(v) : '');
    return [
      r.time, r.source === 'local' ? '本地' : '线上',
      r.memberNo ? '#' + String(r.memberNo).padStart(7, '0') : '', r.nickname, r.phone,
      r.typeLabel, r.operator || '系统',
      a[0] !== 0 ? cell(a[0]) : '', a[1] !== 0 ? cell(a[1]) : '', a[2] !== 0 ? cell(a[2]) : '',
      a[3] !== 0 ? String(a[3]) : '', (r.amount || 0) !== 0 ? cell(r.amount) : '',
      r.desc, r.tournamentId || '', '',
    ].map(esc).join(',');
  });
  const summary = [
    R('总笔数', String(rows.length)),
    R('余额收入(¥)', fin.balanceIn, fin.recharge > 0 ? '其中充值 ' + fin.recharge : '金额为正之和'),
    R('余额支出(¥)', fin.balanceOut, '金额为负之和的绝对值'),
    R('余额净额(¥)', fin.balanceNet, '收入 − 支出'),
    R('门票 流入/流出/净(张)', '+'+fin.ticketIn+' / -'+fin.ticketOut+' / '+rSign(fin.ticketNet), '奖励+发放+返还+兑换 − 报名−Rebuy−Addon−扣票'),
    R('月票净变动(张)', rSign(fin.monthlyNet), '流入 +' + fin.monthlyIn + ' / 流出 -' + fin.monthlyOut),
    R('冠军卡净变动(张)', rSign(fin.championNet), '奖励/发放 ' + fin.championIn + ' − 使用/扣减 ' + fin.championOut),
    R('奖励积分合计', String(fin.points), '名次奖励积分'),
    R('邀请函 发放/使用/返还', fin.invitationIssue + ' / ' + fin.invitationUse + ' / ' + fin.invitationRefund, '笔数'),
  ];
  // —— 收支渠道明细行（充值/管理员发放/奖励/兑换/报名/Rebuy 等） ——
  const chanRows = [];
  ['money', 'ticket', 'monthly', 'champion', 'points', 'invitation'].forEach(a => {
    const list = (fin.channels || []).filter(c => c.asset === a);
    if (!list.length) return;
    const head = a === 'money' ? '余额（¥）　收入 +' + fin.balanceIn + ' · 支出 -' + fin.balanceOut + ' · 净 ' + rSign(fin.balanceNet)
      : a === 'ticket' ? '门票（张）　流入 +' + fin.ticketIn + ' · 流出 -' + fin.ticketOut + ' · 净 ' + rSign(fin.ticketNet)
      : a === 'monthly' ? '月票（张）　流入 +' + fin.monthlyIn + ' · 流出 -' + fin.monthlyOut + ' · 净 ' + rSign(fin.monthlyNet)
      : a === 'champion' ? '冠军卡（张）　奖励/发放 ' + fin.championIn + ' · 使用/扣减 ' + fin.championOut + ' · 净 ' + rSign(fin.championNet)
      : a === 'points' ? '积分　合计 ' + fin.points + ' 分（名次奖励积分）'
      : '邀请函　发放 ' + fin.invitationIssue + ' · 核销 ' + fin.invitationUse + ' · 返还 ' + fin.invitationRefund + '（笔）';
    chanRows.push(R(head, ''));
    list.forEach(c => {
      const aLabel = a === 'money' ? '余额' : a === 'ticket' ? '门票' : a === 'monthly' ? '月票' : a === 'champion' ? '冠军卡' : a === 'points' ? '积分' : '邀请函';
      const dir = a === 'invitation' ? '—' : (c.dir === 'in' ? (a === 'money' ? '收入' : '流入') : (a === 'money' ? '支出' : '流出'));
      const unit = a === 'points' ? '分' : (a === 'invitation' ? '笔' : '张');
      const qty = c.asset === 'money' || c.asset === 'invitation' ? '' : (c.qty !== 0 ? rSign(c.qty) : '');
      const amt = c.asset === 'money' && c.amount !== 0 ? '¥' + c.amount : '';
      const parts = [dir, c.count + ' 笔', qty ? qty + ' ' + unit : '', amt].filter(Boolean);
      chanRows.push(R(aLabel + ' · ' + c.label, parts.join(' ')));
    });
  });
  const summary2 = [
    ...summary,
    '',
    '收支渠道明细（每行一个渠道）',
    ...chanRows,
    '',
    '财务口径说明',
  ].concat(REPORT_NOTES.map(n => R('', '', n)));
  const csv = [
    R('全局流水（财务报表）', ''),
    R('生成时间', new Date().toLocaleString('zh-CN')),
    '',
    ...summary2,
    '',
    head.join(','),
    ...lines,
  ].join('\r\n');
  return '\ufeff' + csv;
}

function csvCell(v) {
  const s = String(v === undefined || v === null ? '' : v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// 写出报表文件（csv + html），返回文件名
function writeReport(outDir, rows, meta) {
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = `${fmtDay(new Date().toISOString()).replace(/-/g, '')}_${new Date().toISOString().slice(11, 16).replace(':', '')}`;
  const csv = path.join(outDir, `流水报表_${stamp}.csv`);
  const html = path.join(outDir, `流水报表_${stamp}.html`);
  fs.writeFileSync(csv, buildReportCsv(rows), 'utf8');
  fs.writeFileSync(html, buildReportHtml(rows, meta), 'utf8');
  return { csv: path.basename(csv), html: path.basename(html) };
}

// 完整备份载荷：含恢复所需的全部数据（users 保留凭证/交易、admins、配置、赛事镜像与历史）
function buildBackupPayload(state) {
  const s = state || {};
  const payload = {
    app: 'PokerClub',
    kind: 'full-backup',
    version: 3,
    exportedAt: new Date().toISOString(),
    config: s.config || {},
    admins: s.admins || [],
    users: s.users || [],
    tournaments: s.tournaments || [],
    tournamentHistory: s.tournamentHistory || {},
    operationLogs: s.operationLogs || [],
    localFlow: s.localFlow || { members: [], transactions: [] }, // 本地会员镜像
    // 第三十八轮：补全原先遗漏的「全部数据」，实现一键迁移级全量备份
    rechargeOrders: Array.isArray(s.rechargeOrders) ? s.rechargeOrders : [], // 充值订单（财务凭证）
    stores: Array.isArray(s.stores) ? s.stores : [], // 多门店核心数据（门店/财务账户）
    assetRecords: Array.isArray(s.assetRecords) ? s.assetRecords : [], // 资产变动流水台账（分层资产对账依据）
    extraFiles: (s.extraFiles && typeof s.extraFiles === 'object') ? s.extraFiles : {}, // 根目录其它数据文件（自动发现，向前兼容新数据）
    binaryFiles: Array.isArray(s.binaryFiles) ? s.binaryFiles : [], // 公告素材等二进制文件（base64，单文件即可完整迁移）
  };
  payload.included = buildBackupManifest(payload);
  return payload;
}

// 备份内容清单：让用户一眼确认「备份全不全」（含各数据条数 + 体积）
function buildBackupManifest(p) {
  const sizeOf = (v) => {
    try { return Buffer.byteLength(JSON.stringify(v), 'utf8'); } catch (e) { return 0; }
  };
  const items = [
    { key: 'config', label: '系统设置', count: null, size: sizeOf(p.config) },
    { key: 'admins', label: '管理员', count: Array.isArray(p.admins) ? p.admins.length : 0, size: sizeOf(p.admins) },
    { key: 'users', label: '注册用户', count: Array.isArray(p.users) ? p.users.length : 0, size: sizeOf(p.users) },
    { key: 'tournaments', label: '赛事镜像', count: Array.isArray(p.tournaments) ? p.tournaments.length : 0, size: sizeOf(p.tournaments) },
    { key: 'tournamentHistory', label: '历史成绩', count: (p.tournamentHistory && typeof p.tournamentHistory === 'object') ? Object.keys(p.tournamentHistory).length : 0, size: sizeOf(p.tournamentHistory) },
    { key: 'operationLogs', label: '操作记录', count: Array.isArray(p.operationLogs) ? p.operationLogs.length : 0, size: sizeOf(p.operationLogs) },
    { key: 'localFlow', label: '本地会员流水', count: (p.localFlow && Array.isArray(p.localFlow.transactions)) ? p.localFlow.transactions.length : 0, size: sizeOf(p.localFlow) },
    { key: 'rechargeOrders', label: '充值订单', count: Array.isArray(p.rechargeOrders) ? p.rechargeOrders.length : 0, size: sizeOf(p.rechargeOrders) },
    { key: 'stores', label: '门店数据', count: Array.isArray(p.stores) ? p.stores.length : 0, size: sizeOf(p.stores) },
    { key: 'assetRecords', label: '资产变动流水', count: Array.isArray(p.assetRecords) ? p.assetRecords.length : 0, size: sizeOf(p.assetRecords) },
  ];
  Object.keys(p.extraFiles || {}).forEach(k => {
    const e = p.extraFiles[k];
    const sz = (e && typeof e === 'object' && typeof e.size === 'number') ? e.size : sizeOf(e);
    items.push({ key: 'extra:' + k, label: '数据文件 ' + k, count: null, size: sz });
  });
  (Array.isArray(p.binaryFiles) ? p.binaryFiles : []).forEach(b => items.push({ key: 'bin:' + (b.rel || '?'), label: '素材 ' + (b.rel || ''), count: null, size: b.size || 0 }));
  const total = items.reduce((a, x) => a + (x.size || 0), 0);
  return { items, totalBytes: total, totalHuman: humanSize(total) };
}

function humanSize(n) {
  if (!n || n < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (i === 0 ? String(v) : v.toFixed(2)) + ' ' + u[i];
}

function writeBackup(outDir, payload) {
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = `${fmtDay(new Date().toISOString()).replace(/-/g, '')}_${new Date().toISOString().slice(11, 16).replace(':', '')}`;
  const file = path.join(outDir, `完整备份_${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
  return path.basename(file);
}

// 列出备份/报表文件（按修改时间倒序）
function listFiles(dir, prefix, max) {
  try {
    if (!dir || !fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter(f => f.startsWith(prefix) && fs.statSync(path.join(dir, f)).isFile())
      .map(f => {
        const st = fs.statSync(path.join(dir, f));
        return { name: f, size: st.size, mtime: st.mtime.toISOString() };
      })
      .sort((a, b) => new Date(b.mtime) - new Date(a.mtime))
      .slice(0, max || 50);
  } catch (e) { return []; }
}

// 定时任务到期判断：cfg={freq,hour,minute,weekDay(周一=1),monthDay(默认1),month(仅yearly),everyDays(仅custom)}
function parseTime(h, m) { return { h: Math.max(0, Math.min(23, parseInt(h, 10) || 0)), m: Math.max(0, Math.min(59, parseInt(m, 10) || 0)) }; }

function freqMatch(cfg, d) {
  const day = d.getDay(); // 0=周日
  const weekDay = (parseInt(cfg.weekDay, 10) || 1); // 周一=1
  const wd = day === 0 ? 7 : day;
  const monthDay = Math.max(1, parseInt(cfg.monthDay, 10) || 1);
  const month = Math.max(1, parseInt(cfg.month, 10) || 1);
  switch (cfg.freq) {
    case 'daily': return true;
    case 'weekly': return wd === weekDay;
    case 'monthly': return d.getDate() === monthDay;
    case 'quarterly': return d.getDate() === monthDay && [0, 3, 6, 9].includes(d.getMonth());
    case 'yearly': return d.getMonth() === (month - 1) && d.getDate() === monthDay;
    default: return false; // custom 单独处理
  }
}

// 距上次执行最近的一次计划时间（> lastRunAt）；custom = lastRunAt + N 天
function nextRunAt(cfg, lastRunAt, now) {
  const t = parseTime(cfg.hour, cfg.minute);
  if (cfg.freq === 'custom') {
    const n = Math.max(1, parseInt(cfg.everyDays, 10) || 7);
    return lastRunAt + n * 86400000;
  }
  const base = new Date(lastRunAt);
  // 从 lastRun 当天起逐日找符合 freq 的时间点（限 400 天防死循环）
  for (let i = 0; i < 400; i++) {
    const cand = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i, t.h, t.m, 0, 0);
    if (freqMatch(cfg, cand) && cand.getTime() > lastRunAt) return cand.getTime();
  }
  return null;
}

// 任务应否现在执行（幂等：执行后调用方更新 lastRunAt）
function shouldRun(cfg, lastRunAt, now) {
  if (!cfg || !cfg.enabled) return false;
  if (!lastRunAt) return true; // 从未执行：立即补跑一次（生成自启用以来）
  const next = nextRunAt(cfg, lastRunAt, now);
  if (!next) return false;
  return now >= next;
}

function escapeHtml(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

module.exports = {
  TX_TYPE_LABELS, gatherUserTxRows, gatherLocalRows, gatherTxRows, summarize, financialSummary, buildReportHtml, buildReportCsv,
  writeReport, buildBackupPayload, writeBackup, listFiles, shouldRun, nextRunAt, fmtTime, fmtDay,
  buildBackupManifest, humanSize,
};
