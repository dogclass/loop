#!/usr/bin/env bash
# ============================================================================
# ttyd 的入口。网页上的每个终端标签 = 一个 tmux 会话，断网 / 关窗口都不丢。
#
#   term.sh shell  <会话名> [目录]           普通命令行
#   term.sh claude <会话名> <账号槽位> [目录] [会话ID]  用指定账号启动 Claude Code（走 ~/bin/cc）；
#                                                给了会话ID 就是续聊（claude --resume）
#   term.sh codex  <会话名> [目录] [会话ID] [接手]   OpenAI Codex CLI（会话ID → codex resume）
#   term.sh agy    <会话名> [目录] [会话ID] [接手]   Antigravity CLI（会话ID → agy --conversation）
#   term.sh codex|agy 第 6 参数 = 账号、第 7/8 参数 = 模型 / 推理强度（空 = 默认）
#   term.sh team   <会话名> <账号槽位> [目录] [Codex模型] [Codex强度] [反重力模型] [反重力强度]
#                                                三家协同：一个会话左中右三格 Claude | Codex | 反重力
#   「接手」= handoff：启动时先读 .agents/handoff.md 接着上一位的进度做（claude 用第 6 参数）
#
# 参数来自网址（ttyd -a），全部按白名单校验；目录必须在 $HOME 内。
# 会话已存在时直接接入（tmux new -A），目录和命令参数被忽略。
# ============================================================================
set -u
export PATH="$HOME/.local/bin:$HOME/bin:/usr/local/bin:/usr/bin:/bin"
export LANG="${LANG:-C.UTF-8}" TERM=xterm-256color

re='^[A-Za-z0-9_-]{1,40}$'
fail() { printf '\r\n[vps-console] %s\r\n' "$1"; sleep 20; exit 1; }

pickdir() {
  local d="${1:-$HOME}" r
  d="${d/#\~/$HOME}"
  r=$(realpath -e -- "$d" 2>/dev/null) || r="$HOME"
  if [[ -d "$r" && ( "$r" == "$HOME" || "$r" == "$HOME"/* ) ]]; then printf '%s' "$r"; else printf '%s' "$HOME"; fi
}

mode="${1:-shell}"
name="${2:-main}"
[[ "$name" =~ $re ]] || fail "会话名不合法：$name"

uuid='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
# 交接时新 agent 的第一句话（固定文字，不从网址带任意内容进来）
HANDOFF_PROMPT='先读 .agents/handoff.md（上一位 agent 留下的交接说明），弄清目标、已完成的、没做完的和注意事项，然后接着往下做；有不清楚的先问我。'
tail_msg() { printf "; echo; echo '[%s 已退出，按回车进入命令行]'; read -r _; exec bash -l" "$1"; }
# 登录成功后：让控制台关掉这个号残留的进程，然后就停在这里，不再顺手进 codex。
# 以前「登录 && codex」留下的交互会话没人关，Codex 还会给每个号挂一对常驻进程，账号一直在进程里（12-04 清出 20 个）。
login_done() {  # $1 codex|agy  $2 槽位
  local runtime="$HOME/vps-console/node22/bin/node" here note=""
  [[ "$1" == codex ]] && note="；要用 Codex 请从控制台重新开一个终端"
  [[ -x "$runtime" ]] || runtime=node
  here=$(dirname "$(realpath "$0")")
  printf " && { '%s' '%s' %s %s; echo; echo '[登录完成，账号已就绪。这个终端可以关掉了%s]'; }; echo; echo '[按回车进入命令行]'; read -r _; exec bash -l" \
    "$runtime" "$here/account-reap.js" "$1" "$2" "$note"
}

# Codex / 反重力的账号（见 ai.js）：空 = 控制台里设的「当前账号」；目录不在就退回 default
acct_slot() {  # $1 codex|agy  $2 槽位(可空)
  local s="$2"
  [[ -z "$s" ]] && s=$(head -c 64 "$HOME/.config/vpsc/$1-account" 2>/dev/null | tr -d '[:space:]')
  [[ "$s" =~ $re && "$s" != default ]] || { printf default; return; }
  if [[ "$1" == codex && -d "$HOME/.codex-$s" ]] || [[ "$1" == agy && -d "$HOME/.agy-homes/$s" ]]; then printf '%s' "$s"; else printf default; fi
}
acct_env() {  # $1 codex|agy  $2 已解析的槽位 → 命令前缀
  [[ "$2" == default ]] && return
  if [[ "$1" == codex ]]; then printf 'env CODEX_HOME=%s ' "$HOME/.codex-$2"; else printf 'env HOME=%s ' "$HOME/.agy-homes/$2"; fi
}

# 各家 agent 的启动命令（拼进 tmux 的 shell 命令里；参数都已过白名单）
# 模型 / 推理强度（按任务选；空 = 默认），白名单校验
mre='^[A-Za-z0-9._:/=,-]{1,80}$'; ere='^[a-z]{2,8}$'
model_ok() { [[ -z "$1" || "$1" =~ $mre ]] || fail "模型名不合法：$1"; [[ -z "$2" || "$2" =~ $ere ]] || fail "推理强度不合法：$2"; }
agent_cmd() {  # $1 种类  $2 槽位（claude 必填；codex/agy 已解析好）  $3 会话ID  $4 接手(1/空)  $5 模型  $6 推理强度
  local kind="$1" slot="$2" sid="$3" ho="$4" m="${5:-}" e="${6:-}" c p='' mo=''
  [[ -n "$ho" ]] && p=" '$HANDOFF_PROMPT'"   # 交接说明里没有单引号
  case "$kind" in
    claude)
      c="$HOME/bin/cc $slot"
      [[ -n "$sid" ]] && c+=" --resume $sid"
      c+="$p$(tail_msg Claude)" ;;
    codex)
      [[ -n "$m" ]] && mo+=" -m $m"; [[ -n "$e" ]] && mo+=" -c model_reasoning_effort=$e"
      if ! command -v codex >/dev/null; then c="echo 'VPS 上还没装 Codex CLI（控制台「Claude 账号」页的协同卡片可以装）'"; c+="$(tail_msg Codex)"; else
        if [[ -n "$sid" ]]; then c="$(acct_env codex "$slot")codex resume$mo $sid$p"; else c="$(acct_env codex "$slot")codex$mo$p"; fi
        c+="$(tail_msg Codex)"; fi ;;
    agy)
      if ! command -v agy >/dev/null; then c="echo 'VPS 上还没装 Antigravity CLI，在命令行运行：curl -fsSL https://antigravity.google/cli/install.sh | bash'"; c+="$(tail_msg 反重力)"; else
        # agy 进交互时带第一句话要用 -i（直接跟在后面不认）
        c="$(acct_env agy "$slot")$(command -v agy)"; [[ -n "$m" ]] && c+=" --model $m"; [[ -n "$e" ]] && c+=" --effort $e"; [[ -n "$sid" ]] && c+=" --conversation $sid"; [[ -n "$ho" ]] && c+=" -i$p"
        c+="$(tail_msg 反重力)"; fi ;;
  esac
  printf '%s' "$c"
}

case "$mode" in
  shell)
    dir=$(pickdir "${3:-}")
    exec tmux new-session -A -s "$name" -c "$dir"
    ;;
  claude)
    slot="${3:-default}"
    [[ "$slot" =~ $re ]] || fail "账号槽位名不合法：$slot"
    dir=$(pickdir "${4:-}")
    sid="${5:-}"
    [[ -z "$sid" || "$sid" =~ $uuid ]] || fail "会话 ID 不合法：$sid"
    ho=''; [[ "${6:-}" == 1 ]] && ho=1
    exec tmux new-session -A -s "$name" -c "$dir" -e "VPSC_SLOT=$slot" -e "VPSC_AGENT=claude" "$(agent_cmd claude "$slot" "$sid" "$ho")"
    ;;
  codex|agy)
    dir=$(pickdir "${3:-}")
    sid="${4:-}"
    # Codex 的会话 ID 是 UUID；Antigravity 的 conversation_id 格式没公开，放宽到字母数字和 -
    [[ -z "$sid" || "$sid" =~ ^[A-Za-z0-9-]{8,64}$ ]] || fail "会话 ID 不合法：$sid"
    ho=''; [[ "${5:-}" == 1 ]] && ho=1
    slot=$(acct_slot "$mode" "${6:-}")
    model_ok "${7:-}" "${8:-}"
    exec tmux new-session -A -s "$name" -c "$dir" -e "VPSC_AGENT=$mode" -e "VPSC_SLOT=$slot" "$(agent_cmd "$mode" "$slot" "$sid" "$ho" "${7:-}" "${8:-}")"
    ;;
  agy-login)
    slot="${3:-default}"
    [[ "$slot" =~ $re ]] || fail "账号槽位名不合法"
    printf -v cmd 'bash %q agy-login-watch %q' "$(realpath "$0")" "$slot"
    exec tmux new-session -A -s "$name" -c "$HOME" -e "VPSC_AGENT=agy" -e "VPSC_SLOT=$slot" "$cmd$(login_done agy "$slot")"
    ;;
  agy-login-watch)
    # 在登录窗格内运行。只有 agy 使用槽位 HOME，回收脚本和最后的 bash 仍用真实主目录。
    dir="$HOME"; [[ "$name" == default ]] || dir="$HOME/.agy-homes/$name"
    [[ -d "$dir" ]] || fail "没有这个反重力账号"
    file="$dir/.gemini/antigravity-cli/antigravity-oauth-token"
    # 重登时可能已有旧文件，只看本次写入。stat 仅读元数据。
    stamp() { stat -Lc '%i:%s:%y:%z' -- "$file" 2>/dev/null; }
    before=$(stamp)
    tty_state=$(stty -g 2>/dev/null)
    env --default-signal=INT HOME="$dir" agy <&0 &
    pid=$!
    (
      # $$ 是等待 agy 的父 shell。用户提前退出后，不能给之后复用了 PID 的别的进程发信号。
      login_alive() { grep -Eq "^PPid:[[:space:]]+$$$" "/proc/$pid/status" 2>/dev/null; }
      while :; do
        sleep 2
        if [[ -f "$file" && "$(stamp)" != "$before" ]] && grep -Eq '"(access_token|refresh_token)"[[:space:]]*:' "$file" 2>/dev/null; then
          sleep 3
          if login_alive && kill -TERM "$pid" 2>/dev/null; then
            sleep 3
            if login_alive; then kill -KILL "$pid" 2>/dev/null; fi
          fi
          exit 0
        fi
        login_alive || exit 1
      done
    ) &
    watcher=$!
    wait "$pid" 2>/dev/null
    # 强制结束的全屏 CLI 来不及恢复回显和回车。
    [[ -z "$tty_state" ]] || stty "$tty_state"
    if wait "$watcher"; then exit 0; fi
    echo '没有登录成功，重新点“登录”再试'
    exit 1
    ;;
  codex-login)
    # 新 Codex 账号：设备码登录（终端里给链接 + 一次性代码，浏览器在哪都行），登录完清掉这个号的残留进程
    slot=$(acct_slot codex "${3:-}")
    pre=$(acct_env codex "$slot")
    exec tmux new-session -A -s "$name" -c "$HOME" -e "VPSC_AGENT=codex" -e "VPSC_SLOT=$slot" \
      "echo '登录 Codex 账号：$slot。用「链接 ▾」复制下面的链接，在浏览器里输入终端给的代码。'; echo '（提示设备码登录没开的话：ChatGPT 网页 → 设置 → 安全 → 打开 Codex 设备码授权）'; ${pre}codex login --device-auth$(login_done codex "$slot")"
    ;;
  codex-login-web)
    # 浏览器登录（Team / 企业账号多半不让用设备码）：codex 在 VPS 的 127.0.0.1:1455 等回调，
    # 本机控制台临时把本机 1455 转过来，本机浏览器登录完跳回 localhost:1455 就到了这里。DISPLAY 清空：别在远程桌面里开浏览器
    slot=$(acct_slot codex "${3:-}")
    pre=$(acct_env codex "$slot")
    exec tmux new-session -A -s "$name" -c "$HOME" -e "VPSC_AGENT=codex" -e "VPSC_SLOT=$slot" -e "DISPLAY=" -e "BROWSER=true"       "echo '浏览器登录 Codex 账号：$slot（适合 Team / 企业账号）。'; echo '控制台会用本机浏览器自动打开登录页；没打开就点「链接 ▾」→「本机打开」。登录完网页跳回 localhost:1455，这里自动继续。'; ${pre}codex login$(login_done codex "$slot")"
    ;;
  x-login)
    # 工作流的其它执行者登录（白名单，不从网址带命令进来）
    login_env=()
    case "${3:-}" in
      cursor)   c="$HOME/.local/bin/cursor-agent login"; who=Cursor ;;
      opencode)
        runtime="$HOME/vps-console/node22/bin/node"
        [[ -x "$runtime" ]] || runtime=node
        config=$("$runtime" -e 'process.stdout.write(require(process.argv[1]).opencodeConfig())' "$(dirname "$(realpath "$0")")/sandbox.js") || fail "读不到 OpenCode 权限配置"
        login_env=(-e "OPENCODE_CONFIG_CONTENT=$config")
        c="$HOME/.opencode/bin/opencode auth login"; who=OpenCode ;;
      grok)     c="$HOME/.grok/bin/grok login"; who=Grok ;;
      *) fail "不认识：${3:-}" ;;
    esac
    exec tmux new-session -A -s "$name" -c "$HOME" -e "VPSC_AGENT=$3" "${login_env[@]}" \
      "echo '登录 $who。要开浏览器的链接用终端栏「链接 ▾」→「VPS 网络打开」。'; $c$(tail_msg "$who 登录")"
    ;;
  team)
    slot="${3:-default}"
    [[ "$slot" =~ $re ]] || fail "账号槽位名不合法：$slot"
    dir=$(pickdir "${4:-}")
    model_ok "${5:-}" "${6:-}"; model_ok "${7:-}" "${8:-}"
    if ! tmux has-session -t "=$name" 2>/dev/null; then
      # 三格各记下 pane id（%N）存进会话环境变量，控制台的输入框按它发给指定的那一格
      p1=$(tmux new-session -d -P -F '#{pane_id}' -s "$name" -c "$dir" -x 240 -y 50 -e "VPSC_SLOT=$slot" -e "VPSC_AGENT=team" "$(agent_cmd claude "$slot" '' '')")
      p2=$(tmux split-window -h -P -F '#{pane_id}' -t "$p1" -c "$dir" "$(agent_cmd codex "$(acct_slot codex '')" '' '' "${5:-}" "${6:-}")")
      p3=$(tmux split-window -h -P -F '#{pane_id}' -t "$p2" -c "$dir" "$(agent_cmd agy "$(acct_slot agy '')" '' '' "${7:-}" "${8:-}")")
      tmux select-layout -t "=$name:" even-horizontal
      # 标题用窗格自己的用户选项：程序自己改终端标题也盖不掉
      tmux set-option -p -t "$p1" @who 'Claude'; tmux set-option -p -t "$p2" @who 'Codex'; tmux set-option -p -t "$p3" @who '反重力'
      tmux set-environment -t "=$name" VPSC_PANE_claude "$p1"
      tmux set-environment -t "=$name" VPSC_PANE_codex "$p2"
      tmux set-environment -t "=$name" VPSC_PANE_agy "$p3"
      tmux set-option -w -t "=$name:" pane-border-status top
      tmux set-option -w -t "=$name:" pane-border-format ' #{@who} '
      tmux set-option -t "=$name" mouse on
      tmux select-pane -t "$p1"
    fi
    exec tmux attach-session -t "=$name"
    ;;
  *)
    fail "未知模式：$mode"
    ;;
esac
