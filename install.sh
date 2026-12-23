#!/usr/bin/env bash
# TK 工作台 · macOS / Linux 一键部署
# 用法：
#   ./install.sh
#   ./install.sh --check
#   ./install.sh --smoke
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "未找到 Node.js。请先安装 20 / 22 LTS：https://nodejs.org/zh-cn/download" >&2
  echo "macOS 也可：brew install node" >&2
  exit 1
fi

exec node setup.mjs "$@"
