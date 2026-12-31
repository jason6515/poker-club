#!/usr/bin/env bash
# 一次把当前分支推送到 GitHub 与 Gitee（等价于 git push all）
set -u
cd "$(dirname "$0")/.." || exit 1

BRANCH="${1:-$(git rev-parse --abbrev-ref HEAD)}"
if [ "$BRANCH" = "HEAD" ]; then
  echo "当前处于游离 HEAD，请指定分支名：bash scripts/push-all.sh <branch>"
  exit 1
fi

FAIL=0
for REMOTE in github gitee; do
  echo "==> push $BRANCH -> $REMOTE"
  if git push "$REMOTE" "$BRANCH:$BRANCH"; then
    echo "    OK"
  else
    echo "    失败：$REMOTE"
    FAIL=1
  fi
done

if [ "$FAIL" -ne 0 ]; then
  echo "同步未全部成功，请检查上面的错误"
  exit 1
fi
echo "GitHub 与 Gitee 均已更新"
