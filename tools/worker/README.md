# 标准 Linux 执行节点

一台单独的 Linux 机器专门跑 AI 执行者。每单一次性 bubblewrap 沙箱（`local/linux-box.js`）：
当单副本挂 `/work`、当单临时家目录挂 `/home/worker`，执行者只经本单 CONNECT 代理连公网，验收断网；
外面再套 worker 账户 + nftables（不连内网 / 169.254 / 发信）+ systemd 限额。
沙箱检测通过的节点向控制面报 `sandboxed: 'bwrap'`，直接接单（不用窗口逐单允许开跑），外部来源的单也只派给这种节点。

## 上机顺序

1. **装机**（root，一次）：`CONTROL=dev@<控制面> CONTROL_HOSTKEY='<known_hosts 那行>' bash install.sh`
   装 Node、bwrap 放行、防火墙、隧道服务 `flow-tunnel`、节点服务 `flow-node`（只装不启）。
2. **放代码**（root，每次更新）：代码只读放在 `/opt/vps-console`，worker 改不了。在 Windows 仓库里：

   ```
   git archive --format=tar HEAD local remote package.json | ssh root@<执行机> "rm -rf /opt/vps-console.new && mkdir /opt/vps-console.new && tar -x -C /opt/vps-console.new && rm -rf /opt/vps-console.old && { [ ! -e /opt/vps-console ] || mv /opt/vps-console /opt/vps-console.old; } && mv /opt/vps-console.new /opt/vps-console"
   ```

   然后 `systemctl restart flow-node`（已启用时）。
   跑单保护与节点补齐（模型列表、开工须知、副本依赖、重做提示、推荐验收、报错摘要与免费模型体检）要求同一版的 `remote/flow-private-output.js`、`remote/flow-recovery.js`、`remote/node-protection.js`、`remote/flow-model.js`、`remote/flow-context.js`、`remote/flow-verify.js`、`remote/redlines.js`、`remote/sandbox.js`、`remote/free-health.js`、节点协议及 `local/`。上面的整目录归档包含这些文件。Windows 个人版同步整套 `local/` 和 `remote/`，发行版和回环随完整程序包更新。在节点空闲时重启节点进程。Windows 低权限隔离更新后在节点设置重新检测，让系统编译并检查新版 `local/win-box/vpsc-box.cs`。保留原有节点状态目录，未确认的停单补丁、用量检查点和本机免费模型体检 / 冷却表在里面。
   第 3 批还需要 `local/node-accounts.js`、`local/node-session.js`、`remote/claude-quota.js` 以及同版的节点协议、节点代理和跑单代码。Linux 执行机按上面的整目录归档更新，Windows 本机节点同步完整的 `local/` 和 `remote/`，回环随程序包一起更新。保留节点状态目录中的 `board-sessions/`，供同一看板单下次续会话。
   VPS 控制面默认按节点上报的已登录账号挑号，控制面的 `flow/config.json` 可用 `"nodeAccounts": false` 关闭。项目上登记的验收命令也供巡检和派单前定时检查使用。回环在设置页开启夜间巡检后，电脑需在北京时间 2–7 点在线。VPS 的 issue 取活仓库可把目录填成 `node:节点名/项目编号`，目标须在线并具备 bwrap 隔离和项目验收命令。
   执行机上的项目仓库没有远端，更新时在 Windows 仓库用 `git bundle` 打包，拷到执行机后以 `worker` 身份在项目仓库里运行 `git pull --ff-only <bundle 文件路径> <分支>`。
3. **登记**：Windows 控制台 → 节点设置 →「远程执行节点（Linux）」填名字点「登记远程节点」，
   生成本机状态目录下的 `node-join/<名字>.json`（含节点令牌，只交付一次）。拷到执行机后：

   ```
   runuser -u worker -- /opt/node22/bin/node /opt/vps-console/local/node-cli.js join /tmp/<名字>.json
   rm /tmp/<名字>.json        # Windows 那份也删掉
   ```

   导入后配置是：开启、隔离 = bwrap、并发 1。
4. **执行者和项目**（以 worker 运行 `node-cli.js`）：
   - 执行者建议 root 用 `/opt/node22/bin/npm i -g …` 装进 `/opt/node22`（沙箱整份只读挂这里，worker 改不了）；
     装在别处时只读挂它所在那一层目录，家目录、状态目录、登录目录会被拒。
   - `executor codex /opt/node22/bin/codex`（OpenCode、Claude 同理：`executor opencode …`、`executor claude …`）
   - `project add demo /home/worker/projects/demo --verify "npm test" --executors codex`
   - 项目仓库要设提交人，不然批准时合不进去：在仓库里以 worker 跑 `git config user.name flow-worker`、`git config user.email flow-worker@localhost`。
     漏设了就补上，再到任务详情里重新批准，不用重跑。
   - 派单要带 `verify`（必须是上面登记过的命令），不带就不跑验收。
   - Codex 登录：Team 工作区默认不许设备码，用 `ssh -L 127.0.0.1:1455:127.0.0.1:1455 root@<执行机>` 里以 worker 跑 `codex login`，在本机浏览器打开它给的链接。
   - 登录：以 worker 在执行机上登录各家（Codex `~/.codex`、Claude 在 `~/.vpsc-node/claude-node`、反重力令牌文件、OpenCode `auth.json`），每单只复制当单要用的那份进沙箱，收尾写回刷新过的令牌。
5. **体检**：`node-cli.js check`（沙箱空跑 + 各执行者能否启动 / 是否登录），`node-cli.js show` 看配置、在线、最近日志。
6. **启动**：`systemctl enable --now flow-node`。沙箱检测没过时节点不报执行者、来单一律拒，日志里写原因。

移除节点在 Windows 控制台工作流页的节点列表里点「移除」，再删执行机的 `~/.vpsc-node/node.token`。

## 第 4 批运行与更新

首次从第 1–3 批升级仍用上面的整目录归档，在空闲时重启。以后在登记这台节点的窗口打开「工作流 → 节点 → 更新执行机」，填装机时已经核实主机密钥、已有 root 管理权限的 SSH 别名。窗口、控制面须为同一版。执行机使用装机脚本的标准目录、worker 账户和 flow-node 服务。此操作不会安装软件、修改服务配置或给 worker 开放程序目录的写权限。

窗口等执行机确认空闲才发包。远端先验 SHA-256，再由独立的临时系统服务切换代码。新版进程须在两分钟内带预期代码摘要重新报到，否则服务自动还原旧目录并启动旧版。SSH 断开后，已启动的切换服务继续执行。窗口的更新预留最多六分钟；更新失败可查看系统服务日志和节点版本再重试。上一版在 root 专用的 `/opt/vpsc-update-*/previous`，节点状态、项目、登录目录在代码目录之外。

节点新增的文件有 `local/node-logon.js`、`remote/node-code.js`、`remote/node-code-reference.json` 及 `remote/platform/` 内的 `worker-update.js`、`worker-ssh.js`、`job-power.ps1`、`node-activity.ps1`、`node-logon.ps1`。整目录归档和 Windows 完整程序包应一起带上；窗口更新执行机用 `remote/node-code.js` 的运行文件清单，执行机现场计算本机部分的摘要。修改清单中的 local 文件后，在源码根用 `node remote/node-code.js` 生成新摘要，保存为 `remote/node-code-reference.json`（UTF-8 无 BOM）。独立部署的控制面用它比较本机部分。摘要会统一 LF 与 CRLF。

- 运行 bwrap 的执行机须有 util-linux 的 prlimit。worker 私有的 `~/.vpsc-node/node.json` 可设 `resourceLimits`，含 `memoryMiB`（默认 0＝不限地址空间；V8 的 WebAssembly 每块先占约 10 GB 虚拟地址，设小了会误伤正常单，限真实内存请用服务的 MemoryMax）、`cpuSeconds`（86400）、`processes`（2048）。地址空间、CPU 时间是各进程继承的限制；进程数按 worker 的真实用户 ID 计数。服务自身的整体限制仍然生效。
- 副本盘默认低于 2 GiB 暂停领新单。配置 `diskGiB` 调水位，`diskGuard` 显式覆盖。每小时空闲时清扫遗留副本（包括当单家目录里的执行者缓存）、超过 30 天的已提交记录和超过 30 天的节点运行日志。运行日志最多保留最近 50 条。已完成但待控制面确认的补丁须保留。
- 以 worker 运行 `node local/node-cli.js tags build linux` 设置本机标签，无参数清空。多台机器须登记相同项目编号和合适的执行者。窗口选择项目后可选标签分摊，节点详情显示最终承接机器。模板和定时任务保存标签，每次派单重新分摊；有前置检查的任务在同一台机器检查和开跑。
- 节点离线默认十分钟触发一次现有 Flow 手机提醒，恢复再提醒一次。手机须已配置推送并订阅 Flow。控制面工作流配置 `nodeOfflineMinutes` 可调，设为 0 关闭。`badExecutorVersions` 可按执行者列出需要提示的版本，例如 `{"codex":["0.0.1"]}`。
- 执行者登录过期后在登记窗口的节点卡点「Codex 设备码登录」，按窗口的官方地址和一次性用户码操作。浏览器只在内存中保留本次解密材料，执行机加密后才交回用户码。Team 工作区不允许设备码或使用其他执行者时，点「执行者网页登录」，选执行者、账号槽位和已有的 SSH 别名。窗口打开执行机上 worker 身份的官方 CLI 终端，在本机浏览器打开终端给出的链接；Codex 使用本机的 1455 回调端口。端口须空闲。凭据由执行机上的官方登录程序保存，关闭登录终端即可结束连接。
- Windows 个人版及回环随完整程序包更新，在节点设置检查环境、代理和电源选项。Windows 真机复核见 `docs/acceptance/node-parity-4-delivery.md`。
