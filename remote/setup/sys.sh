#!/usr/bin/env bash
# ============================================================================
# 搭建向导里要 root 权限的几步。向导以 root（或 sudo）运行它；每一步都可以反复跑。
#
#   sys.sh account <工作账号> <免密sudo 0|1> <公钥整行>   建账号、装公钥、开 linger
#   sys.sh base                                          tmux / ttyd / fail2ban 等基础组件，内存小时加 swap
#   sys.sh desktop                                       XFCE + TigerVNC + noVNC + 拼音 + Chrome
#   sys.sh harden <工作账号> [updates] [services] [recidive] [perms] [bridge] [nopass]
#
# 只支持 Debian / Ubuntu（apt + systemd）。
# ============================================================================
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
say() { printf '\n== %s\n' "$*"; }
[ "$(id -u)" = 0 ] || { echo "!! 要用 root 运行"; exit 1; }
command -v apt-get >/dev/null || { echo "!! 只支持 Debian / Ubuntu（没找到 apt-get）"; exit 1; }
APT=(apt-get -y -q -o DPkg::Lock::Timeout=600 -o Dpkg::Progress-Fancy=0 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold)
apt_update() { say "更新软件源"; "${APT[@]}" update; }
# 只装源里有的包，避免某个发行版缺一个包就整批失败
apt_some() {
  local want=() p
  for p in "$@"; do
    if dpkg -s "$p" >/dev/null 2>&1; then continue; fi
    if apt-cache show "$p" >/dev/null 2>&1; then want+=("$p"); else echo "  （源里没有 $p，跳过）"; fi
  done
  [ ${#want[@]} -eq 0 ] && { echo "  都已安装"; return 0; }
  echo "  安装：${want[*]}"
  "${APT[@]}" install --no-install-recommends "${want[@]}"
}
ver_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" = "$2" ]; }

die() { echo "!! $*" >&2; exit 1; }
check_work_uid() {
  local uid
  uid=$(id -u -- "$U") || die "找不到工作账号 $U"
  [ "$uid" != 0 ] || die "工作账号不能使用 root 的 UID"
}
as_work_user() {
  # 重定向、通配符和权限修改都放在降权后的 shell 里，root 不打开用户控制的路径。
  runuser -u "$U" -- /bin/bash -eu -s -- "$@"
}
set_account_sudo() (
  # 从根目录逐级检查并进入。只有 root 能改目录项时，检查和替换之间才不会被用户换成链接。
  local dir mode rule tmp
  cd /
  for dir in . etc sudoers.d; do
    [[ ! -L $dir && -d $dir && -O $dir ]] || die "sudoers 目录类型或属主异常：$PWD/$dir"
    mode=$(stat -c %a -- "$dir")
    (( (8#$mode & 0022) == 0 )) || die "sudoers 目录允许其他用户写入：$PWD/$dir"
    cd -- "./$dir"
  done
  rule="90-vpsc-$U"
  [[ ! -L $rule && ( ! -e $rule || ( -f $rule && -O $rule ) ) ]] || die "sudoers 文件类型或属主异常：$PWD/$rule"
  if [ "$NOPASS" = 1 ]; then
    # 同目录独占创建，visudo 验证成功后才替换；失败保留旧规则。
    tmp=$(mktemp ".${rule}.XXXXXXXX")
    trap 'rm -f -- "$tmp"' EXIT
    printf '%s ALL=(ALL) NOPASSWD:ALL\n' "$U" >"$tmp"
    chmod 440 "$tmp"
    visudo -cf "$tmp" >/dev/null || die "sudoers 检查没过：$rule"
    mv -fT -- "$tmp" "$rule"
    echo "  已开全量免密 sudo（$PWD/$rule）；按维护动作授权见 README 的「免密 sudo 的折中方案」"
  elif [ -f "$rule" ]; then
    rm -f -- "$rule"
    echo "  已收回向导写入的免密 sudo"
  fi
)

step=${1:-}; shift || true
case "$step" in

account)
  U=${1:?缺工作账号}; NOPASS=${2:-0}; PUB=${3:?缺公钥}
  [ "$U" = root ] && { echo "!! 工作账号不能是 root（Claude Code 不允许在 root 下跳过权限确认）"; exit 1; }
  case "$U" in *[!a-z0-9_-]*|[!a-z_]*) echo "!! 账号名只能用小写字母、数字、- 和 _，且以字母开头"; exit 1 ;; esac
  if ! command -v sudo >/dev/null; then apt_update; apt_some sudo; fi
  say "工作账号 $U"
  if id "$U" >/dev/null 2>&1; then echo "  已存在"
  else useradd -m -s /bin/bash "$U"; echo "  已新建（没有密码，只能用密钥登录）"; fi
  check_work_uid
  grp=sudo; getent group sudo >/dev/null || grp=wheel
  usermod -aG "$grp" "$U" && echo "  已加入 $grp 组"
  # 关闭时先收回旧授权；开启时等账号步骤成功，避免装公钥失败却已授予 root 权限。
  if [ "$NOPASS" != 1 ]; then set_account_sudo; fi
  say "装登录公钥"
  as_work_user "$PUB" <<'USER_SSH'
  umask 077
  [[ $HOME = /* && ! -L $HOME ]] || { echo "!! 家目录路径异常：$HOME"; exit 1; }
  cd -- "$HOME"
  [[ ! -L .ssh ]] || { echo "!! .ssh 是符号链接"; exit 1; }
  mkdir -p -- .ssh
  [[ -O .ssh ]] || { echo "!! .ssh 不属于工作账号"; exit 1; }
  cd ./.ssh
  chmod 700 .
  AK=authorized_keys
  [[ ! -L $AK && ( ! -e $AK || ( -f $AK && -O $AK ) ) ]] || { echo "!! $AK 类型或属主异常"; exit 1; }
  body=$(printf '%s' "$1" | awk '{print $2}')
  # 正文为空时 grep -qF "" 永远命中，会误报「已经有了」而公钥其实没装
  [ -n "$body" ] || { echo "!! 公钥格式不对（应为「ssh-ed25519 AAAA… 备注」）"; exit 1; }
  touch -- "$AK"
  chmod 600 "$AK"
  if grep -qF -- "$body" "$AK"; then echo "  已经有了"; else printf '%s\n' "$1" >>"$AK"; echo "  已写入 $PWD/$AK"; fi
USER_SSH
  say "开 linger（没人登录时服务也在）"
  loginctl enable-linger "$U"; echo "  Linger=$(loginctl show-user "$U" -p Linger --value 2>/dev/null)"
  if sshd -T 2>/dev/null | grep -qi '^allowusers'; then
    sshd -T 2>/dev/null | grep -qiE "^allowusers.*\b$U\b" || echo "!! sshd 设了 AllowUsers 而且不含 $U：在 /etc/ssh/sshd_config 里加上，否则新账号登不进来"
  fi
  if [ "$NOPASS" = 1 ]; then set_account_sudo; fi
  ;;

base)
  apt_update
  say "基础组件"
  apt_some tmux curl ca-certificates python3 python3-systemd git xclip ffmpeg fail2ban xz-utils unzip less procps iproute2
  say "网页终端 ttyd（要 1.7 以上）"
  v=$(ttyd --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)
  if [ -z "$v" ]; then apt_some ttyd || true; v=$(ttyd --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true); fi
  if [ -z "$v" ] || ! ver_ge "$v" 1.7.0; then
    case "$(uname -m)" in x86_64) a=x86_64 ;; aarch64) a=aarch64 ;; *) echo "!! 不认识的架构 $(uname -m)"; exit 1 ;; esac
    echo "  源里的 ttyd 是 ${v:-没有}，改用官方静态版 1.7.7"
    curl -fsSL --retry 3 -o /usr/local/bin/ttyd.new "https://github.com/tsl0922/ttyd/releases/download/1.7.7/ttyd.$a"
    chmod 755 /usr/local/bin/ttyd.new && mv /usr/local/bin/ttyd.new /usr/local/bin/ttyd
  fi
  /usr/local/bin/ttyd --version 2>/dev/null || ttyd --version
  # 包里带的系统服务会监听 0.0.0.0:7681，一律屏蔽（我们用自己的用户服务，只绑 127.0.0.1）
  if systemctl list-unit-files ttyd.service 2>/dev/null | grep -q ttyd; then
    systemctl disable --now ttyd.service >/dev/null 2>&1 || true; systemctl mask ttyd.service >/dev/null 2>&1 || true
    echo "  系统 ttyd.service 已屏蔽"
  fi
  say "fail2ban（SSH 防爆破）"
  # 新系统常常没有 /var/log/auth.log，统一读 systemd 日志
  if [ ! -f /etc/fail2ban/jail.d/vpsc-sshd.local ]; then
    printf '[sshd]\nenabled = true\nbackend = systemd\nmaxretry = 5\nbantime = 1h\n' >/etc/fail2ban/jail.d/vpsc-sshd.local
  fi
  systemctl enable --now fail2ban >/dev/null 2>&1 || true
  systemctl restart fail2ban || echo "!! fail2ban 没起来（不影响使用）"
  say "内存与 swap"
  mem=$(awk '/^MemTotal/{print int($2/1024)}' /proc/meminfo); sw=$(awk '/^SwapTotal/{print int($2/1024)}' /proc/meminfo)
  echo "  内存 ${mem} MB，swap ${sw} MB"
  if [ "$mem" -lt 3500 ] && [ "$sw" -lt 512 ] && [ ! -e /swapfile ]; then
    free=$(df -Pk / | awk 'NR==2{print int($4/1048576)}')
    if [ "$free" -ge 8 ]; then
      fallocate -l 2G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
      chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
      grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >>/etc/fstab
      echo "  内存偏小，已加 2 GB swap（远程桌面 + Chrome + 工作台同时开时防止被杀）"
    else echo "  磁盘剩余不到 8 GB，没加 swap"; fi
  fi
  # Codex 的命令沙箱用 bubblewrap 建用户命名空间；Ubuntu 24.04 起默认
  # kernel.apparmor_restrict_unprivileged_userns=1 会挡掉（报 loopback: Failed RTM_NEWADDR），
  # 只给 /usr/bin/bwrap 放行，系统的总限制不动
  say "Codex 沙箱（bubblewrap）"
  apt_some bubblewrap || true
  if [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = 1 ] && command -v apparmor_parser >/dev/null && [ -x /usr/bin/bwrap ]; then
    if [ ! -f /etc/apparmor.d/bwrap ]; then
      printf '%s\n' '# vps-console：只允许 bubblewrap 建用户命名空间（Codex 命令沙箱要用）。' 'abi <abi/4.0>,' 'include <tunables/global>' '' \
        'profile bwrap /usr/bin/bwrap flags=(unconfined) {' '  userns,' '' '  include if exists <local/bwrap>' '}' >/etc/apparmor.d/bwrap
    fi
    apparmor_parser -r /etc/apparmor.d/bwrap && echo "  已放行 /usr/bin/bwrap" || echo "!! AppArmor 规则没加载上（Codex 只能聊天、跑不了命令）"
  else echo "  不需要（系统没限制用户命名空间）"; fi
  ;;

desktop)
  apt_update
  say "桌面环境 XFCE + TigerVNC + noVNC（约 5～10 分钟，占 1.5 GB 左右）"
  apt_some xfce4 xfce4-terminal thunar dbus-x11 x11-xserver-utils xfonts-base xdg-utils \
    tigervnc-standalone-server tigervnc-tools novnc websockify python3-websockify \
    fonts-noto-cjk fonts-noto-color-emoji pulseaudio xclip xdotool ffmpeg
  say "拼音输入法 fcitx5"
  apt_some fcitx5 fcitx5-chinese-addons fcitx5-frontend-gtk3 fcitx5-frontend-gtk4 fcitx5-frontend-qt5 || echo "!! 拼音没装全（不影响桌面）"
  say "Chrome"
  if command -v google-chrome >/dev/null; then google-chrome --version
  elif [ "$(dpkg --print-architecture)" = amd64 ]; then
    (
      T=$(mktemp -d)
      trap 'rm -rf -- "$T"' EXIT
      curl -fsSL --retry 3 -o "$T/vpsc-chrome.deb" https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
      "${APT[@]}" install "$T/vpsc-chrome.deb"
    )
    google-chrome --version
  else
    echo "!! Chrome 没有 $(dpkg --print-architecture) 版，远程桌面里的浏览器要自己装 chromium，并把 desktop.sh 里的 google-chrome 改掉"
  fi
  # 远程桌面视频（Selkies，说明见 desktop.sh）；install.sh 有免密 sudo 时也装同一个版本，两处一起改
  say "远程桌面视频 Selkies"
  SK_VER=2.2.1
  if [ "$(dpkg-query -W -f '${Version}' selkies 2>/dev/null | cut -d- -f1)" = "$SK_VER" ]; then echo "Selkies $SK_VER 已装"
  else
    . /etc/os-release
    case "$ID-${VERSION_ID:-}" in
      ubuntu-24.04) SK_OS=ubuntu24.04 ;; ubuntu-26.04) SK_OS=ubuntu26.04 ;;
      debian-12) SK_OS=debianbookworm ;; debian-13) SK_OS=debiantrixie ;; *) SK_OS= ;;
    esac
    SK_DEB="selkies-$SK_VER-$SK_OS-$(dpkg --print-architecture).deb"
    if [ -z "$SK_OS" ]; then echo "!! Selkies 没有 $PRETTY_NAME 的安装包：远程桌面用兼容模式（noVNC）"
    else
      (
        T=$(mktemp -d)
        trap 'rm -rf -- "$T"' EXIT
        if curl -fsSL --retry 3 -o "$T/$SK_DEB" "https://github.com/selkies-project/selkies/releases/download/$SK_VER/$SK_DEB"; then
          case "$SK_DEB" in
            selkies-2.2.1-ubuntu24.04-amd64.deb) WANT=4bc87969acf45951fbf6148b9d7e23717df58411e5a47d361b99b78842caaa8c ;;
            *) WANT=$(curl -fsSL "https://api.github.com/repos/selkies-project/selkies/releases/tags/$SK_VER" | tr ',' '\n' | grep -A30 "\"name\": *\"$SK_DEB\"" | grep -m1 -o 'sha256:[0-9a-f]\{64\}' | cut -d: -f2 || true) ;;
          esac
          if [ -n "$WANT" ] && [ "$(sha256sum "$T/$SK_DEB" | cut -d' ' -f1)" = "$WANT" ]; then
            "${APT[@]}" install "$T/$SK_DEB" || echo "!! Selkies 没装上：远程桌面用兼容模式"
          else echo "!! Selkies 安装包校验不通过，没有安装"; fi
        else echo "!! Selkies 下载失败：远程桌面用兼容模式"; fi
      )
    fi
  fi
  if ufw status 2>/dev/null | grep -q 'Status: active' && ! ufw status | grep -qE '^60996/udp'; then
    ufw allow 60996/udp comment 'vps-console desktop video' >/dev/null && echo "防火墙已放行 UDP 60996（远程桌面视频）"
  fi
  ;;

harden)
  U=${1:?缺工作账号}; shift
  has() { local a; for a in "${OPTS[@]}"; do [ "$a" = "$1" ] && return 0; done; return 1; }
  OPTS=("$@")
  check_work_uid
  if has updates; then
    say "自动安全更新 + 装完积压更新"
    apt_update; apt_some unattended-upgrades
    printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\nAPT::Periodic::AutocleanInterval "7";\n' >/etc/apt/apt.conf.d/20auto-upgrades
    "${APT[@]}" upgrade
    [ -f /var/run/reboot-required ] && echo "!! 装了要重启才生效的更新（多半是内核）：搭完后在「远程维护」里重启一次"
  fi
  if has services; then
    say "停用 VPS 用不到的服务"
    for s in avahi-daemon avahi-daemon.socket cups cups.socket cups.path cups-browsed ModemManager; do
      if systemctl is-active --quiet "$s" || systemctl is-enabled --quiet "$s" 2>/dev/null; then
        systemctl disable --now "$s" >/dev/null 2>&1 || true; echo "  已停用 $s"
      fi
    done
  fi
  if has recidive; then
    say "fail2ban 惯犯规则（一天内被封 3 次 → 封一周）"
    printf '[recidive]\nenabled = true\nbantime = 1w\nfindtime = 1d\nmaxretry = 3\n' >/etc/fail2ban/jail.d/recidive.local
    systemctl restart fail2ban && echo "  已开"
  fi
  if has perms; then
    say "账号目录权限收紧到 700"
    as_work_user <<'USER_PERMS'
    [[ $HOME = /* && ! -L $HOME ]] || { echo "!! 家目录路径异常：$HOME"; exit 1; }
    cd -- "$HOME"
    dirs=(.claude .claude-* .codex)
    if [[ ! -L .config ]]; then dirs+=(.config/vpsc); else echo "  跳过符号链接 .config"; fi
    for d in "${dirs[@]}"; do
      if [[ -L $d ]]; then echo "  跳过符号链接 $d"
      elif [[ -d $d ]]; then chmod 700 -- "$d"; echo "  $PWD/$d"; fi
    done
    if [[ -L .claude.json ]]; then echo "  跳过符号链接 .claude.json"
    elif [[ -f .claude.json ]]; then chmod 600 .claude.json; fi
USER_PERMS
  fi
  if ! grep -qiE '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config.d/' /etc/ssh/sshd_config; then
    echo "!! sshd_config 没有 Include sshd_config.d，跳过 SSH 相关加固"
  else
    say "SSH 设置"
    C=/etc/ssh/sshd_config.d/05-vpsc.conf
    {
      echo "# VPS 控制台搭建向导写入（删掉这个文件 + systemctl reload ssh 即可还原）"
      if has bridge; then
        echo "# 本地转发照常；远程转发只给「本机桥接」用，只能监听 VPS 回环的 17601-17620"
        echo "AllowTcpForwarding yes"
        echo "PermitListen $(seq -s ' ' -f '127.0.0.1:%g' 17601 17620)"
      fi
      echo "MaxAuthTries 4"
      echo "LoginGraceTime 30"
    } >"$C"
    N=/etc/ssh/sshd_config.d/04-vpsc-nopass.conf
    if has nopass; then
      printf '# 只允许密钥登录（向导确认密钥能登录后才写）\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n' >"$N"
    fi
    if sshd -t; then
      systemctl reload ssh 2>/dev/null || systemctl reload sshd
      echo "  已生效"; has nopass && echo "  已关闭密码登录：以后只能用本机保存的密钥登录（设置页可导出备份）"
    else
      rm -f "$C" "$N"; echo "!! sshd 配置检查没过，已撤回"; exit 1
    fi
  fi
  ;;

*) sed -n 2,12p "$0"; exit 2 ;;
esac
echo
echo "完成：$step"
