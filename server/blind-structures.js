/**
 * 盲注结构库（正规赛 + 娱乐赛）
 * 结构仅描述：起始筹码 + 盲注级别表（每级 ante 默认 = 大盲）
 * 每级时长由创建比赛时单独配置，支持分阶段自定义（levelDurations）。
 *
 * 重要：全系统纯票制（无现金）。娱乐赛玩法中的「池子 / 支付 / 奖励」一律以
 * 门票 / 月票 / 积分 / 奖杯等虚拟权益结算，不涉及任何现金流水。
 */

/**
 * 统一盲注阶梯：全系统 25 级赛事共用「圆整档位」节奏，
 * 由 2000 起严格按用户指定档位递增：
 *   2000 → 3000 → 4000 → 6000 → 8000 → 10000 → 20000 → 40000 → 60000 → 80000 → 100000 …
 * 前段（<2000）按 100 面额圆整（200/400/600/800/1000/1200/…/2000，含 500→600 过渡），
 * 不再出现 5000/7000/9000/11000/12000/13000/16000/21000 等生硬跳档。
 * 换码规则（筹码面额逐档退役，方便下注与找零）：
 *  1) SB < 1000（100/200~900/1800）：筹码面额 100，全值 100 的倍数；
 *  2) 1000 ≤ SB < 10000（1000/2000~9500/19000）：100 面额退役，改 500 面额，全值 500 的倍数；
 *  3) SB ≥ 10000：1000 面额退役，改 5000 面额，全值 5000 的倍数。
 * 前注 = 大盲（BB=2×SB，自动随档满足单位）；炸弹池为 1.5 倍大盲。
 * 档位（按前缀长短区分快慢，2000 之后共用同一圆整序列；万级起全为整数档）：
 *  快档（前缀 8 级，末级 400 万）/ 标准档（前缀 9 级，末级 200 万）/
 *  慢档（前缀 10 级，末级 100 万）/ 深筹档（400 起步，末级 200 万）/ 正规深筹 30 级（末级 4000 万）。
 */
// 2000 之后的核心圆整序列（勿改）
const ENT_MID_BBS = [3000, 4000, 6000, 8000, 10000, 20000, 40000, 60000, 80000, 100000];
// 100000 之后收尾：万级起取整数档（10万→20万→40万→…），BB 恒为 200000 整倍数 → SB 恒为整万，杜绝 5000 碎档
const ENT_TAIL_BBS = [200000, 400000, 600000, 800000, 1000000, 2000000, 4000000, 6000000, 8000000, 10000000, 20000000, 40000000];
const P8 = [200, 400, 600, 800, 1000, 1200, 1600, 2000];
const P9 = [200, 400, 600, 800, 1000, 1200, 1400, 1600, 2000];
const P10 = [200, 400, 600, 800, 1000, 1200, 1400, 1600, 1800, 2000];
const makeLadder = (prefix, tail) => prefix.concat(ENT_MID_BBS, ENT_TAIL_BBS.slice(0, tail));
// 正规赛：快档 25 级（t10k~t50k 共用）+ 深筹 30 级（t90k）
const BB_FAST_25 = makeLadder(P8, 7);        // 8 + 10 + 7 = 25，末级 100 万
const BB_DEEP_30 = makeLadder(P8, 12);       // 8 + 10 + 12 = 30，末级 600 万

function makeLevels(bbs) {
  const out = [];
  bbs.forEach((bb, i) => out.push({ sb: Math.round(bb / 2), bb, ante: bb, name: `Level ${i + 1}` }));
  return out;
}

/**
 * 正规赛盲注结构预设：按起始深度分档（首级 100/200）。
 * 起始筹码 ÷ 首级大盲 = 起始深度（BB 数），档位越深节奏越从容。
 * 不再内置 levelDuration，时长在比赛对象中独立配置。
 */
const BLIND_STRUCTURES = {
  t10k: {
    name: 'T1万 · 极速赛（50BB）',
    startingStack: 10000,
    levels: makeLevels(BB_FAST_25),
  },
  t20k: {
    name: 'T2万 · 标准赛（100BB）',
    startingStack: 20000,
    levels: makeLevels(BB_FAST_25),
  },
  t30k: {
    name: 'T3万 · 锦标赛（150BB）',
    startingStack: 30000,
    levels: makeLevels(BB_FAST_25),
  },
  t50k: {
    name: 'T5万 · 大师赛（250BB）',
    startingStack: 50000,
    levels: makeLevels(BB_FAST_25),
  },
  t90k: {
    name: 'T9万 · 深筹赛（450BB）',
    startingStack: 90000,
    levels: makeLevels(BB_DEEP_30),
  },
};

/**
 * 娱乐赛级别生成：使用「玩法主题」名称替代传统 Level。
 * @param {number[]} bbs 大盲阶梯
 * @param {string} prefix 级别名前缀（如「蘑菇」「火候」）
 * @param {object} opts { anteRatio 前注倍率, lastSuffix 末级后缀 }
 */
function makeEntLevels(bbs, prefix, opts) {
  const o = opts || {};
  const ratio = o.anteRatio || 1;
  return bbs.map((bb, i) => ({
    name: `${prefix} ${i + 1}${i === bbs.length - 1 && o.lastSuffix ? ' · ' + o.lastSuffix : ''}`,
    sb: Math.round(bb / 2),
    bb,
    ante: Math.round(bb * ratio),
  }));
}

/**
 * 娱乐赛 25 级盲注表：与正规赛共用统一「圆整档位」序列，
 * 2000 起严格按 2000→3000→4000→6000→8000→10000→20000→40000→60000→80000→100000 递增）。
 * 快档：前缀较短、提速快（末级 100 万）；标准档（末级 80 万）；慢档：前缀较长（末级 60 万）；
 * 深筹档：200/400 起步的深筹变种（炸弹池 / 海洋游戏，前缀从 400 起，末级 80 万）。
 */
const ENT_BBS_RAPID = makeLadder(P8, 7);         // 25 级，末级 100 万
const ENT_BBS_NORMAL = makeLadder(P9, 6);        // 25 级，末级 80 万
const ENT_BBS_SLOW = makeLadder(P10, 5);         // 25 级，末级 60 万
const DEEP_P9 = [400, 600, 800, 1000, 1200, 1400, 1600, 1800, 2000]; // 200/400 起步
const ENT_BBS_SLOW_200 = makeLadder(DEEP_P9, 6); // 25 级，末级 80 万

/**
 * 娱乐赛大类（用于下拉分组）
 */
const ENTERTAINMENT_CATEGORIES = {
  snowball: '① 滚存边池（池子越滚越大）',
  penalty: '② 直付惩罚（点对点结算）',
  bonus: '③ 奖励触发（连胜 / 特殊牌型 / 悬赏）',
  variant: '④ 手牌规则变种',
  rare: '⑤ 冷门少见',
};

/**
 * 娱乐赛结构库（18 种边游戏玩法，全部 25 级）
 * 每种玩法按自身节奏定制：起始筹码、涨盲档位（快/标准/慢）、ante 与建议时长。
 * mechanic 为该玩法的纯票制规则说明（池子类型 / 结算周期 / 计分来源 / 中奖条件）。
 */
const ENTERTAINMENT_STRUCTURES = {
  // ① 滚存边池：有公共池，需时积累 =======
  entertainment_mushroom: {
    name: '蘑菇游戏 · 滚雪球池',
    category: 'snowball',
    startingStack: 40000,
    mechanic: {
      pool: '滚存边池',
      cycle: '无固定周期，直到开奖',
      charge: '每完整一圈，庄家追加门票进池',
      win: '小盲位独赢 → 紧接着庄位再独赢（两把连续）',
      note: '新人中途加入须补交启动门票才具备中奖资格；平分底池不计独赢。',
    },
    suggested: { earlyDuration: 720, lateDuration: 600, lateLevelStart: 16 },
    levels: makeEntLevels(ENT_BBS_NORMAL, '蘑菇', { lastSuffix: '爆池' }),
  },
  entertainment_hotpot: {
    name: '火锅游戏 · 爆冷池',
    category: 'snowball',
    startingStack: 50000,
    mechanic: {
      pool: '滚存边池（Bad-Beat 扣票累积）',
      cycle: '直到开出大牌',
      charge: '被爆冷（四条以上大牌全下摊牌却输给更小牌）的玩家投入门票进池',
      win: '亮出四条 / 同花顺 / 皇家同花顺并独赢底池，即可捞走火锅池',
      note: '听牌未中、中途弃牌、未摊牌均不算爆冷，无需投入门票。',
    },
    suggested: { earlyDuration: 900, lateDuration: 720, lateLevelStart: 17 },
    levels: makeEntLevels(ENT_BBS_SLOW, '火候', { lastSuffix: '捞锅' }),
  },
  entertainment_highhand: {
    name: '高手牌池 · 一圈一开',
    category: 'snowball',
    startingStack: 35000,
    mechanic: {
      pool: '一圈边池（开局一次性投入门票，额度固定）',
      cycle: '按钮走完完整一圈，开奖一次',
      charge: '开局一次性投入门票，之后无追加',
      win: '本圈所有摊牌中亮出最大牌型者拿走池子；牌型相同则平分',
      note: '牌型大小：皇家同花顺＞同花顺＞四条＞葫芦＞同花＞顺子＞三条＞两对＞一对＞高牌。',
    },
    suggested: { earlyDuration: 600, lateDuration: 480, lateLevelStart: 16 },
    levels: makeEntLevels(ENT_BBS_NORMAL, '牌局', { lastSuffix: '开奖' }),
  },
  entertainment_fishpool: {
    name: '鱼塘池 · 大盲连赢',
    category: 'snowball',
    startingStack: 40000,
    mechanic: {
      pool: '滚存边池',
      cycle: '无固定周期，直到开奖',
      charge: '每一手牌中，大盲位输掉手牌须额外投入门票进池',
      win: '连续独赢 2 次大盲位置的手牌，拿走鱼塘全部',
      note: '大盲位中途弃牌是否计扣费，开局前须约定清楚。',
    },
    suggested: { earlyDuration: 720, lateDuration: 600, lateLevelStart: 16 },
    levels: makeEntLevels(ENT_BBS_NORMAL, '鱼汛', { lastSuffix: '收网' }),
  },

  // ② 直付惩罚：无边池，点对点结算 =======
  entertainment_squid: {
    name: '鱿鱼游戏 · 标记版',
    category: 'penalty',
    startingStack: 30000,
    mechanic: {
      pool: '无边池 · 直付',
      cycle: '按钮走完完整一圈，结算一次（一圈一重置）',
      charge: '开局无需门票',
      win: '独赢一手 = +1 标记；一圈结束时标记仍为 0 者，向每位有标记者支付约定门票 / 积分',
      note: '平分底池不加标记；偷盲独赢有效；同一手最多 1 枚标记。',
    },
    suggested: { earlyDuration: 480, lateDuration: 360, lateLevelStart: 15 },
    levels: makeEntLevels(ENT_BBS_RAPID, '第', { lastSuffix: '圈 · 决战' }),
  },
  entertainment_squidpool: {
    name: '鱿鱼游戏 · 鱿鱼池版',
    category: 'penalty',
    startingStack: 45000,
    mechanic: {
      pool: '滚存边池（踩坑扣票累积）',
      cycle: '无固定周期，直到开奖',
      charge: '踩坑即扣门票进池：7-2 摊牌输牌 / AA 全下被击败 / 四条以上被爆冷 / 连输 4 手',
      win: '用 7-2 杂牌独赢，或本圈独赢次数最多者，拿走全部鱿鱼池',
      note: '开局前须公示完整「踩坑清单」并在大屏同步，避免边界争议。',
    },
    suggested: { earlyDuration: 840, lateDuration: 720, lateLevelStart: 17 },
    levels: makeEntLevels(ENT_BBS_SLOW, '陷阱', { lastSuffix: '开池' }),
  },
  entertainment_standup: {
    name: '起立游戏 · Nit Game',
    category: 'penalty',
    startingStack: 30000,
    mechanic: {
      pool: '无边池 · 直付',
      cycle: '按钮走完完整一圈，结算一次',
      charge: '开局无需门票，每人自带 1 枚存活标记（起立）',
      win: '独赢任意一手即丢掉标记（坐下）；一圈结束仍持有标记者，向所有已坐下者支付约定门票 / 积分',
      note: '与鱿鱼标记版互为镜像：鱿鱼「赢牌拿标记」，起立「赢牌丢标记」；平分底池不可丢标记。',
    },
    suggested: { earlyDuration: 480, lateDuration: 360, lateLevelStart: 15 },
    levels: makeEntLevels(ENT_BBS_RAPID, '站立', { lastSuffix: '定胜负' }),
  },
  entertainment_hell: {
    name: '地狱游戏 · 三条命',
    category: 'penalty',
    startingStack: 35000,
    mechanic: {
      pool: '无边池 · 直付',
      cycle: '按钮走完完整一圈，生命值重置',
      charge: '开局无需门票，每人 3 条生命值',
      win: '遭 Bad-Beat 扣 1 条命；生命扣完者向桌上其余每人支付约定门票 / 积分',
      note: '中途弃牌输掉不算扣血；生命值不跨圈继承，新一圈重置回满。',
    },
    suggested: { earlyDuration: 540, lateDuration: 420, lateLevelStart: 15 },
    levels: makeEntLevels(ENT_BBS_RAPID, '生命', { lastSuffix: '地狱' }),
  },
  entertainment_rollercoaster: {
    name: '过山车 · 连赢即输',
    category: 'penalty',
    startingStack: 30000,
    mechanic: {
      pool: '无边池 · 直付',
      cycle: '随时触发',
      charge: '开局无需门票',
      win: '连赢 2 把后紧接着输掉 1 把即触发，触发者向全桌支付约定门票 / 积分',
      note: '从庄位开始计数；偷盲输赢均有效；平分底池打断计数。',
    },
    suggested: { earlyDuration: 480, lateDuration: 360, lateLevelStart: 15 },
    levels: makeEntLevels(ENT_BBS_RAPID, '爬升', { lastSuffix: '俯冲' }),
  },

  // ③ 奖励触发：连胜 / 特殊牌型 / 淘汰悬赏 =======
  entertainment_firetruck: {
    name: '消防车 · 连胜奖励',
    category: 'bonus',
    startingStack: 35000,
    mechanic: {
      pool: '无边池 · 直付',
      cycle: '随时触发',
      charge: '开局无需门票',
      win: '连续独赢 3 手，其余每位玩家各自支付约定门票 / 积分；连赢 4/5/6 把奖励 ×2/×4/×8',
      note: '三把必须全部独赢；出现平分或他人赢牌即清零；偷盲独赢算有效连胜。',
    },
    suggested: { earlyDuration: 720, lateDuration: 600, lateLevelStart: 16 },
    levels: makeEntLevels(ENT_BBS_NORMAL, '警报', { lastSuffix: '鸣笛' }),
  },
  entertainment_72: {
    name: '7-2 边游戏 · 双模式',
    category: 'bonus',
    startingStack: 30000,
    mechanic: {
      pool: '无边池 · 直付',
      cycle: '单手牌随时触发',
      charge: '开局无需门票',
      win: '奖励版：亮出 7-2 不同花并独赢，其余每人支付约定门票 / 积分；惩罚版：7-2 摊牌输掉，向每人支付同等门票 / 积分；可双开',
      note: '奖励版硬性要求亮出两张底牌，不亮牌绝大多数桌不予奖励。',
    },
    suggested: { earlyDuration: 480, lateDuration: 360, lateLevelStart: 15 },
    levels: makeEntLevels(ENT_BBS_RAPID, '第', { lastSuffix: '手 · 亮牌' }),
  },
  entertainment_bombbonus: {
    name: '炸弹奖励 · 口袋 22',
    category: 'bonus',
    startingStack: 50000,
    mechanic: {
      pool: '无边池 · 直付',
      cycle: '单手牌触发',
      charge: '开局无需门票',
      win: '拿到口袋对 22 并独赢手牌，其余每人支付约定门票 / 积分',
      note: '属稀有牌型奖励，需较多手牌样本，故涨盲偏慢、结构偏深。',
    },
    suggested: { earlyDuration: 780, lateDuration: 660, lateLevelStart: 16 },
    levels: makeEntLevels(ENT_BBS_NORMAL, '引信', { lastSuffix: '引爆' }),
  },
  entertainment_bounty: {
    name: '赏金猎人 · 猎头赛',
    category: 'bonus',
    startingStack: 40000,
    mechanic: {
      pool: '无边池 · 直付',
      cycle: '每淘汰一人即时结算',
      charge: '开局无需门票；每位选手自带一枚猎人悬赏（约定门票 / 积分）',
      win: '亲手淘汰一名选手，即领取其悬赏（约定门票 / 积分），与名次奖励叠加',
      note: '悬赏额度开局前公示（如每人 1 张门票）；一手牌多人被淘汰时各记各的。',
    },
    suggested: { earlyDuration: 600, lateDuration: 480, lateLevelStart: 15 },
    levels: makeEntLevels(ENT_BBS_RAPID, '猎杀', { lastSuffix: '悬赏' }),
  },

  // ④ 手牌规则变种：修改单局玩法 =======
  entertainment_bombpot: {
    name: '炸弹池 · Bomb Pot',
    category: 'variant',
    startingStack: 60000,
    mechanic: {
      pool: '一把一清（本局炸弹底池）',
      cycle: '单手牌一局结束',
      charge: '全员等额炸弹前注进本局底池（盲注照常，前注为额外投入）',
      win: '跳过全部翻前下注，直接发 3 张翻牌；本局手牌最大者赢下炸弹底池',
      note: '前注为 1.5 倍大盲，底池巨大 → 采用深筹慢涨；翻牌前不得弃牌。可选双公共牌变种，两套公共牌各分一半底池。',
    },
    suggested: { earlyDuration: 900, lateDuration: 720, lateLevelStart: 17 },
    levels: makeEntLevels(ENT_BBS_SLOW_200, '爆破', { anteRatio: 1.5, lastSuffix: '终爆' }),
  },
  entertainment_ocean: {
    name: '海洋游戏 · 六张公共牌',
    category: 'variant',
    startingStack: 60000,
    mechanic: {
      pool: '正常主底池',
      cycle: '单手牌一局结束',
      charge: '正常盲注，无额外费用',
      win: '河牌后再发第 6 张公共牌并加一轮下注；从 6 张公共牌 + 2 张底牌共 8 张中选 5 张比大小',
      note: '成牌率大幅提高，牌力普遍更大 → 采用深筹慢涨，避免过早打光。',
    },
    suggested: { earlyDuration: 960, lateDuration: 780, lateLevelStart: 17 },
    levels: makeEntLevels(ENT_BBS_SLOW_200, '潮汐', { lastSuffix: '涨潮' }),
  },

  // ⑤ 冷门少见 =======
  entertainment_bubble: {
    name: '泡泡局 · 最后买入',
    category: 'rare',
    startingStack: 30000,
    mechanic: {
      pool: '无边池 · 直付',
      cycle: '一圈内结算',
      charge: '开局无需门票',
      win: '最后一个买入上桌者，若一圈之内没赢过牌，须向全桌支付约定门票 / 积分',
      note: '冷门玩法；建议在大屏公示「最后买入者」以便全场监督。',
    },
    suggested: { earlyDuration: 480, lateDuration: 360, lateLevelStart: 15 },
    levels: makeEntLevels(ENT_BBS_RAPID, '气泡', { lastSuffix: '破裂' }),
  },
  entertainment_trafficlight: {
    name: '红绿灯 · 连输触发',
    category: 'rare',
    startingStack: 35000,
    mechanic: {
      pool: '无边池 · 直付',
      cycle: '随时触发',
      charge: '开局无需门票',
      win: '庄位连续两把输牌触发红灯，向全桌支付约定门票 / 积分',
      note: '冷门玩法；须提前约定「输牌」是否包含弃牌。',
    },
    suggested: { earlyDuration: 600, lateDuration: 480, lateLevelStart: 15 },
    levels: makeEntLevels(ENT_BBS_RAPID, '信号', { lastSuffix: '红灯' }),
  },
  entertainment_monopoly: {
    name: '大富翁 · 集齐一圈',
    category: 'rare',
    startingStack: 45000,
    mechanic: {
      pool: '滚存边池',
      cycle: '直到集齐一圈所有位置',
      charge: '每个位置赢牌都要向固定边池投入门票',
      win: '集齐一圈内所有位置各赢过一次，该玩家拿走整个池子',
      note: '冷门玩法；池子增长快，结构偏深、节奏偏慢。',
    },
    suggested: { earlyDuration: 720, lateDuration: 600, lateLevelStart: 16 },
    levels: makeEntLevels(ENT_BBS_NORMAL, '地产', { lastSuffix: '收租' }),
  },
};

/**
 * 统一结构查询：正规赛与娱乐赛共用一个入口，避免各端硬编码 key 导致漂移。
 * @returns {object|null} 结构对象（含 name / startingStack / levels / 可选 mechanic、suggested）
 */
function getStructure(key) {
  if (!key) return null;
  return BLIND_STRUCTURES[key] || ENTERTAINMENT_STRUCTURES[key] || null;
}

// 奖池分配比例 - 根据参赛人数自动计算
const PAYOUT_STRUCTURES = {
  small: { minPlayers: 0, maxPlayers: 19, name: '小型赛 (< 20人)', percentages: [0.50, 0.30, 0.12, 0.08] },
  medium: { minPlayers: 20, maxPlayers: 49, name: '中型赛 (20-49人)', percentages: [0.35, 0.20, 0.13, 0.09, 0.06, 0.05, 0.04, 0.03, 0.025, 0.025] },
  large: { minPlayers: 50, maxPlayers: 99, name: '大型赛 (50-99人)', percentages: [0.30, 0.18, 0.12, 0.08, 0.06, 0.05, 0.04, 0.03, 0.025, 0.025, 0.02, 0.02, 0.015, 0.015, 0.012, 0.012, 0.01, 0.01] },
  xlarge: { minPlayers: 100, maxPlayers: 99999, name: '超大型赛 (100+人)', percentages: [0.25, 0.15, 0.10, 0.07, 0.05, 0.04, 0.035, 0.03, 0.025, 0.025, 0.02, 0.02, 0.015, 0.015, 0.012, 0.012, 0.01, 0.01, 0.008, 0.008] }
};

// 根据参赛人数获取奖池分配结构
function getPayoutStructure(playerCount) {
  for (const key in PAYOUT_STRUCTURES) {
    const s = PAYOUT_STRUCTURES[key];
    if (playerCount >= s.minPlayers && playerCount <= s.maxPlayers) {
      return s;
    }
  }
  return PAYOUT_STRUCTURES.medium;
}

// 计算各名次奖金（保留兼容旧比赛）
function calculatePayouts(prizePool, playerCount) {
  const structure = getPayoutStructure(playerCount);
  const payouts = [];
  const maxPositions = Math.min(structure.percentages.length, playerCount);
  const weights = structure.percentages.slice(0, maxPositions);
  const weightSum = weights.reduce((sum, w) => sum + w, 0) || 1;
  let distributed = 0;
  for (let i = 0; i < maxPositions; i++) {
    const isLast = i === maxPositions - 1;
    let amount;
    if (isLast) {
      amount = prizePool - distributed;
    } else {
      amount = Math.floor(prizePool * weights[i] / weightSum);
      distributed += amount;
    }
    payouts.push({ position: i + 1, percentage: prizePool > 0 ? amount / prizePool : 0, amount });
  }
  return payouts;
}

// 比赛当前盲注信息（admin/screen/player 三端共享，防口径漂移）。注意：休息期间 current 已推进到休息后级别，
// 调用方直接显示 current，不要再跳一级。
function computeCurrentBlinds(tournament) {
  const t = tournament || {};
  const levels = Array.isArray(t.blindStructure) ? t.blindStructure : [];
  if (!levels.length) {
    return { current: null, next: null, levelIndex: 0, totalLevels: 0, isOnBreak: false };
  }
  const idx = (typeof t.currentLevel === 'number' && !isNaN(t.currentLevel)) ? t.currentLevel : 0;
  const current = levels[idx] || levels[0] || null;
  const next = levels[idx + 1] || null;
  const isOnBreak = !!t.isOnBreak;
  return { current, next, levelIndex: idx, totalLevels: levels.length, isOnBreak };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    BLIND_STRUCTURES, ENTERTAINMENT_STRUCTURES, ENTERTAINMENT_CATEGORIES,
    getStructure, PAYOUT_STRUCTURES, getPayoutStructure, calculatePayouts, computeCurrentBlinds,
  };
}
