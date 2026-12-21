/**
 * 流水类型中文标签（小程序端单一来源）
 * ------------------------------------------------------------------
 * 文案与电脑端权威表 `js/admin.js` 的 GLOBAL_TX_LABELS **逐字一致**，
 * 由 `tests/verify-txtype-labels.js` 强制校验（键覆盖 + 同名键文案必须相同）。
 *
 * 为什么要集中一份：小程序曾经在「我的流水」/「会员流水」里各内联一份映射，
 * 结果两次出现漏键 → 界面直接显示英文 type（如 ticket_issue），与电脑端不一致。
 * 新增流水类型时：先在 js/admin.js 的 GLOBAL_TX_LABELS 增补，再同步这里。
 */
const TX_LABELS = {
  recharge: '充值', ticket_exchange: '余额兑换门票', ticket_use: '使用门票', ticket_refund: '返还门票',
  ticket_issue: '发门票', ticket_deduct: '扣门票', ticket_award: '奖励门票',
  monthly_ticket_issue: '发月票', monthly_ticket_deduct: '扣月票', monthly_ticket_use: '使用月票',
  monthly_ticket_refund: '返还月票', monthly_ticket_award: '奖励月票',
  signup: '报名', refund: '退赛退款', rebuy: 'Rebuy', addon: 'Addon',
  balance_refund: '余额退款', admin_grant: '管理员发放', admin_deduct: '管理员扣除',
  points_award: '奖励积分', champion_card_award: '冠军卡', champion_card_use: '使用冠军卡',
  champion_card_deduct: '扣冠军卡',
  invitation_issue: '邀请函', invitation_use: '使用邀请函', invitation_refund: '返还邀请函',
  manual_adjust: '人工调账', consume: '消费核销', week_ticket_issue: '发周票', week_ticket_deduct: '扣周票',
  balance_deduct: '扣余额',
};

// 取标签；未收录的类型回退为原始 type（便于发现新增类型漏标）
function txLabel(type) {
  return TX_LABELS[type] || type;
}

module.exports = { TX_LABELS, txLabel };
