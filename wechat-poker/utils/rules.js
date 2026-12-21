/**
 * 选手端规则判定（与服务端 /api/signup /api/withdraw /api/rebuy /api/addon 保持一致）。
 */
function myEntry(t, user) {
  if (!t || !user) return null;
  return (t.players || []).find(p => p.memberId === user.id) || null;
}

function canWithdraw(t, p) {
  if (!p) return { error: '未报名' };
  if (p.status === 'eliminated') return { error: '您已被淘汰，无法退赛' };
  if (t.status === 'finished') return { error: '比赛已结束，无法退赛' };
  if (t.status === 'running' || t.status === 'paused') return { error: '比赛已开始，无法退赛' };
  if (t.startTime) {
    const st = new Date(t.startTime).getTime();
    if (!isNaN(st) && Date.now() >= st - 30 * 60 * 1000) return { error: '距开赛不足 30 分钟，无法退赛' };
  }
  return { ok: true };
}

function canSignup(t) {
  if (!t) return { error: '比赛不存在' };
  if (t.status === 'finished') return { error: '比赛已结束，无法报名' };
  const players = t.players || [];
  if (t.maxPlayers > 0 && players.length >= t.maxPlayers) {
    return { error: '本场比赛人数已满（' + players.length + '/' + t.maxPlayers + '），无法报名' };
  }
  if (t.status === 'pending' && t.startTime) {
    const st = new Date(t.startTime).getTime();
    const deadlineMin = t.signupDeadlineMinutes || 0;
    if (!isNaN(st) && deadlineMin > 0 && Date.now() >= st - deadlineMin * 60 * 1000) {
      return { error: '报名已截止（开赛前 ' + deadlineMin + ' 分钟停止报名）' };
    }
  }
  if (t.status === 'running' || t.status === 'paused') {
    const lateReg = t.lateRegLevels || 0;
    if (lateReg > 0 && (t.currentLevel || 0) < lateReg) return { ok: true, late: true };
    return { error: '比赛已开始，无法报名' };
  }
  return { ok: true };
}

function canRebuy(t, p) {
  if (!t) return { error: '比赛不存在' };
  if (!t.rebuyEnabled) return { error: '本场比赛未开启重买入（Rebuy）' };
  if (!p) return { error: '未报名' };
  if (p.status !== 'eliminated') return { error: '仅被淘汰的选手可 Rebuy' };
  if (t.status !== 'running') return { error: '比赛未在进行中，无法 Rebuy' };
  if ((t.currentLevel || 0) >= (t.rebuyMaxLevels || 6)) return { error: '已超过 Rebuy 截止级别（Level ' + t.rebuyMaxLevels + '）' };
  if ((t.rebuyMaxTimes || 0) > 0 && (p.rebuyCount || 0) >= t.rebuyMaxTimes) return { error: '已达 Rebuy 次数上限（' + t.rebuyMaxTimes + ' 次）' };
  return { ok: true };
}

function canAddon(t, p) {
  if (!t) return { error: '比赛不存在' };
  if (!t.addonEnabled) return { error: '本场比赛未开启附加买入（Addon）' };
  if (!p) return { error: '未报名' };
  if (p.status === 'eliminated') return { error: '已淘汰选手请使用 Rebuy 重新买入' };
  if (t.status !== 'running') return { error: '比赛未在进行中，无法 Addon' };
  if ((t.currentLevel || 0) >= (t.addonMaxLevels || 6)) return { error: '已超过 Addon 截止级别（Level ' + t.addonMaxLevels + '）' };
  if ((t.addonMaxTimes || 0) > 0 && (p.addonCount || 0) >= t.addonMaxTimes) return { error: '已达 Addon 次数上限（' + t.addonMaxTimes + ' 次）' };
  return { ok: true };
}

function rulesLine(t) {
  const bits = [];
  if (t.maxPlayers > 0) bits.push('上限 ' + t.maxPlayers + ' 人');
  if (t.maxTables > 0) bits.push('最多 ' + t.maxTables + ' 桌');
  if (t.signupDeadlineMinutes > 0) bits.push('报名截止开赛前 ' + t.signupDeadlineMinutes + ' 分钟');
  if (t.lateRegLevels > 0) bits.push('迟到报名前 ' + t.lateRegLevels + ' 级');
  if (t.rebuyEnabled) {
    const rp = [];
    if (t.rebuyMaxLevels > 0) rp.push('前 ' + t.rebuyMaxLevels + ' 级');
    if (t.rebuyMaxTimes > 0) rp.push('限 ' + t.rebuyMaxTimes + ' 次');
    bits.push('Rebuy' + (rp.length ? '（' + rp.join('，') + '）' : ''));
  }
  if (t.addonEnabled) {
    const ap = [];
    if (t.addonMaxLevels > 0) ap.push('前 ' + t.addonMaxLevels + ' 级');
    if (t.addonMaxTimes > 0) ap.push('限 ' + t.addonMaxTimes + ' 次');
    bits.push('Addon' + (ap.length ? '（' + ap.join('，') + '）' : ''));
  }
  return bits;
}

// 名次奖励（与 store.js computePlayerReward 同口径）：受 payoutPlaces 奖励圈约束，
// 自定义奖励与奖励圈解耦（该名次值 > 0 即发放）
function computeReward(t, position) {
  const idx = (position || 0) - 1;
  const payoutPlaces = (t && t.payoutPlaces) || 0;
  const tickets = (t && t.payoutTickets) || [];
  const monthly = (t && t.payoutMonthlyTickets) || [];
  const points = (t && t.payoutPoints) || [];
  const custom = (t && Array.isArray(t.customRewards)) ? t.customRewards : [];
  const inPayout = payoutPlaces > 0 && position > 0 && position <= payoutPlaces;
  const tk = (inPayout && idx >= 0 && idx < tickets.length) ? (parseInt(tickets[idx], 10) || 0) : 0;
  const mt = (inPayout && idx >= 0 && idx < monthly.length) ? (parseInt(monthly[idx], 10) || 0) : 0;
  const pt = (inPayout && idx >= 0 && idx < points.length) ? (parseInt(points[idx], 10) || 0) : 0;
  const cust = (idx >= 0 && custom.length)
    ? custom.map(c => {
        const vals = Array.isArray(c.values) ? c.values : [];
        const v = idx < vals.length ? (parseInt(vals[idx], 10) || 0) : 0;
        return v > 0 ? { name: c.name || '自定义奖励', value: v } : null;
      }).filter(Boolean)
    : [];
  return { inPayout, tickets: tk, monthly: mt, points: pt, custom: cust };
}

// 奖励圈表格（与 web 端同结构）：表头只列「实际有值」的列，每行按 computeReward(t, position) 取值，与实际发放口径一致。
// 行数 = max(payoutPlaces, 自定义奖励最大有名次)：自定义奖励与奖励圈解耦，只配自定义奖励也能出表。
function rewardTable(t) {
  const payoutPlaces = Math.max(0, parseInt((t && t.payoutPlaces) || 0, 10) || 0);
  const custom = (t && Array.isArray(t.customRewards)) ? t.customRewards : [];
  let maxCustomIdx = 0;
  custom.forEach(c => {
    const vals = Array.isArray(c.values) ? c.values : [];
    vals.forEach((v, idx) => { if ((parseInt(v, 10) || 0) > 0 && idx + 1 > maxCustomIdx) maxCustomIdx = idx + 1; });
  });
  // 特殊奖品（文字，管理员手动发放）：有名次即可成表
  const special = (t && Array.isArray(t.specialPrizes)) ? t.specialPrizes : [];
  const specialAt = (i) => {
    const hit = special.filter(x => x && (parseInt(x.place, 10) || 0) === i)[0];
    return hit && hit.prize ? String(hit.prize).trim() : '';
  };
  let maxSpecialPlace = 0;
  special.forEach(x => { const pl = parseInt(x && x.place, 10) || 0; if (pl > 0 && String(x.prize || '').trim() && pl > maxSpecialPlace) maxSpecialPlace = pl; });
  const hasSpecial = maxSpecialPlace > 0;
  const count = Math.max(payoutPlaces, maxCustomIdx, maxSpecialPlace);
  if (!count) return { columns: [], rows: [], places: 0, count: 0, auto: false, title: '', hint: '', hasSpecial: false };

  const perPos = [];
  for (let i = 1; i <= count; i++) perPos.push(computeReward(t, i));

  const showTickets = perPos.some(r => r.tickets > 0);
  const showMonthly = perPos.some(r => r.monthly > 0);
  const showPoints = perPos.some(r => r.points > 0);

  const columns = [{ key: 'pos', label: '名次', pos: true }];
  if (showTickets) columns.push({ key: 'tickets', label: '奖励门票' });
  if (showMonthly) columns.push({ key: 'monthly', label: '月票' });
  if (showPoints) columns.push({ key: 'points', label: '奖励积分' });

  // 自定义奖励列：按名次顺序首次出现去重（同名奖励合并为一列）
  const customNames = [];
  perPos.forEach(r => r.custom.forEach(c => { if (customNames.indexOf(c.name) < 0) customNames.push(c.name); }));
  customNames.forEach(n => columns.push({ key: 'custom:' + n, label: n }));
  if (hasSpecial) columns.push({ key: 'special', label: '🎁 特殊奖品', wide: true });

  const medals = ['🥇', '🥈', '🥉'];
  const cell = (v, unit, cls) => ({ text: v > 0 ? (v + unit) : '—', cls: v > 0 ? cls : 'c-none' });
  const rows = perPos.map((r, idx) => {
    const cells = [];
    if (showTickets) cells.push(cell(r.tickets, ' 张', 'c-tk'));
    if (showMonthly) cells.push(cell(r.monthly, ' 张', 'c-mt'));
    if (showPoints) cells.push(cell(r.points, ' 分', 'c-pt'));
    customNames.forEach(n => {
      const hit = r.custom.filter(c => c.name === n)[0];
      cells.push(cell(hit ? hit.value : 0, '', ''));
    });
    if (hasSpecial) {
      const txt = specialAt(idx + 1);
      cells.push({ text: txt || '—', cls: txt ? 'c-sp' : 'c-none', wide: true });
    }
    return { key: 'pos-' + (idx + 1), position: idx + 1, medal: medals[idx] || String(idx + 1), cells };
  });

  // 动态奖励（随报名人数自动重算）标记，与 web 一致地提示用户
  const auto = !!(t && (t.placesAuto || t.rewardAuto || (t.type === 'entertainment_bounty' && t.dynamicRewards)));
  return {
    columns, rows, places: payoutPlaces, count, auto, hasSpecial,
    title: payoutPlaces > 0 ? ('🏆 奖励圈（前 ' + payoutPlaces + ' 名）') : '🏆 奖励圈（自定义奖励）',
    hint: auto ? '随报名人数自动更新' : (hasSpecial ? '🎁 特殊奖品由管理员手动发放' : ''),
  };
}

module.exports = { myEntry, canWithdraw, canSignup, canRebuy, canAddon, rulesLine, computeReward, rewardTable };
