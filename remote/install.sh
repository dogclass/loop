#!/usr/bin/env bash
# ============================================================================
# vps-console 服务端安装（在 VPS 上以 dev 身份跑；可以反复跑）
#
# 做的事：
#   1. 装 ttyd（网页终端），确保系统自带的 ttyd.service 不在公网监听
#   2. 生成 agent 口令和 VNC 密码（~/.config/vpsc/，权限 600）
#   3. 远程桌面换成 TigerVNC（装包 + 网页目录 + 旧 remote-desktop.sh 转到 desktop.sh，原文件备份 .bak-x11vnc）
#      3b. 远程桌面视频：Selkies（系统包）+ UDPspeeder 纠错（~/vps-console/fec），防火墙放行 UDP 60996
#   4. 关掉 XFCE 窗口合成特效（VNC 下只会拖慢画面）
#   5. 装 systemd 用户服务：vpsc-agent（7690）、vpsc-ttyd（7681）、vpsc-sync（文件同步 22000 / 8384），都只绑 127.0.0.1
#   6. 打开 linger，让服务在没人登录时也在
#
# 搭建向导（发行版）会带这些环境变量来跑；个人版直接跑时都不设，行为不变：
#   VPSC_NO_SUDO=1        没有免密 sudo：缺的包不装、只提示（系统组件由向导用 root 装好）
#   VPSC_SKIP_DESKTOP=1   用户跳过了远程桌面：不装 TigerVNC / 拼音
#   VPSC_SKIP_CLOUDCLI=1  不装工作台（CloudCLI，1.5 GB）
#   VPSC_SKIP_CODEX=1     不装 Codex CLI
# ============================================================================
set -euo pipefail
APP="$HOME/vps-console"
CONF="$HOME/.config/vpsc"
UNIT_DIR="$HOME/.config/systemd/user"
DESKTOP_SH="$HOME/deploy/remote-desktop.sh"
say() { printf '\n== %s\n' "$*"; }
SUDO=sudo; [ "${VPSC_NO_SUDO:-}" = 1 ] && SUDO="sudo -n"
# 装缺的系统包；没有 sudo 权限时只提示
pkg_install() {
  if [ "${VPSC_NO_SUDO:-}" = 1 ]; then echo "!! 缺少 $*（没有免密 sudo，跳过；可在搭建向导里重跑「系统组件」）"; return 0; fi
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$@"
}

# 单独升级工作流可以只跑 --flow-sandbox；原本的部署也共用这一段。
say "工作流隔离（bubblewrap）"
[ -x /usr/bin/bwrap ] || pkg_install bubblewrap
if [ -x /usr/bin/bwrap ] && [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || true)" = 1 ] &&
   ! /usr/bin/bwrap --unshare-user --ro-bind / / /usr/bin/true 2>/dev/null; then
  # 保留管理员和发行版已有的规则，只给 bwrap 放行，不能调低系统的全局限制。
  if [ "${VPSC_NO_SUDO:-}" != 1 ] && command -v apparmor_parser >/dev/null; then
    if [ ! -f /etc/apparmor.d/bwrap ]; then
      printf '%s\n' 'abi <abi/4.0>,' 'include <tunables/global>' 'profile bwrap /usr/bin/bwrap flags=(unconfined) {' \
        '  userns,' '  include if exists <local/bwrap>' '}' | sudo tee /etc/apparmor.d/bwrap >/dev/null
    fi
    sudo apparmor_parser -r /etc/apparmor.d/bwrap || echo "!! bwrap 规则加载失败；请在工作流页检查隔离状态"
  else echo "!! 请用搭建向导重跑系统组件并检查 bwrap 的 AppArmor 规则"; fi
fi
# 执行者的转发器需要独立且可初始化回环的网络空间。
if /usr/bin/bwrap --unshare-all --unshare-net --unshare-user --disable-userns --ro-bind / / /usr/bin/true 2>/dev/null; then
  echo "工作流断网沙箱探测通过"
else
  echo "!! 没隔离，工作流将暂停。请检查 bubblewrap、用户命名空间和 AppArmor"
  [ "${1:-}" != --flow-sandbox ] || exit 1
fi
[ "${1:-}" != --flow-sandbox ] || exit 0

say "1/6 ttyd"
command -v ttyd >/dev/null || pkg_install ttyd
# Debian/Ubuntu 的包可能带一个监听 0.0.0.0:7681 的系统服务，一律屏蔽
if systemctl list-unit-files ttyd.service >/dev/null 2>&1 && systemctl list-unit-files ttyd.service | grep -q ttyd; then
  $SUDO systemctl disable --now ttyd.service >/dev/null 2>&1 || true
  $SUDO systemctl mask ttyd.service >/dev/null 2>&1 || true
  echo "系统 ttyd.service 已屏蔽"
fi
ttyd --version || echo "!! 没有 ttyd，网页终端不可用"
TTYD_BIN=$(command -v ttyd || echo /usr/bin/ttyd)

listeners=$(ss -H -ltnp) || { echo "无法核对旧桌面监听，请检查 ss"; exit 1; }
if grep -Eq ':(6085|6086)\s|:(6080|6081|59[0-9]{2})\s.*(selkies|python|websockify|Xvnc|Xtigervnc|x11vnc)' <<<"$listeners"; then
  echo "请先停止旧远程桌面，再部署；新桌面的内部服务只使用私有 socket"
  exit 1
fi

say "2/6 口令"
gen_alnum() {
  local len=$1 out="" chunk=""
  while [ "${#out}" -lt "$len" ]; do
    chunk=$(head -c 256 /dev/urandom | LC_ALL=C tr -dc 'A-Za-z0-9' || true)
    out="${out}${chunk}"
  done
  out="${out:0:$len}"
  [ "${#out}" -eq "$len" ] || { echo "!! 随机口令生成失败（长度不足 $len）" >&2; return 1; }
  printf '%s' "$out"
}
install -d -m 700 "$CONF" "$APP/stream"
# 部署和手动换钥都写 local.json；从读取旧钥到写完配置，使用 desktop.sh 的串流操作锁。
exec 9<"$APP/stream"
flock -x 9
[ -s "$CONF/token" ] || { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$CONF/token"; echo; }
[ -s "$CONF/vnc.pass" ] || gen_alnum 8 >"$CONF/vnc.pass"
# 远程桌面视频的纠错通道（UDP）用的密钥，本机经 SSH 拿到
[ -s "$CONF/fec.key" ] || gen_alnum 20 >"$CONF/fec.key"
chmod 600 "$CONF/token" "$CONF/vnc.pass" "$CONF/fec.key"
install -d -m 700 "$HOME/.vnc"
# 两种工具写出的格式相同。优先 vncpasswd：从标准输入读，其他进程从命令行看不到密码。
# x11vnc 只能把密码放在参数里（它的交互输入读终端，后台跑不可靠），只在没装 TigerVNC 的老机器上走到
if command -v vncpasswd >/dev/null; then vncpasswd -f <"$CONF/vnc.pass" >"$HOME/.vnc/passwd"
elif command -v x11vnc >/dev/null; then x11vnc -storepasswd "$(cat "$CONF/vnc.pass")" "$HOME/.vnc/passwd" >/dev/null 2>&1
else : >"$HOME/.vnc/passwd"; fi
chmod 600 "$HOME/.vnc/passwd"
# 本机程序连上隧道时读这个文件拿口令（只经 SSH 传输）；同目录临时文件原子替换
(
  local_tmp=$(mktemp "$CONF/.local.json.XXXXXXXX")
  trap 'rm -f -- "$local_tmp"' EXIT
  printf '{"token":"%s","vnc":"%s","fec":"%s","agentPort":7690,"ttydPort":7681,"novncPort":6080,"streamPort":6081,"fecPort":60996}\n' \
    "$(cat "$CONF/token")" "$(cat "$CONF/vnc.pass")" "$(cat "$CONF/fec.key")" >"$local_tmp"
  chmod 600 "$local_tmp"
  mv -f -- "$local_tmp" "$CONF/local.json"
)
exec 9<&-
echo "口令在 $CONF（600）"

say "3/6 远程桌面（TigerVNC）"
need=()
if [ "${VPSC_SKIP_DESKTOP:-}" != 1 ]; then
command -v Xvnc >/dev/null || need+=(tigervnc-standalone-server tigervnc-tools)
command -v xclip >/dev/null || need+=(xclip)
command -v xdotool >/dev/null || need+=(xdotool)
command -v ffmpeg >/dev/null || need+=(ffmpeg)
# 远程拼音输入法：fcitx5 + 拼音 + GTK/Qt 前端（Chrome 走 GTK）
dpkg -s fcitx5-chinese-addons >/dev/null 2>&1 || need+=(fcitx5 fcitx5-chinese-addons fcitx5-frontend-gtk3 fcitx5-frontend-gtk4 fcitx5-frontend-qt5)
fi
[ ${#need[@]} -gt 0 ] && pkg_install --no-install-recommends "${need[@]}"
Xvnc -version 2>&1 | grep -m1 -i tigervnc || true
# 拼音默认配置：英文键盘 + 拼音，Ctrl+空格 切换（已有配置不覆盖）
FCITX_PROFILE="$HOME/.config/fcitx5/profile"
if [ ! -s "$FCITX_PROFILE" ]; then
  install -d "$HOME/.config/fcitx5"
  printf '[Groups/0]\nName=默认\nDefault Layout=us\nDefaultIM=pinyin\n\n[Groups/0/Items/0]\nName=keyboard-us\nLayout=\n\n[Groups/0/Items/1]\nName=pinyin\nLayout=\n\n[GroupOrder]\n0=默认\n' >"$FCITX_PROFILE"
  echo "已写 fcitx5 默认配置（英文 + 拼音）"
fi
# 声音：PulseAudio 用户服务（没有声卡时它自动建一个空输出，远程声音从它的监听口采）
systemctl --user enable --now pulseaudio.socket >/dev/null 2>&1 || true
pactl info >/dev/null 2>&1 && echo "PulseAudio 正常" || echo "!! PulseAudio 没起来，远程声音不可用"
# 网页目录：自己的 viewer.html + noVNC 自带文件的软链接（vnc.html 照样能用）
install -d "$APP/web"
[ -d /usr/share/novnc ] && for f in /usr/share/novnc/*; do ln -sfn "$f" "$APP/web/$(basename "$f")"; done
chmod 755 "$APP/desktop.sh"
# 旧脚本（Xvfb + x11vnc）改成转到 desktop.sh，命令不变：start / open / Files / stop / status
if [ -f "$DESKTOP_SH" ] && ! grep -q 'vps-console/desktop.sh' "$DESKTOP_SH"; then
  cp -n "$DESKTOP_SH" "$DESKTOP_SH.bak-x11vnc"
  printf '#!/usr/bin/env bash\n# 已换成 TigerVNC 版，见 ~/vps-console/desktop.sh（原 Xvfb + x11vnc 版备份为 remote-desktop.sh.bak-x11vnc）\nexec "$HOME/vps-console/desktop.sh" "$@"\n' >"$DESKTOP_SH"
  echo "已把 $DESKTOP_SH 转到 desktop.sh（原文件备份为 .bak-x11vnc）"
fi
if pgrep -x Xvfb >/dev/null || pgrep -x x11vnc >/dev/null; then
  echo "旧桌面（Xvfb + x11vnc）还在跑：下次点「启动桌面」时自动换成 TigerVNC"
fi

# 远程桌面视频（Selkies + UDPspeeder 纠错），说明见 desktop.sh。缺了不影响别的：控制台自动用兼容模式（noVNC）
if [ "${VPSC_SKIP_DESKTOP:-}" != 1 ]; then
say "3b 远程桌面视频（Selkies + 纠错）"
# Selkies：系统包，装在 /opt/selkies。搭建向导的「远程桌面」一步（setup/sys.sh，root）也装同一个版本，两处一起改
SK_VER=2.2.1
if [ "$(dpkg-query -W -f '${Version}' selkies 2>/dev/null | cut -d- -f1)" = "$SK_VER" ]; then echo "Selkies $SK_VER 已装"
elif [ "${VPSC_NO_SUDO:-}" = 1 ]; then echo "!! 没装 Selkies（没有免密 sudo）：远程桌面用兼容模式；可在搭建向导里重跑「远程桌面」"
else
  . /etc/os-release
  case "$ID-${VERSION_ID:-}" in
    ubuntu-24.04) SK_OS=ubuntu24.04 ;; ubuntu-26.04) SK_OS=ubuntu26.04 ;;
    debian-12) SK_OS=debianbookworm ;; debian-13) SK_OS=debiantrixie ;; *) SK_OS= ;;
  esac
  SK_DEB="selkies-$SK_VER-$SK_OS-$(dpkg --print-architecture).deb"
  if [ -z "$SK_OS" ]; then echo "!! Selkies 没有 $PRETTY_NAME 的安装包：远程桌面用兼容模式"
  else
    T=$(mktemp -d)
    if curl -fsSL --retry 3 -o "$T/$SK_DEB" "https://github.com/selkies-project/selkies/releases/download/$SK_VER/$SK_DEB"; then
      # 核对哈希：常用的那个写死；其余的对 GitHub 发布页给的摘要
      case "$SK_DEB" in
        selkies-2.2.1-ubuntu24.04-amd64.deb) WANT=4bc87969acf45951fbf6148b9d7e23717df58411e5a47d361b99b78842caaa8c ;;
        *) WANT=$(curl -fsSL "https://api.github.com/repos/selkies-project/selkies/releases/tags/$SK_VER" | tr ',' '\n' | grep -A30 "\"name\": *\"$SK_DEB\"" | grep -m1 -o 'sha256:[0-9a-f]\{64\}' | cut -d: -f2 || true) ;;
      esac
      if [ -n "$WANT" ] && [ "$(sha256sum "$T/$SK_DEB" | cut -d' ' -f1)" = "$WANT" ]; then
        sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$T/$SK_DEB" >/dev/null && echo "Selkies $SK_VER 已装" || echo "!! Selkies 没装上：远程桌面用兼容模式"
      else echo "!! Selkies 安装包校验不通过，没有安装"; fi
    else echo "!! Selkies 下载失败：远程桌面用兼容模式，下次部署再试"; fi
    rm -rf "$T"
  fi
fi
# UDPspeeder：放在 ~/vps-console/fec；Windows 版也留一份，本机控制台经 SSH 取（核对哈希后再用）
FEC_VER=20230206.0 FEC_SHA=b64dd376a948995cb5da17d8eb171338ccd0553b9380e5164f8cb5ac4131bcaa
case "$(uname -m)" in x86_64) FEC_ARCH=speederv2_amd64 ;; *) FEC_ARCH= ;; esac
if [ -z "$FEC_ARCH" ]; then echo "!! 纠错程序没有 $(uname -m) 版：远程桌面用兼容模式"
elif [ "$(cat "$APP/fec/version" 2>/dev/null)" = "$FEC_VER" ] && [ -x "$APP/fec/speederv2" ]; then echo "纠错程序 $FEC_VER 已装"
else
  T=$(mktemp -d)
  if curl -fsSL --retry 3 -o "$T/s.tgz" "https://github.com/wangyu-/UDPspeeder/releases/download/$FEC_VER/speederv2_binaries.tar.gz" \
     && [ "$(sha256sum "$T/s.tgz" | cut -d' ' -f1)" = "$FEC_SHA" ] && tar xzf "$T/s.tgz" -C "$T" "$FEC_ARCH" speederv2_wepoll.exe; then
    install -d "$APP/fec"
    install -m 755 "$T/$FEC_ARCH" "$APP/fec/speederv2"
    install -m 644 "$T/speederv2_wepoll.exe" "$APP/fec/speederv2_wepoll.exe"
    echo "$FEC_VER" >"$APP/fec/version"
    echo "纠错程序 $FEC_VER 已装"
  else echo "!! 纠错程序下载或校验失败：远程桌面用兼容模式，下次部署再试"; fi
  rm -rf "$T"
fi
# 防火墙：纠错服务的 UDP 口要对外开（防火墙没开就不用管；云厂商的安全组要自己放行）
if $SUDO ufw status 2>/dev/null | grep -q 'Status: active'; then
  if $SUDO ufw status | grep -qE '^60996/udp'; then echo "防火墙已放行 UDP 60996"
  elif $SUDO ufw allow 60996/udp comment 'vps-console desktop video' >/dev/null 2>&1; then echo "防火墙已放行 UDP 60996（远程桌面视频）"
  else echo "!! 防火墙没放行 UDP 60996（没有免密 sudo）：远程桌面会自动用兼容模式；放行：sudo ufw allow 60996/udp"; fi
fi
fi

say "4/6 关闭 XFCE 窗口合成"
XML="$HOME/.config/xfce4/xfconf/xfce-perchannel-xml/xfwm4.xml"
if pgrep -x xfconfd >/dev/null && DISPLAY=:1 xfconf-query -c xfwm4 -p /general/use_compositing >/dev/null 2>&1; then
  DISPLAY=:1 xfconf-query -c xfwm4 -p /general/use_compositing -s false && echo "已关（运行中生效）"
elif [ -f "$XML" ]; then
  sed -i 's|name="use_compositing" type="bool" value="true"|name="use_compositing" type="bool" value="false"|' "$XML" && echo "已关（下次启动桌面生效）"
fi

say "5/6 systemd 用户服务"
# 工作台（CloudCLI）要 Node 22+，系统的 Node 18 给 ~/deploy 用，所以单独放一份在 ~/vps-console/node22
NODE22="$APP/node22"
if [ ! -x "$NODE22/bin/node" ]; then
  V=$(curl -fsSL https://nodejs.org/dist/index.json | python3 -c "import json,sys; print(next(r['version'] for r in json.load(sys.stdin) if r['version'].startswith('v22.') and r.get('lts')))")
  case "$(uname -m)" in aarch64) NA=arm64 ;; *) NA=x64 ;; esac
  echo "下载 Node $V（工作台用；系统没有 Node 18+ 时管理接口也用它）"
  (
    install -d "$APP"
    NODE_TMP=$(mktemp -d "$APP/.node22.XXXXXXXX")
    trap 'rm -rf -- "$NODE_TMP"' EXIT
    curl -fsSL "https://nodejs.org/dist/$V/node-$V-linux-$NA.tar.xz" | tar -xJ -C "$NODE_TMP" --strip-components=1
    "$NODE_TMP/bin/node" --version >/dev/null
    if [ -e "$NODE22" ]; then
      NODE_OLD="${NODE22}.old.$$"
      rm -rf -- "$NODE_OLD"
      mv -- "$NODE22" "$NODE_OLD"
      if mv -- "$NODE_TMP" "$NODE22"; then
        rm -rf -- "$NODE_OLD"
      else
        mv -- "$NODE_OLD" "$NODE22" || true
        exit 1
      fi
    else
      mv -- "$NODE_TMP" "$NODE22"
    fi
  )
fi
# 管理接口：系统 Node 18+ 就用系统的（个人版一直是这样），否则用上面这份
NODE_BIN=/usr/bin/node
/usr/bin/node -e 'process.exit(+process.versions.node.split(".")[0] < 18 ? 1 : 0)' 2>/dev/null || NODE_BIN="$NODE22/bin/node"
echo "管理接口用 $NODE_BIN（$("$NODE_BIN" -v)）"
chmod 755 "$APP/term.sh" "$APP/agent.js" "$APP/codex-mcp.js" "$APP/flow-mcp.js"
install -d "$UNIT_DIR"
# 文件同步（Syncthing）：版本和哈希只写在 sync-conf.js 一处（本机控制台也用它核对）。
# Linux 版给 vpsc-sync 服务跑，Windows 版留一份给本机控制台取（本机核对哈希后才用）
ST() { "$NODE_BIN" -p "require('$APP/sync-conf.js').$1"; }
ST_VER=$(ST VERSION)
case "$(uname -m)" in x86_64) ST_ARCH=amd64 ST_SHA=$(ST SHA.linuxAmd64) ;; aarch64) ST_ARCH=arm64 ST_SHA=$(ST SHA.linuxArm64) ;; *) ST_ARCH= ST_SHA= ;; esac
unzip1() { unzip -p "$1" "$2" 2>/dev/null || python3 -c 'import sys,zipfile; sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]))' "$1" "$2"; }
if [ -z "$ST_ARCH" ]; then echo "!! 文件同步没有 $(uname -m) 版，跳过"
elif [ "$(cat "$APP/sync/version" 2>/dev/null)" = "$ST_VER" ] && [ -x "$APP/sync/syncthing" ] && [ -f "$APP/sync/syncthing.exe" ]; then echo "文件同步 $ST_VER 已装"
else
  T=$(mktemp -d); U="https://github.com/syncthing/syncthing/releases/download/$ST_VER"
  if curl -fsSL --retry 3 -o "$T/l.tgz" "$U/syncthing-linux-$ST_ARCH-$ST_VER.tar.gz" && [ "$(sha256sum "$T/l.tgz" | cut -d' ' -f1)" = "$ST_SHA" ] \
     && curl -fsSL --retry 3 -o "$T/w.zip" "$U/syncthing-windows-amd64-$ST_VER.zip" && [ "$(sha256sum "$T/w.zip" | cut -d' ' -f1)" = "$(ST SHA.windowsZip)" ] \
     && tar xzf "$T/l.tgz" -C "$T" --strip-components=1 "syncthing-linux-$ST_ARCH-$ST_VER/syncthing" \
     && unzip1 "$T/w.zip" "syncthing-windows-amd64-$ST_VER/syncthing.exe" >"$T/syncthing.exe" \
     && [ "$(sha256sum "$T/syncthing.exe" | cut -d' ' -f1)" = "$(ST SHA.windowsExe)" ]; then
    systemctl --user stop vpsc-sync.service 2>/dev/null || true
    install -d "$APP/sync"
    install -m 755 "$T/syncthing" "$APP/sync/syncthing"
    install -m 644 "$T/syncthing.exe" "$APP/sync/syncthing.exe"
    echo "$ST_VER" >"$APP/sync/version"
    echo "文件同步 $ST_VER 已装"
  else echo "!! 文件同步下载或校验失败：同步功能先不可用，下次部署再试"; fi
  rm -rf "$T"
fi
if [ -x "$APP/sync/syncthing" ]; then
cat >"$UNIT_DIR/vpsc-sync.service" <<EOF
[Unit]
Description=vps-console file sync (Syncthing, 127.0.0.1:22000, 管理口 127.0.0.1:8384)
After=network.target

[Service]
# 每次启动前先把配置锁成只听 127.0.0.1、关掉发现 / 中继 / NAT / 自动升级（Syncthing 一启动就按配置开端口）
ExecStartPre=$NODE_BIN %h/vps-console/sync.js setup
ExecStart=%h/vps-console/sync/syncthing serve --home=%h/.config/vpsc/syncthing --no-browser --no-restart
Environment=STNODEFAULTFOLDER=1 STNOUPGRADE=1
Restart=on-failure
RestartSec=5
# 同步让着 Claude 和渲染
Nice=5
IOSchedulingClass=idle

[Install]
WantedBy=default.target
EOF
fi
cat >"$UNIT_DIR/vpsc-agent.service" <<EOF
[Unit]
Description=vps-console agent (127.0.0.1:7690)

[Service]
ExecStart=$NODE_BIN %h/vps-console/agent.js
Environment=PATH=%h/.local/bin:%h/bin:/usr/local/bin:/usr/bin:/bin
Environment=NODE_NO_WARNINGS=1
Restart=always
RestartSec=2
# 桌面进程由 agent 拉起，重启 agent 时不能连带杀掉
KillMode=process

[Install]
WantedBy=default.target
EOF
cat >"$UNIT_DIR/vpsc-gateway.service" <<EOF
[Unit]
Description=vps-console API gateway (127.0.0.1:7695)

[Service]
ExecStart=$NODE_BIN %h/vps-console/gateway.js
Environment=PATH=%h/.local/bin:%h/bin:/usr/local/bin:/usr/bin:/bin
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
EOF
cat >"$UNIT_DIR/vpsc-ttyd.service" <<EOF
[Unit]
Description=vps-console web terminal (ttyd, unix socket; agent 的门卫在 127.0.0.1:7681 转进来)

[Service]
# 只听 unix socket（~/.config/vpsc 是 700，VPS 上别的用户连不上）；浏览器从 7681 进来要先过 agent 的票据和 Host 检查
ExecStartPre=/bin/rm -f %h/.config/vpsc/ttyd.sock
ExecStart=$TTYD_BIN -i %h/.config/vpsc/ttyd.sock -W -a -O -t fontSize=15 -t "fontFamily=Cascadia Mono, Consolas, Microsoft YaHei Mono, monospace" -t disableLeaveAlert=true -t disableResizeOverlay=true -t titleFixed=VPS %h/vps-console/term.sh
Environment=PATH=%h/.local/bin:%h/bin:/usr/local/bin:/usr/bin:/bin
Environment=LANG=C.UTF-8
Restart=always
RestartSec=2
# tmux 服务器是 ttyd 的子进程，重启 ttyd 时会话必须留着
KillMode=process

[Install]
WantedBy=default.target
EOF
if [ "${VPSC_SKIP_CLOUDCLI:-}" = 1 ]; then echo "跳过工作台（CloudCLI）"
elif [ ! -x "$APP/cloudcli/bin/cloudcli" ]; then
  echo "安装 CloudCLI（约 1 分钟，占 1.5 GB 磁盘）"
  PATH="$NODE22/bin:$PATH" npm install -g --prefix "$APP/cloudcli" @cloudcli-ai/cloudcli --no-fund --no-audit 2>&1 | tail -2
fi
# Codex CLI（工作台里"连接 OpenAI Codex"要用），链到 ~/.local/bin，终端和工作台都能找到
if [ "${VPSC_SKIP_CODEX:-}" = 1 ]; then echo "跳过 Codex CLI"
elif [ ! -x "$APP/codex/bin/codex" ]; then
  echo "安装 Codex CLI"
  PATH="$NODE22/bin:$PATH" npm install -g --prefix "$APP/codex" @openai/codex --no-fund --no-audit 2>&1 | tail -1
fi
[ -x "$APP/codex/bin/codex" ] && install -d "$HOME/.local/bin" && ln -sfn "$APP/codex/bin/codex" "$HOME/.local/bin/codex"
# vpsc-notify（给本机弹提醒）、vpsc-render（渲染先写临时目录，成功后移进成片并提醒）
install -d "$HOME/.local/bin"
for c in vpsc-notify vpsc-render; do
  [ -f "$APP/$c.js" ] && chmod +x "$APP/$c.js" && ln -sfn "$APP/$c.js" "$HOME/.local/bin/$c"
done
# 工作台调 claude 走 claude-wb.sh：按工作台里选的账号切换（见脚本开头说明）
chmod +x "$APP/claude-wb.sh"
CLAUDE_BIN="$APP/claude-wb.sh"
touch "$HOME/.config/vpsc/cloudcli.env" && chmod 600 "$HOME/.config/vpsc/cloudcli.env"
cat >"$UNIT_DIR/vpsc-cloudcli.service" <<EOF
[Unit]
Description=vps-console workbench (CloudCLI, 127.0.0.1:3001; agent 在 3002 做前置代理)

[Service]
ExecStart=%h/vps-console/cloudcli/bin/cloudcli start
Environment=PATH=%h/vps-console/node22/bin:%h/.local/bin:%h/bin:/usr/local/bin:/usr/bin:/bin
Environment=HOST=127.0.0.1
Environment=SERVER_PORT=3001
Environment=CLAUDE_CLI_PATH=$CLAUDE_BIN
Environment=NODE_ENV=production
# 主目录（WORKSPACES_ROOT）由 agent 写在这里
EnvironmentFile=%h/.config/vpsc/cloudcli.env
WorkingDirectory=%h
Restart=on-failure
RestartSec=3
# 不开机自启：进工作台时 agent 才拉起，停掉能省内存
EOF

systemctl --user daemon-reload
systemctl --user enable vpsc-agent.service vpsc-gateway.service vpsc-ttyd.service >/dev/null 2>&1
systemctl --user restart vpsc-agent.service vpsc-gateway.service vpsc-ttyd.service
if [ -f "$UNIT_DIR/vpsc-sync.service" ]; then
  systemctl --user enable vpsc-sync.service >/dev/null 2>&1
  systemctl --user restart vpsc-sync.service || echo "!! 文件同步服务没起来：journalctl --user -u vpsc-sync 看原因"
fi

say "6/6 linger"
[ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" = yes ] || $SUDO loginctl enable-linger "$USER" || echo "!! 没开成 linger：断开 SSH 后服务可能会停（搭建向导的「工作账号」一步会开）"
echo "Linger=$(loginctl show-user "$USER" -p Linger --value)"

sleep 1.5
say "自检"
ss -ltn | grep -E '127\.0\.0\.1:(7690|7681|6080|6081|5900)\b' || true
if ss -ltn | grep -E '(0\.0\.0\.0|\*|\[::\]):(7690|7681|6080|6081|6085|6086|5900|8384|22000)\b'; then
  echo "!! 有端口监听在公网地址上，检查上面这行"; exit 1
fi
# 文件同步不该开任何 UDP 口（QUIC 22000 / 本地发现 21027 都关了）
if ss -lun | grep -E ':(22000|21027)\b'; then echo "!! 文件同步开了 UDP 口，检查上面这行"; exit 1; fi
# curl 从标准输入读整行请求头，避免自检令牌出现在进程列表里。
printf 'x-vpsc-token: %s\n' "$(<"$CONF/token")" | curl -s -H @- http://127.0.0.1:7690/ping && echo "  <- agent OK"
curl -s -o /dev/null -w 'ttyd HTTP %{http_code}\n' http://127.0.0.1:7681/
# 门卫自检：Host 不是本机的要被拒
curl -s -o /dev/null -w '门卫拒绝外来 Host：HTTP %{http_code}（应为 403）\n' -H 'Host: evil.example:7681' http://127.0.0.1:7681/
echo "完成。"
