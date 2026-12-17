#!/usr/bin/env bash
# 标准 Linux 执行节点：一条命令装机（Ubuntu 24.04，root 运行，可重复跑）。
#   CONTROL=<控制面 SSH 用户>@<控制面 IP> CONTROL_HOSTKEY='ssh-ed25519 AAAA…' bash install.sh
# 不设 CONTROL 就不装隧道（控制面和执行节点在同一台时用）。
# 只装环境，不启动节点：节点程序登记、bwrap 跑单的代码接好后另行 enable。
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo '要用 root 跑'; exit 1; }
. /etc/os-release
[ "$ID" = ubuntu ] || { echo "只支持 Ubuntu，当前 $ID"; exit 1; }

NODE_VERSION=${NODE_VERSION:-v22.23.5}
WORKER=worker          # 节点程序和各家 AI 都以它运行，没有 sudo
TUNNEL=flowtunnel      # 只持隧道钥匙，worker 读不到
SWAP_GB=${SWAP_GB:-2}
log() { printf '\n== %s\n' "$*"; }

log '1/8 系统包'
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq bubblewrap git nftables curl ca-certificates xz-utils

log '2/8 Node（官方包，核对 SHA256）'
if [ "$(/opt/node22/bin/node -v 2>/dev/null || true)" != "$NODE_VERSION" ]; then
  tmp=$(mktemp -d); file="node-$NODE_VERSION-linux-x64.tar.xz"
  curl -fsSLo "$tmp/$file" "https://nodejs.org/dist/$NODE_VERSION/$file"
  curl -fsSLo "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c -)
  rm -rf /opt/node22 && mkdir -p /opt/node22
  tar -xJf "$tmp/$file" -C /opt/node22 --strip-components=1
  rm -rf "$tmp"
fi
/opt/node22/bin/node -v

log '3/8 账户'
id "$WORKER" >/dev/null 2>&1 || useradd -m -s /bin/bash "$WORKER"
id "$TUNNEL" >/dev/null 2>&1 || useradd -m -s /usr/sbin/nologin "$TUNNEL"
passwd -l "$WORKER" >/dev/null; passwd -l "$TUNNEL" >/dev/null
chmod 700 "/home/$WORKER" "/home/$TUNNEL"
for g in sudo adm docker lxd; do gpasswd -d "$WORKER" "$g" >/dev/null 2>&1 || true; done

log '4/8 bwrap 的 AppArmor 放行（Ubuntu 24.04 默认不许普通账户建用户命名空间）'
if [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = 1 ]; then
  cat > /etc/apparmor.d/flow-bwrap <<'EOF'
abi <abi/4.0>,
include <tunables/global>
profile flow-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/flow-bwrap>
}
EOF
  apparmor_parser -r /etc/apparmor.d/flow-bwrap
fi
runuser -u "$WORKER" -- bwrap --ro-bind / / --dev /dev --proc /proc --unshare-all --die-with-parent \
  /bin/sh -c 'test "$(id -un)" = worker && ! getent hosts example.com >/dev/null' \
  && echo 'bwrap：worker 能起沙箱，沙箱里断网' || { echo 'bwrap 实测失败'; exit 1; }

log '5/8 swap、关 IPv6'
if ! swapon --show=NAME --noheadings | grep -qx /swapfile; then
  [ -f /swapfile ] || { fallocate -l "${SWAP_GB}G" /swapfile; chmod 600 /swapfile; mkswap /swapfile >/dev/null; }
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
cat > /etc/sysctl.d/90-flow-worker.conf <<'EOF'
net.ipv6.conf.all.disable_ipv6 = 1
net.ipv6.conf.default.disable_ipv6 = 1
vm.swappiness = 10
EOF
sysctl -q --system

log '6/8 防火墙（入站只放 SSH；worker 不许连内网和云元数据、不许发邮件）'
cat > /etc/nftables.conf <<EOF
#!/usr/sbin/nft -f
flush ruleset
table inet flowworker {
  chain input {
    type filter hook input priority 0; policy drop;
    iif lo accept
    ct state established,related accept
    ct state invalid drop
    ip protocol icmp accept
    tcp dport 22 accept
  }
  chain output {
    type filter hook output priority 0; policy accept;
    oif lo accept
    meta skuid "$WORKER" ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16 } reject
    meta skuid "$WORKER" tcp dport { 25, 465, 587 } reject
  }
}
EOF
nft -c -f /etc/nftables.conf
# 安全绳：3 分钟后自动清空规则，除非另一条 SSH 连接确认能进后执行 systemctl stop flow-fw-undo.timer
systemctl stop flow-fw-undo.timer flow-fw-undo.service >/dev/null 2>&1 || true
systemctl reset-failed flow-fw-undo.timer flow-fw-undo.service >/dev/null 2>&1 || true
systemd-run --quiet --unit flow-fw-undo --on-active=180 /usr/sbin/nft flush ruleset
nft -f /etc/nftables.conf
systemctl enable --quiet nftables
echo '防火墙已加载；3 分钟内用新连接确认 SSH 能进，再 systemctl stop flow-fw-undo.timer'

log '7/8 到控制面的隧道（只转发节点接口）'
if [ -n "${CONTROL:-}" ]; then
  : "${CONTROL_HOSTKEY:?要给控制面主机公钥，防中间人}"
  key="/home/$TUNNEL/.ssh/id_ed25519"
  install -d -m 700 -o "$TUNNEL" -g "$TUNNEL" "/home/$TUNNEL/.ssh"
  [ -f "$key" ] || runuser -u "$TUNNEL" -- ssh-keygen -q -t ed25519 -N '' -C "$(hostname)-tunnel" -f "$key"
  echo "${CONTROL#*@} $CONTROL_HOSTKEY" > "/home/$TUNNEL/.ssh/known_hosts"
  chown "$TUNNEL:$TUNNEL" "/home/$TUNNEL/.ssh/known_hosts"
  cat > /etc/systemd/system/flow-tunnel.service <<EOF
[Unit]
Description=执行节点到控制面的隧道
After=network-online.target
Wants=network-online.target
[Service]
User=$TUNNEL
ExecStart=/usr/bin/ssh -N -T -i $key -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:17690:127.0.0.1:7690 $CONTROL
Restart=always
RestartSec=10
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=yes
[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  echo '把下面这一行加到控制面的 ~/.ssh/authorized_keys，再 systemctl enable --now flow-tunnel：'
  echo "restrict,port-forwarding,permitopen=\"127.0.0.1:7690\",command=\"/bin/false\" $(cat "$key.pub")"
else
  echo '没设 CONTROL，跳过'
fi

log '8/8 节点服务（只装不启）'
cat > /etc/systemd/system/flow-node.service <<EOF
[Unit]
Description=执行节点
After=network-online.target flow-tunnel.service
[Service]
User=$WORKER
WorkingDirectory=/home/$WORKER
Environment=PATH=/opt/node22/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/opt/node22/bin/node /opt/vps-console/local/node-agent.js /home/$WORKER/.vpsc-node 17690
Restart=always
RestartSec=10
MemoryMax=6G
MemorySwapMax=1G
CPUQuota=350%
TasksMax=2048
ProtectSystem=full
PrivateTmp=yes
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
echo '装机完成。flow-node 等代码接好后再 enable。'
