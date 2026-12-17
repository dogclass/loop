#!/usr/bin/env bash
# ============================================================================
# VPS 安全加固（可选，逐项开启）。不带参数 = 只检查、不改任何东西。
#
#   bash harden.sh                    只检查，打印每一项的现状
#   bash harden.sh --updates          装 unattended-upgrades（每天自动装安全更新）+ 立刻装完积压的更新
#   bash harden.sh --services         停用 VPS 用不到的服务：avahi(mDNS) / cups / cups-browsed / ModemManager
#   bash harden.sh --perms            ~/.claude*、~/.codex 账号目录收紧到 700（里面有登录凭证）
#   bash harden.sh --recidive         fail2ban 加"惯犯"规则：一天内被封 3 次的 IP 封一周
#   bash harden.sh --close-mosh       防火墙关掉 mosh 的 UDP 60000-61000（不用 mosh 时）
#   bash harden.sh --bridge           允许「本机桥接」：远程转发（-R）只能监听 VPS 的 127.0.0.1:17601-17620
#   bash harden.sh --no-bridge        收回：只允许本地转发（-L），桥接不能用
#   bash harden.sh --all              以上除 --close-mosh / --bridge / --no-bridge 外全部
#
# 每一项都可回滚，见 README「安全体检」一节。动防火墙前确认 KiwiVM 的 Root shell 能用。
# ============================================================================
set -uo pipefail
want() {
  for a in "${ARGS[@]}"; do
    [ "$a" = "$1" ] && return 0
    [ "$a" = --all ] && case "$1" in --close-mosh|--bridge|--no-bridge) ;; *) return 0 ;; esac
  done
  return 1
}
ARGS=("$@")
ok() { printf '  [OK]   %s\n' "$*"; }
bad() { printf '  [待办] %s\n' "$*"; }
act() { printf '  [改]   %s\n' "$*"; }

echo "== 1. 系统更新"
n=$(apt list --upgradable 2>/dev/null | grep -c -- '-security' || true)
if dpkg -l unattended-upgrades 2>/dev/null | grep -q '^ii'; then ok "已装 unattended-upgrades"; else bad "没装自动安全更新；积压安全更新 $n 个"; fi
if want --updates; then
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq unattended-upgrades
  printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\nAPT::Periodic::AutocleanInterval "7";\n' | sudo tee /etc/apt/apt.conf.d/20auto-upgrades >/dev/null
  sudo DEBIAN_FRONTEND=noninteractive apt-get -y -qq -o Dpkg::Options::=--force-confold upgrade
  act "已开自动安全更新并装完积压更新"
  [ -f /var/run/reboot-required ] && bad "需要重启才能用上新内核：sudo reboot（Claude 会话在 tmux 里，重启后要重新开）"
fi

echo "== 2. 多余服务"
for s in avahi-daemon cups cups-browsed ModemManager; do
  if systemctl is-active --quiet "$s"; then
    if want --services; then sudo systemctl disable --now "$s" >/dev/null 2>&1; sudo systemctl mask "$s" >/dev/null 2>&1; act "已停用 $s"
    else bad "$s 在运行（VPS 上用不到）"; fi
  else ok "$s 未运行"; fi
done
systemctl is-active --quiet avahi-daemon.socket && want --services && { sudo systemctl disable --now avahi-daemon.socket >/dev/null 2>&1; sudo systemctl mask avahi-daemon.socket >/dev/null 2>&1; }
systemctl is-active --quiet cups.socket && want --services && { sudo systemctl disable --now cups.socket cups.path >/dev/null 2>&1; }

echo "== 3. 账号目录权限"
for d in "$HOME/.claude" "$HOME"/.claude-* "$HOME/.codex"; do
  [ -d "$d" ] || continue
  m=$(stat -c %a "$d")
  if [ "$m" = 700 ]; then ok "$d 700"
  elif want --perms; then chmod 700 "$d"; act "$d $m → 700"
  else bad "$d 是 $m（建议 700）"; fi
done
[ -f "$HOME/.claude.json" ] && [ "$(stat -c %a "$HOME/.claude.json")" != 600 ] && { want --perms && chmod 600 "$HOME/.claude.json" && act "~/.claude.json → 600" || bad "~/.claude.json 不是 600"; }

echo "== 4. fail2ban"
if sudo fail2ban-client status recidive >/dev/null 2>&1; then ok "recidive 已开"
elif want --recidive; then
  printf '[recidive]\nenabled = true\nbantime = 1w\nfindtime = 1d\nmaxretry = 3\n' | sudo tee /etc/fail2ban/jail.d/recidive.local >/dev/null
  sudo systemctl restart fail2ban && act "已开 recidive（一天内被封 3 次 → 封一周）"
else bad "只有 sshd 规则（3 次失败封 1 小时），没有惯犯规则"; fi

echo "== 5. 防火墙"
if sudo ufw status | grep -q '60000:61000/udp'; then
  # 远程桌面视频的纠错服务在 60996（这个范围里），关 mosh 前先单独放行它
  if want --close-mosh; then sudo ufw allow 60996/udp comment 'vps-console desktop video' >/dev/null; sudo ufw delete allow 60000:61000/udp >/dev/null; act "已关 mosh UDP 端口（远程桌面视频的 UDP 60996 保留）"
  else bad "mosh UDP 60000-61000 对全网开放（不用 mosh 就关：--close-mosh）"; fi
else ok "mosh 端口未开放"; fi
pub=$(ss -ltnH | awk '{print $4}' | grep -vE '^(127\.|\[::1\]|\[::ffff:127)' | sort -u | tr '\n' ' ')
echo "  公网监听：${pub:-无}"

echo "== 6. 本机桥接（SSH 远程转发）"
SD=/etc/ssh/sshd_config.d
BRIDGE_PORTS=$(seq -s ' ' -f '127.0.0.1:%g' 17601 17620)
reload_sshd() { sudo systemctl reload ssh 2>/dev/null || sudo systemctl reload sshd; }
set_fwd() { # $1 = 新的 AllowTcpForwarding 值，$2 = PermitListen 列表（空 = 删掉），$3 = 成功提示
  # sshd 同一项只认第一次出现的值，sshd_config.d 按文件名顺序读。搭建向导写的 05-vpsc.conf 排在
  # 99-hardening.conf 前面，只改 99 的话「写了但不生效」。所以：所有文件里的转发设置先删掉，
  # 再写进排最前的那个（都没有就写 99-hardening.conf），改完用 sshd -T 读回实际值核对。
  local files f target bak got
  files=$(sudo grep -lsE '^[[:space:]]*(AllowTcpForwarding|PermitListen)[[:space:]]' "$SD"/*.conf | sort)
  target=$(printf '%s\n' $files | head -1)
  [ -n "$target" ] || target="$SD/99-hardening.conf"
  bak=$(mktemp -d)
  for f in $files "$target"; do [ -f "$f" ] && sudo cp -p "$f" "$bak/${f##*/}"; done
  restore() {
    for f in $files "$target"; do
      if [ -f "$bak/${f##*/}" ]; then sudo cp -p "$bak/${f##*/}" "$f"; else sudo rm -f "$f"; fi
    done
  }
  for f in $files; do
    sudo sed -i -E -e '/^# 只允许本地转发/d' -e '/^# 本地转发照常/d' -e '/^[[:space:]]*(AllowTcpForwarding|PermitListen)[[:space:]]/d' "$f"
  done
  if [ -n "$2" ]; then
    printf '# 本地转发照常；远程转发只给「本机桥接」用，只能监听 VPS 回环的 17601-17620
AllowTcpForwarding yes
PermitListen %s
' "$2" | sudo tee -a "$target" >/dev/null
  else
    printf '# 只允许本地转发（-L，noVNC/cloudcli 用）；禁用远程转发（-R）
AllowTcpForwarding local
' | sudo tee -a "$target" >/dev/null
  fi
  if ! sudo sshd -t; then restore; bad "sshd 配置检查没过，已还原"; rm -rf "$bak"; return; fi
  reload_sshd
  got=$(sudo sshd -T 2>/dev/null | awk '/^allowtcpforwarding /{print $2}')
  if [ "$got" = "$1" ]; then act "$3（写在 ${target##*/}）"
  else
    restore; reload_sshd
    bad "改完实际生效的是 AllowTcpForwarding=${got:-?}（应为 $1），已还原；看看 /etc/ssh/sshd_config 里是不是也写了这一项"
  fi
  rm -rf "$bak"
}
cur=$(sudo sshd -T 2>/dev/null | awk '/^allowtcpforwarding /{print $2}')
if want --bridge; then set_fwd yes "$BRIDGE_PORTS" "已允许本机桥接（只限 127.0.0.1:17601-17620）"
elif want --no-bridge; then set_fwd local "" "已收回远程转发"
elif [ "$cur" = local ]; then ok "只允许本地转发（本机桥接没开：要用就 --bridge）"
else
  pl=$(sudo sshd -T 2>/dev/null | awk '/^permitlisten /{$1=""; print}')
  case "$pl" in *any*) bad "允许远程转发且不限端口：运行 --bridge 限定到 17601-17620" ;; *) ok "本机桥接已开，远程转发只限回环 17601-17620" ;; esac
fi

echo "== 7. 只能手动做的（脚本不碰）"
sudo grep -rqs 'NOPASSWD' /etc/sudoers /etc/sudoers.d && bad "dev 免密 sudo：私钥一旦泄露 = 拿到 root。见 README 的折中方案"
echo "  [记录] KiwiVM 两步验证、本机私钥口令 + ssh-agent：2026-11-25 已做（VPS 上查不到，换机器时记得重做）"
echo
[ ${#ARGS[@]} -eq 0 ] && echo "只做了检查。要执行某一项，加对应参数重跑。"
