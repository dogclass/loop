'use strict';
const nodeApi = body => api('/api/local-node', body ? { method: 'POST', body } : {});
const nodeTools = { codex: 'Codex · Linux 有运行隔离，Windows 上无隔离', claude: 'Claude Code · 权限白名单', agy: '反重力 · 无运行隔离，可改文件时可直接跑命令', opencode: 'OpenCode · 无运行隔离' };
const toolLabel = (id, sandboxed) => sandboxed !== 'account' ? nodeTools[id] || id :
  id === 'agy' ? '反重力 · 不进隔离，以你本人身份运行' : (nodeTools[id] || id || '').split(' · ')[0];
// C12 防休眠：开关标题和说明（回环设置页 loop-pages.js 也用这一份）
const NODE_AWAKE = { title: '跑单时不让电脑空闲睡着',
  note: '只防「一段时间没动就自动睡眠」；合盖、按电源键、手动点睡眠、电量太低时系统强制睡眠都拦不住。屏幕照常会关；有单在跑时比平时费电，单子跑完马上恢复平时的睡眠设置。万一睡着，单子跟着暂停，醒来接着跑，超时只按醒着的时间算。' };
const nodeReviews = new Map();
const nodeApproving = new Set();
const nodePanel = $('#local-node');
const nodeField = id => $(id, nodePanel);
async function nodeJobDetail(d) {
  if (d.start) {
    const local = await nodeApi(), cfg = local.config;
    const project = cfg.projects.find(p => p.id === d.start.project);
    d.here = cfg.enabled && cfg.name === d.node;
    d.disabledHere = local.direct && !cfg.enabled && cfg.name === d.node;
    if (d.here && local.platform === 'win32') d.nodeSandboxed = local.isolation?.sandboxed;
    d.missingRed = (d.start.redVerify || []).filter(cmd => !project?.verify.includes(cmd));
    // 自动认出的测试入口由本机开跑时核对；内置改名检查（和 remote/flow-verify.js RENAME_CHECK 同一句）不跑命令，不用进清单
    d.allowed = Boolean(d.here && project && (!d.start.verify || project.verify.includes(d.start.verify) || d.verifyAuto || d.start.verify === '内置检查：只改名字'));
    // 本机窗口、项目已登记、只差验收命令没进清单：批准卡上直接给「加进允许清单并开跑」，不用去设置里找
    const top = project?.parent ? cfg.projects.find(p => p.id === project.parent) : project;
    // 记住的是最上层文件夹。只供窗口说明范围，不进入签名或审批字段。
    d.startFolder = d.here && top ? { id: top.id, name: top.label || top.id, path: top.path,
      parent: top !== project, selectedPath: project.path } : null;
    d.startLabel = project?.label || top?.label || project?.id || d.start.project;
    d.startKind = project?.kind || top?.kind || '';
    // 已允许过还停下来的，是敏感目录 / 插件 / 外部来源 / 插话，只能逐单
    d.canRemember = Boolean(d.here && top && !top.trusted && !d.start.board && !d.start.taint);
    d.needAllow = d.here && project ? [...(d.start.verify && !d.allowed ? [d.start.verify] : []), ...d.missingRed] : [];
  }
  return d;
}
function nodeReviewScope(d) {
  return JSON.stringify([d.startFolder, Boolean(d.canRemember && !d.needAllow?.length), d.needAllow]);
}
function nodeStartHtml(d) {
  if (!d?.start) return '';
  const s = d.start, lines = s.prompt.split('\n'), payload = JSON.stringify({ start: s, node: d.node });
  const canRemember = Boolean(d.canRemember && !d.needAllow?.length);
  const scope = nodeReviewScope(d);
  let review = nodeReviews.get(s.id);
  if (!d.here) nodeReviews.delete(s.id);
  else if (review?.payload !== payload || review.scope !== scope) {
    review = { payload, key: crypto.randomUUID(), scope, canRemember, verifyAuto: d.verifyAuto };
    nodeReviews.set(s.id, review);
    // 工作流和看板各有一个详情窗口；只短暂保留最近展示的正文。
    if (nodeReviews.size > 4) nodeReviews.delete(nodeReviews.keys().next().value);
  }
  const nodeName = d.node === 'local-pc' ? '这台电脑' : d.node;
  const folderName = d.startLabel || d.startFolder?.name || s.project;
  const isVideo = d.startKind === 'video' || s.recipe || s.relayFor;
  const templateOnly = s.recipe?.templateOnly;
  const summaryLine = templateOnly
    ? `这次只用视频模板处理『${esc(folderName)}』里的文件，不会启动 AI。原片只读，成品另存到本单的输出文件夹。`
    : s.mode === 'read'
    ? `AI 只会查看『${esc(folderName)}』文件夹里的内容，不会改动原文件。`
    : `AI 会在『${esc(folderName)}』文件夹里读写文件；${isVideo ? '原始视频只读；' : ''}改坏了能恢复原样。`;
  const riskBadge = s.mode === 'read'
    ? '<p class="lp-risk-line lp-risk-read"><span class="lp-risk-tag">只读</span><span>只查看文件，不会改动文件夹里的内容</span></p>'
    : '<p class="lp-risk-line lp-risk-write"><span class="lp-risk-tag">会改文件</span><span>会在副本或输出目录里生成改动，原文件可恢复</span></p>';
  return `<section><h4>${s.board?.index != null ? '等你允许发送插话' : templateOnly ? '允许这台电脑处理视频吗？' : s.relayFor ? '允许 AI 接着做这个镜头吗？' : d.canRemember ? '允许 AI 在这台电脑上干活吗？' : '等你允许开跑'}</h4>
    <p>${summaryLine}</p>${riskBadge}
    ${d.startFolder?.parent && d.startFolder.selectedPath ? `<p>这次处理的子文件夹：<code>${esc(d.startFolder.selectedPath)}</code></p>` : ''}
    ${d.nodePlatform === 'win32' && !templateOnly ? '<p class="notice warn">' + (d.nodeSandboxed === 'account' ? accountNodeRisk : '这台电脑未开启运行隔离，AI 能访问这台电脑上的文件，请确认这是你想执行的任务。') + '</p>' : ''}
    ${d.disabledHere ? '<p class="notice warn">还没启用这台电脑。请到「设置 → 这台电脑」点「让这台电脑干活」，再回到这单。</p>'
      : !d.here ? `<p class="notice warn">请在「${esc(nodeName)}」这台电脑上打开回环，找到这单再点允许。</p>` : ''}
    ${d.needAllow?.length ? '' : d.here && d.missingRed?.length ? '<p class="notice warn">自动检查命令不在允许清单：' + d.missingRed.map(esc).join('、') + '，请在设置里添加</p>' : ''}
    <details class="node-detail"><summary>详细</summary>
      <p>${esc(nodeName)} · ${esc(folderName)}${s.subdir ? ' / ' + esc(s.subdir) : ''} · ${s.mode === 'read' ? '只读' : '可改文件'}
      · ${templateOnly ? '固定视频模板' : esc(toolLabel(s.executor, d.nodeSandboxed)) + ' · ' + esc(s.model || '默认模型') + ' ' + esc(s.effort || '')}${s.accountSlot ? ' · 账号 ' + esc(s.accountSlot) : ''}</p>
      <p>自动检查 <code>${esc(s.verify || '无')}</code> ${s.verify ? (d.verifyAuto ? '自动认出的测试入口（' + esc(d.verifyAuto) + '）' : d.allowed ? '在本机允许清单中' : '<strong class="badge bad">节点会拒绝</strong>') : ''}
      · 最多重试 ${esc(s.retries)} 轮 · ${s.carry ? '带上一轮改动（' + esc(d.carryFiles) + ' 个文件）' : '无上一轮改动'}</p>
      ${s.redVerify?.length ? '<p>保护检查：' + s.redVerify.map(cmd => '<code>' + esc(cmd) + '</code>').join('、') + '</p>' : ''}
      <h4>完整提示词</h4><pre class="fl-pre">${esc(lines.slice(0,40).join('\n'))}</pre>
      ${lines.length > 40 ? '<details><summary>展开剩余 ' + (lines.length - 40) + ' 行</summary><pre class="fl-pre">' + esc(lines.slice(40).join('\n')) + '</pre></details>' : ''}
    </details>
    ${d.needAllow?.length ? nodeAllowHtml(d, s, review) : d.canRemember ? `<p>如果选「以后不用再问」，这台电脑上「${esc(d.startFolder?.name || folderName)}」${d.startFolder?.path ? `（<code>${esc(d.startFolder.path)}</code>）` : ''}和它下面的子文件夹都可以直接开跑。${d.startFolder?.parent ? '这次只做其中一个子文件夹，记住的范围是整个上层文件夹。' : ''}</p>
      <p>以后能改文件的任务也能直接开始。需要批准改动时还会再问，特殊任务也可能需要单独允许。可以到「设置 → 这台电脑」点「改回每单都问」。</p>
      <button class="btn primary sm" data-act="node-approve" data-remember="1" data-id="${esc(s.id)}" data-review="${review.key}">允许，这个文件夹以后不用再问</button>
      <button class="btn sm" data-act="node-approve" data-id="${esc(s.id)}" data-review="${review.key}">只允许这一次</button>`
      : `<button class="btn primary sm" data-act="node-approve" data-id="${esc(s.id)}" data-review="${d.here ? review.key : ''}" ${d.here ? '' : 'disabled'}>允许在 ${esc(nodeName)} 上跑</button>`}</section>`;
}
// 检查命令会在这台电脑上直接执行，所以只跑项目允许清单里一字不差的命令；新加的项目清单是空的，直接允许必被拒。
// 这里把命令原文摆出来，看过再点：先加进清单、再签批准开跑（开跑时照样核对）
function nodeAllowHtml(d, s, review) {
  const folderName = d.startLabel || d.startFolder?.name || s.project;
  return `<div class="notice warn node-allow"><p><strong>这一单的自动检查命令还不在「${esc(folderName)}」的允许清单里，直接开跑会被拒绝。</strong></p>
    <p>自动检查命令会在你这台电脑上执行，所以只跑你同意过的命令。看过下面的命令没问题，点按钮把它加进允许清单再开跑；以后同样的命令不用再加，不想要了可以在「设置 → 这台电脑」里删。</p>
    ${d.needAllow.map(cmd => '<pre class="fl-pre">' + esc(cmd) + '</pre>').join('')}
    <button class="btn primary sm" data-act="node-allow-run" data-id="${esc(s.id)}" data-review="${review.key}">加进允许清单并开跑</button></div>`;
}
const nodeButton = (action, label, attrs = '') => `<button type="button" class="btn sm" data-act="local-node-${action}" ${attrs}>${label}</button>`;
function nodeProjectRow(p) {
  const input = (name, label, v) => `<label>${label}<input name="${name}" value="${esc(v)}"></label>`;
  // 大文件夹下自动认出的子项目：保存时原样带回父项目、类型、摘要（不带的话会变成普通项目）
  const kid = p.parent ? ` data-parent="${esc(p.parent)}" data-kind="${esc(p.kind)}" data-summary="${esc(p.summary || '')}"` : '';
  return `<fieldset data-node-project${kid}><legend>${p.parent ? '子项目（在「' + esc(p.parent) + '」里自动认出）' : '项目'}</legend>
    ${input('id', '编号', p.id)}${input('label', '名称', p.label)}${input('path', '仓库顶层目录', p.path)}
    <label>验收命令（每行一条，原文比对）<textarea name="verify">${esc(p.verify.join('\n'))}</textarea></label>
    <label>额外复制的忽略文件（每行一个模式）<textarea name="copyIgnored">${esc(p.copyIgnored.join('\n'))}</textarea></label>
    ${Object.keys(nodeTools).map(id => `<label><input type="checkbox" name="ex" value="${id}" ${p.executors.includes(id) ? 'checked' : ''}>${id}</label>`).join(' ')}
    <label><input type="checkbox" name="copyUntracked" ${p.copyUntracked !== false ? 'checked' : ''}>带上没提交的新文件（默认带上未跟踪未忽略的新文件；上限 2000 个 / 500 MB）</label>
    <label>依赖目录（node_modules / .venv / venv / vendor / target，只读挂载，不进补丁）<select name="copyDeps">
      ${[['auto', '用得上才带（默认：写任务且项目声明了这类依赖）'], ['always', '有就带'], ['never', '不带']].map(([v, t]) =>
        `<option value="${v}" ${depsChoice(p.copyDeps) === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
    ${p.trusted ? '<p>这台电脑上这个文件夹的单直接开跑，不用每单点允许 <button class="btn sm" data-act="node-untrust" data-id="' + esc(p.id) + '">改回每单都问</button></p>' : ''}
    ${nodeButton('del','删除项目')}</fieldset>`;
}
function depsChoice(v) { return v === true ? 'always' : v === false ? 'never' : 'auto'; }
function isolationDetails(info = {}) {
  return `<p>${esc(info.message || '')}</p>
    ${info.health ? '<ul>' + info.health.items.map(i => '<li>' + (i.ok ? '✓ ' : '✗ ') + esc(i.label) + (i.ok ? '' : ' · ' + esc(i.reason)) + '</li>').join('') + '</ul>' : '<p>尚无当前配置的体检结果</p>'}
    ${info.health?.items.some(i => !i.ok) ? (info.sandboxed === 'account' ? '<p>请检查未通过检测的执行者路径，其余执行者可照常使用。</p>' : '<p>隔离体检未通过，请重新设置。</p>') : ''}
    ${info.progress ? '<pre>' + esc(info.progress) + '</pre>' : ''}`;
}
let isolationTimer;
function pollIsolation(info, delay = 2000) {
  if (isolationTimer) clearTimeout(isolationTimer);
  isolationTimer = undefined;
  if (!info?.busy && !info?.checking) return;
  const timer = isolationTimer = setTimeout(async () => {
    if (nodePanel.hidden) return;
    try {
      const st = await nodeApi();
      if (timer !== isolationTimer || nodePanel.hidden) return;
      nodeField('#node-isolation-status').innerHTML = isolationDetails(st.isolation);
      nodeField('#node-isolation-risk').textContent = st.isolation.sandboxed ? accountNodeRisk : st.profileLogin ? loopNodeRisk : windowsNodeRisk;
      for (const id of Object.keys(nodeTools)) nodeField('#node-label-' + id).textContent = toolLabel(id, st.isolation.sandboxed);
      pollIsolation(st.isolation);
    } catch { if (timer === isolationTimer) pollIsolation(info); }
  }, delay);
}
function nodeSettings(st) {
  const c = st.config, box = nodePanel; box.hidden = false;
  const forwarding = st.profileLogin ? '按量 API 转发' : '本机网关';
  const forwardError = st.profileLogin ? '转发没能启动，请到「设置 → 按量 API」查看' : 'gateway.json 读不了或子进程起不来，看节点日志';
  box.innerHTML = `${nodeIssues(st.issues)}<p>${st.online ? '在线' : '离线'} · 最近连接 ${st.lastSeen ? esc(fmtTime(st.lastSeen)) : '尚未连接'}
    · 今天已跑 ${esc(st.today)} 单 · 运行中 ${st.running.map(r => esc(r.id)).join('、') || '无'} ${nodeButton('open','刷新')}</p>
    <p>${forwarding}：${!st.gateway || st.gateway.state === 'unconfigured' ? '没配置（OpenCode 单直连）' : st.gateway.state === 'running' ? '<span class="badge ok">运行中</span> 端口 ' + esc(st.gateway.port) : '<span class="badge bad">出错</span>（' + forwardError + '）'}</p>
    ${st.direct && !st.isolation ? '<p class="notice warn">这台电脑没有沙箱，AI 能读写本机文件。请核对后再允许开跑。已选「以后不用再问」的文件夹，普通任务会直接开始。外部来源的单不会开跑。</p>' : st.platform === 'win32' ? `<p id="node-isolation-risk" class="notice warn">${st.isolation?.sandboxed ? accountNodeRisk : st.profileLogin ? loopNodeRisk : windowsNodeRisk}</p>
      <fieldset><legend>执行者隔离</legend><label>运行方式<select id="node-isolation">
        <option value="off">关闭</option><option value="account" ${c.isolation === 'account' ? 'selected' : ''}>低权限账户</option></select></label>
        ${nodeButton('runner-setup','设置（UAC）')} ${nodeButton('runner-undo','撤销（UAC）')}
        <p>设置使用已保存的执行者路径。盘根权限传播可能需要半小时。设置期间按无沙箱运行。放行的安装目录可读、可执行，当单副本和临时家目录可写。</p>
        <p>账户能联网并访问回环端口。控制台和隧道端口需要令牌，其他无口令的本机服务仍可访问。C 盘的 ProgramData、Users\\Public 和普通用户可写目录请勿存密钥。
        当单执行者可以读取并外传自己的登录令牌。并发单共用同一个 Windows 账户。</p><div id="node-isolation-status" role="status">${isolationDetails(st.isolation)}</div></fieldset>` : ''}
    ${st.platform === 'win32' ? `<label><input type="checkbox" id="node-awake" ${c.preventIdleSleep !== false ? 'checked' : ''}>${NODE_AWAKE.title}</label><details class="small"><summary>这会怎样</summary><p>${NODE_AWAKE.note}</p></details>` : ''}
    ${st.platform === 'win32' ? nodeButton('logon','设置登录时启动','data-on="1"') + ' ' + nodeButton('logon','取消登录时启动','data-on="0"') : ''}
    ${st.platform === 'win32' ? `<label><input type="checkbox" id="node-priority" ${c.lowerPriority ? 'checked' : ''}>降低执行者优先级</label>
      <label><input type="checkbox" id="node-battery" ${c.pauseOnBattery ? 'checked' : ''}>使用电池时暂停领新单（含闲时单）</label>
      <label><input type="checkbox" id="node-interactive" ${c.fewerWhenActive ? 'checked' : ''}>最近两分钟操作过电脑时最多接一单</label>` : ''}
    <label>节点名<input id="node-name" value="${esc(c.name)}" ${c.enabled ? 'readonly' : ''}></label>
    <label><input type="checkbox" id="node-disk-guard" ${(c.diskGuard ?? (c.isolation === 'bwrap')) ? 'checked' : ''}>副本盘空间不足时暂停领新单</label>
    <label>剩余空间阈值（GiB）<input id="node-disk-gib" type="number" min="0.01" step="any" value="${esc(c.diskGiB ?? 2)}"></label>
    ${st.disk ? '<p>副本盘剩余 ' + (st.disk.free / 1024 ** 3).toFixed(1) + ' GiB' + (st.disk.free < st.disk.minimum ? '，空间不足，暂停领新单' : st.disk.free < (c.diskGiB ?? 2) * 1024 ** 3 ? '，低于提醒水位，仍照常接单' : '') + '</p>' : ''}
    <label>并发上限（0 = 自动，按这台电脑${st.autoCap ? '最多 ' + esc(st.autoCap) + ' 单' : ''}，跑的时候按空闲内存 / CPU 收放）<input id="node-count" type="number" min="0" max="${esc(st.maxRun || 4)}" value="${esc(c.concurrency)}"></label>
    <label><input type="checkbox" id="node-auto-run" ${c.autoConcurrency !== false ? 'checked' : ''}>自动并发：${st.profileLogin ? '按量 API 转发用的服务都忙时，先不接需要转发的单' : '网关各家都满或在冷却时，先不领网关单'}（上面的数只当上限）</label>
    <label><input type="checkbox" id="node-auto-res" ${c.autoResources === true ? 'checked' : ''}>按空闲内存 / CPU 少接单（默认关：不为防卡限制本机）</label>
    <label>保留内存（GiB）<input id="node-mem-reserve" type="number" min="0.5" max="8" step="0.5" placeholder="1" value="${esc(c.memReserveGiB ?? '')}"></label>
    <label>每单内存（GiB）<input id="node-mem-job" type="number" min="0.5" max="8" step="0.5" placeholder="1.5" value="${esc(c.memPerJobGiB ?? '')}"></label>
    ${st.effective && typeof runEffText === 'function' ? '<p class="small">' + esc(runEffText(st.effective)) + '</p>' : ''}
    ${Object.keys(nodeTools).map(id => `<p><label><span id="node-label-${id}">${esc(toolLabel(id, st.isolation?.sandboxed))}</span><input id="node-bin-${id}" value="${esc(c.executors[id].bin)}"></label>
      <label>执行者代理<input type="password" autocomplete="new-password" id="node-proxy-${id}" placeholder="${c.executors[id].proxyConfigured ? '已设置，留空保留' : '沿用本人环境'}"></label>
      ${c.executors[id].proxyConfigured ? '<label><input type="checkbox" id="node-inherit-' + id + '">恢复沿用本人环境</label>' : ''}
      ${c.executors[id].slotProxiesConfigured ? `<span class="badge ok">已按账号绑定 ${Number(c.executors[id].slotProxiesConfigured)} 个独立出口</span>` : ''}
      ${nodeButton('check','检测', 'data-id="' + id + '"')} <span id="node-check-${id}" role="status">${nodeProbeText(st.checks[id])}</span>
      ${id === 'claude' && !st.profileLogin ? nodeButton('login','登录 Claude') : ''}</p>`).join('')}
    <div id="node-projects">${c.projects.map(nodeProjectRow).join('')}</div>${nodeButton('add','添加项目')}
    ${nodeButton('save','保存设置')} ${(!st.direct && st.registered) || c.enabled ? nodeButton('disable',c.enabled ? '停用本机节点' : '重试移除节点') : nodeButton('enable','把这台电脑设为节点')}
    <p id="node-notice" role="status"></p>
    <fieldset><legend>远程执行节点（Linux）</legend><label>节点名<input id="node-remote-name" placeholder="worker-01"></label>
      ${nodeButton('remote-add','登记远程节点')}
      <p>生成一次性登记文件（含节点令牌），拷到执行机上用 <code>node local/node-cli.js join 文件</code> 导入后删掉。有每单沙箱的执行机直接接单，不用逐单允许开跑。移除在工作流页的节点列表里。</p>
      <p id="node-remote-notice" role="status"></p></fieldset>
    <details><summary>最近 50 条节点日志</summary><pre>${esc(st.logs.map(l => fmtTime(l.at) + ' ' + l.text).join('\n'))}</pre></details>`;
  if (st.direct) nodeField('#node-remote-name').closest('fieldset').hidden = true;
  if (st.isolation && st.platform === 'win32') pollIsolation(st.isolation);
}
function nodeProbeText(c) { return !c ? '尚未检测' : !c.installed ? '检测未通过' : c.loggedIn ? '检测通过 · 已登录' : '检测通过 · 未登录'; }
function nodeBin(id) {
  const value = nodeField('#node-bin-' + id).value;
  return typeof LPUX === 'undefined' ? value : LPUX.folderPath(value);
}
const nodeChecks = new WeakMap();
nodePanel?.addEventListener?.('input', e => {
  if (!e.target.id.startsWith('node-bin-')) return;
  const result = nodeField('#node-check-' + e.target.id.slice('node-bin-'.length));
  if (result) result.textContent = '程序位置已变，请重新检测。';
});
function nodeForm() {
  return { pauseOnBattery: Boolean(nodeField('#node-battery')?.checked), lowerPriority: Boolean(nodeField('#node-priority')?.checked), fewerWhenActive: Boolean(nodeField('#node-interactive')?.checked), diskGuard: nodeField('#node-disk-guard').checked, diskGiB: Number(nodeField('#node-disk-gib').value), preventIdleSleep: nodeField('#node-awake')?.checked !== false, isolation: nodeField('#node-isolation')?.value || 'off', name: nodeField('#node-name').value, concurrency: Number(nodeField('#node-count').value),
    autoConcurrency: nodeField('#node-auto-run').checked, autoResources: nodeField('#node-auto-res').checked,
    ...(nodeField('#node-mem-reserve').value !== '' && { memReserveGiB: Number(nodeField('#node-mem-reserve').value) }),
    ...(nodeField('#node-mem-job').value !== '' && { memPerJobGiB: Number(nodeField('#node-mem-job').value) }),
    executors: Object.fromEntries(Object.keys(nodeTools).map(id => [id, { bin: nodeBin(id),
      ...(nodeField('#node-inherit-' + id)?.checked ? { proxy: '' } : nodeField('#node-proxy-' + id)?.value ? { proxy: nodeField('#node-proxy-' + id).value } : {}) }])),
    projects: $$('[data-node-project]', nodePanel).map(row => {
      const val = name => row.querySelector('[name="' + name + '"]').value;
      return { id: val('id'), label: val('label'), path: val('path'), ...(row.dataset.parent && { parent: row.dataset.parent, kind: row.dataset.kind, summary: row.dataset.summary || '' }), verify: val('verify').split('\n').filter(Boolean),
        copyIgnored: val('copyIgnored').split('\n').filter(Boolean), copyUntracked: row.querySelector('[name="copyUntracked"]').checked, copyDeps: ({ always: true, never: false })[row.querySelector('[name="copyDeps"]').value] ?? 'auto', executors: $$('input[name="ex"]:checked', row).map(e => e.value) };
    }) };
}
Object.assign(ACTS, {
  'local-node-logon': async b => {
    await nodeApi({ action: 'logon', on: b.dataset.on === '1' });
    nodeField('#node-notice').textContent = b.dataset.on === '1' ? '已设置登录时启动' : '已取消登录时启动';
  },
  'local-node-open': async () => nodeSettings(await nodeApi()),
  'local-node-add': () => nodeField('#node-projects').insertAdjacentHTML('beforeend', nodeProjectRow({ id: '', label: '', path: '', verify: [], copyIgnored: [], copyUntracked: true, copyDeps: 'auto', executors: [] })),
  'local-node-del': b => b.closest('fieldset').remove(),
  'local-node-check': async b => {
    const id = b.dataset.id, bin = nodeBin(id), result = nodeField('#node-check-' + id), request = {};
    nodeChecks.set(result, request);
    result.textContent = '正在检测…';
    let checked;
    try { checked = await nodeApi({ action: 'check', executor: id, bin }); }
    catch (e) {
      if (nodeChecks.get(result) !== request || result !== nodeField('#node-check-' + id) || bin !== nodeBin(id)) return;
      result.textContent = '没能检测，请重试。'; throw e;
    }
    if (nodeChecks.get(result) !== request || result !== nodeField('#node-check-' + id)) return;
    if (bin !== nodeBin(id)) { result.textContent = '程序位置已变，请重新检测。'; return; }
    result.textContent = nodeProbeText(checked) + (typeof LPUX !== 'undefined' && checked?.installed
      ? '。请点下方的「保存设置」' + (checked.loggedIn ? '。' : '，再回「AI 账号」登录。') : '');
    if (nodeField('#node-isolation')) pollIsolation({ checking: true }, 0);
  },
  'local-node-login': () => nodeApi({ action: 'login', executor: 'claude', bin: nodeBin('claude') }),
  'node-allow-run': async b => {
    const review = nodeReviews.get(b.dataset.id);
    if (!review || review.key !== b.dataset.review) throw Error('派单详情已变化，请重新核对');
    const { start } = JSON.parse(review.payload);
    await nodeApi({ action: 'allow-verify', project: start.project, cmds: [start.verify, ...(start.redVerify || [])].filter(Boolean) });
    return ACTS['node-approve'](b);
  },
  'node-untrust': async b => { nodeSettings(await nodeApi({ action: 'trust', project: b.dataset.id, on: false })); },
  'node-approve': async b => {
    const id = b.dataset.id, review = nodeReviews.get(id), remember = b.dataset.remember === '1';
    if (!review || review.key !== b.dataset.review || (remember && !review.canRemember)) throw Error('这单或允许的文件夹已变化，请重新核对');
    // 两个选择是同一次回答。轮询重画、切到看板或连点另一个按钮也只提交一次。
    if (nodeApproving.has(id)) return;
    nodeApproving.add(id);
    b.disabled = true;
    try {
      const payload = JSON.parse(review.payload);
      if (review.canRemember) {
        // 设置可能在另一个窗口改过，重新读取页面要展示的范围。签名仍然只用用户看过的原文。
        const latest = await nodeJobDetail({ ...payload, verifyAuto: review.verifyAuto });
        if (nodeReviews.get(id) !== review || nodeReviewScope(latest) !== review.scope)
          throw Error('这单或允许的文件夹已变化，请刷新后重新核对。');
      }
      await nodeApi({ action: 'approve', ...payload, ...(remember && { remember: true }) });
      if (nodeReviews.get(id) === review) nodeReviews.delete(id);
      await loadFlow();
      if (BD.screen === 'detail' && BD.ticket) await bdRead(BD.ticket.id);
    }
    catch (e) { b.disabled = false; throw e; }
    finally { nodeApproving.delete(id); }
  },
});
for (const action of ['save','enable','disable']) ACTS['local-node-' + action] = async () => {
  try {
    const st = await nodeApi({ action, config: nodeForm() });
    nodeSettings(st);
    nodeField('#node-notice').textContent = '已保存';
    if (st.profileLogin) dispatchEvent(new Event('lp:acct'));
  }
  catch (e) { nodeField('#node-notice').textContent = friendlyErr(e); }
};
ACTS['local-node-remote-add'] = async b => {
  b.disabled = true;
  try {
    const r = await nodeApi({ action: 'remote-add', name: nodeField('#node-remote-name').value.trim() });
    nodeField('#node-remote-notice').textContent = '已登记 ' + r.name + '，登记文件：' + r.file;
  } catch (e) { nodeField('#node-remote-notice').textContent = friendlyErr(e); }
  finally { b.disabled = false; }
};
for (const action of ['runner-setup', 'runner-undo']) ACTS['local-node-' + action] = async () => {
  try { nodeSettings(await nodeApi({ action })); }
  catch (e) { nodeField('#node-notice').textContent = friendlyErr(e); }
};
for (const action of ['runner-setup', 'runner-undo', 'remote-add', 'logon', 'add', 'del', 'check', 'login', 'save', 'enable', 'disable']) {
  const key = 'local-node-' + action, handle = ACTS[key];
  ACTS[key] = button => { if (nodePanel.contains(button)) return handle(button); };
}
