/**
 * 数据存储层
 * 基于 localStorage 实现比赛、会员、报名数据持久化
 * 提供比赛、选手、会员、盲注、多桌、报名、结果导出的完整操作
 */

const Store = (function() {
  const STORAGE_KEY = 'poker_tournament_data';
  const ACTIVE_KEY = 'poker_active_tournament';
  const SETTINGS_KEY = 'poker_settings';
  const MEMBERS_KEY = 'poker_members';
  const TRANSACTIONS_KEY = 'poker_transactions';
  // 免票白名单：按所选赛事类型免报名门票；冠军赛/月赛/邀请赛不豁免（Rebuy/Addon 仍照常扣票）
  const WHITELIST_KEY = 'poker_whitelist';
  // 分赛季积分排名：休赛期 / 跨赛季 / 历史未归类 的统一桶
  const SEASON_UNSORTED = '__unsorted__';

  // 每桌人数：上限 10 人，默认 9 人（标准）
  const MAX_TABLE_SIZE = 10;
  const DEFAULT_TABLE_SIZE = 9;
  const SUPPORTED_TABLE_SIZES = [10, 9, 8, 7, 6];

  // 默认设置：syncServer 留空 = 自动跟随当前页面地址，避免局域网访问回连 127.0.0.1
  const defaultSettings = {
    clubName: '智竞俱乐部',
    syncServer: '',
    autoSync: true,
    soundEnabled: true,
    // 门票价格（¥/张）：报名 / Rebuy / Addon 均以门票支付，余额按此价格兑换门票
    ticketPrice: 100,
    // 分赛季积分排名：赛季列表（名称 / 起止时间 / 归档）与休赛期默认归属赛季
    // 服务器为权威来源（/api/admin/seasons），此处仅本机缓存，供结算打标使用
    seasons: [],
    defaultSeasonId: '',
  };

  // 判断 syncServer 是否为未自定义的默认值（空 / localhost:9090 / 127.0.0.1:9090）
  function isDefaultSyncServer(url) {
    if (!url) return true;
    const u = url.trim().toLowerCase();
    return u === '' ||
      u === 'ws://localhost:9090' || u === 'wss://localhost:9090' ||
      u === 'ws://127.0.0.1:9090' || u === 'wss://127.0.0.1:9090' ||
      u === 'http://localhost:9090' || u === 'https://localhost:9090' ||
      u === 'http://127.0.0.1:9090' || u === 'https://127.0.0.1:9090';
  }

  // 根据当前页面地址推导 WebSocket 地址
  // localhost 归一到 127.0.0.1，规避部分系统解析为 IPv6 ::1 而服务器仅绑 IPv4 导致连不上
  function deriveSyncServer(stored) {
    if (!isDefaultSyncServer(stored)) {
      // 用户显式设置了外部服务器，只把 localhost 主机名归一
      return (stored || '').replace('//localhost:', '//127.0.0.1:');
    }
    if (typeof location === 'undefined' || !location.host) return 'ws://127.0.0.1:9090';
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = location.host.startsWith('localhost:') ? '127.0.0.1' + location.host.slice(9) : location.host;
    return `${proto}//${host}`;
  }

  // 根据当前页面地址推导 HTTP API 地址
  function deriveHttpBase(stored) {
    const wsUrl = deriveSyncServer(stored);
    return wsUrl.replace(/^ws:\/\//i, 'http://').replace(/^wss:\/\//i, 'https://');
  }

  // 生成唯一ID
  function genId() {
    return 'id_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
  }

  // 本地会员编号：从 1 开始递增，格式化为 7 位
  function nextLocalMemberNo() {
    const members = getMembers();
    const maxNo = members.reduce((m, x) => {
      const n = parseInt(x.memberNo, 10);
      return !isNaN(n) && n > m ? n : m;
    }, 0);
    return maxNo + 1;
  }

  function formatMemberNo(n) {
    return String(n || 0).padStart(7, '0');
  }

  function computeLocalTier(points) {
    // 若页面已存在服务器同名的 computeTier 函数，优先复用；否则内部兜底
    if (typeof window !== 'undefined' && typeof window.computeTier === 'function') {
      return window.computeTier(points);
    }
    const p = Number(points) || 0;
    const tiers = [
      { key: 'fish_buddy', name: '慈善鱼宝', min: 0, max: 19, color: '#9CA3AF', icon: '🐟' },
      { key: 'fish_hooked', name: '上钩呆鱼', min: 20, max: 59, color: '#4DD0E1', icon: '🐠' },
      { key: 'fish_awake', name: '避饵醒鱼', min: 60, max: 149, color: '#81C784', icon: '🐡' },
      { key: 'angler', name: '寻鱼钓手', min: 150, max: 299, color: '#42A5F5', icon: '🎣' },
      { key: 'harvester', name: '收网渔枭', min: 300, max: 599, color: '#5E35B1', icon: '🪝' },
      { key: 'sea_master', name: '瀚海渔魁', min: 600, max: 1199, color: '#7E57C2', icon: '⚓' },
      { key: 'legend', name: '钓尽沧海', min: 1200, max: Infinity, color: '#FF8F00', icon: '🌊' },
    ];
    for (const t of tiers) {
      if (p >= t.min && p <= t.max) {
        const next = tiers.find(x => x.min > t.min) || null;
        const progress = next ? Math.min(100, Math.round(((p - t.min) / (next.min - t.min)) * 100)) : 100;
        return { tierKey: t.key, tierName: t.name, tierIcon: t.icon, tierColor: t.color, points: p, nextTierName: next ? next.name : null, progressToNext: progress, nextTierMin: next ? next.min : null };
      }
    }
    return { tierKey: 'legend', tierName: '钓尽沧海', tierIcon: '🌊', tierColor: '#FF8F00', points: p, nextTierName: null, progressToNext: 100, nextTierMin: null };
  }

  // ─── 分赛季积分排名 ───（归属解析须与 server/sync-server.js 同函数体，禁止单端私改）

  // 给定时间戳返回所属赛季 id（结算打标）；归属含已归档赛季（归档≠抹历史），「进行中」判断才排除归档
  function resolveSeasonByDate(ts, seasons, defaultSeasonId) {
    const t = new Date(ts).getTime();
    if (!isFinite(t)) return defaultSeasonId || SEASON_UNSORTED;
    const list = Array.isArray(seasons) ? seasons : [];
    const hit = list.filter(s => new Date(s.startAt).getTime() <= t && t <= new Date(s.endAt).getTime());
    if (hit.length === 0) return defaultSeasonId || SEASON_UNSORTED;
    if (hit.length === 1) return hit[0].id;
    // 重叠：取 startAt 最早者（"基础赛季"优先），保证单点唯一归属
    return hit.sort((a, b) => new Date(a.startAt) - new Date(b.startAt))[0].id;
  }

  // 当前进行中赛季（用于后台"当前赛季"标识 / 选手端默认展示）
  function resolveActiveSeason(now, seasons, defaultSeasonId) {
    const t = new Date(now).getTime();
    const list = Array.isArray(seasons) ? seasons : [];
    const active = list.filter(s => !s.archived && new Date(s.startAt).getTime() <= t && t <= new Date(s.endAt).getTime());
    if (active.length) return active.sort((a, b) => new Date(b.startAt) - new Date(a.startAt))[0].id;
    return defaultSeasonId || null; // null = 休赛期
  }

  // 读取本机缓存的赛季配置（管理端「赛季管理」保存时同步写入 settings）
  function getSeasonConfig() {
    const s = getSettings();
    return { seasons: Array.isArray(s.seasons) ? s.seasons : [], defaultSeasonId: s.defaultSeasonId || '' };
  }

  // 取一条 history 记录的赛季归属：优先用已打标签，未打标者按日期实时解析（兼容存量数据）
  function historySeasonId(h, seasons, defaultSeasonId) {
    if (h && h.seasonId) return h.seasonId;
    return resolveSeasonByDate((h && (h.finishedAt || h.date)) || '', seasons, defaultSeasonId);
  }

  // 本地会员存量 history 赛季回填（仅命中实际赛季者打标；幂等、可重复运行）
  function migrateLocalSeasonIds() {
    const { seasons } = getSeasonConfig();
    if (!seasons.length) return false;
    const members = getMembers();
    let changed = false;
    for (const m of members) {
      if (!m || !Array.isArray(m.history) || !m.history.length) continue;
      let mChanged = false;
      for (const h of m.history) {
        const sid = resolveSeasonByDate(h.finishedAt || h.date, seasons, '');
        if (!sid || sid === SEASON_UNSORTED) continue;
        if (h.seasonId !== sid) { h.seasonId = sid; mChanged = true; }
      }
      if (mChanged) changed = true;
    }
    if (changed) saveMembers(members);
    return changed;
  }

  // 安全解析 JSON
  function safeParse(str, fallback) {
    try {
      return JSON.parse(str);
    } catch(e) {
      console.error('[Store] JSON 解析失败:', e);
      return fallback;
    }
  }

  // 会员管理 =======

  function getMembers() {
    const data = localStorage.getItem(MEMBERS_KEY);
    return data ? safeParse(data, []) : [];
  }

  function saveMembers(members) {
    try {
      localStorage.setItem(MEMBERS_KEY, JSON.stringify(members));
    } catch(e) {
      console.error('[Store] 保存会员数据失败:', e);
    }
  }

  function getMember(id) {
    return getMembers().find(m => m.id === id) || null;
  }

  function addMember(data) {
    const members = getMembers();
    const member = {
      id: genId(),
      memberNo: nextLocalMemberNo(),
      name: (data.name || '').trim(),
      nickname: (data.nickname || data.name || '').trim(),
      phone: (data.phone || '').trim(),
      avatar: (data.avatar || '').trim(),
      balance: Math.max(0, data.balance || 0),
      tickets: Math.max(0, data.tickets || 0),
      monthlyTickets: Math.max(0, data.monthlyTickets || 0),
      championCards: Math.max(0, data.championCards || 0),
      invitations: Array.isArray(data.invitations) ? data.invitations : [],
      points: 0,
      history: [],
      totalRecharge: 0,
      passwordHash: String(data.passwordHash || ''),
      disabled: !!data.disabled,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (!member.name) return null;
    members.push(member);
    saveMembers(members);
    return member;
  }

  function updateMember(id, updates) {
    const members = getMembers();
    const idx = members.findIndex(m => m.id === id);
    if (idx === -1) return null;
    members[idx] = { ...members[idx], ...updates, updatedAt: new Date().toISOString() };
    saveMembers(members);
    return members[idx];
  }

  function deleteMember(id) {
    saveMembers(getMembers().filter(m => m.id !== id));
    return true;
  }

  // 免票白名单（报名免门票；Rebuy/Addon 不豁免） =======
  // 条目: { id, name(荣誉名称/原因), memberId, memberSource:'local'|'server', playerName, phone, startDate, endDate, note, createdAt }
  function getWhitelist() {
    const data = localStorage.getItem(WHITELIST_KEY);
    return data ? safeParse(data, []) : [];
  }

  function saveWhitelist(list) {
    try {
      localStorage.setItem(WHITELIST_KEY, JSON.stringify(list));
    } catch (e) { console.error('[Store] 保存白名单失败:', e); }
  }

  // 本地日期串 yyyy-MM-dd（仅比较日期，不受时区/时分影响）
  function localDateStr(d) {
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  // 免票白名单：只豁免「报名门票」，且只针对管理员勾选的赛事类型。
  // 冠军赛/月赛/邀请赛需要冠军卡/月票/邀请函，属于硬门槛赛事，白名单一律不能豁免。
  const WHITELIST_SPECIAL_TYPES = ['monthly', 'champion', 'invitational'];
  function whitelistEligibleTypeIds() {
    const ents = (typeof ENTERTAINMENT_STRUCTURES !== 'undefined' && ENTERTAINMENT_STRUCTURES && typeof ENTERTAINMENT_STRUCTURES === 'object')
      ? Object.keys(ENTERTAINMENT_STRUCTURES) : [];
    return ['daily', 'weekly', 'master', 'entertainment'].concat(ents.filter(k => k !== 'entertainment'));
  }
  // 旧白名单没有 types：按「全部可免赛事类型」处理，但依然排除三类硬门槛赛事。
  function normalizeWhitelistTypes(types) {
    if (!Array.isArray(types)) return whitelistEligibleTypeIds().filter(t => t !== 'entertainment');
    const eligible = whitelistEligibleTypeIds();
    return Array.from(new Set(types.map(String).filter(t => eligible.indexOf(t) >= 0)));
  }
  function whitelistTypesMatch(types, t) {
    if (!t || WHITELIST_SPECIAL_TYPES.indexOf(String(t.type || '')) >= 0) return false;
    const list = normalizeWhitelistTypes(types);
    if (!list.length) return false;
    const tt = String(t.type || '');
    return list.some(x => (x === 'entertainment' ? tt.indexOf('entertainment') === 0 : x === tt));
  }
  // 返回该会员当前生效且适用于该赛事的白名单原因；无 → null
  // 生效规则：startDate 已到（含当天）且 endDate 未过（含当天，endDate 为空 = 长期有效）
  // 不传 t 时只校验日期（兼容旧调用方）；报名必须传 t，保证按赛事类型过滤。
  function activeWhitelistReason(memberId, t) {
    if (!memberId) return null;
    const today = localDateStr(new Date());
    for (const e of getWhitelist()) {
      if (!e || e.memberId !== memberId) continue;
      if (e.startDate && today < String(e.startDate).slice(0, 10)) continue;
      if (e.endDate && today > String(e.endDate).slice(0, 10)) continue;
      if (t && !whitelistTypesMatch(e.types, t)) continue;
      const name = String(e.name || '').trim();
      return name || '白名单';
    }
    return null;
  }

  // 邀请函 =======
  // 条目: { id, code(邀请码), tid, tname, issuedBy, note, issuedAt, used, usedAt, usedTid }
  function genInviteCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = '';
    for (let i = 0; i < 8; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return 'ZK' + s;
  }
  // 某会员全部邀请函（旧数据无字段 → 空数组）
  function getInvitations(memberId) {
    const m = getMember(memberId);
    return (m && Array.isArray(m.invitations)) ? m.invitations : [];
  }
  // 某会员对某场邀请赛「未使用」的邀请函
  function unusedInvitationFor(memberId, tid) {
    const list = getInvitations(memberId);
    return list.find(inv => inv && !inv.used && String(inv.tid) === String(tid)) || null;
  }
  // 管理员发放邀请函（同一场邀请赛仅允许一张未使用邀请函）
  function issueInvitation(memberId, tid, opts = {}) {
    const member = getMember(memberId);
    if (!member) return { error: '会员不存在' };
    const t = getTournament(tid);
    if (!t) return { error: '比赛不存在，请先选择一场邀请赛' };
    if (t.type !== 'invitational') return { error: '仅邀请赛可发放邀请函' };
    if (unusedInvitationFor(memberId, tid)) {
      return { error: `「${member.nickname || member.name}」已持有本场邀请赛的未使用邀请函，请勿重复发放` };
    }
    const code = genInviteCode();
    const inv = {
      id: 'inv_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6),
      code, tid: String(tid), tname: t.name,
      issuedBy: opts.issuedBy || localOperator || '管理员', note: String(opts.note || '').trim(),
      issuedAt: new Date().toISOString(),
      used: false, usedAt: null, usedTid: null,
    };
    updateMember(member.id, { invitations: [...getInvitations(member.id), inv] });
    addTransaction({
      memberId: member.id, type: 'invitation_issue', amount: 0, ticketCount: 0,
      desc: `管理员发放邀请函「${t.name}」（邀请码 ${code}）${inv.note ? '·' + inv.note : ''}`,
      tournamentId: tid, extra: { invCode: code },
    });
    return { invitation: inv, member: getMember(member.id) };
  }
  // 管理员撤回/作废一张未使用邀请函
  function revokeInvitation(memberId, invId, opts = {}) {
    const member = getMember(memberId);
    if (!member) return { error: '会员不存在' };
    const inv = getInvitations(memberId).find(x => x.id === invId);
    if (!inv) return { error: '邀请函不存在' };
    if (inv.used) return { error: '该邀请函已被使用（报名消耗），无法撤回' };
    const list = getInvitations(memberId).filter(x => x.id !== invId);
    updateMember(member.id, { invitations: list });
    addTransaction({
      memberId: member.id, type: 'invitation_refund', amount: 0, ticketCount: 0,
      desc: `管理员撤回邀请函「${inv.tname || ''}」（邀请码 ${inv.code}）${(opts.note || '').trim() ? '·' + String(opts.note).trim() : ''}`,
      tournamentId: inv.tid || undefined,
    });
    return { ok: true, member: getMember(member.id) };
  }

  // 会员头像/昵称变更后，同步到该会员正在参与的所有未结束比赛
  function syncMemberToTournaments(memberId, updates) {
    if (!memberId || !updates || typeof updates !== 'object') return 0;
    const tournaments = getAllTournaments();
    let changedCount = 0;
    tournaments.forEach(t => {
      if (t.status === 'finished') return;
      let changed = false;
      const players = (t.players || []).map(p => {
        if (p.memberId !== memberId) return p;
        const next = { ...p };
        if ('name' in updates && updates.name !== undefined) next.name = updates.name;
        if ('nickname' in updates && updates.nickname !== undefined) next.name = updates.nickname;
        if ('avatar' in updates && updates.avatar !== undefined) next.avatar = updates.avatar;
        if ('phone' in updates && updates.phone !== undefined) next.phone = updates.phone;
        if (JSON.stringify(next) !== JSON.stringify(p)) changed = true;
        return next;
      });
      if (changed) {
        updateTournament(t.id, { players });
        broadcastUpdate(t.id);
        changedCount++;
      }
    });
    return changedCount;
  }

  // 充值（余额）
  function rechargeMember(id, amount, note) {
    const member = getMember(id);
    if (!member || amount <= 0) return null;
    updateMember(id, {
      balance: (member.balance || 0) + amount,
      totalRecharge: (member.totalRecharge || 0) + amount,
    });
    addTransaction({ memberId: id, type: 'recharge', amount, desc: note || '充值' });
    return getMember(id);
  }

  // 扣减余额（管理员手动扣减，金额自定义；不允许扣成负数）
  function deductBalance(id, amount, note) {
    const member = getMember(id);
    if (!member || amount <= 0) return null;
    const deduct = Math.min(amount, member.balance || 0);
    updateMember(id, { balance: (member.balance || 0) - deduct });
    addTransaction({ memberId: id, type: 'balance_deduct', amount: -deduct, desc: note || '管理员扣减余额' });
    return getMember(id);
  }

  // 发放门票
  function issueTicket(id, count, note) {
    const member = getMember(id);
    if (!member || count <= 0) return null;
    updateMember(id, { tickets: (member.tickets || 0) + count });
    addTransaction({ memberId: id, type: 'ticket_issue', amount: 0, ticketCount: count, desc: note || '发放门票' });
    return getMember(id);
  }

  // 扣减门票（管理员手动扣减，数量自定义；不允许扣成负数）
  function deductTicket(id, count, note) {
    const member = getMember(id);
    if (!member || count <= 0) return null;
    const deduct = Math.min(count, member.tickets || 0);
    updateMember(id, { tickets: (member.tickets || 0) - deduct });
    addTransaction({ memberId: id, type: 'ticket_deduct', amount: 0, ticketCount: -deduct, desc: note || '管理员扣减门票' });
    return getMember(id);
  }

  // 发放月票（本地会员；线上用户走服务器 /api/admin/issue-ticket?kind=monthly）
  function issueMonthlyTicket(id, count, note) {
    const member = getMember(id);
    if (!member || count <= 0) return null;
    updateMember(id, { monthlyTickets: (member.monthlyTickets || 0) + count });
    addTransaction({ memberId: id, type: 'monthly_ticket_issue', amount: 0, ticketCount: count, desc: note || '发放月票' });
    return getMember(id);
  }

  // 扣减月票（管理员手动扣减，数量自定义；不允许扣成负数）
  function deductMonthlyTicket(id, count, note) {
    const member = getMember(id);
    if (!member || count <= 0) return null;
    const deduct = Math.min(count, member.monthlyTickets || 0);
    updateMember(id, { monthlyTickets: (member.monthlyTickets || 0) - deduct });
    addTransaction({ memberId: id, type: 'monthly_ticket_deduct', amount: 0, ticketCount: -deduct, desc: note || '管理员扣减月票' });
    return getMember(id);
  }

  function issueChampionCard(id, count, note) {
    const member = getMember(id);
    if (!member || count <= 0) return null;
    updateMember(id, { championCards: (member.championCards || 0) + count });
    addTransaction({ memberId: id, type: 'champion_card_award', amount: 0, ticketCount: count, desc: note || '管理员发放冠军卡' });
    return getMember(id);
  }
  function deductChampionCard(id, count, note) {
    const member = getMember(id);
    if (!member || count <= 0) return null;
    const deduct = Math.min(count, member.championCards || 0);
    updateMember(id, { championCards: (member.championCards || 0) - deduct });
    // 类型用 champion_card_deduct（管理员扣减），与「冠军赛报名消耗 champion_card_use」区分，渠道/科目归类才准确
    addTransaction({ memberId: id, type: 'champion_card_deduct', amount: 0, ticketCount: -deduct, desc: note || '管理员扣减冠军卡' });
    return getMember(id);
  }

  // 余额兑换门票
  // 本地会员自助兑换入口当前未使用（选手自助兑换走服务器 /api/exchange-ticket），保留函数供扩展
  function exchangeTickets(id, count, note) {
    const member = getMember(id);
    if (!member) return { error: '会员不存在' };
    const n = Math.floor(Number(count));
    if (!n || n <= 0) return { error: '请输入有效的兑换数量' };
    const price = getSettings().ticketPrice || 100;
    const cost = n * price;
    if (member.balance < cost) {
      return { error: `余额不足：兑换 ${n} 张门票需 ¥${cost}，当前余额 ¥${member.balance}，请联系管理员充值` };
    }
    updateMember(id, {
      balance: (member.balance || 0) - cost,
      tickets: (member.tickets || 0) + n,
    });
    addTransaction({
      memberId: id, type: 'ticket_exchange', amount: -cost, ticketCount: n,
      desc: note || `余额兑换 ${n} 张门票（¥${price}/张）`,
    });
    return getMember(id);
  }

  // 流水记录 =======

  function getTransactions(limit) {
    const data = localStorage.getItem(TRANSACTIONS_KEY);
    const list = data ? safeParse(data, []) : [];
    return limit ? list.slice(0, limit) : list;
  }

  // operator = 操作人：后台管理操作写入当前登录管理员；自动/结算等系统动作留空由调用方注明
  let localOperator = '';
  function addTransaction(tx) {
    const list = getTransactions();
    // 各调用点均为「先变更会员资产、再记账」，故此处读取的会员资产即该笔流水发生后的余额快照，
    // 供流水明细展示「变动后余额 / 变动后资产」并便于回溯核对。
    const m = tx.memberId ? getMember(tx.memberId) : null;
    const assetsAfter = m ? {
      balance: m.balance || 0,
      tickets: m.tickets || 0,
      monthlyTickets: m.monthlyTickets || 0,
      championCards: m.championCards || 0,
    } : null;
    list.unshift({
      id: genId(),
      memberId: tx.memberId,
      type: tx.type,
      amount: tx.amount || 0,
      ticketCount: tx.ticketCount || 0,
      points: tx.points || 0, // 积分奖励数值（供财务报表汇总「奖励积分」）
      desc: tx.desc || '',
      tournamentId: tx.tournamentId || null,
      operator: (tx.operator !== undefined && tx.operator !== null && tx.operator !== '') ? tx.operator : (localOperator || '系统'),
      createdAt: new Date().toISOString(),
      balanceAfter: assetsAfter ? assetsAfter.balance : null,
      assetsAfter,
    });
    // 流水不做条数截断，全部保留；仅当超出浏览器 localStorage 容量时逐级缩减本次写入量（保护性兜底，非业务限制）
    let cap = list.length;
    for (;;) {
      try {
        localStorage.setItem(TRANSACTIONS_KEY, JSON.stringify(list.slice(0, cap)));
        break;
      } catch (e) {
        if (cap <= 200) break;
        cap = Math.floor(cap / 2);
      }
    }
  }

  // 获取会员流水
  function getMemberTransactions(memberId, limit) {
    return getTransactions(limit).filter(tx => tx.memberId === memberId);
  }

  // 比赛管理 =======

  // 读取所有比赛数据（含旧数据迁移：补齐桌号/座位号/报名方式）
  function getAllTournaments() {
    const data = localStorage.getItem(STORAGE_KEY);
    const list = data ? safeParse(data, []) : [];

    list.forEach(t => {
      if (!t.tableSize) t.tableSize = DEFAULT_TABLE_SIZE;
      if (!t.paymentMode) t.paymentMode = 'both';
      // 票制报名：每场报名需 N 张门票；Rebuy/Addon 也以门票支付
      if (t.entryTickets == null) t.entryTickets = (t.type === 'invitational' ? 0 : 1);
      if (t.rebuyTickets == null) t.rebuyTickets = t.entryTickets || 1;
      if (t.addonTickets == null) t.addonTickets = 1;
      // 旧数据补齐 Addon 专业规则默认值（截止级别同 Rebuy，每人限 1 次）
      if (t.addonMaxLevels == null) t.addonMaxLevels = t.rebuyMaxLevels || 6;
      if (t.addonMaxTimes == null) t.addonMaxTimes = 1;
      (t.players || []).forEach(p => {
        // 旧数据只有全局 seat：迁移为 桌号+座位号
        if (p.tableNo == null) {
          const seat = p.seat || 1;
          p.tableNo = Math.floor((seat - 1) / DEFAULT_TABLE_SIZE) + 1;
          p.seatNo = ((seat - 1) % DEFAULT_TABLE_SIZE) + 1;
        }
        if (p.memberId === undefined) p.memberId = null;
        if (!p.paymentMethod) p.paymentMethod = 'manual';
      });
    });
    return list;
  }

  // 保存所有比赛数据
  function saveAllTournaments(tournaments) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(tournaments));
    } catch(e) {
      console.error('[Store] 保存数据失败:', e);
    }
  }

  // 获取设置
  function getSettings() {
    const data = localStorage.getItem(SETTINGS_KEY);
    return data ? { ...defaultSettings, ...safeParse(data, {}) } : { ...defaultSettings };
  }

  // 保存设置
  function saveSettings(settings) {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }

  // 创建新比赛
  // 获取指定级别的时长（秒）。优先使用分阶段时长 levelDurations，否则回退到旧字段 levelDuration
  function getLevelDuration(t, levelIndex) {
    if (!t) return 1200;
    if (t.levelDurations && typeof t.levelDurations === 'object') {
      const threshold = typeof t.levelDurations.lateLevelStart === 'number' ? t.levelDurations.lateLevelStart : 11;
      const key = (typeof levelIndex === 'number' && levelIndex + 1 >= threshold) ? 'lateDuration' : 'earlyDuration';
      const val = t.levelDurations[key];
      if (typeof val === 'number' && val > 0) return val;
    }
    return t.levelDuration || 1200;
  }

  function createTournament(config) {
    const tournaments = getAllTournaments();
    let blindStructure;

    // 支持自定义盲注结构（用于复制比赛）
    if (config.customBlindStructure) {
      blindStructure = {
        name: config.blindStructureName || '自定义结构',
        startingStack: config.startingStack || 10000,
        levels: config.customBlindStructure,
      };
    } else {
      // 统一查询：结构 key 优先 → 其次按赛事类型（娱乐赛 key 与 type 同名）→ 最后回退标准赛 T2万
      blindStructure = getStructure(config.blindStructureKey)
        || getStructure(config.type)
        || BLIND_STRUCTURES.t20k;
    }

    // 起始筹码：管理员显式指定优先，否则使用所选结构的建议值
    const startingStack = Math.max(1, parseInt(config.startingStack, 10) || blindStructure.startingStack);

    // 计算休息间隔（默认每4个级别休息一次）
    const breakInterval = config.breakInterval || 4;
    const breakDuration = config.breakDuration || 600; // 默认10分钟

    // 分阶段时长：1-(lateLevelStart-1) 级使用 earlyDuration，lateLevelStart 级以后使用 lateDuration（秒）
    const levelDurations = config.levelDurations && typeof config.levelDurations === 'object' ? config.levelDurations : {
      earlyDuration: (config.levelDuration || 1200),
      lateDuration: (config.levelDuration || 1200),
      lateLevelStart: 11,
    };

    const tournament = {
      id: genId(),
      name: config.name || '未命名比赛',
      clubName: config.clubName || getSettings().clubName,
      status: 'pending', // pending | running | paused | finished
      createdAt: new Date().toISOString(),
      // 开赛时间（ISO 字符串，管理员设置；null = 未设置，比赛创建后随时可开）
      startTime: config.startTime || null,
      startedAt: null,
      finishedAt: null,
      currentLevel: 0,
      levelEndTime: null,
      pausedTimeRemaining: null,
      isOnBreak: false,
      // 基础配置（所有赛事报名门票均允许 0 = 免费；字段缺失才按 1 张兜底）
      entryTickets: (() => {
        const raw = config.entryTickets;
        if (raw === undefined || raw === null || raw === '') return 1;
        return Math.max(0, parseInt(raw, 10) || 0);
      })(),
      rebuyTickets: Math.max(1, config.rebuyTickets || 1),
      addonTickets: Math.max(1, config.addonTickets || 1),
      // 金额 = 门票数 × 门票价格（创建时快照，用于奖池计算；显式传入时尊重原值）
      buyIn: config.buyIn || (Math.max(0, parseInt(config.entryTickets, 10) || 0) * (getSettings().ticketPrice || 100)),
      entryFee: config.entryFee || 0,
      startingStack,
      // 分阶段时长（新），保留 levelDuration 兼容旧数据
      levelDuration: config.levelDuration || 1200,
      levelDurations,
      rebuyEnabled: config.rebuyEnabled || false,
      rebuyAmount: config.rebuyAmount || (Math.max(1, config.rebuyTickets || config.entryTickets || 1) * (getSettings().ticketPrice || 100)),
      // Rebuy 截止级别（默认前 6 个级别内可重买入）
      rebuyMaxLevels: config.rebuyMaxLevels || 6,
      // Rebuy 次数上限（0 = 不限次；专业赛事通常限制，默认 3 次）
      rebuyMaxTimes: config.rebuyMaxTimes || 0,
      addonEnabled: config.addonEnabled || false,
      addonAmount: config.addonAmount || (Math.max(1, config.addonTickets || 1) * (getSettings().ticketPrice || 100)),
      addonStack: config.addonStack || startingStack,
      // Addon 截止级别（专业赛事通常在 Rebuy 窗口结束后立即截止，默认与 Rebuy 一致）
      addonMaxLevels: config.addonMaxLevels || config.rebuyMaxLevels || 6,
      // Addon 次数上限（专业赛事每人限 1 次，默认 1）
      addonMaxTimes: config.addonMaxTimes !== undefined ? config.addonMaxTimes : 1,
      // 参赛人数/桌数上限（0 = 不限制）
      maxPlayers: config.maxPlayers || 0,
      maxTables: config.maxTables || 0,
      // 报名截止：开赛前 N 分钟停止报名（0 = 不限制）
      signupDeadlineMinutes: config.signupDeadlineMinutes || 0,
      // 迟到报名：开赛后前 N 个级别内仍可报名（0 = 关闭，开赛即截止）
      lateRegLevels: config.lateRegLevels || 0,
      // 盲注结构
      blindStructure: blindStructure.levels,
      blindStructureName: blindStructure.name,
      // 休息
      breakInterval,
      breakDuration,
      // 奖池
      guarantee: config.guarantee || 0,
      // 奖励圈设置（管理员自定义）：payoutPlaces = 奖励人数；payoutTickets/payoutMonthlyTickets/payoutPoints = 每名奖励门票/月票/积分数
      // type = 赛事类型（daily 日赛 / weekly 周赛 / monthly 月赛），用于奖励圈默认方案与统计
      type: config.type || 'daily',
      // 赛事自定义标签（用户端赛事卡片直接展示，最多 8 个）
      tags: Array.isArray(config.tags) ? config.tags.map(t => String(t).trim()).filter(Boolean).slice(0, 8) : [],
      // 赛事特点（一句话亮点，历史成绩卡片展示）
      features: String(config.features || '').trim().slice(0, 40),
      payoutPlaces: config.payoutPlaces || 0,
      payoutTickets: config.payoutTickets || [],
      payoutMonthlyTickets: config.payoutMonthlyTickets || [],
      payoutPoints: config.payoutPoints || [],
      customRewards: config.customRewards || [],
      specialPrizes: Array.isArray(config.specialPrizes) ? config.specialPrizes : [],
      // 是否配置了手动奖励表（作为固定回落基准；动态回落自动生成的内容不算手动）
      manualRewardsSet: !!((config.payoutTickets && config.payoutTickets.length)
        || (config.payoutMonthlyTickets && config.payoutMonthlyTickets.length)
        || (config.payoutPoints && config.payoutPoints.length)),
      // 赏金猎人赛：奖励圈与奖励随报名人数自动更新（报名/退赛后按最新人数重算）
      dynamicRewards: config.dynamicRewards !== undefined ? !!config.dynamicRewards
        : (config.type === 'entertainment_bounty'),
      // 通用双模式奖励 =====
      // placesAuto：进圈名次随报名人数自动（=报名数×placesPct%）；否则手动填 payoutPlaces
      placesAuto: !!config.placesAuto,
      placesPct: Math.max(1, Math.min(100, parseInt(config.placesPct, 10) || 15)),
      // rewardAuto：名次奖励按门票池自动分配（池=(报名票+Rebuy票+Addon票)×rewardPct%），
      // 按名次线性递减瓜分生成 payoutTickets；否则用手动填写的奖励表
      rewardAuto: !!config.rewardAuto,
      rewardPct: Math.max(1, Math.min(100, parseInt(config.rewardPct, 10) || 20)),
      // 动态奖励内容：积分 = 每张奖励门票折算 rewardPointsPer 分（0 = 只发门票不发积分；动态不发放月票）
      rewardPointsPer: (config.rewardPointsPer !== undefined && config.rewardPointsPer !== null && config.rewardPointsPer !== '')
        ? Math.max(0, parseInt(config.rewardPointsPer, 10) || 0) : 20,
      // 动态触发门槛：按 rewardMinBasis（players=报名人数 / tickets=总票数）达到 rewardMinPlayers 才启用动态（默认 20）；未达到按下方固定奖励表执行
      rewardMinPlayers: (config.rewardMinPlayers !== undefined && config.rewardMinPlayers !== null && config.rewardMinPlayers !== '')
        ? Math.max(1, parseInt(config.rewardMinPlayers, 10) || 20) : 20,
      rewardMinBasis: config.rewardMinBasis === 'tickets' ? 'tickets' : 'players',
      // 固定奖励的名次配置（手动「奖励圈人数」）：动态未达标回落期与达标后固定名次均以它为准
      rewardPlacesCfg: Math.max(0, parseInt(config.payoutPlaces, 10) || 0),
      // 多桌配置
      tableSize: config.tableSize || DEFAULT_TABLE_SIZE,
      // 报名方式: balance(余额) | ticket(门票) | both(两者均可)
      paymentMode: config.paymentMode || 'both',
      // 选手
      players: [],
      // 赏金猎人击杀记录：{ id, killerId, victimId, at }（谁击杀了谁，供后台标记与大屏角标）
      kills: Array.isArray(config.kills) ? config.kills : [],
      // 淘汰记录 (按淘汰顺序)
      eliminationOrder: [],
      // 多门店：赛事举办门店（奖励圈门票发放到该门店的门店门票；未指定由服务端回落主店）
      storeId: config.storeId || undefined,
      // 数据版本时间戳（用于多端合并时"后修改者胜"）
      _ts: Date.now(),
    };

    // 赏金猎人勾选 = 猎头快捷公式（bountyMode，两维不强制）；其他类型勾选 = 等价「进圈名次 + 每名奖励均动态」
    if (tournament.dynamicRewards && tournament.type !== 'entertainment_bounty') {
      tournament.placesAuto = true;
      tournament.rewardAuto = true;
    }

    tournaments.push(tournament);
    saveAllTournaments(tournaments);

    if (config.setActive !== false) {
      setActiveTournament(tournament.id);
    }

    // 赏金猎人赛：创建时即按当前报名人数（0）生成动态奖励表，报名后每次人数变化自动刷新
    // 返回最新对象（refresh 会写回动态奖励字段，不能返回陈旧的 tournament 内存对象）
    if (tournament.dynamicRewards && tournament.type === 'entertainment_bounty') {
      return refreshDynamicRewards(tournament.id) || tournament;
    }

    return tournament;
  }

  // 获取比赛
  function getTournament(id) {
    const tournaments = getAllTournaments();
    return tournaments.find(t => t.id === id);
  }

  // 更新比赛（自动刷新版本时间戳，供跨端合并比较；保证单调递增，避免同毫秒/时钟偏移被镜像拒绝）
  function updateTournament(id, updates) {
    const tournaments = getAllTournaments();
    const idx = tournaments.findIndex(t => t.id === id);
    if (idx === -1) return null;
    const nextTs = Math.max(Date.now(), (tournaments[idx]._ts || 0) + 1);
    tournaments[idx] = { ...tournaments[idx], ...updates, _ts: nextTs };
    saveAllTournaments(tournaments);
    return tournaments[idx];
  }

  // 删除比赛
  function deleteTournament(id) {
    const tournaments = getAllTournaments();
    const filtered = tournaments.filter(t => t.id !== id);
    saveAllTournaments(filtered);

    if (getActiveTournamentId() === id) {
      const newActive = filtered.length > 0 ? filtered[0].id : null;
      setActiveTournament(newActive);
    }
    return true;
  }

  // 获取活跃比赛ID
  function getActiveTournamentId() {
    return localStorage.getItem(ACTIVE_KEY);
  }

  // 设置活跃比赛
  function setActiveTournament(id) {
    if (id) {
      localStorage.setItem(ACTIVE_KEY, id);
    } else {
      localStorage.removeItem(ACTIVE_KEY);
    }
  }

  // 获取活跃比赛
  function getActiveTournament() {
    const id = getActiveTournamentId();
    if (!id) return null;
    return getTournament(id);
  }

  // 复制比赛配置 (创建新比赛使用相同配置)
  function duplicateTournament(id) {
    const t = getTournament(id);
    if (!t) return null;
    return createTournament({
      name: t.name + ' (副本)',
      clubName: t.clubName,
      buyIn: t.buyIn,
      entryTickets: t.entryTickets != null ? t.entryTickets : 1,
      rebuyTickets: t.rebuyTickets || 1,
      addonTickets: t.addonTickets || 1,
      entryFee: t.entryFee,
      startingStack: t.startingStack,
      levelDuration: t.levelDuration,
      levelDurations: t.levelDurations,
      rebuyEnabled: t.rebuyEnabled,
      rebuyAmount: t.rebuyAmount,
      rebuyMaxLevels: t.rebuyMaxLevels,
      rebuyMaxTimes: t.rebuyMaxTimes,
      addonEnabled: t.addonEnabled,
      addonAmount: t.addonAmount,
      addonStack: t.addonStack,
      addonMaxLevels: t.addonMaxLevels,
      addonMaxTimes: t.addonMaxTimes,
      maxPlayers: t.maxPlayers || 0,
      maxTables: t.maxTables || 0,
      signupDeadlineMinutes: t.signupDeadlineMinutes || 0,
      lateRegLevels: t.lateRegLevels || 0,
      guarantee: t.guarantee,
      breakInterval: t.breakInterval,
      breakDuration: t.breakDuration,
      tableSize: t.tableSize || DEFAULT_TABLE_SIZE,
      paymentMode: t.paymentMode || 'both',
      // 奖励圈配置
      payoutPlaces: t.payoutPlaces || 0,
      payoutTickets: t.payoutTickets || [],
      payoutMonthlyTickets: t.payoutMonthlyTickets || [],
      payoutPoints: t.payoutPoints || [],
      customRewards: t.customRewards || [],
      specialPrizes: t.specialPrizes || [],
      manualRewardsSet: !!t.manualRewardsSet,
      // 通用双模式奖励：复制比赛保留开关与百分比
      placesAuto: !!t.placesAuto,
      placesPct: t.placesPct || 15,
      rewardAuto: !!t.rewardAuto,
      rewardPct: t.rewardPct || 20,
      rewardPointsPer: (t.rewardPointsPer !== undefined && t.rewardPointsPer !== null && t.rewardPointsPer !== '')
        ? Math.max(0, parseInt(t.rewardPointsPer, 10) || 0) : 20,
      rewardMinPlayers: (t.rewardMinPlayers !== undefined && t.rewardMinPlayers !== null && t.rewardMinPlayers !== '')
        ? Math.max(1, parseInt(t.rewardMinPlayers, 10) || 20) : 20,
      rewardMinBasis: (t.rewardMinBasis === 'tickets') ? 'tickets' : 'players',
      rewardPlacesCfg: (t.rewardPlacesCfg !== undefined && t.rewardPlacesCfg !== null)
        ? Math.max(0, parseInt(t.rewardPlacesCfg, 10) || 0) : (Math.max(0, parseInt(t.payoutPlaces, 10) || 0)),
      // 类型
      type: t.type || 'daily',
      // 赏金猎人动态奖励：复制比赛保留开关状态（false 复活会导致手动表被覆盖）
      dynamicRewards: !!t.dynamicRewards,
      customBlindStructure: t.blindStructure, // 直接使用自定义结构
      blindStructureName: t.blindStructureName,
      setActive: true,
    });
  }

  // 编辑未开始比赛（仅 pending）：可改名称/时间/盲注/时长/费用/奖池/人数桌数/报名规则/Rebuy/Addon；
  // 校验人数桌数上限不小于当前值；改起始筹码/结构时同步已报名选手筹码
  function editTournament(id, config) {
    const t = getTournament(id);
    if (!t) return { error: '比赛不存在' };
    if (t.status !== 'pending') {
      return { error: '仅未开始的比赛可编辑（当前状态：' + (t.status || '未知') + '）' };
    }

    const players = t.players || [];

    // 多门店：举办门店是「赛事 → 门店」的业务绑定。
    // 已有选手报名后不允许再改门店——否则门票扣在旧店、结算奖励与退赛返还却按新店执行，造成跨店资产错配。
    if (config.storeId !== undefined && config.storeId && config.storeId !== t.storeId && players.length > 0) {
      return { error: `已有 ${players.length} 名选手报名，不能再更改举办门店（如需变更请先全部退赛，或新建赛事）` };
    }

    // 字段取值助手：未提供（undefined/null/空串）时保留当前值
    const pick = (v, cur) => (v === undefined || v === null || v === '') ? cur : v;

    // 人数上限不能小于已报名人数
    const maxPlayers = pick(config.maxPlayers, t.maxPlayers || 0);
    if (maxPlayers > 0 && players.length > maxPlayers) {
      return { error: `最大参赛人数（${maxPlayers}）不能小于已报名人数（${players.length}）` };
    }
    // 桌数上限不能小于已开桌数
    const maxTables = pick(config.maxTables, t.maxTables || 0);
    if (maxTables > 0) {
      const opened = players.reduce((m, p) => Math.max(m, p.tableNo || 1), 0);
      if (opened > maxTables) {
        return { error: `桌数上限（${maxTables}）不能小于已开桌数（${opened}）` };
      }
    }
    // 每桌人数不能小于当前某桌的最大实坐人数
    const tableSize = pick(config.tableSize, t.tableSize || DEFAULT_TABLE_SIZE);
    if (tableSize > 0 && tableSize < MAX_TABLE_SIZE) {
      const byTable = {};
      players.forEach(p => { byTable[p.tableNo || 1] = (byTable[p.tableNo || 1] || 0) + 1; });
      const maxSitting = Object.values(byTable).reduce((m, n) => Math.max(m, n), 0);
      if (maxSitting > tableSize) {
        return { error: `每桌人数（${tableSize}）小于当前最满一桌的实坐人数（${maxSitting}），请先调整选手座位` };
      }
    }

    // 盲注结构（支持预设与自定义，逻辑与 createTournament 一致）
    let blindStructure = null;
    const nextType = pick(config.type, t.type);
    if (config.customBlindStructure) {
      blindStructure = {
        name: config.blindStructureName || '自定义结构',
        startingStack: config.startingStack || 10000,
        levels: config.customBlindStructure,
      };
    } else {
      // 统一查询：显式结构 key 优先 → 其次按赛事类型（娱乐赛 key 与 type 同名）→ 都取不到则保持原结构
      blindStructure = getStructure(config.blindStructureKey) || getStructure(nextType) || null;
    }

    // 分阶段时长：新表单传入时优先使用，否则保留旧值，再否则用单一 levelDuration
    const levelDurations = config.levelDurations && typeof config.levelDurations === 'object' ? config.levelDurations : (t.levelDurations || {
      earlyDuration: t.levelDuration || 1200,
      lateDuration: t.levelDuration || 1200,
      lateLevelStart: 11,
    });

    // 票制字段：报名 / Rebuy / Addon 所需门票数；金额按「门票数 × 门票价格」自动折算
    // 所有赛事报名门票均允许 0（= 免费 / 仅扣硬门槛票）；字段缺失才按 1 张兜底
    const entryTicketsRaw = pick(config.entryTickets, t.entryTickets);
    const entryTickets = (entryTicketsRaw === undefined || entryTicketsRaw === null || entryTicketsRaw === '')
      ? 1 : Math.max(0, parseInt(entryTicketsRaw, 10) || 0);
    const rebuyTickets = Math.max(1, pick(config.rebuyTickets, t.rebuyTickets || 1));
    const addonTickets = Math.max(1, pick(config.addonTickets, t.addonTickets || 1));
    const ticketPrice = getSettings().ticketPrice || 100;
    const buyIn = pick(config.buyIn, entryTickets * ticketPrice);
    const rebuyAmount = pick(config.rebuyAmount, rebuyTickets * ticketPrice);
    const addonAmount = pick(config.addonAmount, addonTickets * ticketPrice);

    const updates = {
      name: pick(config.name, t.name),
      clubName: pick(config.clubName, t.clubName), // 表单不收集 clubName，保留原值
      startTime: config.startTime !== undefined ? config.startTime : t.startTime,
      entryTickets,
      rebuyTickets,
      addonTickets,
      buyIn,
      entryFee: pick(config.entryFee, t.entryFee),
      levelDuration: pick(config.levelDuration, t.levelDuration),
      levelDurations,
      rebuyEnabled: pick(config.rebuyEnabled, t.rebuyEnabled),
      rebuyAmount,
      rebuyMaxLevels: pick(config.rebuyMaxLevels, t.rebuyMaxLevels),
      rebuyMaxTimes: pick(config.rebuyMaxTimes, t.rebuyMaxTimes),
      addonEnabled: pick(config.addonEnabled, t.addonEnabled),
      addonAmount,
      addonStack: pick(config.addonStack, t.addonStack),
      addonMaxLevels: pick(config.addonMaxLevels, pick(t.addonMaxLevels, t.rebuyMaxLevels || 6)),
      addonMaxTimes: pick(config.addonMaxTimes, t.addonMaxTimes !== undefined ? t.addonMaxTimes : 1),
      maxPlayers,
      maxTables,
      signupDeadlineMinutes: pick(config.signupDeadlineMinutes, t.signupDeadlineMinutes || 0),
      lateRegLevels: pick(config.lateRegLevels, t.lateRegLevels || 0),
      guarantee: pick(config.guarantee, t.guarantee || 0),
      tableSize,
      breakInterval: pick(config.breakInterval, t.breakInterval || 4),
      breakDuration: pick(config.breakDuration, t.breakDuration || 600),
      // 奖励圈配置
      type: config.type !== undefined ? config.type : (t.type || 'daily'),
      tags: config.tags !== undefined
        ? (Array.isArray(config.tags) ? config.tags.map(x => String(x).trim()).filter(Boolean).slice(0, 8) : [])
        : (Array.isArray(t.tags) ? t.tags : []),
      features: config.features !== undefined ? String(config.features || '').trim().slice(0, 40) : (t.features || ''),
      payoutPlaces: config.payoutPlaces !== undefined ? config.payoutPlaces : (t.payoutPlaces || 0),
      payoutTickets: config.payoutTickets !== undefined ? config.payoutTickets : (t.payoutTickets || []),
      payoutMonthlyTickets: config.payoutMonthlyTickets !== undefined ? config.payoutMonthlyTickets : (t.payoutMonthlyTickets || []),
      payoutPoints: config.payoutPoints !== undefined ? config.payoutPoints : (t.payoutPoints || []),
      customRewards: config.customRewards !== undefined ? config.customRewards : (t.customRewards || []),
      specialPrizes: config.specialPrizes !== undefined ? config.specialPrizes : (t.specialPrizes || []),
      manualRewardsSet: (config.payoutTickets !== undefined || config.payoutMonthlyTickets !== undefined || config.payoutPoints !== undefined)
        ? !!((config.payoutTickets && config.payoutTickets.length)
          || (config.payoutMonthlyTickets && config.payoutMonthlyTickets.length)
          || (config.payoutPoints && config.payoutPoints.length))
        : !!t.manualRewardsSet,
      dynamicRewards: config.dynamicRewards !== undefined ? !!config.dynamicRewards : !!t.dynamicRewards,
      // 通用双模式奖励
      placesAuto: config.placesAuto !== undefined ? !!config.placesAuto : !!t.placesAuto,
      placesPct: config.placesPct !== undefined ? config.placesPct : (t.placesPct || 15),
      rewardAuto: config.rewardAuto !== undefined ? !!config.rewardAuto : !!t.rewardAuto,
      rewardPct: config.rewardPct !== undefined ? config.rewardPct : (t.rewardPct || 20),
      rewardPointsPer: config.rewardPointsPer !== undefined && config.rewardPointsPer !== null && config.rewardPointsPer !== ''
        ? Math.max(0, parseInt(config.rewardPointsPer, 10) || 0)
        : (t.rewardPointsPer !== undefined ? Math.max(0, parseInt(t.rewardPointsPer, 10) || 0) : 20),
      rewardMinPlayers: config.rewardMinPlayers !== undefined && config.rewardMinPlayers !== null && config.rewardMinPlayers !== ''
        ? Math.max(1, parseInt(config.rewardMinPlayers, 10) || 20)
        : (t.rewardMinPlayers !== undefined ? Math.max(1, parseInt(t.rewardMinPlayers, 10) || 20) : 20),
      rewardMinBasis: config.rewardMinBasis !== undefined ? config.rewardMinBasis
        : (t.rewardMinBasis === 'tickets' ? 'tickets' : 'players'),
      rewardPlacesCfg: config.payoutPlaces !== undefined
        ? Math.max(0, parseInt(config.payoutPlaces, 10) || 0)
        : (config.rewardPlacesCfg !== undefined && config.rewardPlacesCfg !== null
          ? Math.max(0, parseInt(config.rewardPlacesCfg, 10) || 0)
          : (t.rewardPlacesCfg !== undefined && t.rewardPlacesCfg !== null
            ? Math.max(0, parseInt(t.rewardPlacesCfg, 10) || 0)
            : (Math.max(0, parseInt(t.payoutPlaces, 10) || 0)))),
      // 多门店：举办门店（config 未提供或为空时保留原值，绝不被空串清掉）
      storeId: (config.storeId !== undefined && config.storeId) ? config.storeId : t.storeId,
    };

    if (blindStructure) {
      // 起始筹码：管理员显式指定优先，否则使用结构建议值
      updates.startingStack = Math.max(1, parseInt(config.startingStack, 10) || blindStructure.startingStack);
      updates.blindStructure = blindStructure.levels;
      updates.blindStructureName = blindStructure.name;
    } else {
      // 未切换盲注结构：保持原盲注表，仅更新级别时长
      updates.blindStructure = t.blindStructure;
      updates.blindStructureName = t.blindStructureName;
      updates.startingStack = config.startingStack || t.startingStack;
    }

    // 起始筹码变化 → 已报名选手筹码同步更新（确保全员一致）
    if (players.length && updates.startingStack !== t.startingStack) {
      const newPlayers = players.map(p => {
        // 仅未开始的比赛，registered 状态选手统一按新起始筹码
        return p.status === 'registered'
          ? { ...p, stack: updates.startingStack }
          : p;
      });
      updates.players = newPlayers;
    }

    const effType = updates.type || t.type || 'daily';
    if (updates.dynamicRewards === true && effType !== 'entertainment_bounty') {
      updates.placesAuto = true;
      updates.rewardAuto = true;
    }

    const updated = updateTournament(id, updates);
    // 动态奖励对齐：编辑开启赏金 dynamicRewards 或通用双模式（名次/奖励任一动态）时，
    // 按当前报名人数重算一次奖励圈
    if (updated) {
      const bm = updated.type === 'entertainment_bounty' && updated.dynamicRewards;
      const gm = !bm && (updated.placesAuto || updated.rewardAuto);
      if (bm || gm) return refreshDynamicRewards(id);
    }
    return updated;
  }

  // 比赛控制 =======

  // 开始比赛
  function startTournament(id) {
    const t = getTournament(id);
    if (!t) return null;
    const now = new Date();
    const duration = getLevelDuration(t, 0);
    const endTime = new Date(now.getTime() + duration * 1000);

    // 所有已登记选手转为进行中
    const players = (t.players || []).map(p => {
      if (p.status === 'registered') {
        return { ...p, status: 'playing' };
      }
      return p;
    });

    return updateTournament(id, {
      status: 'running',
      startedAt: now.toISOString(),
      currentLevel: 0,
      levelEndTime: endTime.toISOString(),
      pausedTimeRemaining: null,
      isOnBreak: false,
      players,
    });
  }

  // 暂停比赛
  function pauseTournament(id) {
    const t = getTournament(id);
    if (!t || t.status !== 'running') return null;
    const remaining = Math.max(0, Math.floor((new Date(t.levelEndTime) - new Date()) / 1000));
    return updateTournament(id, {
      status: 'paused',
      pausedTimeRemaining: remaining,
    });
  }

  // 恢复比赛
  function resumeTournament(id) {
    const t = getTournament(id);
    if (!t || t.status !== 'paused') return null;
    const duration = getLevelDuration(t, t.currentLevel || 0);
    const remaining = t.pausedTimeRemaining || duration;
    const endTime = new Date(new Date().getTime() + remaining * 1000);
    return updateTournament(id, {
      status: 'running',
      levelEndTime: endTime.toISOString(),
      pausedTimeRemaining: null,
    });
  }

  // 判断是否需要休息（在当前级别之后）。最后一级别之后不再安排休息，避免末级被重复计时
  function shouldBreakAfter(t) {
    if (!t.breakInterval || t.breakInterval <= 0) return false;
    if (t.currentLevel >= (t.blindStructure.length - 1)) return false;
    return (t.currentLevel + 1) % t.breakInterval === 0;
  }

  // 升级盲注
  function nextLevel(id) {
    const t = getTournament(id);
    if (!t) return null;
    const nextLv = t.currentLevel + 1;
    if (nextLv >= t.blindStructure.length) return t;

    // 休息中升级：直接进入下一级别，不再重复判断休息（避免休息死循环）
    if (t.isOnBreak) {
      const duration = getLevelDuration(t, nextLv);
      const endTime = new Date(new Date().getTime() + duration * 1000);
      return updateTournament(id, {
        currentLevel: nextLv,
        isOnBreak: false,
        levelEndTime: endTime.toISOString(),
      });
    }

    // 判断是否进入休息（基于当前级别结束之后）
    const willBreak = shouldBreakAfter(t);
    const duration = willBreak ? t.breakDuration : getLevelDuration(t, nextLv);
    const endTime = new Date(new Date().getTime() + duration * 1000);

    return updateTournament(id, {
      currentLevel: nextLv,
      levelEndTime: endTime.toISOString(),
      isOnBreak: willBreak,
    });
  }

  // 降级盲注
  function prevLevel(id) {
    const t = getTournament(id);
    if (!t) return null;
    if (t.currentLevel <= 0) return t;
    const prevLv = t.currentLevel - 1;
    const duration = getLevelDuration(t, prevLv);
    const endTime = new Date(new Date().getTime() + duration * 1000);
    return updateTournament(id, {
      currentLevel: prevLv,
      levelEndTime: endTime.toISOString(),
      isOnBreak: false,
    });
  }

  // 重置当前级别倒计时
  function resetLevelTimer(id) {
    const t = getTournament(id);
    if (!t) return null;
    const duration = t.isOnBreak ? t.breakDuration : getLevelDuration(t, t.currentLevel || 0);
    const endTime = new Date(new Date().getTime() + duration * 1000);
    return updateTournament(id, {
      levelEndTime: endTime.toISOString(),
      pausedTimeRemaining: null,
    });
  }

  // 快进当前级别倒计时（用于测试或人工推进）
  function fastForwardTimer(id, seconds) {
    const t = getTournament(id);
    if (!t || (t.status !== 'running' && t.status !== 'paused')) return null;
    seconds = Math.max(0, Math.floor(seconds || 0));
    if (seconds <= 0) return t;

    if (t.status === 'paused') {
      const remaining = Math.max(0, (t.pausedTimeRemaining || 0) - seconds);
      return updateTournament(id, { pausedTimeRemaining: remaining });
    }

    if (!t.levelEndTime) return t;
    const now = new Date();
    const end = new Date(t.levelEndTime);
    const newEnd = new Date(Math.max(now.getTime(), end.getTime() - seconds * 1000));
    return updateTournament(id, { levelEndTime: newEnd.toISOString() });
  }

  // 自动升级（倒计时归零时调用）
  function autoAdvance(id) {
    const t = getTournament(id);
    if (!t || t.status !== 'running') return null;
    const remaining = getRemainingTime(id);
    if (remaining > 0) return t;

    // 如果在休息中，休息结束后进入下一级别
    if (t.isOnBreak) {
      const nextLv = t.currentLevel + 1;
      if (nextLv >= t.blindStructure.length) {
        // 最后一级之后的休息：只结束休息，不再升级
        const duration = getLevelDuration(t, t.currentLevel || 0);
        const endTime = new Date(new Date().getTime() + duration * 1000);
        return updateTournament(id, {
          isOnBreak: false,
          levelEndTime: endTime.toISOString(),
        });
      }
      return nextLevel(id);
    }

    // 如果当前级别结束后需要休息，进入休息
    if (shouldBreakAfter(t)) {
      const endTime = new Date(new Date().getTime() + t.breakDuration * 1000);
      return updateTournament(id, {
        currentLevel: t.currentLevel, // 级别不变，但进入休息
        isOnBreak: true,
        levelEndTime: endTime.toISOString(),
      });
    }

    // 正常升级
    return nextLevel(id);
  }

  // 结束比赛
  function finishTournament(id) {
    const t = getTournament(id);
    if (!t) return null;
    // 结束比赛（保留最终桌位信息，不自动并桌）
    const updated = updateTournament(id, {
      status: 'finished',
      finishedAt: new Date().toISOString(),
      levelEndTime: null,
      isOnBreak: false,
    });
    // （线上注册用户由服务器 recordTournamentHistory 发放；本地会员数据只在浏览器，须在此结算，二者 id 前缀互斥不重复）
    if (updated) awardLocalMemberRewards(updated.id);
    return updated;
  }

  // 结算本地会员奖励（幂等：t._localAwarded 置位后不再重复发放）
  function awardLocalMemberRewards(tournamentId) {
    const t = getTournament(tournamentId);
    if (!t || t.status !== 'finished' || t._localAwarded) return t;
    const standings = getFinalStandings(tournamentId);
    const changes = { _localAwarded: true };
    const _seasonCfg = getSeasonConfig(); // 分赛季积分：结算打标用
    let any = false;
    for (const s of standings) {
      const p = s;
      const memberId = p && p.memberId;
      // 仅结算本地会员（id_ 前缀或不存在于服务器账号体系的浏览器端会员）；线上 u_ 由服务器发放
      if (!memberId || String(memberId).indexOf('u_') === 0) continue;
      const m = getMember(memberId);
      if (!m) continue;
      const r = computePlayerReward(t, s.position);
      const inPayout = r.inPayout;
      const cashed = inPayout || s.prize > 0;
      const upd = {};
      if (r.tickets > 0) { upd.tickets = (m.tickets || 0) + r.tickets; }
      if (r.monthly > 0) { upd.monthlyTickets = (m.monthlyTickets || 0) + r.monthly; }
      if (r.points > 0) { upd.points = (m.points || 0) + r.points; }
      if (Object.keys(upd).length === 0) continue;
      updateMember(memberId, upd);
      const tName = t.name || '未命名比赛';
      // 名次口语化：冠军 / 亚军 / 季军 / 第N名（与服务器结算流水口径一致）
      const posTitle = s.position === 1 ? '冠军' : (s.position === 2 ? '亚军' : (s.position === 3 ? '季军' : `第${s.position}名`));
      if (r.tickets > 0) {
        addTransaction({
          memberId, type: 'ticket_award', amount: 0, ticketCount: r.tickets,
          desc: `比赛「${tName}」${posTitle}奖励 ${r.tickets} 张门票`, tournamentId,
        });
      }
      if (r.monthly > 0) {
        addTransaction({
          memberId, type: 'monthly_ticket_award', amount: 0, ticketCount: r.monthly,
          desc: `比赛「${tName}」${posTitle}奖励 ${r.monthly} 张月票`, tournamentId,
        });
      }
      if (r.points > 0) {
        addTransaction({
          memberId, type: 'points_award', amount: 0, ticketCount: 0, points: r.points,
          desc: `比赛「${tName}」${posTitle}奖励 ${r.points} 积分`, tournamentId,
        });
      }
      // 日常赛冠军额外获得 1 张冠军卡
      if (s.position === 1 && t.type === 'daily') {
        updateMember(memberId, { championCards: (m.championCards || 0) + 1 });
        addTransaction({
          memberId, type: 'champion_card_award', amount: 0, ticketCount: 1,
          desc: `日常赛「${tName}」冠军奖励 1 张冠军卡`, tournamentId,
        });
      }
      // 写入历史记录（幂等，按 tournamentId 去重）
      const history = Array.isArray(m.history) ? m.history : [];
      if (!history.some(h => h.tournamentId === t.id)) {
        history.unshift({
          tournamentId: t.id,
          tournamentName: t.name || '未命名比赛',
          tournamentType: t.type || 'daily',
          date: t.finishedAt || new Date().toISOString(),
          startedAt: t.startedAt || '',   // 比赛开赛时间（用户端战绩展示用）
          finishedAt: t.finishedAt || '', // 比赛结束时间（用户端战绩展示用）
          buyIn: t.buyIn || 0,
          position: s.position,
          totalPlayers: (t.players || []).length,
          prize: s.prize || 0,
          points: r.points || 0,
          ticketsAwarded: r.tickets || 0,
          monthlyAwarded: r.monthly || 0,
          cashed,
          // 分赛季积分排名：按比赛结束时间归属赛季（与 server 结算同口径）
          seasonId: resolveSeasonByDate(t.finishedAt, _seasonCfg.seasons, _seasonCfg.defaultSeasonId),
          // 名次口语化：冠军 / 亚军 / 季军 / 第N名（与 server 结算同表达式，不再用「进圈」标签）
          result: s.position === 1 ? '冠军' : (s.position === 2 ? '亚军' : (s.position === 3 ? '季军' : `第${s.position}名`)),
        });
        updateMember(memberId, { history });
      }
      any = true;
    }
    if (any) updateTournament(tournamentId, changes);
    return t;
  }

  // 设置当前操作人（后台登录管理员）：用于本地流水 operator 标记
  function setOperator(name) { localOperator = String(name || '').trim(); }

  // 剩 1 人 6 秒后自动完赛（期间复活/回赛取消）；autoFinishAt 供大屏提示
  const autoFinishTimers = {};
  function cancelAutoFinish(tournamentId) {
    if (autoFinishTimers[tournamentId]) {
      clearTimeout(autoFinishTimers[tournamentId]);
      delete autoFinishTimers[tournamentId];
    }
    const t = getTournament(tournamentId);
    if (t && t.autoFinishAt) updateTournament(tournamentId, { autoFinishAt: null });
  }
  function scheduleAutoFinish(tournamentId, delayMs) {
    cancelAutoFinish(tournamentId);
    const t = getTournament(tournamentId);
    if (!t) return;
    const delay = (delayMs !== undefined && delayMs !== null) ? Math.max(50, Number(delayMs) || 6000) : 6000;
    updateTournament(tournamentId, { autoFinishAt: Date.now() + delay });
    autoFinishTimers[tournamentId] = setTimeout(() => {
      delete autoFinishTimers[tournamentId];
      const cur = getTournament(tournamentId);
      if (!cur || cur.status !== 'running') return;
      const alive = (cur.players || []).filter(p => p.status !== 'eliminated').length;
      if (alive === 1) {
        finishTournament(tournamentId);
        broadcastUpdate(tournamentId);
      }
    }, delay);
  }

  // 多桌管理 =======

  // 查找空位（在所有已有桌的空位中随机抽取；淘汰选手座位视为空位）
  function findFreeSeat(t, players) {
    const size = t.tableSize || DEFAULT_TABLE_SIZE;
    const seated = (players || []).filter(p => p.status !== 'eliminated');
    const occupied = new Set(seated.map(p => `${p.tableNo}_${p.seatNo}`));
    let maxTable = 0;
    seated.forEach(p => {
      if ((p.tableNo || 0) > maxTable) maxTable = p.tableNo;
    });
    // 收集所有现有桌的空位，随机抽取一张
    const emptySeats = [];
    for (let tn = 1; tn <= Math.max(1, maxTable); tn++) {
      for (let sn = 1; sn <= size; sn++) {
        if (!occupied.has(tn + '_' + sn)) emptySeats.push({ tableNo: tn, seatNo: sn });
      }
    }
    if (emptySeats.length > 0) {
      const idx = Math.floor(Math.random() * emptySeats.length);
      return emptySeats[idx];
    }
    // 所有现有桌都满了，开新桌
    return { tableNo: maxTable + 1, seatNo: 1 };
  }

  // 获取桌位布局（仅存活选手）
  function getTableLayout(tournamentId) {
    const t = getTournament(tournamentId);
    if (!t) return [];
    const size = t.tableSize || DEFAULT_TABLE_SIZE;
    const players = (t.players || []).filter(p => p.status !== 'eliminated');
    const maxTable = players.reduce((max, p) => Math.max(max, p.tableNo || 1), 1);
    const tables = [];
    for (let tn = 1; tn <= maxTable; tn++) {
      tables.push({
        tableNo: tn,
        size,
        players: players.filter(p => (p.tableNo || 1) === tn),
      });
    }
    return tables;
  }

  // 重新平衡桌位（自动并桌，存活选手随机重排座位）
  function rebalanceTables(tournamentId) {
    const t = getTournament(tournamentId);
    if (!t) return null;
    const players = (t.players || []).slice();
    const alive = players.filter(p => p.status !== 'eliminated');
    const eliminated = players.filter(p => p.status === 'eliminated');
    const size = t.tableSize || DEFAULT_TABLE_SIZE;
    // Fisher-Yates 随机打乱座位顺序
    for (let i = alive.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [alive[i], alive[j]] = [alive[j], alive[i]];
    }
    alive.forEach((p, i) => {
      p.tableNo = Math.floor(i / size) + 1;
      p.seatNo = (i % size) + 1;
    });
    updateTournament(tournamentId, { players: [...alive, ...eliminated] });
    return t;
  }

  // 手动换桌/换座位
  function movePlayer(tournamentId, playerId, tableNo, seatNo) {
    const t = getTournament(tournamentId);
    if (!t) return { error: '比赛不存在' };
    const size = t.tableSize || DEFAULT_TABLE_SIZE;
    if (!tableNo || tableNo < 1) return { error: '桌号无效' };
    if (!seatNo || seatNo < 1 || seatNo > size) return { error: `座位号必须在 1-${size} 之间` };

    const players = t.players || [];
    const conflict = players.find(p =>
      p.id !== playerId && p.tableNo === tableNo && p.seatNo === seatNo && p.status !== 'eliminated'
    );
    if (conflict) return { error: `第${tableNo}桌 ${seatNo}号座位已被 ${conflict.name} 占用` };

    const updated = players.map(p => p.id === playerId ? { ...p, tableNo, seatNo } : p);
    updateTournament(tournamentId, { players: updated });
    return updated.find(p => p.id === playerId);
  }

  // 选手管理 =======

  // 赏金猎人动态奖励（store 与 server 同函数体，禁止单端私改）：进圈≈n*20%（3~12 名），
  // 门票第 i 名 = max(1, ceil(n/8) - i)；不发月票，积分 = 奖励门票 × pointsPer（默认 20，0 = 不发）
  function computeBountyPayouts(n, pointsPer) {
    n = Math.max(0, parseInt(n, 10) || 0);
    if (n <= 0) return { places: 0, tickets: [], monthly: [], points: [] };
    let per = 20;
    if (pointsPer !== undefined && pointsPer !== null && pointsPer !== '') {
      per = Math.max(0, parseInt(pointsPer, 10) || 0);
    }
    const places = Math.max(3, Math.min(12, Math.round(n * 0.2)));
    const head = Math.max(1, Math.ceil(n / 8));
    const tickets = [], monthly = [], points = [];
    for (let i = 0; i < places; i++) {
      const tk = Math.max(1, head - i);
      tickets.push(tk);
      monthly.push(0);
      points.push(per > 0 ? Math.max(10, tk * per) : 0);
    }
    return { places, tickets, monthly, points };
  }

  // 通用双模式动态奖励：进圈名次随报名数动态、名次奖励按门票池动态，两维互不绑定（与 server 同函数体，禁止单端私改）。
  // 报名 ≥ rewardMinPlayers（默认 20）才动态，否则回落固定（前三名 3/2/1，积分=门票×rewardPointsPer，不发月票）。
  // placesAuto → 进圈 = max(3, min(15, round(n*placesPct/100)))，否则用手填 payoutPlaces（调用方传 manualPlaces）；
  // rewardAuto → 门票池 = floor((报名+Rebuy+Addon)×rewardPct/100) 按名次线性递减瓜分，积分 = 奖励门票×rewardPointsPer（默认 20，0 = 不发）。
  function fixedFallbackRewards(t) {
    const n = Math.max(0, (t && t.players) ? t.players.length : 0);
    if (n <= 0) return { places: 0, tickets: [], monthly: [], points: [] };
    const rows = Math.min(3, n);
    const per = (t.rewardPointsPer !== undefined && t.rewardPointsPer !== null && t.rewardPointsPer !== '')
      ? Math.max(0, parseInt(t.rewardPointsPer, 10) || 0) : 20;
    const tickets = [], monthly = [], points = [];
    for (let i = 0; i < rows; i++) {
      const tk = Math.max(1, 3 - i);
      tickets.push(tk);
      monthly.push(0);
      points.push(per > 0 ? tk * per : 0);
    }
    return { places: rows, tickets, monthly, points };
  }
  // 固定回落基准：管理员配置过手动奖励表(manualRewardsSet)则原样使用；
  // 否则回落到「前三名小奖」（与 server 端 computeFixedRewards 同一函数体）
  function computeFixedRewards(t) {
    if (t && t.manualRewardsSet) {
      const mt = Array.isArray(t.payoutTickets) ? t.payoutTickets : [];
      const mm = Array.isArray(t.payoutMonthlyTickets) ? t.payoutMonthlyTickets : [];
      const mp = Array.isArray(t.payoutPoints) ? t.payoutPoints : [];
      const maxLen = Math.max(mt.length, mm.length, mp.length);
      let places = Math.max(0, parseInt(t.payoutPlaces, 10) || 0);
      if (places <= 0) places = maxLen;
      if (places <= 0) places = 3;
      const rows = Math.min(places, maxLen);
      const tickets = [], monthly = [], points = [];
      for (let i = 0; i < rows; i++) {
        tickets.push(Math.max(0, parseInt(mt[i], 10) || 0));
        monthly.push(Math.max(0, parseInt(mm[i], 10) || 0));
        points.push(Math.max(0, parseInt(mp[i], 10) || 0));
      }
      return { places, tickets, monthly, points, manual: true };
    }
    return fixedFallbackRewards(t);
  }
  function computeAutoPayouts(t) {
    const players = (t && Array.isArray(t.players)) ? t.players : [];
    const n = players.length;
    const minPlayers = (t.rewardMinPlayers !== undefined && t.rewardMinPlayers !== null && t.rewardMinPlayers !== '')
      ? Math.max(1, parseInt(t.rewardMinPlayers, 10) || 20) : 20;
    // 触发门槛比较值：按「报名人数」(players) 或「总票数」(报名票+Rebuy票+Addon票) 计算
    const entryT = Math.max(1, parseInt(t.entryTickets, 10) || 1);
    const rebuyT = Math.max(1, parseInt(t.rebuyTickets, 10) || 1);
    const addonT = Math.max(1, parseInt(t.addonTickets, 10) || 1);
    const rebuyN = players.reduce((s, p) => s + (p.rebuyCount || 0), 0);
    const addonN = players.reduce((s, p) => s + (p.addonCount || 0), 0);
    const triggerVal = (t.rewardMinBasis === 'tickets') ? (n * entryT + rebuyN * rebuyT + addonN * addonT) : n;
    // 动态奖励池触发门槛：未达 rewardMinPlayers（按所选依据） → 固定奖励回落（仅池模式；
    // 名次动态+手动奖励不受影响，手动表从创建起原样保留）
    if (t.rewardAuto && triggerVal < minPlayers) return computeFixedRewards(t);

    // 固定名次：优先取「动态池固定名次配置」（<20 回落不会覆盖它），否则用手填 payoutPlaces
    let places = (t.rewardPlacesCfg !== undefined && t.rewardPlacesCfg !== null)
      ? Math.max(0, parseInt(t.rewardPlacesCfg, 10) || 0)
      : Math.max(0, parseInt(t.payoutPlaces, 10) || 0);
    if (t.placesAuto) {
      const pct = Math.max(1, Math.min(100, parseInt(t.placesPct, 10) || 15));
      places = Math.max(3, Math.min(15, Math.round(n * pct / 100)));
      if (places > n) places = Math.max(3, n); // 名次不超当前报名
    }
    if (places <= 0) return { places: 0, tickets: [], monthly: [], points: [] };

    const tickets = [], monthly = [], points = [];
    if (!t.rewardAuto) {
      // 手动奖励表：动态名次下保留管理员原表行数（不补零不截断），仅返回需更新的 places 与 manual 标记
      const mt = Array.isArray(t.payoutTickets) ? t.payoutTickets : [];
      const mm = Array.isArray(t.payoutMonthlyTickets) ? t.payoutMonthlyTickets : [];
      const mp = Array.isArray(t.payoutPoints) ? t.payoutPoints : [];
      const rows = Math.min(places, Math.max(mt.length, mm.length, mp.length));
      for (let i = 0; i < rows; i++) {
        tickets.push(Math.max(0, parseInt(mt[i], 10) || 0));
        monthly.push(Math.max(0, parseInt(mm[i], 10) || 0));
        points.push(Math.max(0, parseInt(mp[i], 10) || 0));
      }
      return { places, tickets, monthly, points, manual: true };
    }

    // 动态门票池：池 = (报名票 + Rebuy票 + Addon票) × rewardPct%
    const totalIn = n * entryT + rebuyN * rebuyT + addonN * addonT;
    const pct = Math.max(1, Math.min(100, parseInt(t.rewardPct, 10) || 20));
    const pool = Math.floor(totalIn * pct / 100);
    // 积分折算：每张奖励门票 → rewardPointsPer 积分（0 = 只发门票不发积分）
    const per = (t.rewardPointsPer !== undefined && t.rewardPointsPer !== null && t.rewardPointsPer !== '')
      ? Math.max(0, parseInt(t.rewardPointsPer, 10) || 0)
      : 20;
    // 线性递减权重瓜分：第 i 名（0-based）权重 = places - i；先 floor 各名次，余量追加给冠军。
    // 门票定稿后再折算积分，保证积分与最终门票严格一致。
    const sumW = places * (places + 1) / 2;
    const raw = [];
    let allocated = 0;
    for (let i = 0; i < places; i++) {
      const w = places - i;
      let tk = Math.floor(pool * w / sumW);
      if (tk < 0) tk = 0;
      raw.push(tk);
      allocated += tk;
    }
    raw[0] += Math.max(0, pool - allocated);
    for (let i = 0; i < places; i++) {
      tickets.push(raw[i]);
      monthly.push(0); // 动态奖励不发放月票
      points.push(per > 0 ? Math.max(0, raw[i] * per) : 0);
    }
    return { places, tickets, monthly, points };
  }

  // 刷新动态奖励（赏金猎人 dynamicRewards 或通用双模式任一开启时），未结束才执行
  function refreshDynamicRewards(tournamentId) {
    const t = getTournament(tournamentId);
    if (!t || t.status === 'finished') return t;
    // 赏金猎人快捷动态：仅当未显式使用通用双模式（上方方案未设动态）时采用猎头内置公式；
    // 若管理员在上方把「进圈名次/每名奖励」设为动态，则统一走通用计算（尊重自定义参数）
    const bountyMode = t.type === 'entertainment_bounty' && t.dynamicRewards && !t.placesAuto && !t.rewardAuto;
    const generalMode = !bountyMode && (t.placesAuto || t.rewardAuto);
    if (!bountyMode && !generalMode) return t;
    const n = (t.players || []).length;
    const minPlayers = (t.rewardMinPlayers !== undefined && t.rewardMinPlayers !== null && t.rewardMinPlayers !== '')
      ? Math.max(1, parseInt(t.rewardMinPlayers, 10) || 20) : 20;
    // 触发门槛比较值：按「报名人数」或「总票数」计算
    const _eT = Math.max(1, parseInt(t.entryTickets, 10) || 1);
    const _rT = Math.max(1, parseInt(t.rebuyTickets, 10) || 1);
    const _aT = Math.max(1, parseInt(t.addonTickets, 10) || 1);
    const _rN = (t.players || []).reduce((s, p) => s + (p.rebuyCount || 0), 0);
    const _aN = (t.players || []).reduce((s, p) => s + (p.addonCount || 0), 0);
    const triggerVal = (t.rewardMinBasis === 'tickets') ? (n * _eT + _rN * _rT + _aN * _aT) : n;
    let r;
    // 触发门槛仅约束「动态门票池」与赏金快捷动态；纯「进圈名次动态（手动奖励）」不受门槛影响
    if (triggerVal < minPlayers && (t.rewardAuto || bountyMode)) {
      // 未达触发门槛：固定奖励（手动表有内容则用，否则默认前三名小奖）
      r = computeFixedRewards(t);
    } else if (bountyMode) {
      r = computeBountyPayouts(n, t.rewardPointsPer);
    } else {
      r = computeAutoPayouts(t);
    }
    if (!r) return t;
    const updates = { payoutPlaces: r.places };
    // 手动奖励表（manual:true）：只同步名次，奖励表保持管理员原样，避免动态名次改写/截断
    if (r.manual !== true) {
      updates.payoutTickets = r.tickets;
      updates.payoutMonthlyTickets = r.monthly;
      updates.payoutPoints = r.points;
    }
    return updateTournament(tournamentId, updates);
  }

  // 添加选手（手动添加/报名共用，自动分配桌位）
  function addPlayer(tournamentId, playerData) {
    const t = getTournament(tournamentId);
    if (!t) return null;
    const players = t.players || [];
    const seat = findFreeSeat(t, players);

    const player = {
      id: genId(),
      name: (playerData.name || '未知选手').trim(),
      phone: playerData.phone || '',
      avatar: playerData.avatar || '',
      tableNo: playerData.tableNo || seat.tableNo,
      seatNo: playerData.seatNo || seat.seatNo,
      stack: Math.max(0, playerData.stack || t.startingStack),
      status: t.status === 'running' ? 'playing' : 'registered',
      buyInPaid: playerData.buyInPaid !== false,
      memberId: playerData.memberId || null,
      paymentMethod: playerData.paymentMethod || 'manual', // manual | balance | ticket | whitelist | champion_card | invitation（邀请赛仅验证邀请函）| invitation_ticket（邀请赛 + 扣门票）
      entryTicketsPaid: Number.isFinite(Number(playerData.entryTicketsPaid)) ? Number(playerData.entryTicketsPaid) : null, // 本次报名实扣门票数（退赛按此返还）
      inviteCode: playerData.inviteCode || null, // 邀请赛报名所用邀请码
      freeReason: playerData.freeReason || null, // 白名单免门票原因（周赛冠军/月赛冠军…），报名流水与大屏/后台可见
      rebuyCount: 0,
      addonCount: 0,
      registeredAt: new Date().toISOString(),
      eliminatedAt: null,
      finishPosition: null,
    };
    players.push(player);
    updateTournament(tournamentId, { players });
    // 赏金猎人赛：人数变化 → 奖励圈与奖励随报名数自动刷新（其余类型无影响）
    refreshDynamicRewards(tournamentId);
    return player;
  }

  // 批量添加选手（自动分配桌位）
  function addPlayers(tournamentId, names) {
    const t = getTournament(tournamentId);
    if (!t) return null;
    const added = [];
    for (const name of names) {
      if (!name.trim()) continue;
      const p = addPlayer(tournamentId, { name: name.trim() });
      if (p) added.push(p);
    }
    return added;
  }

  // 更新选手
  function updatePlayer(tournamentId, playerId, updates) {
    const t = getTournament(tournamentId);
    if (!t) return null;
    const players = (t.players || []).map(p => {
      if (p.id === playerId) return { ...p, ...updates };
      return p;
    });
    updateTournament(tournamentId, { players });
    return players.find(p => p.id === playerId);
  }

  // 删除选手（不退款，直接移除；退款请用 withdrawPlayer）
  function removePlayer(tournamentId, playerId) {
    const t = getTournament(tournamentId);
    if (!t) return false;
    const players = (t.players || []).filter(p => p.id !== playerId);
    updateTournament(tournamentId, { players });
    // 清理该选手相关的击杀记录（选手离场后其击杀关系不再有意义）
    removePlayerKills(tournamentId, playerId);
    // 赏金猎人赛：人数变化（退赛/删除）→ 奖励圈同步收缩
    refreshDynamicRewards(tournamentId);
    return true;
  }

  // 赏金猎人击杀标记（谁击杀了谁） =======

  // 计算每名选手的击杀数：{ playerId: count }
  function getKillCounts(tournamentId) {
    const t = getTournament(tournamentId);
    const counts = {};
    (t && Array.isArray(t.kills) ? t.kills : []).forEach(k => {
      if (!k || !k.killerId) return;
      counts[k.killerId] = (counts[k.killerId] || 0) + 1;
    });
    return counts;
  }

  // 记录一次击杀：killerId 击杀 victimId（被击杀者 Rebuy/复活后再被同一位击杀者淘汰也允许重复记录）
  function addKill(tournamentId, killerId, victimId) {
    const t = getTournament(tournamentId);
    if (!t) return { error: '比赛不存在' };
    if (t.status === 'finished') return { error: '比赛已结束，无法标记击杀' };
    if (t.type !== 'entertainment_bounty') return { error: '仅赏金猎人赛支持击杀标记' };
    const players = t.players || [];
    const killer = players.find(p => p.id === killerId);
    const victim = players.find(p => p.id === victimId);
    if (!killer || !victim) return { error: '选手不存在' };
    if (killerId === victimId) return { error: '不能击杀自己' };
    if (victim.status === 'eliminated') return { error: '对方已被淘汰，需先 Rebuy 复活后才能再次标记击杀' };
    const kills = (t.kills || []).concat({
      id: genId('k'),
      killerId,
      victimId,
      at: new Date().toISOString(),
    });
    return updateTournament(tournamentId, { kills });
  }

  // 撤销一条击杀记录
  function removeKill(tournamentId, killId) {
    const t = getTournament(tournamentId);
    if (!t) return { error: '比赛不存在' };
    const kills = (t.kills || []).filter(k => k && k.id !== killId);
    return updateTournament(tournamentId, { kills });
  }

  // 删除某选手关联的击杀记录（选手被移除/退赛后调用）
  function removePlayerKills(tournamentId, playerId) {
    const t = getTournament(tournamentId);
    if (!t || !playerId) return;
    const before = (t.kills || []).length;
    const kills = (t.kills || []).filter(k => k && k.killerId !== playerId && k.victimId !== playerId);
    if (kills.length !== before) updateTournament(tournamentId, { kills });
  }

  // 选手 rebuy (重新买入) - 会员自动从余额扣费
  function playerRebuy(tournamentId, playerId) {
    const t = getTournament(tournamentId);
    if (!t) return { error: '比赛不存在' };
    const player = (t.players || []).find(p => p.id === playerId);
    // 统一 Rebuy 规则（仅被淘汰 / 进行中 / 截止级别内 / 次数上限内）
    const check = canRebuy(t, player);
    if (check.error) return { error: check.error };

    // 会员扣门票（手动添加的选手不自动扣款，视为现金交易）
    const needTickets = Math.max(1, t.rebuyTickets || 1);
    if (player.memberId && needTickets > 0) {
      const member = getMember(player.memberId);
      if (!member) return { error: '会员不存在' };
      if (member.tickets < needTickets) {
        return { error: `门票不足：Rebuy 需 ${needTickets} 张门票，当前 ${member.tickets} 张，请先兑换或联系管理员` };
      }
      updateMember(member.id, { tickets: (member.tickets || 0) - needTickets });
      addTransaction({
        memberId: member.id, type: 'rebuy', amount: 0, ticketCount: -needTickets,
        desc: `Rebuy「${t.name}」（${needTickets} 张门票）`, tournamentId,
      });
    }

    // 座位重排：Rebuy 回归后若原座位已被占用（他人中途补位），自动分配新空位
    let reSeated = null;
    const others = (t.players || []).filter(p => p.id !== playerId && p.status !== 'eliminated');
    const seatTaken = others.some(p => p.tableNo === player.tableNo && p.seatNo === player.seatNo);
    if (seatTaken) {
      const free = findFreeSeat(t, others);
      reSeated = { tableNo: free.tableNo, seatNo: free.seatNo };
    }

    const players = (t.players || []).map(p => {
      if (p.id === playerId) {
        return {
          ...p,
          stack: t.startingStack, // rebuy 重置为起始筹码
          status: 'playing',
          rebuyCount: (p.rebuyCount || 0) + 1,
          eliminatedAt: null,
          finishPosition: null,
          ...(reSeated || {}),
        };
      }
      return p;
    });

    // 从淘汰记录中移除（如果存在）
    const eliminationOrder = (t.eliminationOrder || []).filter(id => id !== playerId);

    updateTournament(tournamentId, { players, eliminationOrder });
    refreshDynamicRewards(tournamentId); // rebuy 改变门票池 → 动态奖励同步
    return players.find(p => p.id === playerId);
  }

  // 选手 addon (附加买入) - 会员自动从余额扣费
  function playerAddon(tournamentId, playerId) {
    const t = getTournament(tournamentId);
    if (!t) return { error: '比赛不存在' };
    const player = (t.players || []).find(p => p.id === playerId);
    // 统一 Addon 规则（开启 / 在赛 / 截止级别内 / 次数上限内）
    const check = canAddon(t, player);
    if (check.error) return { error: check.error };

    const needTickets = Math.max(1, t.addonTickets || 1);
    if (player.memberId && needTickets > 0) {
      const member = getMember(player.memberId);
      if (!member) return { error: '会员不存在' };
      if (member.tickets < needTickets) {
        return { error: `门票不足：Addon 需 ${needTickets} 张门票，当前 ${member.tickets} 张，请先兑换或联系管理员` };
      }
      updateMember(member.id, { tickets: (member.tickets || 0) - needTickets });
      addTransaction({
        memberId: member.id, type: 'addon', amount: 0, ticketCount: -needTickets,
        desc: `Addon「${t.name}」（${needTickets} 张门票）`, tournamentId,
      });
    }

    const players = (t.players || []).map(p => {
      if (p.id === playerId) {
        return {
          ...p,
          stack: p.stack + (t.addonStack || t.startingStack),
          addonCount: (p.addonCount || 0) + 1,
        };
      }
      return p;
    });
    updateTournament(tournamentId, { players });
    refreshDynamicRewards(tournamentId); // addon 改变门票池 → 动态奖励同步
    return players.find(p => p.id === playerId);
  }

  // 淘汰选手
  function eliminatePlayer(tournamentId, playerId, position) {
    const t = getTournament(tournamentId);
    if (!t) return null;

    const players = t.players || [];
    const eliminationOrder = t.eliminationOrder || [];

    // 计算淘汰名次：当前剩余选手数（含此人）
    const remainingPlayers = players.filter(p => p.status !== 'eliminated').length;
    // 淘汰后此人名次 = 剩余人数（即第 remaining 名淘汰）
    const finishPos = position || remainingPlayers;

    const updatedPlayers = players.map(p => {
      if (p.id === playerId) {
        return {
          ...p,
          status: 'eliminated',
          eliminatedAt: new Date().toISOString(),
          finishPosition: finishPos,
        };
      }
      return p;
    });

    // 记录淘汰顺序
    if (!eliminationOrder.includes(playerId)) {
      eliminationOrder.push(playerId);
    }

    updateTournament(tournamentId, { players: updatedPlayers, eliminationOrder });

    const aliveAfter = updatedPlayers.filter(p => p.status !== 'eliminated').length;
    if ((t.status === 'running') && aliveAfter === 1 && updatedPlayers.length > 1) {
      scheduleAutoFinish(tournamentId);
    }

    return updatedPlayers.find(p => p.id === playerId);
  }

  // 复活选手 (取消淘汰)
  function revivePlayer(tournamentId, playerId) {
    const t = getTournament(tournamentId);
    if (!t) return null;
    const players = (t.players || []).map(p => {
      if (p.id === playerId) {
        return {
          ...p,
          status: 'playing',
          eliminatedAt: null,
          finishPosition: null,
        };
      }
      return p;
    });
    // 从淘汰记录中移除
    const eliminationOrder = (t.eliminationOrder || []).filter(id => id !== playerId);
    updateTournament(tournamentId, { players, eliminationOrder });
    // 复活 → 取消「剩 1 人自动结束」
    cancelAutoFinish(tournamentId);
    return players.find(p => p.id === playerId);
  }

  // 更新筹码
  function updatePlayerStack(tournamentId, playerId, stack) {
    return updatePlayer(tournamentId, playerId, { stack: Math.max(0, stack) });
  }

  // 获取选手排名 (按筹码排序，仅存活选手)
  function getPlayerRankings(tournamentId) {
    const t = getTournament(tournamentId);
    if (!t) return [];
    return [...(t.players || [])]
      .filter(p => p.status !== 'eliminated')
      .sort((a, b) => b.stack - a.stack);
  }

  // 报名系统 =======

  // 会员报名：校验门票 → 扣门票 → 自动入座
  function signupPlayer(tournamentId, { memberId } = {}) {
    const t = getTournament(tournamentId);
    if (!t) return { error: '比赛不存在' };
    // 统一报名规则校验（已结束 / 人数桌数已满 / 报名截止 / 开赛后迟到注册窗口）
    const check = canSignup(t);
    if (check.error) return { error: check.error };
    if (!t.players) t.players = [];

    const member = getMember(memberId);
    if (!member) return { error: '会员不存在' };
    if (member.disabled) return { error: `「${member.name}」已被禁用，无法报名` };

    // 重复报名检查
    if (t.players.some(p => p.memberId === memberId)) {
      return { error: `「${member.name}」已报名本场比赛` };
    }

    // 报名门票数：所有赛事都允许 0（0 = 免费报名，不扣门票）；邀请赛/月赛另有各自硬门槛
    const isChampionTournament = t.type === 'champion';
    const isInvitational = t.type === 'invitational';
    const isMonthly = t.type === 'monthly';
    // 显式 0 = 免费报名；缺字段（老数据）仍按 1 张
    const _etRaw = t.entryTickets;
    const needTickets = (_etRaw === undefined || _etRaw === null || _etRaw === '') ? 1 : Math.max(0, parseInt(_etRaw, 10) || 0);
    // 白名单会员按赛事类型免报名门票；冠军赛/月赛/邀请赛不豁免
    const waiveName = activeWhitelistReason(memberId, t);
    const myInvite = isInvitational ? unusedInvitationFor(memberId, tournamentId) : null;
    if (isInvitational) {
      // 邀请赛：先验证邀请函（必要条件），再按赛事设置扣报名门票
      if (!myInvite) {
        return { error: '本场为邀请赛，仅凭管理员发放的邀请函报名：您还没有本场的未使用邀请函，请联系管理员发放' };
      }
      if (!waiveName && needTickets > 0 && member.tickets < needTickets) {
        return { error: `门票不足：本场邀请赛报名需 ${needTickets} 张门票（邀请函已就绪），当前 ${member.tickets} 张，请先兑换或联系管理员` };
      }
    } else if (isChampionTournament) {
      if ((member.championCards || 0) < 1) {
        return { error: `冠军卡不足：冠军赛报名需 1 张冠军卡${needTickets > 0 ? ` + ${needTickets} 张门票` : '（本场免门票）'}，当前冠军卡 ${member.championCards || 0} 张` };
      }
      if (needTickets > 0 && member.tickets < needTickets) {
        return { error: `门票不足：冠军赛报名需 ${needTickets} 张门票 + 1 张冠军卡，当前门票 ${member.tickets} 张` };
      }
    } else if (isMonthly) {
      // 月赛：月票为硬门槛（白名单不可免），门票按赛事设置可选
      if ((member.monthlyTickets || 0) < 1) {
        return { error: `月票不足：月赛报名需 1 张月票${needTickets > 0 ? ` + ${needTickets} 张门票` : ''}，当前月票 ${member.monthlyTickets || 0} 张，可通过赛事奖励获得` };
      }
      if (!waiveName && needTickets > 0 && member.tickets < needTickets) {
        return { error: `门票不足：月赛报名需 ${needTickets} 张门票（月票已就绪），当前门票 ${member.tickets} 张` };
      }
    } else if (!waiveName && member.tickets < needTickets) {
      return { error: `门票不足：报名需 ${needTickets} 张门票，当前 ${member.tickets} 张，请先兑换或联系管理员` };
    }

    if (isInvitational) {
      // 邀请赛：作废本场邀请函；报名门票按赛事设置扣除（未设置 / 0 则不扣；白名单不能豁免）
      const nextInvites = getInvitations(memberId).map(inv => inv.id === myInvite.id
        ? { ...inv, used: true, usedAt: new Date().toISOString(), usedTid: String(tournamentId) } : inv);
      updateMember(member.id, { invitations: nextInvites });
      addTransaction({
        memberId: member.id, type: 'invitation_use', amount: 0, ticketCount: 0,
        desc: `邀请函报名「${t.name}」（邀请码 ${myInvite.code}）`, tournamentId,
      });
      if (needTickets > 0) {
        updateMember(member.id, { tickets: (member.tickets || 0) - needTickets });
        addTransaction({
          memberId: member.id, type: 'ticket_use', amount: 0, ticketCount: -needTickets,
          desc: `使用 ${needTickets} 张门票报名邀请赛「${t.name}」（邀请码 ${myInvite.code}）`, tournamentId,
        });
      }
    } else if (isChampionTournament) {
      // 冠军赛：消耗 1 张冠军卡 +（按赛事设置的）报名门票（门票可为 0 = 免门票）
      updateMember(member.id, {
        tickets: needTickets > 0 ? (member.tickets || 0) - needTickets : (member.tickets || 0),
        championCards: (member.championCards || 0) - 1,
      });
      addTransaction({
        memberId: member.id, type: 'champion_card_use', amount: 0, ticketCount: 0,
        desc: `冠军赛「${t.name}」报名消耗 1 张冠军卡`, tournamentId,
      });
      if (needTickets > 0) {
        addTransaction({
          memberId: member.id, type: 'ticket_use', amount: 0, ticketCount: -needTickets,
          desc: `使用 ${needTickets} 张门票报名冠军赛「${t.name}」`, tournamentId,
        });
      }
    } else if (isMonthly) {
      // 月赛：消耗 1 张月票（硬门槛）+ 按赛事设置扣门票（可 0；白名单不豁免）
      updateMember(member.id, {
        monthlyTickets: (member.monthlyTickets || 0) - 1,
        tickets: (!waiveName && needTickets > 0) ? (member.tickets || 0) - needTickets : (member.tickets || 0),
      });
      addTransaction({
        memberId: member.id, type: 'monthly_ticket_use', amount: 0, ticketCount: 0,
        desc: `月赛「${t.name}」报名消耗 1 张月票`, tournamentId,
      });
      if (!waiveName && needTickets > 0) {
        addTransaction({
          memberId: member.id, type: 'ticket_use', amount: 0, ticketCount: -needTickets,
          desc: `使用 ${needTickets} 张门票报名月赛「${t.name}」`, tournamentId,
        });
      }
    } else if (waiveName) {
      // 免门票报名：记录原因，便于追溯「为什么没扣门票」（周赛冠军 / 月赛冠军…）
      addTransaction({
        memberId: member.id, type: 'signup', amount: 0, ticketCount: 0,
        desc: `白名单免门票报名「${t.name}」（${waiveName}）`, tournamentId,
      });
    } else if (needTickets > 0) {
      // 扣门票
      updateMember(member.id, { tickets: (member.tickets || 0) - needTickets });
      addTransaction({
        memberId: member.id, type: 'ticket_use', amount: 0, ticketCount: -needTickets,
        desc: `使用 ${needTickets} 张门票报名「${t.name}」`, tournamentId,
      });
    } else {
      // 免费报名（本场门票设置为 0）
      addTransaction({
        memberId: member.id, type: 'signup', amount: 0, ticketCount: 0,
        desc: `免费报名「${t.name}」（本场免门票）`, tournamentId,
      });
    }

    // 自动入座（带入会员头像/昵称，保证大屏/选手端头像同步显示）
    const player = addPlayer(tournamentId, {
      name: member.nickname || member.name,
      phone: member.phone,
      memberId: member.id,
      avatar: member.avatar,
      paymentMethod: isChampionTournament ? 'champion_card'
        : isMonthly ? 'monthly_ticket'
        : (isInvitational ? (waiveName || needTickets === 0 ? 'invitation' : 'invitation_ticket') : (waiveName ? 'whitelist' : 'ticket')),
      // 本次报名实扣的门票数（退赛按此精确返还；邀请赛未设置门票 / 免票白名单时为 0）
      entryTicketsPaid: waiveName ? 0 : needTickets,
      inviteCode: isInvitational && myInvite ? myInvite.code : undefined,
      freeReason: waiveName || null,
    });
    return { player, member: getMember(member.id) };
  }

  // 退赛退款（与服务器 apiWithdraw 一致）：已开始/已结束/被淘汰/距开赛不足 30 分钟禁止；返回 {ok} 或 {error}
  function canWithdraw(t, player) {
    if (!player) return { error: '选手不存在' };
    if (player.status === 'eliminated') return { error: '选手已被淘汰，无法退赛' };
    if (t.status === 'finished') return { error: '比赛已结束，无法退赛' };
    if (t.status === 'running' || t.status === 'paused') {
      return { error: '比赛已开始，无法退赛（特殊情况请联系管理员处理）' };
    }
    if (t.startTime) {
      const st = new Date(t.startTime).getTime();
      if (!isNaN(st) && Date.now() >= st - 30 * 60 * 1000) {
        return { error: '距开赛不足 30 分钟，无法退赛' };
      }
    }
    return { ok: true };
  }

  // 报名规则（与服务器 apiSignup 一致）：已结束/满员/距开赛不足截止分钟禁止；已开始但在迟到注册窗口内允许
  function canSignup(t) {
    if (!t) return { error: '比赛不存在' };
    if (t.status === 'finished') return { error: '比赛已结束，无法报名' };

    const players = t.players || [];
    const playerCount = players.length;
    // 人数上限
    if (t.maxPlayers > 0 && playerCount >= t.maxPlayers) {
      return { error: `本场比赛人数已满（${playerCount}/${t.maxPlayers}），无法报名` };
    }
    // 桌数上限：已开桌数达到上限且无空位时拒绝
    if (t.maxTables > 0) {
      const size = t.tableSize || DEFAULT_TABLE_SIZE;
      const maxTable = players.reduce((m, p) => Math.max(m, p.tableNo || 1), 0);
      if (maxTable >= t.maxTables) {
        const occupied = new Set(players.map(p => `${p.tableNo}_${p.seatNo}`));
        let hasFree = false;
        for (let tn = 1; tn <= maxTable && !hasFree; tn++) {
          for (let sn = 1; sn <= size; sn++) {
            if (!occupied.has(tn + '_' + sn)) { hasFree = true; break; }
          }
        }
        if (!hasFree) {
          return { error: `本场比赛桌数已满（${maxTable}/${t.maxTables} 桌），无法报名` };
        }
      }
    }
    // 报名截止：距开赛不足 N 分钟
    if (t.status === 'pending' && t.startTime) {
      const st = new Date(t.startTime).getTime();
      const deadlineMin = t.signupDeadlineMinutes || 0;
      if (!isNaN(st) && deadlineMin > 0 && Date.now() >= st - deadlineMin * 60 * 1000) {
        return { error: `报名已截止（开赛前 ${deadlineMin} 分钟停止报名）` };
      }
    }
    // 已开始：仅迟到注册窗口（前 N 级别）内允许
    if (t.status === 'running' || t.status === 'paused') {
      const lateReg = t.lateRegLevels || 0;
      if (lateReg > 0 && (t.currentLevel || 0) < lateReg) {
        return { ok: true, late: true };
      }
      return { error: '比赛已开始，无法报名' };
    }
    return { ok: true };
  }

  // Rebuy 规则（与服务器 apiRebuy 一致）：仅被淘汰选手、比赛进行中、截止级别内、未超次数上限
  function canRebuy(t, player) {
    if (!t) return { error: '比赛不存在' };
    if (!t.rebuyEnabled) return { error: '本场比赛未开启重买入（Rebuy）' };
    if (!player) return { error: '选手不存在' };
    if (player.status !== 'eliminated') {
      return { error: '仅被淘汰的选手可 Rebuy（在赛选手不能补充筹码）' };
    }
    if (t.status !== 'running') return { error: '比赛未在进行中，无法 Rebuy' };
    if ((t.currentLevel || 0) >= (t.rebuyMaxLevels || 6)) {
      return { error: `已超过 Rebuy 截止级别（Level ${t.rebuyMaxLevels}），无法重买入` };
    }
    if ((t.rebuyMaxTimes || 0) > 0 && (player.rebuyCount || 0) >= t.rebuyMaxTimes) {
      return { error: `已达 Rebuy 次数上限（${t.rebuyMaxTimes} 次）` };
    }
    return { ok: true };
  }

  // Addon 规则（与服务器 apiAddon 一致）：仅开启 Addon、进行中、截止级别内、未超上限；仅限未淘汰选手（淘汰走 Rebuy）
  function canAddon(t, player) {
    if (!t) return { error: '比赛不存在' };
    if (!t.addonEnabled) return { error: '本场比赛未开启附加买入（Addon）' };
    if (!player) return { error: '选手不存在' };
    if (player.status === 'eliminated') {
      return { error: '已淘汰选手请使用 Rebuy 重新买入' };
    }
    if (t.status !== 'running') return { error: '比赛未在进行中，无法 Addon' };
    if ((t.currentLevel || 0) >= (t.addonMaxLevels || 6)) {
      return { error: `已超过 Addon 截止级别（Level ${t.addonMaxLevels}），无法附加买入` };
    }
    if ((t.addonMaxTimes || 0) > 0 && (player.addonCount || 0) >= t.addonMaxTimes) {
      return { error: `已达 Addon 次数上限（${t.addonMaxTimes} 次）` };
    }
    return { ok: true };
  }

  function withdrawPlayer(tournamentId, playerId, options = {}) {
    const t = getTournament(tournamentId);
    if (!t) return { error: '比赛不存在' };
    const player = (t.players || []).find(p => p.id === playerId);
    if (!player) return { error: '选手不存在' };

    // 统一退赛规则校验（已开始 / 已结束 / 被淘汰 / 距开赛不足30分钟均禁止退赛）
    const check = canWithdraw(t, player);
    if (check.error) return { error: check.error };

    const refund = options.refund !== false;
    if (refund && player.memberId && player.paymentMethod && player.paymentMethod !== 'manual') {
      const member = getMember(player.memberId);
      if (member) {
        // 实扣门票以报名时记录的 entryTicketsPaid 为准；旧数据（无该字段）按支付方式回退推算
        // 注意：必须区分「字段缺失」与「实扣 0 张」——Number(null) === 0，直接判断会漏返旧数据的门票
        const paidRaw = player.entryTicketsPaid;
        const hasPaidRecord = paidRaw !== null && paidRaw !== undefined && paidRaw !== '' && Number.isFinite(Number(paidRaw));
        const paidTickets = hasPaidRecord
          ? Math.max(0, Number(paidRaw))
          : ((player.paymentMethod === 'ticket' || player.paymentMethod === 'champion_card') ? Math.max(1, t.entryTickets || 1) : 0);
        const refundInvitation = () => {
          updateMember(member.id, {
            invitations: getInvitations(member.id).map(x =>
              String(x.tid) === String(tournamentId) && x.used
                ? { ...x, used: false, usedAt: null, usedTid: null } : x),
          });
          addTransaction({
            memberId: member.id, type: 'invitation_refund', amount: 0, ticketCount: 0,
            desc: `退赛返还邀请函「${t.name}」（可再次报名）`, tournamentId,
          });
        };
        if (player.paymentMethod === 'invitation' || player.paymentMethod === 'invitation_ticket') {
          // 邀请赛：返还邀请函；若报名时同时扣了门票，一并返还
          refundInvitation();
          if (paidTickets > 0) {
            updateMember(member.id, { tickets: getMember(member.id).tickets + paidTickets });
            addTransaction({
              memberId: member.id, type: 'ticket_refund', amount: 0, ticketCount: paidTickets,
              desc: `退赛返还门票「${t.name}」`, tournamentId,
            });
          }
        } else if (player.paymentMethod === 'ticket') {
          // 票制报名：退赛返还本次报名使用的门票
          if (paidTickets > 0) {
            updateMember(member.id, { tickets: (member.tickets || 0) + paidTickets });
            addTransaction({
              memberId: member.id, type: 'ticket_refund', amount: 0, ticketCount: paidTickets,
              desc: `退赛返还门票「${t.name}」`, tournamentId,
            });
          }
        } else if (player.paymentMethod === 'champion_card') {
          // 冠军赛：报名 = 门票 + 冠军卡 → 退赛全部返还（未开赛前提由 canWithdraw 保证）
          updateMember(member.id, {
            tickets: (member.tickets || 0) + paidTickets,
            championCards: (member.championCards || 0) + 1,
          });
          addTransaction({
            memberId: member.id, type: 'ticket_refund', amount: 0, ticketCount: paidTickets,
            desc: `退赛返还门票「${t.name}」`, tournamentId,
          });
          addTransaction({
            memberId: member.id, type: 'champion_card_award', amount: 0, ticketCount: 0,
            desc: `退赛返还冠军卡「${t.name}」`, tournamentId,
          });
        } else if (player.paymentMethod === 'monthly_ticket') {
          // 月赛：报名 = 月票 +（可选）门票 → 退赛全部返还
          updateMember(member.id, {
            tickets: (member.tickets || 0) + paidTickets,
            monthlyTickets: (member.monthlyTickets || 0) + 1,
          });
          if (paidTickets > 0) {
            addTransaction({
              memberId: member.id, type: 'ticket_refund', amount: 0, ticketCount: paidTickets,
              desc: `退赛返还门票「${t.name}」`, tournamentId,
            });
          }
          addTransaction({
            memberId: member.id, type: 'monthly_ticket_refund', amount: 0, ticketCount: 0,
            desc: `退赛返还月票「${t.name}」`, tournamentId,
          });
        } else if (player.paymentMethod === 'balance') {
          // 兼容旧数据（余额报名）：退回报名金额
          updateMember(member.id, { balance: (member.balance || 0) + t.buyIn });
          addTransaction({
            memberId: member.id, type: 'refund', amount: t.buyIn,
            desc: `退赛退款「${t.name}」`, tournamentId,
          });
        }
      }
    }

    removePlayer(tournamentId, playerId);
    // 未开始的比赛自动重新平衡桌位
    if (t.status !== 'running') {
      rebalanceTables(tournamentId);
    }
    return { success: true, refunded: refund };
  }

  // 统计计算 =======

  // 获取比赛统计数据
  function getTournamentStats(tournamentId) {
    const t = getTournament(tournamentId);
    if (!t) return null;

    const players = t.players || [];
    const totalPlayers = players.length;
    const remainingPlayers = players.filter(p => p.status === 'playing' || p.status === 'registered').length;
    const eliminatedPlayers = players.filter(p => p.status === 'eliminated').length;
    const totalRebuys = players.reduce((sum, p) => sum + (p.rebuyCount || 0), 0);
    const totalAddons = players.reduce((sum, p) => sum + (p.addonCount || 0), 0);

    const buyInPool = t.buyIn * totalPlayers;
    const rebuyPool = t.rebuyEnabled ? (t.rebuyAmount || 0) * totalRebuys : 0;
    const addonPool = t.addonEnabled ? (t.addonAmount || 0) * totalAddons : 0;
    const totalPrizePool = Math.max(buyInPool + rebuyPool + addonPool, t.guarantee || 0);
    const entryFeePool = (t.entryFee || 0) * totalPlayers;

    // 筹码总量 = 起始筹码 * 人数 + rebuy筹码 + addon筹码
    const expectedChips = t.startingStack * totalPlayers
      + (t.rebuyEnabled ? t.startingStack * totalRebuys : 0)
      + (t.addonEnabled ? (t.addonStack || t.startingStack) * totalAddons : 0);
    const actualChips = players.reduce((sum, p) => {
      if (p.status !== 'eliminated') return sum + p.stack;
      return sum;
    }, 0);
    const chipsDifference = actualChips - expectedChips;

    // 平均筹码 = (报名×起始筹码 + 全部 Rebuy + 全部 Addon) ÷ 存活人数（筹码守恒）；不能用存活 stack 之和（淘汰未转移时偏小）
    const avgStack = remainingPlayers > 0 ? Math.floor(expectedChips / remainingPlayers) : 0;

    const payouts = calculatePayouts(totalPrizePool, totalPlayers);

    // 是否在 rebuy 阶段
    const inRebuyPeriod = t.rebuyEnabled && t.status === 'running' && t.currentLevel < t.rebuyMaxLevels;

    // 桌数（按存活选手的最大桌号）
    const alivePlayers = players.filter(p => p.status !== 'eliminated');
    const tableCount = alivePlayers.length > 0
      ? alivePlayers.reduce((max, p) => Math.max(max, p.tableNo || 1), 1)
      : Math.max(1, Math.ceil(totalPlayers / (t.tableSize || DEFAULT_TABLE_SIZE)));

    // 比赛时长
    let duration = 0;
    if (t.startedAt) {
      const end = t.finishedAt ? new Date(t.finishedAt) : new Date();
      duration = Math.floor((end - new Date(t.startedAt)) / 1000);
    }

    return {
      totalPlayers,
      remainingPlayers,
      eliminatedPlayers,
      totalRebuys,
      totalAddons,
      buyInPool,
      rebuyPool,
      addonPool,
      totalPrizePool,
      entryFeePool,
      actualChips,
      expectedChips,
      chipsDifference,
      avgStack,
      payouts,
      inMoney: payouts.length,
      inRebuyPeriod,
      tableCount,
      duration,
    };
  }

  // 获取当前盲注信息（复用 blinds.js 共享计算，确保 admin/screen/player 三端同源）
  function getCurrentBlinds(tournamentId) {
    const t = getTournament(tournamentId);
    if (!t) return null;
    return computeCurrentBlinds(t);
  }

  // 获取倒计时剩余秒数
  function getRemainingTime(tournamentId) {
    const t = getTournament(tournamentId);
    if (!t) return 0;
    if (t.status === 'paused' && t.pausedTimeRemaining != null) {
      return t.pausedTimeRemaining;
    }
    if (t.status !== 'running' || !t.levelEndTime) return 0;
    const remaining = Math.floor((new Date(t.levelEndTime) - new Date()) / 1000);
    return Math.max(0, remaining);
  }

  // 更新盲注结构
  function updateBlindStructure(tournamentId, levels) {
    const t = getTournament(tournamentId);
    if (!t) return null;
    const updates = { blindStructure: levels };
    // 结构变短导致当前级别越界时，回退到最后一个有效级别
    if (t.currentLevel >= levels.length) {
      updates.currentLevel = Math.max(0, levels.length - 1);
    }
    return updateTournament(tournamentId, updates);
  }

  // 结果与导出 =======

  // 获取最终排名（存活选手在前按筹码，淘汰选手按名次）
  function getFinalStandings(tournamentId) {
    const t = getTournament(tournamentId);
    if (!t) return [];
    const stats = getTournamentStats(tournamentId);
    const payoutMap = {};
    (stats.payouts || []).forEach(p => { payoutMap[p.position] = p.amount; });

    const players = (t.players || []).slice();
    players.sort((a, b) => {
      const aAlive = a.status !== 'eliminated' ? 1 : 0;
      const bAlive = b.status !== 'eliminated' ? 1 : 0;
      if (aAlive !== bAlive) return bAlive - aAlive;
      if (aAlive) return b.stack - a.stack;
      const fa = a.finishPosition || 9999;
      const fb = b.finishPosition || 9999;
      if (fa !== fb) return fa - fb;
      return b.stack - a.stack;
    });

    return players.map((p, i) => {
      const position = p.status === 'eliminated' ? (p.finishPosition || i + 1) : i + 1;
      return {
        ...p,
        position,
        prize: payoutMap[position] || 0,
      };
    });
  }

  // 生成导出数据（CSV/JSON 共用）
  function buildExportData(tournamentId) {
    const t = getTournament(tournamentId);
    if (!t) return null;
    const standings = getFinalStandings(tournamentId);
    const stats = getTournamentStats(tournamentId);
    return {
      tournament: {
        id: t.id,
        name: t.name,
        clubName: t.clubName,
        status: t.status,
        buyIn: t.buyIn,
        entryFee: t.entryFee,
        guarantee: t.guarantee,
        startingStack: t.startingStack,
        levelDuration: t.levelDuration,
        blindStructureName: t.blindStructureName,
        tableSize: t.tableSize || DEFAULT_TABLE_SIZE,
        paymentMode: t.paymentMode || 'both',
        createdAt: t.createdAt,
        startedAt: t.startedAt,
        finishedAt: t.finishedAt,
      },
      stats: {
        totalPlayers: stats.totalPlayers,
        remainingPlayers: stats.remainingPlayers,
        eliminatedPlayers: stats.eliminatedPlayers,
        totalRebuys: stats.totalRebuys,
        totalAddons: stats.totalAddons,
        totalPrizePool: stats.totalPrizePool,
        tableCount: stats.tableCount,
      },
      standings: standings.map(p => {
        // 奖励明细与服务器发奖 / 管理端详情 / 大屏渲染同源，确保导出 CSV/JSON/打印成绩单与三端一致
        const rw = computePlayerReward(t, p.position);
        return {
          position: p.position,
          name: p.name,
          phone: p.phone || '',
          tableNo: p.tableNo,
          seatNo: p.seatNo,
          stack: p.stack,
          status: p.status,
          rebuyCount: p.rebuyCount || 0,
          addonCount: p.addonCount || 0,
          prize: p.prize,
          rewardTickets: rw.tickets,
          rewardMonthly: rw.monthly,
          rewardPoints: rw.points,
          rewardCustom: rw.custom,
          inPayout: rw.inPayout,
          paymentMethod: p.paymentMethod || 'manual',
          freeReason: p.freeReason || null,
          eliminatedAt: p.eliminatedAt || null,
        };
      }),
      exportDate: new Date().toISOString(),
    };
  }

  // 某名次奖励明细（与服务器 computeRewardsForPosition 同源）：门票+月票+积分+自定义奖励；自定义与奖励圈解耦，值>0 即发
  function computePlayerReward(t, position) {
    const idx = (position || 0) - 1; // 0-based
    const payoutPlaces = (t && t.payoutPlaces) || 0;
    const tickets = (t && t.payoutTickets) || [];
    const monthly = (t && t.payoutMonthlyTickets) || [];
    const points = (t && t.payoutPoints) || [];
    const custom = (t && Array.isArray(t.customRewards)) ? t.customRewards : [];
    const inPayout = payoutPlaces > 0 && position > 0 && position <= payoutPlaces;
    const tk = inPayout && idx >= 0 && idx < tickets.length ? (parseInt(tickets[idx], 10) || 0) : 0;
    const mt = inPayout && idx >= 0 && idx < monthly.length ? (parseInt(monthly[idx], 10) || 0) : 0;
    const pt = inPayout && idx >= 0 && idx < points.length ? (parseInt(points[idx], 10) || 0) : 0;
    const cust = (idx >= 0 && custom.length)
      ? custom.map(c => {
          const vals = Array.isArray(c.values) ? c.values : [];
          const v = idx < vals.length ? (parseInt(vals[idx], 10) || 0) : 0;
          return v > 0 ? { name: c.name || '自定义奖励', value: v } : null;
        }).filter(Boolean)
      : [];
    return { inPayout, tickets: tk, monthly: mt, points: pt, custom: cust };
  }

  // 跨设备数据同步 =======

  // 广播比赛更新（携带完整比赛数据，供其他设备写入本地存储）
  function broadcastUpdate(id) {
    const t = getTournament(id);
    SyncManager.broadcast({
      type: 'data_updated',
      tournamentId: id,
      data: t,
    });
  }

  // 广播会员数据（跨设备同步）
  function broadcastMembers() {
    SyncManager.broadcast({
      type: 'members_updated',
      members: getMembers(),
    });
    // 本地会员有变动（新增/删除/编辑/充值/发票…）→ 通知管理端把「本地会员镜像 localFlow」推给服务器；
    // 缺这一步时删除只改了浏览器 localStorage，服务器镜像仍是旧数据，下次拉取合并会把已删会员合并回来。
    try { window.dispatchEvent(new CustomEvent('poker:local-members-changed')); } catch (e) { /* 非浏览器环境忽略 */ }
  }

  // 应用远程比赛数据（智能合并：以 _ts 时间戳"后修改者胜"，避免旧镜像覆盖新数据）
  function applyRemoteData(remoteTournament) {
    if (!remoteTournament || !remoteTournament.id) return null;
    const tournaments = getAllTournaments();
    const idx = tournaments.findIndex(t => t.id === remoteTournament.id);
    if (idx >= 0) {
      const local = tournaments[idx];
      const remoteTs = remoteTournament._ts || 0;
      const localTs = local._ts || 0;
      // 仅当远程版本不早于本地版本时覆盖（保留本地更新的字段）
      if (remoteTs >= localTs) {
        tournaments[idx] = { ...local, ...remoteTournament, _ts: Math.max(localTs, remoteTs) };
        saveAllTournaments(tournaments);
      }
    } else {
      tournaments.push(remoteTournament);
      saveAllTournaments(tournaments);
    }
    return remoteTournament;
  }

  // 应用远程会员数据
  function applyRemoteMembers(members) {
    if (!Array.isArray(members)) return false;
    saveMembers(members);
    return true;
  }

  // 生成完整状态快照（用于重连/新设备加入时同步）
  function getStateSnapshot() {
    return {
      type: 'state_snapshot',
      tournaments: getAllTournaments(),
      activeId: getActiveTournamentId(),
      members: getMembers(),
    };
  }

  // 应用状态快照（整体替换本地数据）
  function applyStateSnapshot(tournaments, activeId, members) {
    if (!Array.isArray(tournaments)) return false;
    saveAllTournaments(tournaments);
    if (activeId) {
      setActiveTournament(activeId);
    } else {
      localStorage.removeItem(ACTIVE_KEY);
    }
    if (Array.isArray(members)) {
      saveMembers(members);
    }
    return true;
  }

  return {
    // 设置（含自动跟随当前页面地址的 syncServer 推导）
    getSettings,
    saveSettings,
    deriveSyncServer,
    deriveHttpBase,
    formatMemberNo,
    computeLocalTier,
    // 会员
    getMembers,
    getMember,
    addMember,
    updateMember,
    deleteMember,
    setOperator,
    syncMemberToTournaments,
    rechargeMember,
    deductBalance,
    issueTicket,
    deductTicket,
    issueMonthlyTicket,
    deductMonthlyTicket,
    issueChampionCard,
    deductChampionCard,
    exchangeTickets,
    getTransactions,
    addTransaction,
    getMemberTransactions,
    broadcastMembers,
    applyRemoteMembers,
    // 比赛 CRUD
    createTournament,
    getTournament,
    getAllTournaments,
    updateTournament,
    deleteTournament,
    duplicateTournament,
    // 活跃比赛
    getActiveTournamentId,
    getActiveTournament,
    setActiveTournament,
    // 比赛控制
    startTournament,
    pauseTournament,
    resumeTournament,
    nextLevel,
    prevLevel,
    resetLevelTimer,
    fastForwardTimer,
    autoAdvance,
    finishTournament,
    scheduleAutoFinish,
    cancelAutoFinish,
    // 多桌
    getTableLayout,
    rebalanceTables,
    movePlayer,
    // 选手管理
    addPlayer,
    addPlayers,
    updatePlayer,
    playerRebuy,
    playerAddon,
    eliminatePlayer,
    revivePlayer,
    updatePlayerStack,
    getPlayerRankings,
    // 报名
    signupPlayer,
    withdrawPlayer,
    canWithdraw,
    canSignup,
    canRebuy,
    canAddon,
    // 免票白名单
    getWhitelist,
    saveWhitelist,
    activeWhitelistReason,
    whitelistEligibleTypeIds,
    normalizeWhitelistTypes,
    whitelistTypesMatch,
    whitelistSpecialTypes: WHITELIST_SPECIAL_TYPES,
    getInvitations,
    unusedInvitationFor,
    issueInvitation,
    revokeInvitation,
    // 赏金猎人击杀标记
    getKillCounts,
    addKill,
    removeKill,
    // 编辑比赛
    editTournament,
    // 赏金猎人动态奖励
    computeBountyPayouts,
    computeAutoPayouts,
    refreshDynamicRewards,
    // 统计
    getTournamentStats,
    getCurrentBlinds,
    getRemainingTime,
    getLevelDuration,
    updateBlindStructure,
    // 结果与导出
    getFinalStandings,
    computePlayerReward,
    buildExportData,
    computeLocalTier,
    // 分赛季积分排名
    SEASON_UNSORTED,
    resolveSeasonByDate,
    resolveActiveSeason,
    getSeasonConfig,
    historySeasonId,
    migrateLocalSeasonIds,
    nextLocalMemberNo,
    formatMemberNo,
    syncMemberToTournaments,
    // 跨设备同步
    broadcastUpdate,
    applyRemoteData,
    getStateSnapshot,
    applyStateSnapshot,
  };
})();
