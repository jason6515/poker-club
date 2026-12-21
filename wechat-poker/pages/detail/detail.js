const { request, userRequest, toastError } = require('../../utils/request.js');
const session = require('../../utils/session.js');
const sync = require('../../utils/sync.js');
const util = require('../../utils/util.js');
const rules = require('../../utils/rules.js');

let unsubs = [];

Page({
  data: {
    id: '', t: null, loading: true,
    isFinished: false, reward: { columns: [], rows: [], count: 0, title: '', hint: '' },
    standings: [],   // 参赛人员与最终排名（与 web /api/tournament-history 同结构）
    myResult: null,  // 我的名次/奖励（门票·月票·积分·自定义）
    stats: null,     // 报名人数/剩余/总Rebuy/总Addon
  },

  onLoad(query) {
    this.setData({ id: query.id || '' });
    // 比赛进行中服务端约每秒广播 data_updated：限流，避免每秒一次全量重拉（见 utils/util.makeReloader）
    this._reload = util.makeReloader(() => { if (this._visible) this.load(); }, 4000);
    unsubs.push(sync.on('data_updated', () => this._reload()));
    unsubs.push(sync.on('state_snapshot', () => this._reload()));
  },
  onUnload() { unsubs.forEach(fn => fn && fn()); unsubs = []; },
  onHide() { this._visible = false; },
  onShow() { this._visible = true; this.load(); },

  async load() {
    const id = this.data.id;
    if (!id) return;
    try {
      const res = await request('/api/tournaments');
      const raw = (res.tournaments || []).find(x => x.id === id);
      if (!raw) { this.setData({ loading: false, t: null }); return; }
      const user = session.getUser();
      const mine = rules.myEntry(raw, user);
      const sc = rules.canSignup(raw);
      const wd = mine ? rules.canWithdraw(raw, mine) : { error: '' };
      const rb = mine ? rules.canRebuy(raw, mine) : { ok: false };
      const ad = mine ? rules.canAddon(raw, mine) : { ok: false };
      const t = {
        id: raw.id, name: raw.name || '未命名比赛',
        status: raw.status, statusLabel: util.statusLabel(raw.status),
        typeLabel: util.eventTypeLabel(raw.type),
        typeClass: util.isEntertainment(raw.type) ? 'type-entertainment' : 'type-regular',
        tags: Array.isArray(raw.tags) ? raw.tags.map(x => String(x).trim()).filter(Boolean) : [],
        startText: raw.startTime ? util.fmtDateTime(raw.startTime) : '',
        startedText: raw.startedAt ? util.fmtDateTime(raw.startedAt) : '',
        finishedText: raw.finishedAt ? util.fmtDateTime(raw.finishedAt) : '',
        entryTickets: util.entryTicketCount(raw),
        isInvitational: raw.type === 'invitational',
        isMonthly: raw.type === 'monthly',
        entryCond: util.entryCond(raw),
        blind: raw.blindStructureName || '自定义',
        stack: (raw.startingStack || 0).toLocaleString('zh-CN'),
        currentLevel: raw.currentLevel || 0,
        total: (raw.players || []).length,
        remaining: util.tournamentCounts(raw).remaining,
        rules: rules.rulesLine(raw),
        joined: !!mine,
        myStatus: mine ? (mine.status === 'eliminated' ? '已淘汰' : '在赛') : '',
        tableText: mine && mine.tableNo ? ('第' + mine.tableNo + '桌 ' + (mine.seatNo || '') + '号') : '',
        rebuyCount: mine ? (mine.rebuyCount || 0) : 0,
        addonCount: mine ? (mine.addonCount || 0) : 0,
        canSignup: !!sc.ok, signupHint: sc.error || '', late: !!sc.late,
        // 报名按钮文案：邀请赛/月赛/冠军赛为硬门槛，白名单不豁免；其余赛事按白名单类型显示免票
        signupBtnText: !sc.ok
          ? '不可报名'
          : ((sc.late ? '迟到报名' : '报 名') + (raw.type === 'invitational'
            ? ((parseInt(raw.entryTickets, 10) || 0) > 0
              ? '（邀请函 + ' + (parseInt(raw.entryTickets, 10) || 0) + ' 张门票）'
              : '（仅验证邀请函）')
            : (raw.type === 'monthly'
              ? ((parseInt(raw.entryTickets, 10) || 0) > 0
                ? '（月票 + ' + (parseInt(raw.entryTickets, 10) || 0) + ' 张门票）'
                : '（消耗 1 张月票）')
              : (raw.type === 'champion'
                ? ((parseInt(raw.entryTickets, 10) || 0) > 0
                  ? '（冠军卡 + ' + (parseInt(raw.entryTickets, 10) || 0) + ' 张门票）'
                  : '（消耗 1 张冠军卡）')
                : (util.entryTicketWaived(raw, user)
                ? '（白名单免门票）'
                : ((parseInt(raw.entryTickets, 10) || 0) > 0
                  ? '（消耗 ' + (parseInt(raw.entryTickets, 10) || 0) + ' 张门票）'
                  : '（免费报名）')))))),
        canWithdraw: !!wd.ok, withdrawHint: wd.error || '',
        canRebuy: !!rb.ok, canAddon: !!ad.ok,
      };
      this.setData({ t, loading: false, isFinished: raw.status === 'finished', reward: rules.rewardTable(raw) });

      if (raw.status === 'finished') {
        try {
          // 历史快照结构（与 web showHistoryDetail 一致）：
          // { tournament, standings:[{position,name,memberId,memberNo,stack,status,rebuyCount,addonCount,cash:{tickets,monthly,points,custom}}], stats:{...} }
          const h = await request('/api/tournament-history/' + encodeURIComponent(id));
          const snapT = h.tournament || {};
          const snapStats = h.stats || {};
          const meId = user && user.id;
          const rawStandings = h.standings || [];
          const standings = rawStandings.map((s, si) => {
            const cash = s.cash || null;
            const bits = [];
            if (cash && cash.tickets) bits.push('🎫+' + cash.tickets);
            if (cash && cash.monthly) bits.push('🗓+' + cash.monthly);
            if (cash && cash.points) bits.push('⭐+' + cash.points);
            if (cash && Array.isArray(cash.custom)) cash.custom.forEach(c => bits.push((c.name || '奖励') + '×' + c.value));
            const earned = !!(cash && (cash.tickets || cash.monthly || cash.points || (cash.custom && cash.custom.length)));
            const goldCls = s.position === 1 ? 'green' : (earned ? 'gold' : (s.status === 'eliminated' ? 'red' : 'green'));
            return {
              // 唯一 key：未完赛 / 并列时 position 可能重复，直接当 wx:key 会触发框架告警
              key: 'sk' + si + '-' + (s.memberId || s.name || 'n'),
              position: s.position,
              medal: s.position === 1 ? '🥇' : (s.position === 2 ? '🥈' : (s.position === 3 ? '🥉' : '')),
              name: s.name || '—',
              // 头像按需下发：单个 dataURL 约 10–20KB，上百人全带会把 setData 撑到 1MB+（DevTools 性能告警）
              // → 只给「前 25 名 + 本人」带头像，其余用昵称首字回退
              avatar: ((s.position <= 25) || (s.memberId && meId && s.memberId === meId)) ? (s.avatar || '') : '',
              isMe: !!(s.memberId && meId && s.memberId === meId),
              resultLabel: s.position === 1 ? '🏆 冠军' : (earned ? (s.position === 2 ? '🥈 亚军' : (s.position === 3 ? '🥉 季军' : '第' + s.position + '名')) : (s.status === 'eliminated' ? '已淘汰' : '在赛')),
              labelCls: goldCls,
              sub: '筹码 ' + (s.stack || 0).toLocaleString() + ' · Rebuy ' + (s.rebuyCount || 0) + ' · Addon ' + (s.addonCount || 0)
                   + (bits.length ? ' · ' + bits.join(' · ') : ''),
            };
          });
          const me = rawStandings.find(s => s.memberId && meId && s.memberId === meId) || null;
          const meCash = (me && me.cash) || {};
          const customText = (Array.isArray(meCash.custom) ? meCash.custom : []).map(c => (c.name || '奖励') + ' ×' + c.value).join('、');
          this.setData({
            standings,
            myResult: me ? {
              position: me.position,
              // 有才显示：奖励类项目仅在 >0 时占位（hasXxx 供 WXML wx:if 判定）
              ticketsText: meCash.tickets ? '+' + meCash.tickets : '',
              hasTickets: !!meCash.tickets,
              monthlyText: meCash.monthly ? '+' + meCash.monthly : '',
              hasMonthly: !!meCash.monthly,
              pointsText: meCash.points ? '+' + meCash.points : '',
              hasPoints: !!meCash.points,
              statusLabel: me.status === 'eliminated' ? '已淘汰' : '在赛',
              startingStack: (snapT.startingStack || 0).toLocaleString(),
              rebuyCount: me.rebuyCount || 0,
              addonCount: me.addonCount || 0,
              customText,
            } : null,
            stats: {
              totalPlayers: snapStats.totalPlayers || 0,
              remainingPlayers: snapStats.remainingPlayers || 0,
              rebuyCount: snapStats.rebuyCount || 0,
              addonCount: snapStats.addonCount || 0,
              hasRebuy: !!snapStats.rebuyCount,
              hasAddon: !!snapStats.addonCount,
            },
          });
        } catch (e) { /* 无历史详情 */ }
      }
    } catch (e) { this.setData({ loading: false }); }
  },

  noop() {},
  // 详情数据未加载完时（t 为 null）给出提示，避免点击静默失效
  _needT() {
    const t = this.data.t;
    if (!t) { wx.showToast({ title: '数据加载中，请稍后重试', icon: 'none' }); return null; }
    return t;
  },
  async signup() {
    if (!this._needT()) return;
    try { await userRequest('/api/signup', { method: 'POST', data: { tournamentId: this.data.id } });
      wx.showToast({ title: '报名成功', icon: 'success' }); this.load();
    } catch (e) { toastError(e); }
  },
  async withdraw() {
    const t = this._needT();
    if (!t) return;
    if (!t.canWithdraw) return wx.showToast({ title: t.withdrawHint || '不可退赛', icon: 'none' });
    try { await userRequest('/api/withdraw', { method: 'POST', data: { tournamentId: this.data.id } });
      wx.showToast({ title: '已退赛', icon: 'success' }); this.load();
    } catch (e) { toastError(e); }
  },
  async rebuy() {
    if (!this._needT()) return;
    try { await userRequest('/api/rebuy', { method: 'POST', data: { tournamentId: this.data.id } });
      wx.showToast({ title: 'Rebuy 成功', icon: 'success' }); this.load();
    } catch (e) { toastError(e); }
  },
  async addon() {
    if (!this._needT()) return;
    try { await userRequest('/api/addon', { method: 'POST', data: { tournamentId: this.data.id } });
      wx.showToast({ title: 'Addon 成功', icon: 'success' }); this.load();
    } catch (e) { toastError(e); }
  },
});
