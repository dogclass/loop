#!/usr/bin/env bash
# ============================================================================
# 远程桌面（TigerVNC Xvnc + XFCE + websockify + Chrome）
#
#   desktop.sh start [宽x高]       启动（已在跑就什么都不做）
#   desktop.sh open <网址>         在远程 Chrome 打开网址（桌面没起会先起）
#   desktop.sh Files [目录]        打开文件管理器
#   desktop.sh stop                全部关掉，释放约 1 GB 内存
#   desktop.sh status              看进程和端口
#   desktop.sh stream <档> [resize|fixed]   开视频串流（档：smooth / balanced / sharp），已按同样设置在跑就不动
#   desktop.sh stream-stop         只关视频串流，桌面留着
#   desktop.sh stream-selftest     对正在运行的视频核对 PID、停止并检查日志，桌面留着
#
# 为什么用 Xvnc 而不是 Xvfb + x11vnc：
#   - Xvnc 支持"持续推送"：画面变了服务器直接发，不用浏览器每帧先发请求再等一个往返
#     （215ms 的链路上，x11vnc 滚动网页一秒只有 4～5 帧）
#   - 支持远端改分辨率：桌面跟着窗口大小变，不用缩放，字是清楚的
#   - 支持扩展剪贴板（UTF-8）：中文能复制粘贴；x11vnc 那条路只认 Latin1
#
# 网页和 VNC 后端只听私有 Unix socket；VNC 密码沿用 ~/.vnc/passwd。
# 旧的 ~/deploy/remote-desktop.sh 已改成转到这里（原文件备份为 .bak-x11vnc）。
# ============================================================================
set -uo pipefail

DISP="${DISP:-:1}"
GEOM="${GEOM:-1440x900}"
CHROME_PROFILE="${CHROME_PROFILE:-$HOME/.chrome-claude}"
SOCKET_DIR="$HOME/.config/vpsc"
VNC_SOCKET="$SOCKET_DIR/vnc.sock"
NOVNC_SOCKET="$SOCKET_DIR/novnc.sock"
WEB="$HOME/vps-console/web"
N="${DISP#:}"

# 拼音输入法：桌面里的程序（包括从这里开的 Chrome）都走 fcitx5；没装就不设，免得程序找不到输入法模块
if command -v fcitx5 >/dev/null 2>&1; then
  export GTK_IM_MODULE=fcitx QT_IM_MODULE=fcitx XMODIFIERS=@im=fcitx SDL_IM_MODULE=fcitx
fi

have() { command -v "$1" >/dev/null 2>&1; }
running() { pgrep -f "$1" >/dev/null 2>&1; }
# 看内核里的监听；进程崩溃后留在磁盘上的 socket 文件不代表服务已就绪。
socket_up() { ss -H -xl | awk -v s="$1" 'index($0, " " s " ") { seen=1 } END { exit !seen }'; }
xvnc_up() { pgrep -x Xvnc >/dev/null 2>&1 || pgrep -x Xtigervnc >/dev/null 2>&1; }

# ---- 视频串流（Selkies）
# noVNC 每帧要等浏览器确认，220 ms 的线路上一秒只有 3 帧左右；Selkies 把画面编成 H.264 视频，
# 经 WebRTC（UDP）连续推，声音一起走。UDP 前面再套一层 UDPspeeder：每 20 个包多发 6 个冗余包，
# 线路零星丢包当场补回，不用等 270 ms 重传（实测卡顿从 20 秒里约 5 秒降到 0.3 秒）。
#   浏览器 → 本机纠错程序 127.0.0.1:60997 → 本机 UDP → VPS 纠错服务 :60996 → Selkies :60997
# Selkies 告诉浏览器去连 127.0.0.1:60997（就是本机纠错程序），所以画面只会走纠错通道。
# 网页和信令只听私有 socket。画面仍经 UDP 纠错通道。
APP="$HOME/vps-console"
SK_PY=/opt/selkies/bin/python3
FEC_BIN="$APP/fec/speederv2"
FEC_KEY="$HOME/.config/vpsc/fec.key"
STREAM_DIR="$APP/stream"
STREAM_SOCKET="$SOCKET_DIR/selkies.sock"
MUX_PORT=60997
FEC_PORT=60996
stream_installed() { [ -x "$SK_PY" ] && [ -x "$FEC_BIN" ] && [ -s "$FEC_KEY" ]; }
# 在同一目录 inode 上加锁，避免换钥检查完进程后，界面又用旧钥启动串流。
with_stream_lock() (
  install -d -m 700 "$STREAM_DIR" && exec 9<"$STREAM_DIR" && flock -x 9 || exit 1
  "$@"
)
# 用内核记录的可执行文件核对身份。更新二进制后，旧进程仍可能持有已删除的 inode。
is_fec() {
  local exe comm state
  [[ "$1" =~ ^[1-9][0-9]*$ && -O "/proc/$1" ]] || return 1
  [ "/proc/$1/exe" -ef "$FEC_BIN" ] && return 0
  read -r comm 2>/dev/null <"/proc/$1/comm" && [ "$comm" = speederv2 ] || return 1
  if exe=$(readlink "/proc/$1/exe"); then
    [ "$exe" = "$FEC_BIN (deleted)" ]; return
  fi
  # 僵尸已退出；活的同名进程若因权限看不到 exe，就不能宣告已停。
  read -r _ _ state _ 2>/dev/null <"/proc/$1/stat" && [[ "$state" != Z && "$state" != X ]] || return 1
  return 2
}
pid_of() {
  local name="$1" f="$STREAM_DIR/$1.pid" p exe flag module
  [ -s "$f" ] && p=$(<"$f") && [[ "$p" =~ ^[1-9][0-9]*$ ]] || return 1
  if [ "$name" = fec ]; then
    is_fec "$p" || return 1
    { IFS= read -r -d '' exe && IFS= read -r -d '' flag; } 2>/dev/null <"/proc/$p/cmdline" &&
      [[ "$exe" = "$FEC_BIN" && "$flag" = -s ]] || return 1
  else
    { IFS= read -r -d '' exe && IFS= read -r -d '' flag && IFS= read -r -d '' module; } \
      2>/dev/null <"/proc/$p/cmdline" && [[ "$exe" = "$SK_PY" && "$flag" = -m && "$module" = selkies ]] || return 1
  fi
  echo "$p"
}
kill_pid() {
  local p signal
  p=$(pid_of "$1") || return 0
  for signal in TERM KILL; do
    [ "$(pid_of "$1")" = "$p" ] || return 0
    kill "-$signal" "$p" 2>/dev/null
    for _ in {1..30}; do
      [ "$(pid_of "$1")" = "$p" ] || return 0
      sleep 0.1
    done
  done
  [ "$(pid_of "$1")" != "$p" ] || { echo "$1 进程未退出" >&2; return 1; }
}
stream_stop() {
  kill_pid selkies && kill_pid fec && fec_stopped || return 1
  rm -f "$STREAM_DIR/selkies.pid" "$STREAM_DIR/fec.pid" "$STREAM_DIR/tier"
}
fec_stopped() {
  local proc p
  # 旧 pid 文件可能丢失或指向日志过滤器。遇到未登记的实例，保留现场、拒绝换钥。
  for proc in /proc/[0-9]*; do
    p=${proc##*/}
    if is_fec "$p"; then
      echo "纠错进程 $p 仍在运行，请核对 fec.pid" >&2; return 1
    elif [ "$?" = 2 ]; then
      echo "无法核实同名进程 $p 的可执行文件" >&2; return 1
    fi
  done
  return 0
}
stream_selftest() {
  local p log="$STREAM_DIR/fec.log" rc
  p=$(pid_of fec) || { echo "自检失败：请先开视频，fec.pid 必须指向纠错程序本身" >&2; return 1; }
  stream_stop || return 1
  if is_fec "$p"; then echo "自检失败：纠错进程仍在运行" >&2; return 1; fi
  if [ ! -f "$log" ] || [ "$(stat -Lc %a "$log")" != 600 ] || [ ! -s "$FEC_KEY" ]; then
    echo "自检失败：需要可读的密钥和权限为 600 的 fec.log" >&2; return 1
  fi
  # 等过滤器写完最后一行；grep 只返回状态，密钥和命中行都不进入命令行或输出。
  exec 8<"$log" && flock -s -w 5 8 || return 1
  LC_ALL=C grep -aFq -f "$FEC_KEY" <&8 && { echo "自检失败：日志含当前密钥" >&2; return 1; }
  rc=$?
  [ "$rc" = 1 ] || { echo "自检失败：读不到密钥或日志" >&2; return 1; }
  echo "自检通过：fec.pid 指向纠错进程 $p，已停止；fec.log 权限 600，未发现当前密钥"
}
start_fec() (
  local key line p
  key=$(<"$FEC_KEY") && [ -n "$key" ] || { echo "读不到纠错密钥"; exit 1; }
  # 先打开日志，过滤器持锁到 EOF。后台进程不能继承串流操作锁，否则下次停止会死等。
  umask 077
  fec_stopped || exit 1
  exec 8>>"$STREAM_DIR/fec.log" && chmod 600 "$STREAM_DIR/fec.log" && flock -x -w 5 8 || exit 1
  : >"$STREAM_DIR/fec.log" || exit 1
  setsid "$FEC_BIN" -s -l"0.0.0.0:$FEC_PORT" -r"$1:$MUX_PORT" -f20:6 -k "$key" --timeout 3 \
    9<&- > >(
      exec >&8 8>&- 2>/dev/null
      while IFS= read -r line || [ -n "$line" ]; do printf '%s\n' "${line//"$key"/***}"; done
    ) 8>&- 2>&1 </dev/null &
  p=$!
  # setsid 在同一 PID 上 exec；等到能核对身份再放行，紧接着的停止才不会错过它。
  if echo "$p" >"$STREAM_DIR/fec.pid"; then
    for _ in {1..50}; do pid_of fec >/dev/null && return 0; sleep 0.02; done
  fi
  # 登记失败时只回收本 shell 刚启动的后台作业，避免留下没有 pid 文件的服务。
  kill -KILL %+ 2>/dev/null
  wait "$p" 2>/dev/null
  echo "未能从 fec.pid 确认纠错进程" >&2; return 1
)
stream_start() {
  stream_installed || { echo "视频串流没装好（缺 Selkies 或纠错程序），重新部署服务端；先用兼容模式"; exit 3; }
  { xvnc_up && socket_up "$VNC_SOCKET"; } || start || exit 1
  with_stream_lock stream_start_locked "$@"
}
stream_start_locked() {
  local tier="${1:-balanced}" resize="${2:-fixed}"
  case "$tier" in smooth|balanced|sharp) ;; *) tier=balanced ;; esac
  [ "$resize" = resize ] || resize=fixed
  # Selkies 把 UDP 口开在本机的网卡地址上，纠错服务转给它
  local ip
  ip=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit }}')
  [ -n "$ip" ] || { echo "取不到本机网卡地址"; exit 1; }
  pid_of fec >/dev/null || start_fec "$ip" || return 1
  # 记下档位 + 本脚本的哈希：脚本更新（启动参数变了）后下次打开会重启，用上新参数
  local sig; sig="$tier $resize $(sha1sum "$0" | cut -c1-8)"
  if pid_of selkies >/dev/null && [ "$(cat "$STREAM_DIR/tier" 2>/dev/null)" = "$sig" ]; then
    echo "视频串流已在运行（$tier）"; return 0
  fi
  kill_pid selkies || return 1
  # 码率写成 "N-N" 是锁定：网页自己记住的设置盖不掉，档位由控制台统一定
  local q=()
  case "$tier" in
    smooth) q=(--video-bitrate=1500-1500) ;;
    balanced) q=(--video-bitrate=2500-2500 --video-max-qp=36) ;;
    # 全彩色（4:4:4）：字边不发虚；静止画面补发的精修帧画质更高
    sharp) q=(--video-bitrate=4000-4000 --video-max-qp=32 --video-fullcolor=true --video-paintover-crf=12-12) ;;
  esac
  # --frame-ancestors：控制台把它嵌在自己页面里（127.0.0.1 上的端口不固定），默认只许同源嵌入
  # 关掉画面上的「网络连接不佳」：它把拥塞控制主动压码率丢的帧也算进去，画面一静止就不再重判、会一直挂着；
  # 延迟看控制台侧栏
  # 不给浏览器配 STUN / TURN：默认会塞一个公共中转服务器，画面只走自己的纠错通道
  # Selkies 只认本人所有、别人不能读的配置文件（600），否则不用它、退回默认
  rm -f "$STREAM_DIR/rtc.json"
  (umask 077; printf '{"lifetimeDuration":"86400s","iceServers":[],"blockStatus":"NOT_BLOCKED","iceTransportPolicy":"all"}\n' >"$STREAM_DIR/rtc.json")
  local uid; uid=$(id -u)
  DISPLAY="$DISP" XDG_RUNTIME_DIR="/run/user/$uid" PULSE_SERVER="unix:/run/user/$uid/pulse/native" \
  setsid "$SK_PY" -m selkies --unix-socket="$STREAM_SOCKET" --enable-https=false --enable-basic-auth=false \
    --mode=webrtc --enable-dual-mode=false --webrtc-udp-mux-port="$MUX_PORT" --webrtc-public-ip=127.0.0.1 \
    --rtc-config-json="$STREAM_DIR/rtc.json" \
    --enable-resize="$([ "$resize" = resize ] && echo true || echo false)" \
    --framerate=30-30 --rate-control-mode=cbr "${q[@]}" \
    --frame-ancestors="'self',http://127.0.0.1:*" \
    --gamepad-enabled=false --enable-sharing=false --file-transfers=none --second-screen=false --printing-enabled=false \
    --ui-show-sidebar=false --ui-title=VPS \
    --ui-show-connection-indicator=false \
    9<&- >"$STREAM_DIR/selkies.log" 2>&1 </dev/null &
  echo $! >"$STREAM_DIR/selkies.pid"
  echo "$sig" >"$STREAM_DIR/tier"
  for _ in $(seq 1 60); do socket_up "$STREAM_SOCKET" && break; sleep 0.25; done
  if ! socket_up "$STREAM_SOCKET"; then
    echo "Selkies 没起来，看 $STREAM_DIR/selkies.log："; grep -vE 'gamepad|uinput' "$STREAM_DIR/selkies.log" | tail -5
    stream_stop; exit 1
  fi
  # 端口开了还要等它内部的推流端登记好，浏览器这时来连才不会扑空（扑空要隔几秒重试）
  for _ in $(seq 1 40); do grep -q 'Registered peer server' "$STREAM_DIR/selkies.log" && break; sleep 0.25; done
  echo "视频串流已就绪（$tier）"
}

stop_all() {
  with_stream_lock stream_stop || return 1
  # open 用自定义 profile；claude 经 xdg-open 拉起的是默认 profile，两个都关
  pkill -f "user-data-dir=$CHROME_PROFILE" 2>/dev/null && echo "chrome 已关闭"
  pkill -f "^/opt/google/chrome/chrome " 2>/dev/null
  sleep 1
  tmux kill-session -t xfce 2>/dev/null && echo "xfce 会话已关闭"
  for w in thunar xfce4-terminal xfce4-appfinder xfce4-panel xfdesktop xfsettingsd xfwm4 xfce4-session openbox fcitx5; do
    pkill -x "$w" 2>/dev/null || true
  done
  pkill -f websockify 2>/dev/null && echo "websockify 已关闭"
  pkill -x x11vnc 2>/dev/null && echo "x11vnc 已关闭"
  pkill -x Xvfb 2>/dev/null && echo "Xvfb 已关闭"
  { pkill -x Xvnc || pkill -x Xtigervnc; } 2>/dev/null && echo "Xvnc 已关闭"
  sleep 0.5
}

start() {
  local geom="${1:-$GEOM}"
  [[ "$geom" =~ ^[0-9]{3,4}x[0-9]{3,4}$ ]] || geom="$GEOM"
  for b in Xvnc startxfce4 websockify google-chrome; do
    have "$b" || { echo "缺少 $b，先在本机运行 部署到VPS.cmd"; exit 1; }
  done

  # 旧方案（Xvfb + x11vnc）还在跑：整套换掉。Chrome 的登录状态在磁盘上，不会丢
  if pgrep -x Xvfb >/dev/null || pgrep -x x11vnc >/dev/null; then
    echo "检测到旧的 Xvfb + x11vnc，换成 TigerVNC…"
    stop_all || exit 1
  fi

  if xvnc_up && ! socket_up "$VNC_SOCKET"; then
    echo "旧桌面仍在使用 TCP，请停止桌面后重新启动"
    return 1
  fi
  if ! xvnc_up; then
    rm -f "$VNC_SOCKET" || return 1
    rm -f "/tmp/.X$N-lock" "/tmp/.X11-unix/X$N" 2>/dev/null
    # -localhost/-interface：只绑 127.0.0.1；-AcceptSetDesktopSize：允许网页按窗口大小改分辨率
    # -SendPrimary=0：只同步真正"复制"的内容；默认连鼠标选中的文字也发，会把本机剪贴板冲掉
    # -FrameRate=24：先按"均衡"档起步（默认 60 帧，放视频时画面数据会把隧道堵住）；控制台按画质档再用 vncconfig 改
    # -AllowOverride：默认名单里没有 FrameRate，不加的话 vncconfig -set 会失败（还照样返回 0）
    setsid Xvnc "$DISP" -geometry "$geom" -depth 24 -rfbport -1 -rfbunixpath "$VNC_SOCKET" -rfbunixmode 0600 \
      -localhost -interface 127.0.0.1 -nolisten tcp \
      -rfbauth "$HOME/.vnc/passwd" -SecurityTypes VncAuth \
      -AlwaysShared -AcceptSetDesktopSize -SendPrimary=0 -FrameRate=24 \
      -AllowOverride=desktop,AcceptPointerEvents,SendCutText,AcceptCutText,SendPrimary,SetPrimary,FrameRate -desktop VPS \
      >"$HOME/.xvnc.log" 2>&1 </dev/null &
    for _ in $(seq 1 50); do [ -S "/tmp/.X11-unix/X$N" ] && socket_up "$VNC_SOCKET" && break; sleep 0.1; done
    { [ -S "/tmp/.X11-unix/X$N" ] && socket_up "$VNC_SOCKET"; } || { echo "Xvnc 没起来，看 ~/.xvnc.log："; tail -5 "$HOME/.xvnc.log"; exit 1; }
  fi

  # XFCE：先清掉别的窗口管理器（openbox 占着屏幕时 xfwm4 会直接退出 → 黑屏）
  if ! pgrep -x xfwm4 >/dev/null; then
    for w in xfce4-session xfwm4 xfce4-panel xfsettingsd xfdesktop openbox; do pkill -x "$w" 2>/dev/null || true; done
    # tmux 托管：nohup 挡不住 sshd 断开时的进程回收
    tmux kill-session -t xfce 2>/dev/null || true
    tmux new-session -d -s xfce -x 200 -y 50 \
      "export DISPLAY=$DISP GTK_IM_MODULE=${GTK_IM_MODULE:-} QT_IM_MODULE=${QT_IM_MODULE:-} XMODIFIERS=${XMODIFIERS:-} SDL_IM_MODULE=${SDL_IM_MODULE:-}; exec startxfce4"
    for _ in $(seq 1 40); do pgrep -x xfwm4 >/dev/null && break; sleep 0.25; done
  fi

  # 拼音输入法（Ctrl+空格 切换中英）。ibus 和它抢，先关掉
  if have fcitx5 && ! pgrep -x fcitx5 >/dev/null; then
    pkill -x ibus-daemon 2>/dev/null || true
    DISPLAY="$DISP" setsid fcitx5 -d --replace >"$HOME/.fcitx5.log" 2>&1 </dev/null
  fi

  if ! socket_up "$NOVNC_SOCKET" || ! pgrep -f "websockify.*$NOVNC_SOCKET" >/dev/null; then
    pkill -f websockify 2>/dev/null; sleep 0.3
    rm -f "$NOVNC_SOCKET" || return 1
    if [[ "$(websockify --help 2>&1)" == *--unix-listen* ]]; then
      setsid websockify --web="$WEB" --unix-listen="$NOVNC_SOCKET" --unix-target="$VNC_SOCKET" \
        >"$HOME/.websockify.log" 2>&1 </dev/null &
    else
      # 老版 websockify 已能连接 Unix 目标。只替换监听器，HTTP / WS 仍用原处理程序。
      setsid /usr/bin/python3 - websockify "$NOVNC_SOCKET" "$VNC_SOCKET" "$WEB" >"$HOME/.websockify.log" 2>&1 <<'PYTHON' &
import os, socket, socketserver, sys
from websockify.websocketproxy import WebSocketProxy

_, _, listener, target, web = sys.argv
proxy = WebSocketProxy(unix_target=target, web=web)

class UnixClient(socket.socket):
    # 老版在握手后无条件设置 TCP_NODELAY；Unix 流没有这个 TCP 选项。
    def setsockopt(self, level, option, *args):
        if (level, option) != (socket.IPPROTO_TCP, socket.TCP_NODELAY):
            super().setsockopt(level, option, *args)

class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        with UnixClient(fileno=os.dup(self.request.fileno())) as client:
            proxy.top_new_client(client, ("localhost", 0))

class Server(socketserver.ForkingMixIn, socketserver.UnixStreamServer):
    pass

os.umask(0o077)
with Server(listener, Handler) as server:
    server.serve_forever()
PYTHON
    fi
    for _ in $(seq 1 30); do socket_up "$NOVNC_SOCKET" && break; sleep 0.1; done
    socket_up "$NOVNC_SOCKET" || { echo "兼容桌面未启动，看 ~/.websockify.log"; return 1; }
  fi

  if pgrep -x xfwm4 >/dev/null; then echo "桌面已就绪（TigerVNC）。"
  else echo "警告：xfwm4 没起来，画面会是黑的，看 tmux attach -t xfce"; fi
}

# 换钥脚本复用同一把锁和同一个停止函数。
[[ "${BASH_SOURCE[0]}" = "$0" ]] || return 0

case "${1:-}" in
start|stream|open|Files)
  if [ -L "$SOCKET_DIR" ] || [ "$(stat -c '%u:%a' "$SOCKET_DIR")" != "$(id -u):700" ]; then
    echo "桌面 socket 目录必须由当前账号独占（~/.config/vpsc，权限 700）"; exit 1
  fi ;;
esac
case "${1:-}" in
start) start "${2:-}" ;;
open)
  url="${2:-}"
  [[ "$url" =~ ^https?:// ]] || { echo "用法: $0 open <http(s) 网址>"; exit 1; }
  { xvnc_up && socket_up "$VNC_SOCKET"; } || start || exit 1
  DISPLAY="$DISP" setsid google-chrome --user-data-dir="$CHROME_PROFILE" \
    --no-first-run --no-default-browser-check --disable-dev-shm-usage --hide-crash-restore-bubble \
    --start-maximized "$url" >"$HOME/.chrome.log" 2>&1 </dev/null &
  echo "已在远程 Chrome 打开：$url"
  ;;
Files)
  { xvnc_up && socket_up "$VNC_SOCKET"; } || start || exit 1
  DISPLAY="$DISP" setsid thunar "${2:-$HOME}" >"$HOME/.thunar.log" 2>&1 </dev/null &
  echo "已打开文件管理器：${2:-$HOME}"
  ;;
stop) stop_all || exit 1; echo "--- 当前内存"; free -h | head -2 ;;
stream) stream_start "${2:-}" "${3:-}" ;;
stream-stop) with_stream_lock stream_stop && echo "视频串流已关闭" ;;
stream-selftest) with_stream_lock stream_selftest ;;
status)
  for p in Xvnc xfwm4 websockify; do
    if pgrep -f "$p" >/dev/null; then echo "[运行] $p"; else echo "[停止] $p"; fi
  done
  if pid_of selkies >/dev/null; then echo "[运行] 视频串流（$(cat "$STREAM_DIR/tier" 2>/dev/null)）"; else echo "[停止] 视频串流"; fi
  echo "--- 监听端口（TCP 应全部是 127.0.0.1；UDP $FEC_PORT 是纠错服务，对外）"
  ss -lx | grep -F "$SOCKET_DIR/" || echo "无"
  ss -lunp 2>/dev/null | grep -E ":($FEC_PORT|$MUX_PORT)\b" || true
  ;;
*) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
