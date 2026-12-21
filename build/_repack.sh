#!/usr/bin/env bash
# 打包流水线：三件产物（主程序 / debug 变体 / 安装包）
# ⚠️ 铁律：一律「先在系统临时目录构建，再 cp 进 dist」。
#    某些环境（本机沙箱安全策略）会拦截 pkg 直写项目内路径，产物大小正常但内容被破坏，
#    表现为双击 exe 立刻退出（node: resolveMainPath paths[0] undefined）或 SETUP_SMOKE 失败。
#    —— 因此自检必须包含「安装包 smoke」，只比大小查不出来。
ROOT="D:/WeChat-Apps/Poker"
NODE="C:/Users/Jasonzhong/.workbuddy/binaries/node/versions/22.22.2-6/node.exe"
PKG="$ROOT/node_modules/@yao-pkg/pkg/lib-es5/bin.js"
STAGE="C:/Users/Jasonzhong/AppData/Local/Temp/pokerclub-build"
STAMP=$(date +%Y%m%d-%H%M%S)
ARCH="$ROOT/dist/archive/$STAMP"
mkdir -p "$ARCH" "$STAGE"

echo "[0/8] 重新生成内嵌托盘脚本（tray.ps1 -> base64）"
# ⚠️ 铁律：托盘脚本以 base64 内嵌在 build/tray/tray-assets.js 里（pkg 快照读不到外部 .ps1）。
#    改了 build/tray/tray.ps1 却忘了重新生成 → exe 里跑的是旧托盘（曾出现「菜单全灰 / 启动停止点不动」）。
cd "$ROOT"
"$NODE" "$ROOT/build/tray/gen-tray-assets.js" || { echo "!!! 托盘脚本内嵌生成失败"; exit 1; }
# 安装包 payload 里也有一份托盘脚本（开机自启直接跑它）→ 必须与 build/tray 下的源文件一致
cp -f "$ROOT/build/tray/tray.ps1" "$ROOT/build/tray/tray-launch.vbs" "$ROOT/build/setup/payload/"
echo "  托盘脚本已同步到 setup payload"

echo "[1/8] 归档旧产物 -> $ARCH"
mv -f "$ROOT/dist/PokerClub.exe" "$ARCH/" 2>/dev/null || true
mv -f "$ROOT/dist/PokerClub-debug.exe" "$ARCH/" 2>/dev/null || true
mv -f "$ROOT/dist/PokerClub-Setup.exe" "$ARCH/" 2>/dev/null || true
# 归档只保留最近 2 份：每次构建约 240MB，不清理会无限膨胀（曾累积到 1.7GB）
if [ -d "$ROOT/dist/archive" ]; then
  ls -1dt "$ROOT/dist/archive"/*/ 2>/dev/null | tail -n +3 | while read -r old; do rm -rf "$old"; done
fi

echo "[2/8] pkg 主程序 -> 临时目录 (subsystem 3)"
cd "$ROOT"
rm -f "$STAGE/PokerClub.exe" "$STAGE/PokerClub-debug.exe" "$STAGE/PokerClub-Setup.exe"
"$NODE" "$PKG" . --output "$STAGE/PokerClub.exe" --targets node22-win-x64

echo "[3/8] debug 变体 = patch 前副本 (保留 subsystem 3)"
cp -f "$STAGE/PokerClub.exe" "$STAGE/PokerClub-debug.exe"

echo "[4/8] 主程序 -> GUI subsystem 2"
"$NODE" "$ROOT/build/patch-gui.js" "$STAGE/PokerClub.exe"

echo "[4b/8] 主程序 / debug 变体写入自定义图标"
"$NODE" "$ROOT/build/patch-icon.js" "$STAGE/PokerClub.exe" "$ROOT/build/app/app.ico" || true
"$NODE" "$ROOT/build/patch-icon.js" "$STAGE/PokerClub-debug.exe" "$ROOT/build/app/app.ico" || true

echo "[5/8] 拷贝到 setup payload"
cp -f "$STAGE/PokerClub.exe" "$ROOT/build/setup/payload/PokerClub.exe"

echo "[6/8] pkg setup (cwd=build/setup) -> 临时目录"
cd "$ROOT/build/setup"
"$NODE" "$PKG" . --output "$STAGE/PokerClub-Setup.exe" --targets node22-win-x64

echo "[7/8] setup -> GUI subsystem 2 (120MB 偶发 EBUSY，重试)"
for i in 1 2 3 4 5 6 7 8; do
  if "$NODE" "$ROOT/build/patch-gui.js" "$STAGE/PokerClub-Setup.exe"; then
    echo "patch-gui setup OK"
    break
  fi
  echo "patch-gui setup 重试 $i ..."
  sleep 1
done

# 安装包也写入同一个图标（安装程序/桌面快捷方式显示一致）
"$NODE" "$ROOT/build/patch-icon.js" "$STAGE/PokerClub-Setup.exe" "$ROOT/build/app/app.ico" || true

echo "[8/8] 落盘到 dist + 自检（大小 + 安装包 smoke）"
cd "$ROOT"
cp -f "$STAGE/PokerClub.exe" "$ROOT/dist/PokerClub.exe"
cp -f "$STAGE/PokerClub-debug.exe" "$ROOT/dist/PokerClub-debug.exe"
cp -f "$STAGE/PokerClub-Setup.exe" "$ROOT/dist/PokerClub-Setup.exe"

"$NODE" -e '
const fs = require("fs");
const list = ["PokerClub.exe", "PokerClub-debug.exe", "PokerClub-Setup.exe"];
let bad = 0;
for (const f of list) {
  const sa = fs.statSync(process.argv[1] + "/" + f).size;
  const sb = fs.existsSync("dist/" + f) ? fs.statSync("dist/" + f).size : -1;
  const ok = sa === sb;
  if (!ok) bad++;
  console.log((ok ? "  ok  " : "  BAD ") + f + "  stage=" + sa + " dist=" + sb);
}
process.exit(bad ? 1 : 0);
' "$STAGE"
if [ $? -ne 0 ]; then
  echo "!!! 落盘大小不一致：dist 写入被拦截（产物已损坏）。"
  exit 1
fi
SMOKE=$(POKER_SETUP_SMOKE=1 "$ROOT/dist/PokerClub-Setup.exe" 2>&1 | tail -1)
echo "  安装包 smoke: $SMOKE"
case "$SMOKE" in
  *SETUP_SMOKE_PASS*) : ;;
  *) echo "!!! 安装包自检失败：产物内容被破坏（大小正常也可能损坏）。"; exit 1 ;;
esac

echo "REPACK_DONE"
ls -la "$ROOT/dist/"*.exe
