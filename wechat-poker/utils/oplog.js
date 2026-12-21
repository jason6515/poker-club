/**
 * 客户端操作日志上送：把小程序端的本地型操作（开始/暂停/结束/删除比赛等）
 * 回传到服务器审计日志，服务端按「访问服务器真实源 IP」记录。
 */
const { adminRequest } = require('./request.js');

function logClientOp(action, context, targetName) {
  return adminRequest('/api/admin/client-op-log', {
    method: 'POST',
    data: {
      action: action,
      context: context || '',
      targetName: targetName || '',
      source: 'wechat-mini',
      clientName: '微信小程序',
    },
  }).catch(() => { /* 日志上送失败不阻断主流程 */ });
}

module.exports = { logClientOp };
