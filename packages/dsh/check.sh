#!/bin/bash
# 发布前必检：全部 JS 语法检查（web boot 对插件导入失败是硬失败，语法错误=启动崩溃）
# 教训一：脚本必须 cd 到自身目录，禁止依赖调用方 cwd。
# 教训二（2026-11-26 复发）：手写文件清单必然漏登记——v13/v14/v15 三套 smoke 与
#   lib/autoingest.js、lib/distill.js、lib/gate.js、lib/live.js、lib/watchsvc.js
#   曾长期"存在但从不被检查"。改为**自动发现**：src 全量 *.js + tests 全量 *.mjs，
#   新增文件不必再登记（登记制的失效模式=静默漏检）。
cd "$(dirname "$0")" || exit 1
NODE="${NODE_BIN:-$(command -v node || true)}"
if [ -z "$NODE" ] && [ -x "$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node" ]; then
  NODE="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node"
fi
[ -n "$NODE" ] && [ -x "$NODE" ] || { echo "[check] node (>=24) not found in PATH"; exit 1; }
rc=0
cnt=0
while IFS= read -r f; do
  cnt=$((cnt + 1))
  if ! "$NODE" --check "$f"; then
    echo "[check] 语法错误: $f"
    rc=1
  fi
done < <(find . -name "*.js" -o -name "*.mjs" | grep -v "/node_modules/" | grep -v "/\.backup-" | sort)
if [ -f "scripts/build-client.mjs" ]; then
  if ! "$NODE" scripts/build-client.mjs --check; then
    echo "[check] client.js 与 src/client/* 不同步，请运行 node scripts/build-client.mjs"
    rc=1
  fi
fi
if [ $rc -eq 0 ]; then
  echo "[check] 全部通过（$cnt 个文件，自动发现）"
else
  echo "[check] 存在语法错误，禁止发布"
fi
exit $rc
