#!/bin/bash
# ============================================================================
# 工作台（CloudCLI）调用 claude 的入口：CLAUDE_CLI_PATH 指向这里
#
#   - 用哪个账号看 ~/.config/vpsc/wb-account（工作台左下角的账号卡片里切换），
#     没有或是 default 就用 ~/.claude；其它名字用 ~/.claude-<名>（和终端里 cc 同一套）
#   - 每条消息都会重新调用一次 claude，所以切换账号从下一条消息起生效
#   - 会话记录共用默认账号的目录：把 ~/.claude-<名>/projects/<当前目录> 链到
#     ~/.claude/projects/<当前目录>。这样换账号后能接着同一个会话聊，工作台的会话列表也都看得到
#   - 只换账号，不碰任何凭证文件（刷新 token 由 claude 自己在各自目录里做）
# ============================================================================
REAL="$HOME/.local/bin/claude"
slot=$(head -c 64 "$HOME/.config/vpsc/wb-account" 2>/dev/null | tr -cd 'A-Za-z0-9_-')

if [ -n "$slot" ] && [ "$slot" != default ] && [ -d "$HOME/.claude-$slot" ]; then
  export CLAUDE_CONFIG_DIR="$HOME/.claude-$slot"
  # claude 给目录起名的规则：每个非字母数字的字符换成 -（按字符算，所以要 UTF-8 区域设置）
  enc=$(pwd -P | LC_ALL=C.UTF-8 sed 's/[^a-zA-Z0-9]/-/g')
  if [ ${#enc} -le 200 ]; then
    src="$HOME/.claude/projects/$enc"
    dst="$CLAUDE_CONFIG_DIR/projects/$enc"
    if [ ! -L "$dst" ]; then
      mkdir -p "$src" "$CLAUDE_CONFIG_DIR/projects"
      if [ -d "$dst" ]; then
        # 这个账号以前在终端里用过这个目录：把记录挪到共用目录（同名的不覆盖），挪干净了再换成链接
        mv -n "$dst"/* "$dst"/.[!.]* "$src"/ 2>/dev/null
        rmdir "$dst" 2>/dev/null
      fi
      [ -e "$dst" ] || ln -s "$src" "$dst"
    fi
  fi
else
  unset CLAUDE_CONFIG_DIR
fi
exec "$REAL" "$@"
