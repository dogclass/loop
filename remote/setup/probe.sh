#!/usr/bin/env bash
# ============================================================================
# 搭建向导：探测服务器现状，输出一行 JSON。只读，不改任何东西。
#
#   bash probe.sh [工作账号] [公钥正文（ssh-ed25519 后面那段 base64）]
#
# 以登录账号运行（root 或普通账号都行）；root 登录时能顺带看工作账号的家目录。
# ============================================================================
WU="${1:-$(id -un)}"
PUB="${2:-}"
# 下面会把账号名拼进 eval 的检查命令里（以 root 跑）：先挡掉引号、空格等字符
case "$WU" in ''|-*|*[!A-Za-z0-9_.-]*) echo '{"error":"bad user"}'; exit 2 ;; esac
out=''
j() { out+="\"$1\":$2,"; }
js() { local v="${2//\\/\\\\}"; v="${v//\"/\\\"}"; v="${v//$'\n'/ }"; out+="\"$1\":\"$v\","; }
b() { if eval "$2" >/dev/null 2>&1; then j "$1" true; else j "$1" false; fi; }
num() { case "$2" in ''|*[!0-9]*) j "$1" 0 ;; *) j "$1" "$2" ;; esac; }

[ -r /etc/os-release ] && . /etc/os-release
js os "${ID:-unknown}"; js osLike "${ID_LIKE:-}"; js osVer "${VERSION_ID:-}"; js osName "${PRETTY_NAME:-$(uname -s)}"
js arch "$(uname -m)"; js kernel "$(uname -r)"; js hostname "$(hostname 2>/dev/null)"
num cpus "$(nproc 2>/dev/null)"
num memMB "$(awk '/^MemTotal/{print int($2/1024)}' /proc/meminfo 2>/dev/null)"
num swapMB "$(awk '/^SwapTotal/{print int($2/1024)}' /proc/meminfo 2>/dev/null)"
num diskFreeGB "$(df -Pk / 2>/dev/null | awk 'NR==2{print int($4/1048576)}')"
js me "$(id -un)"
b isRoot '[ "$(id -u)" = 0 ]'
b apt 'command -v apt-get'
b systemd '[ -d /run/systemd/system ]'
b sudo 'command -v sudo'
b sudoNoPass 'sudo -n true'
b sudoGroup 'id -nG | grep -qwE "sudo|wheel|admin"'

# 工作账号
HOMEW=$(getent passwd "$WU" 2>/dev/null | cut -d: -f6)
js wu "$WU"; js wuHome "$HOMEW"
b wuExists '[ -n "$HOMEW" ]'
if [ "$(id -u)" = 0 ]; then
  b wuSudoNoPass "[ -n \"\$HOMEW\" ] && sudo -l -U '$WU' 2>/dev/null | grep -q 'NOPASSWD: ALL'"
elif [ "$WU" = "$(id -un)" ]; then
  b wuSudoNoPass 'sudo -n true'
else j wuSudoNoPass false; fi
b linger "[ -f '/var/lib/systemd/linger/$WU' ]"
case "$PUB" in
  ''|*[!A-Za-z0-9+/=]*) j keyOk false ;;
  *) b keyOk "grep -qF '$PUB' '$HOMEW/.ssh/authorized_keys'" ;;
esac

# 系统组件
js ttyd "$(ttyd --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)"
b tmux 'command -v tmux'
b curl 'command -v curl'
b python3 'command -v python3'
b fail2ban 'command -v fail2ban-client'
b xclip 'command -v xclip'
b ffmpeg 'command -v ffmpeg'
b xvnc 'command -v Xvnc'
b xfce 'command -v startxfce4'
b chrome 'command -v google-chrome'
b novnc '[ -d /usr/share/novnc ]'
b websockify 'command -v websockify'
b fcitx 'command -v fcitx5'
js sysNode "$(/usr/bin/node -v 2>/dev/null)"

# 工作账号下的东西（root 登录时也能看到）
b node22 "[ -x '$HOMEW/vps-console/node22/bin/node' ]"
b claude "[ -x '$HOMEW/.local/bin/claude' ] || command -v claude"
b codex "[ -x '$HOMEW/vps-console/codex/bin/codex' ]"
b cloudcli "[ -x '$HOMEW/vps-console/cloudcli/bin/cloudcli' ]"
b console "[ -s '$HOMEW/.config/vpsc/local.json' ]"
js build "$(head -c 64 "$HOMEW/vps-console/.build" 2>/dev/null)"

# 安全加固
b hardened '[ -f /etc/ssh/sshd_config.d/05-vpsc.conf ]'
b noPassLogin '[ -f /etc/ssh/sshd_config.d/04-vpsc-nopass.conf ]'
b unattended 'dpkg -s unattended-upgrades'
b sshdInclude 'grep -qiE "^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config.d/" /etc/ssh/sshd_config'

printf '{%s"ok":true}\n' "$out"
