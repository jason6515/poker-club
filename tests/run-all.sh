#!/bin/bash
# 全量回归：每套 API 测试使用独立临时数据目录 + 独立端口的服务器实例，最后跑无需服务器的功能测试
# 用法: bash tests/run-all.sh [port]
set -u
PORT="${1:-19095}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOG="$ROOT/.test-data/server.log"
mkdir -p "$ROOT/.test-data"
cd "$ROOT"
# 回归测试临时关闭 API Key 强制鉴权（仅本会话生效，生产的服务不设置此变量）
# 子进程（含测试脚本内部 spawn 的服务器）会继承该环境变量
export POKER_API_KEY_DISABLED=1
# 回归专用：临时放开「功能开关类」（邮件/短信/充值/大额告警）的二次验证门禁，
# 避免测试辅助函数「取票时临时开启邮件服务、用完还原」被自己的还原动作拦住。
# 生产不设置；verify-super-auth.js 会显式关闭它，以验证真实门禁规则。
export POKER_CONFIG_AUTH_DISABLED=1

fail_total=0

# 精准杀掉占用指定端口的进程（不误伤用户其他 node 进程）
kill_port() {
  local port="$1"
  local pids
  # Windows 下 taskkill 返回后端口可能仍短暂处于 LISTENING：必须轮询到释放，
  # 否则新服务器因 EADDRINUSE 自退，测试却连到上一套套件的脏服务器（假失败）。
  for i in $(seq 1 20); do
    pids=$(netstat -ano 2>/dev/null | grep ":$port" | grep -i LISTENING | awk '{print $NF}' | sort -u)
    if [ -z "$pids" ]; then return 0; fi
    for pid in $pids; do
      # Git Bash 会把 /F 误转成 F:/，taskkill 静默失败；改用 PowerShell 按精确 PID 停止。
      powershell.exe -NoProfile -Command "Stop-Process -Id $pid -Force -ErrorAction SilentlyContinue" >/dev/null 2>&1
    done
    sleep 1
  done
  echo "!! 端口 $port 未能释放"
  return 1
}

start_server() {
  # 每个套件使用全新临时数据目录（mktemp 创建，无需删除旧目录，规避删除安全钩子）
  local tmpdir
  tmpdir="$(mktemp -d "${TMPDIR:-/tmp}/poker-test.XXXXXX")" || return 1
  DATA_DIR="$tmpdir" PORT="$PORT" node server/sync-server.js > "$LOG" 2>&1 &
  # 等待就绪（最多 20 秒）
  for i in $(seq 1 20); do
    if curl -s -m 2 "http://127.0.0.1:$PORT/api/admin/status" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "!! 服务器启动失败，日志:"
  cat "$LOG"
  return 1
}

run_suite() {
  local name="$1"; shift
  echo ""
  echo "########## $name ##########"
  if ! "$@"; then
    echo ">>> $name 失败"
    fail_total=$((fail_total + 1))
  fi
}

# 需要独立干净服务器的套件（每套显式传 PORT，覆盖各测试文件默认端口差异）
for suite in \
  "api-admin-auth-test.js" \
  "api-admin-rules-test.js" \
  "api-withdraw-rule-test.js" \
  "api-config-test.js" \
  "api-rank-oplog-test.js" \
  "api-smoke-test.js" \
  "api-user-mgmt-test.js" \
  "verify-qr-login-security.js" \
  "verify-static-sec.js" \
  "verify-entertainment-screen.js" \
  "verify-custom-reward-award.js" \
  "verify-email.js"; do
  kill_port "$PORT" || exit 1
  if ! start_server; then exit 1; fi
  run_suite "$suite" env PORT="$PORT" BASE_HOST="127.0.0.1" node "tests/$suite"
  kill_port "$PORT" || exit 1
done

# 以下套件按 API_BASE / WS_URL 寻址（不读 PORT），同样每套一台干净服务器
for suite in \
  "api-history-test.js" \
  "verify-monthly-ticket.js" \
  "verify-monthly-signup.js" \
  "verify-special-prizes.js" \
  "verify-admin-monthly.js" \
  "verify-stores.js" \
  "verify-asset-ledger.js" \
  "verify-asset-api-spec.js" \
  "verify-score-boards.js" \
  "verify-custom-boards.js" \
  "verify-anti-farm.js" \
  "verify-store-report-mail.js"; do
  kill_port "$PORT" || exit 1
  if ! start_server; then exit 1; fi
  run_suite "$suite" env API_BASE="http://127.0.0.1:$PORT" WS_URL="ws://127.0.0.1:$PORT" node "tests/$suite"
  kill_port "$PORT" || exit 1
done

# 自带服务器的套件（内部自行 spawn + kill，使用各自固定端口）：先清端口再跑，避免残留进程占用
for entry in \
  "deduct-ticket-test.js:19123" \
  "verify-avatar-sync.js:19111" \
  "verify-realtime-sync.js:9120" \
  "verify-reward-consistency.js:9121" \
  "verify-r78.js:19981" \
  "verify-r78b.js:19150" \
  "verify-r78c.js:19152" \
  "verify-r78f.js:19154" \
  "verify-clubname-sync.js:19130" \
  "verify-trio-sync.js:19131" \
  "verify-tier-boundaries.js:19132" \
  "verify-season-points.js:19160" \
  "verify-notice.js:19161" \
  "verify-notice-rich.js:19163" \
  "verify-admin-history-detail.js:19164" \
  "verify-stats-oplog-bulkemail.js:19162" \
  "verify-whitelist.js:19133" \
  "verify-backup-report.js:19134" \
  "verify-full-backup.js:19938" \
  "verify-email-bind.js:19999" \
  "verify-email-change-flow.js:19156" \
  "verify-logs-round32.js:19135" \
  "verify-super-auth.js:19180" \
  "verify-email-templates.js:19211" \
  "verify-admin-login-code.js:19212" \
  "verify-file-log.js:19213"; do
  suite="${entry%%:*}"
  sport="${entry##*:}"
  kill_port "$sport" || exit 1
  run_suite "$suite" node "tests/$suite"
  kill_port "$sport" || exit 1
done

# 功能测试（无需服务器）
run_suite "functional-test.js" node tests/functional-test.js

# 奖励文案一致性静态检查（无需服务器）：后台是唯一文案基准，大屏/选手端不得擅自改名
run_suite "verify-reward-labels.js" node tests/verify-reward-labels.js

# 导出 CSV/打印成绩单 奖励字段 + 状态文案一致性（无需服务器）：含 computePlayerReward 单测
run_suite "verify-export-rewards.js" node tests/verify-export-rewards.js

# 流水类型标签三端同源（无需服务器）：admin 屏显/导出 + 选手端 所有 txTypeMap 含全部规范键
run_suite "verify-txtype-labels.js" node tests/verify-txtype-labels.js

# 管理后台「未定义函数调用」守卫（无需服务器，AST 扫描）：
# 曾因 admin.js 调用了只在 player.js 里定义的 loadingInlineHtml()，
# 选手档案「查看比赛详情」一点就抛 ReferenceError 且被静默吞掉 → 用户看到「点了没反应」。
run_suite "verify-admin-undefined-calls.js" node tests/verify-admin-undefined-calls.js

# 安装端口链路守卫（自带服务器实例）：带 BOM 的 config.json 必须被服务端正确解析并按
# httpPort 监听（PS 5.1 Out-File -Encoding UTF8 写出的 BOM 曾让 JSON.parse 静默失败，
# 导致「安装时设了自定义端口却永远是 80」）；安装向导必须写无 BOM 配置、端口文案如实。
run_suite "verify-setup-port.js" node tests/verify-setup-port.js

# 第三十四轮：流水类型全覆盖（无需服务器）：扫描 store/server 所有 addTransaction 的 type，
# 断言每个用户可见流水类型都在前端 txTypeMap 有中文标签（防止新增流水漏标导致显示原始英文）
run_suite "verify-txtypes-complete.js" node tests/verify-txtypes-complete.js

# 流水时间 屏显/CSV/选手端 三端同源（无需服务器）：fmtDateTime 单测 + 弃用裸 tx.ts/UTC ISO
run_suite "verify-tx-export-time.js" node tests/verify-tx-export-time.js

# 创建比赛默认名去重（无需服务器）
run_suite "verify-unique-tournament-name.js" node tests/verify-unique-tournament-name.js
run_suite "verify-auto-finish.js" node tests/verify-auto-finish.js

# 新建赛事表单回归（无需服务器）：typeVal TDZ 声明顺序 + 现金字段/文案零残留 + 纯奖励口径
run_suite "verify-create-tournament-form.js" node tests/verify-create-tournament-form.js

# 娱乐赛结构库守卫（无需服务器）：17 种玩法完整性 + 纯票制无现金文案 + 三端标签一致 + 起始筹码可按赛事调整
run_suite "verify-entertainment-structures.js" node tests/verify-entertainment-structures.js

# 第三十六轮：邀请赛邀请函 + 冠军赛费用（门票+冠军卡）核心链路（无需服务器）
run_suite "verify-invitation-flows.js" node tests/verify-invitation-flows.js

# 第三十八轮：财务报表汇总口径 + 全局流水日期筛选链路（无需服务器）
run_suite "verify-finance-summary.js" node tests/verify-finance-summary.js

# 全局流水全部统计实时刷新（无需服务器）：经营总览不缓存 / 定时刷新不被输入打断 / 区间随此刻重算
run_suite "verify-tx-realtime.js" node tests/verify-tx-realtime.js

# 后台 UI 与稳定性守卫（无需服务器）：区块独立期间 / 会员统计卡片可点筛 / reload 闸门
run_suite "verify-admin-ui-guards.js" node tests/verify-admin-ui-guards.js

# 静态资源版本化 / 前端版本自检 / 会话失效停摆 / 置顶筛选栏（无需服务器）
run_suite "verify-asset-version.js" node tests/verify-asset-version.js

# 短信（手机验证码）框架 + 手机/邮箱互补验证（无需服务器）
run_suite "verify-sms-framework.js" node tests/verify-sms-framework.js

# 服务协议与隐私政策一致性（无需服务器）
run_suite "verify-legal-docs.js" node tests/verify-legal-docs.js

# 前端跨端函数引用守卫（无需服务器）：共享工具函数必须在本页可解析（防止选手端误用 admin 专有函数导致整页报错）
run_suite "verify-frontend-globals.js" node tests/verify-frontend-globals.js

# 操作日志归属语义 + 充值/兑换与流水账单关联 + 换邮箱手机验证码渠道（无需服务器）：
# 选手自助操作必须记成「用户本人」（曾被 role 兜底写成管理员）、自助路由禁 null 操作人、
# 充值/兑换流水必须带订单号/渠道/操作人、更换邮箱必须支持「当前邮箱 / 已绑定手机号」二选一
run_suite "verify-oplog-attribution.js" node tests/verify-oplog-attribution.js

# 「我的」页面可折叠区块（无需服务器）：邀请函与流水两端都可折叠、空列表说明常显、交互同构
run_suite "verify-mine-collapsible.js" node tests/verify-mine-collapsible.js

# 小程序「我的」页门店收起/切换（无需服务器）：默认只展示当前门店、切店持久化并重新请求服务端、单门店不显示入口
run_suite "verify-mine-stores.js" node tests/verify-mine-stores.js

# 赛事统计「剩余门票/月票/冠军卡」列 + 选手档案体验（无需服务器）：
# /api/rankings 下发账号实时资产、memberId 失效按手机号兜底找回、战绩排行表 PC 端不左右滑动
run_suite "verify-career-assets-ui.js" node tests/verify-career-assets-ui.js

# 赛事卡片 meta 时间（同天省略日期） + pending 标签（已报名/参赛）
run_suite "verify-card-meta.js" node tests/verify-card-meta.js

# 当前盲注计算 admin/screen/player 三端同源（共享 computeCurrentBlinds）
run_suite "verify-blinds-sync.js" node tests/verify-blinds-sync.js

# 奖励圈表格（无需服务器）：小程序奖励圈表头与 web 同源 + 两页共用实现 + 边界场景单测。
# 曾出现：小程序把奖励圈压成一行文本（9 · 🎫1 · ⭐10），用户看不出每个数字是哪类奖励。
run_suite "verify-reward-table.js" node tests/verify-reward-table.js

# 跨端同步一致性守卫（无需服务器）：镜像广播 / 白名单广播与字段归一化 / 流水零限制与顺序
run_suite "verify-cross-end-sync.js" node tests/verify-cross-end-sync.js

# 换绑邮箱两步验证（无需服务器静态检查）：服务端强制原邮箱先验证身份 + 票据一次性；三端向导两步化
run_suite "verify-email-change-ui.js" node tests/verify-email-change-ui.js

# 本地会员删除链路守卫（无需服务器）：推送链路 / 跨刷新补推 / 判定函数场景单测
run_suite "verify-local-member-delete.js" node tests/verify-local-member-delete.js

# 全站 URL 路由守卫（无需服务器）：固定 /admin + /user/* + /<账号>/<tab> 的页面路由结构不许回退
run_suite "verify-url-routes.js" node tests/verify-url-routes.js

# 榜单跨端一致性守卫（无需服务器）：web / 小程序 / 管理后台的榜单切换·单位·每榜单赛季·我的页去重
run_suite "verify-board-ui-consistency.js" node tests/verify-board-ui-consistency.js

# 服务端口守卫（无需服务器）：默认 80 / 后台可自定义 / 可选 HTTPS(443) / 公告弹窗不抢占前台弹窗
run_suite "verify-server-port.js" node tests/verify-server-port.js

# 打包产物验收：仅当 dist/PokerClub.exe 存在时执行（未打包时自动跳过，不阻塞源码测试）
# 校验 exe 的三端页面可访问、数据文件不外泄、奖励文案跟随后台、进圈选手完整显示
EXE_PORT=$((PORT + 5))
kill_port "$EXE_PORT"
if [ -f "$ROOT/dist/PokerClub.exe" ]; then
  # 传相对路径：Git Bash 的 /d/... 形式 Windows 版 Node 无法识别，交由脚本内部拼 ROOT
  run_suite "verify-exe-build.js" node tests/verify-exe-build.js "dist/PokerClub.exe" "$EXE_PORT"
else
  echo ""
  echo "########## verify-exe-build.js ##########"
  echo "  (跳过：dist/PokerClub.exe 不存在，尚未打包)"
fi
kill_port "$EXE_PORT"

echo ""
echo "=========================================="
if [ "$fail_total" -eq 0 ]; then
  echo "全部测试通过 ✅"
else
  echo "存在 $fail_total 个失败套件 ❌"
fi
echo "=========================================="
exit $fail_total
