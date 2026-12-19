'use strict';
// 概览升级 + 本机桥接 / 环境监测 / 网络急救 / 组件更新 / 远程维护（依赖 app.js 里的全局函数）

const ago = (ts) => {
  if (!ts) return '从未';
  const s = (Date.now() - ts) / 1000;
  return s < 60 ? '刚刚' : s < 3600 ? `${Math.round(s / 60)} 分钟前` : s < 86400 ? `${Math.round(s / 3600)} 小时前` : fmtTime(ts);
};
const chip = (cls, text, title = '') => `<span class="chip ${cls}" title="${esc(title)}"><i></i>${text}</span>`;
const dotc = (ok) => `<i class="d ${ok == null ? '' : ok ? 'ok' : 'bad'}"></i>`;
const sshCmd = (real) => {
  const st = S.connection || {};
  const port = st.port && Number(st.port) !== 22 ? `-p ${st.port} ` : '';
  if (st.sshConfig) {
    // 发行版的独立终端也要认同一把主机公钥；单引号保护 PowerShell 路径里的空格和特殊字符。
    const quote = (v) => "'" + v.replace(/'/g, "''") + "'";
    return `ssh -F ${quote(st.sshConfig)} -i ${quote(st.sshIdentity)} ${port}${st.user}@${real ? st.host : pvIp(st.host)}`;
  }
  return `ssh ${port}${st.user}@${real ? st.host : pvIp(st.host)}`;
};

// ---------------------------------------------------------------- 概览
S.ov = null; S.wbst = null; S.cs = null; S.br = null; S.hk = null;
function ovConn() {
  const st = S.st; if (!st) return;
  const t = st.tunnel;
  $('#ov-ip').textContent = pvIp(S.connection.host) || '—';
  $('#ov-peek').hidden = !store.get('privacy', true);
  $('#ov-peek').textContent = pvOn() ? '显示' : '隐藏';
  const b = $('#ov-conn-badge');
  b.textContent = t.state === 'up' ? '已连通' : STATE_TEXT[t.state] || t.state;
  b.className = 'badge ' + (t.state === 'up' ? 'ok' : t.state === 'connecting' ? 'warn' : 'off');
  $('#pv-btn').textContent = store.get('privacy', true) ? '隐私遮挡：开' : '隐私遮挡：关';
  $('#hero-dot').className = 'dot ' + (t.state === 'up' ? 'live' : t.state === 'connecting' ? 'wait' : 'dead');
  $('#hero-sub').textContent = ` · ${S.connection.user || ''}@${pvIp(S.connection.host)}`;
  for (const id of ['#ov-sshcmd', '#rs-sshcmd']) { const el = $(id); if (el) el.textContent = sshCmd(false); }
  if (S.connection.sshConfig) for (const b of $$('[data-act="copy-ssh"]')) b.textContent = '复制 PowerShell 命令';
  const rt = $('#rs-tun');
  if (rt) rt.textContent = t.state === 'up' ? `已连接 · ${t.rtt ?? '—'} ms · 重连过 ${t.restarts} 次` : `${STATE_TEXT[t.state] || t.state}${t.err ? '：' + t.err : ''}`;
  renderChips(); renderChain();
}
function renderChips() {
  const st = S.st; if (!st) return;
  const t = st.tunnel; const out = [];
  out.push(chip(t.state === 'up' ? 'ok' : t.state === 'connecting' ? 'warn' : 'bad', t.state === 'up' ? `隧道已连接 · ${t.rtt ?? '—'} ms` : `隧道${STATE_TEXT[t.state] || t.state}`, t.err));
  if (S.wbst) out.push(chip(S.wbst.running ? 'ok' : '', S.wbst.running ? '工作台运行中' : '工作台按需启动'));
  if (S.br) { const n = S.br.list.filter((x) => x.on).length; out.push(chip(n ? (S.br.tunnel.state === 'up' ? 'ok' : 'warn') : '', n ? `本机桥接 ${n} 条开着` : '本机桥接全关')); }
  if (S.cs) out.push(chip(S.cs.err ? 'warn' : S.cs.lastOk ? 'ok' : '', S.cs.err ? '对话归档出错' : `对话已归档 · ${ago(S.cs.lastOk)}`, S.cs.err || S.cs.dir));
  out.push(chip(store.get('privacy', true) ? 'ok' : '', store.get('privacy', true) ? '隐私遮挡已开' : '隐私遮挡已关'));
  $('#hero-chips').innerHTML = out.join('');
}
function renderChain() {
  const st = S.st; if (!st || !$('#ov-chain')) return;
  const up = st.tunnel.state === 'up';
  const desk = S.desktop && S.desktop.xvfb && S.desktop.vnc;
  const svc = [
    ['管理接口', ':7690', up], ['网页终端', ':7681', up],
    ['远程桌面', ':6080', up ? Boolean(desk) : null, desk ? '' : '没开'], ['工作台', ':3002→3001', up && S.wbst ? S.wbst.running : null, S.wbst && !S.wbst.running ? '按需' : ''],
  ];
  const brOn = S.br ? S.br.list.filter((x) => x.on) : [];
  const node = (title, body, ok) => `<div class="cn ${ok == null ? '' : ok ? 'ok' : 'bad'}"><div class="ct">${dotc(ok)}${title}</div>${body}</div>`;
  $('#ov-chain').innerHTML =
    node('本机窗口', `<div class="cs mono">127.0.0.1:${location.port}</div><div class="cs">Edge 应用窗口</div>`, true) +
    `<div class="ca"><span>SSH</span><b>${up ? (st.tunnel.rtt ?? '—') + ' ms' : '断开'}</b></div>` +
    node('VPS', svc.map(([n, p, ok, tip]) => `<div class="cs">${dotc(ok)}${n} <span class="mono">${p}</span>${tip ? ` <span class="muted">${tip}</span>` : ''}</div>`).join('') +
      brOn.map((b) => `<div class="cs">${dotc(b.remoteUp)}桥接 ${esc(b.name)} <span class="mono">:${b.remote}←:${b.local}</span></div>`).join(''), up) +
    `<div class="ca"><span>PTY</span><b>&nbsp;</b></div>` +
    node('Claude Code', `<div class="cs mono">${S.ov && S.ov.claude ? 'v' + esc(S.ov.claude) : '—'}</div><div class="cs mono">${S.ov ? esc((S.ov.root || '').replace(/^\/home\/[^/]+/, '~')) : ''}</div>`, S.ov ? Boolean(S.ov.claude) : null);
  const hk = S.hk;
  $('#ov-notes').innerHTML = `
    <li><b>回环转发</b><span>控制台通过 SSH 转发这些服务。远程桌面视频还会用 UDP，实际监听范围请看「环境监测」。</span></li>
    <li><b>主机指纹严格校验</b><span>${hk ? `<code>${esc(hk.type)} ${esc(hk.fp.slice(0, 22))}…</code> 已记在本机 known_hosts，` : ''}服务器指纹一变就拒绝连接，防中间人。</span></li>
    <li><b>对话双份保存</b><span>VPS 项目里的 <code>.chats/</code> + 本机 ${S.cs ? `<code>${esc(S.cs.dir)}</code>` : '归档文件夹'}。</span></li>`;
}
async function loadOverview() {
  if (!S.ready) return;
  const [ov, wbst, cs, br, hk] = await Promise.all([
    vps('/overview').catch(() => null), vps('/workbench').catch(() => null),
    api('/api/chats').catch(() => null), api('/api/bridges').catch(() => null),
    S.hk ? Promise.resolve({ key: S.hk }) : api('/api/hostkey').catch(() => null),
  ]);
  if (ov) S.ov = ov; if (wbst) S.wbst = wbst; if (cs) S.cs = cs; if (br) S.br = br; if (hk) S.hk = hk.key;
  renderOv();
}
function renderOv() {
  const ov = S.ov; const w = S.wbst;
  if (ov) {
    $('#ov-claude-ver').textContent = ov.claude ? 'v' + ov.claude : '未安装';
    const def = S.accounts.find((a) => a.slot === 'default');
    $('#ov-claude-sub').textContent = def ? `default · ${def.subscription || (def.loggedIn ? '已登录' : '未登录')}${def.email ? ' · ' + pvMail(def.email) : ''}` : '';
    const t = ov.tuning;
    $('#ov-tune').innerHTML = `<dt>拥塞控制</dt><dd>${esc(t.cc || '—')}${t.cc === 'bbr' ? ' ✓' : ''}</dd><dt>内存保活</dt><dd>${t.earlyoom ? 'earlyoom 运行中 ✓' : '<span class="warnc">earlyoom 没开</span>'} · swappiness ${t.swappiness ?? '—'}</dd>`;
    const sb = $('#ov-sys-badge'); sb.textContent = t.earlyoom ? '保活正常' : '注意'; sb.className = 'badge ' + (t.earlyoom ? 'ok' : 'warn');
    const root = (ov.root || '').replace(/^\/home\/[^/]+/, '~');
    $('#ov-root').textContent = root;
    $('#ov-proj-count').textContent = `${ov.projects.length} 个项目`;
    $('#ov-projects').innerHTML = (ov.projects.length ? ov.projects.map((p) => `<div class="pr"><span class="nm">${esc(p.name)}</span><span class="muted small">${p.chats} 份对话</span><span class="grow"></span>
      <button class="link" data-act="ov-term" data-dir="${esc(ov.root + '/' + p.name)}">终端</button><button class="link" data-act="ov-claude" data-dir="${esc(ov.root + '/' + p.name)}">Claude</button></div>`).join('')
      : '<p class="small">主目录里还没有子文件夹。在「文件」页新建一个，就会成为一个项目。</p>') +
      (ov.rootChats ? `<div class="pr muted small">主目录本身还有 ${ov.rootChats} 份对话</div>` : '');
  }
  if (w) {
    const b = $('#ov-wb-badge'); b.textContent = w.running ? '运行中' : w.installed ? '按需启动' : '没装'; b.className = 'badge ' + (w.running ? 'ok' : w.installed ? '' : 'off');
    $('#ov-wb-map').textContent = `:${S.st.local.workbench} → :${w.proxyPort || w.port}`;
    $('#ov-wb-kv').innerHTML = `<dt>内存</dt><dd>${w.running ? (w.mem ?? '?') + ' MB' : '—（没开时不占）'}</dd><dt>主目录</dt><dd class="mono">${esc((w.root || '').replace(/^\/home\/[^/]+/, '~'))}</dd><dt>对话导出</dt><dd>${w.chats} 份（每分钟）</dd>`;
    $('#ov-wb-stop').hidden = !w.running;
  }
  if (S.cs) {
    const c = S.cs;
    $('#ov-cs-dir').textContent = c.dir;
    const bd = $('#ov-cs-badge'); bd.textContent = !c.on ? '已暂停' : c.err ? '出错' : c.busy ? '同步中' : '每 5 分钟'; bd.className = 'badge ' + (c.err ? 'warn' : c.on ? 'ok' : '');
    $('#ov-cs-info').innerHTML = c.err ? `<span class="warnc">${esc(c.err)}</span>` : `上次同步 ${ago(c.lastOk)}${c.total ? ` · VPS 上共 ${c.total} 份` : ''}${c.added ? ` · 这次新增 ${c.added} 份` : ''}`;
  }
  if (S.br) {
    const on = S.br.list.filter((x) => x.on);
    const bb = $('#ov-br-badge'); bb.textContent = S.br.list.length ? `${on.length}/${S.br.list.length} 开着` : '没配置'; bb.className = 'badge ' + (on.length ? 'ok' : '');
    $('#ov-br-list').innerHTML = S.br.list.length ? S.br.list.map((b) => `<span class="tag ${b.on ? 'on' : ''}">${dotc(b.on ? b.localUp && b.remoteUp !== false : null)}${esc(b.name)}</span>`).join(' ')
      : '把本机的 MCP 服务（Blender、Godot 等）交给 VPS 上的 Claude 用，默认全关。';
  }
  renderChips(); renderChain();
}

// ---------------------------------------------------------------- 环境监测
function afterSys() {
  const s = S.sys; if (!s) return;
  const el = $('#env-res'); if (!el) return;
  const memUsed = s.mem.total - s.mem.avail; const swapUsed = s.swap.total - s.swap.free; const diskUsed = s.disk.total - s.disk.free;
  el.innerHTML = meter(`CPU（${s.cpus} 核）`, s.cpu ?? 0, s.cpu == null ? '…' : `${s.cpu.toFixed(0)}% · 负载 ${s.load.map((x) => x.toFixed(2)).join(' ')}`) +
    meter('内存', memUsed / s.mem.total * 100, `${fmtBytes(memUsed)} / ${fmtBytes(s.mem.total)}（可用 ${fmtBytes(s.mem.avail)}）`) +
    meter('交换区', s.swap.total ? swapUsed / s.swap.total * 100 : 0, `${fmtBytes(swapUsed)} / ${fmtBytes(s.swap.total)}`) +
    meter('磁盘 /', diskUsed / s.disk.total * 100, `剩 ${fmtBytes(s.disk.free)} / ${fmtBytes(s.disk.total)}`) +
    `<dl class="kv"><dt>网络</dt><dd>${s.net.rate ? `↓ ${fmtBytes(s.net.rate.rx)}/s · ↑ ${fmtBytes(s.net.rate.tx)}/s` : '…'}</dd><dt>已运行</dt><dd>${fmtDur(s.uptime)}</dd></dl>`;
}
async function loadEnv() {
  if (!S.ready) return;
  let e;
  try { e = await vps('/env'); } catch (err) { $('#env-procs').innerHTML = `<p class="muted">读取失败：${esc(err.message)}</p>`; return; }
  if (!S.ov) S.ov = await vps('/overview').catch(() => null);
  const t = e.tuning;
  $('#env-tune').innerHTML = `
    <dt>系统</dt><dd>${esc(S.ov ? `${S.ov.os} · 内核 ${S.ov.kernel}` : '—')}</dd>
    <dt>TCP 拥塞控制</dt><dd>${esc(t.cc || '—')} ${t.cc === 'bbr' ? '<span class="okc">✓ 高延迟线路更稳</span>' : '<span class="warnc">建议开 bbr</span>'}</dd>
    <dt>swappiness</dt><dd>${t.swappiness ?? '—'} ${e.swappinessOk ? '<span class="okc">✓ 优先用内存</span>' : '<span class="warnc">偏高，容易卡</span>'}</dd>
    <dt>earlyoom</dt><dd>${t.earlyoom ? '<span class="okc">✓ 运行中</span>：内存快满时先结束最占内存的进程，避免整机卡死' : '<span class="warnc">没开</span>：内存耗尽时整机可能卡死'}</dd>`;
  $('#env-procs').innerHTML = `<table class="tbl"><tr><th>PID</th><th>进程</th><th class="r">内存</th><th class="r">CPU</th><th>运行</th><th>命令</th></tr>${e.procs.map((p) => `<tr><td class="mono">${p.pid}</td><td>${esc(p.comm)}</td><td class="r">${fmtBytes(p.rss)}</td><td class="r">${p.cpu}%</td><td>${fmtDur(p.age)}</td><td class="mono cut" title="${esc(p.args)}">${esc(p.args)}</td></tr>`).join('')}</table>`;
  const isLo = (a) => /^(127\.|\[::1\]|\[::ffff:127)/.test(a);
  $('#env-listen').innerHTML = (e.listenProblem ? `<p class="warnc">${esc(e.listenProblem)}</p>` : '') +
    `<table class="tbl"><tr><th>协议</th><th>地址</th><th>进程</th><th>监听范围</th></tr>${e.listen.map((l) => {
    const loopback = l.loopback ?? isLo(l.addr);
    return `<tr><td>${esc(l.protocol || 'TCP')} ${esc(l.family || '')}</td><td class="mono">${esc(l.addr)}</td><td>${esc(l.proc || '—')}</td><td>${loopback ? '<span class="badge ok">仅本机</span>' : '<span class="badge warn">非回环</span>'}</td></tr>`;
  }).join('')}</table>`;
  const f = e.fail2ban;
  $('#env-sec').innerHTML = `<dl class="kv"><dt>fail2ban</dt><dd>${f ? `正在封禁 ${f.banned} 个 IP · 累计封过 ${f.total} 次 · 当前可疑 ${f.failed}` : '读不到（需要 sudo）'}</dd>
    <dt>出问题的服务</dt><dd>${e.failed.length ? e.failed.map((u) => `<code>${esc(u.unit)}</code>${u.scope === 'user' ? '（用户）' : ''}`).join(' ') + '<br><span class="small">远程桌面相关的 portal / notifyd 偶尔失败不影响使用</span>' : '无 ✓'}</dd></dl>
    <div class="lab" style="margin-top:12px">最近的 SSH 登录（带终端的）</div>
    ${e.logins.length ? `<table class="tbl">${e.logins.map((l) => `<tr><td>${esc(l.user)}</td><td class="mono">${esc(pvIp(l.from))}</td><td>${esc(l.when)}</td><td>${l.still ? '<span class="badge ok">在线</span>' : ''}</td></tr>`).join('')}</table>` : '<p class="small">没有记录（本程序的隧道不开终端，不会出现在这里）</p>'}`;
}

// ---------------------------------------------------------------- 网络急救
const rsLog = [];
function rsAdd(ok, label, msg) {
  rsLog.unshift({ at: Date.now(), ok, label, msg });
  $('#rs-log').innerHTML = rsLog.slice(0, 30).map((r) => `<div class="rl"><span class="muted mono">${new Date(r.at).toLocaleTimeString('zh-CN', { hour12: false })}</span>${dotc(r.ok)}<b>${esc(r.label)}</b><span>${esc(r.msg)}</span></div>`).join('');
}
async function rescue(action, label, btn) {
  if (btn) btn.disabled = true;
  rsAdd(null, label, '进行中…');
  try { const r = await api('/api/rescue', { method: 'POST', body: { action } }); rsLog.shift(); rsAdd(r.ok, label, r.msg); if (!$('#page-rescue').classList.contains('on')) toast(r.msg, r.ok ? 'ok' : 'err'); } catch (e) { rsLog.shift(); rsAdd(false, label, e.message); toast(e.message, 'err'); }
  if (btn) btn.disabled = false;
}

// ---------------------------------------------------------------- 本机桥接
const REG_LABEL = { none: '只转发端口', http: 'HTTP MCP', sse: 'SSE MCP', stdio: 'VPS 上运行命令' };
async function loadBridges() {
  try { S.br = await api('/api/bridges'); } catch (e) { $('#br-list').innerHTML = `<p class="muted">${esc(e.message)}</p>`; return; }
  const t = S.br.tunnel;
  $('#br-tun').innerHTML = { off: '反向隧道：没开（没有开着的桥接）', connecting: '反向隧道：连接中…', up: '<span class="okc">反向隧道：已连接</span>', down: `<span class="warnc">反向隧道断开：${esc(t.err)}，自动重试中</span>` }[t.state] || t.state;
  $('#br-list').innerHTML = S.br.list.length ? `<table class="tbl br">${S.br.list.map((b) => `<tr>
      <td><label class="sw"><input type="checkbox" data-act="br-toggle" data-id="${esc(b.id)}" ${b.on ? 'checked' : ''}><i></i></label></td>
      <td><b>${esc(b.name)}</b>${b.note ? `<div class="small">${esc(b.note)}</div>` : ''}</td>
      <td>${dotc(b.localUp)}本机 <span class="mono">127.0.0.1:${b.local}</span><div class="small">${b.localUp ? '服务在监听' : '本机这个端口没有服务（先在本机启动它）'}</div></td>
      <td>→ ${dotc(b.on ? b.remoteUp : null)}VPS <span class="mono">127.0.0.1:${b.remote}</span><div class="small">${!b.on ? '关着' : b.remoteUp ? '已转发' : b.remoteUp === false ? '还没转发上' : '—'}</div></td>
      <td>${esc(REG_LABEL[b.reg.type])}<div class="small mono">${b.reg.type === 'http' || b.reg.type === 'sse' ? esc(`http://127.0.0.1:${b.remote}${b.reg.path}`) : b.reg.type === 'stdio' ? esc(b.reg.command) : ''}</div></td>
      <td class="r"><button class="link" data-act="br-edit" data-id="${esc(b.id)}">编辑</button> <button class="link danger" data-act="br-del" data-id="${esc(b.id)}">删除</button></td></tr>`).join('')}</table>`
    : '<p class="muted">还没有桥接。点「添加桥接」，填本机服务的端口。</p>';
  try {
    const m = await vps('/mcp');
    $('#br-mcp').innerHTML = m.list.length ? `<table class="tbl">${m.list.map((x) => `<tr><td><b>${esc(x.name)}</b></td><td>${esc(x.type)}</td><td class="mono cut">${esc(x.url || x.command || '')}</td><td>${S.br.list.some((b) => b.name === x.name) ? '<span class="badge">桥接注册</span>' : ''}</td></tr>`).join('')}</table>` : '<p class="small">没有用户级 MCP。</p>';
  } catch (e) { $('#br-mcp').innerHTML = `<p class="muted">${esc(e.message)}</p>`; }
}
async function editBridge(id) {
  const b = S.br && S.br.list.find((x) => x.id === id);
  const r = b ? b.reg : { type: 'none' };
  const v = await ask(b ? `编辑桥接：${b.name}` : '添加桥接', {
    html: '本机服务的端口会被转发到 VPS 的 127.0.0.1:17601–17620 之一（自动分配）。<br>「VPS 上运行命令」适合 stdio 型 MCP：命令和环境变量里的 <code>{port}</code> 会换成 VPS 端口。<br>保存后默认关着，在列表里打开才生效。',
    fields: [
      { name: 'name', label: '名字（字母数字，也是注册到 Claude 的 MCP 名字）', value: b ? b.name : '', placeholder: 'blender' },
      { name: 'local', label: '本机端口', value: b ? String(b.local) : '', placeholder: '9876' },
      { name: 'type', label: 'Claude 怎么用它', value: r.type, options: Object.entries(REG_LABEL).map(([k, l]) => [k, l]) },
      { name: 'path', label: 'HTTP / SSE 的路径', value: r.path || '/mcp', placeholder: '/mcp' },
      { name: 'command', label: '命令（仅「VPS 上运行命令」）', value: r.command || '', placeholder: 'uvx 某个-mcp --port {port}' },
      { name: 'env', label: '环境变量（仅「VPS 上运行命令」，用 ; 分隔）', value: r.env || '', placeholder: 'HOST=127.0.0.1; PORT={port}' },
      { name: 'note', label: '备注（可选）', value: b ? b.note || '' : '' },
    ], ok: '保存',
  });
  if (!v) return;
  try {
    await api('/api/bridges', { method: 'POST', body: { action: 'save', id, bridge: { name: v.name, local: v.local, note: v.note, reg: { type: v.type, path: v.path, command: v.command, env: v.env } } } });
    toast('已保存', 'ok');
  } catch (e) { toast(e.message, 'err'); }
  loadBridges();
}

// ---------------------------------------------------------------- 端口转发（VPS → 本机）
const FW_INTERNAL = new Set([3001, 3002, 5900, 5901, 5902, 6080, 6081, 6085, 6086, 7681, 7690, 60996]);
async function loadForwards() {
  try { S.fw = await api('/api/forwards'); } catch (e) { $('#fw-list').innerHTML = `<p class="muted">${esc(e.message)}</p>`; return; }
  const t = S.fw.tunnel;
  $('#fw-tun').innerHTML = { off: '', connecting: '连接中…', up: '<span class="okc">已连接</span>', down: `<span class="warnc">断开：${esc(t.err)}，自动重试中</span>` }[t.state] || '';
  $('#fw-list').innerHTML = S.fw.list.length ? `<table class="tbl br">${S.fw.list.map((f) => {
    const live = f.on && t.state === 'up' && f.localBusy;
    return `<tr>
      <td><label class="sw" title="${f.on ? '关掉' : '打开'}"><input type="checkbox" data-act="fw-toggle" data-id="${esc(f.id)}" ${f.on ? 'checked' : ''} aria-label="开关 ${esc(f.name)}"><i></i></label></td>
      <td><b>${esc(f.name)}</b></td>
      <td>${dotc(f.remoteUp)}VPS <span class="mono">:${f.remote}</span><div class="small">${f.remoteUp ? '有服务在监听' : f.remoteUp === false ? 'VPS 上这个端口还没有服务' : '—'}</div></td>
      <td>→ ${dotc(f.on ? live : null)}本机 <span class="mono">127.0.0.1:${f.local}</span><div class="small">${!f.on ? (f.localBusy ? '<span class="warnc">本机这个端口被别的程序占了</span>' : '关着') : live ? '已转发' : '还没转发上'}</div></td>
      <td class="r"><button class="btn sm ${live && f.remoteUp ? 'primary' : ''}" data-act="fw-open" data-id="${esc(f.id)}" ${f.on ? '' : 'disabled'}>在浏览器打开</button>
        <button class="link" data-act="fw-edit" data-id="${esc(f.id)}">编辑</button> <button class="link danger" data-act="fw-del" data-id="${esc(f.id)}">删除</button></td></tr>`;
  }).join('')}</table>` : '<p class="muted">还没有转发。点「添加转发」填 VPS 上的端口，或者点下面 VPS 正在监听的端口。</p>';
  loadFwSuggest();
}
let fwSugAt = 0;
async function loadFwSuggest(force) {
  if (!S.ready || (!force && Date.now() - fwSugAt < 60e3)) return renderFwSuggest();
  fwSugAt = Date.now();
  try { S.fwEnv = await vps('/env'); } catch { S.fwEnv = null; }
  renderFwSuggest();
}
function renderFwSuggest() {
  const el = $('#fw-suggest');
  const e = S.fwEnv; if (!e || !S.fw) { el.innerHTML = ''; return; }
  const have = new Set(S.fw.list.map((f) => f.remote));
  const seen = new Set();
  const cand = e.listen.filter(l => !l.protocol || l.protocol === 'TCP').map((l) => ({ port: Number(String(l.addr).split(':').pop()), proc: l.proc, addr: l.addr }))
    .filter((x) => x.port >= 1024 && !FW_INTERNAL.has(x.port) && !(x.port >= 17601 && x.port <= 17620) && !have.has(x.port) && !seen.has(x.port) && seen.add(x.port))
    .filter((x) => !/^(sshd|systemd|chronyd|Xtigervnc|Xvnc|websockify|selkies|pulseaudio|pipewire|speederv2|ttyd)/.test(x.proc));
  el.innerHTML = cand.length ? `<div class="fw-sug"><span class="small">VPS 正在监听：</span>${cand.slice(0, 12).map((x) => `<button data-act="fw-quick" data-port="${x.port}" data-name="${esc(x.proc)}" title="${esc(x.addr)}">:${x.port} ${esc(x.proc)}</button>`).join('')}</div>` : '';
}
async function editForward(id, preset) {
  const f = (S.fw && S.fw.list.find((x) => x.id === id)) || preset || {};
  const v = await ask(id ? `编辑转发：${f.name}` : '添加转发', {
    text: '本机端口不填就和 VPS 端口一样（被占了就换一个）。保存后直接打开。',
    fields: [
      { name: 'remote', label: 'VPS 上的端口', value: f.remote ? String(f.remote) : '', placeholder: '5173' },
      { name: 'local', label: '本机端口（可不填）', value: f.local && f.local !== f.remote ? String(f.local) : '', placeholder: '同 VPS 端口' },
      { name: 'name', label: '名字（可不填）', value: f.name || '', placeholder: 'vite' },
      { name: 'path', label: '打开时的路径', value: f.path || '/', placeholder: '/' },
    ], ok: '保存',
  });
  if (!v) return;
  try {
    await api('/api/forwards', { method: 'POST', body: { action: 'save', id, on: !id, forward: v } });
    toast(id ? '已保存' : '已添加，几秒后生效', 'ok');
  } catch (e) { toast(e.message, 'err'); }
  setTimeout(loadForwards, id ? 300 : 3500);
}

// ---------------------------------------------------------------- 服务日志
const LOG_UNITS = [
  ['vpsc-agent', '管理接口（agent）'], ['vpsc-ttyd', '网页终端'], ['vpsc-cloudcli', '工作台（CloudCLI）'],
  ['vpsc-desktop', '远程桌面'], ['vpsc-fec', '视频线路纠错（UDP）'], ['sys:ssh', 'SSH 登录（系统）'], ['sys:fail2ban', 'fail2ban（系统）'], ['sys:unattended-upgrades', '自动安全更新（系统）'],
];
let lgTimer = null;
async function loadLogs() {
  const sel = $('#lg-unit');
  if (!sel.options.length) {
    sel.innerHTML = LOG_UNITS.map(([u, l]) => `<option value="${u}">${l}</option>`).join('');
    sel.value = store.get('lgUnit', 'vpsc-agent');
  }
  if (!S.ready) return;
  const out = $('#lg-out');
  const q = new URLSearchParams({ unit: sel.value, n: $('#lg-lines').value, pri: $('#lg-err').checked ? 'warning' : '' });
  let r;
  try { r = await vps('/logs?' + q); } catch (e) { out.textContent = '读取失败：' + e.message; return; }
  const kw = $('#lg-q').value.trim().toLowerCase();
  const lines = r.lines.filter((l) => !kw || l.toLowerCase().includes(kw));
  if (r.note) lines.unshift(r.note);
  const atBottom = out.scrollTop + out.clientHeight >= out.scrollHeight - 30;
  out.innerHTML = lines.length ? lines.map((l) => {
    const c = /\b(error|failed|fatal|panic|exception|denied|错误|失败|拒绝)\b/i.test(l) ? 'e' : /\b(warn|warning|retry|timeout|超时)\b/i.test(l) ? 'w' : '';
    return c ? `<span class="${c}">${esc(l)}</span>` : esc(l);
  }).join('\n') : '没有日志';
  if (atBottom || !out.dataset.seen) { out.scrollTop = out.scrollHeight; out.dataset.seen = '1'; }
  clearTimeout(lgTimer);
  if ($('#lg-follow').checked && S.page === 'logs') lgTimer = setTimeout(() => { if (!document.hidden) loadLogs(); else lgTimer = setTimeout(loadLogs, 5000); }, 5000);
}

// ---------------------------------------------------------------- 快照（KiwiVM）
S.snap = null;
async function loadSnaps(force) {
  const el = $('#mt-snap');
  if (!S.st || !S.st.kiwiConfigured) { el.innerHTML = '<p class="small">要先在 <button class="link" data-goto="settings">设置</button> 里填搬瓦工 KiwiVM 的 VEID 和 API KEY。</p>'; return; }
  try { S.snap = await api('/api/snapshots' + (force ? '?force=1' : '')); } catch (e) { el.innerHTML = `<p class="muted">读取失败：${esc(e.message)}</p>`; return; }
  const l = S.snap.list;
  el.innerHTML = (l.length ? `<table class="tbl snap-tbl">${l.map((x) => `<tr><td><b>${esc(x.description || x.fileName)}</b><div class="small">${x.createdAt ? fmtTime(x.createdAt) : ''}${x.sticky ? ' · 长期保留' : x.purgesIn ? ` · ${Math.max(1, Math.round(x.purgesIn / 86400))} 天后自动删除` : ''}</div></td><td class="r">${x.size ? fmtBytes(x.size) : ''}</td></tr>`).join('')}</table>`
    : '<p class="small">还没有快照。</p>')
    + `<p class="small">建一个约 5–15 分钟（期间 VPS 照常用）；${S.snap.max ? `最多存 ${S.snap.max} 个，` : ''}普通快照一段时间后会自动删除。还原快照会覆盖整台 VPS，请到 KiwiVM 面板里操作。${S.snap.pending ? '<br><b class="warnc">有快照正在建。</b>' : ''}</p>`;
}
async function snapCreate(desc) {
  const r = await api('/api/snapshots', { method: 'POST', body: { action: 'create', description: desc } });
  toast(r.msg || '已开始建快照，约 5–15 分钟', 'ok');
  setTimeout(() => loadSnaps(true), 1500);
  return r;
}
// 装更新、重启之前问一句要不要先建快照。返回 false = 取消操作
async function offerSnapshot(what) {
  if (!S.st || !S.st.kiwiConfigured) return true;
  const recent = S.snap && S.snap.list.some((x) => x.createdAt && Date.now() - x.createdAt < 24 * 3600e3);
  if (recent) return true;
  const v = await ask(`${what}前先建快照？`, {
    text: '24 小时内没有快照。出问题时可以在 KiwiVM 面板一键还原到现在的样子。建快照在后台进行，不用等它完成。',
    ok: '先建快照再继续', cancel: '不建，直接继续',
  });
  if (v === null) return true; // 选了「不建」
  try { await snapCreate(`${what}前自动 ${new Date().toLocaleString('zh-CN', { hour12: false })}`); } catch (e) { toast('快照没建成：' + e.message, 'err'); return false; }
  return true;
}

// ---------------------------------------------------------------- 组件更新
let compTimer = null;
async function loadComp(force) {
  if (!S.ready) return;
  let c;
  try { c = await vps('/components' + (force ? '?force=1' : '')); } catch (e) { $('#comp-list').innerHTML = `<p class="muted">读取失败：${esc(e.message)}</p>`; return; }
  $('#comp-list').innerHTML = `<table class="tbl comp"><tr><th>组件</th><th>当前</th><th>最新</th><th>状态</th><th></th></tr>${c.list.map((x) => {
    const running = x.job && !x.job.done;
    const st = running ? '<span class="badge warn">升级中…</span>' : !x.current ? '<span class="badge off">没装</span>' : x.outdated ? '<span class="badge warn">有新版</span>' : x.latest ? '<span class="badge ok">最新</span>' : '<span class="badge">查不到最新版</span>';
    return `<tr><td><b>${esc(x.label)}</b><div class="small">${esc(x.note || '')}</div></td><td class="mono">${esc(x.current || '—')}</td><td class="mono">${esc(x.latest || '—')}</td><td>${st}</td>
      <td class="r">${x.canUpdate ? `<button class="btn sm ${x.outdated ? 'primary' : ''}" data-act="comp-up" data-name="${esc(x.name)}" ${running ? 'disabled' : ''}>${x.outdated ? '升级' : '重新安装'}</button>` : ''}</td></tr>
      ${x.job ? `<tr class="job"><td colspan="5"><pre class="out">${esc(x.job.log || '…')}</pre></td></tr>` : ''}`;
  }).join('')}</table>`;
  $('#comp-agent').textContent = c.agentDeployedAt ? `控制台服务端（agent / 工作台模块）部署于 ${fmtTime(c.agentDeployedAt)}；它跟着本机代码走，更新方式是${S.st && S.st.edition === 'product' ? '设置 → 搭建向导里重新运行「控制台服务」' : '本机运行「部署到VPS.cmd」'}。` : '';
  clearTimeout(compTimer);
  if (c.list.some((x) => x.job && !x.job.done) && S.page === 'comp') compTimer = setTimeout(loadComp, 3000);
}

// ---------------------------------------------------------------- 远程维护
let mtTimer = null; S.mt = null;
async function loadMaint() {
  if (!S.ready) return;
  let m;
  try { m = S.mt = await vps('/maint'); } catch (e) { $('#mt-up').innerHTML = `<p class="muted">读取失败：${esc(e.message)}</p>`; return; }
  const job = m.jobs.updates; const running = job && !job.done;
  $('#mt-up').innerHTML = `<dl class="kv">
      <dt>可更新</dt><dd>${m.updates.all == null ? esc(m.updates.reason || '未知') : m.updates.all ? `${m.updates.all} 个包（其中安全更新 ${m.updates.security} 个）` : '当前索引未列出可更新包'}</dd>
      <dt>自动安全更新</dt><dd class="${m.autoUpdates?.ok ? '' : 'warnc'}">${esc(m.autoUpdates?.detail || '未知，请更新服务端后重查')}</dd>
      <dt>需要重启</dt><dd>${m.reboot == null ? '未知，无法读取重启标志' : m.reboot ? `<span class="warnc">是</span>：${esc(m.rebootPkgs || '内核等更新')}` : '不需要 ✓'}</dd>
      <dt>正在运行</dt><dd>Claude 进程 ${m.claudeProcs} 个 · tmux 会话 ${m.tmux} 个</dd></dl>
    <div class="row wrap"><button class="btn sm ${m.updates.all ? 'primary' : ''}" data-act="mt-updates" ${running ? 'disabled' : ''}>${running ? '更新中…' : '安装更新'}</button><button class="btn sm danger" data-act="mt-reboot">重启 VPS</button></div>
    ${job ? `<pre class="out">${esc(job.log || '…')}</pre>` : ''}
    <p class="small">安装记录来自无人值守更新日志。重启前请确认没有正在执行的任务。</p>`;
  $('#mt-units').innerHTML = `<table class="tbl">${m.units.map((u) => `<tr><td><b>${esc(u.label)}</b><div class="small mono">${esc(u.unit)}</div></td><td>${u.state === 'active' ? '<span class="badge ok">运行中</span>' : `<span class="badge">${esc(u.state)}</span>`}</td><td class="r">${u.mem ? fmtBytes(u.mem) : ''}</td>
    <td class="r"><button class="btn sm" data-act="mt-unit" data-unit="${esc(u.unit)}">重启</button></td></tr>`).join('')}</table>
    <p class="small">管理接口的内存包含它启动的远程桌面。</p>`;
  const z = m.sizes;
  const rows = [['旧版 Claude Code', z.claude, 'clean-claude', '自动升级留下的旧版本；保留当前版和上一个版本，正在运行的会话用着的也不删'], ['npm 缓存', z.npm, 'clean-npm', '装 CloudCLI / Codex 时留下的，清掉下次升级会重新下载'], ['系统日志', z.journal, 'clean-journal', '压到 200 MB 以内'], ['apt 安装包缓存', z.apt, 'clean-apt', '系统更新下载的 .deb'], ['回收站', z.trash, 'clean-trash', '远程桌面里删掉的文件']];
  $('#mt-clean').innerHTML = `<table class="tbl">${rows.map(([n, sz, act, tip]) => `<tr><td><b>${n}</b><div class="small">${tip}</div></td><td class="r">${fmtBytes(sz)}</td><td class="r"><button class="btn sm" data-act="mt-clean" data-what="${act}" ${sz ? '' : 'disabled'}>清理</button></td></tr>`).join('')}</table>`;
  clearTimeout(mtTimer);
  if (running && S.page === 'maint') mtTimer = setTimeout(loadMaint, 4000);
}
// 插件目录：VPS 每天凌晨 3 点按收录标准重查一遍。「立即刷新」只放在这个窗口——要窗口签名，回环那边只读
let catTimer = null;
async function loadCatRefresh() {
  const el = $('#mt-cat');
  if (!el || !S.ready) return;
  let r;
  try { r = await vps('/flow/tools/catalog?limit=1'); } catch (e) { el.innerHTML = `<p class="muted">读取失败：${esc(e.message)}</p>`; return; }
  const f = r.refresh, running = Boolean(f && f.running), last = f && f.last;
  const state = !f ? '刷新器还没就绪：服务刚启动的话，半分钟内就好'
    : running ? '<span class="warnc">正在刷新…</span>，一般要几分钟'
    : !last ? '服务这次启动后还没跑过'
    : last.ok ? `${fmtTime(last.at)} 跑完 ✓` : `<span class="warnc">${fmtTime(last.at)} 没跑完</span>：${esc(last.error || '原因不明')}`;
  el.innerHTML = `<dl class="kv"><dt>目录更新于</dt><dd>${r.updatedAt ? fmtTime(Date.parse(r.updatedAt)) : '—'}</dd><dt>上次刷新</dt><dd>${state}</dd></dl>
    <div class="row wrap"><button class="btn sm" data-act="mt-cat-refresh" ${f && !running ? '' : 'disabled'}>${running ? '刷新中…' : '立即刷新'}</button></div>
    <p class="small">每天凌晨 3 点自动刷新；改了收录标准或扫描规则后可以在这里立即刷新。回环接了 VPS 目录的话，6 小时内同步过去。</p>
    <div id="mt-scan"></div>`;
  clearTimeout(catTimer);
  if (running && S.page === 'maint') catTimer = setTimeout(loadCatRefresh, 15000);
  loadScanHits();
}
// 脚本命中待人工看：刷新时模式匹配命中、没人看过的写法。逐处看过签「已看」（按文件内容记，文件一改就要重看），下次刷新生效
const SCAN_P = { 'pipe-to-shell': '下载后直接交给 shell', iex: 'PowerShell 下载执行', 'exec-remote': '执行网络内容', 'b64-exec': '解码后执行', persistence: '改启动配置或系统文件', 'credential-file': '读凭据文件', 'exfil-host': '外传地址', destructive: '删整个目录', 'download-binary': '下载可执行文件' };
async function loadScanHits() {
  const el = $('#mt-scan');
  if (!el) return;
  let r;
  try { r = await vps('/flow/tools/catalog/scan-hits'); } catch { el.innerHTML = ''; return; } // 旧服务端没有这个接口
  const items = Array.isArray(r?.items) ? r.items : [];
  if (!items.length) { el.innerHTML = '<p class="small muted">脚本命中：没有等人看的。</p>'; return; }
  const pend = items.reduce((n, e) => n + e.hits.filter(h => !h.seen).length, 0);
  const ghLink = (e, h) => /^[\w.-]+\/[\w.-]+$/.test(e.repo || '') && /^[0-9a-f]{40}$/.test(h.commit)
    ? `https://github.com/${e.repo}/blob/${h.commit}/${h.file.split('/').map(encodeURIComponent).join('/')}#L${h.line}` : '';
  el.innerHTML = `<p class="small"><b>脚本命中待看：${items.length} 条，${pend} 处没看</b>。模式匹配只说明值得看一眼，不是恶意证据；看过没问题就签「已看」，下次刷新起这份文件的这种写法不再挡升级、不再标不推荐。</p>
    ${items.map(e => `<details class="scanhit"><summary>${esc(e.title)} <span class="muted">· ${e.hits.some(h => h.held) ? '保留在旧版本' : ''}${e.hits.some(h => h.held) && e.status === 'notRecommended' ? '、' : ''}${e.status === 'notRecommended' ? '标不推荐' : ''} · ${e.hits.filter(h => !h.seen).length}/${e.hits.length} 处没看</span></summary>
      <ul>${e.hits.map(h => { const link = ghLink(e, h); return `<li>
        <div class="row wrap"><span class="mono">${link ? `<a href="${esc(link)}" target="_blank" rel="noopener">${esc(h.file)}:${h.line}</a>` : `${esc(h.file)}:${h.line}`}</span>
        <span class="muted small">${esc(SCAN_P[h.p] || h.p)}${h.held ? ' · 新提交' : ' · 当前锁定版本'}</span>
        ${h.seen ? '<span class="small okc">已看 ✓ 下次刷新生效</span>' : `<button class="btn sm" data-act="mt-scan-seen" data-id="${esc(e.id)}" data-file="${esc(h.file)}" data-blob="${esc(h.blob)}" data-p="${esc(h.p)}">已看</button>`}</div>
        <code>${esc(h.text)}</code></li>`; }).join('')}</ul></details>`).join('')}`;
}
async function maintDo(body, btn) {
  if (btn) btn.disabled = true;
  try { const r = await vps('/maint', { method: 'POST', body }); if (r.msg) toast(r.msg, 'ok'); return r; } catch (e) { toast(e.message, 'err'); } finally { if (btn) btn.disabled = false; }
  return null;
}

// ---------------------------------------------------------------- 页面钩子与动作
function pageHook(page) {
  if (page === 'overview') { ovConn(); loadOverview(); }
  if (page === 'bridge') { loadForwards(); loadBridges(); }
  if (page === 'logs') loadLogs();
  if (page === 'env') { afterSys(); loadEnv(); }
  if (page === 'rescue') { renderRoute(); ovConn(); }
  if (page === 'comp') loadComp();
  if (page === 'maint') { loadMaint(); loadSnaps(); loadCatRefresh(); }
  if (page === 'settings' && S.ready) loadPush();
  if (page === 'settings') api('/api/chats').then((c) => { S.cs = c; if (document.activeElement !== $('#set-csdir')) $('#set-csdir').value = c.dir; $('#set-cson').checked = c.on; }).catch(() => {});
}
Object.assign(ACTS, {
  privacy: () => { store.set('privacy', !store.get('privacy', true)); pvPeekUntil = 0; refreshState(); renderAccounts(); renderOv(); ovConn(); },
  'pv-peek': () => { pvPeekUntil = pvOn() ? Date.now() + 8000 : 0; ovConn(); setTimeout(ovConn, 8100); },
  'copy-ssh': () => copyText(sshCmd(true)),
  'rs-open-ssh': (b) => rescue('open-ssh', '在本机窗口打开 SSH', b),
  'rs-tcp': (b) => rescue('tcp', '本机 → VPS 端口', b),
  'rs-ssh': (b) => rescue('ssh', 'SSH 登录', b),
  'rs-restart-agent': (b) => rescue('restart-agent', '重启管理接口', b),
  'rs-restart-ttyd': (b) => rescue('restart-ttyd', '重启网页终端', b),
  'rs-restart-cloudcli': async (b) => { if (await ask('重启工作台', { text: '工作台里正在进行的对话会中断。继续？', ok: '重启' })) rescue('restart-cloudcli', '重启工作台', b); },
  'rs-desktop-stop': async (b) => { if (await ask('强制停止远程桌面', { text: '远程 Chrome 和桌面里打开的程序都会被关掉。继续？', ok: '停止' })) rescue('desktop-stop', '强制停止远程桌面', b); },
  'rs-clear': () => { rsLog.length = 0; $('#rs-log').innerHTML = '<p class="muted small">还没有操作</p>'; },
  'ov-term': (b) => newShell(b.dataset.dir),
  'ov-claude': (b) => openClaude('default', b.dataset.dir),
  'cs-sync': async (b) => {
    b.disabled = true;
    try { S.cs = { ...S.cs, ...(await api('/api/chats', { method: 'POST', body: { action: 'sync' } })) }; toast(S.cs.err ? '同步失败：' + S.cs.err : `同步完成，新增/更新 ${S.cs.added} 份`, S.cs.err ? 'err' : 'ok'); renderOv(); } catch (e) { toast(e.message, 'err'); }
    b.disabled = false;
  },
  'cs-open': () => api('/api/rescue', { method: 'POST', body: { action: 'open-archive' } }).catch((e) => toast(e.message, 'err')),
  'cs-dir': () => go('settings'),
  'save-cs': async () => {
    try { await api('/api/chats', { method: 'POST', body: { action: 'set', dir: $('#set-csdir').value, on: $('#set-cson').checked } }); toast('已保存，马上同步一次', 'ok'); await api('/api/chats', { method: 'POST', body: { action: 'sync' } }); pageHook('settings'); } catch (e) { toast(e.message, 'err'); }
  },
  'br-add': () => editBridge(null),
  'br-edit': (b) => editBridge(b.dataset.id),
  'br-refresh': loadBridges,
  'br-del': async (b) => {
    const x = S.br.list.find((y) => y.id === b.dataset.id);
    if (!(await ask('删除桥接', { text: `删除「${x.name}」？开着的话会先关掉并撤销 MCP 注册。`, ok: '删除' }))) return;
    try { await api('/api/bridges', { method: 'POST', body: { action: 'delete', id: x.id } }); } catch (e) { toast(e.message, 'err'); }
    loadBridges();
  },
  'fw-add': () => editForward(null),
  'fw-edit': (b) => editForward(b.dataset.id),
  'fw-refresh': () => { loadFwSuggest(true); return loadForwards(); },
  'fw-quick': (b) => editForward(null, { remote: Number(b.dataset.port), name: b.dataset.name }),
  'fw-open': async (b) => { const r = await api('/api/forwards', { method: 'POST', body: { action: 'open', id: b.dataset.id } }); toast('已在浏览器打开 ' + r.url, 'ok'); },
  'fw-del': async (b) => {
    const x = S.fw.list.find((y) => y.id === b.dataset.id);
    if (!(await ask('删除转发', { text: `删除「${x.name}」（VPS :${x.remote} → 本机 :${x.local}）？`, ok: '删除' }))) return;
    await api('/api/forwards', { method: 'POST', body: { action: 'delete', id: x.id } });
    loadForwards();
  },
  'push-save': async () => {
    const body = { action: 'set', on: $('#push-on').checked, kinds: Object.fromEntries($$('#push-kinds input').map((x) => [x.dataset.k, x.checked])) };
    const u = $('#push-url').value.trim(); if (u && !u.includes('…')) body.url = u; else if (!u) body.url = '';
    const s = $('#push-secret').value; if (s) body.secret = s;
    try { pushRender(await vps('/push', { method: 'POST', body })); toast('已保存', 'ok'); } catch (e) { toast(friendlyErr(e), 'err'); }
  },
  'push-test': async () => {
    try { pushRender(await vps('/push', { method: 'POST', body: { action: 'test' } })); toast('已发出，看手机', 'ok'); } catch (e) { toast('没发出去：' + friendlyErr(e), 'err'); loadPush(); }
  },
  'nt-test': () => api('/api/notify', { method: 'POST', body: { action: 'test' } }).then(() => toast('已发出，看屏幕右下角', 'ok')),
  'lg-load': () => loadLogs(),
  'lg-copy': () => copyText($('#lg-out').textContent),
  'snap-load': () => loadSnaps(true),
  'snap-create': async () => {
    const v = await ask('建快照', { text: '给整台 VPS 拍一份快照，约 5–15 分钟，期间照常使用。', fields: [{ name: 'd', label: '备注（可选）', value: '', placeholder: '比如：升级前' }], ok: '开始' });
    if (v) return snapCreate(v.d || '手动 ' + new Date().toLocaleString('zh-CN', { hour12: false }));
  },
  'comp-check': () => loadComp(true),
  'comp-up': async (b) => {
    const name = b.dataset.name;
    if (!(await ask('升级组件', { text: name === 'claude' ? '用 claude update 升级。正在跑的 Claude 会话不受影响，新开的会话用新版。' : '在 VPS 上后台下载安装，约 1 分钟。', ok: '开始' }))) return;
    try { await vps('/components', { method: 'POST', body: { name } }); toast('已开始', 'ok'); } catch (e) { toast(e.message, 'err'); }
    loadComp();
  },
  'mt-updates': async (b) => {
    if (!(await ask('安装系统更新', { text: '用 apt 安装全部可用更新，约 1–5 分钟，期间不影响使用。装了内核更新的话之后需要重启才生效。', ok: '开始' }))) return;
    if (!(await offerSnapshot('装系统更新'))) return;
    await maintDo({ action: 'updates' }, b); loadMaint();
  },
  'mt-reboot': async (b) => {
    const m = S.mt || {};
    if (!(await ask('重启 VPS', { html: `现在有 <b>${esc(m.claudeProcs ?? '?')}</b> 个 Claude 进程、<b>${esc(m.tmux ?? '?')}</b> 个 tmux 会话在跑，重启后都会结束（tmux 会话不会恢复）。约 1 分钟后自动重连。`, ok: '重启' }))) return;
    if (!(await offerSnapshot('重启'))) return;
    await maintDo({ action: 'reboot' }, b);
  },
  'mt-unit': async (b) => { await maintDo({ action: 'restart-unit', arg: b.dataset.unit }, b); setTimeout(loadMaint, 2500); },
  'mt-clean': async (b) => { await maintDo({ action: b.dataset.what }, b); loadMaint(); },
  'mt-cat-refresh': async (b) => {
    if (!(await ask('现在就刷新插件目录吗？', { text: '按收录标准把目录里每一条重查一遍，一般要几分钟，期间目录照常能用。', ok: '立即刷新' }))) return;
    b.disabled = true;
    try { await vps('/flow/tools', { method: 'POST', body: { action: 'catalog-refresh', id: 'all' } }); toast('已开始刷新，几分钟后看结果', 'ok'); }
    catch (e) { toast(e.message, 'err'); }
    loadCatRefresh();
  },
  'mt-scan-seen': async (b) => {
    const d = b.dataset;
    if (!(await ask('确认看过这一处？', { html: `<span class="mono">${esc(d.file)}</span><br><br>签了以后，这份文件当前内容里的这种写法不再挡升级、不再让条目标不推荐；文件内容一改就要重新看。下次刷新（每天凌晨 3 点，或点「立即刷新」）生效。`, ok: '已看，没问题' }))) return;
    b.disabled = true;
    try { await vps('/flow/tools', { method: 'POST', body: { action: 'catalog-review', id: d.id, file: d.file, blob: d.blob, pattern: d.p } }); toast('已记下', 'ok'); }
    catch (e) { toast(e.message, 'err'); b.disabled = false; return; }
    loadScanHits();
  },
  'mt-harden': async (b) => {
    const pre = $('#mt-harden'); pre.hidden = false; pre.textContent = '检查中，约 10–30 秒…';
    const r = await maintDo({ action: 'harden-check' }, b);
    pre.textContent = r ? r.out : '失败';
  },
});
// 开关是 checkbox：用 change 事件，不走 click 分发
document.addEventListener('change', async (e) => {
  const t = e.target;
  if (t.dataset && t.dataset.act === 'fw-toggle') {
    t.disabled = true;
    try { await api('/api/forwards', { method: 'POST', body: { action: 'toggle', id: t.dataset.id, on: t.checked } }); toast(t.checked ? '已打开，几秒后生效' : '已关闭', 'ok'); } catch (err) { toast(err.message, 'err'); t.checked = !t.checked; }
    t.disabled = false;
    setTimeout(loadForwards, t.checked ? 3500 : 300);
    return;
  }
  if (t.id === 'set-nt-on' || t.id === 'set-nt-toast') {
    t.disabled = true;
    try { await api('/api/notify', { method: 'POST', body: { action: 'set', [t.id === 'set-nt-on' ? 'on' : 'toast']: t.checked } }); toast(t.checked ? '已开启' : '已关闭', 'ok'); } catch (err) { toast(err.message, 'err'); t.checked = !t.checked; }
    t.disabled = false;
    await refreshState(); renderSettings();
    return;
  }
  if (t.id === 'lg-unit') store.set('lgUnit', t.value);
  if (['lg-unit', 'lg-lines', 'lg-err', 'lg-follow'].includes(t.id)) { $('#lg-out').dataset.seen = ''; return loadLogs(); }
  if (t.dataset && t.dataset.act === 'br-toggle') {
    t.disabled = true;
    try {
      const r = await api('/api/bridges', { method: 'POST', body: { action: 'toggle', id: t.dataset.id, on: t.checked } });
      toast(r.warn || (t.checked ? '已打开，几秒后生效' : '已关闭'), r.warn ? 'err' : 'ok');
    } catch (err) { toast(err.message, 'err'); t.checked = !t.checked; }
    t.disabled = false;
    setTimeout(loadBridges, 3500);
  }
});
every(30000, () => { if (S.page === 'overview') loadOverview(); });
every(15000, () => { if (S.page === 'env') loadEnv(); });
every(10000, () => { if (S.page === 'bridge') { loadBridges(); loadForwards(); } });
document.addEventListener('input', (e) => { if (e.target.id === 'lg-q') { clearTimeout(lgTimer); lgTimer = setTimeout(loadLogs, 300); } });
// 首次进来就在概览：等隧道连上后加载一次
const ovBoot = setInterval(() => { if (S.ready) { clearInterval(ovBoot); if (S.page === 'overview') loadOverview(); } }, 1000);

// ---------------------------------------------------------------- 手机提醒（设置页）
function pushRender(st) {
  if (!st || !$('#push-card')) return;
  $('#push-url').value = st.url || ''; $('#push-secret').value = ''; $('#push-secret').placeholder = st.hasSecret ? '已设置（留空不改）' : '没开签名校验就空着';
  $('#push-on').checked = st.on;
  $('#push-kinds').innerHTML = Object.entries(st.kinds).map(([k, v]) => `<label class="chk" title="${esc(v.desc)}"><input type="checkbox" data-k="${k}" ${v.on ? 'checked' : ''}> ${esc(v.name)} <span class="small muted">${esc(v.desc)}</span></label>`).join('');
  const l = st.last || {};
  $('#push-st').textContent = l.at ? `上次推送 ${fmtTime(l.at)} ${l.ok ? '成功' : '失败：' + l.err}` : st.on ? '已开启，还没推过' : '';
}
async function loadPush() { try { pushRender(await vps('/push')); } catch (e) { $('#push-st').textContent = '读取失败：' + friendlyErr(e); } }
