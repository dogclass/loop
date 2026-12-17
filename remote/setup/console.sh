#!/usr/bin/env bash
# ============================================================================
# 搭建向导「控制台服务」一步（以工作账号运行，文件已由向导传到 ~/vps-console）
#   1. 没有 Claude Code 就用官方安装脚本装到 ~/.local/bin
#   2. 跑 install.sh（ttyd / agent / 远程桌面配置 / 工作台 / Codex）
#   3. 记下这次部署的版本号，本机据此判断要不要重新部署
#
# 环境变量（向导按选项传）：VPSC_WANT_CLAUDE=0/1、VPSC_SKIP_CLOUDCLI、VPSC_SKIP_CODEX、
#   VPSC_SKIP_DESKTOP、VPSC_NO_SUDO（都交给 install.sh 用）、VPSC_BUILD（版本号）
# ============================================================================
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
cd "$HOME"
if [ "${VPSC_WANT_CLAUDE:-1}" = 1 ]; then
  printf '\n== Claude Code\n'
  if command -v claude >/dev/null; then claude --version 2>/dev/null || true
  else
    echo "安装 Claude Code（官方脚本，装到 ~/.local/bin）"
    curl -fsSL --retry 3 https://claude.ai/install.sh | bash
    command -v claude >/dev/null && claude --version || echo "!! Claude Code 没装上，稍后可在终端里重试：curl -fsSL https://claude.ai/install.sh | bash"
  fi
fi
bash "$HOME/vps-console/install.sh"
printf '%s\n' "${VPSC_BUILD:-unknown}" >"$HOME/vps-console/.build"
